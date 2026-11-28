import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GENESIS, canonicalJson, entryHash, entryMac, headMac, nextEntry, openAuditLog, parseAudit, verifyAudit, verifyAuditText } from "../src/audit.mjs";
import { tempDir } from "../test-support/helpers.mjs";

const KEY = "test-audit-key-not-a-real-one";

/** A valid log of `n` entries, as text; with `key`, keyed. */
function chain(n, { key } = {}) {
  let head = { seq: 0, hash: GENESIS };
  const lines = [];
  for (let i = 1; i <= n; i++) {
    const entry = nextEntry(head, { at: `2026-11-27T09:0${i % 10}:00.000Z`, actor: "role:manager", action: "request.moved", request: `REQ-000${i}`, data: { from: "in_review", to: "approved", n: i } }, { key });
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

/**
 * The full rewrite: change entry `index` (0-based), then recompute it and
 * every later entry with the package's own `entryHash`, as someone who can
 * write the folder would. Keyed hashes are left as they were: without the
 * key nobody can recompute them.
 */
function rewrite(text, index, change) {
  const entries = text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  entries[index] = change(entries[index]);
  for (let i = index; i < entries.length; i++) {
    entries[i].prev = i === 0 ? GENESIS : entries[i - 1].hash;
    entries[i].hash = entryHash(entries[i]);
  }
  const last = entries.at(-1);
  return { text: `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, head: { seq: last.seq, hash: last.hash } };
}

test("canonical JSON sorts keys at every level, so key order never changes a hash", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
  assert.equal(entryHash({ seq: 1, prev: GENESIS, actor: "x", at: "t", action: "a", request: null, data: {} }), entryHash({ data: {}, request: null, action: "a", at: "t", actor: "x", prev: GENESIS, seq: 1 }));
});

test("an untouched log verifies and reports its head", () => {
  const { text, head } = chain(6);
  assert.deepEqual(verifyAuditText(text), { ok: true, entries: 6, head, keyed: false, anchor: null, broken: null });
  assert.deepEqual(verifyAuditText(text, { expect: head }).ok, true);
  assert.deepEqual(verifyAuditText(""), { ok: true, entries: 0, head: { seq: 0, hash: GENESIS }, keyed: false, anchor: null, broken: null });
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

test("a full rewrite with recomputed hashes and head passes the chain alone, and fails against an anchor kept elsewhere", () => {
  const { text, head } = chain(8);
  const forged = rewrite(text, 3, (e) => ({ ...e, actor: "role:finance", at: "2026-11-27T10:00:00.000Z" }));
  const alone = verifyAuditText(forged.text, { expect: forged.head });
  assert.equal(alone.ok, true, "the chain and a recorded head beside it cannot catch this: that is what the anchor is for");
  const anchored = verifyAuditText(forged.text, { expect: forged.head, anchor: head.hash });
  assert.equal(anchored.ok, false);
  assert.match(anchored.broken.reason, new RegExp(`^no entry carries the expected head ${head.hash.slice(0, 12)}…: the trail was rewritten`));
});

test("an anchor passes the untouched trail, still passes after new entries, and covers only what came before it", () => {
  const { text, head, lines } = chain(8);
  assert.deepEqual(verifyAuditText(text, { anchor: head.hash }).anchor, head);
  // One legitimate entry after the anchor was written down.
  const next = nextEntry(head, { at: "2026-11-28T09:00:00.000Z", actor: "role:finance", action: "request.moved", request: "REQ-0009", data: {} });
  const longer = `${text}${JSON.stringify(next)}\n`;
  const later = verifyAuditText(longer, { anchor: head.hash });
  assert.deepEqual([later.ok, later.entries, later.anchor], [true, 9, head]);
  // Any change at or before the anchor's entry is refused.
  assert.equal(verifyAuditText(rewrite(longer, 7, (e) => ({ ...e, actor: "x" })).text, { anchor: head.hash }).ok, false);
  assert.equal(verifyAuditText(rewrite(longer, 0, (e) => ({ ...e, actor: "x" })).text, { anchor: head.hash }).ok, false);
  // An anchor written at entry 4 does not cover a rewrite of entry 6: the README says so.
  const at4 = JSON.parse(lines[3]).hash;
  assert.equal(verifyAuditText(rewrite(text, 5, (e) => ({ ...e, actor: "x" })).text, { anchor: at4 }).ok, true);
  assert.throws(() => verifyAuditText(text, { anchor: head.hash.slice(0, 12) }), /64 lowercase hex characters/);
});

test("a keyed trail names an entry rewritten without the key, a removed keyed hash and the wrong key", () => {
  const { text, head } = chain(8, { key: KEY });
  const good = verifyAuditText(text, { key: KEY, expect: head, expectMac: headMac(head, KEY) });
  assert.deepEqual([good.ok, good.keyed], [true, true]);
  assert.equal(JSON.parse(text.split("\n")[0]).mac, entryMac(JSON.parse(text.split("\n")[0]).hash, KEY));
  assert.equal(verifyAuditText(text).ok, true, "without the key the chain is still checked; the keyed hashes are not");

  const forged = rewrite(text, 3, (e) => ({ ...e, actor: "role:finance" }));
  assert.equal(verifyAuditText(forged.text, { expect: forged.head }).ok, true);
  assert.deepEqual(verifyAuditText(forged.text, { key: KEY, expect: forged.head }).broken, {
    seq: 4,
    line: 4,
    reason: "entry 4 (line 4) does not match the audit key: it was written or rewritten without that key",
  });
  const stripped = text.split("\n").filter(Boolean).map((line) => {
    const { mac: _mac, ...rest } = JSON.parse(line);
    return JSON.stringify(rest);
  });
  assert.match(verifyAuditText(`${stripped.join("\n")}\n`, { key: KEY }).broken.reason, /^entry 1 \(line 1\) carries no keyed hash/);
  assert.match(verifyAuditText(text, { key: "another-key-entirely" }).broken.reason, /^entry 1 \(line 1\) does not match the audit key/);
  assert.match(verifyAuditText(editLine(text, 2, (e) => ({ ...e, mac: "zz" }))).broken.reason, /entry 3 .* keyed hash that is not 64 hex/);
});

test("with the key, the recorded head must carry its keyed hash: a cut from the end, a copied entry hash and a missing one are refused", () => {
  const { text, head } = chain(8, { key: KEY });
  const tag = headMac(head, KEY);
  assert.equal(verifyAuditText(text, { key: KEY, expect: head, expectMac: tag }).ok, true);
  // The cut: drop entry 8 and record entry 7 as the head, keeping the tag that was there.
  const lines = text.split("\n").filter(Boolean);
  const seventh = JSON.parse(lines[6]);
  const cut = `${lines.slice(0, 7).join("\n")}\n`;
  const shorter = { seq: 7, hash: seventh.hash };
  assert.equal(verifyAuditText(cut, { key: KEY, expect: shorter }).ok, false, "a missing tag is refused");
  assert.deepEqual(verifyAuditText(cut, { key: KEY, expect: shorter, expectMac: tag }).broken, {
    seq: 7,
    line: 7,
    reason: "the head requests.json records (entry 7) does not match the audit key: the head was rewritten without that key, as when entries are cut from the end",
  });
  assert.match(verifyAuditText(cut, { key: KEY, expect: shorter }).broken.reason, /^the head requests\.json records \(entry 7\) carries no keyed hash/);
  assert.equal(verifyAuditText(cut, { key: KEY, expect: shorter, expectMac: seventh.mac }).ok, false, "an entry's keyed hash cannot stand in for the head's");
  assert.equal(verifyAuditText(cut, { key: KEY, expect: shorter, expectMac: headMac(shorter, KEY) }).ok, true, "with the key, the new head can be keyed");
  assert.equal(verifyAuditText(cut, { expect: shorter }).ok, true, "without the key the cut is not caught");
  assert.notEqual(headMac({ seq: 7, hash: head.hash }, KEY), tag, "the count is bound as well as the hash");
});

test("the writer keys new entries with the key, and will not extend a keyed trail without it", async () => {
  const path = join(await tempDir(), "audit.jsonl");
  const keyed = await openAuditLog(path, { key: KEY });
  const first = await keyed.append({ at: "2026-11-27T09:00:00.000Z", actor: "api:crm", action: "request.submitted", request: "REQ-0001", data: {} });
  assert.equal(first.mac, entryMac(first.hash, KEY));
  const reader = await openAuditLog(path);
  assert.equal(reader.keyed, true);
  await assert.rejects(reader.append({ at: "t", actor: "x", action: "request.moved", request: "REQ-0001" }), /this audit trail is keyed: set PORTAL_AUDIT_KEY/);
  await assert.rejects(openAuditLog(path, { key: "another-key-entirely" }), /does not match the audit key/);
  assert.equal((await verifyAudit(path, { key: KEY })).ok, true);
});
