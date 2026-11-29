import { useState } from "react";
import { format, isValid, parse } from "date-fns";
import type { DateRange } from "react-day-picker";
import { Calendar as CalendarIcon, X } from "lucide-react";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

const toDate = (value: string) => {
  const date = value ? parse(value, "yyyy-MM-dd", new Date()) : undefined;
  return date && isValid(date) ? date : undefined;
};
const toValue = (date: Date | undefined) => date ? format(date, "yyyy-MM-dd") : "";

/** Readable summary of a from/to pair held as yyyy-MM-dd strings. */
export function dateRangeSummary(from: string, to: string): string {
  const start = toDate(from), end = toDate(to);
  if (start && end) {
    if (from === to) return format(start, "d MMM yyyy");
    return start.getFullYear() === end.getFullYear()
      ? `${format(start, "d MMM")} – ${format(end, "d MMM yyyy")}`
      : `${format(start, "d MMM yyyy")} – ${format(end, "d MMM yyyy")}`;
  }
  if (start) return `From ${format(start, "d MMM yyyy")}`;
  if (end) return `Until ${format(end, "d MMM yyyy")}`;
  return "";
}

/**
 * One calendar for a date range: click the first day, then the last.
 * Values stay as yyyy-MM-dd strings so existing filters keep working.
 */
export function DateRangeField({ label, from, to, onChange }: {
  label: string; from: string; to: string;
  onChange: (from: string, to: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const selected: DateRange | undefined = from || to ? { from: toDate(from), to: toDate(to) } : undefined;
  const summary = dateRangeSummary(from, to);
  return (
    <div className="oo-field">
      <span>{label}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <div className="oo-daterange">
          <PopoverTrigger asChild>
            <button type="button" className="oo-daterange-trigger" aria-label={`${label}: ${summary || "any date"}`}>
              <CalendarIcon className="w-4 h-4" aria-hidden="true" />
              <span data-empty={summary ? undefined : true}>{summary || "Any date"}</span>
            </button>
          </PopoverTrigger>
          {summary && (
            <button type="button" className="oo-daterange-clear" aria-label={`Clear ${label.toLowerCase()}`} onClick={() => onChange("", "")}>
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        <PopoverContent align="start" className="oo-daterange-popover w-auto p-0">
          <p className="oo-daterange-hint">
            {!from ? "Pick the first day" : !to || from === to ? "Now pick the last day" : "Click a day to start a new range"}
          </p>
          <Calendar
            mode="range"
            weekStartsOn={1}
            defaultMonth={selected?.from ?? selected?.to}
            selected={selected}
            onSelect={range => onChange(toValue(range?.from), toValue(range?.to))}
          />
          <div className="oo-daterange-foot">
            <button type="button" className="oo-btn oo-btn--quiet" disabled={!summary} onClick={() => onChange("", "")}>Clear</button>
            <button type="button" className="oo-btn oo-btn--primary" onClick={() => setOpen(false)}>Done</button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
