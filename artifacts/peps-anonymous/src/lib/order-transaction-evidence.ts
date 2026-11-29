export interface OrderTransactionReferences {
  paymentTxHash?: string | null; paymentTxHashes?: string[] | null;
  testPaymentTxHash?: string | null; balanceTxHash?: string | null;
  paymentCryptoNetwork?: string | null;
  balanceCryptoNetwork?: string | null;
}
// Recorded network labels vary ("ERC-20", "ERC-20 (Ethereum)", "Ethereum (ERC20)"),
// so compare letters and digits only. Unrecognised labels (other EVM chains,
// Tron, …) stay unsupported: a look-alike hash must not be looked up on Ethereum.
const ETHEREUM_NETWORKS = new Set(["eth", "ethereum", "erc20", "ethereummainnet", "etherc20", "erc20eth", "ethereumerc20", "erc20ethereum"]);
const SOLANA_NETWORKS = new Set(["sol", "solana", "spl", "solanamainnet", "solanaspl", "splsolana", "solspl"]);
export function transactionNetworkFamily(hint?: string | null): "Ethereum" | "Solana" | "unsupported" | null {
  const network = hint?.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!network) return null;
  return ETHEREUM_NETWORKS.has(network) ? "Ethereum" : SOLANA_NETWORKS.has(network) ? "Solana" : "unsupported";
}
export function transactionChain(txid: string, hint?: string | null): "Ethereum" | "Solana" | null {
  const family = transactionNetworkFamily(hint);
  if (family === "unsupported") return null;
  if (/^0x[0-9a-f]{64}$/i.test(txid)) return family === "Solana" ? null : "Ethereum";
  if (/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(txid)) return family === "Ethereum" ? null : "Solana";
  return null;
}
export function transactionExplorer(txid: string, hint?: string | null) {
  const chain = transactionChain(txid, hint);
  return chain === "Ethereum" ? `https://etherscan.io/tx/${encodeURIComponent(txid)}`
    : chain === "Solana" ? `https://solscan.io/tx/${encodeURIComponent(txid)}` : null;
}
export function anonPayPayoutHash(reference: string): string | null {
  if (!reference.startsWith("anonpay:")) return null;
  const hash = reference.slice(reference.indexOf("|") + 1).trim();
  return reference.includes("|") && hash ? hash : null;
}
export function orderTransactionReferences(order: OrderTransactionReferences) {
  const candidates = [
    { label: "Test payment", txid: order.testPaymentTxHash, network: order.paymentCryptoNetwork },
    { label: "Payment", txid: order.paymentTxHash, network: order.paymentCryptoNetwork },
    ...(order.paymentTxHashes ?? []).map((txid, index) => ({ label: `Payment ${index + 1}`, txid, network: order.paymentCryptoNetwork })),
    { label: "Balance payment", txid: order.balanceTxHash, network: order.balanceCryptoNetwork },
  ];
  const seen = new Set<string>();
  return candidates.flatMap(candidate => {
    const raw = typeof candidate.txid === "string" ? candidate.txid.trim() : "";
    // A settled AnonPay payment is stored as "anonpay:<session>|<payout hash>":
    // the payout hash is the real on-chain transfer to the organiser's wallet.
    const payout = anonPayPayoutHash(raw);
    const txid = payout ?? raw;
    if (payout) candidate = { ...candidate, label: `${candidate.label} · AnonPay payout` };
    const key = txid.startsWith("0x") || txid.startsWith("0X") ? txid.toLowerCase() : txid;
    if (!txid || seen.has(key)) return [];
    seen.add(key);
    return [{ ...candidate, txid }];
  });
}
