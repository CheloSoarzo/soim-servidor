#!/usr/bin/env node
'use strict';
// Pruebas de la API de equipos/clientes: permisos por rol y aislamiento entre clientes.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const PORT = 3800 + Math.floor(Math.random() * 90), BASE = 'http://127.0.0.1:' + PORT;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soim-eq-'));
const ADMIN = { rut: '12.345.678-5', pw: 'ClaveAdmin#2026' };
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  ✘ ' + m); } };
async function call(method, url, body, cookie) {
  const h = {}; if (body !== undefined) h['Content-Type'] = 'application/json'; if (cookie) h.Cookie = cookie;
  const r = await fetch(BASE + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [], buf = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(buf.toString()); } catch (e) {}
  return { status: r.status, json, buf, cookie: sc[0] ? sc[0].split(';')[0] : null, headers: r.headers };
}
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(300, 'x'), Buffer.from('\n%%EOF')]).toString('base64');
async function login(rut, pw, newpw) {
  let l = await call('POST', '/api/login', { rut, password: pw });
  if (newpw) l = await call('POST', '/api/password', { current: pw, password: newpw }, l.cookie);
  return l.cookie;
}
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT, DATA_DIR: dir, ADMIN_RUT: ADMIN.rut, ADMIN_PASSWORD: ADMIN.pw, NODE_ENV: 'test' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
  for (let i = 0; i < 50 && !log.includes('escuchando'); i++) await new Promise(r => setTimeout(r, 100));
  try {
    const adm = await login('12345678-5', ADMIN.pw, 'NuevaClave#2026');
    await call('POST', '/api/users', { rut: '11.111.111-1', name: 'Ana Técnica', role: 'tecnico', password: 'ClaveTec#2026' }, adm);
    await call('POST', '/api/users', { rut: '22.222.222-2', name: 'Hospital Osorno', role: 'cliente', cliente: 'Hospital Base San José de Osorno', password: 'ClaveCli#2026' }, adm);
    await call('POST', '/api/users', { rut: '33.333.333-3', name: 'Clínica Alemana', role: 'cliente', cliente: 'Clínica Alemana', password: 'ClaveCli#2026' }, adm);
    const tec = await login('11111111-1', 'ClaveTec#2026', 'ClaveAna#2026');
    const cOs = await login('22222222-2', 'ClaveCli#2026', 'ClaveOs#2026'), cAl = await login('33333333-3', 'ClaveCli#2026', 'ClaveAl#2026');
    const rep = (id, cli, eq, ser, tipo, f) => ({ id, name: id + '.pdf', fecha: f, cliente: cli, tecnico: 'Ana', equipo: eq, tipo, modelo: 'M1', serie: ser, pdf: PDF });
    for (const r of [rep('r1', 'Hospital Base San José de Osorno', 'Ecógrafo', 'SN-1', 'Mantenimiento preventivo', '2026-05-01'),
      rep('r2', 'hospital base san jose de osorno', 'Ecógrafo', 'SN 1', 'Mantenimiento correctivo', '2026-06-01'),
      rep('r3', 'Hospital Base San José de Osorno', 'Tomógrafo', 'TC-9', 'Inspección', '2026-07-01'),
      rep('r4', 'Clínica Alemana', 'Ecógrafo', 'SN-1', 'Mantenimiento preventivo', '2026-08-01')]) await call('POST', '/api/reports', r, tec);

    let r = await call('GET', '/api/clients', undefined, cOs);
    ok(r.json.items.length === 1 && r.json.items[0].equipos === 0, 'cliente ve solo su cliente');
    ok((await call('GET', '/api/equipment/import', undefined, tec)).status === 403, 'técnico no previsualiza importación');
    r = await call('GET', '/api/equipment/import', undefined, adm);
    ok(r.status === 200 && r.json.equipos.length === 3, 'previsualización: 3 equipos');
    ok((await call('POST', '/api/equipment/import', undefined, cOs)).status === 403, 'cliente no importa');
    r = await call('POST', '/api/equipment/import', undefined, adm);
    ok(r.json.creados === 3 && r.json.vinculados === 4, 'importación crea 3 y vincula 4');

    r = await call('GET', '/api/equipment', undefined, adm); const all = r.json.items;
    ok(all.length === 3 && r.json.resumen.por_revisar === 3, 'admin ve 3 equipos por revisar');
    r = await call('GET', '/api/equipment', undefined, cOs);
    ok(r.json.items.length === 2 && r.json.items.every(e => e.cliente === 'Hospital Base San José de Osorno'), 'cliente Osorno ve solo sus 2 equipos');
    ok(r.json.items.every(e => !('observaciones' in e) && !('por_revisar' in e)), 'cliente no ve campos internos');
    const eAl = all.find(e => e.cliente === 'Clínica Alemana'), eOs = all.find(e => e.tipo === 'Ecógrafo' && e.cliente !== 'Clínica Alemana');
    ok((await call('GET', '/api/equipment/' + eAl.id, undefined, cOs)).status === 404, 'cliente no abre equipo de otro cliente (404)');
    ok((await call('GET', '/api/equipment/' + eAl.id + '/label', undefined, cOs)).status === 403, 'cliente no baja etiquetas');
    r = await call('GET', '/api/equipment/' + eOs.id, undefined, cOs);
    ok(r.status === 200 && r.json.informes.length === 2 && !r.json.auditoria, 'cliente ve su equipo con 2 informes, sin auditoría');
    r = await call('GET', '/api/reports', undefined, cAl);
    ok(r.json.total === 1, 'Alemana ve solo su informe');
    r = await call('GET', '/api/reports', undefined, cOs);
    ok(r.json.total === 3, 'Osorno ve sus 3 informes (aunque estén escritos distinto)');
    ok((await call('GET', '/api/reports/r4/pdf', undefined, cOs)).status === 404, 'Osorno no abre el PDF de Alemana');
    ok((await call('GET', '/api/reports/r2/pdf', undefined, cOs)).status === 200, 'Osorno abre su PDF escrito en minúsculas (por equipo)');

    ok((await call('PATCH', '/api/equipment/' + eOs.id, { ubicacion: 'x' }, tec)).status === 403, 'técnico no edita');
    r = await call('PATCH', '/api/equipment/' + eOs.id, { ultimo_prev: '2026-05-01', frecuencia_meses: 6, servicio: 'Imagenología', por_revisar: 0, observaciones: 'solo interno' }, adm);
    ok(r.status === 200, 'admin edita');
    r = await call('GET', '/api/equipment/' + eOs.id, undefined, adm);
    ok(r.json.equipo.proximo_prev === '2026-11-01' && r.json.equipo.prev_estado === 'vencido', 'próximo = último + 6 meses (vencido)');
    ok(r.json.auditoria.length >= 2, 'la edición queda en la auditoría');
    r = await call('GET', '/api/equipment/' + eOs.id, undefined, cOs);
    ok(!('observaciones' in r.json.equipo) && r.json.equipo.servicio === 'Imagenología', 'cliente ve servicio pero no observaciones');
    ok((await call('GET', '/api/equipment?prev=vencido', undefined, adm)).json.items.length === 1, 'filtro vencidos');
    ok((await call('GET', '/api/equipment?q=tc-9', undefined, adm)).json.items.length === 1, 'búsqueda por serie');

    // altas
    const idOs = (await call('GET', '/api/clients', undefined, adm)).json.items.find(c => /Osorno/.test(c.nombre)).id;
    ok((await call('POST', '/api/equipment', { client_id: idOs, tipo: 'Resonador magnético' }, cOs)).status === 403, 'cliente no crea equipos');
    r = await call('POST', '/api/equipment', { client_id: idOs, tipo: 'Rayos X', serie: 'RX-1', estado: 'baja', observaciones: 'x' }, tec);
    ok(r.status === 201, 'técnico da de alta en terreno');
    r = await call('GET', '/api/equipment/' + r.json.id, undefined, adm);
    ok(r.json.equipo.por_revisar === 1 && r.json.equipo.estado === 'operativo' && !r.json.equipo.observaciones, 'alta de técnico: queda por revisar y sin campos de admin');
    ok((await call('POST', '/api/equipment', { client_id: idOs, tipo: 'Rayos X', serie: 'rx 1' }, tec)).status === 409, 'serie duplicada → 409');
    ok((await call('POST', '/api/equipment', { client_id: 999, tipo: 'X' }, adm)).status === 400, 'cliente inexistente → 400');
    ok((await call('POST', '/api/equipment', { client_id: idOs, tipo: 'X', estado: 'raro' }, adm)).status === 400, 'estado inválido → 400');

    // etiquetas
    r = await call('GET', '/api/equipment/' + eOs.id + '/label?fmt=70x50', undefined, tec);
    ok(r.status === 200 && r.buf.subarray(0, 5).toString() === '%PDF-', 'técnico baja etiqueta PDF');
    r = await call('GET', '/api/equipment/' + eOs.id + '/label?fmt=50x50&tipo=svg', undefined, adm);
    ok(r.status === 200 && /<svg/.test(r.buf.toString()), 'etiqueta SVG');
    r = await call('GET', '/api/equipment/labels?fmt=a4-50x50&ids=' + all.map(e => e.id).join(','), undefined, adm);
    ok(r.status === 200 && r.buf.subarray(0, 5).toString() === '%PDF-', 'hoja A4 con varios');
    ok((await call('GET', '/api/equipment/labels?fmt=raro&ids=1', undefined, adm)).status === 400, 'formato inválido → 400');
    r = await call('GET', '/api/equipment.csv', undefined, adm);
    ok(r.status === 200 && /SOIM-0000/.test(r.buf.toString()) && /informes\.soim\.cl\/e\//.test(r.buf.toString()), 'CSV de inventario');
    ok((await call('GET', '/api/equipment.csv', undefined, tec)).status === 403, 'técnico no exporta inventario');

    // fusión y renombre
    const idAl = (await call('GET', '/api/clients', undefined, adm)).json.items.find(c => /Alemana/.test(c.nombre)).id;
    ok((await call('PATCH', '/api/clients/' + idAl, { nombre: 'Hospital Base San José de Osorno' }, adm)).status === 409, 'renombrar a uno existente → 409');
    ok((await call('POST', '/api/clients/' + idAl + '/merge', { into: idOs }, adm)).status === 409, 'fusionar con serie repetida (SN-1) → 409');
    ok((await call('PATCH', '/api/clients/' + idAl, { nombre: 'Clínica Alemana Osorno' }, adm)).status === 200, 'renombrar cliente');
    ok((await call('POST', '/api/clients', { nombre: 'Imaval' }, adm)).status === 201, 'crear cliente');
    // asociar informe a otro equipo
    r = await call('PUT', '/api/reports/r4/equipment', { equipment_id: eOs.id }, adm);
    ok(r.status === 200, 'admin asocia informe a equipo');
    ok((await call('PUT', '/api/reports/r4/equipment', { equipment_id: eOs.id }, tec)).status === 403, 'técnico no asocia');

    // ---- etapa 4: informes nuevos se asocian solos, preventivo, página pública
    r = await call('GET', '/api/equipment/' + eOs.id, undefined, adm);
    const pidOs = r.json.equipo.public_id, antes = r.json.informes.length;
    ok((await call('POST', '/api/reports', rep('r5', 'Hospital Base San José de Osorno', 'Ecógrafo', 'sn-1', 'Mantenimiento preventivo', '2026-11-20'), tec)).status === 201, 'informe nuevo con la misma serie');
    r = await call('GET', '/api/equipment/' + eOs.id, undefined, adm);
    ok(r.json.informes.length === antes + 1 && r.json.equipo.ultimo_prev === '2026-11-20' && r.json.equipo.proximo_prev === '2027-05-20', 'se asocia solo y actualiza último/próximo preventivo');
    r = await call('POST', '/api/reports', Object.assign(rep('r6', 'Hospital Base San José de Osorno', 'Tomógrafo', 'otra', 'Inspección', '2026-11-21'), { equipment_id: all.find(e => e.tipo === 'Tomógrafo').id, tags: ['repuestos', 'software', 'malo'] }), tec);
    r = await call('GET', '/api/equipment/' + all.find(e => e.tipo === 'Tomógrafo').id, undefined, adm);
    ok(r.json.informes.some(i => i.id === 'r6' && i.tags === 'repuestos,software'), 'equipo elegido a mano y etiquetas válidas (se descarta la inválida)');
    ok(r.json.equipo.ultimo_prev == null || r.json.equipo.ultimo_prev !== '2026-11-21', 'una inspección no cambia el último preventivo');
    await call('POST', '/api/reports', rep('r5', 'Hospital Base San José de Osorno', 'Ecógrafo', 'sn-1', 'Mantenimiento preventivo', '2026-11-20'), tec);
    r = await call('GET', '/api/equipment/' + eOs.id, undefined, adm);
    ok(r.json.informes.filter(i => i.id === 'r5').length === 1, 'reenviar el mismo informe no duplica');
    r = await call('GET', '/api/public/equipment/' + pidOs);
    ok(r.status === 200 && r.json.codigo && Object.keys(r.json).sort().join() === 'codigo,contactos,equipo,tipo', 'página pública: solo datos mínimos, sin sesión');
    ok(!/Osorno|SN-1|sn-1/.test(JSON.stringify(r.json)), 'página pública no muestra cliente ni serie');
    ok((await call('GET', '/api/public/equipment/AAAAAAAAAA')).status === 404 && (await call('GET', '/api/public/equipment/xx')).status === 404, 'código inexistente → 404');
    ok((await call('GET', '/api/equipment/by-public/' + pidOs)).status === 401, 'ficha completa pide sesión');
    ok((await call('GET', '/api/equipment/by-public/' + pidOs, undefined, cAl)).status === 404, 'otro cliente no accede a la ficha');
    r = await call('GET', '/api/equipment/by-public/' + pidOs, undefined, cOs);
    ok(r.status === 200 && r.json.informes.length >= 3 && !('observaciones' in r.json.equipo), 'su cliente sí, sin observaciones internas');
    r = await call('GET', '/api/reports?equipo_id=' + eOs.id, undefined, cOs);
    ok(r.json.items.every(i => i.equipment_id === eOs.id), 'filtro de informes por equipo');
    r = await call('GET', '/api/reports?equipo_id=' + eAl.id, undefined, cOs);
    ok(r.json.total === 0, 'cliente no ve informes de equipos ajenos filtrando por equipo');
    ok((await call('GET', '/pagina-inexistente')).status === 404 && (await call('GET', '/e/' + pidOs)).status === 200, 'la ruta /e/<código> sirve la página');

    // ---- etapa 5: auditoría y aislamiento
    r = await call('GET', '/api/audit', undefined, adm);
    ok(r.status === 200 && r.json.total > 5, 'auditoría con actividad registrada');
    const acciones = new Set(r.json.items.map(i => i.accion));
    ok(['crear', 'editar', 'importar', 'descargar_etiqueta', 'preventivo_registrado'].every(a => acciones.has(a)), 'quedan registradas altas, ediciones, importación, etiquetas y preventivos');
    ok((await call('GET', '/api/audit?entidad=equipo&q=SOIM-0000', undefined, adm)).json.total > 0, 'auditoría filtra por entidad y texto');
    ok((await call('GET', '/api/audit', undefined, tec)).status === 403 && (await call('GET', '/api/audit', undefined, cOs)).status === 403, 'auditoría solo para administradores');
    await call('DELETE', '/api/reports/r6', undefined, adm);
    ok((await call('GET', '/api/audit?entidad=informe', undefined, adm)).json.items.some(i => i.accion === 'eliminar_informe'), 'eliminar un informe queda auditado');
    const anon = [['GET', '/api/equipment'], ['GET', '/api/equipment/1'], ['GET', '/api/equipment/1/label'], ['GET', '/api/equipment/labels?ids=1'], ['GET', '/api/equipment.csv'],
      ['GET', '/api/equipment/import'], ['POST', '/api/equipment/import'], ['POST', '/api/equipment'], ['PATCH', '/api/equipment/1'], ['GET', '/api/clients'], ['POST', '/api/clients'],
      ['PATCH', '/api/clients/1'], ['POST', '/api/clients/1/merge'], ['GET', '/api/audit'], ['PUT', '/api/reports/r1/equipment'], ['GET', '/api/equipment/by-public/AAAAAAAAAA'], ['GET', '/api/equipment/meta']];
    for (const [m, u] of anon) { const x = await call(m, u, m === 'GET' ? undefined : {}); if (x.status !== 401) ok(false, 'sin sesión ' + m + ' ' + u + ' → ' + x.status); else ok(true, ''); }
    const adminOnly = [['GET', '/api/equipment.csv'], ['GET', '/api/equipment/import'], ['POST', '/api/equipment/import'], ['PATCH', '/api/equipment/' + eOs.id], ['POST', '/api/clients'], ['PATCH', '/api/clients/' + idOs], ['POST', '/api/clients/' + idOs + '/merge'], ['PUT', '/api/reports/r1/equipment']];
    for (const [m, u] of adminOnly) for (const [who, ck] of [['cliente', cOs], ['técnico', tec]]) { const x = await call(m, u, m === 'GET' ? undefined : {}, ck); ok(x.status === 403, who + ' no puede ' + m + ' ' + u + ' (' + x.status + ')'); }
    ok((await call('GET', "/api/equipment?q=' OR 1=1 --", undefined, cOs)).json.items.length === 0, 'inyección SQL en la búsqueda no devuelve nada');
    ok((await call('GET', '/api/equipment?client_id=' + idAl, undefined, cOs)).json.items.every(e => e.client_id !== idAl), 'cliente no puede pedir otro client_id');
    r = await call('GET', '/api/equipment?q=%25', undefined, cOs);
    ok(r.json.items.length === 0, 'el comodín % se trata como texto');
    let lim = 0; for (let i = 0; i < 130; i++) lim = (await call('GET', '/api/public/equipment/AAAAAAAAAA')).status;
    ok(lim === 429, 'la consulta pública se limita tras muchas peticiones (429)');
  } catch (e) { fail++; console.log('error inesperado', e); }
  srv.kill('SIGTERM');
  console.log(pass + ' correctas, ' + fail + ' con fallo');
  if (fail) console.log(log);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})();
