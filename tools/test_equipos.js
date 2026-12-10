'use strict';
// Pruebas del modelo de equipos y de la importación (base temporal, no toca datos reales).
const fs = require('fs'), os = require('os'), path = require('path');
const { DatabaseSync } = require('node:sqlite');
const E = require('../lib/equipos');

let ok = 0, bad = 0;
const t = (n, c) => { if (c) ok++; else { bad++; console.log('FALLA: ' + n); } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soimq-'));
const db = new DatabaseSync(path.join(dir, 't.db'));
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, rut TEXT, name TEXT, role TEXT, cliente TEXT, pass_hash TEXT, active INTEGER DEFAULT 1);
CREATE TABLE reports(id TEXT PRIMARY KEY, user_id INTEGER, fecha TEXT, cliente TEXT, tecnico TEXT, equipo TEXT, tipo TEXT, modelo TEXT, serie TEXT, problema TEXT, filename TEXT, size INTEGER, created_at TEXT DEFAULT (datetime('now')));`);
db.prepare("INSERT INTO users(rut,name,role,cliente,pass_hash) VALUES('1-9','Tec','tecnico',NULL,'x')").run();
db.prepare("INSERT INTO users(rut,name,role,cliente,pass_hash) VALUES('2-7','Hosp','cliente','Hospital Base San José de Osorno','x')").run();
const R = (id, f, cli, eq, tipo, mod, ser) => db.prepare('INSERT INTO reports(id,user_id,fecha,cliente,equipo,tipo,modelo,serie,filename,size) VALUES(?,?,?,?,?,?,?,?,?,1)').run(id, 1, f, cli, eq, tipo, mod, ser, id + '.pdf');
R('a1', '2026-01-10', 'Hospital Base San José de Osorno', 'Ecógrafo', 'Mantenimiento preventivo', 'LOGIQ P9', 'SN-001');
R('a2', '2026-06-12', 'hospital base san jose de osorno ', 'Ecógrafo', 'Mantenimiento correctivo', 'LOGIQ P9', 'sn 001');
R('a3', '2026-08-01', 'Hospital Base San José de Osorno', 'Ecógrafo', 'Mantenimiento preventivo', 'LOGIQ P9', 'SN001');
R('b1', '2026-02-02', 'Hospital Base San José de Osorno', 'Tomógrafo', 'Inspección', 'Revolution', 'TC-77');
R('c1', '2026-03-03', 'Clínica Alemana', 'Ecógrafo', 'Instalación', 'LOGIQ P9', 'SN-001'); // misma serie, otro cliente
R('d1', '2026-04-04', 'Clínica Alemana', 'Rayos X', 'Mantenimiento preventivo', 'DR', '');   // sin serie
const before = db.prepare('SELECT id,fecha,cliente,serie,filename FROM reports ORDER BY id').all();

// migración + respaldo
const m = E.migrate(db, dir);
t('respaldo creado', m.backup && fs.existsSync(m.backup));
const m2 = E.migrate(db, dir); // idempotente
t('segunda migración sin error ni respaldo', m2.backup === null);

// importación
const plan = E.planImport(db);
t('plan: 3 equipos (osorno ecógrafo, osorno tomógrafo, alemana ecógrafo)', plan.equipos.length === 3);
t('plan: 1 informe sin serie', plan.sinSerie.length === 1);
const r1 = E.applyImport(db, 1);
t('import creó 3', r1.creados === 3);
t('import vinculó 5 informes', r1.vinculados === 5);
t('2 clientes', db.prepare('SELECT COUNT(*) n FROM clients').get().n === 2);
const osornoEco = db.prepare("SELECT e.* FROM equipment e WHERE serie_norm='SN001' AND client_id=(SELECT id FROM clients WHERE nombre_norm='hospital base san jose de osorno')").get();
t('3 informes en el ecógrafo de Osorno', db.prepare('SELECT COUNT(*) n FROM reports WHERE equipment_id=?').get(osornoEco.id).n === 3);
t('último preventivo = 2026-08-01', osornoEco.ultimo_prev === '2026-08-01');
t('código SOIM-000001 formato', /^SOIM-\d{6}$/.test(osornoEco.codigo));
t('public_id 10 caracteres', /^[2-9A-HJKMNP-Z]{10}$/.test(osornoEco.public_id));
t('importados quedan por revisar', osornoEco.por_revisar === 1);
t('mismo serie, otro cliente = otro equipo', db.prepare("SELECT COUNT(*) n FROM equipment WHERE serie_norm='SN001'").get().n === 2);
t('sin frecuencia => sin programar', E.prevStatus(osornoEco) === 'sin_programar');
t('usuario cliente enlazado', db.prepare("SELECT client_id FROM users WHERE role='cliente'").get().client_id != null);

// idempotencia
const r2 = E.applyImport(db, 1);
t('reimportar no crea ni vincula nada', r2.creados === 0 && r2.vinculados === 0);

// informes históricos intactos
const after = db.prepare('SELECT id,fecha,cliente,serie,filename FROM reports ORDER BY id').all();
t('informes históricos sin cambios', JSON.stringify(before) === JSON.stringify(after));

// alta manual
const cid = E.getOrCreateClient(db, 'Hospital Base San José de Osorno');
const n = E.createEquipment(db, { client_id: cid, tipo: 'Resonador magnético', serie: 'RM-1', ultimo_prev: '2026-01-31', frecuencia_meses: 1 }, 1);
const row = db.prepare('SELECT * FROM equipment WHERE id=?').get(n.id);
t('próximo = último + frecuencia (fin de mes)', row.proximo_prev === '2026-02-28');
let dupErr = null; try { E.createEquipment(db, { client_id: cid, serie: 'rm 1' }, 1); } catch (e) { dupErr = e; }
t('serie duplicada en el mismo cliente se rechaza', dupErr && dupErr.dup);
t('vencido / por vencer / al día', E.prevStatus({ proximo_prev: '2026-01-01' }, '2026-02-01') === 'vencido'
  && E.prevStatus({ proximo_prev: '2026-02-20' }, '2026-02-01') === 'por_vencer'
  && E.prevStatus({ proximo_prev: '2026-09-01' }, '2026-02-01') === 'al_dia');
t('auditoría registrada', db.prepare("SELECT COUNT(*) n FROM audit_log WHERE entidad='equipo'").get().n >= 4);
const ids = new Set(); for (let i = 0; i < 5000; i++) ids.add(E.newPublicId());
t('public_id sin colisiones en 5000', ids.size === 5000);

console.log(ok + ' correctas, ' + bad + ' fallas');
fs.rmSync(dir, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
