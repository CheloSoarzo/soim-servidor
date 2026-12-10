'use strict';
// Equipos médicos con QR: modelo de datos, migración aditiva e importación
// desde los informes existentes. Sin dependencias externas.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ESTADOS = ['operativo', 'con_observaciones', 'fuera_de_servicio', 'baja'];
const TIPOS = ['Ecógrafo', 'Tomógrafo (TAC)', 'Equipo de rayos X', 'Arco en C', 'Mamógrafo', 'Resonador magnético', 'Densitómetro óseo', 'Angiógrafo', 'Digitalizador (CR/DR)', 'Otro'];

// ---------------------------------------------------------------- normalización
function stripAccents(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, ''); }
function normName(s) { return stripAccents(s).toLowerCase().replace(/\s+/g, ' ').trim(); }
function normSerie(s) { return stripAccents(s).toUpperCase().replace(/[\s\-._\/]+/g, ''); }
function isPreventivo(t) { return /preventiv/i.test(String(t || '')); }

// ---------------------------------------------------------------- identificadores
const B32 = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // sin 0 O 1 I L (31 símbolos)
function newPublicId() {
  const b = crypto.randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += B32[b[i] % B32.length];
  return s; // ~49 bits, no secuencial
}
function codigoFromId(id) { return 'SOIM-' + String(id).padStart(6, '0'); }

// Suma meses a una fecha AAAA-MM-DD (corta al último día del mes si hace falta)
function addMonths(iso, m) {
  const mt = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!mt || !(m > 0)) return null;
  let y = +mt[1], mo = +mt[2] - 1 + Math.floor(m), d = +mt[3];
  y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return y + '-' + String(mo + 1).padStart(2, '0') + '-' + String(Math.min(d, last)).padStart(2, '0');
}

// ---------------------------------------------------------------- esquema
function hasTable(db, n) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(n); }
function hasCol(db, t, c) { return db.prepare('PRAGMA table_info(' + t + ')').all().some(x => x.name === c); }

