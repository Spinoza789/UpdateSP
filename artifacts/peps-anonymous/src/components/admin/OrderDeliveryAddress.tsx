import { useEffect, useRef, useState } from "react";
import { Check, Copy, Loader2, Pencil } from "lucide-react";

export type DeliveryAddressValues = {
  name: string;
  address: string;
  country: string;
  phone: string;
  email: string;
};

/** Everything a shipping label needs, one item per line, blanks left out. */
export function deliveryAddressText(v: DeliveryAddressValues): string {
  return [v.name, v.address, v.country, v.phone, v.email]
    .map(part => part.trim())
    .filter(Boolean)
    .join("\n");
}

/** The address broken into the pieces a courier form asks for one at a time. */
export function addressParts(address: string): string[] {
  const parts = address.split(/[\n,]+/).map(part => part.trim()).filter(Boolean);
  return parts.length > 1 ? parts : [];
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers and non-HTTPS pages: fall back to a hidden field.
    try {
      const field = document.createElement("textarea");
      field.value = text;
      field.setAttribute("readonly", "");
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.appendChild(field);
      field.select();
      const ok = document.execCommand("copy");
      field.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

type Props = DeliveryAddressValues & {
  saving?: boolean;
  onChange: (field: "shippingName" | "shippingAddress", value: string | undefined) => void;
  onSave: () => void | Promise<void>;
};

export default function OrderDeliveryAddress({ name, address, country, phone, email, saving, onChange, onSave }: Props) {
  const [copied, setCopied] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ name, address });
  const [saved, setSaved] = useState({ name, address });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const copy = async (key: string, text: string) => {
    if (!(await writeClipboard(text))) return;
    setCopied(key);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 1500);
  };

  const rows = [
    { key: "name", label: "Name", value: name },
    { key: "address", label: "Address", value: address },
    { key: "country", label: "Country", value: country },
    { key: "phone", label: "Phone", value: phone },
    { key: "email", label: "Email", value: email },
  ].filter(row => row.value.trim() || row.key === "phone" || row.key === "email");
  const hasAny = [name, address, country, phone, email].some(value => value.trim());
  const parts = addressParts(address);
  const all = deliveryAddressText({ name, address, country, phone, email });

  const startEdit = () => { setDraft({ name, address }); setSaved({ name, address }); setEditing(true); };
  const cancelEdit = () => {
    onChange("shippingName", undefined);
    onChange("shippingAddress", undefined);
    setEditing(false);
  };
  const dirty = draft.name !== saved.name || draft.address !== saved.address;

  return (
    <section className="ao-addr">
      <header className="ao-addr-head">
        <h4>Delivery address</h4>
        {!editing && (
          <div className="ao-addr-actions">
            <button type="button" className="ao-btn" onClick={startEdit}><Pencil size={13} />Edit</button>
            {all && (
              <button type="button" className="ao-btn ao-btn--primary" onClick={() => copy("all", all)}>
                {copied === "all" ? <Check size={13} /> : <Copy size={13} />}
                {copied === "all" ? "Copied" : "Copy all"}
              </button>
            )}
          </div>
        )}
      </header>

      {editing ? (
        <div className="ao-addr-edit">
          <label>
            <span>Recipient name</span>
            <input
              value={draft.name}
              placeholder="Full name"
              onChange={e => { setDraft(d => ({ ...d, name: e.target.value })); onChange("shippingName", e.target.value); }}
            />
          </label>
          <label>
            <span>Address</span>
            <textarea
              value={draft.address}
              placeholder="Street, city, postcode, country…"
              rows={3}
              onChange={e => { setDraft(d => ({ ...d, address: e.target.value })); onChange("shippingAddress", e.target.value); }}
            />
          </label>
          <div className="ao-addr-actions">
            <button type="button" className="ao-btn" onClick={cancelEdit} disabled={saving}>Cancel</button>
            <button
              type="button"
              className="ao-btn ao-btn--primary"
              disabled={!dirty || saving}
              onClick={async () => { await onSave(); setEditing(false); }}
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}Save address
            </button>
          </div>
        </div>
      ) : !hasAny ? (
        <p className="ao-addr-empty">No delivery address yet.</p>
      ) : (
        <>
          <div className="ao-addr-rows">
            {rows.map(row => row.value.trim() ? (
              <button
                key={row.key}
                type="button"
                className="ao-addr-row"
                data-copied={copied === row.key || undefined}
                title={`Copy ${row.label.toLowerCase()}`}
                onClick={() => copy(row.key, row.value.trim())}
              >
                <span className="ao-addr-label">{row.label}</span>
                <span className="ao-addr-value">{row.value}</span>
                <span className="ao-addr-icon" aria-hidden="true">
                  {copied === row.key ? <><Check size={13} />Copied</> : <Copy size={13} />}
                </span>
              </button>
            ) : (
              <div key={row.key} className="ao-addr-row" data-missing>
                <span className="ao-addr-label">{row.label}</span>
                <span className="ao-addr-value">Not provided</span>
              </div>
            ))}
          </div>
          {parts.length > 0 && (
            <div className="ao-addr-parts">
              <span className="ao-addr-label">Address, line by line</span>
              <div>
                {parts.map((part, i) => (
                  <button
                    key={`${i}-${part}`}
                    type="button"
                    className="ao-addr-part"
                    data-copied={copied === `part-${i}` || undefined}
                    title="Copy this line"
                    onClick={() => copy(`part-${i}`, part)}
                  >
                    {copied === `part-${i}` ? <Check size={12} /> : null}{part}
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
