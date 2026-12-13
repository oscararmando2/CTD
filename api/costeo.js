// Costeo de facturas de proveedor para la IA de CTD (solo usuarios de la IA).
// POST {action, ...}:
//   parse   → lee la factura (imágenes JPEG en base64) con Claude y regresa los renglones
//   dup     → ¿ya se subió esa factura de ese proveedor?
//   lookup  → busca los productos en QuickBooks (precio, costo, tipo) y si tienen especial activo
//   apply   → cambia precio/costo en QuickBooks y da de alta productos nuevos
//   save    → guarda la factura (con lo que se decidió) y aprende códigos de proveedor
//   list    → últimas facturas;  get → una factura;  map → códigos aprendidos de un proveedor
//   recibo_save / recibo_list / recibo_get → Recibo de mercancía (Jonathan revisa qué llegó y las caducidades)
//   recibo_costeado → la factura ya pasó por Costeo;  lotes → caducidades por producto (lote = fecha)
// QuickBooks es el dueño de productos y precios: InSitu recibe los cambios en su sincronización (cada hora).
const crypto = require('crypto');
const { insituGet, insituPost, lotesDb, loteQueda, RECIBO_ONLY, COSTEO_ONLY, LECTURA_ONLY, LECTURA_ACTIONS, cors, verifyUser, bearer, db, qb, qbQuery, qbItem, log, todayCT, r2, same, env, matchOne, norm } = require('./_lib');

const MODEL = 'claude-opus-5';
const MAX_IMAGES = 12;

const SYSTEM = `Lees facturas de proveedores de Central Trade Distribution (CTD), mayorista de abarrotes latinos en Kansas City. CTD compra y vende POR CAJA.
Extrae TODOS los renglones de producto de la factura, en el orden en que aparecen. Para cada renglón:
- upc: el código de barras / UPC si aparece (solo dígitos o como venga), si no, cadena vacía.
- codigo_proveedor: el número de artículo / item # / SKU del proveedor, si aparece.
- sku_fabricante: si el renglón trae ADEMÁS otro código del fabricante o de la marca (ej. entre paréntesis al final: "Clasico Liso Blanco (4204)" → "4204"), ponlo aquí; si no, cadena vacía.
- producto: la descripción tal como viene.
- cantidad: cantidad ENVIADA/SURTIDA (si hay columnas "ordered" y "shipped", usa shipped; si no se surtió, 0).
- empaque: presentación tal como viene (ej. "12/16 OZ", "24 CT", "CS").
- unidades_por_caja: número de unidades en la caja si se puede saber del empaque (ej. 12/16 OZ → 12), si no null.
- costo_caja: el precio unitario TAL CUAL viene en la factura (unit price), en la MISMA unidad que la cantidad: cantidad × costo_caja debe dar el total del renglón. NO lo conviertas: si la factura cobra por pieza (ej. "MAYONESA BB CJ 32 UNDS" 96 a 1.63), deja 96 y 1.63.
- total_linea: importe del renglón.
- caducidad: si junto al renglón hay una fecha de caducidad escrita a mano (ej. "OCT-25-27", "07-22-27", "DIC-26-26", "15-mar-28"), conviértela a YYYY-MM-DD (en EE.UU. suele ser mes-día-año; el año de 2 dígitos es 20XX). Si no hay, cadena vacía. No confundas la fecha de la factura con una caducidad.
- PALLETS MIXTOS / SURTIDOS: si un renglón trae varios sabores o variedades con su cantidad cada uno (ej. "PEÑAFIEL 600 ML MIX – 1 PALLET (14 TWIST LIMON, 14 MANZANITA, 14 SANGRIA…)"), SEPÁRALO en un renglón por sabor: producto = marca + presentación + sabor (ej. "PEÑAFIEL 600 ML MANZANITA"), cantidad = la de ese sabor, costo_caja = el mismo precio por caja, total_linea = cantidad × costo. Si un sabor aparece dos veces, júntalo en UN solo renglón sumando las cantidades.
Si la factura no trae número (ej. PROFORMA), usa el PO # como número de factura.
proveedor_datos: dirección, ciudad, estado (2 letras), código postal, teléfono y correo del PROVEEDOR que vende (el que emite la factura; NO el "Bill to"/"Ship to" de CTD). Lo que no venga, cadena vacía.
Aparte: flete/freight, otros cargos y créditos/descuentos/devoluciones NO son productos; van en sus campos.
Si un dato no se lee con claridad, pon lo más probable y márcalo en "dudas" con el número de renglón (empezando en 1).`;

const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['proveedor', 'proveedor_datos', 'factura', 'fecha', 'total_factura', 'flete', 'otros_cargos', 'creditos', 'items', 'dudas'],
  properties: {
    proveedor: { type: 'string' },
    proveedor_datos: { type: 'object', additionalProperties: false, required: ['direccion', 'ciudad', 'estado', 'cp', 'telefono', 'email'],
      properties: { direccion: { type: 'string' }, ciudad: { type: 'string' }, estado: { type: 'string' }, cp: { type: 'string' }, telefono: { type: 'string' }, email: { type: 'string' } } },
    factura: { type: 'string', description: 'Número de factura' },
    fecha: { type: 'string', description: 'YYYY-MM-DD o vacío' },
    total_factura: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    flete: { type: 'number' },
    otros_cargos: { type: 'number' },
    creditos: { type: 'number', description: 'Positivo; se resta' },
    items: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['upc', 'codigo_proveedor', 'sku_fabricante', 'producto', 'cantidad', 'empaque', 'unidades_por_caja', 'costo_caja', 'total_linea', 'caducidad'],
        properties: {
          upc: { type: 'string' }, codigo_proveedor: { type: 'string' }, sku_fabricante: { type: 'string' }, producto: { type: 'string' },
          cantidad: { type: 'number' }, empaque: { type: 'string' },
          unidades_por_caja: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          costo_caja: { type: 'number' }, total_linea: { type: 'number' },
          caducidad: { type: 'string', description: 'YYYY-MM-DD escrita a mano, o vacío' },
        },
      },
    },
    dudas: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['renglon', 'nota'], properties: { renglon: { type: 'integer' }, nota: { type: 'string' } } } },
  },
};

