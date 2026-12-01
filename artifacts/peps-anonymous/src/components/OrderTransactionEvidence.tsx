import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import "./organiser-orders.css";
import { orderTransactionReferences, transactionChain, transactionExplorer, type OrderTransactionReferences } from "@/lib/order-transaction-evidence";

interface Evidence {
  status: "confirmed" | "pending" | "failed" | "unavailable";
  blockTime?: string | null; senderAddress?: string | null; message?: string;
  transfers: Array<{
    sender?: string; senderType?: "wallet" | "token_account";
    recipient?: string; recipientType?: "wallet" | "token_account"; amount?: string; currency?: string;
  }>;
}
/** Fetches the chain record for one transaction; used where the organiser order route does not apply (Admin). */
export type TransactionLookup = (txid: string, chain: "Ethereum" | "Solana", signal: AbortSignal) => Promise<Response>;
function Transaction({ groupBuyId, orderId, txid, label, network, lookup, expanded }: {
  groupBuyId?: string; orderId: string; txid: string; label: string; network?: string | null; lookup?: TransactionLookup; expanded?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const chain = transactionChain(txid, network), explorer = transactionExplorer(txid, network);
  useEffect(() => {
    if (!ref.current) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: "100px" });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const query = useQuery<Evidence>({
    queryKey: [lookup ? "admin-transaction-evidence" : "organiser-transaction-evidence", groupBuyId, orderId, txid],
    queryFn: async ({ signal }) => {
      const response = lookup ? await lookup(txid, chain!, signal) : await fetch(`/api/organiser/group-buys/${encodeURIComponent(groupBuyId ?? "")}/orders/${encodeURIComponent(orderId)}/transaction-details?${new URLSearchParams({ txid })}`, {
        credentials: "include", signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not load blockchain details.");
      return result;
    },
    enabled: !!chain && visible && (!!lookup || !!groupBuyId && !!orderId),
    staleTime: 60_000, gcTime: 0, retry: false, refetchOnWindowFocus: false,
  });
  const evidence = query.data;
  const addressKey = (value: string) => chain === "Ethereum" ? value.toLowerCase() : value;
  const senders = [...new Map((evidence?.transfers ?? []).flatMap(transfer =>
    transfer.sender ? [[`${transfer.senderType}:${addressKey(transfer.sender)}`, transfer] as const] : [])).values()];
  // What was actually moved on-chain in this transaction, and where it went.
  const payments = (evidence?.transfers ?? []).filter(transfer => transfer.recipient && transfer.amount && transfer.currency);
  const timestamp = evidence?.blockTime && !Number.isNaN(new Date(evidence.blockTime).getTime()) ? evidence.blockTime : null;
  const addressLink = (address: string) => chain === "Ethereum"
    ? `https://etherscan.io/address/${encodeURIComponent(address)}` : `https://solscan.io/account/${encodeURIComponent(address)}`;
  const address = (value: string) => <a href={addressLink(value)} target="_blank" rel="noopener noreferrer">{value}</a>;
  const explorerName = chain === "Ethereum" ? "Etherscan" : "Solscan";
  // A plain-language label for references that are not on a supported chain.
  const manualKind = txid.startsWith("fiat:") ? `${txid.slice(5).replace(/_/g, " ")} payment`
    : txid.startsWith("anonpay:") ? "AnonPay payment" : txid === "credits" ? "Store credits" : null;
  const statusTone = evidence?.status === "confirmed" ? "success" : evidence?.status === "failed" ? "danger" : "warning";
  return <div ref={ref} className="oo-tx">
    <div className="oo-tx-head">
      <p>{label}</p>
      {evidence && <span className={`oo-pill oo-pill--${statusTone}`} title="Blockchain status">{evidence.status}</span>}
    </div>
    <div>
      <p className="oo-tx-caption">{manualKind ? "Reference" : "Transaction ID"}</p>
      {explorer ? <a href={explorer} target="_blank" rel="noopener noreferrer" className="oo-tx-hash">{txid}
        <span className="oo-tx-open">Open in {explorerName} ↗</span></a>
        : <p className="oo-tx-hash">{manualKind ?? txid}</p>}
    </div>
    {manualKind && <p className="oo-tx-status">{txid.startsWith("anonpay:")
      ? "AnonPay has not reported an on-chain payout transaction for this payment, so there is no blockchain record to show yet."
      : "Not an on-chain payment, so there is no blockchain record to show."}</p>}
    {!chain && !manualKind && <p className="oo-tx-status">
      {network ? `Blockchain details are only available for Ethereum and Solana payments (recorded network: ${network}).`
        : "Not a recognised Ethereum or Solana transaction ID, so blockchain details are unavailable."}
    </p>}
    {chain && <>
      {(!visible || query.isPending) && <p role="status" className="oo-tx-status">Loading blockchain payment details…</p>}
      {evidence && <dl className="oo-tx-grid">
        <div><dt>Blockchain payment time (UTC)</dt><dd>{timestamp
          ? <time dateTime={timestamp}>{new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" }).format(new Date(timestamp))} UTC</time>
          : "Not available"}</dd></div>
        {senders.map(sender => <div key={`${sender.senderType}:${sender.sender}`}>
          <dt>{sender.senderType === "token_account" ? "Sender token account · owner unavailable" : "Sender wallet"}</dt>
          <dd>{address(sender.sender!)}</dd>
        </div>)}
        {evidence.senderAddress && !senders.some(sender => addressKey(sender.sender!) === addressKey(evidence.senderAddress!)) && <div>
          <dt>{chain === "Solana" ? "Transaction signer / fee payer" : "Transaction sender"}</dt>
          <dd>{address(evidence.senderAddress)}</dd>
        </div>}
        {!senders.length && !evidence.senderAddress && <div><dt>Sender wallet</dt><dd>Not available</dd></div>}
      </dl>}
      {payments.length > 0 && (() => {
        const transfers = <dl className="oo-tx-grid">
          {payments.map((transfer, index) => <div key={`${transfer.recipient}:${transfer.amount}:${index}`} className="oo-tx-transfer">
            <div><dt>Amount sent</dt><dd><strong>{transfer.amount} {transfer.currency}</strong></dd></div>
            <div>
              <dt>{transfer.recipientType === "token_account" ? "Receiving token account" : "Receiving address"}</dt>
              <dd>{address(transfer.recipient!)}</dd>
            </div>
          </div>)}
        </dl>;
        // Admin shows the transfer straight away; organisers open it on demand.
        return expanded ? transfers : <details className="oo-tx-more"><summary>More details</summary>{transfers}</details>;
      })()}
      {(query.error || evidence?.message || evidence?.status === "unavailable") && <p role="alert" className="oo-tx-alert">
        {query.error instanceof Error ? query.error.message : evidence?.message ?? "Blockchain details are temporarily unavailable."}
      </p>}
      {(query.isError || evidence && (!timestamp || evidence.status !== "confirmed")) && <button type="button" className="oo-tx-retry"
        disabled={query.isFetching} onClick={() => void query.refetch()}>{query.isFetching ? "Refreshing…" : "Retry blockchain lookup"}</button>}
    </>}
  </div>;
}
export function OrderTransactionEvidence({ groupBuyId, orderId, order, showEmpty = false, lookup, expanded = false }: {
  groupBuyId?: string; orderId: string; order: OrderTransactionReferences;
  /** Admin pages pass their own lookup; the group buy is then not required. */
  lookup?: TransactionLookup;
  /** Show the amount and receiving address straight away instead of behind "More details". */
  expanded?: boolean;
  /** Say so explicitly when the order has no transaction, instead of rendering nothing. */
  showEmpty?: boolean;
}) {
  if (!groupBuyId && !lookup) return null;
  const rootClass = lookup ? "oo-txs oo-txs--standalone" : "oo-txs";
  const transactions = orderTransactionReferences(order);
  if (!transactions.length) {
    return showEmpty ? <div className={rootClass} aria-label="Payment transaction details">
      <div className="oo-tx"><p className="oo-tx-status">No transaction has been recorded for this order yet, so there are no blockchain details.</p></div>
    </div> : null;
  }
  return <div className={rootClass} aria-label="Payment transaction details">
    {transactions.map(transaction => <Transaction key={`${groupBuyId}:${orderId}:${transaction.txid}`}
      groupBuyId={groupBuyId} orderId={orderId} lookup={lookup} expanded={expanded} {...transaction} />)}
  </div>;
}
