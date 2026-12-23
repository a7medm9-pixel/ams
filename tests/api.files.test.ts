import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signAttachmentUrl } from '@/server/files';
import { world, type World } from './helpers';
import { Client, anon, clients, ok } from './api-helpers';

let w: World;
let c: Record<string, Client>;
let dir: string;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const png = (name = 'receipt.png') => ({ name, data: PNG, type: 'image/png' });
const S: Record<string, any> = {};
let storageWas: string | undefined;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-api-files-'));
  storageWas = process.env.STORAGE_DIR;
  process.env.STORAGE_DIR = dir;
  w = await world();
  c = await clients(w, ['admin', 'sales', 'sales2', 'purchasing', 'warehouse', 'courier', 'accountant']);
  // sales owns an order; sales2 is a colleague with no access to it
  const o = ok(
    await c.sales.post('/orders', {
      newCustomer: { fullName: 'عميل المرفقات', phone: '0955 111 222' }, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '10',
      items: [{ name: 'منتج', qty: 1, sellUnitPrice: '50', sitePrice: '30' }], submit: true,
    }),
    201,
  );
  S.orderId = o.id;
}, 120_000);

afterAll(() => {
  if (storageWas === undefined) delete process.env.STORAGE_DIR;
  else process.env.STORAGE_DIR = storageWas;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('uploads are validated by content, not by name or declared type', () => {
  it('rejects scripts disguised as images, empty files, missing field and non-multipart bodies', async () => {
    const html = await c.sales.upload('/attachments', { name: 'x.png', data: Buffer.from('<html><script>alert(1)</script>'), type: 'image/png' });
    expect(html.status).toBe(400);
    expect(html.json.error!.code).toBe('UNSUPPORTED_FILE');
    expect((await c.sales.upload('/attachments', { name: 'e.png', data: Buffer.alloc(0), type: 'image/png' })).json.error!.code).toBe('EMPTY_FILE');
    expect((await c.sales.upload('/attachments', null)).json.error!.code).toBe('FILE_REQUIRED');
    const json = await c.sales.post('/attachments', { file: 'nope' });
    expect(json.status).toBe(400);
    expect(json.json.error!.code).toBe('INVALID_FORM');
    const svg = await c.sales.upload('/attachments', { name: 'a.svg', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), type: 'image/svg+xml' });
    expect(svg.status).toBe(400);
    expect(fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).match(/\.(png|pdf|jpg|webp)$/)).length : 0).toBe(0); // nothing was stored
  });

  it('accepts a real PNG/PDF, stores it under a server-made name and never trusts the client path', async () => {
    const up = ok(await c.sales.upload('/attachments', { name: '../../etc/passwd.png', data: PNG, type: 'image/png' }, { kind: 'receipt' }), 201);
    expect(up.name).not.toMatch(/[\\/]/);
    expect(up.mime).toBe('image/png');
    expect(up.url).toMatch(/^\/api\/v1\/files\/[0-9a-f-]{36}\?exp=\d+&sig=[0-9a-f]{64}$/);
    const stored = fs.readdirSync(dir, { recursive: true }).map(String);
    expect(stored.some((f) => f.includes('passwd'))).toBe(false);
    expect(stored.some((f) => f.endsWith('.png'))).toBe(true);
    const pdf = ok(await c.sales.upload('/attachments', { name: 'invoice.pdf', data: PDF, type: 'application/pdf' }, { kind: 'invoice' }), 201);
    expect(pdf.mime).toBe('application/pdf');
  });

  it('a file cannot be pinned onto a record the uploader cannot see, nor onto half a reference', async () => {
    const foreign = await c.sales2.upload('/attachments', png(), { entityType: 'orders', entityId: S.orderId });
    expect(foreign.status).toBe(404);
    const half = await c.sales.upload('/attachments', png(), { entityType: 'orders' });
    expect(half.json.error!.code).toBe('ENTITY_INCOMPLETE');
    const junk = await c.sales.upload('/attachments', png(), { entityType: 'orders', entityId: 'not-a-uuid' });
    expect(junk.status).toBeGreaterThanOrEqual(400);
    const badType = await c.sales.upload('/attachments', png(), { entityType: 'users', entityId: S.orderId });
    expect(badType.status).toBe(400);
  });
});

