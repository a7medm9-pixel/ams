import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeUser, ctxOf, type World, world } from './helpers';
import { buy, mkOrder, mkSupplier, receive } from './flow-helpers';
import { loadLabelData, MAX_LABELS, renderLabelsPdf } from '@/server/labels';
import { cancelPackage, receivePackage } from '@/server/logistics/packages';
import { createShipment } from '@/server/logistics/shipments';
import { resetSetting, setSetting } from '@/server/settings';
import { mm } from '@/server/pdf/doc';
import { crop, decodeGray, ink, pdfInfo, pdfWords, renderPdf } from './pdf-helpers';

let w: World;
let pkgA: { id: string; code: string }; // AE → fast, 12 pieces, 3.5 kg, inside a shipment to Damascus
let pkgB: { id: string; code: string }; // CN → slow, 5 pieces
let pkgC: { id: string; code: string }; // AE, received without matching: contents unknown
let customer: { name: string; phone: string };
let whCn: Awaited<ReturnType<typeof ctxOf>>; // warehouse clerk of the CN warehouse only

/** letters of a word, sorted: poppler may hand Arabic words back in either direction, so compare them direction-free */
const canon = (s: string) => [...s].sort().join('');
const hasWord = (words: { text: string }[], target: string) => words.some((x) => canon(x.text) === canon(target));

const info = async (id: string) => (await w.db.query<{ code: string }>('SELECT code FROM packages WHERE id = $1', [id])).rows[0];
const printedAt = async (id: string) => (await w.db.query<{ t: Date | null }>('SELECT label_printed_at AS t FROM packages WHERE id = $1', [id])).rows[0].t;
const audits = async (action: string, entityId: string) =>
  (await w.db.query<{ reason: string | null; after: any }>('SELECT reason, after FROM audit_logs WHERE action = $1 AND entity_id = $2 ORDER BY id', [action, entityId])).rows;

beforeAll(async () => {
  w = await world();
  const sup = await mkSupplier(w);

  const a = await mkOrder(w, { name: 'خالد المحمد', items: [{ qty: 3, sell: '40' }, { qty: 9, sell: '10' }] });
  await buy(w, sup, [{ itemId: a.itemIds[0], qty: 3, cost: '20' }, { itemId: a.itemIds[1], qty: 9, cost: '5' }]);
  const pa = await receive(w, w.wh.ae, [{ itemId: a.itemIds[0], qty: 3 }, { itemId: a.itemIds[1], qty: 9 }], { weightKg: '3.500' });
  pkgA = { id: pa.id, code: pa.code };
  customer = (await w.db.query<{ name: string; phone: string }>('SELECT c.full_name AS name, c.phone FROM customers c WHERE c.id = $1', [a.customerId])).rows[0];
  await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, destinationWarehouseId: w.wh.sy, packageIds: [pa.id] });

  const b = await mkOrder(w, { name: 'سوزان العلي', country: 'CN', method: 'slow', items: [{ qty: 5, sell: '12' }] });
  await buy(w, sup, [{ itemId: b.itemIds[0], qty: 5, cost: '6' }]);
  const pb = await receive(w, w.wh.cn, [{ itemId: b.itemIds[0], qty: 5 }], { weightKg: '1.2', method: 'slow' });
  pkgB = { id: pb.id, code: pb.code };

  const pc = await receivePackage(w.warehouse, { warehouseId: w.wh.ae, weightKg: '0.8', shippingMethod: 'fast' });
  pkgC = { id: pc.id, code: pc.code };

  const uid = await makeUser(w.db, 'wh_cn', ['warehouse']);
  await w.db.query("INSERT INTO user_scopes(user_id, scope_type, scope_id) VALUES ($1,'warehouse',$2)", [uid, w.wh.cn]);
  whCn = await ctxOf(w.db, uid);
});

describe('label data', () => {
  it('reads what a label shows, and nothing about the customer unless asked', async () => {
    const [a, b, c] = await loadLabelData(w.warehouse, [pkgA.id, pkgB.id, pkgC.id]);
    expect(a).toMatchObject({ code: pkgA.code, shippingMethod: 'fast', destinationCountry: 'SY', originCountry: 'AE', units: 12, weightKg: '3.5', destinationWarehouse: expect.any(String), customers: null });
    expect(a.shipmentRef).toMatch(/^SHP-/);
    expect(b).toMatchObject({ code: pkgB.code, shippingMethod: 'slow', originCountry: 'CN', units: 5, shipmentRef: null, destinationWarehouse: null, customers: null });
    expect(c).toMatchObject({ code: pkgC.code, units: null, customers: null });
    expect(JSON.stringify([a, b, c])).not.toContain(customer.phone);
    expect(JSON.stringify([a, b, c])).not.toContain(customer.name);
  });

  it('keeps the order requested and prints a package once however many times it is listed', async () => {
    const d = await loadLabelData(w.warehouse, [pkgB.id, pkgA.id, pkgB.id]);
    expect(d.map((x) => x.id)).toEqual([pkgB.id, pkgA.id]);
  });
});

