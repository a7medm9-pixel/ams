import { expect, it } from 'vitest';
import { productLink } from '@/lib/product-link';
import { getOrder, updateItem } from '@/server/orders/service';
import { purchaseQueue } from '@/server/purchasing/service';
import { expectedReceipts, getPackage } from '@/server/logistics/packages';
import { expectedItems, listStock, packCarton, receiveItems } from '@/server/logistics/receipts';
import { buy, mkOrder, mkSupplier } from './flow-helpers';
import { world } from './helpers';

it('takes the product link out of what a phone pastes', () => {
  expect(productLink('  https://www.noon.com/uae-ar/p-1/?o=2&x=a%20b ')).toBe('https://www.noon.com/uae-ar/p-1/?o=2&x=a%20b');
  expect(productLink('شاهد هذا المنتج على شي إن: https://ar.shein.com/x-p-12.html، بسعر رائع')).toBe('https://ar.shein.com/x-p-12.html');
  expect(productLink('Check this out!\nhttps://amzn.eu/d/abc123.')).toBe('https://amzn.eu/d/abc123');
  expect(productLink('www.amazon.ae/dp/B0C')).toBe('https://www.amazon.ae/dp/B0C');
  expect(productLink('noon.com')).toBe('https://noon.com');
});
it('leaves the rest as written, for the server to refuse', () => {
  for (const t of ['', 'حذاء أحمر', 'قياس 42.5', 'javascript:alert(1)', 'ftp://x.com/a']) expect(productLink(t)).toBe(t);
  expect(productLink(null)).toBe('');
});
it('the salesperson can add the link after the order was confirmed, and purchasing sees it', async () => {
  const w = await world();
  const o = await mkOrder(w, { items: [{ name: 'حذاء', qty: 1, sell: '100', site: '60' }] });
  expect((await purchaseQueue(w.purchasing))[0]).toMatchObject({ name: 'حذاء', url: null });
  await expect(updateItem(w.sales, o.itemIds[0], { url: 'javascript:alert(1)' })).rejects.toMatchObject({ code: 'INVALID_URL' });
  await updateItem(w.sales, o.itemIds[0], { url: 'https://www.noon.com/p-1' });
  expect((await purchaseQueue(w.purchasing))[0].url).toBe('https://www.noon.com/p-1');
  await updateItem(w.sales, o.itemIds[0], { url: '' });
  expect((await getOrder(w.sales, o.orderId)).items[0].url).toBeNull();
}, 60_000);
it('the warehouse gets the link wherever it has to recognise a piece', async () => {
  const w = await world();
  const url = 'https://www.noon.com/uae-ar/p-77/?o=1';
  const o = await mkOrder(w, { items: [{ name: 'حقيبة', qty: 1, sell: '40' }, { name: 'حزام', qty: 1, sell: '20' }] });
  await updateItem(w.admin, o.itemIds[0], { url });
  await buy(w, await mkSupplier(w, 'نون'), [{ itemId: o.itemIds[0], qty: 1, cost: '10' }, { itemId: o.itemIds[1], qty: 1, cost: '5' }]);
  const all = o.itemIds.map((orderItemId) => ({ orderItemId, qty: 1 }));
  const both = [['حقيبة', url], ['حزام', null]];
  const pairs = (rows: { name: string; url: string | null }[]) => rows.map((x) => [x.name, x.url]);
  expect(pairs(await expectedItems(w.warehouse, { warehouseId: w.wh.ae }))).toEqual(both);
  expect(pairs((await expectedReceipts(w.warehouse))[0].items)).toEqual(both);
  await receiveItems(w.warehouse, { warehouseId: w.wh.ae, items: all });
  expect(pairs(await listStock(w.warehouse))).toEqual(both);
  const carton = await packCarton(w.warehouse, { warehouseId: w.wh.ae, items: all });
  expect(pairs((await getPackage(w.warehouse, carton.id)).items)).toEqual(both);
}, 60_000);
