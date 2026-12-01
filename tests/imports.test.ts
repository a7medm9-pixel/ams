import ExcelJS from 'exceljs';
import { beforeAll, describe, expect, it } from 'vitest';
import { setFxRate } from '@/server/finance/fx';
import {
  commitImport,
  createImport,
  getImport,
  importErrorRows,
  listImportRows,
  listImports,
  setImportMapping,
  suggestMapping,
  validateImport,
  type ImportKind,
} from '@/server/imports';
import { parseCsv, parseDateStr, parseDecimalStr, normCountry, normCurrency, normShipping } from '@/server/imports/parse';
import { trackByToken } from '@/server/portal';
import { deriveTrackingToken, formatTrackingToken } from '@/server/crypto';
import { ctxOf, makeUser, world, type World } from './helpers';
import { buy, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

let w: World;
const one = async <T = any>(sql: string, p: unknown[] = []) => (await w.db.query<T>(sql, p)).rows[0];
const count = async (sql: string, p: unknown[] = []) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, p)).n;
const csv = (rows: string[][], delim = ',') => Buffer.from('\uFEFF' + rows.map((r) => r.map((c) => (/[",;\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(delim)).join('\r\n'), 'utf8');
async function xlsx(sheets: Record<string, (string | number | Date | { formula: string; result: number })[][]>) {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = wb.addWorksheet(name);
    rows.forEach((r) => ws.addRow(r));
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** upload → (confirm the suggested mapping) → dry run. Returns the pieces tests assert on. */
async function prepare(kind: ImportKind, buffer: Buffer, opts: { options?: object; ctx?: typeof w.admin; mapping?: Record<string, string | null> } = {}) {
  const ctx = opts.ctx ?? w.admin;
  const up = await createImport(ctx, { kind, filename: `${kind}.csv`, buffer });
  await setImportMapping(ctx, up.id, { mapping: { ...up.suggestedMapping, ...(opts.mapping ?? {}) }, options: opts.options });
  const v = await validateImport(ctx, up.id);
  return { up, v, id: up.id, ctx };
}

const ORDERS_HEADER = ['رقم الطلب', 'اسم العميل', 'الهاتف', 'المنتج', 'الكمية', 'سعر البيع', 'سعر الشراء', 'العملة', 'بلد الشراء', 'الموظف', 'التاريخ', 'الحالة', 'ملاحظات'];
const ORDERS_ROWS = [
  ['A-1001', 'ليلى حداد', '0933112233', 'ساعة ذكية', '2', '45,50', '30', 'دولار', 'الإمارات', 'sales', '15/03/2025', 'مسلّم', 'عميلة مميزة'],
  ['A-1001', 'ليلى حداد', '0933112233', 'كفر هاتف', '1', '12', '', 'USD', 'AE', 'sales', '15/03/2025', 'مسلّم', ''],
  ['A-1002', 'كريم ناصر', '٠٩٣٣٤٤٥٥٦٦', 'سماعات', '1', '80', '', 'USD', 'الصين', 'موظف غير موجود', '2025-04-02', 'قيد الشحن', ''],
  ['A-1003', '', '0933778899', 'شاحن', '1', '20', '', 'USD', 'AE', '', '', '', ''],
  ['A-1004', 'سارة', '12', 'حافظة', '1', '9', '', 'USD', 'AE', '', '', '', ''],
  ['A-1004', 'سارة', '0933556600', 'كابل', '1', '5', '', 'USD', 'AE', '', '', '', ''],
  ['A-1005', 'بلال', '0933556677', 'ماوس', '0', '10', '', 'USD', 'AE', '', '', '', ''],
  ['A-1006', 'نور', '0933990011', 'لوحة مفاتيح', '1', 'abc', '', 'USD', 'AE', '', '', '', ''],
];
let ordersFile: Buffer;

beforeAll(async () => {
  w = await world();
  ordersFile = csv([ORDERS_HEADER, ...ORDERS_ROWS], ';');
}, 120_000);

describe('parsing & normalisers', () => {
  it('numbers: thousands/decimal separators in any style, Arabic digits, accounting negatives', () => {
    const cases: [string, string | null][] = [
      ['1,234.50', '1234.50'], ['1.234,50', '1234.50'], ['45,50', '45.50'], ['1,234', '1234'], ['١٢٣٫٥', '123.5'], ['$ 12', '12'], ['(15)', '-15'],
      ['1 000', '1000'], ['abc', null], ['', null], ['1.2.3', '123'], ['-7', '-7'], ['12,3456', '12.3456'],
    ];
    for (const [i, o] of cases) expect(parseDecimalStr(i), i).toBe(o);
  });
  it('dates: ISO, d/m/y, m/d/y by option, 2-digit years, Excel serials, impossible dates rejected', () => {
    expect(parseDateStr('15/03/2025')).toBe('2025-03-15');
    expect(parseDateStr('03/04/2025', 'dmy')).toBe('2025-04-03');
    expect(parseDateStr('03/04/2025', 'mdy')).toBe('2025-03-04');
    expect(parseDateStr('2025-3-5')).toBe('2025-03-05');
    expect(parseDateStr('٢٠٢٥-٠٣-٠٥')).toBe('2025-03-05');
    expect(parseDateStr('5/3/25')).toBe('2025-03-05');
    expect(parseDateStr('2025-03-05 14:30')).toBe('2025-03-05T14:30');
    expect(parseDateStr('45000')).toBe('2023-03-15');
    for (const bad of ['31/02/2025', '2025-13-01', 'غدا', '', '99/99/9999', '1850-01-01']) expect(parseDateStr(bad), bad).toBeNull();
  });
  it('currencies, countries and shipping words in Arabic and English', () => {
    expect([normCurrency('دولار'), normCurrency('aed'), normCurrency('درهم'), normCurrency('يوان'), normCurrency('???')]).toEqual(['USD', 'AED', 'AED', 'CNY', null]);
    expect([normCountry('الإمارات'), normCountry('Dubai'), normCountry('الصين'), normCountry('cn'), normCountry('المريخ')]).toEqual(['AE', 'AE', 'CN', 'CN', null]);
    expect([normShipping('جوي'), normShipping('بحري'), normShipping('fast'), normShipping('؟')]).toEqual(['fast', 'slow', 'fast', null]);
  });
  it('CSV: delimiter detection, quoted newlines and escaped quotes, BOM, blank lines', () => {
    const t = '\uFEFFa;b;c\r\n1;"x;y";"he said ""hi"""\r\n\r\n"two\nlines";2;3\r\n';
    expect(parseCsv(t)).toEqual([['a', 'b', 'c'], ['1', 'x;y', 'he said "hi"'], ['two\nlines', '2', '3']]);
    expect(parseCsv('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
  });
  it('mapping suggestions work on Arabic and English headers and never use one column twice', () => {
    const m = suggestMapping('orders', ORDERS_HEADER);
    expect(m).toMatchObject({ legacyRef: 'رقم الطلب', customerName: 'اسم العميل', phone: 'الهاتف', itemName: 'المنتج', qty: 'الكمية', sellUnitPrice: 'سعر البيع', buyUnitPrice: 'سعر الشراء', currency: 'العملة', purchaseCountry: 'بلد الشراء', salesName: 'الموظف', createdAt: 'التاريخ', legacyStatus: 'الحالة', notes: 'ملاحظات' });
    const en = suggestMapping('payments', ['Order No', 'Amount', 'Date', 'Currency', 'Payment Method', 'Reference']);
    expect(en).toMatchObject({ orderRef: 'Order No', amount: 'Amount', paidAt: 'Date', currency: 'Currency', method: 'Payment Method', reference: 'Reference' });
    const used = Object.values(m).filter(Boolean);
    expect(new Set(used).size).toBe(used.length);
  });
  it('a header that merely shares a word with another field is not taken by it («بلد الشراء» is the country, not the price)', () => {
    const m = suggestMapping('orders', ['رقم الطلب', 'اسم العميل', 'الهاتف', 'المنتج', 'الكمية', 'سعر البيع', 'العملة', 'بلد الشراء']);
    expect(m.purchaseCountry).toBe('بلد الشراء');
    expect(m.buyUnitPrice).toBeNull();
    // a partial match still works when nothing exact exists, and the longest overlap wins
    const p = suggestMapping('orders', ['Order Number', 'Customer Name', 'Mobile', 'Product description', 'Qty', 'Unit price', 'Purchase price USD']);
    expect(p).toMatchObject({ legacyRef: 'Order Number', customerName: 'Customer Name', phone: 'Mobile', qty: 'Qty', sellUnitPrice: 'Unit price', buyUnitPrice: 'Purchase price USD' });
  });
});

describe('upload validation', () => {
  it('rejects unusable files with clear errors', async () => {
    const up = (b: Buffer, kind: any = 'orders') => createImport(w.admin, { kind, buffer: b });
    await expect(up(Buffer.alloc(0))).rejects.toMatchObject({ code: 'EMPTY_FILE' });
    await expect(up(Buffer.from([0, 1, 2, 0, 3, 0]))).rejects.toMatchObject({ code: 'INVALID_FILE' });
    await expect(up(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]))).rejects.toMatchObject({ code: 'LEGACY_XLS' });
    await expect(up(Buffer.from('PK\u0003\u0004garbage'))).rejects.toMatchObject({ code: 'INVALID_FILE' });
    await expect(up(csv([['a', 'b']]))).rejects.toMatchObject({ code: 'NO_DATA_ROWS' });
    await expect(up(csv([['a', 'b'], ['1', '2']]), 'weird')).rejects.toMatchObject({ code: 'INVALID_KIND' });
    const big = csv([['a', 'b'], ...Array.from({ length: 5001 }, (_, i) => [String(i), 'x'])]);
    await expect(up(big)).rejects.toMatchObject({ code: 'TOO_MANY_ROWS' });
  });
  it('only people with the import permission may use it', async () => {
    await expect(createImport(w.sales, { kind: 'orders', buffer: ordersFile })).rejects.toMatchObject({ status: 403 });
    await expect(listImports(w.sales)).rejects.toMatchObject({ status: 403 });
  });
  it('xlsx: the sheet can be chosen; real date cells, numbers and formula results are read as values', async () => {
    const f = await xlsx({
      فارغة: [['x']],
      بيانات: [
        ['رقم الطلب', 'المبلغ', 'تاريخ الدفع'],
        ['Q-1', 12.5, new Date(Date.UTC(2025, 5, 7))],
        ['Q-2', { formula: '5*3', result: 15 }, '08/06/2025'],
      ],
    });
    const up = await createImport(w.admin, { kind: 'payments', buffer: f, sheet: 'بيانات' });
    expect(up).toMatchObject({ format: 'xlsx', sheet: 'بيانات', rowCount: 2, sheets: ['فارغة', 'بيانات'] });
    expect(up.sample[0]).toEqual({ 'رقم الطلب': 'Q-1', المبلغ: '12.5', 'تاريخ الدفع': '2025-06-07' });
    expect(up.sample[1].المبلغ).toBe('15');
    await expect(createImport(w.admin, { kind: 'payments', buffer: f, sheet: 'غير موجودة' })).rejects.toMatchObject({ code: 'SHEET_NOT_FOUND' });
  });
});

describe('orders import: dry run → error report → atomic commit → no duplicates', () => {
  let first: Awaited<ReturnType<typeof prepare>>;
  it('requires the mandatory fields to be mapped before validating', async () => {
    const up = await createImport(w.admin, { kind: 'orders', buffer: ordersFile });
    await expect(setImportMapping(w.admin, up.id, { mapping: { ...up.suggestedMapping, phone: null } })).rejects.toMatchObject({ code: 'MISSING_REQUIRED_MAPPING' });
    await expect(setImportMapping(w.admin, up.id, { mapping: { ...up.suggestedMapping, phone: 'عمود وهمي' } })).rejects.toMatchObject({ code: 'UNKNOWN_HEADER' });
    await expect(setImportMapping(w.admin, up.id, { mapping: { ...up.suggestedMapping, bogus: 'الهاتف' } })).rejects.toMatchObject({ code: 'UNKNOWN_FIELD' });
    await expect(setImportMapping(w.admin, up.id, { mapping: up.suggestedMapping, options: { defaultCurrency: 'dollar' } })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(commitImport(w.admin, up.id)).rejects.toMatchObject({ code: 'NOT_VALIDATED' });
    await expect(validateImport(w.admin, up.id)).rejects.toMatchObject({ code: 'NOT_MAPPED' });
  });

  it('dry run writes nothing and explains every rejected row; an order with one bad line is rejected whole', async () => {
    first = await prepare('orders', ordersFile);
    expect(first.v.stats).toMatchObject({ total: 8, valid: 3, invalid: 5, duplicate: 0 });
    expect(first.v.stats.warnings).toBe(1);
    expect(first.v.canCommit).toBe(false);
    expect(await count('orders WHERE legacy_ref IS NOT NULL')).toBe(0);
    expect(await count('customers')).toBe(0);

    const bad = await listImportRows(w.admin, first.id, { status: 'invalid' });
    const err = Object.fromEntries(bad.rows.map((r: any) => [r.raw['رقم الطلب'] + ':' + r.raw['المنتج'], r.error]));
    expect(err['A-1003:شاحن']).toContain('اسم العميل فارغ');
    expect(err['A-1004:حافظة']).toContain('رقم الهاتف غير صالح');
    expect(err['A-1004:كابل']).toContain('مرتبط بخطأ في صف');
    expect(err['A-1005:ماوس']).toContain('الكمية');
    expect(err['A-1006:لوحة مفاتيح']).toContain('سعر البيع غير صالح');

    const report = await importErrorRows(w.admin, first.id);
    expect(report.headers.slice(0, 3)).toEqual(['رقم الصف', 'الحالة', 'السبب']);
    expect(report.rows).toHaveLength(5);
    expect(report.rows[0][0]).toBe(4);
    expect(report.rows[0].slice(3)).toContain('شاحن'); // the original cells travel with the error
    const ok = await listImportRows(w.admin, first.id, { status: 'valid' });
    expect(ok.rows.find((r: any) => r.raw['رقم الطلب'] === 'A-1002').mapped._warnings[0]).toContain('الموظف');
  });

  it('refuses to commit over errors, then commits the clean rows atomically when told to skip the bad ones', async () => {
    await expect(commitImport(w.admin, first.id)).rejects.toMatchObject({ code: 'IMPORT_HAS_ERRORS', details: { invalid: 5, valid: 3 } });
    expect(await count('orders WHERE legacy_ref IS NOT NULL')).toBe(0);

    const r = await commitImport(w.admin, first.id, { skipInvalid: true });
    expect(r).toMatchObject({ status: 'committed', created: 2 });
    expect(await count("orders WHERE legacy_ref IN ('A-1001','A-1002')")).toBe(2);
    expect(await count("orders WHERE legacy_ref IN ('A-1003','A-1004','A-1005','A-1006')")).toBe(0);

    const a = await one<any>("SELECT o.*, c.full_name, c.phone FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.legacy_ref = 'A-1001'");
    expect(a).toMatchObject({ full_name: 'ليلى حداد', phone: '+963933112233', purchase_country: 'AE', currency: 'USD', shipping_method: 'fast', is_draft: false, sales_id: w.ids.sales });
    expect(new Date(a.created_at).toISOString().slice(0, 10)).toBe('2025-03-15');
    expect(a.internal_notes).toContain('الحالة السابقة: مسلّم');
    expect(a.internal_notes).toContain('عميلة مميزة');
    const items = (await w.db.query<any>('SELECT name, qty, sell_unit_price::text, buy_unit_price::text FROM order_items WHERE order_id = $1 ORDER BY position', [a.id])).rows;
    expect(items).toEqual([
      { name: 'ساعة ذكية', qty: 2, sell_unit_price: '45.5000', buy_unit_price: '30.0000' },
      { name: 'كفر هاتف', qty: 1, sell_unit_price: '12.0000', buy_unit_price: null }, // unknown cost stays unknown, never 0
    ]);
    const b = await one<any>("SELECT o.*, c.phone FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.legacy_ref = 'A-1002'");
    expect(b).toMatchObject({ purchase_country: 'CN', phone: '+963933445566' });
    expect(b.sales_id).not.toBe(w.ids.sales); // unknown employee → not guessed
    // nothing invented: no payments, no purchases, no expenses came with the orders
    expect(await count('payments')).toBe(0);
    expect(await count('purchases')).toBe(0);
    expect(await count('expenses')).toBe(0);
    // each imported order has its own fresh public tracking code (never derived from the legacy number)
    const t = await trackByToken(w.db, formatTrackingToken(deriveTrackingToken(a.id, 1)), { ip: '9.9.9.9' });
    expect(t.ref).toBe(a.ref);
    expect(t.ref).not.toBe('A-1001');
    // the import is traceable
    const rows = await w.db.query("SELECT entity_type, entity_id FROM import_rows WHERE import_id = $1 AND status = 'imported'", [first.id]);
    expect(rows.rows).toHaveLength(3);
    expect(new Set(rows.rows.map((x: any) => x.entity_id)).size).toBe(2);
    const au = await one<any>("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'import.commit' AND entity_id = $1", [first.id]);
    expect(au.n).toBe(1);
    const created = await one<any>("SELECT reason FROM audit_logs WHERE entity_type = 'orders' AND action = 'insert' ORDER BY id DESC LIMIT 1").catch(() => null);
    if (created?.reason) expect(created.reason).toContain(first.id.slice(0, 8));
  });

  it('a committed batch cannot be committed or re-mapped again', async () => {
    await expect(commitImport(w.admin, first.id, { skipInvalid: true })).rejects.toMatchObject({ code: 'ALREADY_COMMITTED' });
    await expect(setImportMapping(w.admin, first.id, { mapping: {} })).rejects.toMatchObject({ code: 'ALREADY_COMMITTED' });
    expect((await getImport(w.admin, first.id)).status).toBe('committed');
  });

  it('importing the same file twice creates nothing new (matched by legacy number)', async () => {
    const again = await prepare('orders', ordersFile);
    expect(again.up.previouslyCommittedAt).not.toBeNull();
    expect(again.v.stats).toMatchObject({ valid: 0, duplicate: 3, invalid: 5 });
    await expect(commitImport(w.admin, again.id, { skipInvalid: true })).rejects.toMatchObject({ code: 'NOTHING_TO_IMPORT' });
    expect(await count("orders WHERE legacy_ref LIKE 'A-%'")).toBe(2);
    expect(await count('customers')).toBe(2);
    const rows = await listImportRows(w.admin, again.id, { status: 'duplicate' });
    expect(rows.total).toBe(3);
    // a corrected file adds only the orders that were rejected before
    const fixed = ORDERS_ROWS.map((r) => [...r]);
    fixed[3][1] = 'رامي'; // A-1003 gets a name
    fixed[4][2] = '0933556611'; // A-1004 gets a valid phone on both lines
    fixed[5][2] = '0933556611';
    const next = await prepare('orders', csv([ORDERS_HEADER, ...fixed], ';'));
    expect(next.v.stats).toMatchObject({ valid: 3, duplicate: 3, invalid: 2 });
    const r = await commitImport(w.admin, next.id, { skipInvalid: true });
    expect(r.created).toBe(2);
    expect(await count("orders WHERE legacy_ref LIKE 'A-%'")).toBe(4);
    expect(await count("order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.legacy_ref = 'A-1001'")).toBe(2); // not doubled
  });

  it('a customer who already exists (same phone) is reused, not duplicated', async () => {
    const before = await count('customers');
    const f = csv([ORDERS_HEADER.slice(0, 6), ['B-1', 'اسم مختلف قليلاً', '0933 112 233', 'قطعة', '1', '10']]);
    const r = await prepare('orders', f);
    await commitImport(w.admin, r.id);
    expect(await count('customers')).toBe(before);
    const o = await one<any>("SELECT customer_id FROM orders WHERE legacy_ref = 'B-1'");
    expect((await one<any>('SELECT full_name FROM customers WHERE id = $1', [o.customer_id])).full_name).toBe('ليلى حداد');
  });

  it('an order whose data changed between dry run and commit is re-checked at commit time', async () => {
    const f = csv([ORDERS_HEADER.slice(0, 6), ['C-1', 'عميل', '0933000111', 'شيء', '1', '10']]);
    const r = await prepare('orders', f);
    expect(r.v.canCommit).toBe(true);
    // somebody else imports/creates the same legacy number in the meantime
    const other = await prepare('orders', f);
    await commitImport(w.admin, other.id);
    await expect(commitImport(w.admin, r.id)).rejects.toMatchObject({ code: 'NOTHING_TO_IMPORT' });
    expect(await count("orders WHERE legacy_ref = 'C-1'")).toBe(1);
  });

  it('conflicting header data between lines of one order is an error, not a silent choice', async () => {
    const f = csv([ORDERS_HEADER.slice(0, 8), ['D-1', 'عميل', '0933000222', 'أ', '1', '10', '', 'USD'], ['D-1', 'عميل', '0933000999', 'ب', '1', '10', '', 'USD']]);
    const r = await prepare('orders', f);
    expect(r.v.stats).toMatchObject({ valid: 0, invalid: 2 });
    const bad = await listImportRows(w.admin, r.id, { status: 'invalid' });
    expect(bad.rows.map((x: any) => x.error).join(' ')).toContain('الهاتف يختلف');
  });

  it('the dry run already tells a user without cost permission that purchase prices cannot be entered', async () => {
    const uid = await makeUser(w.db, 'no-costs', ['sales'], { permissions: ['imports.manage'] });
    const noCosts = await ctxOf(w.db, uid);
    const H = ORDERS_HEADER.slice(0, 7);
    const r = await prepare('orders', csv([H, ['G-1', 'عميل', '0933000444', 'أ', '1', '10', '4']]), { ctx: noCosts });
    expect(r.v.stats).toMatchObject({ valid: 0, invalid: 1 });
    expect((await listImportRows(noCosts, r.id, { status: 'invalid' })).rows[0].error).toContain('صلاحية إدخال أسعار الشراء');
    const ok = await prepare('orders', csv([H, ['G-1', 'عميل', '0933000444', 'أ', '1', '10', '4']]), { ctx: noCosts, mapping: { buyUnitPrice: null } });
    expect(ok.v.stats).toMatchObject({ valid: 1, invalid: 0 });
  });

  it('commit is all-or-nothing: a failure on the 2nd order rolls back the 1st (and its new customer), and the batch can be retried', async () => {
    const f = csv([ORDERS_HEADER.slice(0, 6), ['F-1', 'عميل أول', '0933000555', 'أ', '1', '10'], ['F-2', 'عميل ثان', '0933000556', 'ب', '1', '10']]);
    const r = await prepare('orders', f);
    const customersBefore = await count('customers');
    await w.db.exec(`CREATE FUNCTION test_fail() RETURNS trigger AS $$ BEGIN IF NEW.legacy_ref = 'F-2' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
                     CREATE TRIGGER test_fail BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION test_fail();`);
    await expect(commitImport(w.admin, r.id)).rejects.toThrow();
    expect(await count("orders WHERE legacy_ref IN ('F-1','F-2')")).toBe(0);
    expect(await count('customers')).toBe(customersBefore);
    const failed = await getImport(w.admin, r.id);
    expect(failed.status).toBe('failed');
    expect(failed.stats.lastError).toContain('boom');
    await w.db.exec('DROP TRIGGER test_fail ON orders; DROP FUNCTION test_fail();');
    await validateImport(w.admin, r.id); // a failed batch can be validated and committed again
    expect((await commitImport(w.admin, r.id)).created).toBe(2);
    expect(await count("orders WHERE legacy_ref IN ('F-1','F-2')")).toBe(2);
  });

  it('listing and permissions', async () => {
    const l = await listImports(w.admin);
    expect(l.total).toBeGreaterThan(5);
    expect(l.rows[0]).toHaveProperty('created_by_name');
    await expect(getImport(w.admin, 'not-a-uuid')).rejects.toMatchObject({ status: 404 });
    await expect(listImportRows(w.sales, first.id)).rejects.toMatchObject({ status: 403 });
    // a user with the import permission but without order creation cannot get orders in through the back door
    const uid = await makeUser(w.db, 'importer-only', ['warehouse'], { permissions: ['imports.manage'] });
    const importer = await ctxOf(w.db, uid);
    const r = await prepare('orders', csv([ORDERS_HEADER.slice(0, 6), ['E-1', 'عميل', '0933000333', 'شيء', '1', '10']]), { ctx: importer });
    await expect(commitImport(importer, r.id)).rejects.toMatchObject({ status: 403 });
    expect(await count("orders WHERE legacy_ref = 'E-1'")).toBe(0);
    expect((await getImport(w.admin, r.id)).status).toBe('validated'); // permission failures do not poison the batch
  });
});

describe('payments import', () => {
  const PAY_HEADER = ['رقم الطلب', 'المبلغ', 'تاريخ الدفع', 'العملة', 'نوع الدفعة', 'طريقة الدفع', 'المرجع'];
  let file: Buffer;
  beforeAll(async () => {
    file = await xlsx({
      'المدفوعات': [
        PAY_HEADER,
        ['A-1001', 20, new Date(Date.UTC(2025, 2, 16)), 'USD', 'عربون', 'نقد', 'R1'],
        ['A-1001', 20, new Date(Date.UTC(2025, 2, 16)), 'USD', 'عربون', 'نقد', 'R1'], // an identical second payment is a real second payment
        ['A-1002', '١٠', '15/04/2025', 'دولار', 'دفعة', 'حوالة', ''],
        ['ZZZ-1', 5, '2025-04-01', 'USD', '', '', ''],
        ['A-1001', -5, '2025-04-01', 'USD', '', '', ''],
        ['A-1001', 5, 'ليس تاريخاً', 'USD', '', '', ''],
        ['A-1002', 5, '2025-05-01', 'AED', '', '', ''],
        ['A-1002', 5, '2025-05-02', 'USD', 'استرداد', '', ''],
        ['A-1002', 5, '', 'USD', '', '', ''],
      ],
    });
  });

  it('dry run: every bad line explained (missing order, bad amount/date, FX missing, refunds, no invented dates)', async () => {
    const p = await prepare('payments', file);
    expect(p.v.stats).toMatchObject({ total: 9, valid: 3, invalid: 6, duplicate: 0 });
    const bad = (await listImportRows(w.admin, p.id, { status: 'invalid' })).rows.map((r: any) => r.error as string);
    expect(bad.some((e) => e.includes('غير موجود'))).toBe(true);
    expect(bad.some((e) => e.includes('المبلغ غير صالح'))).toBe(true);
    expect(bad.some((e) => e.includes('تاريخ الدفع غير مفهوم'))).toBe(true);
    expect(bad.some((e) => e.includes('سعر صرف'))).toBe(true);
    expect(bad.some((e) => e.includes('الاسترداد'))).toBe(true);
    expect(bad.some((e) => e.includes('تاريخ الدفع فارغ'))).toBe(true);
  });

  it('commits as PENDING payments (accounting still approves them); the order balance is unchanged until then', async () => {
    const p = await prepare('payments', file);
    const r = await commitImport(w.admin, p.id, { skipInvalid: true });
    expect(r.created).toBe(3);
    const rows = (await w.db.query<any>("SELECT status, amount::text, kind, method, paid_at, reference FROM payments ORDER BY paid_at, id")).rows;
    expect(rows.map((x) => x.status)).toEqual(['pending', 'pending', 'pending']);
    expect(rows.map((x) => x.kind).sort()).toEqual(['deposit', 'deposit', 'later']);
    expect(rows.find((x) => x.method === 'bank_transfer')).toBeTruthy();
    expect(new Date(rows[0].paid_at).toISOString().slice(0, 10)).toBe('2025-03-16');
    const o = await one<any>("SELECT payment_status FROM orders WHERE legacy_ref = 'A-1001'");
    expect(o.payment_status).toBe('unpaid');
  });

  it('the same file again adds nothing — including the two identical lines', async () => {
    const p = await prepare('payments', file);
    expect(p.v.stats).toMatchObject({ valid: 0, duplicate: 3 });
    await expect(commitImport(w.admin, p.id, { skipInvalid: true })).rejects.toMatchObject({ code: 'NOTHING_TO_IMPORT' });
    expect(await count('payments')).toBe(3);
  });

  it('with an FX rate for the payment date the foreign-currency line becomes valid; approval needs the approve permission', async () => {
    await setFxRate(w.admin, { currency: 'AED', rate: '3.6725', effectiveAt: new Date('2025-01-01T00:00:00Z'), source: 'test' });
    const f = csv([PAY_HEADER, ['A-1002', '36.725', '2025-05-01', 'AED', 'دفعة', 'cash', 'AED-1']]);
    const salesImporterId = await makeUser(w.db, 'sales-importer', ['sales'], { permissions: ['imports.manage'] });
    const si = await ctxOf(w.db, salesImporterId);
    const up = await createImport(si, { kind: 'payments', buffer: f });
    await expect(setImportMapping(si, up.id, { mapping: up.suggestedMapping, options: { approve: true } })).rejects.toMatchObject({ code: 'APPROVE_NOT_ALLOWED' });

    const p = await prepare('payments', f, { options: { approve: true } }); // admin may approve
    expect(p.v.stats).toMatchObject({ valid: 1 });
    await commitImport(w.admin, p.id);
    const pay = await one<any>("SELECT status, currency, usd_amount::text, credited_amount::text, fx_rate::text FROM payments WHERE reference = 'AED-1'");
    expect(pay).toMatchObject({ status: 'approved', currency: 'AED' });
    expect([Number(pay.usd_amount), Number(pay.credited_amount), Number(pay.fx_rate)]).toEqual([10, 10, 3.6725]);
    expect((await one<any>("SELECT payment_status FROM orders WHERE legacy_ref = 'A-1002'")).payment_status).toBe('partial');
    // before the rate existed the date was rejected
    const early = await prepare('payments', csv([PAY_HEADER, ['A-1002', '10', '2024-12-01', 'AED', 'دفعة', 'cash', 'AED-0']]));
    expect(early.v.stats).toMatchObject({ invalid: 1 });
  });
});

describe('expenses import', () => {
  let shipRef: string;
  beforeAll(async () => {
    const supplier = await mkSupplier(w);
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '50' }] });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '20' }]);
    const pk = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
    const sh = await shipAndReceive(w, { origin: 'AE', packageIds: [pk.id], originWh: w.wh.ae });
    shipRef = (await one<{ ref: string }>('SELECT ref FROM shipments WHERE id = $1', [sh.id])).ref;
  });

  it('maps categories by name or key, decides ONE owner per line, keeps everything pending, and rejects ambiguous lines', async () => {
    const cat = async (key: string) => (await one<{ name_ar: string }>('SELECT name_ar FROM expense_categories WHERE key = $1', [key])).name_ar;
    const H = ['التاريخ', 'الفئة', 'المبلغ', 'العملة', 'البيان', 'رقم الطلب', 'رقم الشحنة'];
    const f = csv([
      H,
      ['2025-03-20', await cat('transfer_fees'), '12.5', 'USD', 'رسوم حوالة', 'A-1001', ''],
      ['2025-03-21', 'rent', '300', 'USD', 'إيجار', '', ''],
      ['2025-03-22', await cat('intl_shipping'), '100', 'USD', '', '', shipRef],
      ['2025-03-23', 'فئة مجهولة', '5', 'USD', '', '', ''],
      ['2025-03-24', 'rent', '5', 'USD', '', 'A-1001', shipRef],
      ['2025-03-25', 'rent', '5', 'USD', '', 'NOPE', ''],
      ['', 'rent', '5', 'USD', '', '', ''],
    ]);
    const p = await prepare('expenses', f);
    expect(p.v.stats).toMatchObject({ total: 7, valid: 3, invalid: 4 });
    const bad = (await listImportRows(w.admin, p.id, { status: 'invalid' })).rows.map((r: any) => r.error as string).join('|');
    expect(bad).toContain('غير معرّفة');
    expect(bad).toContain('طلب أو بشحنة وليس بكليهما');
    expect(bad).toContain('غير موجود');
    expect(bad).toContain('فارغ');
    await expect(commitImport(w.admin, p.id)).rejects.toMatchObject({ code: 'IMPORT_HAS_ERRORS' });
    await commitImport(w.admin, p.id, { skipInvalid: true });
    const rows = (await w.db.query<any>("SELECT e.owner_type, e.status, e.usd_amount::text AS usd, c.key, e.expense_date, e.owner_order_id, e.owner_shipment_id FROM expenses e JOIN expense_categories c ON c.id = e.category_id WHERE e.legacy_ref LIKE 'imp:exp:%' ORDER BY e.expense_date")).rows;
    expect(rows.map((r) => [r.key, r.owner_type, r.status, Number(r.usd)])).toEqual([
      ['transfer_fees', 'order', 'pending', 12.5],
      ['rent', 'general', 'pending', 300],
      ['intl_shipping', 'shipment', 'pending', 100],
    ]);
    expect(new Date(rows[0].expense_date).toISOString().slice(0, 10)).toBe('2025-03-20');
    expect(rows[0].owner_order_id).not.toBeNull();
    expect(rows[0].owner_shipment_id).toBeNull();
    expect(rows[2].owner_shipment_id).not.toBeNull();
    // idempotent
    const again = await prepare('expenses', f);
    expect(again.v.stats).toMatchObject({ valid: 0, duplicate: 3 });
  });
});

