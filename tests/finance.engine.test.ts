import { describe, expect, it } from 'vitest';
import { D, allocate, convert, cumulativeSplit, pct, sum, toUsd } from '@/lib/money';
import {
  computeBalance,
  computeCompanyPnl,
  computeOrderMoney,
  computeOrderProfit,
  computeShipmentProfit,
  sliceItem,
  type ItemInput,
} from '@/server/finance/engine';
import {
  REFERENCE_TIERS,
  attributeCommission,
  commissionMarginal,
  commissionWhole,
  computeCommission,
  validateTiers,
} from '@/server/finance/commission';
import { deriveOrderStatus, type ItemUnits } from '@/lib/order-status';

const item = (id: string, qty: number, sell: string, buy: string | null, extra: Partial<ItemInput> = {}): ItemInput => ({
  itemId: id,
  qty,
  qtyCancelled: 0,
  qtyReturned: 0,
  sellUnitPrice: sell,
  isCustomerOwned: false,
  plannedUnitCost: null,
  plannedCurrency: null,
  plannedFx: null,
  purchases: buy === null ? [] : [{ qty, unitCost: buy, fx: '1' }],
  ...extra,
});

describe('spec §7.3 — UAE grouped shipment (acceptance)', () => {
  // order: [buy, sell] per spec table, each one line of one unit
  const orders = [
    ['o1', '40', '65'],
    ['o2', '100', '140'],
    ['o3', '25', '45'],
    ['o4', '70', '110'],
    ['o5', '50', '85'],
  ] as const;
  const moneys = orders.map(([id, buy, sell]) => computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item(id, 1, sell, buy)], []));
  const slices = orders.flatMap(([id], i) => sliceItem(id, moneys[i].items[0], [{ key: 'SH-UAE', qty: 1 }]));

  it('per-order Gross Profit = sell − purchase and totals 160', () => {
    expect(moneys.map((m) => m.grossProfitUsd!.toString())).toEqual(['25', '40', '20', '40', '35']);
    expect(sum(moneys.map((m) => m.grossProfitUsd!)).toString()).toBe('160');
    expect(sum(moneys.map((m) => m.netValueUsd)).toString()).toBe('445');
    expect(sum(moneys.map((m) => m.costUsd!)).toString()).toBe('285');
  });

  it('shipment: profit before commission 70, after default commission 46, margin 10.34%', () => {
    const gp = sum(slices.map((s) => s.gpUsd!));
    const commission = computeCommission(gp, REFERENCE_TIERS, 'whole').amount; // 15% of 160
    expect(commission.toString()).toBe('24');
    const p = computeShipmentProfit({
      method: 'grouped',
      slices,
      sharedExpensesUsd: [D(75), D(10), D(5)],
      individualExpensesUsd: [],
      commissionsUsd: [commission],
      hasPendingItems: false,
      closed: true,
    });
    expect(p.grossProfitUsd!.toString()).toBe('160');
    expect(p.profitBeforeCommissionUsd!.toString()).toBe('70');
    expect(p.profitAfterCommissionUsd!.toString()).toBe('46');
    expect(p.marginAfterCommissionPct!.toString()).toBe('10.34');
    expect(p.orderCount).toBe(5);
    expect(p.provisional).toBe(false);
  });

  it('never shows a net profit for a single order inside a grouped shipment', () => {
    const op = computeOrderProfit({ money: moneys[0], directExpensesUsd: [], shipmentMethods: ['grouped'], closedShipments: true, hasPending: false });
    expect(op.netProfitBeforeCommissionUsd).toBeNull();
    expect(op.unavailableReason).toBe('SHARED_SHIPPING_COST');
    expect(op.grossProfitUsd!.toString()).toBe('25'); // gross profit stays available
    // mixed pools costs as well
    expect(computeOrderProfit({ money: moneys[0], directExpensesUsd: [D(3)], shipmentMethods: ['individual', 'mixed'], closedShipments: true, hasPending: false }).netProfitBeforeCommissionUsd).toBeNull();
  });

  it('is provisional while the shipment is open or has pending items', () => {
    const base = { method: 'grouped' as const, slices, sharedExpensesUsd: [D(90)], individualExpensesUsd: [], commissionsUsd: [], };
    expect(computeShipmentProfit({ ...base, hasPendingItems: false, closed: false }).provisional).toBe(true);
    expect(computeShipmentProfit({ ...base, hasPendingItems: true, closed: true }).provisional).toBe(true);
  });

  it('unknown purchase cost stays unknown (never zero)', () => {
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item('x', 2, '10', null)], []);
    expect(m.costUsd).toBeNull();
    expect(m.grossProfitUsd).toBeNull();
    const s = sliceItem('x', m.items[0], [{ key: 'SH', qty: 2 }]);
    const p = computeShipmentProfit({ method: 'grouped', slices: s, sharedExpensesUsd: [D(5)], individualExpensesUsd: [], commissionsUsd: [], hasPendingItems: false, closed: true });
    expect(p.grossProfitUsd).toBeNull();
    expect(p.profitBeforeCommissionUsd).toBeNull();
    expect(p.unknownCostSlices).toBe(1);
    expect(p.provisional).toBe(true);
  });
});

