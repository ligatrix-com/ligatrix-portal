import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GENESIS, canonicalJson, entryHash, nextEntry, openAuditLog, parseAudit, verifyAudit, verifyAuditText } from "../src/audit.mjs";
import { tempDir } from "../test-support/helpers.mjs";

/** A valid log of `n` entries, as text. */
function chain(n) {
  let head = { seq: 0, hash: GENESIS };
  const lines = [];
  for (let i = 1; i <= n; i++) {
    const entry = nextEntry(head, { at: `2026-11-27T09:0${i % 10}:00.000Z`, actor: "role:manager", action: "request.moved", request: `REQ-000${i}`, data: { from: "in_review", to: "approved", n: i } });
    lines.push(JSON.stringify(entry));
    head = { seq: entry.seq, hash: entry.hash };
  }
  return { text: `${lines.join("\n")}\n`, lines, head };
}
const editLine = (text, index, change) =>
  text
    .split("\n")
    .map((line, i) => (i === index ? JSON.stringify(change(JSON.parse(line))) : line))
    .join("\n");

test("canonical JSON sorts keys at every level, so key order never changes a hash", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
  assert.equal(entryHash({ seq: 1, prev: GENESIS, actor: "x", at: "t", action: "a", request: null, data: {} }), entryHash({ data: {}, request: null, action: "a", at: "t", actor: "x", prev: GENESIS, seq: 1 }));
});

test("an untouched log verifies and reports its head", () => {
  const { text, head } = chain(6);
  assert.deepEqual(verifyAuditText(text), { ok: true, entries: 6, head, broken: null });
  assert.deepEqual(verifyAuditText(text, { expect: head }).ok, true);
  assert.deepEqual(verifyAuditText(""), { ok: true, entries: 0, head: { seq: 0, hash: GENESIS }, broken: null });
});

test("a changed field in the middle is named at that entry", () => {
  const { text } = chain(6);
  const result = verifyAuditText(editLine(text, 2, (e) => ({ ...e, data: { ...e.data, to: "fulfilled" } })));
  assert.equal(result.ok, false);
  assert.deepEqual(result.broken, { seq: 3, line: 3, reason: "entry 3 (line 3) was changed after it was written: its hash does not match its contents" });
  assert.equal(result.entries, 2, "the entries before it are still good");
});

test("a changed last entry is named, though no entry follows it", () => {
  const { text } = chain(6);
  const result = verifyAuditText(editLine(text, 5, (e) => ({ ...e, actor: "role:finance" })));
  assert.equal(result.broken.seq, 6);
  assert.match(result.broken.reason, /entry 6 .* was changed after it was written/);
});

test("an entry whose hash was recomputed after an edit still breaks the next link", () => {
  const { text } = chain(6);
  const forged = editLine(text, 1, (e) => {
    const changed = { ...e, actor: "role:finance" };
    return { ...changed, hash: entryHash(changed) };
  });
  assert.deepEqual(verifyAuditText(forged).broken, { seq: 3, line: 3, reason: 'entry 3 (line 3) does not follow entry 2: its "prev" is not that entry\'s hash' });
});

test("a removed, swapped or inserted entry is named", () => {
  const { lines } = chain(6);
  const removed = [...lines.slice(0, 2), ...lines.slice(3)].join("\n");
  assert.match(verifyAuditText(removed).broken.reason, /^entry 3 \(line 3\) carries sequence number 4/);
  const swapped = [lines[0], lines[2], lines[1], ...lines.slice(3)].join("\n");
  assert.equal(verifyAuditText(swapped).broken.seq, 2);
  const inserted = [lines[0], lines[0], ...lines.slice(1)].join("\n");
  assert.match(verifyAuditText(inserted).broken.reason, /^entry 2 \(line 2\) carries sequence number 1/);
});

test("a log cut short, or longer than the store recorded, is caught against the recorded head", () => {
  const { lines, head } = chain(6);
  const cut = `${lines.slice(0, 4).join("\n")}\n`;
  assert.equal(verifyAuditText(cut).ok, true, "on its own, a cut log is a valid chain");
  assert.deepEqual(verifyAuditText(cut, { expect: head }).broken, { seq: 5, line: 5, reason: "entry 5 is missing: the log ends at entry 4, the store records 6" });
  const short = chain(4);
  assert.match(verifyAuditText(`${lines.join("\n")}\n`, { expect: short.head }).broken.reason, /entry 5 is not recorded in the store/);
  assert.match(verifyAuditText(`${lines.join("\n")}\n`, { expect: { seq: 6, hash: "f".repeat(64) } }).broken.reason, /entry 6 is not the entry the store recorded/);
});

test("lines that are not entries are named", () => {
  const { lines } = chain(3);
  assert.match(verifyAuditText(`${lines[0]}\n{not json\n`).broken.reason, /entry 2 \(line 2\) is not valid JSON/);
  assert.match(verifyAuditText(`${lines[0]}\n\n${lines[1]}\n`).broken.reason, /entry 2 \(line 2\) is not valid JSON/);
  assert.match(verifyAuditText(`${lines[0]}\n[1,2]\n`).broken.reason, /is not an object/);
  const extra = editLine(`${lines.join("\n")}\n`, 2, (e) => ({ ...e, approvedBy: "someone" }));
  assert.match(verifyAuditText(extra).broken.reason, /entry 3 .* fields outside the hash: approvedBy/);
});

test("the writer appends one flushed line per event and continues an existing chain", async () => {
  const path = join(await tempDir(), "audit.jsonl");
  const log = await openAuditLog(path);
  const first = await log.append({ at: "2026-11-27T09:00:00.000Z", actor: "api:crm", action: "request.submitted", request: "REQ-0001", data: { x: 1 } });
  assert.equal(first.prev, GENESIS);
  const again = await openAuditLog(path);
  const second = await again.append({ at: "2026-11-27T09:01:00.000Z", actor: "role:operations", action: "request.moved", request: "REQ-0001" });
  assert.equal(second.prev, first.hash);
  assert.equal(second.seq, 2);
  const text = await readFile(path, "utf8");
  assert.equal(text.split("\n").length, 3, "two lines and a final newline");
  assert.equal(parseAudit(text).length, 2);
  assert.deepEqual((await verifyAudit(path)).head, again.head());
});

test("the writer refuses to extend a broken log, and a missing log is empty", async () => {
  const dir = await tempDir();
  assert.equal((await verifyAudit(join(dir, "none.jsonl"))).entries, 0);
  const path = join(dir, "audit.jsonl");
  await writeFile(path, editLine(chain(3).text, 1, (e) => ({ ...e, request: "REQ-0099" })));
  await assert.rejects(openAuditLog(path), /audit trail .* is broken: entry 2/);
  assert.throws(() => parseAudit(editLine(chain(3).text, 0, (e) => ({ ...e, at: "x" }))), /audit trail is broken: entry 1/);
});