describe('follow-up import', () => {
  it('becomes internal history of the order — never shown to the customer — and is not duplicated on re-import', async () => {
    const H = ['رقم الطلب', 'المتابعة', 'التاريخ', 'الموظف'];
    const f = csv([
      H,
      ['A-1001', 'اتصلنا بالعميل وأكد العنوان', '2025-03-18', 'سامر'],
      ['A-1001', 'اتصلنا بالعميل وأكد العنوان', '2025-03-18', 'سامر'],
      ['A-9999', 'ملاحظة', '2025-03-18', 'x'],
      ['A-1002', '', '2025-03-18', 'x'],
      ['A-1002', 'تذكير بالدفع', '', 'نور'],
    ]);
    const p = await prepare('followup', f);
    expect(p.v.stats).toMatchObject({ total: 5, valid: 3, invalid: 2, warnings: 1 });
    await commitImport(w.admin, p.id, { skipInvalid: true });
    const a = await one<any>("SELECT id FROM orders WHERE legacy_ref = 'A-1001'");
    const ev = (await w.db.query<any>("SELECT visibility, source, note, occurred_at FROM tracking_events WHERE order_id = $1 AND status_key = 'followup'", [a.id])).rows;
    expect(ev).toHaveLength(2);
    expect(ev.every((e) => e.visibility === 'internal' && e.source === 'import')).toBe(true);
    expect(ev[0].note).toBe('سامر: اتصلنا بالعميل وأكد العنوان');
    expect(new Date(ev[0].occurred_at).toISOString().slice(0, 10)).toBe('2025-03-18');
    const t = await trackByToken(w.db, formatTrackingToken(deriveTrackingToken(a.id, 1)), { ip: '8.8.8.8' });
    expect(JSON.stringify(t)).not.toContain('اتصلنا');
    const again = await prepare('followup', f);
    expect(again.v.stats).toMatchObject({ valid: 0, duplicate: 3 });
  });
});