// Copia de seguridad antes de la primera migración (solo si ya hay datos).
function backupIfNeeded(db, dataDir) {
  if (hasTable(db, 'equipment')) return null;
  const n = hasTable(db, 'reports') ? db.prepare('SELECT COUNT(*) n FROM reports').get().n : 0;
  const u = hasTable(db, 'users') ? db.prepare('SELECT COUNT(*) n FROM users').get().n : 0;
  if (!n && !u) return null;
  const dir = path.join(dataDir, 'respaldos');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'soim-antes-de-equipos-' + new Date().toISOString().replace(/[:.]/g, '-') + '.db');
  db.exec("VACUUM INTO '" + f.replace(/'/g, "''") + "'");
  return f;
}

function migrate(db, dataDir) {
  const backup = backupIfNeeded(db, dataDir);
  db.exec(`
CREATE TABLE IF NOT EXISTS clients(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL,
  nombre_norm TEXT NOT NULL UNIQUE,
  activo INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sites(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  nombre TEXT NOT NULL,
  nombre_norm TEXT NOT NULL,
  UNIQUE(client_id, nombre_norm)
);
CREATE TABLE IF NOT EXISTS equipment(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL UNIQUE,
  codigo TEXT UNIQUE,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  site_id INTEGER REFERENCES sites(id),
  servicio TEXT, ubicacion TEXT,
  tipo TEXT, fabricante TEXT, modelo TEXT,
  serie TEXT, serie_norm TEXT NOT NULL DEFAULT '',
  estado TEXT NOT NULL DEFAULT 'operativo',
  foto TEXT,
  ultimo_prev TEXT, frecuencia_meses INTEGER, proximo_prev TEXT,
  observaciones TEXT,
  por_revisar INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_equipment_serie ON equipment(client_id, serie_norm) WHERE serie_norm <> '';
CREATE INDEX IF NOT EXISTS ix_equipment_client ON equipment(client_id);
CREATE TABLE IF NOT EXISTS equipment_docs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  equipment_id INTEGER NOT NULL REFERENCES equipment(id),
  nombre TEXT NOT NULL, filename TEXT NOT NULL, size INTEGER NOT NULL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER, accion TEXT NOT NULL, entidad TEXT NOT NULL, entidad_id TEXT,
  detalle TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_audit_ent ON audit_log(entidad, entidad_id);
`);
  // Columnas aditivas: los informes históricos no se modifican, solo se vinculan.
  if (!hasCol(db, 'reports', 'equipment_id')) db.exec('ALTER TABLE reports ADD COLUMN equipment_id INTEGER REFERENCES equipment(id)');
  if (!hasCol(db, 'reports', 'tags')) db.exec('ALTER TABLE reports ADD COLUMN tags TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS ix_reports_equipo ON reports(equipment_id)');
  if (!hasCol(db, 'users', 'client_id')) db.exec('ALTER TABLE users ADD COLUMN client_id INTEGER REFERENCES clients(id)');
  return { backup };
}

// ---------------------------------------------------------------- auditoría
function audit(db, userId, accion, entidad, entidadId, detalle) {
  db.prepare('INSERT INTO audit_log(user_id,accion,entidad,entidad_id,detalle) VALUES(?,?,?,?,?)')
    .run(userId || null, accion, entidad, entidadId == null ? null : String(entidadId),
      detalle == null ? null : (typeof detalle === 'string' ? detalle : JSON.stringify(detalle)).slice(0, 2000));
}

// ---------------------------------------------------------------- clientes
function getOrCreateClient(db, nombre) {
  const n = String(nombre || '').replace(/\s+/g, ' ').trim();
  if (!n) return null;
  const nn = normName(n);
  const r = db.prepare('SELECT id FROM clients WHERE nombre_norm=?').get(nn);
  if (r) return r.id;
  return Number(db.prepare('INSERT INTO clients(nombre,nombre_norm) VALUES(?,?)').run(n, nn).lastInsertRowid);
}
// Enlaza usuarios 'cliente' con la tabla de clientes (por nombre normalizado)
function linkClientUsers(db) {
  let n = 0;
  for (const u of db.prepare("SELECT id,cliente FROM users WHERE role='cliente' AND client_id IS NULL AND cliente IS NOT NULL AND TRIM(cliente)<>''").all()) {
    const id = getOrCreateClient(db, u.cliente);
    if (id) { db.prepare('UPDATE users SET client_id=? WHERE id=?').run(id, u.id); n++; }
  }
  return n;
}

// ---------------------------------------------------------------- equipos
function createEquipment(db, f, userId) {
  const cid = f.client_id;
  if (!cid) throw new Error('Falta el cliente.');
  const serie = String(f.serie || '').trim();
  const sn = normSerie(serie);
  if (sn) {
    const dup = db.prepare('SELECT id,codigo FROM equipment WHERE client_id=? AND serie_norm=?').get(cid, sn);
    if (dup) { const e = new Error('Ya existe un equipo con esa serie en este cliente (' + dup.codigo + ').'); e.dup = dup; throw e; }
  }
  const freq = f.frecuencia_meses > 0 ? Math.floor(f.frecuencia_meses) : null;
  const prox = f.proximo_prev || (freq && f.ultimo_prev ? addMonths(f.ultimo_prev, freq) : null);
  let pid = '';
  for (let i = 0; i < 8; i++) { pid = newPublicId(); if (!db.prepare('SELECT 1 FROM equipment WHERE public_id=?').get(pid)) break; }
  db.exec('BEGIN');
  try {
    const id = Number(db.prepare(`INSERT INTO equipment(public_id,client_id,site_id,servicio,ubicacion,tipo,fabricante,modelo,serie,serie_norm,estado,ultimo_prev,frecuencia_meses,proximo_prev,observaciones,por_revisar,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(pid, cid, f.site_id || null, f.servicio || null, f.ubicacion || null, f.tipo || null,
      f.fabricante || null, f.modelo || null, serie || null, sn, ESTADOS.includes(f.estado) ? f.estado : 'operativo',
      f.ultimo_prev || null, freq, prox, f.observaciones || null, f.por_revisar ? 1 : 0, userId || null).lastInsertRowid);
    db.prepare('UPDATE equipment SET codigo=? WHERE id=?').run(codigoFromId(id), id);
    audit(db, userId, 'crear', 'equipo', id, { codigo: codigoFromId(id), por_revisar: !!f.por_revisar });
    db.exec('COMMIT');
    return { id, public_id: pid, codigo: codigoFromId(id) };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}

// Estado del preventivo: 'sin_programar' | 'al_dia' | 'por_vencer' (<=30 días) | 'vencido'
function prevStatus(eq, today) {
  if (!eq.proximo_prev) return 'sin_programar';
  const t = today || new Date().toISOString().slice(0, 10);
  if (eq.proximo_prev < t) return 'vencido';
  const d = (Date.parse(eq.proximo_prev) - Date.parse(t)) / 86400000;
  return d <= 30 ? 'por_vencer' : 'al_dia';
}

// ---------------------------------------------------------------- importación desde informes
// Agrupa informes por (cliente, serie normalizada). Solo coincidencias exactas.
// Los informes sin serie no se asocian solos: se listan para revisión manual.
function planImport(db) {
  const rows = db.prepare('SELECT id,fecha,cliente,equipo,modelo,serie,tipo,equipment_id FROM reports ORDER BY fecha ASC, created_at ASC').all();
  const groups = new Map(); const sinSerie = [];
  for (const r of rows) {
    if (r.equipment_id) continue;
    const sn = normSerie(r.serie);
    if (!sn || !normName(r.cliente)) { sinSerie.push(r); continue; }
    const k = normName(r.cliente) + '|' + sn;
    if (!groups.has(k)) groups.set(k, { cliente: String(r.cliente).replace(/\s+/g, ' ').trim(), serie: String(r.serie).trim(), serie_norm: sn, reports: [] });
    groups.get(k).reports.push(r);
  }
  const out = [];
  for (const g of groups.values()) {
    const last = g.reports[g.reports.length - 1];
    const prevs = g.reports.filter(r => isPreventivo(r.tipo));
    out.push({
      cliente: g.cliente, serie: g.serie, serie_norm: g.serie_norm,
      tipo: last.equipo || null, modelo: last.modelo || null,
      ultimo_prev: prevs.length ? prevs[prevs.length - 1].fecha : null,
      report_ids: g.reports.map(r => r.id),
    });
  }
  return { equipos: out, sinSerie };
}

function applyImport(db, userId) {
  const plan = planImport(db);
  let creados = 0, vinculados = 0, reutilizados = 0;
  db.exec('BEGIN');
  try {
    for (const p of plan.equipos) {
      const cid = getOrCreateClient(db, p.cliente);
      let eq = db.prepare('SELECT id FROM equipment WHERE client_id=? AND serie_norm=?').get(cid, p.serie_norm);
      let id;
      if (eq) { id = eq.id; reutilizados++; }
      else {
        // createEquipment maneja su propia transacción: aquí insertamos directo dentro de la nuestra
        let pid; do { pid = newPublicId(); } while (db.prepare('SELECT 1 FROM equipment WHERE public_id=?').get(pid));
        id = Number(db.prepare(`INSERT INTO equipment(public_id,client_id,tipo,modelo,serie,serie_norm,ultimo_prev,por_revisar,created_by)
          VALUES(?,?,?,?,?,?,?,1,?)`).run(pid, cid, p.tipo, p.modelo, p.serie, p.serie_norm, p.ultimo_prev, userId || null).lastInsertRowid);
        db.prepare('UPDATE equipment SET codigo=? WHERE id=?').run(codigoFromId(id), id);
        audit(db, userId, 'importar', 'equipo', id, { codigo: codigoFromId(id), informes: p.report_ids.length });
        creados++;
      }
      const up = db.prepare('UPDATE reports SET equipment_id=? WHERE id=? AND equipment_id IS NULL');
      for (const rid of p.report_ids) vinculados += Number(up.run(id, rid).changes);
    }
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  linkClientUsers(db);
  return { creados, reutilizados, vinculados, sinSerie: plan.sinSerie.length };
}

module.exports = { ESTADOS, TIPOS, normName, normSerie, isPreventivo, newPublicId, codigoFromId, addMonths, migrate, audit,
  getOrCreateClient, linkClientUsers, createEquipment, prevStatus, planImport, applyImport };
