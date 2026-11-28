// Formatting for people: money from integer cents, dates in UTC, HTML escaping.
// Kept free of locale settings so a page reads the same on every machine.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Escape text for HTML element content and quoted attributes. */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 123456 → "1,234.56", with no floating point on the way. */
export function cents(amount) {
  const negative = amount < 0;
  const abs = Math.abs(amount);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${whole}.${String(abs % 100).padStart(2, "0")}`;
}

/** An amount with its currency: "$1,234.56" for USD, "1,234.56 EUR" otherwise. */
export function money(amount, currency = "USD") {
  if (amount === undefined || amount === null) return "";
  return currency === "USD" ? `$${cents(amount)}` : `${cents(amount)} ${currency}`;
}

/**
 * Read an amount a person typed ("1,250", "1250.5", "$1,250.50") as integer
 * cents. Returns null for anything that is not a plain amount.
 */
export function parseAmount(text) {
  const clean = String(text ?? "").trim().replace(/^\$/, "");
  if (clean === "") return undefined;
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(clean)) return null;
  const [whole, fraction = ""] = clean.replace(/,/g, "").split(".");
  const value = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(value) ? value : null;
}

/** "2026-11-20T14:05:00Z" → "Nov 20, 2026, 2:05 PM UTC". */
export function dateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? "");
  const hours = d.getUTCHours();
  const h12 = hours % 12 === 0 ? 12 : hours % 12;
  const minutes = String(d.getUTCMinutes()).padStart(2, "0");
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${h12}:${minutes} ${hours < 12 ? "AM" : "PM"} UTC`;
}

/** "2026-11-20T14:05:00Z" → "Nov 20, 2026". */
export function date(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? "");
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** How long ago, in whole days or hours: "3 days", "5 hours", "under an hour". */
export function age(iso, now) {
  const ms = now.getTime() - new Date(iso).getTime();
  const hours = Math.floor(ms / 3600000);
  if (hours < 1) return "under an hour";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} days`;
}
