'use strict';
// Etiquetas imprimibles con QR (SVG y PDF) sin dependencias externas.
// El diseño se describe una vez (en milímetros) y se dibuja en SVG o en PDF.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const QR = require('../public/qr.js');

const BASE_URL = process.env.PUBLIC_BASE_URL || 'https://informes.soim.cl';
const WEB_TEXT = (process.env.LABEL_WEB_TEXT || 'informes.soim.cl');
const NAVY = [0.04, 0.17, 0.30]; // #0A2B4D aprox.
const FORMATOS = {
  '50x50': { w: 50, h: 50 },
  '70x50': { w: 70, h: 50 },
};
const HOJAS = {
  'a4-50x50': { fmt: '50x50', cols: 3, rows: 5, gap: 3 },
  'a4-70x50': { fmt: '70x50', cols: 2, rows: 5, gap: 3 },
};

// ---------------------------------------------------------------- métricas Helvetica (1/1000 em)
const HW = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
function textW(s, pt, bold) { // ancho en mm
  let w = 0;
  for (const ch of String(s)) { const c = ch.charCodeAt(0); w += (c >= 32 && c <= 126) ? HW[c - 32] : 556; }
  return w / 1000 * pt * (bold ? 1.07 : 1) * 25.4 / 72;
}
function fit(s, pt, bold, maxW) { while (pt > 4 && textW(s, pt, bold) > maxW) pt -= 0.25; return pt; }
function clip(s, pt, bold, maxW) { s = String(s || ''); while (s.length > 1 && textW(s, pt, bold) > maxW) s = s.slice(0, -2) + '…'.slice(0, 0); return s; }

// ---------------------------------------------------------------- diseño
function urlFor(it) { return BASE_URL.replace(/\/+$/, '') + '/e/' + it.public_id; }

// Devuelve operaciones en mm con origen arriba a la izquierda (x0,y0 = esquina de la etiqueta)
function layout(it, fmt, x0, y0) {
  const { w, h } = FORMATOS[fmt];
  const qr = QR.encode(urlFor(it), 'M');
  const ops = [];
  ops.push({ t: 'frame', x: x0, y: y0, w, h });
  const T = (text, x, y, pt, bold, align, maxW, color) => {
    const p = fit(text, pt, bold, maxW);
    ops.push({ t: 'text', text: String(text), x: x0 + x, y: y0 + y, pt: p, bold, align, color: color || [0, 0, 0] });
  };
  const modelo = it.modelo || it.tipo || '';
  const serie = it.serie ? 'S/N ' + it.serie : '';
  if (fmt === '70x50') {
    const q = 31; ops.push({ t: 'qr', qr, x: x0 + 2.5, y: y0 + 2.5, size: q });
    ops.push({ t: 'logo', x: x0 + 37, y: y0 + 3, w: 27 });
    T(it.codigo, 37, 17.5, 11, true, 'left', 31, NAVY);
    T(modelo, 37, 22.5, 7.5, false, 'left', 31);
    if (serie) T(serie, 37, 26.5, 7, false, 'left', 31);
    ops.push({ t: 'line', x1: x0 + 2.5, y1: y0 + 36, x2: x0 + w - 2.5, y2: y0 + 36 });
    T('Escanee para consultar información del equipo', w / 2, 40.8, 6.6, false, 'center', w - 5);
    T(WEB_TEXT, w / 2, 46, 8.5, true, 'center', w - 5, NAVY);
  } else {
    ops.push({ t: 'logo', x: x0 + 15, y: y0 + 2, w: 20 });
    const q = 26; ops.push({ t: 'qr', qr, x: x0 + (w - q) / 2, y: y0 + 8.4, size: q });
    T(it.codigo, w / 2, 38.2, 9.5, true, 'center', w - 4, NAVY);
    T([modelo, serie].filter(Boolean).join('  ·  '), w / 2, 41.8, 6.5, false, 'center', w - 4);
    T('Escanee para consultar información del equipo', w / 2, 45, 4.6, false, 'center', w - 3);
    T(WEB_TEXT, w / 2, 48.2, 6.5, true, 'center', w - 4, NAVY);
  }
  return ops;
}