describe('printed labels are real, scannable and complete', () => {
  it('one 100×150 mm page per package; Code 128 and QR both scan back to the package number (300 and 203 dpi)', async () => {
    const r = await renderLabelsPdf(w.warehouse, [pkgA.id, pkgB.id, pkgC.id]);
    expect(r.count).toBe(3);
    expect(r.contentType).toBe('application/pdf');
    expect(r.filename).toMatch(/^labels-3-\d{12}\.pdf$/);
    expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    const i = await pdfInfo(r.buffer);
    expect(i['Pages']).toBe('3');
    expect(i['Page size']).toMatch(/^28[34](\.\d+)? x 42[45](\.\d+)? pts/); // 100 × 150 mm
    for (const dpi of [300, 203]) {
      const pages = await renderPdf(r.buffer, dpi);
      expect(pages).toHaveLength(3);
      [pkgA, pkgB, pkgC].forEach((p, n) => {
        expect(decodeGray(pages[n], 'CODE_128'), `Code 128, page ${n + 1} @${dpi}dpi`).toBe(p.code);
        expect(decodeGray(pages[n], 'QR_CODE'), `QR, page ${n + 1} @${dpi}dpi`).toBe(p.code);
      });
    }
  });

  it('shows company name, package number, destination, shipping type and piece count', async () => {
    const r = await renderLabelsPdf(w.warehouse, [pkgA.id, pkgB.id, pkgC.id]);
    const words = await pdfWords(r.buffer);
    const page = (n: number) => words.filter((x) => x.page === n);
    const [pa, pb, pc] = [page(1), page(2), page(3)];
    for (const [p, code] of [[pa, pkgA.code], [pb, pkgB.code], [pc, pkgC.code]] as const) {
      expect(p.some((x) => x.text === code), `number ${code}`).toBe(true);
      expect(p.some((x) => x.text === 'AS'), 'company name').toBe(true);
      expect(hasWord(p, 'سوريا'), 'destination').toBe(true);
    }
    // A: fast, 12 pieces, 3.5 kg, shipment reference; B: slow, 5 pieces; C: contents unknown
    expect(hasWord(pa, 'سريع')).toBe(true);
    expect(pa.some((x) => x.text === '12')).toBe(true);
    expect(pa.some((x) => x.text === '3.5')).toBe(true);
    expect(pa.some((x) => /^SHP-\d{4}-\d{5}$/.test(x.text))).toBe(true);
    expect(hasWord(pb, 'بطيء')).toBe(true);
    expect(pb.some((x) => x.text === '5')).toBe(true);
    expect(hasWord(pc, 'محدد')).toBe(true);
    // digits are Western everywhere
    expect(words.some((x) => /[٠-٩۰-۹]/.test(x.text))).toBe(false);
  });

  it('leaves the customer name and phone off the label by default', async () => {
    const r = await renderLabelsPdf(w.admin, [pkgA.id]);
    const words = await pdfWords(r.buffer);
    expect(words.some((x) => x.text.includes(customer.phone.slice(-7)))).toBe(false);
    expect(hasWord(words, 'خالد')).toBe(false);
    expect(hasWord(words, 'المحمد')).toBe(false);
  });

  for (const [W, H, dpis] of [[100, 150, [300, 203]], [100, 100, [300, 203]], [105, 148, [300]], [70, 90, [300]]] as [number, number, number[]][]) {
    it(`fits ${W}×${H} mm stock: right page size, both codes scan, nothing touches the edges (also with customer data)`, async () => {
      await setSetting(w.admin, 'labels.allow_customer_info', true, 'اختبار');
      await setSetting(w.admin, 'labels.width_mm', W);
      await setSetting(w.admin, 'labels.height_mm', H);
      await setSetting(w.admin, 'labels.footer_text', 'AS GROUP — طلباتك أقرب إليك');
      try {
        for (const withCustomer of [false, true]) {
          const r = await renderLabelsPdf(w.admin, [pkgA.id], withCustomer ? { includeCustomer: true, reason: 'تسليم باليد' } : {});
          const i = await pdfInfo(r.buffer);
          const m = /([\d.]+) x ([\d.]+) pts/.exec(i['Page size'])!;
          expect(Number(m[1])).toBeCloseTo(mm(W), 0);
          expect(Number(m[2])).toBeCloseTo(mm(H), 0);
          for (const dpi of dpis) {
            const [g] = await renderPdf(r.buffer, dpi);
            expect(decodeGray(g, 'CODE_128'), `Code 128 ${W}x${H} @${dpi} customer=${withCustomer}`).toBe(pkgA.code);
            expect(decodeGray(g, 'QR_CODE'), `QR ${W}x${H} @${dpi} customer=${withCustomer}`).toBe(pkgA.code);
          }
          const [g] = await renderPdf(r.buffer, 200);
          expect(ink(crop(g, 200, 0, mm(H) - mm(1), mm(W), mm(1))), 'bottom edge').toBe(0);
          expect(ink(crop(g, 200, 0, mm(24), mm(1.5), mm(H) - mm(24))), 'left edge').toBe(0);
          expect(ink(crop(g, 200, mm(W) - mm(1.5), mm(24), mm(1.5), mm(H) - mm(24))), 'right edge').toBe(0);
          if (withCustomer) {
            const words = await pdfWords(r.buffer);
            expect(words.some((x) => x.text === customer.phone), 'customer phone').toBe(true);
          }
        }
      } finally {
        for (const k of ['labels.width_mm', 'labels.height_mm', 'labels.footer_text', 'labels.allow_customer_info']) await resetSetting(w.admin, k, 'اختبار');
      }
    });
  }
});

