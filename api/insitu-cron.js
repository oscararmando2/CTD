// Actualización automática desde InSitu (sin que nadie abra la IA): cada hora la llama una tarea programada.
// 1) Baja productos e inventario de InSitu con la sesión que guarda la IA (insitu/token, solo servidor).
// 2) Renueva la copia del catálogo (con existencia) que usan Jonathan y Rocío.
// 3) Ajusta las fechas de caducidad a la existencia real (sale primero la más vieja; en 0 se cierra).
// GET sin datos sensibles en la respuesta; se salta si ya corrió hace menos de 40 minutos.
const { db, qb, loteQueda, lotesDb, r2, tick } = require('./_lib');

const INSITU = 'https://app.b2bmobilesales.com/api/v1';
const MIN_GAP = 10 * 60 * 1000; // la tarea corre cada 15 min; además la IA la pide al aplicar facturas, recibos y especiales
const codeKey = (c) => String(c || '').trim().replace(/[.#$/[\]\s]+/g, '_').slice(0, 60);
function packLabel(v) {
  const s = String(v ?? '').trim();
  const m = s.match(/^case\s*(\d+)$/i);
  if (m) return 'Caja ' + m[1];
  if (/count in each/i.test(s)) return 'Pieza';
  if (/^\d+$/.test(s)) return Number(s) > 1 ? 'Caja ' + s : 'Pieza';
  return s;
}

async function insituAll(tok, path, key) {
  const out = [], LIM = 500;
  for (let off = 0; off < 20000; off += LIM) {
    const r = await fetch(`${INSITU}${path}?limit=${LIM}&offset=${off}`, { headers: { Authorization: (tok.scheme ?? 'Bearer ') + tok.token } });
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('InSitu rechazó la sesión guardada'), { auth: true });
    if (!r.ok) throw new Error(`InSitu ${r.status} en ${path}`);
    const j = await r.json();
    const arr = j[key] || j.data || [];
    out.push(...arr);
    if (arr.length < LIM) break;
  }
  return out;
}

const PROD_KEYS = ['code', 'name', 'channel_name', 'description', 'line_name', 'subline_name', 'brand_name', 'barcode', 'group_name', 'default_price', 'default_cost', 'default_tax', 'photourl', 'units', 'is_featured', 'retail_price', 'hidden', 'disabled'];
async function completarAltas(tok, prods) {
  const pend = (await db('GET', 'costeoFotos')) || {};
  const auth = { Authorization: (tok.scheme ?? 'Bearer ') + tok.token };
  let n = 0;
  const diag = { pendientes: Object.keys(pend).length, sinLlegar: 0, errores: [] };
  for (const [qbId, a] of Object.entries(pend)) {
    const p = prods.find((x) => String(x.code ?? '').trim() === String(qbId));
    if (!p) { diag.sinLlegar++; if (Date.now() - (a.ts || 0) > 14 * 864e5) await db('DELETE', 'costeoFotos/' + qbId); continue; } // aún no llega de QuickBooks
    // Se manda el producto completo como está en InSitu, cambiando solo lo que se capturó (no se toca precio ni costo)
    const body = {};
    PROD_KEYS.forEach((k) => { if (p[k] !== undefined && p[k] !== null) body[k] = p[k]; });
    if (a.cat) body.line_name = a.cat;
    if (a.brand) body.brand_name = a.brand;
    // Como lo tiene CTD: Barcode = SKU de CTD (CTD-####) y Barcode 2 (ean) = UPC del producto
    const skuCtd = /^CTD-\d+$/i.test(String(a.sku || '')) ? String(a.sku).toUpperCase() : '';
    const upc = String(a.upc || a.barcode || '').trim();
    if (skuCtd) body.barcode = skuCtd;
    if (upc) body.ean = upc;
    if (a.photo) body.photourl = a.photo;
    if (a.units) body.units = a.units;
    // El producto ya existe en InSitu (llegó de QuickBooks): se actualiza por código con la operación masiva
    const r = await fetch(`${INSITU}/products/bulk/operations`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify([body]) });
    if (!r.ok) {
      const txt = (await r.text().catch(() => '')).slice(0, 160);
      await db('PUT', `costeoFotos/${qbId}/error`, `InSitu ${r.status} ${txt}`);
      diag.errores.push(`${qbId}: InSitu ${r.status} ${txt}`);
      continue;
    }
    // La foto también como imagen del producto (InSitu no siempre muestra solo el link)
    if (a.photo) {
      let fotoMsg = '';
      try {
        const img = await fetch(a.photo, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36', Accept: 'image/*,*/*' } });
        const type = (img.headers.get('content-type') || '').split(';')[0].trim();
        if (!img.ok) fotoMsg = `el link de la foto respondió ${img.status}`;
        else if (!/^image\//.test(type)) fotoMsg = `el link no es una imagen (${type || 'sin tipo'}): copia la dirección de la IMAGEN, no de la página`;
        else {
          const fd = new FormData();
          fd.append('file', new Blob([await img.arrayBuffer()], { type }), 'foto.' + (type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg'));
          const up = await fetch(`${INSITU}/products/${p.id}/images`, { method: 'PUT', headers: auth, body: fd });
          if (!up.ok) fotoMsg = `InSitu no aceptó la imagen (${up.status} ${(await up.text().catch(() => '')).slice(0, 120)})`;
        }
      } catch (e) { fotoMsg = 'no se pudo bajar la foto: ' + String(e.message || e).slice(0, 100); }
      if (fotoMsg) diag.errores.push(`${qbId} foto: ${fotoMsg}`);
      diag.fotos = (diag.fotos || 0) + (fotoMsg ? 0 : 1);
      await db('PUT', 'qbLog/' + Date.now().toString(36) + 'f' + qbId, { ts: Date.now(), action: 'insitu-foto', qbId, name: p.name, ok: !fotoMsg, msg: fotoMsg, url: a.photo.slice(0, 300) });
    }
    // Comprobar que InSitu sí lo guardó antes de darlo por hecho
    try {
      const v = await fetch(`${INSITU}/products?where=${encodeURIComponent(JSON.stringify({ code: String(p.code) }))}`, { headers: auth });
      const j = v.ok ? await v.json() : {};
      const q = ((j.products || j.data || []).find((x) => String(x.code) === String(p.code))) || null;
      const want = { cat: a.cat, brand: a.brand, units: a.units, sku: skuCtd, upc };
      const falta = q ? [['cat', 'line_name'], ['brand', 'brand_name'], ['units', 'units'], ['sku', 'barcode'], ['upc', 'ean']].filter(([k, f]) => want[k] && (k !== 'upc' || q.ean !== undefined) && String(q[f] || '').trim().toUpperCase() !== String(want[k]).trim().toUpperCase()).map(([k]) => k) : ['?'];
      if (falta.length) { const msg = `InSitu no guardó: ${falta.join(', ')}`; await db('PUT', `costeoFotos/${qbId}/error`, msg); diag.errores.push(`${qbId}: ${msg}`); continue; }
    } catch (e) { /* sin comprobación, se da por hecho */ }
    await db('DELETE', 'costeoFotos/' + qbId);
    await db('PUT', 'qbLog/' + Date.now().toString(36) + qbId, { ts: Date.now(), action: 'insitu-alta', name: p.name, qbId, cat: a.cat || '', brand: a.brand || '', barcode: a.barcode || '', units: a.units || '', photo: !!a.photo, by: a.by || 'auto' });
    n++;
  }
  diag.hechas = n;
  return diag;
}

// Unit of Measurement que falta en productos dados de alta desde la IA: se saca del nombre (20/145 GRS → Case20, CJ 12 → Case12)
// o "pieza" si en Costeo se marcó que se vende por pieza. Solo valores que ya existen en InSitu. Se aplican con completarAltas.
async function autoUnidades(prods) {
  const [log, pzMem, pend] = await Promise.all([db('GET', 'qbLog'), db('GET', 'costeoPz'), db('GET', 'costeoFotos')]);
  const altas = new Set(Object.values(log || {}).filter((x) => x && x.action === 'costeo-alta' && x.qbId).map((x) => String(x.qbId)));
  if (!altas.size) return 0;
  const units = [...new Set(prods.map((p) => String(p.units || '').trim()).filter(Boolean))];
  const pieza = units.find((u) => /each|pieza|count/i.test(u)) || '';
  const caseN = (n) => units.find((u) => u.replace(/\s+/g, '').toLowerCase() === 'case' + n) || '';
  const up = {};
  prods.forEach((p) => {
    const code = String(p.code ?? '').trim();
    if (!altas.has(code) || String(p.units || '').trim() || (pend && pend[code])) return;
    const mem = (pzMem || {})[code.replace(/[.#$/[\]\s]+/g, '_')];
    const s = String(p.name || '');
    const m = s.match(/\bcj\.?\s*(\d{1,3})\b/i) || s.match(/\b(\d{1,3})\s*(?:unds?|pzas?|piezas|pcs|ct)\b/i) || s.match(/(?:^|\s)(\d{1,3})\s*\/\s*\d/);
    const u = mem > 1 ? pieza : m ? caseN(Number(m[1])) : '';
    if (u) up['costeoFotos/' + code] = { units: u, name: s, ts: Date.now(), by: 'auto' };
  });
  if (Object.keys(up).length) await db('PATCH', '', up);
  return Object.keys(up).length;
}

async function especialesAInsitu(tok, prods, items) {
  const esp = (await db('GET', 'qbEspeciales')) || {};
  const quiere = {}; // código → precio que debe tener InSitu
  const hace2 = Date.now() - 2 * 864e5;
  Object.values(esp).forEach((e) => {
    if (!e || !e.qbId) return;
    if (e.status === 'activo' && e.special > 0) quiere[String(e.qbId)] = r2(e.special);
    else if (e.status === 'terminado' && (e.revertedAt || 0) > hace2 && e.original > 0 && !(String(e.qbId) in quiere)) quiere[String(e.qbId)] = r2(e.original);
  });
  const auth = { Authorization: (tok.scheme ?? 'Bearer ') + tok.token };
  const hechos = [], errores = [];
  for (const [code, precio] of Object.entries(quiere)) {
    const p = prods.find((x) => String(x.code ?? '').trim() === code);
    if (!p || Math.abs((Number(p.default_price) || 0) - precio) < 0.005) continue;
    const body = {};
    PROD_KEYS.forEach((k) => { if (p[k] !== undefined && p[k] !== null) body[k] = p[k]; });
    body.default_price = precio;
    const r = await fetch(`${INSITU}/products/bulk/operations`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify([body]) });
    if (!r.ok) { errores.push(`${code}: InSitu ${r.status}`); continue; }
    p.default_price = precio;
    const it = items.find((x) => x.id === code); if (it) it.price = precio;
    hechos.push(`${p.name}: ${precio}`);
  }
  if (hechos.length) await db('PUT', 'insitu/especialesPrecio', { at: Date.now(), hechos, errores });
  return { hechos, errores };
}

module.exports = async (req, res) => {
  if (req.query && req.query.ord === 'estado') { // temporal: ¿ya se subió la copia de Órdenes? (solo fecha y cantidad)
    const d = await db('GET', 'ordenesData');
    return res.json({ at: d && d.at ? new Date(d.at).toISOString() : null, by: d && d.by, n: d && Array.isArray(d.items) ? d.items.length : 0, conVentas: d && Array.isArray(d.items) ? d.items.filter((x) => x && x.st && x.st.u90 > 0).length : 0 });
  }
  // Especiales: cada hora se revisa (activar los que empiezan, regresar a las 12 del día los que terminan hoy)
  let especiales = null;
  try { especiales = await tick('automático'); } catch (e) { especiales = { error: String(e.message || e).slice(0, 120) }; }
  try {
    const force = req.query && req.query.force === '1';
    const last = (await db('GET', 'insitu/lastRun')) || {};
    // Una a la vez: si otra sincronización empezó hace menos de 3 min, esta no corre
    if (!force && last.at && Date.now() - last.at < MIN_GAP) return res.json({ ok: true, skipped: 'reciente', at: last.at, especiales });
    const corriendo = await db('GET', 'insitu/running');
    if (corriendo && Date.now() - corriendo < 3 * 60000) return res.json({ ok: true, skipped: 'en curso', especiales });
    const tok = await db('GET', 'insitu/token');
    if (!tok || !tok.token) return res.json({ ok: false, error: 'Falta la sesión de InSitu: que Oscar, Luis o Diego abran la IA una vez' });
    await db('PUT', 'insitu/running', Date.now());

    const [prods, stocks] = await Promise.all([insituAll(tok, '/products', 'products'), insituAll(tok, '/inventory_stock', 'warehouse_stocks')]);
    const stockBy = {};
    stocks.forEach((w) => { stockBy[w.product_id] = (stockBy[w.product_id] || 0) + (Number(w.stock) || 0); });
    const items = prods.filter((p) => !p.hidden && !p.disabled && p.name).map((p) => ({
      id: String(p.code ?? p.id).trim(), name: String(p.name).replace(/\s+/g, ' ').trim(),
      upc: String(p.barcode || '').trim(), ean: String(p.ean || '').trim(),
      photo: /^https:\/\//.test(p.photourl || '') ? String(p.photourl).trim() : '',
      price: Number(p.default_price) || 0, cat: String(p.line_name || p.group_name || 'Otros').trim(),
      pack: packLabel(p.units), units: String(p.units || '').trim(), brand: String(p.brand_name || '').trim(), stock: r2(stockBy[p.id] || 0),
    }));
    if (!items.length || !stocks.length) throw new Error('InSitu regresó sin productos o sin inventario');
    // Productos dados de alta desde la IA (Costeo) en los últimos 60 días: el catálogo los marca como "nuevo"
    try {
      const qlog = (await db('GET', 'qbLog')) || {};
      const alta = {};
      Object.values(qlog).forEach((x) => { if (x && x.action === 'costeo-alta' && x.qbId && x.ts > Date.now() - 60 * 864e5) alta[String(x.qbId)] = Math.min(alta[String(x.qbId)] || Infinity, x.ts); });
      items.forEach((p) => { if (alta[p.id]) p.alta = alta[p.id]; });
    } catch (e) { /* sin marca de nuevos */ }
    // Especiales: InSitu toma el precio de QuickBooks hasta su sincronización de la madrugada.
    // Mientras un especial está activo (o recién terminó) se le manda el precio directo a InSitu.
    let preciosInsitu = null;
    try { preciosInsitu = await especialesAInsitu(tok, prods, items); } catch (e) { preciosInsitu = { error: String(e.message || e).slice(0, 160) }; }
    await db('PUT', 'catalogo', { at: Date.now(), by: 'auto', items });
    // La copia de Órdenes (de donde Jona y Rocío leen la existencia) solo se subía cuando Oscar, Luis o
    // Diego abrían la IA: Fechas les mostraba existencia vieja y cajas "sin fecha" que no existen.
    try {
      const od = await db('GET', 'ordenesData');
      if (od && Array.isArray(od.items)) {
        const st = {}; items.forEach((p) => { st[p.id] = p.stock; });
        const up = {};
        od.items.forEach((x, i) => { if (x && st[String(x.id)] != null && Number(x.stock) !== st[String(x.id)]) up[`items/${i}/stock`] = st[String(x.id)]; });
        if (Object.keys(up).length) { up.stockAt = Date.now(); await db('PATCH', 'ordenesData', up); }
      }
    } catch (e) { /* la copia de Órdenes se queda como estaba */ }

    // Fechas de caducidad siguen a la existencia
    const lotes = (await lotesDb());
    const stockSku = {};
    items.forEach((p) => { stockSku[codeKey(p.id)] = p.stock; });
    const up = {}, now = Date.now();
    let ajustes = 0;
    // Recibos de los últimos 10 días cuya orden ya se recibió en QuickBooks (PO cerrada hace 12 h o más):
    // QuickBooks pasa ese inventario a InSitu en la noche, así que ese lote ya está en la existencia
    const poOk = {};
    try {
      const ids = new Set();
      Object.values(lotes).forEach((v) => Object.values(v.f || {}).forEach((x) => {
        if (!x || (x.vis || 0) > 0) return;
        Object.entries(x.e || {}).forEach(([k, e]) => { if (!k.startsWith('m_') && now - (e.ts || 0) < 10 * 864e5) ids.add(k.split('_')[0]); });
      }));
      for (const id of [...ids].slice(0, 40)) {
        const po = await db('GET', `recibos/${id}/po`);
        if (!po || !po.id) continue;
        try {
          const P = ((await qb('GET', 'purchaseorder/' + po.id)) || {}).PurchaseOrder;
          const upd = P && Date.parse((P.MetaData || {}).LastUpdatedTime || '');
          if (P && P.POStatus === 'Closed' && upd && now - upd > 12 * 3600e3) poOk[id] = true;
        } catch (e) { /* la borraron o QuickBooks no responde: sigue protegido */ }
      }
    } catch (e) { /* sigue sin esto */ }
    Object.entries(lotes).forEach(([sku, v]) => {
      if (!(sku in stockSku)) return;
      let left = Math.max(0, stockSku[sku]);
      // Existencia de la corrida anterior: si después de un recibo la existencia brincó, ese lote ya entró a InSitu
      const st = Number(stockSku[sku]) || 0, prev = v.st && typeof v.st.s === 'number' ? v.st : null;
      if (!prev || prev.s !== st) up[`lotes/${sku}/st`] = { s: st, ts: now };
      Object.keys(v.f || {}).sort().reverse().forEach((d) => { // nueva → vieja
        const x = v.f[d] || {};
        const ents = Object.values(x.e || {});
        const total = ents.reduce((a, e) => a + (Number(e.q) || 0), 0);
        const lastE = ents.reduce((m, e) => Math.max(m, e.ts || 0), 0);
        // Lo que llegó en un Recibo entra al inventario de InSitu días después (orden → recibo en QuickBooks):
        // los primeros 10 días no se recorta, y si ya se había recortado a 0 en esos días, se regresa
        // Ya llegó a InSitu (x.vis): su orden ya se recibió en QuickBooks, o la existencia subió al menos la mitad de lo recibido después del recibo.
        // Desde ahí se recorta normal (Guaracha Redonda: recibida el 2 dic, agotada, seguía "vence en 45 días")
        const ksRec = Object.keys(x.e || {}).filter((k) => !k.startsWith('m_'));
        // Puesta a mano en "Ponle fecha": es mercancía que ya está en la bodega (y en InSitu), cuenta desde el primer día
        let vis = (x.vis || 0) > lastE || (ents.length > 0 && !ksRec.length);
        if (!vis && ksRec.length && ksRec.every((k) => poOk[k.split('_')[0]])) { vis = true; up[`lotes/${sku}/f/${d}/vis`] = now; ajustes++; }
        if (!vis && prev && prev.ts > lastE && total > 0 && (st - prev.s) >= total * 0.5) {
          vis = true; up[`lotes/${sku}/f/${d}/vis`] = now; ajustes++;
        }
        const recien = !vis && now - lastE < 10 * 864e5;
        const recortadoAntes = !vis && x.aj && (x.aj.ts || 0) - lastE < 10 * 864e5 && x.aj.r < total - 0.01;
        // Lo recién recibido que todavía no entra a InSitu NO cuenta contra la existencia: si la tomara, las fechas viejas
        // (las que sí están en la existencia) se recortaban a 0 y se cerraban para siempre; al llegar la mercancía nueva
        // quedaban cajas "sin fecha" y Jona tenía que volver a ponerlas en cada entrega
        if (recien) { if (recortadoAntes) { up[`lotes/${sku}/f/${d}/aj`] = null; ajustes++; } return; }
        const q = recortadoAntes ? total : loteQueda(x);
        if (!(q > 0)) return;
        const queda = Math.min(q, left);
        left -= queda;
        if (queda < q - 0.01) { up[`lotes/${sku}/f/${d}/aj`] = { r: r2(queda), ts: now, by: 'auto' }; ajustes++; }
        else if (recortadoAntes) { up[`lotes/${sku}/f/${d}/aj`] = null; ajustes++; } // se regresa completo
      });
    });
    if (Object.keys(up).length) await db('PATCH', '', up);
    // Productos dados de alta en Costeo: cuando ya llegaron de QuickBooks a InSitu se les pone categoría, marca, código de barras y foto
    let altas = 0;
    try { await autoUnidades(prods); } catch (e) { /* sigue */ }
    try { altas = await completarAltas(tok, prods); } catch (e) { altas = { error: String(e.message || e).slice(0, 200) }; } // no detiene la sincronización
    await db('PUT', 'insitu/lastRun', { at: Date.now(), productos: items.length, ajustes, altas });
    await db('DELETE', 'insitu/running').catch(() => {});
    return res.json({ ok: true, productos: items.length, conExistencia: items.filter((p) => p.stock > 0).length, ajustes, altas, especiales, preciosInsitu });
  } catch (e) {
    await db('PUT', 'insitu/lastRun', { at: Date.now(), error: String(e.message || e).slice(0, 200) }).catch(() => {});
    await db('DELETE', 'insitu/running').catch(() => {});
    return res.status(e.auth ? 401 : 500).json({ ok: false, error: String(e.message || e) });
  }
};
