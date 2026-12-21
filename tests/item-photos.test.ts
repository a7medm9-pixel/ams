import { beforeAll, describe, expect, it } from 'vitest';
import { deriveTrackingToken, formatTrackingToken } from '@/server/crypto';
import { readAttachmentBySignature, saveAttachment } from '@/server/files';
import { addItemPhotos, listItemPhotos, removeItemPhoto, setItemPhotoVisibility } from '@/server/logistics/item-photos';
import { listStock, receiveItems } from '@/server/logistics/receipts';
import { trackByToken } from '@/server/portal';
import { setSetting } from '@/server/settings';
import type { Ctx } from '@/server/ctx';
import { buy, mkOrder, mkSupplier, type MadeOrder } from './flow-helpers';
import { ctxOf, makeUser, world, type World } from './helpers';

/**
 * Photos of the items taken when they are received at the origin warehouse, shown to the customer on the tracking page.
 * A photo belongs to ONE order line, so a customer never sees another customer's goods.
 */
let w: World;
let A: MadeOrder; // 2 lines
let B: MadeOrder; // another customer
let cnOnly: Ctx; // warehouse staff of the China warehouse only
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const PDF = Buffer.from('%PDF-1.4\n%âãÏÓ\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const photo = async (by: Ctx, name = 'item.png') => (await saveAttachment(by, { name, data: PNG, kind: 'item_image' })).id;
const tokenOf = (orderId: string) => formatTrackingToken(deriveTrackingToken(orderId, 1));
let ipN = 0;
const track = (orderId: string) => trackByToken(w.db, tokenOf(orderId), { ip: `10.9.0.${++ipN}` });
const parse = (url: string) => {
  const u = new URL(url, 'http://x');
  return { id: u.pathname.split('/').pop()!, exp: u.searchParams.get('exp'), sig: u.searchParams.get('sig') };
};

beforeAll(async () => {
  w = await world();
  const supplier = await mkSupplier(w, 'أمازون');
  A = await mkOrder(w, { items: [{ name: 'سماعة', qty: 2, sell: '50' }, { name: 'ساعة', qty: 1, sell: '120' }] });
  B = await mkOrder(w, { items: [{ name: 'حذاء', qty: 1, sell: '70' }] });
  await buy(w, supplier, [{ itemId: A.itemIds[0], qty: 2, cost: '30' }, { itemId: A.itemIds[1], qty: 1, cost: '80' }]);
  await buy(w, supplier, [{ itemId: B.itemIds[0], qty: 1, cost: '40' }]);
  const uid = await makeUser(w.db, 'wh_cn_only', ['warehouse']);
  await w.db.query("INSERT INTO user_scopes(user_id, scope_type, scope_id) VALUES ($1,'warehouse',$2)", [uid, w.wh.cn]);
  cnOnly = await ctxOf(w.db, uid);
}, 120_000);

describe('item photos at receiving', () => {
  it('stores photos per received line and shows them to the customer on tracking', async () => {
    const p1 = await photo(w.warehouse);
    const p2 = await photo(w.warehouse);
    const r = await receiveItems(w.warehouse, {
      warehouseId: w.wh.ae,
      items: [{ orderItemId: A.itemIds[0], qty: 2, photoIds: [p1, p2] }, { orderItemId: A.itemIds[1], qty: 1 }, { orderItemId: B.itemIds[0], qty: 1 }],
    });
    expect(r.photos).toBe(2);
    const t = await track(A.orderId);
    expect(t.photos).toHaveLength(2);
    expect(t.photos.every((p) => p.itemIndex === 0)).toBe(true);
    // the link works without a session, and only for that file
    const s = parse(t.photos[0].url);
    const file = await readAttachmentBySignature(s.id, s.exp, s.sig, w.db);
    expect(file.meta.mime).toBe('image/png');
    // the other customer's order shows none of them
    expect((await track(B.orderId)).photos).toEqual([]);
    // the stock list counts them
    expect((await listStock(w.warehouse, { orderId: A.orderId })).find((x) => x.orderItemId === A.itemIds[0])?.photos).toBe(2);
  });

  it('adds photos later to a received line; staff see them on the order', async () => {
    const p = await photo(w.warehouse);
    expect(await addItemPhotos(w.warehouse, A.itemIds[1], { attachmentIds: [p] })).toEqual({ added: 1 });
    const t = await track(A.orderId);
    expect(t.photos.map((x) => x.itemIndex)).toEqual([0, 0, 1]);
    const staff = await listItemPhotos(w.admin, { orderId: A.orderId });
    expect(staff.map((x) => x.itemName)).toEqual(['سماعة', 'سماعة', 'ساعة']);
    expect(staff.every((x) => x.canManage)).toBe(true);
    // the salesperson of the order sees them too (read only)
    const mine = await listItemPhotos(w.sales, { orderId: A.orderId });
    expect(mine).toHaveLength(3);
    expect(mine.some((x) => x.canManage)).toBe(false);
  });

  it('refuses PDFs, files already used elsewhere, and lines not received in the person\'s warehouse', async () => {
    const pdf = (await saveAttachment(w.warehouse, { name: 'x.pdf', data: PDF })).id;
    await expect(addItemPhotos(w.warehouse, A.itemIds[0], { attachmentIds: [pdf] })).rejects.toMatchObject({ code: 'NOT_AN_IMAGE' });
    const used = (await listItemPhotos(w.admin, { orderItemId: A.itemIds[0] }))[0];
    const usedAtt = (await w.db.query<{ attachment_id: string }>('SELECT attachment_id FROM item_photos WHERE id = $1', [used.id])).rows[0].attachment_id;
    await expect(addItemPhotos(w.warehouse, B.itemIds[0], { attachmentIds: [usedAtt] })).rejects.toMatchObject({ code: 'ATTACHMENT_IN_USE' });
    // the China warehouse did not receive this line: it cannot see nor add photos
    const mineCn = await photo(cnOnly);
    await expect(addItemPhotos(cnOnly, A.itemIds[0], { attachmentIds: [mineCn] })).rejects.toMatchObject({ status: 404 });
    await expect(listItemPhotos(cnOnly, { orderItemId: A.itemIds[0] })).rejects.toMatchObject({ status: 404 });
    // someone else's upload cannot be attached
    const foreign = await photo(w.sales2);
    await expect(addItemPhotos(w.warehouse, A.itemIds[0], { attachmentIds: [foreign] })).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });
    // sales cannot add
    await expect(addItemPhotos(w.sales, A.itemIds[0], { attachmentIds: [await photo(w.sales)] })).rejects.toMatchObject({ status: 403 });
  });

  it('a hidden photo leaves the tracking page; a removed one stops being served', async () => {
    const [first, second] = await listItemPhotos(w.warehouse, { orderItemId: A.itemIds[0] });
    await setItemPhotoVisibility(w.warehouse, first.id, false);
    expect((await track(A.orderId)).photos).toHaveLength(2);
    expect((await listItemPhotos(w.warehouse, { orderItemId: A.itemIds[0] })).find((x) => x.id === first.id)?.customerVisible).toBe(false);
    const before = parse(second.url);
    await removeItemPhoto(w.warehouse, second.id);
    expect((await track(A.orderId)).photos).toHaveLength(1);
    await expect(readAttachmentBySignature(before.id, before.exp, before.sig, w.db)).rejects.toMatchObject({ status: 404 });
    await expect(setItemPhotoVisibility(w.sales, first.id, true)).rejects.toMatchObject({ status: 403 });
  });

  it('the owner can switch photos off on the tracking page', async () => {
    await setSetting(w.admin, 'tracking.show_item_photos', false, 'اختبار');
    expect((await track(A.orderId)).photos).toEqual([]);
    await setSetting(w.admin, 'tracking.show_item_photos', true, 'اختبار');
    expect((await track(A.orderId)).photos).toHaveLength(1);
  });
});
