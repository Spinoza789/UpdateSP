export const EU_BATCH_COUNTRIES = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(" ");
export type SupplierScope = "admin" | "organiser";
export interface BatchRegion { id: string; name: string; countries: string[]; targetKits: number; hardLimitKits?: number | null; autoPrepare?: boolean }
export interface BatchConfig { enabled: boolean; telegramAlerts: boolean; showToMembers?: boolean; regions: BatchRegion[] }
export interface BatchItem { productId: string; productName: string; quantity: number; unitPrice: string; lineTotal: string }
export interface BatchOrder { id: string; code: string; username: string; country: string; kits: number; paidAt: string | null; orderingAt: string; historicalReviewed: boolean; items: BatchItem[]; /** grandTotal, creditsApplied, amountDue, productSubtotal, vendorShipping, currency, groupBuyId */ money?: string[]; fullOrder?: BatchOrder; allocationRootBatchId?: string }
export interface BatchCorrectionNote {
  direction: "in" | "out"; reference: string; kits: number; orderCodes: string[];
  reason: string; createdAt: string; actor: string;
  undoneAt?: string; undoneBy?: string; undoReason?: string;
}
export interface BatchProposal { region: BatchRegion; token: string; orders: BatchOrder[]; kits: number; queuedKits: number; remainingKits: number; ready: boolean; readyAt: string | null; limitBlocked?: boolean; fullBatchOnly?: boolean; openBatchNumber?: number; oversizedOrder?: boolean; products: {productId: string; productName: string; quantity: number}[]; allQueued?: BatchProposal; corrections?: BatchCorrectionNote[]; refundRemovals?: { refundId: string; orderCode: string; kits: number }[] }
export interface AddedBatchQuantity { orderId: string; productId: string; productName: string; quantity: number }
export interface SupplierMoveUndo { eventId: string; targetReference: string; expectedTargetToken: string; kits: number; orderCodes: string[] }
export interface LateBatchOrder { orderId: string; kits: number; addedAt: string }
export interface SupplierBatch {
  stockSwaps?: { orderId: string; code: string; actor: string; createdAt: string; currency: string; difference: number; refundDue: number }[];
}
export interface SupplierBatch { id: string; reference: string; state: "prepared" | "ordered" | "released"; completion?: { id: string; completed: boolean; at: string; actor: string } | null; wholesaleOrder?: { id: string; code: string; username: string } | null; createdAt: string; createdBy: string; orderedAt: string | null; releasedAt: string | null; releaseReason: string | null; snapshot: BatchProposal; additions?: AddedBatchQuantity[]; lateOrders?: LateBatchOrder[]; undoMoves?: SupplierMoveUndo[]; exceptions: {orderId: string; code: string; reason: string}[] }
export interface SupplierData {
  groupBuy: {id: string; name: string; wholesaleConversionAvailable?: boolean}; config: BatchConfig; version: number; checkedAt: string | null;
  proposals: BatchProposal[]; batches: SupplierBatch[];
  review: {id: string; code: string; username: string; country: string; reason: string; canReviewHistorical: boolean}[];
  events: {id: string; kind: string; createdAt: string; telegram: string; lastError: string | null; detail: any}[];
}
export interface BatchRefreshSummary { kits: number; orderCount: number; products: {productId: string; productName: string; quantity: number}[] }
export interface BatchRefreshPreview {
  batchId: string; reference: string; expectedBatchToken: string; token: string; canConfirm: boolean; currency: string;
  blockers: {orderId: string | null; code: string | null; reason: string}[];
  changes: {orderId: string; code: string; before: BatchOrder; after: BatchOrder | null}[];
  before: BatchRefreshSummary; after: BatchRefreshSummary | null;
}
export const supplierKey = (scope: SupplierScope, id: string) => ["supplier-batches", scope, id] as const;
export const supplierUrl = (scope: SupplierScope, id: string) => `/api/${scope}/group-buys/${encodeURIComponent(id)}/supplier-batches`;
export async function supplierRequest<T = SupplierData>(scope: SupplierScope, id: string, suffix = "", body?: unknown, method = "POST", headers?: Record<string, string>): Promise<T> {
  const res = await fetch(supplierUrl(scope, id) + suffix, {
    credentials: "include", method: body === undefined ? "GET" : method,
    headers: { ...(body === undefined ? {} : {"Content-Type": "application/json"}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error ?? "Could not complete supplier batch request."), {status: res.status});
  return data;
}
export async function downloadSupplierCsv(scope: SupplierScope, id: string, batchId: string, headers?: Record<string, string>) {
  const res = await fetch(`${supplierUrl(scope, id)}/${encodeURIComponent(batchId)}/export`, { credentials: "include", headers });
  if (!res.ok) { const e = await res.json(); throw new Error(e.error ?? "Export is unavailable."); }
  const url = URL.createObjectURL(await res.blob()); const a = document.createElement("a");
  a.href = url; a.download = `supplier-batch-${batchId}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function downloadSupplierTxt(id: string, selection: { batchId: string } | { orderIds: string[] }, headers?: Record<string, string>) {
  const suffix = "batchId" in selection ? `/${encodeURIComponent(selection.batchId)}/export-txt` : "/direct-export-txt";
  const res = await fetch(supplierUrl("admin", id) + suffix, { credentials: "include",
    headers: { ...headers, ...("orderIds" in selection ? { "Content-Type": "application/json" } : {}) },
    ...("orderIds" in selection ? { method: "POST", body: JSON.stringify(selection) } : {}),
  });
  if (!res.ok) { const data = await res.json(); throw new Error(data.error ?? "Supplier TXT is unavailable."); }
  const url = URL.createObjectURL(await res.blob()); const a = document.createElement("a");
  a.href = url; a.download = "batchId" in selection ? `supplier-batch-${selection.batchId}.txt` : `supplier-direct-orders-${id}.txt`;
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
