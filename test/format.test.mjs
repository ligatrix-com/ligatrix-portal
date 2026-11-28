import { test } from "node:test";
import assert from "node:assert/strict";
import { age, cents, date, dateTime, escapeHtml, money, parseAmount } from "../src/format.mjs";

test("money is formatted from integer cents with no rounding", () => {
  assert.equal(cents(0), "0.00");
  assert.equal(cents(5), "0.05");
  assert.equal(cents(123456789), "1,234,567.89");
  assert.equal(cents(-2550), "-25.50");
  assert.equal(money(685000), "$6,850.00");
  assert.equal(money(1999, "EUR"), "19.99 EUR");
  assert.equal(money(undefined), "");
});

test("typed amounts become integer cents, and anything else is refused", () => {
  const cases = { "1,250.00": 125000, "1250": 125000, "1250.5": 125050, "$0.07": 7, " 12 ": 1200, "1,000,000.99": 100000099 };
  for (const [text, value] of Object.entries(cases)) assert.equal(parseAmount(text), value, text);
  for (const bad of ["1.234", "12,50", "-5", "1e3", "abc", "1,2345", "0x10"]) assert.equal(parseAmount(bad), null, bad);
  assert.equal(parseAmount(""), undefined);
  assert.equal(parseAmount(undefined), undefined);
});

test("dates read the same on every machine, in UTC with AM and PM", () => {
  assert.equal(dateTime("2026-11-20T14:05:00Z"), "Nov 20, 2026, 2:05 PM UTC");
  assert.equal(dateTime("2026-11-20T00:30:00Z"), "Nov 20, 2026, 12:30 AM UTC");
  assert.equal(dateTime("2026-11-20T12:00:00Z"), "Nov 20, 2026, 12:00 PM UTC");
  assert.equal(date("2026-01-02T23:59:00Z"), "Jan 2, 2026");
  assert.equal(dateTime("not a date"), "not a date");
});

test("age is given in hours, then days", () => {
  const now = new Date("2026-11-28T12:00:00Z");
  assert.equal(age("2026-11-28T11:30:00Z", now), "under an hour");
  assert.equal(age("2026-11-28T11:00:00Z", now), "1 hour");
  assert.equal(age("2026-11-27T00:00:00Z", now), "36 hours");
  assert.equal(age("2026-11-20T12:00:00Z", now), "8 days");
});

test("HTML is escaped in text and attributes", () => {
  assert.equal(escapeHtml(`<a href="x" onclick='y'>&</a>`), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  assert.equal(escapeHtml(undefined), "");
});