// ---------------------------------------------------------------- logo
let _logo;
function loadLogo() {
  if (_logo !== undefined) return _logo;
  _logo = null;
  try {
    const file = path.join(__dirname, '..', 'public', 'logo.png');
    const b = fs.readFileSync(file);
    let p = 8, w, h, ct, idat = [];
    while (p < b.length) {
      const len = b.readUInt32BE(p), type = b.toString('latin1', p + 4, p + 8), d = b.subarray(p + 8, p + 8 + len);
      if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; if (d[8] !== 8 || d[12] !== 0 || (ct !== 2 && ct !== 6)) return _logo; }
      else if (type === 'IDAT') idat.push(d);
      p += 12 + len;
    }
    const bpp = ct === 6 ? 4 : 3, raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp;
    const px = Buffer.alloc(h * stride);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? px[y * stride + x - bpp] : 0, up = y ? px[(y - 1) * stride + x] : 0, c = (x >= bpp && y) ? px[(y - 1) * stride + x - bpp] : 0;
        let v = src[x];
        if (f === 1) v += a; else if (f === 2) v += up; else if (f === 3) v += (a + up) >> 1;
        else if (f === 4) { const pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? up : c); }
        px[y * stride + x] = v & 255;
      }
    }
    let rgb = px;
    if (bpp === 4) { // compone sobre blanco
      rgb = Buffer.alloc(w * h * 3);
      for (let i = 0; i < w * h; i++) { const a = px[i * 4 + 3] / 255; for (let k = 0; k < 3; k++) rgb[i * 3 + k] = Math.round(px[i * 4 + k] * a + 255 * (1 - a)); }
    }
    _logo = { w, h, rgb, png: b };
  } catch (e) { _logo = null; }
  return _logo;
}

// ---------------------------------------------------------------- SVG
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function opsToSvg(ops, g) {
  let s = '';
  const logo = loadLogo();
  for (const o of ops) {
    if (o.t === 'frame') s += `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="2" fill="#fff" stroke="#9aa5b1" stroke-width="0.15"/>`;
    else if (o.t === 'line') s += `<line x1="${o.x1}" y1="${o.y1}" x2="${o.x2}" y2="${o.y2}" stroke="#0A2B4D" stroke-width="0.3"/>`;
    else if (o.t === 'logo' && logo) s += `<image x="${o.x}" y="${o.y}" width="${o.w}" height="${(o.w * logo.h / logo.w).toFixed(2)}" href="data:image/png;base64,${logo.png.toString('base64')}"/>`;
    else if (o.t === 'qr') {
      const n = o.qr.size, q = 2, sc = o.size / (n + 2 * q); let d = '';
      for (let y = 0; y < n; y++) { let x = 0; while (x < n) { if (o.qr.modules[y][x]) { const st = x; while (x < n && o.qr.modules[y][x]) x++; d += `M${(o.x + (st + q) * sc).toFixed(3)} ${(o.y + (y + q) * sc).toFixed(3)}h${((x - st) * sc).toFixed(3)}v${sc.toFixed(3)}h-${((x - st) * sc).toFixed(3)}z`; } else x++; } }
      s += `<path d="${d}" fill="#000"/>`;
    } else if (o.t === 'text') {
      const col = '#' + o.color.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
      s += `<text x="${o.x}" y="${o.y}" font-family="Helvetica,Arial,sans-serif" font-size="${(o.pt * 25.4 / 72).toFixed(3)}" font-weight="${o.bold ? 700 : 400}" fill="${col}" text-anchor="${o.align === 'center' ? 'middle' : 'start'}">${esc(o.text)}</text>`;
    }
  }
  return s;
}
function labelSvg(it, fmt) {
  const { w, h } = FORMATOS[fmt];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">${opsToSvg(layout(it, fmt, 0, 0))}</svg>`;
}

