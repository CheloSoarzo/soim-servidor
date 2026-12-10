'use strict';
// Servidor de informes de servicio - SOIM Chile.
// Sin dependencias externas: solo módulos incluidos en Node (>= 22.13).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const sec = require('./lib/security');
const { extractFields } = require('./lib/pdffields');
const { scanReceipt } = require('./lib/receipt');
const { writeZip } = require('./lib/zip');
const equipos = require('./lib/equipos');

// ------------------------------------------------------------------ configuración
const PROD = process.env.NODE_ENV === 'production';
const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PDF_DIR = path.join(DATA_DIR, 'pdfs');
const RECEIPT_DIR = path.join(DATA_DIR, 'comprobantes');
const PUBLIC = path.join(__dirname, 'public');
const TRUST_PROXY = process.env.TRUST_PROXY !== undefined ? +process.env.TRUST_PROXY : (PROD ? 1 : 0);
const SESSION_DAYS = 30;
const MAX_PDF = 25 * 1024 * 1024;

let SECRET = process.env.SESSION_SECRET;
if (!SECRET || SECRET.length < 16) {
  if (PROD) { console.error('Falta la variable SESSION_SECRET (mínimo 16 caracteres).'); process.exit(1); }
  SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[aviso] SESSION_SECRET no definido: se usa uno temporal (las sesiones se pierden al reiniciar).');
}

fs.mkdirSync(PDF_DIR, { recursive: true });
fs.mkdirSync(RECEIPT_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'soim.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rut TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('tecnico','admin','cliente')),
  cliente TEXT,
  pass_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  must_change INTEGER NOT NULL DEFAULT 0,
  token_ver INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS reports(
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  fecha TEXT NOT NULL,
  cliente TEXT NOT NULL,
  tecnico TEXT,
  equipo TEXT,
  tipo TEXT,
  modelo TEXT,
  serie TEXT,
  problema TEXT,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_reports_fecha ON reports(fecha);
CREATE INDEX IF NOT EXISTS ix_reports_user ON reports(user_id);
CREATE TABLE IF NOT EXISTS expenses(
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  fecha TEXT NOT NULL,
  monto INTEGER NOT NULL,
  categoria TEXT NOT NULL,
  doc_tipo TEXT NOT NULL,
  doc_numero TEXT,
  proveedor TEXT,
  cliente TEXT,
  report_id TEXT,
  justificacion TEXT NOT NULL,
  receipt TEXT,
  estado TEXT NOT NULL DEFAULT 'pendiente' CHECK(estado IN ('pendiente','aprobado','rechazado')),
  motivo TEXT,
  revisado_por INTEGER REFERENCES users(id),
  revisado_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_exp_fecha ON expenses(fecha);
CREATE INDEX IF NOT EXISTS ix_exp_user ON expenses(user_id);
CREATE TABLE IF NOT EXISTS funds(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  fecha TEXT NOT NULL,
  monto INTEGER NOT NULL,
  nota TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_funds_user ON funds(user_id);
`);

// Migración de bases creadas con versiones anteriores
(function migrate() {
  const usersSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get().sql;
  if (!/'cliente'/.test(usersSql)) {
    console.log('[migración] Actualizando la tabla de usuarios (rol cliente)...');
    db.exec('PRAGMA foreign_keys = OFF; BEGIN;');
    try {
      db.exec(`CREATE TABLE users_new(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rut TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('tecnico','admin','cliente')),
        cliente TEXT,
        pass_hash TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        must_change INTEGER NOT NULL DEFAULT 0,
        token_ver INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO users_new(id,rut,name,role,pass_hash,active,must_change,token_ver,created_at)
        SELECT id,rut,name,role,pass_hash,active,must_change,token_ver,created_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
      COMMIT;`);
    } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
    db.exec('PRAGMA foreign_keys = ON;');
    if (db.prepare('PRAGMA foreign_key_check').all().length) console.warn('[aviso] La revisión de claves foráneas encontró filas huérfanas.');
  }
  const cols = db.prepare('PRAGMA table_info(reports)').all().map(c => c.name);
  for (const c of ['modelo', 'serie', 'problema']) if (!cols.includes(c)) db.exec('ALTER TABLE reports ADD COLUMN ' + c + ' TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS ix_reports_cliente ON reports(cliente)');
})();
// Equipos con QR: migración aditiva (respaldo previo automático si ya hay datos)
(function migrateEquipos() {
  const r = equipos.migrate(db, DATA_DIR);
  if (r.backup) console.log('[migración] Respaldo previo creado: ' + r.backup);
  equipos.linkClientUsers(db);
})();


// Administrador inicial (solo si todavía no existe ninguno)
(function bootstrapAdmin() {
  const has = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get().n;
  if (has) return;
  const rut = sec.normRut(process.env.ADMIN_RUT);
  const pw = process.env.ADMIN_PASSWORD || '';
  if (!rut || sec.passwordError(pw, rut)) {
    console.warn('[aviso] No hay administrador. Defina ADMIN_RUT (RUT válido) y ADMIN_PASSWORD (mínimo 8 caracteres) y reinicie.');
    return;
  }
  db.prepare('INSERT INTO users(rut,name,role,pass_hash,must_change) VALUES(?,?,?,?,1)')
    .run(rut, (process.env.ADMIN_NAME || 'Administrador').slice(0, 100), 'admin', sec.hashPassword(pw));
  console.log('Administrador inicial creado: ' + rut + ' (deberá cambiar la contraseña al entrar).');
})();

// ------------------------------------------------------------------ utilidades
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function clean(v, n = 200) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n); }
function safeName(name, fallback) {
  let n = clean(name, 150).replace(/[^\w.\- ÁÉÍÓÚÑáéíóúñÜü]/g, '_').replace(/\.+$/, '');
  if (!n) n = fallback || 'informe';
  if (!/\.pdf$/i.test(n)) n += '.pdf';
  return n;
}
function likeEsc(s) { return '%' + String(s).replace(/[\\%_]/g, c => '\\' + c) + '%'; }
function todayIso() { return new Date().toISOString().slice(0, 10); }

function clientIp(req) {
  if (TRUST_PROXY > 0) {
    const x = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (x.length) return x[Math.max(0, x.length - TRUST_PROXY)];
  }
  return req.socket.remoteAddress || '?';
}

// Límite de intentos en memoria
const buckets = new Map();
function hit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.t > windowMs) b = { n: 0, t: now };
  b.n++; buckets.set(key, b);
  return b.n <= max;
}
function peek(key, max, windowMs) {
  const b = buckets.get(key);
  return !(b && Date.now() - b.t <= windowMs && b.n >= max);
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 3600e3) buckets.delete(k); }, 600e3).unref();

function send(res, status, body, headers) {
  const h = Object.assign({}, headers);
  if (typeof body === 'object' && !Buffer.isBuffer(body)) { body = JSON.stringify(body); h['Content-Type'] = 'application/json; charset=utf-8'; h['Cache-Control'] = 'no-store'; }
  res.writeHead(status, h);
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    req.on('data', c => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; reject(new HttpError(413, 'El archivo es demasiado grande.')); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', e => { if (!done) { done = true; reject(e); } });
  });
}
async function readJson(req, limit = 50 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { const j = JSON.parse(buf.toString('utf8')); return j && typeof j === 'object' ? j : {}; }
  catch (e) { throw new HttpError(400, 'Solicitud inválida.'); }
}
function parseCookies(req) {
  const o = {};
  String(req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return o;
}
function setSession(res, u) {
  const token = sec.signToken({ uid: u.id, v: u.token_ver, exp: Date.now() + SESSION_DAYS * 864e5 }, SECRET);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${PROD ? '; Secure' : ''}`);
}
function clearSession(res) {
  res.setHeader('Set-Cookie', `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${PROD ? '; Secure' : ''}`);
}
const pub = u => ({ id: u.id, rut: u.rut, name: u.name, role: u.role, cliente: u.cliente || null, mustChange: !!u.must_change });

const qUserById = db.prepare('SELECT id,rut,name,role,cliente,client_id,active,must_change,token_ver FROM users WHERE id=?');
function currentUser(req) {
  const t = parseCookies(req).sid;
  if (!t) return null;
  const p = sec.verifyToken(t, SECRET);
  if (!p) return null;
  const u = qUserById.get(p.uid);
  return u && u.active && u.token_ver === p.v ? u : null;
}
function needUser(ctx, { allowMust = false } = {}) {
  const u = currentUser(ctx.req);
  if (!u) throw new HttpError(401, 'Debe iniciar sesión.');
  if (u.must_change && !allowMust) throw new HttpError(403, 'Debe cambiar su contraseña antes de continuar.');
  ctx.user = u; return u;
}
function needStaff(ctx) { const u = needUser(ctx); if (u.role === 'cliente') throw new HttpError(403, 'Su cuenta solo permite ver sus informes.'); return u; }
function needAdmin(ctx) { const u = needUser(ctx); if (u.role !== 'admin') throw new HttpError(403, 'Solo para administradores.'); return u; }

// ------------------------------------------------------------------ rutas API
const routes = [];
function route(method, pattern, fn) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, fn });
}

route('GET', '/healthz', ctx => send(ctx.res, 200, 'ok', { 'Content-Type': 'text/plain' }));