describe('a file is exactly as visible as the record it belongs to (IDOR)', () => {
  it('attached to an order: visible to the salesperson and to staff who see all orders; hidden from everyone else with 404', async () => {
    const up = ok(await c.sales.upload('/attachments', png('order-doc.png'), { kind: 'document', entityType: 'orders', entityId: S.orderId }), 201);
    S.orderFile = up.id;
    for (const who of ['sales', 'purchasing', 'accountant', 'admin']) {
      const r = await c[who].get(`/attachments/${S.orderFile}`);
      expect(r.status, who).toBe(200);
      expect(r.buffer.equals(PNG), who).toBe(true);
    }
    for (const who of ['sales2', 'warehouse', 'courier']) {
      expect((await c[who].get(`/attachments/${S.orderFile}`)).status, who).toBe(404);
      expect((await c[who].get(`/attachments/${S.orderFile}/url`)).status, who).toBe(404);
      expect((await c[who].del(`/attachments/${S.orderFile}`)).status, who).toBe(404);
    }
    // the same answer for "exists but hidden" and "never existed": no way to probe ids
    const ghost = await c.sales2.get('/attachments/00000000-0000-4000-8000-00000000abcd');
    const hidden = await c.sales2.get(`/attachments/${S.orderFile}`);
    expect(ghost.status).toBe(hidden.status);
    expect(ghost.json.error!.code).toBe(hidden.json.error!.code);
  });

  it('the list of a record\'s files follows the record\'s visibility too, and never lists deleted or other records\' files', async () => {
    const list = async (who: string, id = S.orderId) => c[who].get('/attachments', { entityType: 'orders', entityId: id });
    for (const who of ['sales', 'purchasing', 'accountant', 'admin']) {
      const r = await list(who);
      expect(r.status, who).toBe(200);
      const row = r.json.data.find((x: any) => x.id === S.orderFile);
      expect(row, who).toMatchObject({ original_name: 'order-doc.png', kind: 'document', mime: 'image/png' });
      expect(row.url).toMatch(/^\/api\/v1\/files\/.+exp=\d+&sig=[0-9a-f]{64}$/);
      expect(Object.keys(row).some((k) => /storage|sha/i.test(k)), 'no internal storage fields').toBe(false);
    }
    for (const who of ['sales2', 'warehouse', 'courier']) expect((await list(who)).status, who).toBe(404);
    expect((await c.sales.get('/attachments', { entityType: 'orders', entityId: '00000000-0000-4000-8000-00000000abcd' })).status).toBe(404);
    expect((await c.sales.get('/attachments', { entityType: 'orders' })).status).toBe(400);
    const other = ok(await c.sales.upload('/attachments', png('lonely.png'), { kind: 'other' }), 201);
    expect((await list('sales')).json.data.some((x: any) => x.id === other.id), 'an unattached file is not part of the order').toBe(false);
  });

  it('downloads are served inert: sniffing off, sandboxed CSP, same-origin only, correct type', async () => {
    const r = await c.sales.get(`/attachments/${S.orderFile}`);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toMatch(/default-src 'none'/);
    expect(r.headers.get('content-security-policy')).toMatch(/sandbox/);
    expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(r.headers.get('cache-control')).toMatch(/no-store|private/);
  });

  it('a payment receipt is linked to the payment: the accountant sees it, colleagues and the warehouse do not', async () => {
    const mine = ok(await c.sales.upload('/attachments', png('receipt.png'), { kind: 'receipt' }), 201);
    // before it is used it belongs to its uploader alone
    expect((await c.accountant.get(`/attachments/${mine.id}`)).status).toBe(404);
    // a colleague cannot reuse somebody else's unattached file as their own receipt
    const stolen = await c.sales2.post('/payments', { orderId: S.orderId, kind: 'deposit', amount: '5', currency: 'USD', method: 'cash', receiptAttachmentId: mine.id });
    expect(stolen.status).toBeGreaterThanOrEqual(400);
    const p = ok(await c.sales.post('/payments', { orderId: S.orderId, kind: 'deposit', amount: '10', currency: 'USD', method: 'bank_transfer', receiptAttachmentId: mine.id }), 201);
    const row = (await w.db.query('SELECT entity_type, entity_id FROM attachments WHERE id = $1', [mine.id])).rows[0];
    expect(row).toEqual({ entity_type: 'payments', entity_id: p.id });
    expect((await c.accountant.get(`/attachments/${mine.id}`)).status).toBe(200);
    expect((await c.sales.get(`/attachments/${mine.id}`)).status).toBe(200);
    for (const who of ['sales2', 'warehouse', 'courier', 'purchasing']) expect((await c[who].get(`/attachments/${mine.id}`)).status, who).toBe(404);
    // a reference to a file that does not exist is a clean 400, not a database error
    const ghost = await c.sales.post('/payments', { orderId: S.orderId, kind: 'deposit', amount: '1', currency: 'USD', method: 'cash', receiptAttachmentId: '00000000-0000-4000-8000-00000000dead' });
    expect(ghost.status).toBe(400);
    expect(ghost.json.error!.code).toBe('ATTACHMENT_NOT_FOUND');
  });

  it('a package photo is linked at receipt: warehouse staff see it, a stranger\'s unattached file cannot be used, and a delivery proof follows the delivery', async () => {
    const photo = ok(await c.warehouse.upload('/attachments', png('box.png'), { kind: 'package_photo' }), 201);
    const foreign = ok(await c.sales.upload('/attachments', png('other.png'), { kind: 'receipt' }), 201);
    const bad = await c.warehouse.post('/packages/receive', { warehouseId: w.wh.ae, supplierTrackingRef: 'PH-BAD-1', photoAttachmentId: foreign.id });
    expect(bad.status).toBe(400);
    expect(bad.json.error!.code).toBe('ATTACHMENT_NOT_FOUND');
    expect((await w.db.query("SELECT 1 FROM packages WHERE supplier_tracking_ref = 'PH-BAD-1'")).rowCount).toBe(0); // nothing half-created
    const pkg = ok(await c.warehouse.post('/packages/receive', { warehouseId: w.wh.ae, supplierTrackingRef: 'PH-OK-1', photoAttachmentId: photo.id }), 201);
    const row = (await w.db.query('SELECT entity_type, entity_id FROM attachments WHERE id = $1', [photo.id])).rows[0];
    expect(row).toEqual({ entity_type: 'packages', entity_id: pkg.id });
    const list = ok(await c.warehouse.get('/attachments', { entityType: 'packages', entityId: pkg.id }));
    expect(list.map((a: any) => a.id)).toContain(photo.id);
    expect((await c.sales2.get('/attachments', { entityType: 'packages', entityId: pkg.id })).status).toBe(404);
    expect((await c.sales2.get(`/attachments/${photo.id}`)).status).toBe(404);
  });

  it('uploader can delete their own file; others cannot; a deletion hides the file but is auditable', async () => {
    const f = ok(await c.sales.upload('/attachments', png('tmp.png'), { entityType: 'orders', entityId: S.orderId }), 201);
    expect((await c.purchasing.del(`/attachments/${f.id}`)).status).toBeGreaterThanOrEqual(403); // sees it, but is not its owner and has no settings permission
    ok(await c.sales.del(`/attachments/${f.id}`));
    expect((await c.sales.get(`/attachments/${f.id}`)).status).toBe(404);
    const row = (await w.db.query('SELECT deleted_at FROM attachments WHERE id = $1', [f.id])).rows[0];
    expect(row.deleted_at).not.toBeNull();
  });
});