describe('spec §7.4 — China individual order (acceptance)', () => {
  const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item('c1', 1, '1800', '1000')], []);
  it('cost 1479, Gross Profit 800, profit before commission 321, margin 17.83%', () => {
    const expenses = [D(195), D(150), D(54), D(80)];
    const op = computeOrderProfit({ money: m, directExpensesUsd: expenses, shipmentMethods: ['individual'], closedShipments: true, hasPending: false });
    expect(sum([m.costUsd!, ...expenses]).toString()).toBe('1479');
    expect(op.grossProfitUsd!.toString()).toBe('800');
    expect(op.netProfitBeforeCommissionUsd!.toString()).toBe('321');
    expect(op.marginPct!.toString()).toBe('17.83');
    expect(op.unavailableReason).toBeNull();
  });
  it('a Chinese order inside a grouped shipment (or a UAE order with its own costs) follows the shipment method, not the country', () => {
    expect(computeOrderProfit({ money: m, directExpensesUsd: [], shipmentMethods: ['grouped'], closedShipments: true, hasPending: false }).netProfitBeforeCommissionUsd).toBeNull();
    expect(computeOrderProfit({ money: m, directExpensesUsd: [D(100)], shipmentMethods: ['individual'], closedShipments: true, hasPending: false }).netProfitBeforeCommissionUsd!.toString()).toBe('700');
  });
});

describe('order split across two shipments (acceptance)', () => {
  it('5 pieces over 2 shipments: slices sum exactly to the order, no duplication', () => {
    const adj = [{ kind: 'discount' as const, amount: '7.77', status: 'approved' as const }, { kind: 'surcharge' as const, amount: '50', status: 'rejected' as const }];
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item('a', 5, '33.33', '10.01'), item('b', 2, '19.99', '4.55')], adj);
    expect(m.adjustmentsUsd.toString()).toBe('-7.77'); // rejected surcharge ignored
    const a = sliceItem('o', m.items[0], [{ key: 'S1', qty: 3 }, { key: 'S2', qty: 2 }]);
    const b = sliceItem('o', m.items[1], [{ key: 'S1', qty: 1 }, { key: 'S2', qty: 1 }]);
    const sells = sum([...a, ...b].map((s) => s.sellUsd));
    const costs = sum([...a, ...b].map((s) => s.costUsd!));
    expect(sells.toString()).toBe(m.netValueUsd.toString());
    expect(costs.toString()).toBe(m.costUsd!.toString());
    // Gross profit identical either way
    expect(sells.minus(costs).toString()).toBe(m.grossProfitUsd!.toString());
  });

  it('property: random items/slices always reconcile to the cent', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
    for (let n = 0; n < 200; n++) {
      const qty = 1 + Math.floor(rnd() * 9);
      const sell = (1 + rnd() * 99).toFixed(2);
      const buy = (1 + rnd() * 50).toFixed(3);
      const adjAmt = (rnd() * 20).toFixed(2);
      const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item('i', qty, sell, buy), item('j', 3, '12.34', '5.55')], [{ kind: 'discount', amount: adjAmt, status: 'approved' }]);
      const cut = 1 + Math.floor(rnd() * Math.max(qty - 1, 1));
      const parts = qty > 1 ? [{ key: 'A', qty: cut }, { key: 'B', qty: qty - cut }] : [{ key: 'A', qty }];
      const s = sliceItem('o', m.items[0], parts);
      expect(sum(s.map((x) => x.sellUsd)).toString()).toBe(m.items[0].sellNetUsd.toString());
      expect(sum(s.map((x) => x.costUsd!)).toString()).toBe(m.items[0].costUsd!.toString());
      expect(sum(m.items.map((x) => x.sellNetUsd)).toString()).toBe(m.netValueUsd.toString());
    }
  });

  it('returned / cancelled quantities leave the sale', () => {
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item('a', 5, '20', '8', { qtyCancelled: 1, qtyReturned: 1 })], []);
    expect(m.items[0].qtyNet).toBe(3);
    expect(m.netValueUsd.toString()).toBe('60');
    expect(m.grossProfitUsd!.toString()).toBe('36');
  });

  it('customer-owned goods (shipping only) carry no purchase cost; the fee is the revenue', () => {
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item('s', 2, '0', null, { isCustomerOwned: true })], [{ kind: 'shipping_fee', amount: '30', status: 'approved' }]);
    expect(m.netValueUsd.toString()).toBe('30');
    expect(m.costUsd!.toString()).toBe('0');
    expect(m.grossProfitUsd!.toString()).toBe('30');
  });
});