route('POST', '/api/login', async ctx => {
  const ip = clientIp(ctx.req);
  if (!peek('ip:' + ip, 40, 15 * 60e3)) throw new HttpError(429, 'Demasiados intentos. Espere unos minutos.');
  const body = await readJson(ctx.req);
  const rut = sec.normRut(body.rut), pw = String(body.password || '');
  const bad = () => { hit('ip:' + ip, 40, 15 * 60e3); if (rut) hit('rut:' + rut, 10, 15 * 60e3); throw new HttpError(401, 'RUT o contraseña incorrectos.'); };
  if (!rut || !pw || pw.length > 200) { sec.verifyPassword(pw.slice(0, 200), sec.DUMMY); bad(); }
  if (!peek('rut:' + rut, 10, 15 * 60e3)) throw new HttpError(429, 'Demasiados intentos para este RUT. Espere unos minutos.');
  const u = db.prepare('SELECT * FROM users WHERE rut=?').get(rut);
  const ok = sec.verifyPassword(pw, u ? u.pass_hash : sec.DUMMY);
  if (!u || !ok || !u.active) bad();
  buckets.delete('rut:' + rut);
  setSession(ctx.res, u);
  send(ctx.res, 200, { user: pub(u) });
});

route('POST', '/api/logout', ctx => { clearSession(ctx.res); send(ctx.res, 200, { ok: true }); });

route('GET', '/api/me', ctx => { const u = needUser(ctx, { allowMust: true }); send(ctx.res, 200, { user: pub(u) }); });

// ---- Lectura automática de un informe PDF: primero el texto del PDF (gratis); IA externa solo si hay ANTHROPIC_API_KEY
const AI_KEY = process.env.ANTHROPIC_API_KEY || '';
const AI_URL = process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com/v1/messages';
const AI_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const AI_PROMPT = 'Lee este informe de servicio técnico de equipos médicos y devuelve SOLO un objeto JSON (sin texto adicional ni bloques de código) con estas claves de texto: ' +
  '"fecha" (fecha del servicio en formato AAAA-MM-DD), "cliente" (institución o clínica que recibe el servicio), "equipo" (tipo de equipo, ej. Ecógrafo), "modelo" (marca y modelo), ' +
  '"serie" (número de serie), "tipo" (tipo de servicio, ej. Mantención preventiva, Reparación, Instalación), "tecnico" (nombre del técnico), "problema" (resumen breve en una frase del problema o trabajo realizado, máximo 200 caracteres). ' +
  'Si un dato no aparece en el documento, usa una cadena vacía. No inventes datos.';