describe('signed links: short-lived, tamper-proof, no session needed', () => {
  it('serves with a valid signature, rejects tampering, other ids and expired links', async () => {
    const link = ok(await c.sales.get(`/attachments/${S.orderFile}/url`));
    expect(link.expiresInSec).toBe(300);
    const pub = anon(w);
    const good = await pub.get(link.url.replace('/api/v1', ''));
    expect(good.status).toBe(200);
    expect(good.buffer.equals(PNG)).toBe(true);
    expect(good.headers.get('content-security-policy')).toMatch(/sandbox/);
    expect(pub.jar.size).toBe(0);

    const u = new URL(link.url, 'http://x');
    const [id, exp, sig] = [u.pathname.split('/').pop()!, u.searchParams.get('exp')!, u.searchParams.get('sig')!];
    const flip = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
    expect((await pub.get(`/files/${id}`, { exp, sig: flip })).status).toBe(404);
    expect((await pub.get(`/files/${id}`, { exp: String(Number(exp) + 600), sig })).status).toBe(404); // extending the lifetime invalidates the signature
    expect((await pub.get(`/files/00000000-0000-4000-8000-000000000001`, { exp, sig })).status).toBe(404);
    expect((await pub.get(`/files/${id}`)).status).toBe(400); // missing parameters
    const expired = signAttachmentUrl(id, 60, Date.now() - 3_600_000);
    expect((await pub.get(expired.replace('/api/v1', ''))).status).toBe(404);
  });
});
