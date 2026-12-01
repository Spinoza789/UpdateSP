import { calculateGroupKitFees } from "./group-buy-kit-fees";
import { resolveGroupBuyAdminFee } from "./group-buy-admin-fee";
import { fingerprint, SupplierBatchError } from "./supplier-batches-model";
import { refreshedOrderSnapshot } from "./supplier-batch-refresh-model";
import { wholeSnapshot } from "./supplier-batch-additions";

const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const amount = (v: number) => (v / 100).toFixed(2);

/** Replaces member goods, not supplier purchases. All prices come from the server. */
export function planStockSwap(order: any, existing: any[], input: any, catalogue: any[], group: any, protectedIds: string[]) {
  if (order.deletedAt || order.dispatchConfirmedAt || !["Submitted", "Processing"].includes(order.status)
    || order.paymentStatus !== "confirmed" || cents(order.amountDue) !== 0
    || ["verifying", "pending_confirmation"].includes(order.balancePaymentStatus)) {
    throw new SupplierBatchError("Stock swaps require an undispatched, fully paid order with no outstanding payment verification.");
  }
  // Coupon repricing needs a separate, reviewed discount calculation.
  if (cents(order.couponDiscount) > 0) throw new SupplierBatchError("An order with a coupon discount needs Admin review before a stock swap.");
  if (!Array.isArray(input) || !input.length || input.length > 200) throw new SupplierBatchError("Choose the products to swap.", 400);
  const lines = existing.map(line => ({ ...line }));
  const seen = new Set<string>();
  for (const request of input) {
    if (!request || request.custom || (!request.id && !request.productId)) {
      throw new SupplierBatchError("Stock swaps must use catalogue products.", 400);
    }
    const quantity = Number(request.quantity);
    if (!Number.isFinite(quantity) || quantity < 0 || quantity > 10000 || quantity * 2 % 1) {
      throw new SupplierBatchError("Enter a valid whole or half-kit quantity.", 400);
    }
    const key = request.id ? `line:${request.id}` : `product:${request.productId}`;
    if (seen.has(key)) throw new SupplierBatchError("Select each product line once.", 400);
    seen.add(key);
    if (request.id) {
      const line = lines.find(line => line.id === request.id);
      if (!line) throw new SupplierBatchError("A selected line does not belong to this order.", 400);
      if (request.productId && request.productId !== line.productId) throw new SupplierBatchError("Remove the old line and add the replacement catalogue product.", 400);
      if (quantity !== Number(line.quantity) && protectedIds.includes(line.id)) {
        throw new SupplierBatchError("Reserved half-kit claims cannot be changed by a stock swap.");
      }
      if (quantity !== Number(line.quantity)) {
        line.quantity = String(quantity);
        line.lineTotal = amount(Math.round(quantity * cents(line.unitPrice)));
      }
    } else {
      const product = catalogue.find(p => p.productId === request.productId && p.groupActive !== false && p.productActive !== false);
      if (!product) throw new SupplierBatchError("A replacement product is not available in this group buy.", 400);
      if (quantity === 0) continue;
      if (lines.some(line => line.productId === product.productId && Number(line.quantity) > 0)) {
        throw new SupplierBatchError("Change the quantity on the existing product line instead of adding it twice.", 400);
      }
      lines.push({ id: `swap:${product.productId}`, productId: product.productId, productName: product.productName,
        quantity: String(quantity), unitPrice: amount(cents(product.priceOverride ?? product.price)),
        lineTotal: amount(Math.round(quantity * cents(product.priceOverride ?? product.price))), isOos: false });
    }
  }
  const next = lines.filter(line => Number(line.quantity) > 0);
  const quantities = (items: any[]) => {
    const sums = new Map<string, number>();
    for (const item of items) sums.set(item.productId, (sums.get(item.productId) ?? 0) + Number(item.quantity));
    return sums;
  };
  const before = quantities(existing), after = quantities(next);
  const products = new Set([...before.keys(), ...after.keys()]);
  if (![...products].some(id => (after.get(id) ?? 0) < (before.get(id) ?? 0))
    || ![...products].some(id => (after.get(id) ?? 0) > (before.get(id) ?? 0))) {
    throw new SupplierBatchError("A stock swap must drop a product quantity and add a replacement product.", 400);
  }
  const subtotal = next.reduce((sum, line) => sum + cents(line.lineTotal), 0);
  const subtotalDelta = subtotal - cents(order.productSubtotal);
  // Apply only the fee difference, preserving historical charges and country exemptions.
  const kitFeeDelta = cents(calculateGroupKitFees(next, catalogue)) - cents(calculateGroupKitFees(existing, catalogue));
  const kitFees = Math.max(0, cents(order.kitFees) + kitFeeDelta);
  const resolvedFee = (productSubtotal: number) => cents(resolveGroupBuyAdminFee({
    enabled: group.adminFeeEnabled, feeType: group.adminFeeType, baseAmount: group.adminFeeAmount,
    label: group.adminFeeLabel, countryOverrides: group.adminFeeCountries,
    shippingCountry: order.shippingCountry, productSubtotal: productSubtotal / 100,
  }).amount);
  const adminFee = cents(order.adminFee) > 0 && group.adminFeeType === "percent"
    ? Math.max(0, cents(order.adminFee) + resolvedFee(subtotal) - resolvedFee(cents(order.productSubtotal)))
    : cents(order.adminFee);
  const delta = subtotalDelta + kitFees - cents(order.kitFees) + adminFee - cents(order.adminFee);
  const total = cents(order.grandTotal) + delta;
  if (total < 0 || total > 9_999_999_999 || subtotal > 9_999_999_999 || !Number.isSafeInteger(total)
    || next.some(line => !Number.isFinite(Number(line.unitPrice)) || Number(line.unitPrice) < 0)) {
    throw new SupplierBatchError("The replacement produces an invalid order total.", 400);
  }
  return {
    lines: next, difference: delta / 100, refundDue: Math.max(0, -delta) / 100,
    patch: {
      productSubtotal: amount(subtotal), grandTotal: amount(total), kitFees: amount(kitFees),
      adminFee: amount(adminFee), amountDue: amount(Math.max(0, delta)),
      ...(delta > 0 ? { balancePaymentStatus: "unpaid", balanceCryptoQuote: null, balanceTxHash: null,
        balanceConfirmedAt: null, balanceScreenshot: null } : {}),
    },
  };
}

/** Only acknowledge the exact reviewed goods/money change, never unrelated later edits. */
export function acknowledgedStockSwap(batch: any, order: any, events: any[]): boolean {
  if (!order) return false;
  const old = batch.snapshot.orders.find((o: any) => o.id === order.id);
  if (!old) return false;
  const event = [...events].reverse().find(e => e.kind === "stock_swap" && e.detail.batchId === batch.id
    && e.detail.orderId === order.id && e.detail.supplierOrderHash === fingerprint(wholeSnapshot(old)));
  if (!event?.detail.after) return false;
  const expected = event.detail.after;
  const actual = refreshedOrderSnapshot(order, expected);
  const due = Number(actual.money[2]), reviewedDue = Number(expected.money[2]);
  if (!Number.isFinite(due) || due < 0 || due > reviewedDue) return false;
  actual.money[2] = expected.money[2]; // Later settlement is not a new supplier purchase.
  return fingerprint(actual) === fingerprint(expected);
}