function aiCall(pdfB64) {
  return new Promise((resolve, reject) => {
    const u = new URL(AI_URL), lib = u.protocol === 'http:' ? http : require('https');
    const body = JSON.stringify({ model: AI_MODEL, max_tokens: 600, messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 } }, { type: 'text', text: AI_PROMPT }] }] });
    const rq = lib.request(u, { method: 'POST', timeout: 60000, headers: { 'content-type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01', 'content-length': Buffer.byteLength(body) } }, rs => {
      const ch = []; rs.on('data', c => ch.push(c));
      rs.on('end', () => { try { const j = JSON.parse(Buffer.concat(ch).toString()); rs.statusCode >= 400 ? reject(new Error('IA ' + rs.statusCode)) : resolve(j); } catch (e) { reject(e); } });
    });
    rq.on('timeout', () => rq.destroy(new Error('timeout'))); rq.on('error', reject); rq.end(body);
  });
}
route('GET', '/api/extract/status', ctx => { needStaff(ctx); send(ctx.res, 200, { enabled: true, ia: !!AI_KEY }); });
route('POST', '/api/extract', async ctx => {
  const u = needStaff(ctx);
  if (!hit('ai:' + u.id, 60, 60 * 60e3)) throw new HttpError(429, 'Demasiadas lecturas seguidas. Intente más tarde.');
  const b = await readJson(ctx.req, 35 * 1024 * 1024);
  if (typeof b.pdf !== 'string' || !b.pdf) throw new HttpError(400, 'Falta el PDF.');
  const buf = Buffer.from(b.pdf, 'base64');
  if (buf.length < 100 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new HttpError(400, 'El archivo no es un PDF válido.');
  if (buf.length > MAX_PDF) throw new HttpError(413, 'El PDF es demasiado grande (máximo 25 MB).');
  // 1) lectura local del texto del PDF (gratis, sin enviar nada a terceros)
  const loc = extractFields(buf);
  if (loc.found >= 3) return send(ctx.res, 200, { ok: true, data: loc.fields, via: 'texto' });
  // 2) opcional: IA externa, solo si el administrador configuró ANTHROPIC_API_KEY
  if (!AI_KEY) throw new HttpError(422, loc.chars ? 'No se reconocieron los datos en este PDF. Complételos a mano.' : 'Este PDF parece escaneado (sin texto), no se puede leer. Complete los datos a mano.');
  let out = {};
  try {
    const j = await aiCall(buf.toString('base64'));
    const txt = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    const m = txt.match(/\{[\s\S]*\}/); out = m ? JSON.parse(m[0]) : {};
  } catch (e) { throw new HttpError(502, 'No se pudo leer el informe automáticamente. Complete los datos a mano.'); }
  const r = {};
  for (const k of ['cliente', 'equipo', 'modelo', 'serie', 'tipo', 'tecnico']) r[k] = clean(out[k], 150);
  r.problema = clean(out.problema, 300);
  r.fecha = DATE_RE.test(String(out.fecha || '')) ? String(out.fecha) : '';
  send(ctx.res, 200, { ok: true, data: r, via: 'ia' });
});
route('POST', '/api/password', async ctx => {
  const u = needUser(ctx, { allowMust: true });
  if (!peek('pw:' + u.id, 10, 15 * 60e3)) throw new HttpError(429, 'Demasiados intentos. Espere unos minutos.');
  const body = await readJson(ctx.req);
  const full = db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
  if (!sec.verifyPassword(String(body.current || ''), full.pass_hash)) { hit('pw:' + u.id, 10, 15 * 60e3); throw new HttpError(400, 'La contraseña actual no es correcta.'); }
  const np = String(body.password || '');
  const err = sec.passwordError(np, u.rut);
  if (err) throw new HttpError(400, err);
  if (np === String(body.current)) throw new HttpError(400, 'La contraseña nueva debe ser distinta de la actual.');
  db.prepare('UPDATE users SET pass_hash=?, must_change=0, token_ver=token_ver+1 WHERE id=?').run(sec.hashPassword(np), u.id);
  const nu = qUserById.get(u.id);
  setSession(ctx.res, nu);
  send(ctx.res, 200, { ok: true, user: pub(nu) });
});

// ---- Informes
const qRepById = db.prepare('SELECT * FROM reports WHERE id=?');

// Asociación automática informe ↔ equipo (sin tocar el PDF). Devuelve el id del equipo o null.
const REPORT_TAGS = ['repuestos', 'software', 'diagnostico', 'desinstalacion'];
function cleanTags(v) { return (Array.isArray(v) ? v : []).map(x => String(x)).filter(x => REPORT_TAGS.includes(x)).filter((x, i, a) => a.indexOf(x) === i).join(',') || null; }
function linkReport(rep, bodyEqId, tags, userId) {
  let eid = null;
  if (bodyEqId) { const e = db.prepare('SELECT id FROM equipment WHERE id=?').get(+bodyEqId); if (e) eid = e.id; }
  if (!eid) { // por cliente + N° de serie exactos
    const sn = equipos.normSerie(rep.serie), cl = db.prepare('SELECT id FROM clients WHERE nombre_norm=?').get(equipos.normName(rep.cliente));
    if (sn && cl) { const e = db.prepare('SELECT id FROM equipment WHERE client_id=? AND serie_norm=?').get(cl.id, sn); if (e) eid = e.id; }
  }
  db.prepare('UPDATE reports SET equipment_id=COALESCE(?, equipment_id), tags=? WHERE id=?').run(eid, tags, rep.id);
  if (!eid) eid = rep.equipment_id || null;
  if (eid && equipos.isPreventivo(rep.tipo)) {
    const e = db.prepare('SELECT ultimo_prev, frecuencia_meses, proximo_prev FROM equipment WHERE id=?').get(eid);
    if (!e.ultimo_prev || rep.fecha >= e.ultimo_prev) {
      const prox = e.frecuencia_meses ? equipos.addMonths(rep.fecha, e.frecuencia_meses) : e.proximo_prev;
      db.prepare("UPDATE equipment SET ultimo_prev=?, proximo_prev=?, updated_at=datetime('now') WHERE id=?").run(rep.fecha, prox, eid);
      equipos.audit(db, userId, 'preventivo_registrado', 'equipo', eid, { informe: rep.id, ultimo_prev: rep.fecha, proximo_prev: prox });
    }
  }
  return eid;
}

route('POST', '/api/reports', async ctx => {
  const u = needStaff(ctx);
  if (!hit('up:' + u.id, 120, 60 * 60e3)) throw new HttpError(429, 'Demasiados envíos seguidos.');
  const b = await readJson(ctx.req, 35 * 1024 * 1024);
  const id = String(b.id || '');
  if (!ID_RE.test(id)) throw new HttpError(400, 'Identificador de informe inválido.');
  const fecha = clean(b.fecha, 10), cliente = clean(b.cliente, 150);
  if (!DATE_RE.test(fecha)) throw new HttpError(400, 'Fecha inválida.');
  if (!cliente) throw new HttpError(400, 'Falta el cliente.');
  if (typeof b.pdf !== 'string' || !b.pdf) throw new HttpError(400, 'Falta el PDF.');
  const existing = qRepById.get(id);
  const buf = Buffer.from(b.pdf, 'base64');
  if (buf.length < 100 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new HttpError(400, 'El archivo no es un PDF válido.');
  if (existing) {
    // el mismo informe enviado otra vez (p. ej. descargar y luego WhatsApp): se actualiza, no se duplica
    if (existing.user_id !== u.id && u.role !== 'admin') return send(ctx.res, 200, { ok: true, dup: true });
    const f0 = path.join(PDF_DIR, id + '.pdf'), t0 = f0 + '.' + process.pid + '.tmp';
    fs.writeFileSync(t0, buf); fs.renameSync(t0, f0);
    db.prepare('UPDATE reports SET fecha=?,cliente=?,tecnico=?,equipo=?,tipo=?,modelo=?,serie=?,problema=?,filename=?,size=? WHERE id=?')
      .run(fecha, cliente, clean(b.tecnico, 100) || existing.tecnico, clean(b.equipo, 100), clean(b.tipo, 100), clean(b.modelo, 120), clean(b.serie, 80), clean(b.problema, 300), safeName(b.name, fecha), buf.length, id);
    linkReport(Object.assign({}, existing, { fecha, cliente, tipo: clean(b.tipo, 100), serie: clean(b.serie, 80) }), b.equipment_id, cleanTags(b.tags), u.id);
    return send(ctx.res, 200, { ok: true, updated: true });
  }
  if (buf.length > MAX_PDF) throw new HttpError(413, 'El PDF es demasiado grande (máximo 25 MB).');
  const file = path.join(PDF_DIR, id + '.pdf'), tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, buf); fs.renameSync(tmp, file);
  try {
    db.prepare('INSERT INTO reports(id,user_id,fecha,cliente,tecnico,equipo,tipo,modelo,serie,problema,filename,size) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, u.id, fecha, cliente, clean(b.tecnico, 100) || u.name, clean(b.equipo, 100), clean(b.tipo, 100), clean(b.modelo, 120), clean(b.serie, 80), clean(b.problema, 300), safeName(b.name, fecha + '_' + cliente), buf.length);
  } catch (e) { try { fs.unlinkSync(file); } catch (_) {} throw e; }
  linkReport({ id, fecha, cliente, tipo: clean(b.tipo, 100), serie: clean(b.serie, 80) }, b.equipment_id, cleanTags(b.tags), u.id);
  send(ctx.res, 201, { ok: true });
});

route('DELETE', '/api/reports/:id', ctx => {
  needAdmin(ctx);
  if (!ID_RE.test(ctx.params.id)) throw new HttpError(404, 'No encontrado.');
  const r = qRepById.get(ctx.params.id);
  if (!r) throw new HttpError(404, 'No encontrado.');
  const src = path.join(PDF_DIR, r.id + '.pdf'), trash = path.join(DATA_DIR, 'papelera');
  fs.mkdirSync(trash, { recursive: true });
  try { fs.renameSync(src, path.join(trash, r.id + '.pdf')); } catch (_) {}
  db.prepare('DELETE FROM reports WHERE id=?').run(r.id);
  equipos.audit(db, ctx.user.id, 'eliminar_informe', 'informe', r.id, { cliente: r.cliente, fecha: r.fecha, equipo_id: r.equipment_id });
  send(ctx.res, 200, { ok: true });
});

function clientCanSeeReport(u, r) {
  if (!u.cliente && !u.client_id) return false;
  if (u.cliente && r.cliente === u.cliente) return true;
  return !!(u.client_id && r.equipment_id && db.prepare('SELECT 1 FROM equipment WHERE id=? AND client_id=?').get(r.equipment_id, u.client_id));
}

function reportFilter(ctx) {
  const q = ctx.query, w = [], p = [];
  if (ctx.user.role === 'cliente') { w.push('(r.cliente=? OR r.equipment_id IN (SELECT id FROM equipment WHERE client_id=?))'); p.push(ctx.user.cliente || '\u0000', ctx.user.client_id || -1); }
  if (+q.equipo_id) { w.push('r.equipment_id=?'); p.push(+q.equipo_id); }
  if (DATE_RE.test(q.desde || '')) { w.push('r.fecha>=?'); p.push(q.desde); }
  if (DATE_RE.test(q.hasta || '')) { w.push('r.fecha<=?'); p.push(q.hasta); }
  for (const f of ['cliente', 'tecnico', 'equipo', 'modelo', 'serie']) {
    if (f === 'cliente' && ctx.user.role === 'cliente') continue;
    const v = clean(q[f], 100);
    if (v) { w.push('r.' + f + " LIKE ? ESCAPE '\\'"); p.push(likeEsc(v)); }
  }
  const t = clean(q.q, 100);
  if (t) {
    const cols = ctx.user.role === 'cliente' ? ['equipo', 'tipo', 'modelo', 'serie', 'problema', 'tecnico'] : ['cliente', 'equipo', 'tipo', 'modelo', 'serie', 'problema', 'tecnico'];
    w.push('(' + cols.map(c => 'r.' + c + " LIKE ? ESCAPE '\\'").join(' OR ') + ')');
    cols.forEach(() => p.push(likeEsc(t)));
  }
  return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', params: p };
}

route('GET', '/api/reports', ctx => {
  needUser(ctx);
  const f = reportFilter(ctx);
  const limit = Math.min(1000, Math.max(1, +ctx.query.limit || 200)), offset = Math.max(0, +ctx.query.offset || 0);
  const total = db.prepare('SELECT COUNT(*) AS n FROM reports r ' + f.where).get(...f.params).n;
  const items = db.prepare(
    'SELECT r.id,r.fecha,r.cliente,r.tecnico,r.equipo,r.tipo,r.modelo,r.serie,r.problema,r.filename,r.size,r.created_at,r.equipment_id,r.tags,u.name AS subido_por ' +
    'FROM reports r JOIN users u ON u.id=r.user_id ' + f.where + ' ORDER BY r.fecha DESC, r.created_at DESC LIMIT ? OFFSET ?'
  ).all(...f.params, limit, offset);
  if (ctx.user.role === 'cliente') items.forEach(x => { delete x.subido_por; });
  send(ctx.res, 200, { total, items });
});

// Historial por equipo: agrupa los informes por cliente, equipo y número de serie
route('GET', '/api/equipos', ctx => {
  needUser(ctx);
  const f = reportFilter(ctx);
  const items = db.prepare(
    "SELECT r.cliente, r.equipo, COALESCE(MAX(NULLIF(r.modelo,'')),'') AS modelo, COALESCE(r.serie,'') AS serie, COUNT(*) AS informes, MAX(r.fecha) AS ultimo " +
    'FROM reports r ' + f.where + " GROUP BY r.cliente, r.equipo, COALESCE(r.serie,'') ORDER BY r.cliente COLLATE NOCASE, r.equipo COLLATE NOCASE, serie LIMIT 2000"
  ).all(...f.params);
  send(ctx.res, 200, { items });
});

route('GET', '/api/reports.zip', ctx => {
  needAdmin(ctx);
  const f = reportFilter(ctx);
  const rows = db.prepare('SELECT r.id,r.fecha,r.cliente,r.filename,r.created_at FROM reports r ' + f.where + ' ORDER BY r.fecha, r.created_at LIMIT 5000').all(...f.params);
  if (!rows.length) throw new HttpError(404, 'No hay informes con esos filtros.');
  const used = new Set(), entries = [];
  for (const r of rows) {
    const file = path.join(PDF_DIR, r.id + '.pdf');
    if (!fs.existsSync(file)) continue;
    const folder = clean(r.cliente, 80).replace(/[\\/:*?"<>|]/g, '-') || 'Sin cliente';
    let name = folder + '/' + r.filename;
    if (used.has(name.toLowerCase())) name = folder + '/' + r.filename.replace(/\.pdf$/i, '') + '_' + r.id.slice(-6) + '.pdf';
    used.add(name.toLowerCase());
    entries.push({ name, data: () => fs.readFileSync(file), date: new Date(r.created_at.replace(' ', 'T') + 'Z') });
  }
  if (!entries.length) throw new HttpError(404, 'Los archivos no se encontraron en el servidor.');
  const zname = 'informes_' + (ctx.query.desde || 'inicio') + '_a_' + (ctx.query.hasta || todayIso()) + '.zip';
  ctx.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="' + zname.replace(/[^\w.\-]/g, '_') + '"', 'Cache-Control': 'private, no-store' });
  writeZip(ctx.res, entries);
});

route('GET', '/api/reports/:id/pdf', ctx => {
  needUser(ctx);
  const id = ctx.params.id;
  if (!ID_RE.test(id)) throw new HttpError(404, 'No encontrado.');
  const r = qRepById.get(id);
  const allowed = r && (ctx.user.role === 'cliente' ? clientCanSeeReport(ctx.user, r) : true);
  if (!allowed) throw new HttpError(404, 'No encontrado.');
  const file = path.join(PDF_DIR, id + '.pdf');
  if (!fs.existsSync(file)) throw new HttpError(404, 'El archivo no está en el servidor.');
  ctx.res.removeHeader('Content-Security-Policy');
  ctx.res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': (ctx.query.download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(r.filename),
    'Cache-Control': 'private, no-store', 'Content-Length': fs.statSync(file).size
  });
  fs.createReadStream(file).pipe(ctx.res);
});

// ---- Gastos
const CATS = ['combustible', 'alimentacion', 'alojamiento', 'transporte', 'peajes', 'repuestos', 'herramientas', 'otros'];
const DOCS = ['boleta', 'factura', 'sin_respaldo'];
const MAX_RECEIPT = 6 * 1024 * 1024;
const qExpById = db.prepare('SELECT * FROM expenses WHERE id=?');
function receiptKind(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  return null;
}
function readExpense(b, existing) {
  const fecha = clean(b.fecha, 10), categoria = clean(b.categoria, 30), doc = clean(b.doc_tipo, 20);
  const monto = Math.round(Number(b.monto));
  if (!DATE_RE.test(fecha)) throw new HttpError(400, 'Fecha inválida.');
  if (fecha > todayIso()) throw new HttpError(400, 'La fecha del gasto no puede ser futura.');
  if (!Number.isFinite(monto) || monto <= 0 || monto > 100000000) throw new HttpError(400, 'El monto debe ser un número mayor a 0 (en pesos).');
  if (!CATS.includes(categoria)) throw new HttpError(400, 'Categoría inválida.');
  if (!DOCS.includes(doc)) throw new HttpError(400, 'Tipo de documento inválido.');
  const just = clean(b.justificacion, 1000);
  if (just.length < 10) throw new HttpError(400, 'La justificación es obligatoria (explique para qué fue el gasto, mínimo 10 caracteres).');
  const rid = clean(b.report_id, 120);
  if (rid && !qRepById.get(rid)) throw new HttpError(400, 'El informe asociado no existe.');
  return { fecha, monto, categoria, doc_tipo: doc, doc_numero: clean(b.doc_numero, 40), proveedor: clean(b.proveedor, 120), cliente: clean(b.cliente, 150), report_id: rid || null, justificacion: just };
}
function saveReceipt(id, b, required) {
  if (!b.comprobante) { if (required) throw new HttpError(400, 'Adjunte la foto del comprobante o elija "sin respaldo".'); return null; }
  if (typeof b.comprobante !== 'string') throw new HttpError(400, 'Comprobante inválido.');
  const buf = Buffer.from(b.comprobante, 'base64');
  const kind = receiptKind(buf);
  if (!kind) throw new HttpError(400, 'El comprobante debe ser una foto (JPG o PNG) o un PDF.');
  if (buf.length > MAX_RECEIPT) throw new HttpError(413, 'El comprobante es demasiado grande (máximo 6 MB).');
  const name = id + '.' + kind, file = path.join(RECEIPT_DIR, name), tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, buf); fs.renameSync(tmp, file);
  return name;
}
route('POST', '/api/expenses', async ctx => {
  const u = needStaff(ctx);
  if (!hit('exp:' + u.id, 200, 60 * 60e3)) throw new HttpError(429, 'Demasiados envíos seguidos.');
  const b = await readJson(ctx.req, 9 * 1024 * 1024);
  const id = String(b.id || '');
  if (!ID_RE.test(id)) throw new HttpError(400, 'Identificador inválido.');
  if (qExpById.get(id)) return send(ctx.res, 200, { ok: true, dup: true });
  const e = readExpense(b);
  const rec = saveReceipt(id, b, e.doc_tipo !== 'sin_respaldo');
  try {
    db.prepare('INSERT INTO expenses(id,user_id,fecha,monto,categoria,doc_tipo,doc_numero,proveedor,cliente,report_id,justificacion,receipt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, u.id, e.fecha, e.monto, e.categoria, e.doc_tipo, e.doc_numero, e.proveedor, e.cliente, e.report_id, e.justificacion, rec);
  } catch (err) { if (rec) try { fs.unlinkSync(path.join(RECEIPT_DIR, rec)); } catch (_) {} throw err; }
  send(ctx.res, 201, { ok: true });
});

function expFilter(ctx) {
  const q = ctx.query, w = [], p = [];
  if (ctx.user.role !== 'admin') { w.push('x.user_id=?'); p.push(ctx.user.id); }
  else if (+q.user) { w.push('x.user_id=?'); p.push(+q.user); }
  if (DATE_RE.test(q.desde || '')) { w.push('x.fecha>=?'); p.push(q.desde); }
  if (DATE_RE.test(q.hasta || '')) { w.push('x.fecha<=?'); p.push(q.hasta); }
  if (['pendiente', 'aprobado', 'rechazado'].includes(q.estado)) { w.push('x.estado=?'); p.push(q.estado); }
  if (CATS.includes(q.categoria)) { w.push('x.categoria=?'); p.push(q.categoria); }
  const cl = clean(q.cliente, 100);
  if (cl) { w.push("x.cliente LIKE ? ESCAPE '\\'"); p.push(likeEsc(cl)); }
  return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', params: p };
}
const EXP_COLS = 'x.id,x.user_id,u.name AS tecnico,x.fecha,x.monto,x.categoria,x.doc_tipo,x.doc_numero,x.proveedor,x.cliente,x.report_id,x.justificacion,(x.receipt IS NOT NULL) AS tiene_comprobante,x.estado,x.motivo,x.revisado_at,rv.name AS revisado_por,x.created_at';
const EXP_FROM = 'FROM expenses x JOIN users u ON u.id=x.user_id LEFT JOIN users rv ON rv.id=x.revisado_por ';

route('GET', '/api/expenses', ctx => {
  needStaff(ctx);
  const f = expFilter(ctx);
  const limit = Math.min(1000, Math.max(1, +ctx.query.limit || 300)), offset = Math.max(0, +ctx.query.offset || 0);
  const total = db.prepare('SELECT COUNT(*) AS n FROM expenses x ' + f.where).get(...f.params).n;
  const items = db.prepare('SELECT ' + EXP_COLS + ' ' + EXP_FROM + f.where + ' ORDER BY x.fecha DESC, x.created_at DESC LIMIT ? OFFSET ?').all(...f.params, limit, offset);
  send(ctx.res, 200, { total, items });
});

route('GET', '/api/expenses/summary', ctx => {
  needStaff(ctx);
  const f = expFilter(ctx);
  const grp = col => db.prepare('SELECT ' + col + ' AS k, COUNT(*) AS n, SUM(x.monto) AS total FROM expenses x JOIN users u ON u.id=x.user_id ' + (f.where ? f.where + " AND x.estado<>'rechazado'" : "WHERE x.estado<>'rechazado'") + ' GROUP BY k ORDER BY total DESC').all(...f.params);
  const porEstado = db.prepare('SELECT x.estado AS k, COUNT(*) AS n, SUM(x.monto) AS total FROM expenses x ' + f.where + ' GROUP BY k').all(...f.params);
  send(ctx.res, 200, {
    nota: 'Los totales por categoría, técnico y cliente excluyen los gastos rechazados.',
    categoria: grp('x.categoria'), tecnico: grp('u.name'), cliente: grp("COALESCE(NULLIF(x.cliente,''),'(sin cliente)')"), estado: porEstado
  });
});

function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // evita fórmulas en Excel
  return '"' + s.replace(/"/g, '""') + '"';
}
route('GET', '/api/expenses.csv', ctx => {
  needAdmin(ctx);
  const f = expFilter(ctx);
  const rows = db.prepare('SELECT ' + EXP_COLS + ' ' + EXP_FROM + f.where + ' ORDER BY x.fecha, x.created_at LIMIT 20000').all(...f.params);
  const head = ['Fecha', 'Técnico', 'Monto CLP', 'Categoría', 'Documento', 'N° documento', 'Proveedor', 'Cliente', 'Justificación', 'Estado', 'Motivo rechazo', 'Revisado por', 'Fecha revisión', 'Comprobante', 'ID'];
  const lines = [head.map(csvCell).join(';')];
  for (const r of rows) lines.push([r.fecha, r.tecnico, r.monto, r.categoria, r.doc_tipo, r.doc_numero, r.proveedor, r.cliente, r.justificacion, r.estado, r.motivo, r.revisado_por, r.revisado_at, r.tiene_comprobante ? 'Sí' : 'No', r.id].map(csvCell).join(';'));
  const body = Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8');
  send(ctx.res, 200, body, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="gastos_' + (ctx.query.desde || 'inicio') + '_a_' + (ctx.query.hasta || todayIso()) + '.csv"', 'Cache-Control': 'private, no-store' });
});

function ownExpense(ctx) {
  const u = needStaff(ctx);
  if (!ID_RE.test(ctx.params.id)) throw new HttpError(404, 'No encontrado.');
  const x = qExpById.get(ctx.params.id);
  if (!x || (u.role !== 'admin' && x.user_id !== u.id)) throw new HttpError(404, 'No encontrado.');
  return x;
}
route('POST', '/api/expenses/scan', async ctx => {
  const u = needStaff(ctx);
  if (!hit('scan:' + u.id, 60, 60 * 60e3)) throw new HttpError(429, 'Demasiadas lecturas seguidas. Intente más tarde.');
  const b = await readJson(ctx.req, 10 * 1024 * 1024);
  if (typeof b.file !== 'string' || !b.file) throw new HttpError(400, 'Falta el archivo.');
  const buf = Buffer.from(b.file, 'base64'), kind = receiptKind(buf);
  if (!kind) throw new HttpError(400, 'Debe ser una foto (JPG o PNG) o un PDF.');
  if (buf.length > MAX_RECEIPT) throw new HttpError(413, 'El archivo es demasiado grande (máximo 6 MB).');
  let r;
  try { r = await scanReceipt(buf, kind); }
  catch (e) {
    if (e && e.noOcr) throw new HttpError(503, 'La lectura de fotos no está instalada en el servidor. Complete los datos a mano.');
    throw new HttpError(502, 'No se pudo leer el comprobante. Complete los datos a mano.');
  }
  const d = r.data, out = {};
  if (DATE_RE.test(d.fecha) && d.fecha <= todayIso()) out.fecha = d.fecha;
  if (+d.monto > 0) out.monto = d.monto;
  if (['boleta', 'factura'].includes(d.doc_tipo)) out.doc_tipo = d.doc_tipo;
  if (d.doc_numero) out.doc_numero = clean(d.doc_numero, 40);
  if (d.proveedor) out.proveedor = clean(d.proveedor, 120);
  if (CATS.includes(d.categoria)) out.categoria = d.categoria;
  if (!Object.keys(out).length) throw new HttpError(422, r.chars ? 'No se reconocieron datos en el comprobante. Complételos a mano.' : 'No se pudo leer texto en el comprobante (¿foto borrosa o PDF escaneado?). Complete los datos a mano.');
  send(ctx.res, 200, { ok: true, data: out });
});
route('GET', '/api/expenses/:id/receipt', ctx => {
  const x = ownExpense(ctx);
  if (!x.receipt) throw new HttpError(404, 'Este gasto no tiene comprobante.');
  const file = path.join(RECEIPT_DIR, x.receipt);
  if (!fs.existsSync(file)) throw new HttpError(404, 'El archivo no está en el servidor.');
  const ext = path.extname(file).slice(1);
  ctx.res.removeHeader('Content-Security-Policy');
  ctx.res.writeHead(200, { 'Content-Type': ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : 'image/jpeg', 'Content-Disposition': 'inline', 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'", 'Cache-Control': 'private, no-store', 'Content-Length': fs.statSync(file).size });
  fs.createReadStream(file).pipe(ctx.res);
});

// El técnico puede corregir un gasto pendiente o rechazado; vuelve a quedar pendiente.
route('PUT', '/api/expenses/:id', async ctx => {
  const x = ownExpense(ctx);
  if (x.user_id !== ctx.user.id) throw new HttpError(403, 'Solo el autor puede editar el gasto.');
  if (x.estado === 'aprobado') throw new HttpError(409, 'Un gasto aprobado no se puede modificar.');
  const b = await readJson(ctx.req, 9 * 1024 * 1024);
  const e = readExpense(b);
  let rec = x.receipt;
  const nr = saveReceipt(x.id, b, false);
  if (nr) { if (rec && rec !== nr) try { fs.unlinkSync(path.join(RECEIPT_DIR, rec)); } catch (_) {} rec = nr; }
  if (e.doc_tipo !== 'sin_respaldo' && !rec) throw new HttpError(400, 'Adjunte la foto del comprobante o elija "sin respaldo".');
  db.prepare("UPDATE expenses SET fecha=?,monto=?,categoria=?,doc_tipo=?,doc_numero=?,proveedor=?,cliente=?,report_id=?,justificacion=?,receipt=?,estado='pendiente',motivo=NULL,revisado_por=NULL,revisado_at=NULL WHERE id=?")
    .run(e.fecha, e.monto, e.categoria, e.doc_tipo, e.doc_numero, e.proveedor, e.cliente, e.report_id, e.justificacion, rec, x.id);
  send(ctx.res, 200, { ok: true });
});

route('DELETE', '/api/expenses/:id', ctx => {
  const x = ownExpense(ctx);
  if (x.user_id !== ctx.user.id) throw new HttpError(403, 'Solo el autor puede eliminar el gasto.');
  if (x.estado === 'aprobado') throw new HttpError(409, 'Un gasto aprobado no se puede eliminar.');
  db.prepare('DELETE FROM expenses WHERE id=?').run(x.id);
  if (x.receipt) try { fs.unlinkSync(path.join(RECEIPT_DIR, x.receipt)); } catch (_) {}
  send(ctx.res, 200, { ok: true });
});

route('POST', '/api/expenses/:id/review', async ctx => {
  const me = needAdmin(ctx);
  if (!ID_RE.test(ctx.params.id)) throw new HttpError(404, 'No encontrado.');
  const x = qExpById.get(ctx.params.id);
  if (!x) throw new HttpError(404, 'No encontrado.');
  const b = await readJson(ctx.req);
  const estado = b.estado, motivo = clean(b.motivo, 500);
  if (!['aprobado', 'rechazado', 'pendiente'].includes(estado)) throw new HttpError(400, 'Estado inválido.');
  if (estado === 'rechazado' && motivo.length < 5) throw new HttpError(400, 'Indique el motivo del rechazo.');
  if (estado !== 'pendiente' && x.user_id === me.id && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1").get().n > 1)
    throw new HttpError(403, 'Otro administrador debe revisar sus propios gastos.');
  db.prepare('UPDATE expenses SET estado=?, motivo=?, revisado_por=?, revisado_at=? WHERE id=?')
    .run(estado, estado === 'rechazado' ? motivo : null, estado === 'pendiente' ? null : me.id, estado === 'pendiente' ? null : new Date().toISOString().replace('T', ' ').slice(0, 19), x.id);
  send(ctx.res, 200, { ok: true });
});

// ---- Fondos por rendir (el administrador entrega o recibe de vuelta dinero; el saldo descuenta los gastos)
function balanceRows(whereUser, params) {
  return db.prepare(
    "SELECT u.id AS user_id, u.name AS tecnico, " +
    "COALESCE((SELECT SUM(monto) FROM funds WHERE user_id=u.id AND monto>0),0) AS entregado, " +
    "COALESCE((SELECT -SUM(monto) FROM funds WHERE user_id=u.id AND monto<0),0) AS devuelto, " +
    "COALESCE((SELECT SUM(monto) FROM expenses WHERE user_id=u.id AND estado<>'rechazado'),0) AS gastado, " +
    "COALESCE((SELECT SUM(monto) FROM expenses WHERE user_id=u.id AND estado='aprobado'),0) AS aprobado " +
    "FROM users u WHERE u.role<>'cliente' " + whereUser + " ORDER BY u.name COLLATE NOCASE"
  ).all(...params).map(r => Object.assign(r, { saldo: r.entregado - r.devuelto - r.gastado }));
}
route('GET', '/api/funds/balance', ctx => {
  const u = needStaff(ctx);
  const rows = u.role === 'admin' ? balanceRows('AND u.active=1', []) : balanceRows('AND u.id=?', [u.id]);
  send(ctx.res, 200, { items: rows });
});
route('GET', '/api/funds', ctx => {
  const u = needStaff(ctx);
  const w = [], p = [];
  if (u.role !== 'admin') { w.push('f.user_id=?'); p.push(u.id); } else if (+ctx.query.user) { w.push('f.user_id=?'); p.push(+ctx.query.user); }
  const items = db.prepare('SELECT f.id,f.user_id,t.name AS tecnico,f.fecha,f.monto,f.nota,c.name AS registrado_por,f.created_at FROM funds f JOIN users t ON t.id=f.user_id JOIN users c ON c.id=f.created_by ' + (w.length ? 'WHERE ' + w.join(' AND ') : '') + ' ORDER BY f.fecha DESC, f.id DESC LIMIT 500').all(...p);
  send(ctx.res, 200, { items });
});
route('POST', '/api/funds', async ctx => {
  const me = needAdmin(ctx);
  const b = await readJson(ctx.req);
  const target = db.prepare("SELECT id FROM users WHERE id=? AND role<>'cliente' AND active=1").get(+b.user_id);
  if (!target) throw new HttpError(400, 'Elija un técnico válido.');
  const fecha = clean(b.fecha, 10) || todayIso();
  if (!DATE_RE.test(fecha)) throw new HttpError(400, 'Fecha inválida.');
  const m = Math.round(Number(b.monto));
  if (!Number.isFinite(m) || m <= 0 || m > 100000000) throw new HttpError(400, 'El monto debe ser mayor a 0 (en pesos).');
  const tipo = b.tipo === 'devolucion' ? 'devolucion' : 'entrega';
  const nota = clean(b.nota, 200);
  db.prepare('INSERT INTO funds(user_id,fecha,monto,nota,created_by) VALUES(?,?,?,?,?)').run(target.id, fecha, tipo === 'devolucion' ? -m : m, nota, me.id);
  send(ctx.res, 201, { ok: true });
});
route('DELETE', '/api/funds/:id', ctx => {
  needAdmin(ctx);
  const r = db.prepare('DELETE FROM funds WHERE id=?').run(+ctx.params.id);
  if (!r.changes) throw new HttpError(404, 'No encontrado.');
  send(ctx.res, 200, { ok: true });
});

// ---- Usuarios (solo administradores)
route('GET', '/api/users', ctx => {
  needAdmin(ctx);
  const items = db.prepare("SELECT id,rut,name,role,cliente,active,must_change,created_at,(SELECT COUNT(*) FROM reports WHERE user_id=users.id) AS informes FROM users ORDER BY name COLLATE NOCASE").all();
  send(ctx.res, 200, { items });
});

route('POST', '/api/users', async ctx => {
  needAdmin(ctx);
  const b = await readJson(ctx.req);
  const rut = sec.normRut(b.rut), name = clean(b.name, 100), role = ['admin', 'cliente'].includes(b.role) ? b.role : 'tecnico', cliente = role === 'cliente' ? clean(b.cliente, 150) : null;
  if (!rut) throw new HttpError(400, 'RUT inválido. Revise el dígito verificador.');
  if (!name) throw new HttpError(400, 'Falta el nombre.');
  if (role === 'cliente' && !cliente) throw new HttpError(400, 'Indique a qué cliente pertenece la cuenta.');
  const err = sec.passwordError(b.password, rut);
  if (err) throw new HttpError(400, err);
  if (db.prepare('SELECT 1 FROM users WHERE rut=?').get(rut)) throw new HttpError(409, 'Ya existe un usuario con ese RUT.');
  const r = db.prepare('INSERT INTO users(rut,name,role,cliente,pass_hash,must_change) VALUES(?,?,?,?,?,1)').run(rut, name, role, cliente, sec.hashPassword(String(b.password)));
  equipos.linkClientUsers(db);
  send(ctx.res, 201, { ok: true, id: Number(r.lastInsertRowid) });
});

route('PATCH', '/api/users/:id', async ctx => {
  const me = needAdmin(ctx);
  const id = +ctx.params.id;
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) throw new HttpError(404, 'Usuario no encontrado.');
  const b = await readJson(ctx.req);
  const name = b.name !== undefined ? clean(b.name, 100) : u.name;
  const role = b.role !== undefined ? (['admin', 'cliente'].includes(b.role) ? b.role : 'tecnico') : u.role;
  const cliente = role === 'cliente' ? (b.cliente !== undefined ? clean(b.cliente, 150) : u.cliente) : null;
  if (role === 'cliente' && !cliente) throw new HttpError(400, 'Indique a qué cliente pertenece la cuenta.');
  const active = b.active !== undefined ? (b.active ? 1 : 0) : u.active;
  if (!name) throw new HttpError(400, 'El nombre no puede estar vacío.');
  if (id === me.id && (!active || role !== 'admin')) throw new HttpError(400, 'No puede desactivarse ni quitarse el rol de administrador a sí mismo.');
  const adminsAfter = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1 AND id<>?").get(id).n + (role === 'admin' && active ? 1 : 0);
  if (adminsAfter < 1) throw new HttpError(400, 'Debe quedar al menos un administrador activo.');
  let hash = u.pass_hash, must = u.must_change, ver = u.token_ver;
  if (b.password !== undefined) {
    const err = sec.passwordError(b.password, u.rut);
    if (err) throw new HttpError(400, err);
    hash = sec.hashPassword(String(b.password)); must = 1; ver++;
  }
  if (!active && u.active) ver++;
  if ((role !== u.role || cliente !== u.cliente) && u.active) ver++;
  db.prepare('UPDATE users SET name=?, role=?, cliente=?, active=?, pass_hash=?, must_change=?, token_ver=? WHERE id=?').run(name, role, cliente, active, hash, must, ver, id);
  if (cliente !== u.cliente) db.prepare('UPDATE users SET client_id=NULL WHERE id=?').run(id);
  equipos.linkClientUsers(db);
  send(ctx.res, 200, { ok: true });
});

// ------------------------------------------------------------------ Equipos y clientes
const etiquetas = require('./lib/etiquetas');
const EQ_SELECT = 'SELECT e.*, c.nombre AS cliente, ' +
  '(SELECT COUNT(*) FROM reports r WHERE r.equipment_id=e.id) AS informes, ' +
  '(SELECT MAX(r.fecha) FROM reports r WHERE r.equipment_id=e.id) AS ultimo_informe ' +
  'FROM equipment e JOIN clients c ON c.id=e.client_id ';
function eqView(e, user) {
  const o = Object.assign({}, e, { prev_estado: equipos.prevStatus(e) });
  delete o.serie_norm;
  if (user.role === 'cliente') { delete o.observaciones; delete o.por_revisar; delete o.created_by; }
  return o;
}
function eqOr404(ctx, id) {
  const e = db.prepare(EQ_SELECT + 'WHERE e.id=?').get(+id);
  if (!e) throw new HttpError(404, 'Equipo no encontrado.');
  if (ctx.user.role === 'cliente' && e.client_id !== ctx.user.client_id) throw new HttpError(404, 'Equipo no encontrado.');
  return e;
}
const EQ_TEXT = ['servicio', 'ubicacion', 'tipo', 'fabricante', 'modelo', 'serie', 'observaciones'];
function eqFields(b) {
  const o = {};
  for (const k of EQ_TEXT) if (b[k] !== undefined) o[k] = clean(b[k], k === 'observaciones' ? 1000 : 150) || null;
  if (b.estado !== undefined) { if (!equipos.ESTADOS.includes(b.estado)) throw new HttpError(400, 'Estado de equipo inválido.'); o.estado = b.estado; }
  for (const k of ['ultimo_prev', 'proximo_prev']) if (b[k] !== undefined) {
    if (b[k] === '' || b[k] === null) o[k] = null; else if (DATE_RE.test(b[k])) o[k] = b[k]; else throw new HttpError(400, 'Fecha inválida.');
  }
  if (b.frecuencia_meses !== undefined) {
    if (b.frecuencia_meses === '' || b.frecuencia_meses === null) o.frecuencia_meses = null;
    else { const n = Math.floor(+b.frecuencia_meses); if (!(n >= 1 && n <= 120)) throw new HttpError(400, 'La frecuencia debe estar entre 1 y 120 meses.'); o.frecuencia_meses = n; }
  }
  return o;
}

route('GET', '/api/clients', ctx => {
  needUser(ctx);
  const own = ctx.user.role === 'cliente';
  const items = db.prepare('SELECT c.id, c.nombre, (SELECT COUNT(*) FROM equipment e WHERE e.client_id=c.id) AS equipos, ' +
    '(SELECT COUNT(*) FROM users u WHERE u.client_id=c.id) AS usuarios FROM clients c WHERE c.activo=1 ' + (own ? 'AND c.id=? ' : '') + 'ORDER BY c.nombre COLLATE NOCASE')
    .all(...(own ? [ctx.user.client_id || -1] : []));
  if (own) items.forEach(x => { delete x.usuarios; });
  send(ctx.res, 200, { items });
});
route('POST', '/api/clients', async ctx => {
  const me = needAdmin(ctx);
  const nombre = clean((await readJson(ctx.req)).nombre, 150);
  if (!nombre) throw new HttpError(400, 'Falta el nombre del cliente.');
  if (db.prepare('SELECT 1 FROM clients WHERE nombre_norm=?').get(equipos.normName(nombre))) throw new HttpError(409, 'Ya existe un cliente con ese nombre.');
  const id = equipos.getOrCreateClient(db, nombre);
  equipos.audit(db, me.id, 'crear', 'cliente', id, { nombre });
  equipos.linkClientUsers(db);
  send(ctx.res, 201, { ok: true, id });
});
route('PATCH', '/api/clients/:id', async ctx => {
  const me = needAdmin(ctx);
  const c = db.prepare('SELECT * FROM clients WHERE id=?').get(+ctx.params.id);
  if (!c) throw new HttpError(404, 'Cliente no encontrado.');
  const nombre = clean((await readJson(ctx.req)).nombre, 150);
  if (!nombre) throw new HttpError(400, 'Falta el nombre del cliente.');
  const nn = equipos.normName(nombre), other = db.prepare('SELECT id FROM clients WHERE nombre_norm=? AND id<>?').get(nn, c.id);
  if (other) throw new HttpError(409, 'Ya existe otro cliente con ese nombre. Use "Fusionar" para unirlos.');
  db.prepare('UPDATE clients SET nombre=?, nombre_norm=? WHERE id=?').run(nombre, nn, c.id);
  equipos.audit(db, me.id, 'editar', 'cliente', c.id, { antes: c.nombre, despues: nombre });
  send(ctx.res, 200, { ok: true });
});
// Fusiona el cliente :id dentro de "into": mueve equipos y cuentas de usuario
route('POST', '/api/clients/:id/merge', async ctx => {
  const me = needAdmin(ctx);
  const from = db.prepare('SELECT * FROM clients WHERE id=?').get(+ctx.params.id);
  const into = db.prepare('SELECT * FROM clients WHERE id=?').get(+(await readJson(ctx.req)).into);
  if (!from || !into || from.id === into.id) throw new HttpError(400, 'Cliente de origen o destino inválido.');
  const clash = db.prepare('SELECT a.codigo AS a, b.codigo AS b FROM equipment a JOIN equipment b ON b.serie_norm=a.serie_norm AND b.client_id=? WHERE a.client_id=? AND a.serie_norm<>\'\'').all(into.id, from.id);
  if (clash.length) throw new HttpError(409, 'No se puede fusionar: hay equipos con el mismo N° de serie (' + clash.slice(0, 5).map(x => x.a + ' y ' + x.b).join(', ') + '). Revíselos primero.');
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE equipment SET client_id=?, updated_at=datetime(\'now\') WHERE client_id=?').run(into.id, from.id);
    db.prepare('UPDATE users SET client_id=?, cliente=? WHERE client_id=?').run(into.id, into.nombre, from.id);
    db.prepare('DELETE FROM clients WHERE id=?').run(from.id);
    equipos.audit(db, me.id, 'fusionar', 'cliente', into.id, { desde: from.nombre, hacia: into.nombre });
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  send(ctx.res, 200, { ok: true });
});

route('GET', '/api/equipment', ctx => {
  needUser(ctx);
  const q = ctx.query, w = [], p = [];
  if (ctx.user.role === 'cliente') { w.push('e.client_id=?'); p.push(ctx.user.client_id || -1); }
  else if (+q.client_id) { w.push('e.client_id=?'); p.push(+q.client_id); }
  if (equipos.ESTADOS.includes(q.estado)) { w.push('e.estado=?'); p.push(q.estado); }
  if (q.revisar === '1' && ctx.user.role !== 'cliente') w.push('e.por_revisar=1');
  const t = clean(q.q, 100);
  if (t) {
    const cols = ['e.codigo', 'e.modelo', 'e.serie', 'e.tipo', 'e.fabricante', 'e.servicio', 'e.ubicacion', 'c.nombre'];
    w.push('(' + cols.map(c => c + " LIKE ? ESCAPE '\\'").join(' OR ') + ')'); cols.forEach(() => p.push(likeEsc(t)));
  }
  let items = db.prepare(EQ_SELECT + (w.length ? 'WHERE ' + w.join(' AND ') + ' ' : '') + 'ORDER BY c.nombre COLLATE NOCASE, e.tipo COLLATE NOCASE, e.codigo LIMIT 3000').all(...p).map(e => eqView(e, ctx.user));
  if (['vencido', 'por_vencer', 'sin_programar', 'al_dia'].includes(q.prev)) items = items.filter(e => e.prev_estado === q.prev);
  const resumen = { total: items.length, vencido: 0, por_vencer: 0, sin_programar: 0, al_dia: 0, por_revisar: 0 };
  items.forEach(e => { resumen[e.prev_estado]++; if (e.por_revisar) resumen.por_revisar++; });
  send(ctx.res, 200, { items, resumen });
});


// ---- Página pública del QR: datos mínimos, sin sesión
const CONTACTOS = (() => { try { return JSON.parse(process.env.CONTACTOS_JSON); } catch (_) { return [{ nombre: 'Armando Soarzo', tel: '+56990017155' }, { nombre: 'Marcelo Soarzo', tel: '+56942563247' }]; } })();
const PID_RE = /^[2-9A-HJKMNP-Z]{10}$/;
route('GET', '/api/public/equipment/:pid', ctx => {
  if (!hit('pub:' + clientIp(ctx.req), 120, 10 * 60e3)) throw new HttpError(429, 'Demasiadas consultas seguidas. Intente en unos minutos.');
  const pid = String(ctx.params.pid || '').toUpperCase();
  const e = PID_RE.test(pid) && db.prepare('SELECT codigo,tipo,fabricante,modelo FROM equipment WHERE public_id=?').get(pid);
  if (!e) throw new HttpError(404, 'Este código no corresponde a un equipo registrado.');
  send(ctx.res, 200, { codigo: e.codigo, tipo: e.tipo, equipo: [e.fabricante, e.modelo].filter(Boolean).join(' ') || null, contactos: CONTACTOS });
});
// Con sesión: ficha completa si el usuario tiene acceso (personal SOIM o el cliente dueño)
route('GET', '/api/equipment/by-public/:pid', ctx => {
  needUser(ctx);
  const pid = String(ctx.params.pid || '').toUpperCase();
  const row = PID_RE.test(pid) && db.prepare('SELECT id FROM equipment WHERE public_id=?').get(pid);
  if (!row) throw new HttpError(404, 'Equipo no encontrado.');
  const e = eqOr404(ctx, row.id);
  const informes = db.prepare('SELECT id,fecha,tipo,tecnico,problema,tags FROM reports WHERE equipment_id=? ORDER BY fecha DESC, created_at DESC').all(e.id);
  send(ctx.res, 200, { equipo: eqView(e, ctx.user), informes, rol: ctx.user.role });
});


route('GET', '/api/audit', ctx => {
  needAdmin(ctx);
  const q = ctx.query, w = [], p = [];
  if (['equipo', 'cliente', 'informe'].includes(q.entidad)) { w.push('a.entidad=?'); p.push(q.entidad); }
  if (clean(q.accion, 40)) { w.push('a.accion=?'); p.push(clean(q.accion, 40)); }
  if (DATE_RE.test(q.desde || '')) { w.push('a.created_at>=?'); p.push(q.desde + ' 00:00:00'); }
  if (DATE_RE.test(q.hasta || '')) { w.push('a.created_at<=?'); p.push(q.hasta + ' 23:59:59'); }
  const t = clean(q.q, 100);
  if (t) { w.push("(a.detalle LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR e.codigo LIKE ? ESCAPE '\\')"); p.push(likeEsc(t), likeEsc(t), likeEsc(t)); }
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const from = "FROM audit_log a LEFT JOIN users u ON u.id=a.user_id LEFT JOIN equipment e ON a.entidad='equipo' AND e.id=CAST(a.entidad_id AS INTEGER) ";
  const limit = Math.min(500, Math.max(1, +q.limit || 100)), offset = Math.max(0, +q.offset || 0);
  const total = db.prepare('SELECT COUNT(*) n ' + from + where).get(...p).n;
  const items = db.prepare('SELECT a.id,a.created_at,a.accion,a.entidad,a.entidad_id,a.detalle,u.name AS usuario,e.codigo ' + from + where + ' ORDER BY a.id DESC LIMIT ? OFFSET ?').all(...p, limit, offset);
  send(ctx.res, 200, { total, items });
});

route('GET', '/api/equipment/meta', ctx => { needUser(ctx); send(ctx.res, 200, { tipos: equipos.TIPOS, estados: equipos.ESTADOS }); });

route('GET', '/api/equipment/import', ctx => {
  needAdmin(ctx);
  const plan = equipos.planImport(db);
  send(ctx.res, 200, {
    equipos: plan.equipos.map(e => ({ cliente: e.cliente, serie: e.serie, tipo: e.tipo, modelo: e.modelo, ultimo_prev: e.ultimo_prev, informes: e.report_ids.length })),
    sin_serie: plan.sinSerie.length
  });
});
route('POST', '/api/equipment/import', ctx => {
  const me = needAdmin(ctx);
  const r = equipos.applyImport(db, me.id);
  equipos.audit(db, me.id, 'importacion', 'equipo', null, r);
  send(ctx.res, 200, Object.assign({ ok: true }, r));
});

route('GET', '/api/equipment.csv', ctx => {
  const me = needAdmin(ctx);
  equipos.audit(db, me.id, 'exportar_inventario', 'equipo', null, null);
  const rows = db.prepare(EQ_SELECT + 'ORDER BY c.nombre COLLATE NOCASE, e.codigo').all();
  const head = ['Código', 'Cliente', 'Servicio', 'Ubicación', 'Tipo', 'Fabricante', 'Modelo', 'N° serie', 'Estado', 'Último preventivo', 'Frecuencia (meses)', 'Próximo preventivo', 'Situación preventivo', 'Informes', 'Por revisar', 'Observaciones', 'URL del QR'];
  const lines = [head.map(csvCell).join(';')];
  for (const e of rows) lines.push([e.codigo, e.cliente, e.servicio, e.ubicacion, e.tipo, e.fabricante, e.modelo, e.serie, e.estado, e.ultimo_prev, e.frecuencia_meses, e.proximo_prev, equipos.prevStatus(e), e.informes, e.por_revisar ? 'Sí' : 'No', e.observaciones, etiquetas.urlFor(e)].map(csvCell).join(';'));
  send(ctx.res, 200, Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="inventario_equipos_' + todayIso() + '.csv"', 'Cache-Control': 'private, no-store' });
});

// Etiquetas: varias en una hoja (ids=1,2,3) o una sola
function sendLabels(ctx, ids) {
  const fmt = ctx.query.fmt || '70x50';
  if (!etiquetas.FORMATOS[fmt] && !etiquetas.HOJAS[fmt]) throw new HttpError(400, 'Formato de etiqueta desconocido.');
  const items = ids.map(id => db.prepare('SELECT * FROM equipment WHERE id=?').get(id)).filter(Boolean);
  if (!items.length) throw new HttpError(404, 'No hay equipos para imprimir.');
  if (items.length > 300) throw new HttpError(400, 'Máximo 300 etiquetas por archivo.');
  const kind = ctx.query.tipo === 'svg' ? 'svg' : 'pdf';
  equipos.audit(db, ctx.user.id, 'descargar_etiqueta', 'equipo', items.length === 1 ? items[0].id : null, { formato: fmt, cantidad: items.length, codigos: items.slice(0, 20).map(i => i.codigo) });
  if (kind === 'svg') {
    if (items.length !== 1 || !etiquetas.FORMATOS[fmt]) throw new HttpError(400, 'El SVG es de una sola etiqueta.');
    return send(ctx.res, 200, Buffer.from(etiquetas.labelSvg(items[0], fmt), 'utf8'), { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + items[0].codigo + '.svg"', 'Cache-Control': 'private, no-store' });
  }
  const buf = etiquetas.labelsPdf(items, fmt);
  ctx.res.removeHeader('Content-Security-Policy');
  send(ctx.res, 200, buf, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="' + (items.length === 1 ? items[0].codigo : 'etiquetas') + '_' + fmt + '.pdf"', 'Cache-Control': 'private, no-store' });
}
route('GET', '/api/equipment/labels', ctx => {
  needStaff(ctx);
  const ids = String(ctx.query.ids || '').split(',').map(x => +x).filter(x => x > 0).slice(0, 300);
  sendLabels(ctx, ids);
});
route('GET', '/api/equipment/:id/label', ctx => { needStaff(ctx); sendLabels(ctx, [+ctx.params.id]); });

route('GET', '/api/equipment/:id', ctx => {
  needUser(ctx);
  const e = eqOr404(ctx, ctx.params.id);
  const reports = db.prepare('SELECT id,fecha,tipo,tecnico,problema,filename,tags FROM reports WHERE equipment_id=? ORDER BY fecha DESC, created_at DESC').all(e.id);
  const out = { equipo: eqView(e, ctx.user), informes: reports, url_qr: etiquetas.urlFor(e) };
  if (ctx.user.role === 'admin') out.auditoria = db.prepare("SELECT a.created_at, a.accion, a.detalle, u.name AS usuario FROM audit_log a LEFT JOIN users u ON u.id=a.user_id WHERE a.entidad='equipo' AND a.entidad_id=? ORDER BY a.id DESC LIMIT 100").all(String(e.id));
  send(ctx.res, 200, out);
});

route('POST', '/api/equipment', async ctx => {
  const me = needStaff(ctx);
  const b = await readJson(ctx.req);
  let client_id = +b.client_id;
  if (!client_id && b.cliente_nombre) client_id = equipos.getOrCreateClient(db, clean(b.cliente_nombre, 150)) || 0; // nombre de la lista de clientes de la app
  if (!db.prepare('SELECT 1 FROM clients WHERE id=? AND activo=1').get(client_id)) throw new HttpError(400, 'Elija el cliente.');
  let f = eqFields(b);
  if (me.role !== 'admin') { // técnico en terreno: datos mínimos, queda por revisar
    f = { tipo: f.tipo, modelo: f.modelo, serie: f.serie, ubicacion: f.ubicacion, servicio: f.servicio };
    if (!f.tipo) throw new HttpError(400, 'Indique el tipo de equipo.');
    f.por_revisar = 1;
  } else f.por_revisar = b.por_revisar ? 1 : 0;
  if (!f.tipo && !f.modelo) throw new HttpError(400, 'Indique al menos el tipo o el modelo del equipo.');
  try {
    const r = equipos.createEquipment(db, Object.assign({ client_id }, f), me.id);
    send(ctx.res, 201, { ok: true, id: r.id, codigo: r.codigo, public_id: r.public_id });
  } catch (e) { if (e.dup) throw new HttpError(409, e.message); throw e; }
});

route('PATCH', '/api/equipment/:id', async ctx => {
  const me = needAdmin(ctx);
  const e = db.prepare('SELECT * FROM equipment WHERE id=?').get(+ctx.params.id);
  if (!e) throw new HttpError(404, 'Equipo no encontrado.');
  const b = await readJson(ctx.req), f = eqFields(b), upd = Object.assign({}, f);
  if (b.client_id !== undefined) {
    if (!db.prepare('SELECT 1 FROM clients WHERE id=? AND activo=1').get(+b.client_id)) throw new HttpError(400, 'Cliente inválido.');
    upd.client_id = +b.client_id;
  }
  if (b.por_revisar !== undefined) upd.por_revisar = b.por_revisar ? 1 : 0;
  const next = Object.assign({}, e, upd);
  if ('serie' in upd || 'client_id' in upd) {
    next.serie_norm = equipos.normSerie(next.serie); upd.serie_norm = next.serie_norm;
    if (next.serie_norm) {
      const dup = db.prepare('SELECT codigo FROM equipment WHERE client_id=? AND serie_norm=? AND id<>?').get(next.client_id, next.serie_norm, e.id);
      if (dup) throw new HttpError(409, 'Ya existe un equipo con ese N° de serie en este cliente (' + dup.codigo + ').');
    }
  }
  if (b.proximo_prev === undefined && ('ultimo_prev' in upd || 'frecuencia_meses' in upd)) {
    upd.proximo_prev = next.frecuencia_meses && next.ultimo_prev ? equipos.addMonths(next.ultimo_prev, next.frecuencia_meses) : (next.frecuencia_meses ? next.proximo_prev : null);
  }
  const keys = Object.keys(upd);
  if (!keys.length) return send(ctx.res, 200, { ok: true });
  const diff = {};
  keys.forEach(k => { if (k !== 'serie_norm' && String(e[k] ?? '') !== String(upd[k] ?? '')) diff[k] = [e[k], upd[k]]; });
  db.prepare('UPDATE equipment SET ' + keys.map(k => k + '=?').join(',') + ", updated_at=datetime('now') WHERE id=?").run(...keys.map(k => upd[k]), e.id);
  if (Object.keys(diff).length) equipos.audit(db, me.id, 'editar', 'equipo', e.id, diff);
  send(ctx.res, 200, { ok: true });
});

// Asociar (o quitar) un informe existente a un equipo. El PDF no se toca.
route('PUT', '/api/reports/:id/equipment', async ctx => {
  const me = needAdmin(ctx);
  if (!ID_RE.test(ctx.params.id)) throw new HttpError(404, 'No encontrado.');
  const r = qRepById.get(ctx.params.id);
  if (!r) throw new HttpError(404, 'No encontrado.');
  const b = await readJson(ctx.req), eid = b.equipment_id == null ? null : +b.equipment_id;
  if (eid !== null && !db.prepare('SELECT 1 FROM equipment WHERE id=?').get(eid)) throw new HttpError(400, 'Equipo inválido.');
  db.prepare('UPDATE reports SET equipment_id=? WHERE id=?').run(eid, r.id);
  equipos.audit(db, me.id, eid ? 'asociar_informe' : 'desasociar_informe', 'equipo', eid || r.equipment_id, { informe: r.id, antes: r.equipment_id, despues: eid });
  send(ctx.res, 200, { ok: true });
});

// ------------------------------------------------------------------ archivos estáticos
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  else if (pathname === '/admin') pathname = '/admin.html';
  else if (pathname === '/gastos') pathname = '/gastos.html';
  else if (pathname === '/equipos') pathname = '/equipos.html';
  else if (/^\/e\/[A-Za-z0-9]{6,20}$/.test(pathname)) pathname = '/equipo.html';
  let file;
  try { file = path.normalize(path.join(PUBLIC, decodeURIComponent(pathname))); } catch (e) { return send(res, 400, 'Solicitud inválida', { 'Content-Type': 'text/plain' }); }
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'No encontrado', { 'Content-Type': 'text/plain; charset=utf-8' });
  const type = MIME[path.extname(file).toLowerCase()];
  if (!type) return send(res, 404, 'No encontrado', { 'Content-Type': 'text/plain; charset=utf-8' });
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'Content-Length': fs.statSync(file).size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ------------------------------------------------------------------ servidor
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://cdnjs.cloudflare.com; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; worker-src 'self'; manifest-src 'self'";

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (PROD) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  try {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    const isApi = pathname.startsWith('/api/') || pathname === '/healthz';
    if (!isApi) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Método no permitido.');
      return serveStatic(req, res, pathname);
    }
    // Protección CSRF: en métodos que modifican datos, el origen debe ser este mismo sitio
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const o = req.headers.origin;
      if (o) { let h = ''; try { h = new URL(o).host; } catch (e) {} if (h !== req.headers.host) throw new HttpError(403, 'Origen no permitido.'); }
    }
    const m = req.method === 'HEAD' ? 'GET' : req.method;
    for (const r of routes) {
      if (r.method !== m) continue;
      const mt = r.re.exec(pathname);
      if (!mt) continue;
      const params = {}; r.keys.forEach((k, i) => params[k] = decodeURIComponent(mt[i + 1]));
      const query = {}; url.searchParams.forEach((v, k) => { query[k] = v; });
      return await r.fn({ req, res, url, params, query });
    }
    throw new HttpError(404, 'No encontrado.');
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch (_) {} return; }
    if (e instanceof HttpError) {
      if (e.status === 413) res.setHeader('Connection', 'close');
      return send(res, e.status, { error: e.message });
    }
    console.error('[error]', req.method, req.url, e);
    send(res, 500, { error: 'Error interno del servidor.' });
  }
});
server.requestTimeout = 120000;
server.listen(PORT, '0.0.0.0', () => console.log('Servidor SOIM Informes escuchando en el puerto ' + PORT + (PROD ? ' (producción)' : ' (desarrollo)')));

function shutdown() { server.close(() => { try { db.close(); } catch (e) {} process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