describe('commissions — boundaries "more than" 500/700/1000 in both methods (acceptance)', () => {
  const t = REFERENCE_TIERS;
  const cw = (g: string) => commissionWhole(g, t).amount.toString();
  const cm = (g: string) => commissionMarginal(g, t).amount.toString();

  it('whole-profit method', () => {
    expect(cw('160')).toBe('24'); // 15%
    expect(cw('500')).toBe('75'); // 500 is NOT "more than 500" → still 15%
    expect(cw('500.01')).toBe('90'); // 18%
    expect(cw('700')).toBe('126');
    expect(cw('700.01')).toBe('147'); // 21% (147.0021 → 147.00)
    expect(cw('1000')).toBe('210');
    expect(cw('1000.01')).toBe('240'); // 24% (240.0024 → 240.00)
    expect(cw('1200')).toBe('288');
    expect(cw('0')).toBe('0');
    expect(cw('-50')).toBe('0');
  });
  it('progressive (marginal) method', () => {
    expect(cm('160')).toBe('24');
    expect(cm('500')).toBe('75');
    expect(cm('500.01')).toBe('75');
    expect(cm('700')).toBe('111'); // 75 + 200×18%
    expect(cm('1000')).toBe('174'); // 75 + 36 + 63
    expect(cm('1200')).toBe('222'); // + 200×24%
  });
  it('computeCommission dispatches and validates tiers', () => {
    expect(computeCommission('1200', t, 'whole').rate.toString()).toBe('0.24');
    expect(computeCommission('1200', t, 'marginal').amount.toString()).toBe('222');
    expect(validateTiers(t)).toBeNull();
    expect(validateTiers([{ above: 100, rate: 0.1 }])).toMatch(/0/);
    expect(validateTiers([{ above: 0, rate: 0.1 }, { above: 0, rate: 0.2 }])).not.toBeNull();
  });
  it('attributes a monthly commission to lines exactly once', () => {
    const bases = ['25', '40', '20', '40', '35'];
    const parts = attributeCommission('24', bases);
    expect(sum(parts).toString()).toBe('24');
    const withReturn = attributeCommission('30.01', ['100', '120', '-20']);
    expect(sum(withReturn).toString()).toBe('30.01');
  });
});

describe('currencies, fixed rates, rounding, credit balance (acceptance)', () => {
  it('USD equivalent uses the locked rate (units per USD) with half-up rounding', () => {
    expect(toUsd('100', '3.6725').toString()).toBe('27.23');
    expect(toUsd('13000', '13000').toString()).toBe('1');
    expect(toUsd('1', '3').toString()).toBe('0.33');
    expect(toUsd('0.005', '1').toString()).toBe('0.01');
  });
  it('conversion goes through USD and a later rate change does not alter history', () => {
    const rates = { AED: '3.6725', SYP: '13000' };
    expect(convert('3672.5', 'AED', 'USD', rates).toString()).toBe('1000');
    expect(convert('1000', 'USD', 'SYP', rates).toString()).toBe('13000000');
    expect(() => convert('1', 'EUR', 'USD', rates)).toThrow();
    const locked = toUsd('500', '3.6725'); // stored at record time
    const later = toUsd('500', '3.7');
    expect(locked.toString()).not.toBe(later.toString());
  });
  it('overpayment becomes a visible credit balance', () => {
    const b = computeBalance(D('100'), D('130'));
    expect(b.status).toBe('overpaid');
    expect(b.creditBalance.toString()).toBe('30');
    expect(b.remaining.toString()).toBe('0');
    expect(computeBalance(D('100'), D('0')).status).toBe('unpaid');
    expect(computeBalance(D('100'), D('40')).status).toBe('partial');
    expect(computeBalance(D('100'), D('100')).status).toBe('paid');
  });
  it('non-USD order values convert with the order rate', () => {
    const m = computeOrderMoney({ currency: 'AED', fxRate: '3.6725' }, [item('x', 1, '367.25', '50')], []);
    expect(m.netValueUsd.toString()).toBe('100');
  });
  it('margin is "not available" when sales are zero', () => {
    expect(pct(D(5), D(0))).toBeNull();
    expect(pct(null, D(10))).toBeNull();
  });
});

