import { useId, useMemo, useRef, useState } from "react";
import { Plus, Search } from "lucide-react";

export interface PickerProduct { id: string; name: string; mgSize?: string | null; price: number }

const label = (product: PickerProduct) => `${product.name}${product.mgSize ? ` — ${product.mgSize}` : ""}`;
/** Alphabetical, treating numbers as numbers so "10mg" sorts after "5mg". */
export function sortPickerProducts<T extends PickerProduct>(products: readonly T[]): T[] {
  return [...products].sort((a, b) => label(a).localeCompare(label(b), undefined, { numeric: true, sensitivity: "base" }));
}
/** Every word typed must appear somewhere in the product's name or size. */
export function filterPickerProducts<T extends PickerProduct>(products: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? products.filter(product => words.every(word => label(product).toLowerCase().includes(word))) : [...products];
}
/** A custom price as typed: positive or zero, at most two decimals. */
export function parseCustomPrice(text: string): number | null {
  const value = text.trim();
  return /^\d+(\.\d{1,2})?$/.test(value) && Number(value) <= 100000 ? Number(value) : null;
}

/**
 * Adds a product to an order: search this group buy's products (alphabetical),
 * or type something that is not on the list and add it as a custom item with its own price.
 */
export function OrderProductPicker({ products, currency, loading = false, onAdd, onAddCustom }: {
  products: readonly PickerProduct[];
  currency: string;
  loading?: boolean;
  onAdd: (productId: string) => void;
  onAddCustom: (item: { name: string; unitPrice: number }) => void;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [custom, setCustom] = useState<{ name: string; price: string } | null>(null);
  const sorted = useMemo(() => sortPickerProducts(products), [products]);
  const matches = useMemo(() => filterPickerProducts(sorted, query), [sorted, query]);
  const typed = query.trim();
  const exact = typed && sorted.some(product => label(product).toLowerCase() === typed.toLowerCase());
  // The custom row is always the last option, so anything not sold in this group buy can still be added.
  const optionCount = matches.length + 1;
  const customPrice = custom ? parseCustomPrice(custom.price) : null;

  const choose = (index: number) => {
    if (index < matches.length) {
      onAdd(matches[index].id);
      setQuery(""); setOpen(false); setActive(0);
      inputRef.current?.focus();
    } else {
      setCustom({ name: typed, price: "" });
      setOpen(false);
    }
  };
  const addCustom = () => {
    if (!custom || !custom.name.trim() || customPrice === null) return;
    onAddCustom({ name: custom.name.trim().slice(0, 200), unitPrice: customPrice });
    setCustom(null); setQuery(""); setActive(0);
    inputRef.current?.focus();
  };

  if (custom) {
    return (
      <div className="oo-picker-custom" role="group" aria-label="Add a custom item">
        <p className="oo-picker-custom-title">Custom item <span>Not one of this group buy's products</span></p>
        <div className="oo-picker-custom-fields">
          <label>
            <span>Item name</span>
            <input autoFocus value={custom.name} maxLength={200} placeholder="e.g. Bacteriostatic water 30ml"
              onChange={event => setCustom({ ...custom, name: event.target.value })}
              onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addCustom(); } }} />
          </label>
          <label>
            <span>Price each ({currency})</span>
            <input inputMode="decimal" value={custom.price} placeholder="0.00" aria-invalid={custom.price !== "" && customPrice === null}
              onChange={event => setCustom({ ...custom, price: event.target.value })}
              onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addCustom(); } }} />
          </label>
        </div>
        {custom.price !== "" && customPrice === null && <p role="alert" className="oo-picker-error">Enter a price such as 25 or 25.50.</p>}
        <div className="oo-picker-custom-actions">
          <button type="button" className="oo-btn oo-btn--quiet" onClick={() => setCustom(null)}>Back to products</button>
          <button type="button" className="oo-btn oo-btn--primary" disabled={!custom.name.trim() || customPrice === null} onClick={addCustom}>
            <Plus className="w-4 h-4" /> Add custom item
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="oo-picker" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}>
      <div className="oo-picker-input">
        <Search className="w-4 h-4" aria-hidden="true" />
        <input ref={inputRef} value={query} role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-label="Search products to add, or type a custom product" placeholder={loading ? "Loading products…" : "Search products, or type a custom product…"}
          onFocus={() => setOpen(true)}
          onChange={event => { setQuery(event.target.value); setOpen(true); setActive(0); }}
          onKeyDown={event => {
            if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); setActive(index => Math.min(index + 1, optionCount - 1)); }
            else if (event.key === "ArrowUp") { event.preventDefault(); setActive(index => Math.max(index - 1, 0)); }
            else if (event.key === "Enter") { event.preventDefault(); if (open) choose(active); else setOpen(true); }
            else if (event.key === "Escape") setOpen(false);
          }} />
      </div>
      {open && (
        <ul id={listId} role="listbox" className="oo-picker-list">
          {matches.map((product, index) => (
            <li key={product.id} role="option" aria-selected={index === active} className={index === active ? "is-active" : undefined}
              onMouseEnter={() => setActive(index)} onMouseDown={event => { event.preventDefault(); choose(index); }}>
              <span>{label(product)}</span>
              <strong>{currency} {product.price.toFixed(2)}</strong>
            </li>
          ))}
          {matches.length === 0 && (
            <li className="oo-picker-empty" aria-disabled="true">
              {loading ? "Loading this group buy's products…" : typed ? `No product in this group buy matches “${typed}”.` : "Every product in this group buy is already on the order."}
            </li>
          )}
          <li role="option" aria-selected={active === matches.length} className={`oo-picker-custom-option${active === matches.length ? " is-active" : ""}`}
            onMouseEnter={() => setActive(matches.length)} onMouseDown={event => { event.preventDefault(); choose(matches.length); }}>
            <span><Plus className="w-4 h-4" /> {typed && !exact ? `Add “${typed}” as a custom item` : "Add a custom item"}</span>
            <small>Type the name and price yourself</small>
          </li>
        </ul>
      )}
    </div>
  );
}
