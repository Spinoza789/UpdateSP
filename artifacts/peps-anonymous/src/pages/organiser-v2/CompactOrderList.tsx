import { OrderReference } from "@/components/OrderReference";
import { ManagedTelegramUsername } from "@/components/ManagedTelegramUsername";
import { OnwardPaymentReadonly } from "@/components/onward-delivery/OnwardPayments";
import { OnwardDeliveryReadonly } from "@/components/onward-delivery/OnwardDelivery";
import { useState } from "react";
import { ChevronRight, Copy, Edit2 } from "lucide-react";
import type { ReactNode } from "react";
import "@/components/organiser-orders.css";
import { fmtOrderMoney } from "./data";
import type { OrganiserOrder } from "./domain/order";
import { AtlasStatusBadge } from "./AtlasUi";
import { GbMultipleOrderBadge } from "@/components/GbMultipleOrders";
import { isMultipleGbOrder } from "@/lib/gb-multiple-orders";
import { OrderTransactionEvidence } from "@/components/OrderTransactionEvidence";

// ─── Status helpers ───────────────────────────────────────────────────────────

const STATUS_LABELS: Record<string, string> = {
  pending: "Pending Payment",
  paid: "Paid",
  processing: "Processing",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
  dispatched: "Dispatched",
};

type Tone = "neutral" | "info" | "success" | "warning" | "danger" | "navy";