describe('allocation helpers', () => {
  it('largest remainder keeps the exact total and is deterministic', () => {
    const parts = allocate('100', [1, 1, 1]);
    expect(parts.map(String)).toEqual(['33.34', '33.33', '33.33']);
    expect(sum(parts).toString()).toBe('100');
    expect(sum(allocate('-7.77', [3, 2, 5, 0])).toString()).toBe('-7.77');
    expect(allocate('10', [0, 0]).map(String)).toEqual(['5', '5']);
    expect(() => allocate('1', [-1, 2])).toThrow();
  });
  it('cumulative split keeps earlier parts stable', () => {
    const p = cumulativeSplit('100', [1, 1, 1]);
    expect(sum(p).toString()).toBe('100');
    expect(p.map(String)).toEqual(['33.33', '33.34', '33.33']);
  });
});

describe('company P&L formula without double counting', () => {
  it('profit = sales − purchase − direct − commissions − general', () => {
    const p = computeCompanyPnl({
      recognizedSalesUsd: D(445),
      recognizedPurchaseUsd: D(285),
      directExpensesUsd: D(90),
      commissionsUsd: D(24),
      generalExpensesUsd: D(10),
      provisional: false,
    });
    expect(p.grossProfitUsd!.toString()).toBe('160');
    expect(p.profitAfterDirectUsd!.toString()).toBe('70');
    expect(p.profitAfterCommissionUsd!.toString()).toBe('46');
    expect(p.netProfitUsd!.toString()).toBe('36');
    expect(p.marginPct!.toString()).toBe('8.09');
  });
});

describe('order status derivation (acceptance: partial arrival does not touch the rest)', () => {
  const unit = (over: Partial<ItemUnits>): ItemUnits => ({
    qty: 5, cancelled: 0, returned: 0, customerOwned: false, purchasedOrdered: 0, purchasedShipped: 0, pkg: {}, delivered: 0, ...over,
  });
  const base = { isDraft: false, confirmed: true, depositRequired: true, depositSatisfied: true };

  it('before confirmation: received / awaiting deposit', () => {
    expect(deriveOrderStatus({ ...base, confirmed: false, depositSatisfied: false, items: [unit({})] }).status).toBe('awaiting_deposit');
    expect(deriveOrderStatus({ ...base, confirmed: false, depositRequired: false, items: [unit({})] }).status).toBe('received');
    expect(deriveOrderStatus({ ...base, isDraft: true, items: [unit({})] }).status).toBe('draft');
  });
  it('confirmed → purchased → supplier transit → origin received', () => {
    expect(deriveOrderStatus({ ...base, items: [unit({})] }).status).toBe('confirmed');
    expect(deriveOrderStatus({ ...base, items: [unit({ purchasedOrdered: 5 })] }).status).toBe('purchased');
    expect(deriveOrderStatus({ ...base, items: [unit({ purchasedShipped: 5 })] }).status).toBe('supplier_transit');
    expect(deriveOrderStatus({ ...base, items: [unit({ pkg: { origin_received: 5 } })] }).status).toBe('origin_received');
  });
  it('5 pieces in two shipments: only 3 arrive → the other 2 are untouched and the order is not complete', () => {
    const d = deriveOrderStatus({ ...base, items: [unit({ pkg: { destination_received: 3, international_transit: 2 } })] });
    expect(d.status).toBe('international_transit'); // bottleneck
    expect(d.total).toBe(5);
    expect(d.byStage).toEqual({ destination_received: 3, international_transit: 2 });
    expect(d.reached.destination_received).toBe(3);
    expect(d.reached.international_transit).toBe(5);
    expect(d.partial).toBe(true);
    expect(d.complete).toBe(false);
  });
  it('partial delivery is not completion; full delivery of non-cancelled units completes', () => {
    const part = deriveOrderStatus({ ...base, items: [unit({ delivered: 3, pkg: { out_for_delivery: 2 } })] });
    expect(part.status).toBe('out_for_delivery');
    expect(part.complete).toBe(false);
    const cancelledRest = deriveOrderStatus({ ...base, items: [unit({ delivered: 3, cancelled: 2 })] });
    expect(cancelledRest.status).toBe('delivered');
    expect(cancelledRest.complete).toBe(true);
    expect(deriveOrderStatus({ ...base, items: [unit({ cancelled: 5 })] }).status).toBe('cancelled');
  });
  it('shipping-only goods skip purchase stages', () => {
    const d = deriveOrderStatus({ ...base, items: [unit({ customerOwned: true, purchasedOrdered: 5 })] });
    expect(d.status).toBe('confirmed');
  });
  it('returned units leave the total', () => {
    const d = deriveOrderStatus({ ...base, items: [unit({ delivered: 4, returned: 1 })] });
    expect(d.total).toBe(4);
    expect(d.status).toBe('delivered');
  });
});