const vendorKey = (v) => norm(v).replace(/\b(llc|inc|corp|co|sa|de|cv|s a|distributors?|distribuitors?)\b/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'sin-proveedor';
const codeKey = (c) => String(c || '').trim().replace(/[.#$/[\]\s]+/g, '_').slice(0, 60);
// Piezas por caja fijas (IA/piezas-por-caja.json): proveedores que facturan por caja y el producto
// se vende por pieza (Blue Arch). Sirve cuando la orden se manda sin pasar por Costeo.
let PZ_FIJO = {};
try {
  const d = require('../IA/piezas-por-caja.json');
  Object.entries(d.piezas || {}).forEach(([k, v]) => {
    const kk = String(k).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (kk) PZ_FIJO[kk] = Math.max(0, Math.round(Number(v) || 0));
  });
} catch (e) { PZ_FIJO = {}; }
const pzFijo = (l, sku) => {
  for (const v of [sku, l && l.sku, l && l.upc, l && l.codigo_proveedor]) {
    const k = String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (k && PZ_FIJO[k] != null) return PZ_FIJO[k];
  }
  return null;
};
const cleanName = (s) => String(s || '').replace(/[:\t\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);

async function parseInvoice(images) {
  const key = env('ANTHROPIC_API_KEY');
  if (!key) throw new Error('Falta ANTHROPIC_API_KEY en Vercel (proyecto ctd)');
  const content = images.map((data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }));
  content.push({ type: 'text', text: 'Desglosa esta factura de proveedor.' });
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL, max_tokens: 16000, fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM, messages: [{ role: 'user', content }],
    }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error('Claude: ' + (data.error ? data.error.message : r.status));
  if (data.stop_reason === 'refusal') throw new Error('Claude no pudo leer la factura');
  if (data.stop_reason === 'max_tokens') throw new Error('La factura es muy larga; súbela en partes');
  const block = (data.content || []).find((b) => b.type === 'text');
  const out = JSON.parse(block ? block.text : '{}');
  // Cuadre: mercancía + flete + otros − créditos contra el total impreso
  const merch = r2((out.items || []).reduce((a, it) => a + (Number(it.total_linea) || (Number(it.cantidad) || 0) * (Number(it.costo_caja) || 0)), 0));
  const calc = r2(merch + (out.flete || 0) + (out.otros_cargos || 0) - (out.creditos || 0));
  out.mercancia = merch; out.total_calculado = calc;
  out.cuadra = typeof out.total_factura === 'number' ? Math.abs(out.total_factura - calc) <= Math.max(1, out.total_factura * 0.01) : null;
  out.modelo = data.model || MODEL;
  return out;
}

// Plantilla para altas: tipo y cuentas contables del tipo de producto más común en QuickBooks
// "ctd1345", "CTD 1345", "CTD-1345" → "CTD-1345"
function ctdNorm(v) { const m = String(v || '').trim().match(/^CTD\s*-?\s*(\d{1,6})$/i); return m ? 'CTD-' + m[1] : ''; }

async function itemTemplate() {
  const r = await qbQuery('select * from Item where Active = true maxresults 200');
  const items = (r.Item || []).filter((i) => ['Inventory', 'NonInventory'].includes(i.Type) && i.IncomeAccountRef);
  if (!items.length) throw new Error('No encontré un producto de ejemplo en QuickBooks para copiar sus cuentas');
  const counts = {};
  items.forEach((i) => { counts[i.Type] = (counts[i.Type] || 0) + 1; });
  const type = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  return items.find((i) => i.Type === type && (type !== 'Inventory' || i.AssetAccountRef));
}

// Categoría de QuickBooks con ese nombre (la misma de InSitu); si no existe se crea
let CAT_CACHE = null;
async function qbCategoria(nombre) {
  const n = norm(nombre || ''); if (!n) return null;
  if (!CAT_CACHE || Date.now() - CAT_CACHE.at > 10 * 60000) {
    const r = await qbQuery("select * from Item where Type = 'Category' maxresults 1000");
    CAT_CACHE = { at: Date.now(), list: (r.Item || []).filter((c) => c.Active !== false) };
  }
  let c = CAT_CACHE.list.find((x) => norm(x.Name) === n || norm(x.FullyQualifiedName || '') === n);
  if (!c) {
    const d = await qb('POST', 'item', { Name: String(nombre).trim().slice(0, 100), Type: 'Category' });
    c = d.Item; CAT_CACHE.list.push(c);
    await log({ action: 'qb-categoria', name: c.Name, qbId: c.Id });
  }
  return c;
}

async function activeSpecial(qbId) {
  const all = (await db('GET', 'qbEspeciales')) || {};
  const hit = Object.entries(all).find(([, e]) => e.qbId === String(qbId) && e.status === 'activo');
  return hit ? { id: hit[0], ...hit[1] } : null;
}

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  let who = null;
  try { who = await verifyUser(bearer(req)); } catch (e) { who = null; }
  if (!who) return res.status(401).json({ error: 'Sin acceso. Vuelve a entrar a la IA.' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  if (RECIBO_ONLY.includes(who) && !RECIBO_ACTIONS.includes(body.action)) return res.status(403).json({ error: 'Tu usuario solo tiene acceso a Recibo.' });
  // Rocío consulta fechas pero no las cambia
  if (COSTEO_ONLY.includes(who) && ['lote_add', 'lote_del', 'lote_ajuste'].includes(body.action)) return res.status(403).json({ error: 'Tu usuario solo puede consultar las fechas.' });
  // El conector de Luis entra con su propio usuario y solo puede leer lo de la lista blanca
  if (LECTURA_ONLY.includes(who) && !LECTURA_ACTIONS.includes(body.action)) return res.status(403).json({ error: 'Este usuario es de solo lectura.' });

  try {
    switch (body.action) {
      case 'parse': {
        const images = (Array.isArray(body.images) ? body.images : []).map((d) => String(d || '').replace(/^data:[^,]+,/, '')).filter(Boolean).slice(0, MAX_IMAGES);
        if (!images.length) return res.status(400).json({ error: 'Falta la factura' });
        return res.json(await parseInvoice(images));
      }
      case 'dup': {
        const key = vendorKey(body.proveedor) + '|' + codeKey(body.factura);
        const all = (await db('GET', 'costeoFacturas')) || {};
        const hit = Object.entries(all).find(([, f]) => f.key === key);
        return res.json({ dup: hit ? { id: hit[0], ts: hit[1].ts, by: hit[1].by } : null });
      }
      case 'map': {
        const [m, pz] = await Promise.all([db('GET', 'costeoMap/' + vendorKey(body.proveedor)), db('GET', 'costeoPz')]);
        return res.json({ map: m || {}, pz: pz || {} }); // pz: { sku: piezas por caja (0 = por caja) } aprendido en Costeo
      }
      case 'lookup': {
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 150);
        const all = (await db('GET', 'qbEspeciales')) || {};
        const out = {};
        for (const p of items) {
          const m = await matchOne(p);
          if (m) {
            const sp = Object.values(all).find((e) => e.qbId === m.qbId && e.status === 'activo');
            if (sp) m.special = { price: sp.special, original: sp.original, to: sp.to };
          }
          out[String(p.sku)] = m;
        }
        return res.json({ items: out });
      }
      case 'costos_subieron': {
        // Productos de una factura guardada que subieron de costo: del registro de cambios aplicados en QuickBooks
        // (costo antes → nuevo) y, si no se aplicaron, de los renglones guardados
        if (RECIBO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const f = await db('GET', 'costeoFacturas/' + codeKey(body.id));
        if (!f) return res.status(404).json({ error: 'No existe' });
        const tag = `${f.proveedor} #${f.factura}`;
        const qlog = (await db('GET', 'qbLog')) || {};
        const cambio = {};
        Object.values(qlog).filter((x) => x && x.action === 'costeo-cambio' && x.factura === tag && x.to && x.to.cost != null)
          .sort((a, b) => a.ts - b.ts).forEach((x) => { const k = String(x.qbId); cambio[k] = { antes: cambio[k] ? cambio[k].antes : r2(x.from.cost), nuevo: r2(x.to.cost), precio: cambio[k] ? cambio[k].precio : r2(x.from.price), name: x.name }; });
        const rows = [], vistos = new Set();
        (f.lines || []).forEach((l) => {
          const k = String(l.qbId || l.sku || '');
          const pz = l.pz > 1 ? l.pz : 1, unidad = r2((Number(l.costo_caja) || 0) / pz);
          let antes = null, nuevo = null, precio = Number(l.precio_antes) || 0;
          if (k && cambio[k]) ({ antes, nuevo, precio } = cambio[k]);
          else if (!l.nuevo && l.costo_antes != null && unidad > Number(l.costo_antes) + 0.005) { antes = r2(l.costo_antes); nuevo = unidad; }
          if (antes == null || !(nuevo > antes + 0.005) || vistos.has(k + '|' + nuevo)) return;
          vistos.add(k + '|' + nuevo);
          rows.push({ sku: k, nombre: l.nombre || (cambio[k] && cambio[k].name) || l.producto, producto: l.producto, codigo: l.codigo_proveedor || l.upc || '', cajas: Number(l.cantidad) || 0, pz, antes, nuevo, precio });
        });
        return res.json({ proveedor: f.proveedor, factura: f.factura, fecha: f.fecha, rows });
      }
      case 'apply': {
        const changes = (Array.isArray(body.changes) ? body.changes : []).slice(0, 150);
        const creates = (Array.isArray(body.creates) ? body.creates : []).slice(0, 50);
        const results = [];
        for (const c of changes) {
          try {
            const it = await qbItem(c.qbId);
            const upd = { Id: it.Id, SyncToken: it.SyncToken, sparse: true };
            let note = '';
            if (c.cost != null && !same(it.PurchaseCost || 0, c.cost)) upd.PurchaseCost = r2(c.cost);
            if (c.price != null && !same(it.UnitPrice || 0, c.price)) {
              const sp = await activeSpecial(c.qbId);
              if (sp) {
                // Con especial activo no se toca el precio: se actualiza el precio al que regresará al terminar
                await db('PATCH', 'qbEspeciales/' + sp.id, { original: r2(c.price), regular: r2(c.price) });
                note = `tiene especial activo hasta ${sp.to}: regresará a ${r2(c.price)}`;
              } else upd.UnitPrice = r2(c.price);
            }
            if (upd.PurchaseCost != null || upd.UnitPrice != null) await qb('POST', 'item', upd);
            await log({ action: 'costeo-cambio', name: it.Name, qbId: it.Id, from: { price: r2(it.UnitPrice || 0), cost: r2(it.PurchaseCost || 0) }, to: { price: upd.UnitPrice ?? null, cost: upd.PurchaseCost ?? null }, note, factura: body.factura || '', by: who });
            results.push({ qbId: c.qbId, ok: true, note });
          } catch (err) {
            results.push({ qbId: c.qbId, ok: false, error: String(err.message || err) });
          }
        }
        let tpl = null;
        for (const c of creates) {
          try {
            const name = cleanName(c.name);
            if (!name) throw new Error('Falta el nombre');
            const exists = await qbQuery(`select * from Item where Name = '${name.replace(/'/g, "\\'")}'`);
            if (exists.Item && exists.Item.length) throw new Error('Ya existe un producto con ese nombre en QuickBooks');
            tpl = tpl || await itemTemplate();
            const item = {
              Name: name, Type: tpl.Type, Sku: ctdNorm(c.sku) || String(c.sku || '').slice(0, 100) || undefined,
              UnitPrice: r2(c.price), PurchaseCost: r2(c.cost),
              Description: c.description ? String(c.description).slice(0, 4000) : undefined,
              IncomeAccountRef: tpl.IncomeAccountRef, ExpenseAccountRef: tpl.ExpenseAccountRef,
            };
            if (/^\d+$/.test(String(c.vendorId || ''))) item.PrefVendorRef = { value: String(c.vendorId) };
            if (c.cat) { try { const cat = await qbCategoria(c.cat); if (cat) Object.assign(item, { SubItem: true, ParentRef: { value: cat.Id } }); } catch (e) { /* sin categoría */ } }
            if (tpl.Type === 'Inventory') Object.assign(item, { AssetAccountRef: tpl.AssetAccountRef, TrackQtyOnHand: true, QtyOnHand: 0, InvStartDate: new Date(Date.parse(todayCT() + 'T12:00:00Z') - 30 * 864e5).toISOString().slice(0, 10) }); // 30 días antes: para poder meter la factura de compra con su fecha
            const d = await qb('POST', 'item', item);
            await log({ action: 'costeo-alta', name, qbId: d.Item.Id, price: item.UnitPrice, cost: item.PurchaseCost, factura: body.factura || '', by: who });
            // Lo que QuickBooks no guarda (categoría, marca, código de barras, foto) se pone en InSitu cuando el producto llegue (cron de cada hora)
            const extra = { photo: /^https?:\/\//.test(String(c.photo || '')) ? String(c.photo).trim().slice(0, 1000) : '', upc: str(c.barcode, 40), cat: str(c.cat, 80), brand: str(c.brand, 80), units: str(c.units, 40) };
            if (extra.photo || extra.upc || extra.cat || extra.brand || extra.units) await db('PUT', 'costeoFotos/' + d.Item.Id, { ...extra, name, sku: item.Sku || '', ts: Date.now(), by: who });
            results.push({ create: name, ok: true, qbId: d.Item.Id, type: tpl.Type });
          } catch (err) {
            results.push({ create: c.name, ok: false, error: String(err.message || err) });
          }
        }
        return res.json({ results });
      }
      case 'save': {
        const f = body.factura || {};
        // Misma factura vuelta a guardar (ej. se corrigió y se aplicó otra vez): se actualiza, no se duplica
        const prevId = /^[a-z0-9]{6,40}$/.test(String(body.id || '')) ? String(body.id) : '';
        const id = prevId && (await db('GET', 'costeoFacturas/' + prevId + '/key')) ? prevId : Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
        const key = vendorKey(f.proveedor) + '|' + codeKey(f.factura);
        const rec = {
          key, proveedor: str(f.proveedor, 120), factura: str(f.factura, 60), fecha: str(f.fecha, 10),
          total_factura: num(f.total_factura), total_calculado: num(f.total_calculado), cuadra: f.cuadra ?? null,
          flete: num(f.flete), creditos: num(f.creditos), otros_cargos: num(f.otros_cargos),
          lines: (Array.isArray(f.lines) ? f.lines : []).slice(0, 300).map((l) => ({
            producto: str(l.producto, 160), upc: str(l.upc, 40), codigo_proveedor: str(l.codigo_proveedor, 40), cantidad: num(l.cantidad),
            empaque: str(l.empaque, 40), costo_caja: num(l.costo_caja), sku: str(l.sku, 40), qbId: str(l.qbId, 40), nombre: str(l.nombre, 160),
            costo_antes: num(l.costo_antes), precio_antes: num(l.precio_antes), precio_nuevo: num(l.precio_nuevo), aplicado: !!l.aplicado, nuevo: !!l.nuevo,
            caducidad: ymdOk(l.caducidad), pz: Math.max(0, Math.round(num(Number(l.pz)) || 0)), pzSet: !!l.pzSet,
          })),
          applied: Array.isArray(body.results) ? body.results.slice(0, 300) : [],
          by: who, ts: Date.now(),
        };
        if (id === prevId) { const [pb, pp] = await Promise.all([db('GET', 'costeoFacturas/' + id + '/bill'), db('GET', 'costeoFacturas/' + id + '/po')]); if (pb) rec.bill = pb; if (pp) rec.po = pp; } // no perder la factura de QB ya creada
        await db('PUT', 'costeoFacturas/' + id, rec);
        // Aprende: código del proveedor → producto (para reconocerlo solo la próxima vez)
        const vk = vendorKey(f.proveedor);
        const learn = {};
        rec.lines.forEach((l) => { if (l.codigo_proveedor && l.sku) learn[codeKey(l.codigo_proveedor)] = { sku: l.sku, nombre: l.nombre }; });
        if (Object.keys(learn).length) await db('PATCH', 'costeoMap/' + vk, learn);
        // Aprende si el producto se vende por pieza (para todas las facturas, de cualquier proveedor)
        const pzLearn = {};
        rec.lines.forEach((l) => { if (l.sku && l.pzSet) pzLearn[codeKey(l.sku)] = l.pz > 1 ? l.pz : 0; });
        if (Object.keys(pzLearn).length) await db('PATCH', 'costeoPz', pzLearn);
        // Liga con Recibo (misma factura = proveedor + número): si bodega ya la revisó queda costeada;
        // si no existe, se le crea a bodega para que la revise y confirme
        let recibo = await findRecibo(key), recStatus = 'enviado';
        if (recibo) {
          recStatus = recibo.status;
          if (recibo.status === 'revisado') { await db('PATCH', 'recibos/' + recibo.id, { status: 'costeado', costeoId: id, costeadoBy: who, costeadoAt: Date.now() }); recStatus = 'costeado'; }
          else if (recibo.status === 'borrador') await db('PATCH', 'recibos/' + recibo.id, { costeoId: id, ...reciboAlDia(recibo, rec.lines) });
        } else {
          const rid = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
          recibo = {
            id: rid, key, proveedor: rec.proveedor, factura: rec.factura, fecha: rec.fecha, origen: 'costeo', costeoId: id,
            head: { total_factura: rec.total_factura, total_calculado: rec.total_calculado, cuadra: rec.cuadra, flete: rec.flete, creditos: rec.creditos, otros_cargos: rec.otros_cargos },
            lines: rec.lines.map((l) => ({ producto: l.producto, upc: l.upc, codigo_proveedor: l.codigo_proveedor, cantidad: l.cantidad, empaque: l.empaque, costo_caja: l.costo_caja,
              sku: l.sku || (l.nuevo && l.aplicado ? l.qbId : ''), nombre: l.nombre, how: 'costeo', estado: '', recibido: null, caducidad: l.caducidad || '', leida: l.caducidad || '', nota: '' })),
            nota: '', status: 'borrador', by: who, ts: Date.now(), updated: Date.now(), updatedBy: who, doneAt: null,
          };
          await db('PUT', 'recibos/' + rid, recibo);
        }
        // recStatus: 'enviado' (se le mandó a bodega), 'borrador' (bodega la está revisando), 'costeado' (bodega ya la había revisado)
        return res.json({ id, recibo: { id: recibo.id, status: recStatus } });
      }
      case 'list': {
        const all = (await db('GET', 'costeoFacturas')) || {};
        const recs = (await db('GET', 'recibos')) || {};
        const recBy = {};
        Object.values(recs).forEach((r) => { if (r.costeoId) recBy[r.costeoId] = r.status; });
        const list = Object.entries(all).map(([id, f]) => ({ id, proveedor: f.proveedor, factura: f.factura, fecha: f.fecha, total_factura: f.total_factura, lines: (f.lines || []).length, by: f.by, ts: f.ts, cuadra: f.cuadra,
          bodega: f.bodega ? { dif: (f.bodega.dif || []).length, by: f.bodega.by } : null, bodegaStatus: recBy[id] || null }))
          .sort((a, b) => b.ts - a.ts).slice(0, 40);
        return res.json({ list });
      }
      case 'get': {
        const f = await db('GET', 'costeoFacturas/' + String(body.id || ''));
        if (!f) return res.status(404).json({ error: 'No existe' });
        return res.json({ factura: f });
      }
      case 'qb_buscar': {
        // Buscar un producto que ya existe en QuickBooks por Id, SKU o nombre (aunque todavía no llegue a InSitu)
        const s = str(body.q, 80).trim();
        if (s.length < 2) return res.json({ items: [] });
        const qq = s.replace(/\\/g, '').replace(/'/g, "\\'");
        const found = new Map();
        const add = (r) => (r.Item || []).forEach((it) => { if (['Inventory', 'NonInventory', 'Service'].includes(it.Type)) found.set(it.Id, it); });
        if (/^\d+$/.test(s)) { try { const it = await qbItem(s); if (it) found.set(it.Id, it); } catch (e) { /* no es Id */ } }
        try { add(await qbQuery(`select * from Item where Sku = '${qq}'`)); } catch (e) { /* ok */ }
        const words = norm(s).split(' ').filter((w) => w.length > 1).slice(0, 3).join('%');
        if (words) { try { add(await qbQuery(`select * from Item where Name like '%${words.replace(/'/g, "\\'")}%' maxresults 15`)); } catch (e) { /* ok */ } }
        return res.json({ items: [...found.values()].slice(0, 12).map((it) => ({ qbId: String(it.Id), name: it.Name, sku: it.Sku || '', price: r2(it.UnitPrice || 0), cost: r2(it.PurchaseCost || 0), active: it.Active !== false })) });
      }
      case 'alta_completar': {
        // Producto ya dado de alta: categoría en QuickBooks ahora; categoría, marca, unidad, código y foto en InSitu (cron de cada hora)
        const id = String(body.qbId || '');
        if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'Falta el producto' });
        const it = await qbItem(id);
        let qbCat = '';
        if (body.cat) {
          const cat = await qbCategoria(str(body.cat, 80));
          if (cat && !(it.ParentRef && it.ParentRef.value === cat.Id)) {
            await qb('POST', 'item', { Id: it.Id, SyncToken: it.SyncToken, sparse: true, SubItem: true, ParentRef: { value: cat.Id } });
            qbCat = cat.Name;
          }
        }
        // SKU de CTD (CTD-####) en QuickBooks: de ahí InSitu lo pone en Barcode
        let qbSku = '';
        const sku = ctdNorm(body.sku) || (/^\d{2,6}$/.test(String(body.sku || '').trim()) ? String(body.sku).trim() : '');
        if (String(body.sku || '').trim() && !sku) return res.status(400).json({ error: `"${str(body.sku, 30)}" no es un SKU válido (ej. CTD-1345 o 5205)` });
        if (sku && sku !== String(it.Sku || '').toUpperCase()) {
          const dupe = ((await qbQuery(`select Id, Name from Item where Sku = '${sku}'`)).Item || []).filter((x) => x.Id !== it.Id);
          if (dupe.length) return res.status(409).json({ error: `El SKU ${sku} ya lo tiene "${dupe[0].Name}" en QuickBooks` });
          const fresh = await qbItem(id);
          await qb('POST', 'item', { Id: fresh.Id, SyncToken: fresh.SyncToken, sparse: true, Sku: sku });
          qbSku = sku;
        }
        const extra = { photo: /^https?:\/\//.test(String(body.photo || '')) ? String(body.photo).trim().slice(0, 1000) : '', upc: str(body.barcode, 40), cat: str(body.cat, 80), brand: str(body.brand, 80), units: str(body.units, 40), sku };
        Object.keys(extra).forEach((k) => { if (!extra[k]) delete extra[k]; });
        if (Object.keys(extra).length) await db('PUT', 'costeoFotos/' + id, { ...extra, name: it.Name, ts: Date.now(), by: who });
        await log({ action: 'costeo-completar', name: it.Name, qbId: id, ...extra, qbCat, by: who });
        return res.json({ ok: true, qbCat, qbSku, insitu: Object.keys(extra).length > 0 });
      }
      case 'insitu_vivo': {
        // Datos de productos leídos de InSitu en este momento (foto, categoría, marca, unidad, barcodes) + SKU de QuickBooks
        const codes = [...new Set((Array.isArray(body.codes) ? body.codes : []).map((c) => String(c).trim()).filter((c) => /^\d+$/.test(c)))].slice(0, 40);
        const out = {};
        for (let i = 0; i < codes.length; i += 6) {
          await Promise.all(codes.slice(i, i + 6).map(async (code) => {
            try {
              const j = await insituGet('/products', { where: JSON.stringify({ code }) });
              const p = (Object.values(j).find(Array.isArray) || []).find((x) => String(x.code).trim() === code);
              if (p) out[code] = { photo: /^https:\/\//.test(p.photourl || '') ? String(p.photourl).trim() : '', cat: String(p.line_name || '').trim(), brand: String(p.brand_name || '').trim(), units: String(p.units || '').trim(), upc: String(p.barcode || '').trim(), ean: String(p.ean || '').trim() };
            } catch (e) { /* ese no */ }
            if (body.qb) { try { const it = await qbItem(code); if (it) out[code] = { ...(out[code] || {}), qbSku: it.Sku || '' }; } catch (e) { /* */ } }
          }));
        }
        return res.json({ items: out });
      }
      case 'sku_revision': {
        // Revisión de SKUs en QuickBooks: CTD-#### / solo número (ej. 6330, el de Cortes) / vacío / otro (UPC, etc.)
        if (RECIBO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const all = [];
        for (let pos = 1; pos < 8000; pos += 1000) {
          const r = await qbQuery(`select Id, Name, Sku, Active, Type from Item startposition ${pos} maxresults 1000`);
          all.push(...(r.Item || [])); if ((r.Item || []).length < 1000) break;
        }
        const items = all.filter((x) => x.Active !== false && ['Inventory', 'NonInventory'].includes(x.Type) && !/^\s*CR\s*-/i.test(x.Name || ''));
        const usados = new Set(items.map((x) => String(x.Sku || '').trim().toUpperCase()).filter(Boolean));
        const numero = [], vacio = [], otro = [];
        let ctd = 0;
        items.forEach((x) => {
          const s = String(x.Sku || '').trim();
          if (/^CTD-\d+$/i.test(s)) ctd++;
          else if (/^\d{2,6}$/.test(s)) numero.push({ id: String(x.Id), name: x.Name, sku: s, nuevo: 'CTD-' + s, choca: usados.has('CTD-' + s) });
          else if (!s) vacio.push({ id: String(x.Id), name: x.Name });
          else otro.push({ id: String(x.Id), name: x.Name, sku: s });
        });
        return res.json({ total: items.length, ctd, numero, vacio, otro: otro.slice(0, 300), otroN: otro.length });
      }
      case 'sku_poner_ctd': {
        return res.status(403).json({ error: 'Pausado: 1261 y CTD-1261 pueden ser productos distintos.' });
        // Pone "CTD-" a los SKU que son solo número (6330 → CTD-6330). Por tandas; no toca si ya existe ese CTD en otro producto.
        if (RECIBO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => /^\d+$/.test(x)).slice(0, 40);
        const hechos = [], errores = [];
        for (const id of ids) {
          try {
            const it = await qbItem(id);
            const s = String(it.Sku || '').trim();
            if (!/^\d{2,6}$/.test(s)) { errores.push({ id, name: it.Name, error: `SKU actual "${s}" no es solo número` }); continue; }
            const nuevo = 'CTD-' + s;
            const dupe = ((await qbQuery(`select Id, Name from Item where Sku = '${nuevo}'`)).Item || []).filter((x) => x.Id !== it.Id);
            if (dupe.length) { errores.push({ id, name: it.Name, error: `${nuevo} ya lo tiene "${dupe[0].Name}"` }); continue; }
            await qb('POST', 'item', { Id: it.Id, SyncToken: it.SyncToken, sparse: true, Sku: nuevo });
            hechos.push({ id, name: it.Name, sku: nuevo });
          } catch (e) { errores.push({ id, error: String(e.message || e).slice(0, 160) }); }
        }
        if (hechos.length) await log({ action: 'sku-ctd', n: hechos.length, primeros: hechos.slice(0, 5).map((x) => x.sku).join(', '), by: who });
        return res.json({ hechos, errores });
      }
      case 'ordenes_save': {
        // Copia de productos con ventas/existencia/proveedor para Órdenes de usuarios sin InSitu (Jonathan)
        if (RECIBO_ONLY.includes(who) || COSTEO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 6000);
        await db('PUT', 'ordenesData', { at: Date.now(), by: who, items });
        return res.json({ ok: true, n: items.length });
      }
      case 'ord_list': {
        const all = (await db('GET', 'ordenes')) || {};
        const list = Object.entries(all).map(([id, o]) => ({ id, ...o })).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 15);
        if (RECIBO_ONLY.includes(who)) list.forEach((o) => { o.costo = 0; (o.lines || []).forEach((l) => { l.cost = 0; }); }); // bodega no ve dinero
        return res.json({ list });
      }
      case 'ord_save': {
        const id = String(body.id || '').replace(/[.#$/[\]\s]+/g, '_').slice(0, 60);
        const o = body.orden || {};
        if (!id || !Array.isArray(o.lines)) return res.status(400).json({ error: 'Orden incompleta' });
        const prev = await db('GET', 'ordenes/' + id);
        // Bodega no tiene costos: si la orden ya existía, se conservan los costos que tenía
        if (RECIBO_ONLY.includes(who) && prev && Array.isArray(prev.lines)) {
          const c = {}; prev.lines.forEach((l) => { c[l.id] = l.cost; });
          o.lines.forEach((l) => { if (!(l.cost > 0) && c[l.id] > 0) l.cost = c[l.id]; });
          o.costo = r2(o.lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.cost) || 0), 0));
        }
        await db('PUT', 'ordenes/' + id, { ...o, lines: o.lines.slice(0, 500) });
        return res.json({ ok: true });
      }
      case 'ordenes_data': {
        const d = (await db('GET', 'ordenesData')) || {};
        let items = Array.isArray(d.items) ? d.items : [];
        // Bodega no ve dinero
        if (RECIBO_ONLY.includes(who)) items = items.map((x) => ({ ...x, cost: 0, price: 0, activo: Number(x.price) > 0, buy: x.buy ? { ...x.buy, lastCost: 0 } : null })); // activo: tiene precio (sin decir cuánto)
        return res.json({ at: d.at || null, items });
      }
      case 'ctd_next': {
        // Siguiente SKU de CTD según QuickBooks (el mayor CTD-#### + 1)
        let max = 0;
        for (let pos = 1; pos < 6000; pos += 1000) {
          const r = await qbQuery(`select Sku from Item startposition ${pos} maxresults 1000`);
          (r.Item || []).forEach((x) => { const m = String(x.Sku || '').match(/^CTD-?\s*(\d+)$/i); if (m) max = Math.max(max, +m[1]); });
          if ((r.Item || []).length < 1000) break;
        }
        return res.json({ next: max ? 'CTD-' + (max + 1) : '', max });
      }
      case 'qb_vendor_crear': {
        // Proveedor nuevo en QuickBooks con los datos de la factura (Costeo)
        if (RECIBO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const name = str(body.name, 100).replace(/[:\t\n\r]/g, ' ').trim();
        if (name.length < 2) return res.status(400).json({ error: 'Falta el nombre del proveedor' });
        const ya = ((await qbQuery(`select Id, DisplayName from Vendor where DisplayName = '${name.replace(/'/g, "\\'")}'`)).Vendor || [])[0];
        if (ya) return res.json({ id: String(ya.Id), name: String(ya.DisplayName), ya: true });
        const v = { DisplayName: name, CompanyName: name };
        const addr = { Line1: str(body.direccion, 200), City: str(body.ciudad, 60), CountrySubDivisionCode: str(body.estado, 20), PostalCode: str(body.cp, 20) };
        if (addr.Line1 || addr.City) v.BillAddr = addr;
        if (str(body.telefono, 30)) v.PrimaryPhone = { FreeFormNumber: str(body.telefono, 30) };
        if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(body.email || '').trim())) v.PrimaryEmailAddr = { Address: String(body.email).trim() };
        const d = await qb('POST', 'vendor', v);
        await log({ action: 'qb-proveedor-alta', name, qbId: d.Vendor && d.Vendor.Id, by: who });
        return res.json({ id: String(d.Vendor.Id), name: String(d.Vendor.DisplayName) });
      }
      case 'skus_ocupados': {
        // ¿Qué SKUs ya los tiene otro producto en QuickBooks? (antes de dar de alta)
        const skus = [...new Set((Array.isArray(body.skus) ? body.skus : []).map((s) => String(s || '').trim()).filter((s) => /^[\w-]{1,30}$/.test(s)))].slice(0, 60);
        const out = {};
        for (const s of skus) {
          const it = ((await qbQuery(`select Id, Name from Item where Sku = '${s}'`)).Item || [])[0];
          if (it) out[s] = String(it.Name);
        }
        return res.json({ ocupados: out });
      }
      case 'qb_vendors': {
        const r = await qbQuery('select Id, DisplayName from Vendor where Active = true maxresults 1000');
        return res.json({ vendors: (r.Vendor || []).map((v) => ({ id: String(v.Id), name: String(v.DisplayName || '') })).sort((a, b) => a.name.localeCompare(b.name)) });
      }
      case 'photos': {
        return res.json({ photos: (await db('GET', 'costeoFotos')) || {} });
      }
      case 'photo_done': {
        await db('DELETE', 'costeoFotos/' + String(body.qbId || ''));
        return res.json({ ok: true });
      }
      case 'catalogo_save': {
        // Copia del catálogo de InSitu (con fotos) que sube quien sincroniza, para Recibo en el teléfono de bodega
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 5000).map((p) => ({ id: str(p.id, 40), name: str(p.name, 160), upc: str(p.upc, 40), ean: str(p.ean, 40), photo: /^https:\/\//.test(p.photo || '') ? str(p.photo, 500) : '',
          price: num(p.price), cat: str(p.cat, 60), pack: str(p.pack, 40), brand: str(p.brand, 60), stock: num(p.stock) })).filter((p) => p.id && p.name);
        if (!items.length) return res.status(400).json({ error: 'Catálogo vacío' });
        await db('PUT', 'catalogo', { at: Date.now(), by: who, items });
        return res.json({ ok: true, n: items.length });
      }
      case 'vigentes': {
        // Especiales activos o programados (solo lectura, sin costos) para el catálogo
        const all = (await db('GET', 'qbEspeciales')) || {};
        const today = todayCT();
        const list = Object.values(all).filter((e) => ['activo', 'programado'].includes(e.status) && e.to >= today)
          .map((e) => ({ sku: e.sku, name: e.name, qbName: e.qbName, special: e.special, original: e.original ?? null, regular: e.regular ?? null, from: e.from, to: e.to, status: e.status,
            grupo: e.grupo || '', grupoTitulo: e.grupoTitulo || '', grupoCorto: e.grupoCorto || '' }));
        return res.json({ list, today });
      }
      case 'reporte_contable': {
        // Reporte contable (solo lectura de reportes de QuickBooks; no escribe nada). Solo Oscar y Luis.
        if (!['Oscar', 'Luis'].includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const hoy = todayCT();
        let desde = ymdOk(body.desde) || '';
        if (!desde) {
          const prim = await Promise.all(['Invoice', 'SalesReceipt', 'Bill', 'Purchase', 'JournalEntry'].map((e) => qbQuery(`select * from ${e} orderby TxnDate maxresults 1`).then((d) => ((d[e] || [])[0] || {}).TxnDate || '').catch(() => '')));
          desde = prim.filter(Boolean).sort()[0] || '2023-01-01';
        }
        const hasta = ymdOk(body.hasta) || hoy;
        if (hasta < desde) return res.status(400).json({ error: 'Rango de fechas inválido' });
        const rep = async (nombre, q) => {
          try { return planoQb(await qb('GET', `reports/${nombre}?${new URLSearchParams({ accounting_method: 'Accrual', ...q })}`)); }
          catch (e) { try { return planoQb(await qb('GET', `reports/${nombre}?${new URLSearchParams(q)}`)); } catch (e2) { return { error: String(e2.message || e.message).slice(0, 300) }; } }
        };
        const rango = { start_date: desde, end_date: hasta };
                const [pyg, pygMes, balance, clientes, productos, cxc, cxp, proveedores] = await Promise.all([
          rep('ProfitAndLoss', rango),
          rep('ProfitAndLoss', { ...rango, summarize_column_by: 'Month' }),
          rep('BalanceSheet', { start_date: hasta, end_date: hasta }),
          rep('CustomerSales', rango),
          rep('ItemSales', rango),
          rep('AgedReceivables', { report_date: hasta }),
          rep('AgedPayables', { report_date: hasta }),
          rep('VendorExpenses', rango),
        ]);
        await log({ action: 'reporte-contable', name: `${desde} a ${hasta}`, by: who });
        return res.json({ desde, hasta, generado: Date.now(), por: who, pyg, pygMes, balance, clientes, productos, cxc, cxp, proveedores });
      }
      case 'producto_consulta': {
        // Consultar un producto (SKU, nombre, UPC o código): costo y precio en QuickBooks + las facturas de Costeo donde vino.
        // Trae costos: solo Oscar, Luis y Diego.
        if (RECIBO_ONLY.includes(who) || COSTEO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const snap = (await db('GET', 'catalogo')) || {};
        const cat = Array.isArray(snap.items) ? snap.items : [];
        const corto = (p) => ({ id: String(p.id), name: p.name, upc: p.ean || '', codigo: p.upc || '', photo: p.photo || '', price: r2(Number(p.price) || 0), stock: Number(p.stock) || 0, pack: p.pack || '', cat: p.cat || '', brand: p.brand || '' });
        if (!body.id) {
          const q = str(body.q, 80).trim();
          if (q.length < 2) return res.json({ items: [] });
          const nq = norm(q), dig = q.replace(/\D/g, ''), sinCtd = norm(q.replace(/^ctd[\s-]*/i, ''));
          const words = nq.split(' ').filter(Boolean);
          const exact = [], part = [];
          cat.forEach((p) => {
            const id = String(p.id), codes = [id, String(p.upc || ''), String(p.ean || '')].map((x) => x.trim()).filter(Boolean);
            if (codes.some((c) => c === q || (dig.length >= 3 && c.replace(/\D/g, '') === dig && c.length === dig.length) || norm(c) === sinCtd)) exact.push(p);
            else if (words.length && words.every((w) => norm(p.name).includes(w))) part.push(p);
          });
          let items = [...exact, ...part.sort((a, b) => a.name.localeCompare(b.name))].slice(0, 15).map(corto);
          // También por SKU de QuickBooks (CTD-####) y productos que todavía no llegan a InSitu
          try {
            const qq = q.replace(/\\/g, '').replace(/'/g, "\\'");
            const porSku = [];
            for (const k of [qq, ...(/^\d+$/.test(q) ? ['CTD-' + q] : [])]) porSku.push(...(((await qbQuery(`select * from Item where Sku = '${k}'`)).Item) || []));
            const qbs = porSku.concat(/^ctd/i.test(q) || items.length ? [] : ((await qbQuery(`select * from Item where Name like '%${words.slice(0, 3).join('%').replace(/'/g, "\\'")}%' maxresults 10`)).Item || []));
            qbs.filter((it) => it.Active !== false).forEach((it) => {
              if (items.some((x) => x.id === String(it.Id))) return;
              const p = cat.find((x) => String(x.id) === String(it.Id));
              items.unshift(p ? corto(p) : { id: String(it.Id), name: it.Name, upc: '', codigo: '', photo: '', price: r2(it.UnitPrice || 0), stock: 0, pack: '', cat: '', brand: '', soloQb: true });
            });
          } catch (e) { /* solo InSitu */ }
          // Código del proveedor tal como viene en sus facturas (ej. Cortes 1434 = De la Granja 6/990 ml)
          if (/^[\w-]{2,30}$/.test(q)) {
            const facs = (await db('GET', 'costeoFacturas')) || {};
            const ids = new Set();
            Object.values(facs).forEach((f) => (f.lines || []).forEach((l) => { const k = String(l.qbId || l.sku || ''); if (k && norm(l.codigo_proveedor) === nq) ids.add(k); }));
            ids.forEach((k) => {
              if (items.some((x) => x.id === k)) return;
              const p = cat.find((x) => String(x.id) === k);
              if (p) items.unshift(corto(p));
            });
          }
          return res.json({ items: items.slice(0, 15) });
        }
        const id = String(body.id).replace(/\D/g, '');
        if (!id) return res.status(400).json({ error: 'Falta el producto' });
        const [it, all] = await Promise.all([qbItem(id).catch(() => null), db('GET', 'costeoFacturas')]);
        const p = cat.find((x) => String(x.id) === id);
        const hist = [];
        Object.entries(all || {}).forEach(([fid, f]) => (f.lines || []).forEach((l) => {
          if (String(l.qbId || l.sku || '') !== id) return;
          const pz = Number(l.pz) > 1 ? Number(l.pz) : 0, cc = Number(l.costo_caja) || 0;
          hist.push({ fid, proveedor: f.proveedor || '', factura: f.factura || '', fecha: f.fecha || '', ts: f.ts || 0, by: f.by || '',
            producto: l.producto || '', cantidad: Number(l.cantidad) || 0, empaque: l.empaque || '', costo: r2(cc), pz, costoUnidad: pz ? r2(cc / pz) : r2(cc),
            precio: Number(l.precio_nuevo) > 0 ? r2(l.precio_nuevo) : r2(Number(l.precio_antes) || 0), aplicado: !!l.aplicado });
        }));
        hist.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)) || b.ts - a.ts);
        return res.json({
          producto: p ? corto(p) : { id, name: (it && it.Name) || '', upc: '', codigo: '', photo: '', price: r2((it && it.UnitPrice) || 0), stock: 0, pack: '', cat: '', brand: '' },
          qb: it ? { name: it.Name, sku: it.Sku || '', cost: r2(it.PurchaseCost || 0), price: r2(it.UnitPrice || 0), qty: Number(it.QtyOnHand) || 0, active: it.Active !== false } : null,
          hist: hist.slice(0, 40),
        });
      }
      case 'vend_actividad': {
        // Comportamiento del vendedor (InSitu): visitas, pedidos y rastreo por día. Solo Oscar, Luis y Diego.
        if (RECIBO_ONLY.includes(who) || COSTEO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const hoy = todayCT();
        const desde = ymdOk(body.desde) || hoy, hasta = ymdOk(body.hasta) || desde;
        if (hasta < desde || (Date.parse(hasta) - Date.parse(desde)) / 864e5 > 31) return res.status(400).json({ error: 'Rango de fechas inválido (máximo 31 días)' });
        return res.json(await vendActividad(desde, hasta, !!body.muestra));
      }
      case 'catalogo': {
        // Primero la copia de InSitu (trae fotos); si no hay, la lista de QuickBooks (el Id es el mismo código que en InSitu)
        const snap = await db('GET', 'catalogo');
        if (snap && Array.isArray(snap.items) && snap.items.length) return res.json({ items: snap.items, at: snap.at });
        const out = [];
        for (let start = 1; start < 6000; start += 1000) {
          const r = await qbQuery(`select Id, Name, Sku, Active from Item startposition ${start} maxresults 1000`);
          const items = r.Item || [];
          items.forEach((i) => { if (i.Active !== false && ['Inventory', 'NonInventory'].includes(i.Type || 'Inventory')) out.push({ id: String(i.Id), name: i.Name, upc: i.Sku || '' }); });
          if (items.length < 1000) break;
        }
        return res.json({ items: out });
      }
      case 'recibo_save': {
        const r = body.recibo || {};
        const id = /^[a-z0-9]{6,32}$/.test(String(r.id || '')) ? String(r.id) : Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
        const prev = await db('GET', 'recibos/' + id);
        if (prev && prev.status === 'costeado') {
          // Ya costeado: solo se deja corregir el costo de los sobrantes que agregó bodega
          const nuevos = (Array.isArray(r.lines) ? r.lines : []).filter((l) => l && l.how === 'agregado');
          let cambio = false;
          const lines = (prev.lines || []).map((o) => {
            if (o.how !== 'agregado') return o;
            const n = nuevos.find((x) => String(x.sku) === String(o.sku));
            if (!n || num(n.costo_caja) === num(o.costo_caja)) return o;
            cambio = true;
            const c = Math.max(0, num(n.costo_caja) || 0);
            return { ...o, costo_caja: c, total_linea: Math.round(c * (Number(o.recibido ?? o.cantidad) || 0) * 100) / 100, nota: str(n.nota, 300) || o.nota };
          });
          if (!cambio) return res.status(409).json({ error: 'Este recibo ya se costeó; ya no se puede cambiar.' });
          await db('PATCH', 'recibos/' + id, { lines, updated: Date.now(), updatedBy: who });
          return res.json({ id, status: 'costeado' });
        }
        const final = body.final === true || (prev && prev.status === 'revisado');
        const now = Date.now();
        const h = r.head || {};
        const rkey = vendorKey(r.proveedor) + '|' + codeKey(r.factura);
        // ¿Ya se costeó esta factura? (subida primero en Costeo)
        let costeoId = (prev && prev.costeoId) || '';
        if (!costeoId && r.factura) {
          const all = (await db('GET', 'costeoFacturas')) || {};
          const hit = Object.entries(all).find(([, f]) => f.key === rkey);
          if (hit) costeoId = hit[0];
        }
        const rec = {
          id, key: rkey, origen: (prev && prev.origen) || 'bodega', costeoId,
          proveedor: str(r.proveedor, 120), factura: str(r.factura, 60), fecha: str(r.fecha, 10),
          head: { total_factura: num(h.total_factura), total_calculado: num(h.total_calculado), mercancia: num(h.mercancia), cuadra: h.cuadra ?? null,
            flete: num(h.flete), creditos: num(h.creditos), otros_cargos: num(h.otros_cargos) },
          lines: (Array.isArray(r.lines) ? r.lines : []).slice(0, 300).map((l) => ({
            producto: str(l.producto, 160), upc: str(l.upc, 40), codigo_proveedor: str(l.codigo_proveedor, 40), cantidad: num(l.cantidad),
            empaque: str(l.empaque, 40), unidades_por_caja: Number.isInteger(l.unidades_por_caja) ? l.unidades_por_caja : null,
            costo_caja: num(l.costo_caja), total_linea: num(l.total_linea),
            sku: str(l.sku, 40), nombre: str(l.nombre, 160), how: str(l.how, 40),
            photo: /^https:\/\//.test(l.photo || '') ? str(l.photo, 500) : '', upcSis: str(l.upcSis, 40),
            estado: ESTADOS.includes(l.estado) ? l.estado : '', recibido: num(l.recibido),
            caducidad: ymdOk(l.caducidad), leida: ymdOk(l.leida), nota: str(l.nota, 300),
            nov: l.nov && typeof l.nov === 'object' && NOV_TIPOS.includes(l.nov.tipo) ? { tipo: l.nov.tipo, cant: num(Number(l.nov.cant)), um: str(l.nov.um, 10), nota: str(l.nov.nota, 300),
              fotos: (Array.isArray(l.nov.fotos) ? l.nov.fotos : []).filter((f) => typeof f === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(f) && f.length < 400000).slice(0, 3) } : null,
            fcFotos: (Array.isArray(l.fcFotos) ? l.fcFotos : []).filter((f) => typeof f === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(f) && f.length < 400000).slice(0, 3),
            fechas: Array.isArray(l.fechas) && l.fechas.length > 1 ? l.fechas.slice(0, 6).map((x) => ({ f: ymdOk(x && x.f), q: num(Number(x && x.q)) })).filter((x) => x.f && x.q > 0) : null,
          })),
          nota: str(r.nota, 1500),
          status: final ? (costeoId ? 'costeado' : 'revisado') : 'borrador',
          by: (prev && prev.by) || who, ts: (prev && prev.ts) || now, updated: now, updatedBy: who,
          doneAt: final ? ((prev && prev.doneAt) || now) : null,
          inv: (prev && prev.inv) || null,
          invManual: r.invManual != null ? !!r.invManual : !!(prev && prev.invManual),
          bill: (prev && prev.bill) || null, po: (prev && prev.po) || null, insitu: (prev && prev.insitu) || null,
          novedad: (prev && prev.novedad) || null,
          recv: r.recv && typeof r.recv === 'object' ? { pallets: str(r.recv.pallets, 10), combinados: str(r.recv.combinados, 10), temp: str(r.recv.temp, 20), por: str(r.recv.por, 80) } : (prev && prev.recv) || null,
        };
        // Los renglones los manda Costeo: una copia vieja del teléfono (ej. el mix sin separar) no los regresa
        if (costeoId && prev && prev.updatedBy === 'costeo' && Number(r.updated || 0) < Number(prev.updated || 0)) {
          const cl = await db('GET', 'costeoFacturas/' + codeKey(costeoId) + '/lines');
          if (Array.isArray(cl) && cl.length) { const up = reciboAlDia(rec, cl); if (up.lines) rec.lines = up.lines; }
        }
        await db('PUT', 'recibos/' + id, rec);
        if (final) await syncLotes(id, prev, rec);
        // Inventario: lo que llegó entra a InSitu (ajuste), en piezas o cajas según se venda el producto
        let inv = rec.inv;
        if (final) {
          try { inv = await recInventario(rec); } catch (e) { inv = { ...(rec.inv || {}), errores: [String(e.message || e)], at: Date.now() }; }
          if (inv) await db('PATCH', 'recibos/' + id, { inv });
        }
        if (final && costeoId) {
          // Aviso para Costeo: lo que bodega encontró distinto a la factura
          const dif = rec.lines.filter((l) => l.estado !== 'ok' || l.nota).map((l) => ({ producto: l.nombre || l.producto, estado: l.estado || 'sin revisar', recibido: l.recibido, cantidad: l.cantidad, nota: l.nota }));
          await db('PATCH', 'costeoFacturas/' + costeoId, { bodega: { reciboId: id, by: rec.updatedBy, at: now, nota: rec.nota, dif } });
        }
        return res.json({ id, status: rec.status, costeoId, inv });
      }
      case 'qb_bill': {
        // PAUSADO (10 oct 2026, Oscar): nada se manda a QuickBooks/InSitu desde Recibo hasta decidir el proceso
        // Solo la Orden de compra está activa; Bill y recepción en InSitu siguen pausados
        if (PAUSA_RECIBO_QB && (body.tipo === 'bill' || body.tipo === 'insitu')) return res.status(403).json({ error: 'Pausado por ahora: solo se puede crear la Orden de compra.' });
        // Factura del proveedor (Bill) en QuickBooks con lo que se recibió: mete el inventario y la cuenta por pagar.
        // No duplica: si ya hay un Bill con ese número para ese proveedor, no crea otro.
        let rec = body.reciboId ? await db('GET', 'recibos/' + codeKey(body.reciboId)) : null;
        let cos = null;
        if (body.costeoId) cos = await db('GET', 'costeoFacturas/' + codeKey(body.costeoId));
        if (!rec && cos) rec = await findRecibo(cos.key);
        if (rec && !cos && rec.costeoId) cos = await db('GET', 'costeoFacturas/' + rec.costeoId);
        const src = rec || cos;
        if (!src) return res.status(404).json({ error: 'No encontré la factura' });
        // tipo 'po' (default): Orden de compra abierta → Jona la recibe en QuickBooks ("Recibo de artículo") con un clic.
        // tipo 'bill': factura del proveedor (mete inventario y cuenta por pagar directo).
        const enInsitu = body.tipo === 'insitu';
        const esPO = !enInsitu && body.tipo !== 'bill';
        const ENT = esPO ? 'PurchaseOrder' : 'Bill', campo = enInsitu ? 'insitu' : esPO ? 'po' : 'bill';
        if (src[campo] && (src[campo].id || src[campo].at) && !body.force) {
          // ¿Sigue existiendo en QuickBooks? Si la borraron, se puede volver a crear
          let sigue = true;
          if (!enInsitu && src[campo].id) { try { const g = await qb('GET', ENT.toLowerCase() + '/' + src[campo].id); sigue = !!(g && g[ENT]); } catch (e) { sigue = false; } }
          if (sigue) return res.json({ ya: true, bill: src[campo], tipo: campo });
        }
        const revisado = rec && ['revisado', 'costeado'].includes(rec.status);
        // Proveedor en QuickBooks: el elegido, o por nombre
        let vendorId = /^\d+$/.test(String(body.vendorId || '')) ? String(body.vendorId) : '';
        if (!vendorId) {
          const vs = ((await qbQuery('select Id, DisplayName from Vendor where Active = true maxresults 1000')).Vendor || []);
          const pn = norm(src.proveedor || ''), w = pn.split(' ')[0] || '';
          const v = vs.find((x) => norm(x.DisplayName) === pn) || vs.find((x) => norm(x.DisplayName).includes(pn) || pn.includes(norm(x.DisplayName))) || (w.length > 2 && vs.filter((x) => norm(x.DisplayName).split(' ')[0] === w).length === 1 && vs.find((x) => norm(x.DisplayName).split(' ')[0] === w));
          if (!v) return res.status(409).json({ error: `No encontré el proveedor "${src.proveedor}" en QuickBooks: elígelo`, code: 'no_vendor', vendors: vs.map((x) => ({ id: String(x.Id), name: x.DisplayName })).sort((a, b) => a.name.localeCompare(b.name)) });
          vendorId = String(v.Id);
        }
        const doc = String(src.factura || '').slice(0, 21);
        if (doc && !body.force && !enInsitu) {
          const ex = ((await qbQuery(`select Id, TotalAmt, TxnDate from ${ENT} where DocNumber = '${doc.replace(/'/g, "\\'")}'`))[ENT] || []);
          const mine = [];
          for (const b of ex) { const full = await qb('GET', ENT.toLowerCase() + '/' + b.Id); const x = full[ENT]; if (x && x.VendorRef && String(x.VendorRef.value) === vendorId) mine.push(x); }
          if (mine.length) { const bill = { id: mine[0].Id, doc, total: mine[0].TotalAmt, at: Date.now(), existente: true }; return res.json({ ya: true, bill, tipo: campo }); }
        }
        // Renglones: lo recibido (si bodega ya revisó) o lo de la factura; en piezas si se vende por pieza
        const [pzMem, cat] = await Promise.all([db('GET', 'costeoPz'), db('GET', 'catalogo')]);
        const units = {}, precioPz = {};
        ((cat && cat.items) || []).forEach((p) => { units[String(p.id)] = String(p.units || ''); precioPz[String(p.id)] = Number(p.price) || 0; });
        const skuCos = {}, skusPorProd = {};
        ((cos && cos.lines) || []).forEach((l) => { const s = l.qbId || l.sku; if (s) { skuCos[norm(l.producto)] = { sku: String(s), pz: l.pz || 0, pzSet: !!l.pzSet }; (skusPorProd[norm(l.producto)] = skusPorProd[norm(l.producto)] || new Set()).add(String(s)); } });
        // Lo que ligó Costeo manda sobre lo que encontró Recibo por UPC (ej. Mexiquense #128: el UPC daba MZ JAPONES y Costeo lo ligó a MANZELAZO)
        const ligadoCosteo = (l) => { const k = norm(l.producto), set = skusPorProd[k]; return set && set.size === 1 && /^\d+$/.test(skuCos[k].sku) ? skuCos[k].sku : ''; };
        // Renglones sin ligar: se buscan en QuickBooks por SKU (código del proveedor, ej. 5205) o UPC — ej. recién dado de alta en Costeo
        for (const l of ((rec && rec.lines) || (cos && cos.lines) || [])) {
          if (l.qbId || l.sku || skuCos[norm(l.producto)]) continue;
          for (const c of [l.codigo_proveedor, l.upc].map((x) => String(x || '').trim()).filter((x) => /^[\w-]{2,40}$/.test(x))) {
            try {
              const hit = ((await qbQuery(`select Id, Name, Active from Item where Sku = '${c.replace(/'/g, '')}'`)).Item || []).filter((x) => x.Active !== false);
              if (hit.length === 1) { skuCos[norm(l.producto)] = { sku: String(hit[0].Id), pz: 0 }; break; }
            } catch (e) { /* sigue */ }
          }
        }
        // Precio de venta de los que se venden por pieza: si la copia del catálogo no lo trae, se lee de QuickBooks
        // (iLAM1248: Queso para Frijoles Doña Nita 60 piezas a $4.89 salió en la orden como 720 a $0.41)
        for (const l of ((rec && rec.lines) || (cos && cos.lines) || [])) {
          const cs = skuCos[norm(l.producto)] || {};
          const sku = String(ligadoCosteo(l) || l.qbId || l.sku || cs.sku || '');
          if (!/^\d+$/.test(sku) || precioPz[sku] > 0) continue;
          if (!(cs.pz > 1) && !(((pzMem || {})[codeKey(sku)] || 0) > 1) && !((pzFijo(l, sku) || 0) > 1) && !/each|count|pieza|unit/i.test(units[sku] || '')) continue;
          try { const it = await qbItem(sku); if (it && Number(it.UnitPrice) > 0) precioPz[sku] = Number(it.UnitPrice); } catch (e) { /* sigue */ }
        }
        const lines = [], faltan = [], sinLigarNo = [];
        // Piezas fijas (Blue Arch): ¿el precio de la factura es por pieza o por caja? Lo decide el total impreso.
        // Blue Arch #373: 5 cajas de 8 a $2.90 la PIEZA (total $2,450.50) → Costeo guardó 5 a $2.90 y la orden salía 115 piezas / $333.50
        const linsF = (cos && cos.lines) || (rec && rec.lines) || [];
        const totF = Number((cos && (cos.total_factura || cos.total_calculado)) || 0);
        const sumCaja = linsF.reduce((a, x) => a + (Number(x.cantidad) || 0) * (Number(x.costo_caja) || 0), 0);
        const sumPz = linsF.reduce((a, x) => { const n = pzFijo(x, x.qbId || x.sku) || 0; return a + (Number(x.cantidad) || 0) * (Number(x.costo_caja) || 0) * (n > 1 ? n : 1); }, 0);
        const precioFijoEsPieza = totF > 0 && sumPz !== sumCaja && Math.abs(sumPz - totF) < Math.abs(sumCaja - totF);
        // Todo tal cual como lo revisó bodega: lo que no llegó va en 0 y lo que sobró (agregado) va con su nota
        ((rec && rec.lines) || (cos && cos.lines) || []).forEach((l) => {
          const cajas = revisado ? (l.estado === 'ok' ? Number(l.recibido ?? l.cantidad) || 0 : l.estado === 'parcial' ? Number(l.recibido) || 0 : 0) : Number(l.cantidad) || 0;
          const cs = skuCos[norm(l.producto)] || {};
          const sku = String(ligadoCosteo(l) || l.qbId || l.sku || cs.sku || '');
          const tag = l.how === 'agregado' ? `SOBRANTE (no viene en la factura${Number(l.costo_caja) > 0 ? ', cobrado' : ''}) · ` : '';
          if (!(cajas > 0)) {
            if (!revisado) return;
            const que = l.estado === 'no' ? 'NO LLEGÓ' : l.estado === 'pendiente' ? 'PENDIENTE' : 'SIN REVISAR';
            if (/^\d+$/.test(sku)) lines.push({ DetailType: 'ItemBasedExpenseLineDetail', Amount: 0, Description: `${tag}${que} · ${l.nombre || l.producto || ''}`.slice(0, 4000), ItemBasedExpenseLineDetail: { ItemRef: { value: sku }, Qty: 0, UnitPrice: r2(Number(l.costo_caja) || 0) } });
            else sinLigarNo.push(`${que}: ${l.producto || l.nombre || ''} (${nfmtSrv(l.cantidad)} cajas)`);
            return;
          }
          if (!/^\d+$/.test(sku)) { faltan.push(l.nombre || l.producto); return; }
          // Lo aprendido en Costeo manda; si no hay nada, las piezas fijas del archivo
          const memAp = (pzMem || {})[codeKey(sku)];
          const mem = memAp != null ? memAp : pzFijo(l, sku);
          // Lo que decidió Costeo para ESTE renglón manda (la factura puede venir en cajas o ya en piezas); la memoria solo si no hay Costeo
          const fijo = pzFijo(l, sku) || 0;
          // Piezas fijas mandan si nadie lo marcó a mano en Costeo
          const fijoManda = fijo > 1 && !cs.pzSet && !(memAp > 1);
          const deCosteo = cs.sku != null && cs.pz != null && !fijoManda;
          let pzL = fijoManda ? fijo : deCosteo ? (cs.pz > 1 ? cs.pz : 0) : mem > 1 ? mem : 0;
          // El total impreso del renglón manda: si cuadra con "cantidad en piezas × costo de una pieza", la cantidad ya son piezas
          // (pasó con Cortes iLAM1202: 256 piezas de Ketchup BB con el precio convertido a caja → la orden decía 8,192)
          let yaPiezas = false;
          const tl = Number(l.total_linea) || 0, cant = Number(l.cantidad) || 0, cc = Number(l.costo_caja) || 0;
          const nCaja = pzL > 1 ? pzL : Number(l.unidades_por_caja) > 1 ? Number(l.unidades_por_caja) : 0;
          if (nCaja > 1 && tl > 0 && cant > 0 && Math.abs(cant * cc / nCaja - tl) < Math.abs(cant * cc - tl)) yaPiezas = true;
          // Si el costo del renglón no llega ni al precio de venta de UNA pieza, la factura ya viene en piezas: no se multiplica
          // (también cuando todavía no hay Costeo: iLAM1248 se mandó antes de costear y el Queso Doña Nita salió ×12)
          const yaEsPieza = precioPz[sku] > 0 && (Number(l.costo_caja) || 0) <= precioPz[sku] * 1.2;
          if (fijoManda) yaPiezas = false; // la cantidad de Blue Arch siempre viene en cajas
          if (pzL > 1 && yaEsPieza && !fijoManda) pzL = 0;
          const porPieza = pzL > 1 || (!deCosteo && mem == null && !yaEsPieza && /each|count|pieza|unit/i.test(units[sku] || ''));
          const n = pzL > 1 ? pzL : piezasDe(l);
          if (porPieza && !(n > 1)) { faltan.push(`${l.nombre || l.producto} (por pieza: no sé cuántas trae la caja)`); return; }
          const costo = Number(l.costo_caja) || 0;
          // yaPiezas y se vende por caja: las piezas de la factura se pasan a cajas (precio por caja)
          const qty = porPieza ? (yaPiezas ? cajas : cajas * n) : yaPiezas ? r2(cajas / nCaja) : cajas;
          const price = porPieza ? (fijoManda && precioFijoEsPieza ? r2(costo) : r2(costo / n)) : r2(costo);
          lines.push({ DetailType: 'ItemBasedExpenseLineDetail', Amount: r2(qty * price), Description: (tag + String(l.nombre || l.producto || '') + (l.estado === 'parcial' ? ` · LLEGARON ${cajas} DE ${l.cantidad}` : '')).slice(0, 4000),
            ItemBasedExpenseLineDetail: { ItemRef: { value: sku }, Qty: qty, UnitPrice: price } });
        });
        if (faltan.length) return res.status(409).json({ error: `Faltan productos por ligar: ${faltan.slice(0, 8).join(' · ')}${faltan.length > 8 ? '…' : ''}`, code: 'faltan' });
        if (!lines.some((x) => x.ItemBasedExpenseLineDetail.Qty > 0)) return res.status(400).json({ error: 'No hay nada recibido para la factura' });
        // Fecha: el día que llegó la mercancía (bodega terminó el recibo), como lo hace Jona; si no, la de la factura
        const ctDate = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
        const fecha = revisado && rec.doneAt ? ctDate(rec.doneAt) : /^\d{4}-\d{2}-\d{2}$/.test(src.fecha || '') ? src.fecha : todayCT();
        if (enInsitu) {
          // Recepción de mercancía (Item Receipt) en InSitu: por si InSitu la manda a QuickBooks como "Recibo de artículo"
          const stocks = await insituGet('/inventory_stock', {}, true);
          const wc = {}; stocks.forEach((w) => { wc[w.warehouse_id] = (wc[w.warehouse_id] || 0) + 1; });
          const defW = Number(Object.keys(wc).sort((a, b) => wc[b] - wc[a])[0]);
          const bc = {};
          for (const path of ['/item_receipt', '/inventory_adjustment']) {
            try {
              const j = await insituGet(path, { limit: 200, order: JSON.stringify([['id', 'DESC']]) });
              (Object.values(j).find(Array.isArray) || []).forEach((x) => [x, ...(Array.isArray(x.lines) ? x.lines : [])].forEach((y) => { if (y && y.bin_location_id && y.warehouse_id) { const k = y.warehouse_id + '|' + y.bin_location_id; bc[k] = (bc[k] || 0) + 1; } }));
            } catch (e) { /* sigue */ }
          }
          const binFor = (wid) => { const k = Object.keys(bc).filter((x) => x.startsWith(wid + '|')).sort((a, b) => bc[b] - bc[a])[0] || Object.keys(bc).sort((a, b) => bc[b] - bc[a])[0]; return k ? Number(k.split('|')[1]) : undefined; };
          const rl = [];
          for (const ln of lines) {
            const code = ln.ItemBasedExpenseLineDetail.ItemRef.value;
            const pr = await insituGet('/products', { where: JSON.stringify({ code }) });
            const p = (Object.values(pr).find(Array.isArray) || []).find((x) => String(x.code).trim() === code);
            if (!p) return res.status(409).json({ error: `${ln.Description}: no está en InSitu todavía`, code: 'faltan' });
            const mine = stocks.filter((x) => x.product_id === p.id);
            const wid = mine.length ? mine.sort((a, b) => (Number(b.stock) || 0) - (Number(a.stock) || 0))[0].warehouse_id : defW;
            const l = (rec && rec.lines || []).find((x) => String(x.sku || x.qbId) === code) || {};
            rl.push({ product_id: p.id, product_code: code, product_name: p.name, warehouse_id: wid, bin_location_id: binFor(wid), quantity: ln.ItemBasedExpenseLineDetail.Qty, product_cost: ln.ItemBasedExpenseLineDetail.UnitPrice, amount: ln.Amount, ...(l.caducidad ? { exp_date: l.caducidad } : {}) });
          }
          const payload = { vendor_code: vendorId, vendor_name: String(src.proveedor || ''), trn_date: fecha, total_amount: r2(rl.reduce((a, x) => a + x.amount, 0)), remark: `Factura ${doc} · creada por la IA (${who})`.slice(0, 250), lines: rl };
          const d = await insituPost('/item_receipt', payload);
          const ir = (d && (d.item_receipt || d.data)) || {};
          const bill = { id: ir.id || '', doc, total: payload.total_amount, at: Date.now(), by: who, lineas: rl.length, recibido: !!revisado };
          if (rec) await db('PATCH', 'recibos/' + rec.id, { insitu: bill });
          await log({ action: 'insitu-recepcion', name: `${src.proveedor} #${doc}`, insituId: bill.id, total: bill.total, lineas: rl.length, by: who });
          return res.json({ ok: true, bill, tipo: 'insitu' });
        }
        // QuickBooks no deja meter inventario antes de la fecha de inicio del producto: se adelanta (productos recién dados de alta)
        for (const ln of (esPO ? [] : lines)) {
          const it = await qbItem(ln.ItemBasedExpenseLineDetail.ItemRef.value);
          if (it && it.Type === 'Inventory' && it.InvStartDate && it.InvStartDate > fecha) {
            await qb('POST', 'item', { Id: it.Id, SyncToken: it.SyncToken, sparse: true, InvStartDate: fecha });
            await log({ action: 'qb-inv-start', name: it.Name, qbId: it.Id, de: it.InvStartDate, a: fecha, by: who });
          }
        }
        const nota = `Creada por la IA (${who}) · ${revisado ? 'cantidades recibidas en bodega' : 'cantidades de la factura'}${esPO ? ' · recíbela en Recibo de artículo' : ''}${sinLigarNo.length ? ' · Sin producto en QuickBooks: ' + sinLigarNo.join(' · ') : ''}`.slice(0, 4000);
        const payload = { VendorRef: { value: vendorId }, TxnDate: fecha, Line: lines, PrivateNote: nota };
        if (esPO) Object.assign(payload, { POStatus: 'Open', Memo: `Factura ${doc}`.slice(0, 4000) });
        if (doc) payload.DocNumber = doc;
        const d = await qb('POST', ENT.toLowerCase(), payload);
        const x = d[ENT];
        const bill = { id: x.Id, doc, total: x.TotalAmt, at: Date.now(), by: who, lineas: lines.length, recibido: !!revisado };
        if (rec) await db('PATCH', 'recibos/' + rec.id, { [campo]: bill });
        if (cos && (body.costeoId || (rec && rec.costeoId))) await db('PATCH', 'costeoFacturas/' + codeKey(body.costeoId || rec.costeoId), { [campo]: bill });
        await log({ action: esPO ? 'qb-po' : 'qb-bill', name: `${src.proveedor} #${doc}`, qbId: x.Id, total: x.TotalAmt, lineas: lines.length, by: who });
        return res.json({ ok: true, bill, tipo: campo });
      }
      case 'novedad_num': {
        // Número consecutivo del "Formato de Novedad" de Cortes (el siguiente después del 9 es el 10); uno por recibo
        const rid = codeKey(body.id);
        const rec = await db('GET', 'recibos/' + rid);
        if (!rec) return res.status(404).json({ error: 'No existe el recibo' });
        if (rec.novedad && rec.novedad.num) return res.json({ num: rec.novedad.num, at: rec.novedad.at });
        const ult = Number(await db('GET', 'novedadSeq')) || 9;
        const num = ult + 1;
        await db('PUT', 'novedadSeq', num);
        const novedad = { num, at: Date.now(), by: who };
        await db('PATCH', 'recibos/' + rid, { novedad });
        return res.json(novedad);
      }
      case 'recibo_inventario': {
        if (PAUSA_RECIBO_QB) return res.status(403).json({ error: 'Pausado por ahora: el recibo se hace a mano en QuickBooks.' });
        // Reintentar meter el inventario de un recibo ya terminado (ej. faltaba la sesión de InSitu)
        const rid = codeKey(body.id);
        const rec = await db('GET', 'recibos/' + rid);
        if (!rec || !['revisado', 'costeado'].includes(rec.status)) return res.status(400).json({ error: 'Ese recibo no está terminado' });
        if (body.manual === true) { rec.invManual = true; await db('PATCH', 'recibos/' + rid, { invManual: true }); }
        const inv = await recInventario(rec);
        if (inv) await db('PATCH', 'recibos/' + rid, { inv });
        return res.json({ inv });
      }
      case 'recibo_list': {
        const all = (await db('GET', 'recibos')) || {};
        const list = Object.values(all).map((f) => {
          const L = f.lines || [];
          const c = (e) => L.filter((l) => l.estado === e).length;
          return { id: f.id, proveedor: f.proveedor, factura: f.factura, fecha: f.fecha, status: f.status, by: f.by, ts: f.ts, updated: f.updated, doneAt: f.doneAt || null,
            lines: L.length, ok: c('ok'), parcial: c('parcial'), no: c('no'), pendiente: c('pendiente'), sinRevisar: c(''),
            fechas: L.filter((l) => l.caducidad).length, costeoId: f.costeoId || null, origen: f.origen || 'bodega', updatedBy: f.updatedBy || '', invManual: !!f.invManual, bill: f.bill || null, po: f.po || null, insitu: f.insitu || null, novedad: f.novedad || null,
            inv: f.inv ? { hechos: Object.keys(f.inv.aplicado || {}).length, errores: (f.inv.errores || []).slice(0, 8) } : null };
        }).sort((a, b) => (b.updated || b.ts) - (a.updated || a.ts)).slice(0, 60);
        return res.json({ list });
      }
      case 'borrar': {
        // Borra una factura de Costeo (ej. de prueba) y su recibo ligado, con sus fechas de caducidad.
        // Los cambios que ya se hayan aplicado en QuickBooks NO se deshacen.
        const id = codeKey(body.id);
        const f = await db('GET', 'costeoFacturas/' + id);
        if (!f) return res.status(404).json({ error: 'No existe' });
        const recs = (await db('GET', 'recibos')) || {};
        const ligados = Object.values(recs).filter((r) => r.costeoId === id || (f.key && r.key === f.key));
        for (const r of ligados) {
          await syncLotes(r.id, r, { lines: [] }); // quita sus entradas de lotes
          await db('DELETE', 'recibos/' + r.id);
        }
        await db('DELETE', 'costeoFacturas/' + id);
        try { await log({ action: 'costeo-borrar', factura: f.factura, proveedor: f.proveedor, recibos: ligados.length, by: who }); } catch (e) { /* el registro no detiene el borrado */ }
        return res.json({ ok: true, recibos: ligados.length, aplicados: (f.lines || []).filter((l) => l.aplicado).length });
      }
      case 'recibo_find': {
        const r = await findRecibo(vendorKey(body.proveedor) + '|' + codeKey(body.factura));
        return res.json({ recibo: r || null });
      }
      case 'recibo_get': {
        const f = await db('GET', 'recibos/' + codeKey(body.id));
        if (!f) return res.status(404).json({ error: 'No existe' });
        // Si Costeo ya cambió los renglones (separó un mix, ligó otro producto), se pone al día al abrirlo
        if (f.status === 'borrador' && f.costeoId) {
          const cl = await db('GET', 'costeoFacturas/' + codeKey(f.costeoId) + '/lines');
          if (Array.isArray(cl) && cl.length) { const up = reciboAlDia(f, cl); if (up.lines) { await db('PATCH', 'recibos/' + f.id, up); Object.assign(f, up); } }
        } else if (f.costeoId) {
          // Ya revisado/costeado: solo se le pone el producto que ligó, religó o dio de alta Costeo (no se cambia nada más)
          const cl = (await db('GET', 'costeoFacturas/' + codeKey(f.costeoId) + '/lines')) || [];
          const nk = (s) => norm(s).replace(/[^a-z0-9]+/g, ' ').trim();
          let cambio = false;
          (f.lines || []).forEach((l, i) => {
            if (l.how === 'agregado') return;
            const mismos = cl.filter((x) => x && nk(x.producto) === nk(l.producto));
            const c = mismos.find((x) => (x.codigo_proveedor || '') === (l.codigo_proveedor || '')) || mismos[0];
            const sku = c && String(c.sku || c.qbId || '');
            if (!/^\d+$/.test(sku)) return;
            // Si el mismo nombre está ligado a productos distintos en Costeo (ej. sabores), no se adivina
            if (l.sku && !/revisa/.test(l.how || '') && new Set(mismos.map((x) => String(x.sku || x.qbId || ''))).size > 1) return;
            if (sku !== String(l.sku || '') || /revisa/.test(l.how || '')) { f.lines[i] = { ...l, sku, nombre: c.nombre || l.nombre || l.producto, how: 'costeo', photo: '', upcSis: '' }; cambio = true; }
          });
          if (cambio) await db('PATCH', 'recibos/' + f.id, { lines: f.lines });
        }
        return res.json({ recibo: f });
      }
      case 'recibo_costeado': {
        const id = codeKey(body.id);
        const f = await db('GET', 'recibos/' + id);
        if (!f) return res.status(404).json({ error: 'No existe' });
        await db('PATCH', 'recibos/' + id, { status: 'costeado', costeoId: str(body.costeoId, 40), costeadoBy: who, costeadoAt: Date.now() });
        return res.json({ ok: true });
      }
      case 'lote_add': {
        // Fecha puesta a mano (ej. mercancía que ya estaba en la bodega sin fecha)
        const sku = codeKey(body.sku), fecha = ymdOk(body.fecha), q = num(Number(body.q));
        if (!sku || !fecha || !(q > 0)) return res.status(400).json({ error: 'Faltan producto, fecha o cajas' });
        await db('PATCH', '', {
          [`lotes/${sku}/n`]: str(body.nombre, 160),
          [`lotes/${sku}/f/${fecha}/e/m_${Date.now().toString(36)}`]: { q, f: 'a mano', p: '', ts: Date.now(), by: who },
        });
        return res.json({ ok: true });
      }
      case 'lote_del': {
        // Quita las fechas puestas a mano de un producto en esa fecha (las de recibos no se tocan)
        const sku = codeKey(body.sku), fecha = ymdOk(body.fecha);
        const e = (await db('GET', `lotes/${sku}/f/${fecha}/e`)) || {};
        const up = {};
        Object.keys(e).filter((k) => k.startsWith('m_')).forEach((k) => { up[`lotes/${sku}/f/${fecha}/e/${k}`] = null; });
        if (Object.keys(up).length) await db('PATCH', '', up);
        return res.json({ ok: true, n: Object.keys(up).length });
      }
      /* ---------- Créditos a clientes (Rocío): revisión con las facturas de InSitu y seguimiento ---------- */
      case 'cr_clientes': {
        if (!CLI_CACHE.at || Date.now() - CLI_CACHE.at > 10 * 60000) {
          const list = await insituGet('/customers', {}, true);
          CLI_CACHE.list = list.filter((c) => !c.disabled && (c.branch_name || c.branch_code))
            .map((c) => ({ code: String(c.branch_code || c.id), name: String(c.branch_name || c.branch_code), seller: c.mobile_user_login || '', city: c.ship_address_city || c.city || '' }));
          CLI_CACHE.at = Date.now();
        }
        return res.json({ clientes: CLI_CACHE.list });
      }
      case 'cr_historial': {
        // Todo lo que se le vendió a ese cliente en 3 años (la IA filtra: el producto, su CR- y los parecidos)
        const code = str(body.code, 60);
        if (!code) return res.status(400).json({ error: 'Falta el cliente' });
        const d = new Date(); d.setDate(d.getDate() - 1095);
        const rango = { fromDate: d.toISOString().slice(0, 10), toDate: todayCT() };
        const delCliente = (i) => [i.client_branch_code, i.client_nit, i.account_number].map((x) => String(x || '')).includes(code);
        let invs = (await insituGet('/invoices', { ...rango, where: JSON.stringify({ client_branch_code: code }) }, true)).filter(delCliente);
        if (!invs.length) invs = (await insituGet('/invoices', { ...rango, where: JSON.stringify({ client_nit: code }) }, true)).filter(delCliente);
        let vendedor = '', lastT = 0;
        const lines = [];
        invs.forEach((inv) => {
          if (invCancel(inv)) return;
          const fecha = invYmd(inv.invoice_date || inv.invoice_ship_date);
          const t = Date.parse(fecha);
          const mu = inv.mobile_user || {};
          if (t >= lastT && (mu.name || inv.mobile_user_login)) { lastT = t; vendedor = mu.name || inv.mobile_user_login; }
          (inv.invoiceDetailList || []).forEach((l) => {
            const pc = String(l.product_code || '').trim();
            if (!pc || lines.length >= 6000) return;
            lines.push({ sku: pc, fecha, factura: inv.invoice_number || '', cant: Number(l.quantity) || 0, precio: num(Number(l.product_price)), unidades: str(l.units, 20) });
          });
        });
        lines.sort((a, b) => (a.fecha < b.fecha ? 1 : -1));
        return res.json({ facturas: invs.length, desde: rango.fromDate, vendedor, lineas: lines });
      }
      case 'cr_save': {
        const c = body.credito || {};
        const id = /^[a-z0-9]{6,32}$/.test(String(c.id || '')) ? String(c.id) : Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
        const prev = await db('GET', 'creditos/' + id);
        const rec = {
          id, cliente: { code: str(c.cliente && c.cliente.code, 60), name: str(c.cliente && c.cliente.name, 120) },
          vendedor: str(c.vendedor, 80), nota: str(c.nota, 500),
          lineas: (Array.isArray(c.lineas) ? c.lineas : []).slice(0, 60).map((l) => ({
            sku: str(l.sku, 40), nombre: str(l.nombre, 160), skuOrig: str(l.skuOrig, 40), nombreOrig: str(l.nombreOrig, 160),
            piezas: num(Number(l.piezas)), precio: num(Number(l.precio)), motivo: str(l.motivo, 40), caducidad: ymdOk(l.caducidad),
            alerta: str(l.alerta, 300),
          })),
          status: (prev && prev.status) || 'capturado', numero: (prev && prev.numero) || '',
          by: (prev && prev.by) || who, ts: (prev && prev.ts) || Date.now(), updated: Date.now(),
        };
        rec.total = num(rec.lineas.reduce((a, l) => a + (l.piezas || 0) * (l.precio || 0), 0));
        await db('PUT', 'creditos/' + id, rec);
        return res.json({ id });
      }
      case 'cr_list': {
        const all = (await db('GET', 'creditos')) || {};
        return res.json({ list: Object.values(all).sort((a, b) => (b.updated || b.ts) - (a.updated || a.ts)).slice(0, 200) });
      }
      case 'cr_aplicar': {
        const id = codeKey(body.id), numero = str(body.numero, 40);
        if (!(await db('GET', 'creditos/' + id))) return res.status(404).json({ error: 'No existe' });
        await db('PATCH', 'creditos/' + id, numero ? { status: 'aplicado', numero, aplicadoBy: who, aplicadoAt: Date.now() } : { status: 'capturado', numero: '' });
        return res.json({ ok: true });
      }
      case 'cr_qb': {
        // Nota de crédito (Credit Memo) en QuickBooks con lo capturado en la IA: cliente, productos CR- en piezas, motivo,
        // vendedor y las compras del cliente (con número de factura). No duplica.
        const id = codeKey(body.id);
        const c = await db('GET', 'creditos/' + id);
        if (!c) return res.status(404).json({ error: 'No existe' });
        if (c.qb && c.qb.id) {
          let sigue = true; try { const g = await qb('GET', 'creditmemo/' + c.qb.id); sigue = !!(g && g.CreditMemo); } catch (e) { sigue = false; }
          if (sigue) return res.json({ ya: true, qb: c.qb });
        }
        // Cliente en QuickBooks: el elegido, o por nombre
        let custId = /^\d+$/.test(String(body.customerId || '')) ? String(body.customerId) : '';
        if (!custId) {
          const nm = String((c.cliente && c.cliente.name) || '').trim();
          const exact = ((await qbQuery(`select Id, DisplayName from Customer where DisplayName = '${nm.replace(/'/g, "\\'")}'`)).Customer || []);
          if (exact.length === 1) custId = String(exact[0].Id);
          else {
            const all = [];
            for (let pos = 1; pos < 5000; pos += 1000) { const r = await qbQuery(`select Id, DisplayName from Customer where Active = true startposition ${pos} maxresults 1000`); all.push(...(r.Customer || [])); if ((r.Customer || []).length < 1000) break; }
            const n = norm(nm), cand = all.filter((x) => norm(x.DisplayName) === n);
            if (cand.length === 1) custId = String(cand[0].Id);
            else return res.status(409).json({ error: `No encontré al cliente "${nm}" en QuickBooks: elígelo`, code: 'no_customer', customers: all.map((x) => ({ id: String(x.Id), name: x.DisplayName })).sort((a, b) => a.name.localeCompare(b.name)) });
          }
        }
        const lineas = (c.lineas || []).filter((l) => l.piezas > 0);
        const malos = lineas.filter((l) => !/^\d+$/.test(String(l.sku || '')));
        if (malos.length) return res.status(409).json({ error: `Estos productos no están ligados a QuickBooks: ${malos.map((l) => l.nombre).join(', ')}` });
        if (!lineas.length) return res.status(400).json({ error: 'El crédito no tiene productos' });
        // Solo productos CR-: si se usa el producto normal, la nota regresaría esas piezas al inventario
        const noCr = lineas.filter((l) => !/^\s*CR\s*-/i.test(String(l.nombre || '')));
        if (noCr.length) return res.status(409).json({ error: `Estos productos no son CR- (la nota regresaría piezas al inventario): ${noCr.map((l) => l.nombre).join(', ')}. Usa su versión CR- o haz la nota a mano.` });
        const compras = Array.isArray(body.compras) ? body.compras : [];
        const Line = lineas.map((l) => ({ DetailType: 'SalesItemLineDetail', Amount: r2(l.piezas * l.precio), Description: `${l.nombre}${l.motivo ? ' · ' + l.motivo : ''}`.slice(0, 4000),
          SalesItemLineDetail: { ItemRef: { value: String(l.sku) }, Qty: l.piezas, UnitPrice: r2(l.precio) } }));
        const memo = [`Motivo: ${[...new Set(lineas.map((l) => l.motivo).filter(Boolean))].join(', ') || '—'}`, c.vendedor ? `Vendedor: ${c.vendedor}` : '',
          ...lineas.map((l, i) => compras[i] ? `${l.nombre}: compras ${str(compras[i], 300)}` : ''), c.nota ? `Nota: ${c.nota}` : ''].filter(Boolean).join(' | ').slice(0, 1000);
        const payload = { CustomerRef: { value: custId }, TxnDate: todayCT(), Line, CustomerMemo: { value: memo }, PrivateNote: `Creada por la IA (${who}) · crédito ${id}`.slice(0, 4000) };
        const d = await qb('POST', 'creditmemo', payload);
        const cm = d.CreditMemo;
        const info = { id: cm.Id, doc: cm.DocNumber || '', total: cm.TotalAmt, at: Date.now(), by: who };
        await db('PATCH', 'creditos/' + id, { qb: info, status: 'aplicado', numero: cm.DocNumber || ('QB ' + cm.Id), aplicadoBy: who, aplicadoAt: Date.now() });
        await log({ action: 'qb-creditmemo', name: c.cliente && c.cliente.name, qbId: cm.Id, total: cm.TotalAmt, by: who });
        return res.json({ ok: true, qb: info });
      }
      case 'cr_borrar': {
        await db('DELETE', 'creditos/' + codeKey(body.id));
        return res.json({ ok: true });
      }
      case 'insitu_token': {
        // La IA guarda la sesión de InSitu para que el servidor actualice existencia y fechas solo, cada hora.
        // Se guarda en un nodo que solo lee el servidor; nunca se regresa al navegador.
        if (RECIBO_ONLY.includes(who) || COSTEO_ONLY.includes(who)) return res.status(403).json({ error: 'Sin permiso' });
        const token = String(body.token || '').replace(/^Bearer\s+/i, '').trim();
        if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return res.status(400).json({ error: 'Sesión inválida' });
        const prev = await db('GET', 'insitu/token');
        if (!prev || prev.token !== token) await db('PUT', 'insitu/token', { token, scheme: body.scheme === '' ? '' : 'Bearer ', by: who, at: Date.now() });
        const last = (await db('GET', 'insitu/lastRun')) || {};
        return res.json({ ok: true, lastRun: last.at || null, error: last.error || null });
      }
      case 'lote_ajuste': {
        // La IA (con la existencia de InSitu) guarda cuánto queda de cada fecha; solo baja, nunca sube
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 500);
        const up = {}, now = Date.now();
        const lotesAll = (await lotesDb());
        items.forEach((x) => {
          const sku = codeKey(x.sku), fecha = ymdOk(x.fecha), r = Number(x.r);
          if (!sku || !fecha || !(r >= 0)) return;
          // Lo recién puesto (últimos 10 días) no se recorta: el inventario tarda en llegar a InSitu
          const ents = Object.values(((lotesAll[sku] || {}).f || {})[fecha] && lotesAll[sku].f[fecha].e || {});
          if (ents.some((e) => now - (e.ts || 0) < 10 * 864e5)) return;
          up[`lotes/${sku}/f/${fecha}/aj`] = { r: r2(r), ts: now, by: who };
        });
        if (Object.keys(up).length) await db('PATCH', '', up);
        return res.json({ ok: true, n: Object.keys(up).length });
      }
      case 'avisos_tienda': {
        const c = await db('GET', 'avisosTienda');
        if (!body.force && c && c.at && Date.now() - c.at < 2 * 3600e3) return res.json(c);
        const list = await avisosTienda();
        const rec = { at: Date.now(), list };
        await db('PUT', 'avisosTienda', rec);
        return res.json(rec);
      }
      case 'lotes': {
        // { sku: { nombre, fechas: { 'YYYY-MM-DD': cajas recibidas con esa caducidad } } }
        // Lo que queda de cada fecha: si ya se ajustó con la existencia real (aj = {r, ts}), cuenta ese resto
        // más lo que entró después; si llega a 0 la fecha queda cerrada. 'prev' = fechas que ha tenido (para "¿la misma?")
        const all = (await lotesDb());
        const out = {};
        Object.entries(all).forEach(([sku, v]) => {
          const fechas = {};
          const prev = Object.keys(v.f || {}).sort().reverse().slice(0, 3);
          Object.entries(v.f || {}).forEach(([d, x]) => {
            const es = Object.entries(x.e || {});
            const aj = x.aj && typeof x.aj.r === 'number' ? x.aj : null;
            const q = aj ? aj.r + es.filter(([, e]) => (e.ts || 0) > aj.ts).reduce((a, [, e]) => a + (Number(e.q) || 0), 0)
              : es.reduce((a, [, e]) => a + (Number(e.q) || 0), 0);
            const last = es.reduce((a, [, e]) => Math.max(a, e.ts || 0), 0);
            const man = es.filter(([k]) => k.startsWith('m_')).length;
            if (q > 0) fechas[d] = { q: r2(q), ts: last, man, all: man === es.length };
          });
          if (Object.keys(fechas).length || prev.length) out[sku] = { nombre: v.n || '', fechas, prev };
        });
        return res.json({ lotes: out });
      }

      /* ---------- Solo lectura para el conector de Luis (Mexiquense) ----------
       * Devuelven el dato ya digerido. Ninguna escribe nada. */
      case 'clientes': {
        // Clientes de InSitu con la fecha de su ultimo pedido. Se cachea 30 min: barrer un ano de facturas es caro.
        if (!CONECTOR_CACHE.cli || Date.now() - CONECTOR_CACHE.cliAt > 30 * 60000) {
          const [cls, invs] = await Promise.all([
            insituGet('/customers', {}, true),
            insituGet('/invoices', { fromDate: diasAtras(365), toDate: todayCT() }, true),
          ]);
          const ult = {};
          invs.forEach((inv) => {
            if (invCancel(inv)) return;
            const f = invYmd(inv.invoice_date || inv.invoice_ship_date);
            if (!f) return;
            [inv.client_branch_code, inv.client_nit, inv.account_number].forEach((k) => {
              const c = String(k || ''); if (c && (!ult[c] || f > ult[c])) ult[c] = f;
            });
          });
          CONECTOR_CACHE.cli = cls.filter((c) => !c.disabled && (c.branch_name || c.branch_code)).map((c) => {
            const code = String(c.branch_code || c.id);
            return { code, nombre: String(c.branch_name || c.branch_code), ciudad: c.ship_address_city || c.city || '',
              estado: c.ship_address_state || c.state || '', telefono: str(c.phone || c.mobile, 30),
              vendedor: c.mobile_user_login || '', ultimo_pedido: ult[code] || '' };
          }).sort((a, b) => a.nombre.localeCompare(b.nombre));
          CONECTOR_CACHE.cliAt = Date.now();
        }
        return res.json({ clientes: CONECTOR_CACHE.cli, n: CONECTOR_CACHE.cli.length });
      }

      case 'facturas': {
        // Facturas y saldos desde QuickBooks, que es el dueno de las cuentas por cobrar.
        const desde = ymdOk(body.desde) || diasAtras(180), hasta = ymdOk(body.hasta) || todayCT();
        const cli = str(body.cliente, 120);
        const esc = (s) => String(s).replace(/'/g, "\\'");
        let where = `TxnDate >= '${desde}' AND TxnDate <= '${hasta}'`;
        if (cli) where += ` AND CustomerRef = '${esc(cli)}'`;
        const out = [];
        for (let pos = 1; pos <= 2000; pos += 200) {
          const q = await qbQuery(`SELECT * FROM Invoice WHERE ${where} STARTPOSITION ${pos} MAXRESULTS 200`);
          const arr = q.Invoice || [];
          arr.forEach((i) => out.push({
            numero: i.DocNumber || '', fecha: i.TxnDate || '', vence: i.DueDate || '',
            cliente: (i.CustomerRef && i.CustomerRef.name) || '', clienteId: (i.CustomerRef && i.CustomerRef.value) || '',
            total: r2(Number(i.TotalAmt) || 0), saldo: r2(Number(i.Balance) || 0),
            pagada: !(Number(i.Balance) > 0),
            vencida: Number(i.Balance) > 0 && !!i.DueDate && i.DueDate < todayCT(),
            productos: (i.Line || []).filter((l) => l.DetailType === 'SalesItemLineDetail').map((l) => ({
              sku: (l.SalesItemLineDetail.ItemRef && l.SalesItemLineDetail.ItemRef.value) || '',
              nombre: (l.SalesItemLineDetail.ItemRef && l.SalesItemLineDetail.ItemRef.name) || '',
              cant: Number(l.SalesItemLineDetail.Qty) || 0, precio: r2(Number(l.SalesItemLineDetail.UnitPrice) || 0),
              importe: r2(Number(l.Amount) || 0),
            })),
          }));
          if (arr.length < 200) break;
        }
        const porCobrar = r2(out.reduce((a, x) => a + x.saldo, 0));
        return res.json({ desde, hasta, facturas: out, n: out.length, por_cobrar: porCobrar,
          vencido: r2(out.filter((x) => x.vencida).reduce((a, x) => a + x.saldo, 0)) });
      }

      case 'ventas': {
        // Unidades vendidas por producto y por dia, de las facturas de InSitu. Para medir como le fue a un especial.
        const desde = ymdOk(body.desde) || diasAtras(90), hasta = ymdOk(body.hasta) || todayCT();
        const pide = new Set((Array.isArray(body.skus) ? body.skus : []).map((s) => String(s).trim()).filter(Boolean));
        const invs = await insituGet('/invoices', { fromDate: desde, toDate: hasta }, true);
        const prod = {};
        invs.forEach((inv) => {
          if (invCancel(inv)) return;
          const f = invYmd(inv.invoice_date || inv.invoice_ship_date);
          if (!f || f < desde || f > hasta) return;
          (inv.invoiceDetailList || []).forEach((l) => {
            const sku = String(l.product_code || '').trim();
            if (!sku || (pide.size && !pide.has(sku))) return;
            const p = (prod[sku] = prod[sku] || { sku, nombre: str(l.product_name || l.description, 120), unidades: 0, importe: 0, clientes: new Set(), d: {} });
            const q = Number(l.quantity) || 0;
            p.unidades += q;
            p.importe += Number(l.invoice_detail_net_value) || q * (Number(l.product_price) || 0);
            p.d[f] = r2((p.d[f] || 0) + q);
            const c = String(inv.client_branch_code || inv.client_nit || ''); if (c) p.clientes.add(c);
          });
        });
        const lista = Object.values(prod).map((p) => ({ ...p, unidades: r2(p.unidades), importe: r2(p.importe), clientes: p.clientes.size }))
          .sort((a, b) => b.unidades - a.unidades);
        return res.json({ desde, hasta, dias: Math.round((Date.parse(hasta) - Date.parse(desde)) / 864e5) + 1, productos: lista, n: lista.length });
      }

      case 'por_caducar': {
        // Lo que vence pronto y cuanto va a sobrar al llegar la fecha, segun la venta de los ultimos 90 dias.
        const dias = Math.min(365, Math.max(1, Math.round(Number(body.dias) || 30)));
        const [raw, cat] = await Promise.all([lotesDb(), db('GET', 'catalogo')]);
        const stockDe = {}, nombreDe = {};
        ((cat && Array.isArray(cat.items) && cat.items) || []).forEach((p) => {
          if (!p || !p.id) return;
          stockDe[codeKey(p.id)] = p.stock == null ? null : Number(p.stock);
          nombreDe[codeKey(p.id)] = p.name || '';
        });
        const hoy = Date.parse(todayCT() + 'T00:00:00Z');
        const filas = [];
        Object.entries(raw).forEach(([sku, v]) => {
          const fechas = Object.entries(v.f || {}).map(([d, x]) => ({ d, q: r2(loteQueda(x)) })).filter((x) => x.q > 0)
            .sort((a, b) => (a.d < b.d ? 1 : -1)); // nueva -> vieja, para repartir la existencia
          let left = stockDe[sku] == null ? null : Math.max(0, stockDe[sku]);
          fechas.forEach((x) => {
            const quedan = left == null ? x.q : Math.min(x.q, left);
            if (left != null) left -= quedan;
            if (quedan <= 0) return;
            const dd = Math.round((Date.parse(x.d + 'T00:00:00Z') - hoy) / 864e5);
            if (dd > dias) return;
            filas.push({ sku, nombre: nombreDe[sku] || v.n || '', fecha: x.d, dias: dd, cajas: r2(quedan), vencido: dd < 0 });
          });
        });
        filas.sort((a, b) => a.dias - b.dias);
        return res.json({ dentro_de_dias: dias, filas, n: filas.length,
          cajas: r2(filas.reduce((a, x) => a + x.cajas, 0)),
          vencidas: filas.filter((x) => x.vencido).length });
      }

      default:
        return res.status(400).json({ error: 'Acción desconocida' });
    }
  } catch (e) {
    return res.status(e.code === 'not_connected' ? 409 : 500).json({ error: String(e.message || e), code: e.code || '' });
  }
};

const CLI_CACHE = { at: 0, list: [] };
const CONECTOR_CACHE = { cli: null, cliAt: 0 }; // clientes del conector: barrer un ano de facturas es caro
const diasAtras = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
function invYmd(s) {
  const t = String(s || '');
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  const y = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return y ? y[0] : '';
}
const invCancel = (inv) => inv.cancelled === true || inv.cancelled === 1 || /cancel|void|anulad/i.test(inv.status || '');
// ¿Seguía vivo ese lote (con cajas) en el momento t? Usa las entradas hasta t y el último ajuste si fue antes de t.
function loteVivoEn(x, t) {
  const es = Object.values((x && x.e) || {});
  const aj = x && x.aj && typeof x.aj.r === 'number' ? x.aj : null;
  if (!es.some((e) => (e.ts || 0) <= t)) return false; // todavía no llegaba
  if (aj && aj.ts <= t) return aj.r + es.filter((e) => e.ts > aj.ts && e.ts <= t).reduce((a, e) => a + (Number(e.q) || 0), 0) > 0;
  return true;
}
// Avisos: tiendas que se llevaron un lote que ya vence (≤30 días o vencido hace ≤15) y no han vuelto a comprar ese producto
async function avisosTienda() {
  const hoy = todayCT(), dHoy = Date.parse(hoy + 'T12:00:00Z');
  const dias = (d) => Math.round((Date.parse(d + 'T12:00:00Z') - dHoy) / 864e5);
  const lotes = (await lotesDb());
  const cand = {};
  Object.entries(lotes).forEach(([sku, v]) => {
    const fs = Object.entries(v.f || {}).filter(([d]) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (fs.some(([d]) => dias(d) <= 30 && dias(d) >= -15)) cand[sku] = { n: v.n || '', fs };
  });
  if (!Object.keys(cand).length) return [];
  const from = new Date(dHoy - 150 * 864e5).toISOString().slice(0, 10);
  const invs = await insituGet('/invoices', { fromDate: from + ' 00:00:00', toDate: hoy + ' 23:59:59' }, true);
  const ult = {}; // cliente|sku → última compra
  invs.forEach((inv) => {
    if (invCancel(inv)) return;
    const fecha = invYmd(inv.invoice_date || inv.invoice_ship_date); if (!fecha) return;
    const cid = String(inv.client_branch_code || inv.client_nit || inv.account_number || inv.client_branch_name || '');
    if (!cid) return;
    const mu = inv.mobile_user || {};
    (inv.invoiceDetailList || []).forEach((l) => {
      const sku = String(l.product_code || '').trim(), q = Number(l.quantity) || 0;
      if (!cand[sku] || q <= 0) return;
      const k = cid + '|' + sku, prev = ult[k];
      if (prev && prev.fecha > fecha) return;
      if (prev && prev.fecha === fecha) { prev.cajas += q; return; }
      ult[k] = { cid, sku, fecha, cajas: q, factura: String(inv.invoice_number || ''), tienda: String(inv.client_branch_name || cid),
        vendedorId: String(inv.mobile_user_login || mu.login || inv.mobile_user_id || ''), vendedor: String(mu.name || inv.mobile_user_login || ''), tel: String(mu.phone || '') };
    });
  });
  const cat = await db('GET', 'catalogo');
  const nombre = {};
  ((cat && cat.items) || []).forEach((p) => { nombre[String(p.id)] = p.name; });
  const out = [];
  Object.values(ult).forEach((u) => {
    // Lote que salió (FEFO): el de fecha más próxima que ya había llegado, seguía con cajas y no estaba vencido ese día
    const t = Date.parse(u.fecha + 'T23:59:59Z');
    const lote = cand[u.sku].fs.filter(([d, x]) => d >= u.fecha && loteVivoEn(x, t)).map(([d]) => d).sort()[0];
    if (!lote) return;
    const dd = dias(lote);
    if (dd > 30 || dd < -15) return;
    out.push({ ...u, nombre: nombre[u.sku] || cand[u.sku].n || u.sku, caduca: lote, dias: dd, hace: -dias(u.fecha) });
  });
  return out.sort((a, b) => a.dias - b.dias || a.tienda.localeCompare(b.tienda)).slice(0, 300);
}
const NOV_TIPOS = ['damaged', 'missing item', 'short date format', 'spare'];
const RECIBO_ACTIONS = ['ord_list', 'ord_save', 'ordenes_data', 'novedad_num', 'qb_bill', 'recibo_inventario', 'parse', 'map', 'lookup', 'catalogo', 'recibo_find', 'lote_add', 'lote_del', 'recibo_save', 'recibo_list', 'recibo_get', 'lotes', 'avisos_tienda'];
const DAY_MS = 86400000;
const ESTADOS = ['', 'ok', 'parcial', 'no', 'pendiente'];
// Reporte de QuickBooks → filas planas: { n: nivel, t: 'h' encabezado | 'd' dato | 's' total, g: grupo, c: [texto de cada columna] }
function planoQb(r) {
  const cols = ((r && r.Columns && r.Columns.Column) || []).map((c) => String(c.ColTitle || ((c.MetaData || []).find((m) => m.Name === 'ColKey') || {}).Value || ''));
  const keys = ((r && r.Columns && r.Columns.Column) || []).map((c) => String(((c.MetaData || []).find((m) => m.Name === 'ColKey') || {}).Value || ''));
  const filas = [];
  const cd = (x) => ((x && x.ColData) || []).map((c) => String(c.value == null ? '' : c.value));
  // p: grupo de la sección principal (Income, COGS, Expenses…) a la que pertenece la fila
  const walk = (rows, n, top) => (rows || []).forEach((row) => {
    const p = n === 0 ? (row.group || '') : top;
    if (row.Header) filas.push({ n, t: 'h', g: row.group || '', p, c: cd(row.Header) });
    if (row.ColData) filas.push({ n, t: 'd', g: row.group || '', p, c: cd(row) });
    if (row.Rows) walk(row.Rows.Row, n + 1, p);
    if (row.Summary) filas.push({ n, t: 's', g: row.group || '', p, c: cd(row.Summary) });
  });
  walk(r && r.Rows && r.Rows.Row, 0, '');
  return { cols, keys, filas };
}
const ymdOk = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');

// Costeo cambió renglones (separó un mix, ligó a otro producto…): bodega ve lo mismo sin recargar nada.
// Lo que bodega ya revisó en un renglón que sigue igual se conserva.
const nfmtSrv = (n) => String(Math.round((Number(n) || 0) * 100) / 100);
function reciboAlDia(recibo, lines) {
  const nk = (s) => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]+/g, ' ').trim();
  const viejos = (recibo.lines || []).slice();
  const out = lines.map((l) => {
    const sku = l.sku || (l.nuevo && l.aplicado ? l.qbId : '');
    let j = viejos.findIndex((o) => nk(o.producto) === nk(l.producto) && sku && String(o.sku) === String(sku));
    if (j < 0) j = viejos.findIndex((o) => nk(o.producto) === nk(l.producto));
    const o = j >= 0 ? viejos.splice(j, 1)[0] : null;
    const base = { producto: l.producto, upc: l.upc, codigo_proveedor: l.codigo_proveedor, cantidad: l.cantidad, empaque: l.empaque, costo_caja: l.costo_caja, sku, nombre: l.nombre, how: 'costeo' };
    if (o && Number(o.cantidad) === Number(l.cantidad)) return { ...o, ...base, how: o.how || 'costeo' };
    return { ...base, estado: '', recibido: null, caducidad: l.caducidad || '', leida: l.caducidad || '', nota: '' };
  });
  out.push(...viejos.filter((o) => o && o.how === 'agregado')); // sobrantes que agregó bodega (no vienen en la factura)
  const igual = out.length === (recibo.lines || []).length && out.every((x, i) => nk(x.producto) === nk(recibo.lines[i].producto) && String(x.sku || '') === String(recibo.lines[i].sku || '') && x.nombre === recibo.lines[i].nombre);
  return igual ? {} : { lines: out, updated: Date.now(), updatedBy: 'costeo' };
}
// ---- Comportamiento del vendedor ----
const TZ_CT = 'America/Chicago';
const ctParts = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ_CT, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return { dia: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` }; };
// Fecha de InSitu → ms. Con zona (Z / +hh) se respeta; sin zona se toma como UTC (así guarda InSitu sus fechas de servidor)
const isMs = (v) => { if (v == null || v === '') return NaN; if (typeof v === 'number') return v > 1e12 ? v : v * 1000; const s = String(v).trim().replace(' ', 'T'); return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + 'Z'); };
const ctOffsetMin = (ymd) => { const d = new Date(ymd + 'T12:00:00Z'); const loc = new Date(d.toLocaleString('en-US', { timeZone: TZ_CT })); return Math.round((loc - new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }))) / 60000); };
const utcStr = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
async function vendActividad(desde, hasta, muestra) {
  const ini = Date.parse(desde + 'T00:00:00Z') - ctOffsetMin(desde) * 60000;
  const fin = Date.parse(hasta + 'T23:59:59Z') - ctOffsetMin(hasta) * 60000;
  const arrOf = (j) => (Array.isArray(j) ? j : (j && Object.values(j).find(Array.isArray)) || []);
  const users = arrOf(await insituGet('/mobile_users', { limit: 100 })).filter((u) => u && u.login && !u.disabled && u.enabled !== false)
    .map((u) => ({ login: String(u.login), name: String(u.name || u.login), driver: !!u.is_driver, picker: !!u.is_picker }));
  // Visitas: de la más nueva hacia atrás hasta salir del rango
  const visits = [];
  for (let off = 0; off < 6000; off += 500) {
    const page = arrOf(await insituGet('/visits', { limit: 500, offset: off, order: JSON.stringify([['id', 'DESC']]) }));
    let viejas = 0;
    page.forEach((v) => { const t = isMs(v.date_from ?? v.time_stamp); if (!isFinite(t)) return; if (t < ini) { viejas++; return; } if (t <= fin) visits.push({ ...v, _t: t }); });
    if (page.length < 500 || viejas === page.length) break;
  }
  const orders = (await insituGet('/orders', { fromDate: utcStr(ini - 864e5), toDate: utcStr(fin + 864e5) }, true))
    .filter((o) => !(o.cancelled === true || o.cancelled === 1)).map((o) => ({ ...o, _t: isMs(o.order_date ?? o.trn_date) })).filter((o) => o._t >= ini && o._t <= fin);
  const porVisita = {};
  orders.forEach((o) => { if (o.visit_id) (porVisita[String(o.visit_id)] = porVisita[String(o.visit_id)] || []).push(o); });
  // Rastreo: primera y última señal del día (para inicio / fin de jornada)
  const track = {};
  await Promise.all(users.map(async (u) => {
    try {
      const pts = arrOf(await insituGet('/user_tracking', { mobile_user_login: u.login, fromDate: utcStr(ini), toDate: utcStr(fin) }));
      pts.forEach((p) => { const t = isMs(p.mobile_date); if (!isFinite(t)) return; const { dia } = ctParts(t); const k = u.login + '|' + dia; const x = (track[k] = track[k] || { a: t, b: t, n: 0 }); x.a = Math.min(x.a, t); x.b = Math.max(x.b, t); x.n++; });
    } catch (e) { /* sin rastreo de ese usuario */ }
  }));
  const loginDe = (v) => String(v.mobile_user_login || (v.mobile_user && v.mobile_user.login) || '');
  const idLogin = {}; visits.forEach((v) => { if (v.mobile_user_id && loginDe(v)) idLogin[String(v.mobile_user_id)] = loginDe(v); });
  // Duración: por la hora de salida si viene como fecha; si no, "length" (segundos si es grande, minutos si es chico)
  const durMin = (v) => { const f = typeof v.finished === 'string' && /\d{4}-\d{2}-\d{2}/.test(v.finished) ? isMs(v.finished) : NaN; if (isFinite(f) && f > v._t) return Math.round((f - v._t) / 60000); const L = Number(v.length); if (isFinite(L) && L > 0) return L >= 120 ? Math.round(L / 60) : Math.round(L); return null; };
  const out = users.map((u) => {
    const dias = {};
    const dia = (d) => (dias[d] = dias[d] || { dia: d, visitas: [], pedidos: 0, venta: 0, pedidosSinVisita: 0 });
    visits.filter((v) => (loginDe(v) || idLogin[String(v.mobile_user_id)]) === u.login).sort((a, b) => a._t - b._t).forEach((v) => {
      const { dia: d, hm } = ctParts(v._t);
      const os = porVisita[String(v.id)] || [];
      dia(d).visitas.push({ id: String(v.id), hora: hm, tienda: String(v.place_name || v.place_code || '—').slice(0, 80), codigo: String(v.place_code || ''), min: durMin(v),
        pedido: os.length ? r2(os.reduce((a, o) => a + (Number(o.order_netvalue) || 0), 0)) : 0, tipo: String(v.visit_type ?? ''), motivo: String(v.newness_msg || v.newness_msg2 || v.remark || '').slice(0, 160) });
    });
    orders.filter((o) => String(o.mobile_user_login || '') === u.login).forEach((o) => { const x = dia(ctParts(o._t).dia); x.pedidos++; x.venta = r2(x.venta + (Number(o.order_netvalue) || 0)); if (!o.visit_id) x.pedidosSinVisita++; });
    Object.values(dias).forEach((x) => {
      const tk = track[u.login + '|' + x.dia];
      const ts = x.visitas.map((v) => v.hora).sort();
      x.inicio = tk ? ctParts(tk.a).hm : ts[0] || null; x.fin = tk ? ctParts(tk.b).hm : ts[ts.length - 1] || null;
      x.horas = tk ? r2((tk.b - tk.a) / 36e5) : null;
      x.tiendas = new Set(x.visitas.map((v) => v.codigo || v.tienda)).size;
      x.conPedido = x.visitas.filter((v) => v.pedido > 0).length;
      const ds = x.visitas.map((v) => v.min).filter((m) => m != null);
      x.minProm = ds.length ? Math.round(ds.reduce((a, b) => a + b, 0) / ds.length) : null;
      x.cortas = x.visitas.filter((v) => v.min != null && v.min < 3).length;
    });
    const L = Object.values(dias).sort((a, b) => a.dia.localeCompare(b.dia));
    const sum = (k) => L.reduce((a, x) => a + (x[k] || 0), 0);
    const nv = L.reduce((a, x) => a + x.visitas.length, 0);
    return { login: u.login, name: u.name, driver: u.driver, picker: u.picker, dias: L,
      tot: { dias: L.filter((x) => x.visitas.length || x.pedidos).length, visitas: nv, conPedido: sum('conPedido'), pedidos: sum('pedidos'), venta: r2(sum('venta')), cortas: sum('cortas') } };
  }).filter((u) => u.dias.length);
  const res = { desde, hasta, at: Date.now(), vendedores: out };
  if (muestra) { const v = visits[0] || {}; res.muestra = { date_from: v.date_from, finished: v.finished, length: v.length, time_stamp: v.time_stamp, visit_type: v.visit_type, tracking_type: v.tracking_type, mobile_date_sync: v.mobile_date_sync, order_date: (orders[0] || {}).order_date, nVisitas: visits.length, nPedidos: orders.length }; }
  return res;
}
async function findRecibo(key) {
  if (!key || /\|$/.test(key)) return null;
  const all = (await db('GET', 'recibos')) || {};
  return Object.values(all).filter((r) => r.key === key).sort((a, b) => (b.updated || b.ts) - (a.updated || a.ts))[0] || null;
}

// Lotes = producto + fecha de caducidad. Cada recibo deja su entrada (lotes/{sku}/f/{fecha}/e/{recibo_renglón}):
// la misma fecha suma, otra fecha es otro lote. Al volver a guardar un recibo se reemplazan sus entradas.
// No toca el inventario de InSitu ni de QuickBooks.
// ---- Inventario desde Recibo ----
// Solo recibos terminados desde que existe esto (los de antes ya se metieron a mano).
// Se guarda lo aplicado por producto: si Jona corrige después, solo se ajusta la diferencia (nunca se duplica).
const INV_DESDE = Date.parse('2026-10-09T20:00:00Z');
function piezasDe(l) {
  if (Number(l.unidades_por_caja) > 1) return Number(l.unidades_por_caja);
  const s = `${l.producto || ''} ${l.empaque || ''} ${l.nombre || ''}`;
  const m = s.match(/\bcj\.?\s*(\d{1,3})\b/i) || s.match(/\bcaja\s*(?:de\s*)?(\d{1,3})\b/i) || s.match(/\b(\d{1,3})\s*(?:unds?|pzas?|piezas|pcs|ct)\b/i) || s.match(/(?:^|\s)(\d{1,3})\s*\/\s*\d/);
  return m ? Number(m[1]) : 0;
}
// APAGADO (10 oct 2026): el inventario de InSitu viene de QuickBooks (Jona hace "Recibir artículos" en QB),
// así que ajustar InSitu directo duplicaría. Solo se permite REGRESAR lo que la IA ya hubiera metido.
const INV_INSITU_ACTIVO = false;
const PAUSA_RECIBO_QB = true; // botones de mandar a QuickBooks/InSitu desde Recibo/Costeo, pausados
async function recInventario(rec) {
  if (!rec.doneAt || rec.doneAt < INV_DESDE) return rec.inv || null;
  if (!INV_INSITU_ACTIVO && !Object.values((rec.inv && rec.inv.aplicado) || {}).some((v) => v)) return rec.inv || null;
  if (!INV_INSITU_ACTIVO) rec = { ...rec, invManual: true }; // si algo ya entró por la IA, se regresa
  const inv = { ...(rec.inv || {}), aplicado: { ...((rec.inv && rec.inv.aplicado) || {}) }, detalle: { ...((rec.inv && rec.inv.detalle) || {}) }, errores: [], at: Date.now() };
  const [pzMem, cat] = await Promise.all([db('GET', 'costeoPz'), db('GET', 'catalogo')]);
  const units = {};
  ((cat && cat.items) || []).forEach((p) => { units[String(p.id)] = String(p.units || ''); });
  const target = {}, cajasBy = {};
  // Metido a mano: no se mete nada (y lo que la IA ya hubiera metido se regresa)
  if (!rec.invManual) rec.lines.forEach((l) => {
    if (!l.sku) return;
    const cajas = l.estado === 'ok' ? l.cantidad : l.estado === 'parcial' ? l.recibido : 0; // solo lo que llegó
    if (!(cajas > 0)) return;
    const mem = (pzMem || {})[codeKey(l.sku)];
    const porPieza = mem > 1 || (mem == null && /each|count|pieza|unit/i.test(units[l.sku] || ''));
    const n = mem > 1 ? mem : piezasDe(l);
    if (porPieza && !(n > 1)) { inv.errores.push(`${l.nombre || l.producto}: se vende por pieza pero no sé cuántas trae la caja`); return; }
    const q = porPieza ? cajas * n : cajas;
    target[l.sku] = r2((target[l.sku] || 0) + q);
    cajasBy[l.sku] = r2((cajasBy[l.sku] || 0) + cajas);
    inv.detalle[l.sku] = { nombre: l.nombre || l.producto, cajas: cajasBy[l.sku], unidad: porPieza ? `piezas (${n} por caja)` : 'cajas', cantidad: target[l.sku] };
  });
  const deltas = [...new Set([...Object.keys(target), ...Object.keys(inv.aplicado)])]
    .map((s) => [s, r2((target[s] || 0) - (inv.aplicado[s] || 0))]).filter(([, d]) => Math.abs(d) > 0.001);
  if (!deltas.length) return inv;
  const stocks = await insituGet('/inventory_stock', {}, true);
  const wc = {};
  stocks.forEach((w) => { wc[w.warehouse_id] = (wc[w.warehouse_id] || 0) + 1; });
  const defW = Number(Object.keys(wc).sort((a, b) => wc[b] - wc[a])[0]);
  // Ubicación (bin) dentro del almacén: InSitu la exige en los ajustes. La del producto, o la más usada del almacén.
  const binOf = (x) => (x && (x.bin_location_id || (Array.isArray(x.bin_locations) && x.bin_locations[0] && x.bin_locations[0].bin_location_id) || (Array.isArray(x.bins) && x.bins[0] && x.bins[0].bin_location_id))) || null;
  const bc = {};
  stocks.forEach((w) => { const b = binOf(w); if (b) { const k = w.warehouse_id + '|' + b; bc[k] = (bc[k] || 0) + 1; } });
  // Las existencias no traen la ubicación: se toma de los ajustes y recepciones que ya se hicieron en InSitu
  for (const [path, key] of [['/inventory_adjustment', 'lines'], ['/item_receipt', 'lines']]) {
    if (Object.keys(bc).length) break;
    try {
      const j = await insituGet(path, { limit: 200, order: JSON.stringify([['id', 'DESC']]) });
      const arr = Object.values(j).find(Array.isArray) || [];
      arr.forEach((x) => [x, ...(Array.isArray(x[key]) ? x[key] : [])].forEach((y) => { const b = binOf(y); if (b && y.warehouse_id) { const k = y.warehouse_id + '|' + b; bc[k] = (bc[k] || 0) + 1; } }));
    } catch (e) { /* sigue */ }
  }
  const defBin = (wid) => { const k = Object.keys(bc).filter((x) => x.startsWith(wid + '|')).sort((a, b) => bc[b] - bc[a])[0] || Object.keys(bc).sort((a, b) => bc[b] - bc[a])[0]; return k ? Number(k.split('|')[1]) : null; };
  let hechos = 0;
  for (const [sku, d] of deltas) {
    const nom = (inv.detalle[sku] || {}).nombre || sku;
    try {
      const pr = await insituGet('/products', { where: JSON.stringify({ code: sku }) });
      const p = (Object.values(pr).find(Array.isArray) || []).find((x) => String(x.code).trim() === sku);
      if (!p) throw new Error('no está en InSitu todavía');
      const mine = stocks.filter((x) => x.product_id === p.id);
      const wid = mine.length ? mine.sort((a, b) => (Number(b.stock) || 0) - (Number(a.stock) || 0))[0].warehouse_id : defW;
      const cur = mine.filter((x) => x.warehouse_id === wid).reduce((a, x) => a + (Number(x.stock) || 0), 0);
      const bin = binOf(mine.find((x) => x.warehouse_id === wid && binOf(x))) || defBin(wid);
      if (!bin) throw new Error(`InSitu no dice la ubicación (bin) del almacén${stocks[0] ? ' · campos: ' + Object.keys(stocks[0]).join(',').slice(0, 120) : ''}`);
      await insituPost('/inventory_adjustment', { warehouse_id: wid, bin_location_id: bin, product_id: p.id, quantity: d, new_quantity: r2(cur + d), remark: `Recibo IA: ${rec.proveedor} #${rec.factura}`.slice(0, 200), ref_number: String(rec.factura || '').slice(0, 60), approved: 1 });
      inv.aplicado[sku] = r2((inv.aplicado[sku] || 0) + d);
      hechos++;
      // Comprobar que la existencia sí cambió
      try {
        const v = await insituGet('/inventory_stock', { where: JSON.stringify({ product_id: p.id }) });
        const now = (Object.values(v).find(Array.isArray) || []).filter((x) => x.product_id === p.id && x.warehouse_id === wid).reduce((a, x) => a + (Number(x.stock) || 0), 0);
        if (Math.abs(now - (cur + d)) > 0.01) inv.errores.push(`${nom}: se mandó +${d} pero InSitu muestra ${now} (antes ${cur}); revisa si el ajuste necesita aprobación`);
      } catch (e) { /* sin comprobación */ }
      await log({ action: 'recibo-inventario', name: nom, sku, qty: d, antes: cur, factura: rec.factura, proveedor: rec.proveedor, by: rec.updatedBy || '' });
    } catch (e) {
      inv.errores.push(`${nom}: ${e.message || e}`);
    }
  }
  inv.hechos = hechos;
  return inv;
}

