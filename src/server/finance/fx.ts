import { offPeg, PEGGED } from '@/lib/exchange';
import { D } from '@/lib/money';
import { assertCan, audit, inTx, reader, type Ctx } from '../ctx';
import type { Queryable } from '../db';
import { badRequest, unprocessable } from '../errors';
import { getSetting } from '../settings';

/** Current rate per currency (units per 1 USD). USD is implicit. */
export async function currentRates(q: Queryable, at: Date = new Date()): Promise<Record<string, string>> {
  const rows = (
    await q.query<{ currency: string; rate: string }>(
      `SELECT DISTINCT ON (currency) currency, rate::text AS rate FROM fx_rates WHERE effective_at <= $1 ORDER BY currency, effective_at DESC, created_at DESC`,
      [at],
    )
  ).rows;
  return Object.fromEntries(rows.map((r) => [r.currency, r.rate]));
}

export async function listFxRates(ctx: Ctx, currency?: string) {
  if (!ctx.actor) throw unprocessable('AUTH', 'يلزم تسجيل الدخول');
  return (
    await reader(ctx).query(
      `SELECT f.id, f.currency, f.rate::text AS rate, f.effective_at, f.source, f.note, u.full_name AS created_by_name
         FROM fx_rates f LEFT JOIN users u ON u.id = f.created_by
        WHERE ($1::text IS NULL OR f.currency = $1) ORDER BY f.effective_at DESC, f.created_at DESC LIMIT 200`,
      [currency ?? null],
    )
  ).rows;
}

/**
 * Adds a new rate (history is never edited). Orders, payments, purchases and expenses LOCK the rate in force when
 * they are created, so a new rate never rewrites past figures. A change above 25%, or a rate away from an official fixed one (the dirham),
 * needs an explicit confirmation.
 */
export async function setFxRate(ctx: Ctx, input: { currency: string; rate: string | number; effectiveAt?: Date; source?: string; note?: string; confirmLargeChange?: boolean }) {
  assertCan(ctx, 'fx.manage');
  const currency = input.currency.trim().toUpperCase();
  if (currency === 'USD') throw badRequest('USD_FIXED', 'الدولار هو العملة المرجعية وسعره 1 دائماً');
  const rate = D(input.rate);
  if (rate.isNaN() || rate.lte(0)) throw badRequest('INVALID_FX', 'سعر الصرف يجب أن يكون أكبر من صفر');
  if (!(await getSetting<string[]>(reader(ctx), 'finance.currencies')).includes(currency)) throw badRequest('CURRENCY_DISABLED', `العملة ${currency} غير مفعّلة. فعّلها من الإعدادات أولاً.`);
  if (offPeg(currency, rate.toNumber()) && !input.confirmLargeChange) {
    throw unprocessable('LARGE_FX_CHANGE', `سعر ${currency} ثابت تقريباً: كل دولار يساوي ${PEGGED[currency]}، والرقم المكتوب ${rate.toString()}. اكتب كم ${currency} يساوي الدولار الواحد، لا سعره بالليرة. أكّد فقط إن كنت متأكداً.`, { previous: String(PEGGED[currency]) });
  }
  return inTx(ctx, async (tx, c) => {
    const last = (await tx.query<{ rate: string }>('SELECT rate::text AS rate FROM fx_rates WHERE currency = $1 ORDER BY effective_at DESC, created_at DESC LIMIT 1', [currency])).rows[0];
    if (last) {
      const change = rate.minus(D(last.rate)).abs().div(D(last.rate));
      if (change.gt(0.25) && !input.confirmLargeChange) {
        throw unprocessable('LARGE_FX_CHANGE', `التغيّر ${change.times(100).toFixed(1)}% عن السعر السابق (${last.rate}). أكّد إن كان صحيحاً.`, { previous: last.rate });
      }
    }
    const r = await tx.query<{ id: string }>(
      'INSERT INTO fx_rates(currency, rate, effective_at, source, note, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [currency, rate.toString(), input.effectiveAt ?? c.now(), input.source ?? null, input.note ?? null, c.actor!.id],
    );
    await audit(c, { action: 'fx.set', entityType: 'fx_rates', entityId: r.rows[0].id, after: { currency, rate: rate.toString() } });
    return { id: r.rows[0].id };
  });
}
