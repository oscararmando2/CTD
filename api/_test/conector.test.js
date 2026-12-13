const path = require('path');
const API = '/Users/oscar/Desktop/CTD/api';
const real = require(path.join(API, '_lib.js'));

// ---- datos falsos ----
const CLIENTES = [
  { branch_code: 'C001', branch_name: 'Tienda La Paz', ship_address_city: 'Kansas City', ship_address_state: 'KS', phone: '816-555-0100', mobile_user_login: 'luis', disabled: false },
  { branch_code: 'C002', branch_name: 'Super Jalisco',  ship_address_city: 'Omaha',       ship_address_state: 'NE', phone: '402-555-0199', mobile_user_login: 'diego', disabled: false },
  { branch_code: 'C003', branch_name: 'Cerrada',        disabled: true },
];
const INVOICES = [
  { invoice_number: 'F-1', invoice_date: '12/01/2026', client_branch_code: 'C001', invoiceDetailList: [
      { product_code: '390', product_name: 'Chocolisto', quantity: 10, product_price: 44, invoice_detail_net_value: 440 },
      { product_code: '677', product_name: 'Mini Cuadro', quantity: 4,  product_price: 44, invoice_detail_net_value: 176 } ] },
  { invoice_number: 'F-2', invoice_date: '12/05/2026', client_branch_code: 'C001', invoiceDetailList: [
      { product_code: '390', product_name: 'Chocolisto', quantity: 6, product_price: 44, invoice_detail_net_value: 264 } ] },
  { invoice_number: 'F-3', invoice_date: '12/07/2026', client_branch_code: 'C002', invoiceDetailList: [
      { product_code: '390', product_name: 'Chocolisto', quantity: 5, product_price: 44, invoice_detail_net_value: 220 } ] },
  { invoice_number: 'F-X', invoice_date: '12/08/2026', client_branch_code: 'C002', cancelled: true, invoiceDetailList: [
      { product_code: '390', quantity: 999, product_price: 44 } ] },
];
const hoy = real.todayCT();
const masDias = (n) => new Date(Date.parse(hoy + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const LOTES = {
  '390': { n: 'Chocolisto', f: { [masDias(10)]: { e: { a: { q: 8, ts: 1 } } }, [masDias(200)]: { e: { a: { q: 20, ts: 2 } } } } },
  '677': { n: 'Mini Cuadro', f: { [masDias(-3)]: { e: { a: { q: 5, ts: 1 } } } } },
};
const CATALOGO = { at: 1, items: [ { id: '390', name: 'Chocolisto Bag 18/7.05oz', stock: 22 }, { id: '677', name: 'Mini Cuadro Chili', stock: 5 } ] };
const QB_INVOICES = [
  { DocNumber: '1001', TxnDate: '2026-11-02', DueDate: '2026-12-02', CustomerRef: { value: '7', name: 'Tienda La Paz' }, TotalAmt: 1200.5, Balance: 0,
    Line: [ { DetailType: 'SalesItemLineDetail', Amount: 1200.5, SalesItemLineDetail: { ItemRef: { value: '390', name: 'Chocolisto' }, Qty: 20, UnitPrice: 60.025 } } ] },
  { DocNumber: '1002', TxnDate: '2026-11-20', DueDate: '2026-12-05', CustomerRef: { value: '9', name: 'Super Jalisco' }, TotalAmt: 800, Balance: 800,
    Line: [ { DetailType: 'SalesItemLineDetail', Amount: 800, SalesItemLineDetail: { ItemRef: { value: '677', name: 'Mini Cuadro' }, Qty: 10, UnitPrice: 80 } } ] },
];

let QUIEN = 'Conector';
const fake = { ...real,
  verifyUser: async () => QUIEN,
  bearer: () => 'x',
  cors: () => {},
  db: async (m, p) => (p === 'catalogo' ? CATALOGO : p === 'insitu/token' ? { token: 't' } : null),
  lotesDb: async () => LOTES,
  insituGet: async (p) => (p === '/customers' ? CLIENTES : p === '/invoices' ? INVOICES : []),
  qbQuery: async (sql) => (/STARTPOSITION 1\b/.test(sql) ? { Invoice: QB_INVOICES } : {}),
  qb: async () => ({}), qbItem: async () => null, log: async () => {}, insituPost: async () => ({}),
};
require.cache[require.resolve(path.join(API, '_lib.js'))] = { id: 'x', filename: 'x', loaded: true, exports: fake };
const handler = require(path.join(API, 'costeo.js'));

const call = (action, extra = {}) => new Promise((ok) => {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { ok({ code: this.statusCode, body: b }); }, setHeader() {}, end() { ok({ code: this.statusCode }); } };
  handler({ method: 'POST', headers: {}, body: { action, ...extra } }, res);
});
const ok = (c, m) => console.log((c ? '✓' : '✗') + ' ' + m);

(async () => {
  console.log('--- permisos del usuario Conector ---');
  for (const a of ['apply', 'qb_bill', 'lote_add', 'cr_aplicar', 'catalogo_save', 'save'])
    ok((await call(a)).code === 403, `bloquea escritura: ${a}`);
  for (const a of ['clientes', 'por_caducar'])
    ok((await call(a)).code === 200, `permite lectura: ${a}`);

  console.log('\n--- clientes ---');
  let r = await call('clientes');
  ok(r.body.n === 2, `2 clientes activos (el deshabilitado fuera) → ${r.body.n}`);
  const paz = r.body.clientes.find((c) => c.code === 'C001');
  ok(paz.ultimo_pedido === '2026-12-05', `ultimo pedido de La Paz = 2026-12-05 → ${paz.ultimo_pedido}`);
  ok(paz.ciudad === 'Kansas City' && paz.vendedor === 'luis', 'trae ciudad y vendedor');

  console.log('\n--- ventas ---');
  r = await call('ventas', { desde: '2026-12-01', hasta: '2026-12-31' });
  const choco = r.body.productos.find((p) => p.sku === '390');
  ok(choco.unidades === 21, `Chocolisto 10+6+5 = 21 (la cancelada no cuenta) → ${choco.unidades}`);
  ok(choco.d['2026-12-01'] === 10 && choco.d['2026-12-05'] === 6, 'desglose por dia correcto');
  ok(choco.clientes === 2, `2 clientes distintos → ${choco.clientes}`);
  r = await call('ventas', { desde: '2026-12-01', hasta: '2026-12-31', skus: ['677'] });
  ok(r.body.n === 1 && r.body.productos[0].sku === '677', 'filtra por sku');

  console.log('\n--- facturas (QuickBooks) ---');
  r = await call('facturas', { desde: '2026-11-01', hasta: '2026-11-30' });
  ok(r.body.n === 2, `2 facturas → ${r.body.n}`);
  ok(r.body.por_cobrar === 800, `por cobrar 800 → ${r.body.por_cobrar}`);
  ok(r.body.facturas[0].pagada === true && r.body.facturas[1].pagada === false, 'marca pagada / sin pagar');
  ok(r.body.facturas[1].vencida === true, 'marca vencida la que paso su fecha con saldo');
  ok(r.body.facturas[0].productos[0].cant === 20, 'desglosa productos de la factura');

  console.log('\n--- por_caducar ---');
  r = await call('por_caducar', { dias: 30 });
  ok(r.body.n === 2, `2 filas dentro de 30 dias (la de 200 dias fuera) → ${r.body.n}`);
  ok(r.body.filas[0].vencido === true && r.body.filas[0].dias === -3, 'lo vencido sale primero');
  const c390 = r.body.filas.find((f) => f.sku === '390');
  // Existencia 22 contra 28 en lotes: la fecha nueva (20) se lleva la existencia primero y a la vieja le
  // quedan 2. Es lo mismo que hace la pestana Fechas: lo viejo se vendio primero.
  ok(c390.cajas === 2 && c390.dias === 10, `reparte la existencia como Fechas: quedan 2 de la fecha vieja → ${c390.cajas}`);
  ok(c390.nombre.includes('Chocolisto'), 'toma el nombre del catalogo');
  CATALOGO.items[0].stock = 28; // con existencia suficiente, la fecha vieja queda completa
  r = await call('por_caducar', { dias: 30 });
  ok(r.body.filas.find((f) => f.sku === '390').cajas === 8, 'con existencia suficiente quedan las 8');
  CATALOGO.items[0].stock = 22;
  r = await call('por_caducar', { dias: 365 });
  ok(r.body.n === 3, `con 365 dias entran las 3 → ${r.body.n}`);

  console.log('\n--- que no se rompio nada para los demas ---');
  QUIEN = 'Oscar';
  ok((await call('catalogo')).code === 200, 'Oscar sigue entrando a catalogo');
  QUIEN = 'Jonathan';
  ok((await call('clientes')).code === 403, 'Jonathan (bodega) NO ve clientes');
  QUIEN = 'Rocio';
  ok((await call('lote_add')).code === 403, 'Rocio sigue sin poder escribir lotes');
})();