describe('customer data on labels needs permission + setting + a stated reason', () => {
  const REASON = 'تسليم الطرد لعميل بدون طلب مرتبط';

  it('is refused without the dedicated permission', async () => {
    await setSetting(w.admin, 'labels.allow_customer_info', true, 'اختبار');
    try {
      await expect(renderLabelsPdf(w.warehouse, [pkgA.id], { includeCustomer: true, reason: REASON })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    } finally {
      await resetSetting(w.admin, 'labels.allow_customer_info', 'اختبار');
    }
  });

  it('is refused while the admin setting is off — even for an admin', async () => {
    await expect(renderLabelsPdf(w.admin, [pkgA.id], { includeCustomer: true, reason: REASON })).rejects.toMatchObject({ code: 'LABEL_CUSTOMER_DISABLED', status: 403 });
  });

  it('is refused without a reason', async () => {
    await setSetting(w.admin, 'labels.allow_customer_info', true, 'اختبار');
    try {
      for (const reason of [undefined, null, '', '  ', 'ab']) {
        await expect(renderLabelsPdf(w.admin, [pkgA.id], { includeCustomer: true, reason })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
      }
    } finally {
      await resetSetting(w.admin, 'labels.allow_customer_info', 'اختبار');
    }
  });

  it('is printed — and audited with the reason — when all three conditions hold; the QR and barcode still carry only the package number', async () => {
    await setSetting(w.admin, 'labels.allow_customer_info', true, 'اختبار');
    try {
      const r = await renderLabelsPdf(w.admin, [pkgA.id], { includeCustomer: true, reason: REASON });
      const words = await pdfWords(r.buffer);
      expect(words.some((x) => x.text === customer.phone)).toBe(true);
      expect(hasWord(words, 'خالد')).toBe(true);
      const [g] = await renderPdf(r.buffer, 300);
      expect(decodeGray(g, 'QR_CODE')).toBe(pkgA.code);
      expect(decodeGray(g, 'CODE_128')).toBe(pkgA.code);
      const rows = await audits('package.label_print_customer', pkgA.id);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows[rows.length - 1]).toMatchObject({ reason: REASON, after: { code: pkgA.code, customerData: true } });
    } finally {
      await resetSetting(w.admin, 'labels.allow_customer_info', 'اختبار');
    }
  });

  it('the switch itself is audited (who changed it, from what to what)', async () => {
    await setSetting(w.admin, 'labels.allow_customer_info', true, 'حاجة تشغيلية مؤقتة');
    await resetSetting(w.admin, 'labels.allow_customer_info', 'اختبار');
    const rows = (await w.db.query<{ action: string; before: any; after: any; reason: string | null; actor_id: string }>(
      "SELECT action, before, after, reason, actor_id FROM audit_logs WHERE entity_id = 'labels.allow_customer_info' ORDER BY id",
    )).rows;
    const set = rows.find((r) => r.action === 'setting.change' && r.reason === 'حاجة تشغيلية مؤقتة')!;
    expect(set).toMatchObject({ before: false, after: true, actor_id: w.ids.admin });
    expect(rows[rows.length - 1]).toMatchObject({ action: 'setting.reset', before: true, after: false });
  });
});

describe('recording prints', () => {
  it('sets the printed time, audits every package, and marks the next print as a reprint', async () => {
    const fresh = await receivePackage(w.warehouse, { warehouseId: w.wh.ae, weightKg: '1', shippingMethod: 'fast' });
    expect(await printedAt(fresh.id)).toBeNull();
    const first = (await loadLabelData(w.warehouse, [fresh.id]))[0];
    expect(first.reprint).toBe(false);
    expect(await audits('package.label_print', fresh.id)).toHaveLength(0);

    await renderLabelsPdf(w.warehouse, [fresh.id]);
    expect(await printedAt(fresh.id)).toBeInstanceOf(Date);
    const rows = await audits('package.label_print', fresh.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].after).toMatchObject({ code: fresh.code, reprint: false, customerData: false });

    const again = await renderLabelsPdf(w.warehouse, [fresh.id]);
    expect((await loadLabelData(w.warehouse, [fresh.id]))[0].reprint).toBe(true);
    const rows2 = await audits('package.label_print', fresh.id);
    expect(rows2).toHaveLength(2);
    expect(rows2[1].after).toMatchObject({ reprint: true });
    const words = await pdfWords(again.buffer);
    expect(hasWord(words, 'إعادة')).toBe(true);
    expect(hasWord(words, 'طباعة')).toBe(true);
  });

  it('does not change the package version (printing must not cause edit conflicts)', async () => {
    const v = async () => (await w.db.query<{ version: number }>('SELECT version FROM packages WHERE id = $1', [pkgA.id])).rows[0].version;
    const before = await v();
    await renderLabelsPdf(w.warehouse, [pkgA.id]);
    expect(await v()).toBe(before);
  });
});

