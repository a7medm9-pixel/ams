/**
 * The commission is a share of the PROFIT (sale − the purchase price the employee recorded), never of the sale. A purchase price that is
 * almost nothing next to the sale (a wrong currency, a wrong exchange rate, «1,200» read as 1.2) quietly turns it into a share of the sale,
 * so such a price is always pointed out.
 */
export const LOW_PURCHASE_SHARE = 0.2;
export const purchaseTooLow = (sell: number, purchase: number): boolean => sell > 0 && purchase >= 0 && purchase < sell * LOW_PURCHASE_SHARE;
