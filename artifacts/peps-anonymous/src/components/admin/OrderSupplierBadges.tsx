import React from "react";
export function OrderSupplierBadges({ labels = [], colors }: {
  labels?: string[];
  /** Optional colour per supplier; shown as a dot so the chip matches the order's colour strip. */
  colors?: Map<string, string>;
}) {
  return <span className="inline-flex flex-wrap items-center gap-1" aria-label="Order suppliers">
    {[...new Set(labels)].map(label => <span key={label} title={`Supplier: ${label}`}
      className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 border border-indigo-200 whitespace-nowrap">
      {colors?.get(label) && <i aria-hidden className="mr-1 inline-block h-2 w-2 rounded-full align-middle" style={{ background: colors.get(label) }} />}
      {label}
    </span>)}
  </span>;
}