async function syncLotes(id, prev, rec) {
  const up = {};
  ((prev && prev.lines) || []).forEach((l, i) => {
    if (l.sku && l.caducidad) up[`lotes/${codeKey(l.sku)}/f/${l.caducidad}/e/${id}_${i}`] = null;
    if (l.sku && Array.isArray(l.fechas)) l.fechas.forEach((x, k) => { if (x.f) up[`lotes/${codeKey(l.sku)}/f/${x.f}/e/${id}_${i}_${k}`] = null; });
  });
  rec.lines.forEach((l, i) => {
    const q = l.estado === 'ok' ? (l.recibido ?? l.cantidad) : l.estado === 'parcial' ? l.recibido : 0;
    if (!l.sku || !l.caducidad || !(q > 0)) return;
    if (Array.isArray(l.fechas) && l.fechas.length > 1) {
      // Varias fechas en el mismo renglón: un lote por fecha con sus cajas
      l.fechas.forEach((x, k) => { up[`lotes/${codeKey(l.sku)}/f/${x.f}/e/${id}_${i}_${k}`] = { q: x.q, f: rec.factura, p: rec.proveedor, ts: Date.now() }; });
    } else up[`lotes/${codeKey(l.sku)}/f/${l.caducidad}/e/${id}_${i}`] = { q, f: rec.factura, p: rec.proveedor, ts: Date.now() };
    up[`lotes/${codeKey(l.sku)}/n`] = l.nombre || l.producto;
  });
  if (Object.keys(up).length) await db('PATCH', '', up);
}

function str(v, n) { return String(v == null ? '' : v).slice(0, n); }
function num(v) { return typeof v === 'number' && isFinite(v) ? Math.round(v * 100) / 100 : null; }
module.exports.avisosTienda = avisosTienda; // para pruebas
module.exports.recInventario = recInventario;