// ---------------------------------------------------------------- PDF
const MM = 72 / 25.4;
function pdfEsc(s) { return Buffer.from(String(s).replace(/…/g, '...').replace(/·/g, '\xB7'), 'latin1').toString('latin1').replace(/[\\()]/g, m => '\\' + m); }
function opsToContent(ops, pageH, logo) {
  let c = '';
  const Y = y => ((pageH - y) * MM).toFixed(2), X = x => (x * MM).toFixed(2);
  for (const o of ops) {
    if (o.t === 'frame') c += `0.6 0.65 0.7 RG 0.4 w ${X(o.x)} ${Y(o.y + o.h)} ${(o.w * MM).toFixed(2)} ${(o.h * MM).toFixed(2)} re S\n`;
    else if (o.t === 'line') c += `${NAVY.join(' ')} RG 0.8 w ${X(o.x1)} ${Y(o.y1)} m ${X(o.x2)} ${Y(o.y2)} l S\n`;
    else if (o.t === 'logo' && logo) { const hh = o.w * logo.h / logo.w; c += `q ${(o.w * MM).toFixed(2)} 0 0 ${(hh * MM).toFixed(2)} ${X(o.x)} ${Y(o.y + hh)} cm /Im1 Do Q\n`; }
    else if (o.t === 'qr') {
      const n = o.qr.size, q = 2, sc = o.size / (n + 2 * q); c += '0 0 0 rg\n';
      for (let y = 0; y < n; y++) { let x = 0; while (x < n) { if (o.qr.modules[y][x]) { const st = x; while (x < n && o.qr.modules[y][x]) x++; c += `${X(o.x + (st + q) * sc)} ${Y(o.y + (y + q + 1) * sc)} ${((x - st) * sc * MM).toFixed(3)} ${(sc * MM + 0.02).toFixed(3)} re\n`; } else x++; } }
      c += 'f\n';
    } else if (o.t === 'text') {
      const w = textW(o.text, o.pt, o.bold), x = o.align === 'center' ? o.x - w / 2 : o.x;
      c += `BT ${o.color.join(' ')} rg /${o.bold ? 'F2' : 'F1'} ${o.pt.toFixed(2)} Tf ${X(x)} ${Y(o.y)} Td (${pdfEsc(o.text)}) Tj ET\n`;
    }
  }
  return c;
}
function buildPdf(pages, pw, ph) { // pages: [{ops}]
  const logo = loadLogo();
  const objs = []; // cada uno: Buffer del cuerpo
  const add = b => { objs.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1')); return objs.length; };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // pages (se completa luego)
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  let im = 0;
  if (logo) {
    const z = zlib.deflateSync(logo.rgb);
    im = add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${logo.w} /Height ${logo.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${z.length} >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream', 'latin1')]));
  }
  const kids = [];
  for (const pg of pages) {
    const content = Buffer.from(opsToContent(pg.ops, ph, logo), 'latin1');
    const cid = add(Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream', 'latin1')]));
    const pid = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${(pw * MM).toFixed(2)} ${(ph * MM).toFixed(2)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>${im ? ` /XObject << /Im1 ${im} 0 R >>` : ''} >> /Contents ${cid} 0 R >>`);
    kids.push(pid);
  }
  objs[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map(k => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`, 'latin1');
  const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')], offs = []; let len = parts[0].length;
  objs.forEach((b, i) => { offs.push(len); const x = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), b, Buffer.from('\nendobj\n', 'latin1')]); parts.push(x); len += x.length; });
  let xr = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offs.forEach(o => { xr += String(o).padStart(10, '0') + ' 00000 n \n'; });
  xr += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  parts.push(Buffer.from(xr, 'latin1'));
  return Buffer.concat(parts);
}

// Una etiqueta por página (tamaño exacto de la etiqueta) o varias por hoja A4.
function labelsPdf(items, fmt) {
  if (HOJAS[fmt]) {
    const H = HOJAS[fmt], { w, h } = FORMATOS[H.fmt], per = H.cols * H.rows;
    const ox = (210 - (H.cols * w + (H.cols - 1) * H.gap)) / 2, oy = (297 - (H.rows * h + (H.rows - 1) * H.gap)) / 2;
    const pages = [];
    for (let i = 0; i < items.length; i += per) {
      const ops = [];
      items.slice(i, i + per).forEach((it, k) => {
        const c = k % H.cols, r = Math.floor(k / H.cols);
        ops.push(...layout(it, H.fmt, ox + c * (w + H.gap), oy + r * (h + H.gap)));
      });
      pages.push({ ops });
    }
    return buildPdf(pages, 210, 297);
  }
  if (!FORMATOS[fmt]) throw new Error('Formato de etiqueta desconocido');
  const { w, h } = FORMATOS[fmt];
  return buildPdf(items.map(it => ({ ops: layout(it, fmt, 0, 0) })), w, h);
}

module.exports = { FORMATOS, HOJAS, BASE_URL, urlFor, labelSvg, labelsPdf, layout };