function statusTone(status: string): Tone {
  if (status === "pending") return "warning";
  if (status === "cancelled") return "danger";
  if (status === "dispatched") return "navy";
  return "success";
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function orderQuantity(order: OrganiserOrder): number {
  return order.products.reduce((sum, product) => sum + product.quantity, 0);
}

function fmt(iso: string, withTime = false): string {
  if (!iso || Number.isNaN(new Date(iso).getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  }).format(new Date(iso));
}

function OrderDate({ value }: { value?: string }) {
  if (!value || fmt(value) === "—") return <>—</>;
  return <time dateTime={value} title={fmt(value, true)}>{fmt(value)}</time>;
}

function PaymentPill({ status }: { status?: string }) {
  if (status === "confirmed") return <AtlasStatusBadge tone="success" dot={false}>Paid</AtlasStatusBadge>;
  if (status === "test_confirmed") return <AtlasStatusBadge tone="warning" dot={false}>Test paid</AtlasStatusBadge>;
  if (status === "refunded") return <AtlasStatusBadge tone="neutral" dot={false}>Refunded</AtlasStatusBadge>;
  return <AtlasStatusBadge tone="warning" dot={false}>Unpaid</AtlasStatusBadge>;
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  batchLabels?: Record<string, string>;
  orders: readonly OrganiserOrder[];
  selected?: readonly string[];
  onSelectionChange?: (ids: string[]) => void;
  /** Opens the edit modal for an order */
  onEditOrder?: (order: OrganiserOrder) => void;
  /** Adds an order to the bulk-selection set and collapses the row */
  onSelectOrder?: (orderId: string) => void;
  /** Copies a string to clipboard (e.g. payment TXID) */
  onCopyToClipboard?: (text: string) => void;
  /** Opens the payment proof screenshot lightbox */
  onViewProofImage?: (url: string) => void;
  /** Auto-expand a specific order on first render (deep-link support) */
  initialExpandedId?: string;
  empty?: ReactNode;
  /** Group buy id — enables read-only onward delivery estimate in expanded rows */
  gbId?: string;
}

// ─── Component ───────────────────────────────────────────────────────────────

export default function CompactOrderList({
  orders,
  selected = [],
  onSelectionChange,
  onEditOrder,
  onSelectOrder,
  onCopyToClipboard,
  onViewProofImage,
  initialExpandedId,
  empty,
  gbId,
  batchLabels,
}: Props) {
  const [expandedId, setExpandedId] = useState<string | null>(initialExpandedId ?? null);

  if (!orders.length) return <>{empty ?? null}</>;

  const selectedSet = new Set(selected);
  const allSelected = orders.every(order => selectedSet.has(order.id));
  const toggleAll = () => onSelectionChange?.(allSelected ? [] : orders.map(order => order.id));
  const toggleOne = (orderId: string) => onSelectionChange?.(
    selectedSet.has(orderId)
      ? selected.filter(id => id !== orderId)
      : [...selected, orderId],
  );
  const toggleExpand = (orderId: string) =>
    setExpandedId(prev => (prev === orderId ? null : orderId));

  return (
    <div className="orders-compact-list" data-selectable={onSelectionChange ? true : undefined}>
      {/* Column header row */}
      <div className="orders-compact-header">
        {onSelectionChange ? (
          <label className="orders-compact-select-all">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={toggleAll}
              aria-label="Select all orders"
            />
          </label>
        ) : null}
        <span>User name</span>
        <span>QTY</span>
        <span>Total</span>
        <span>Payment</span>
        <span>Order date</span>
        <span>Payment date</span>
        <span />
      </div>

      {orders.map(order => {
        const isExpanded = expandedId === order.id;
        const owes = (order.amountDue ?? 0) > 0 && !["confirmed", "waived"].includes(order.balancePaymentStatus ?? "");
        // The API reports wallet payments as "manual"; call them what they are when a hash is recorded.
        const methodLabel = order.paymentMethod === "Manual" && (order.paymentTxHash || order.testPaymentTxHash) ? "Crypto" : order.paymentMethod;
        return (
          <div
            className={`orders-compact-row${isMultipleGbOrder(order) ? " gb-multiple-order-row" : ""}`}
            data-order-id={order.id}
            data-tone={order.status === "cancelled" || order.paymentStatus === "refunded" ? "closed"
              : !["confirmed", "test_confirmed"].includes(order.paymentStatus ?? "") ? "unpaid"
              : owes || order.paymentStatus === "test_confirmed" ? "owing"
              : isMultipleGbOrder(order) ? "multiple" : "paid"}
            data-selected={selectedSet.has(order.id) || undefined}
            data-expanded={isExpanded || undefined}
            key={order.id}
          >
            {/* Per-row checkbox — click does not toggle the accordion */}
            {onSelectionChange ? (
              <label
                className="orders-compact-select"
                onClick={event => event.stopPropagation()}
              >
                <input
                  type="checkbox"
                  checked={selectedSet.has(order.id)}
                  onChange={() => toggleOne(order.id)}
                  aria-label={`Select order ${order.code ?? order.id}`}
                />
              </label>
            ) : null}

            {/* Compact summary row — click toggles the accordion */}
            <button
              type="button"
              className="orders-compact-summary"
              onClick={() => toggleExpand(order.id)}
              aria-expanded={isExpanded}
              aria-label={`${isExpanded ? "Collapse" : "Expand"} order for @${order.memberUsername}`}
            >
              <span className="orders-compact-cell orders-compact-user" data-label="User name">
                <strong>@{order.memberUsername}</strong>
                <small><OrderReference order={order} /></small>
                <GbMultipleOrderBadge order={order} />
                {batchLabels?.[order.id] && <small style={{ color: "var(--t-blue, #2D6BCC)" }}>{batchLabels[order.id]}</small>}
              </span>
              <span className="orders-compact-cell" data-label="QTY">
                <strong>{orderQuantity(order)}</strong>
              </span>
              <span className="orders-compact-cell orders-compact-total" data-label="Total">
                <strong>{fmtOrderMoney(order.total, order.currency)}</strong>
              </span>
              <span className="orders-compact-cell" data-label="Payment">
                <PaymentPill status={order.paymentStatus} />
                {owes ? <small className="orders-compact-owes">Owes {fmtOrderMoney(order.amountDue ?? 0, order.currency)}</small> : null}
              </span>
              <span className="orders-compact-cell" data-label="Order date">
                <OrderDate value={order.createdAt} />
              </span>
              <span className="orders-compact-cell" data-label="Payment date">
                <OrderDate value={order.paidAt} />
              </span>
              <ChevronRight aria-hidden="true" className="orders-compact-chevron" />
            </button>

            {/* Inline accordion — full order details */}
            {isExpanded ? (
              <div className="orders-compact-detail">
                {gbId ? <OnwardDeliveryReadonly source={{ kind: "manager", scope: "organiser", gbId, orderId: order.id }} /> : null}
                {gbId ? <OnwardPaymentReadonly source={{ kind: "organiser", gbId, orderId: order.id }} /> : null}
                {/* Status + method strip */}
                <div className="orders-compact-detail-top">
                  <AtlasStatusBadge tone={statusTone(order.status)}>
                    {STATUS_LABELS[order.status] ?? order.status}
                  </AtlasStatusBadge>
                  <span className="orders-compact-detail-meta">
                    <OrderReference order={order} /> · {methodLabel} · {order.country}
                  </span>
                </div>

                {/* Items on the left; payment (with blockchain details) and customer on the right */}
                <div className="oo-detail orders-compact-detail-sections">
                  <div className="oo-col">
                    <section className="oo-section oo-section--items orders-compact-detail-section" aria-label="Items">
                      <h3 className="oo-section-title">Items <small>{orderQuantity(order)} item{orderQuantity(order) === 1 ? "" : "s"}</small></h3>
                      <div className="oo-lines">
                        {order.products.map(product => (
                          <div key={product.id ?? product.name} className={`oo-line${product.isOos ? " is-oos" : ""}`}>
                            <span className="oo-qty">{product.quantity}×</span>
                            <span className="oo-line-name">
                              {product.name}
                              {product.isOos ? <span className="oo-pill oo-pill--danger oo-pill--plain" style={{ marginLeft: 6 }}>Out of stock</span> : null}
                            </span>
                            <span className="oo-line-total">{fmtOrderMoney(product.price * product.quantity, order.currency)}</span>
                          </div>
                        ))}
                      </div>
                      <div className="oo-sums">
                        <div className="oo-sum oo-sum--total"><span>Total</span><span>{fmtOrderMoney(order.total, order.currency)}</span></div>
                        {owes ? (
                          <div className="oo-sum oo-sum--due"><span>Outstanding balance</span><span>{fmtOrderMoney(order.amountDue ?? 0, order.currency)}</span></div>
                        ) : null}
                      </div>
                    </section>

                    <section className="oo-section oo-section--customer orders-compact-detail-section" aria-label="Customer and delivery">
                      <h3 className="oo-section-title">Customer &amp; delivery</h3>
                      <dl className="oo-kv">
                        <div><dt>Account</dt><dd>@{order.memberUsername}</dd></div>
                        <div><dt>Telegram</dt><dd><ManagedTelegramUsername scope="organiser" id={gbId} username={order.memberUsername} /></dd></div>
                        <div><dt>Country</dt><dd>{order.country}</dd></div>
                        <div><dt>Shipping</dt><dd>{order.shippingOption}</dd></div>
                        <div><dt>Tracking</dt><dd>{order.trackingNumber ?? "Not assigned"}</dd></div>
                        <div><dt>Ordered</dt><dd>{fmt(order.createdAt, true)}</dd></div>
                      </dl>
                    </section>

                    {(order.internalNotes || order.flagged) ? (
                      <section className="oo-section oo-section--notes orders-compact-detail-section" aria-label="Notes">
                        <h3 className="oo-section-title">Notes</h3>
                        {order.flagged ? <p className="oo-note"><b>Flag</b>{order.flagged.note}</p> : null}
                        {order.internalNotes ? <p className="oo-note"><b>Internal</b>{order.internalNotes}</p> : null}
                      </section>
                    ) : null}
                  </div>

                  <div className="oo-col">
                    <section className="oo-section oo-section--payment orders-compact-detail-section" aria-label="Payment">
                      <h3 className="oo-section-title">Payment <PaymentPill status={order.paymentStatus} /></h3>
                      <dl className="oo-kv">
                        <div><dt>Method</dt><dd>{methodLabel}</dd></div>
                        <div><dt>Paid</dt><dd>{order.paidAt ? fmt(order.paidAt, true) : "Not recorded"}</dd></div>
                        <div>
                          <dt>Proof</dt>
                          <dd>
                            {order.paymentProof
                              ? order.paymentProof.type === "txid"
                                ? "Transaction ID"
                                : "Screenshot"
                              : "Not provided"}
                          </dd>
                        </div>
                      </dl>
                      {owes ? (
                        <div className="oo-callout"><span>Owes {fmtOrderMoney(order.amountDue ?? 0, order.currency)}{order.balancePaymentStatus === "pending_confirmation" ? " · payment submitted" : ""}</span></div>
                      ) : null}
                      {order.paymentProof ? (
                        order.paymentProof.type === "txid" ? (
                          <button
                            type="button"
                            className="atlas-drawer-inline-action"
                            onClick={() => onCopyToClipboard?.(order.paymentProof!.value)}
                          >
                            <Copy aria-hidden="true" />
                            Copy {order.paymentProof.value.slice(0, 10)}…{order.paymentProof.value.slice(-6)}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="atlas-drawer-inline-action"
                            onClick={() => onViewProofImage?.(order.paymentProof!.value)}
                          >
                            View screenshot
                          </button>
                        )
                      ) : null}
                      <h4 className="oo-filter-label" style={{ margin: "4px 0 0" }}>Blockchain details</h4>
                      <OrderTransactionEvidence groupBuyId={gbId} orderId={order.id} order={order} showEmpty />
                    </section>
                  </div>
                </div>

                {/* Actions */}
                {(onEditOrder || onSelectOrder) ? (
                  <div className="orders-compact-detail-actions">
                    {onEditOrder ? (
                      <button
                        type="button"
                        className="orders-compact-detail-action-secondary"
                        onClick={() => onEditOrder(order)}
                      >
                        <Edit2 aria-hidden="true" /> Edit order
                      </button>
                    ) : null}
                    {onSelectOrder ? (
                      <button
                        type="button"
                        className="orders-compact-detail-action-primary"
                        onClick={() => { onSelectOrder(order.id); setExpandedId(null); }}
                      >
                        Select order
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