describe('permissions, scope and input checks', () => {
  it('needs the label permission', async () => {
    await expect(renderLabelsPdf(w.sales, [pkgA.id])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(renderLabelsPdf(w.courier, [pkgA.id])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(renderLabelsPdf(w.accountant, [pkgA.id])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(loadLabelData(w.sales, [pkgA.id])).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it("a clerk cannot print labels of another warehouse's packages (looks like “not found”), and a failed request records nothing", async () => {
    const t0 = await printedAt(pkgC.id);
    await expect(renderLabelsPdf(whCn, [pkgA.id])).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    // one visible + one invisible: the whole request fails and the visible package is not marked as printed
    await expect(renderLabelsPdf(whCn, [pkgB.id, pkgC.id])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await printedAt(pkgC.id)).toEqual(t0);
    const ok = await renderLabelsPdf(whCn, [pkgB.id]);
    expect(ok.count).toBe(1);
    expect(ok.filename).toBe(`label-${pkgB.code}.pdf`);
  });

  it('validates the list of packages', async () => {
    await expect(renderLabelsPdf(w.warehouse, [])).rejects.toMatchObject({ code: 'PACKAGES_REQUIRED' });
    await expect(renderLabelsPdf(w.warehouse, ['not-a-uuid'])).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(renderLabelsPdf(w.warehouse, ["00000000-0000-0000-0000-000000000000'; DROP TABLE packages;--"])).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(renderLabelsPdf(w.warehouse, [randomUUID()])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(renderLabelsPdf(w.warehouse, Array.from({ length: MAX_LABELS + 1 }, () => randomUUID()))).rejects.toMatchObject({ code: 'TOO_MANY_LABELS' });
  });

  it('refuses labels for a cancelled package', async () => {
    const extra = await receivePackage(w.warehouse, { warehouseId: w.wh.ae, weightKg: '1', shippingMethod: 'fast' });
    expect(await info(extra.id)).toBeTruthy();
    await cancelPackage(w.admin, extra.id, 'استلام بالخطأ');
    await expect(renderLabelsPdf(w.admin, [extra.id])).rejects.toMatchObject({ code: 'PACKAGE_CANCELLED', status: 422 });
  });
});
