// The audit trail: one JSON line per event, appended and never rewritten.
//
// Each entry carries the SHA-256 of the entry before it (`prev`) and its own
// SHA-256 over every other field (`hash`), so changing, removing or
// reordering one entry by hand breaks the chain at that entry. Cutting
// entries off the end leaves a valid chain, so the store also records the
// head (the count and the last hash) and `verifyAudit` compares the two.
//
// The chain and the recorded head both sit in the data folder. Whoever can
// write that folder can change an entry, recompute every hash after it with
// `entryHash` and record the new head, or cut entries off the end and record
// the new last one, and the chain alone then verifies. Two checks catch that:
// - a key: with `PORTAL_AUDIT_KEY` set, every entry also carries `mac`, an
//   HMAC-SHA-256 of its hash, and the store carries `auditHeadMac`, an
//   HMAC-SHA-256 of the head it records (count and hash). Nobody without the
//   key can recompute either, so an edit, a forge or a cut from the end made
//   without the key is named. A whole folder put back to an older copy that
//   was keyed at the time still matches the key: only an anchor catches that.
// - an anchor: a head written down outside the folder earlier (`anchor`),
//   which the trail must still pass through.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";

export const GENESIS = "0".repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;
const FIELDS = ["seq", "at", "actor", "action", "request", "data", "prev"];
// Fields an entry may carry beside those the hash covers.
const OUTSIDE = ["hash", "mac"];

/** JSON with object keys sorted at every level, so the same entry always hashes the same. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The hash an entry must carry: SHA-256 of its canonical form without `hash`. */
export function entryHash(entry) {
  const body = {};
  for (const key of FIELDS) body[key] = entry[key];
  return sha256(canonicalJson(body));
}

/** The keyed hash of an entry: HMAC-SHA-256 of its hash, with the audit key. */
export function entryMac(hash, key) {
  return createHmac("sha256", key).update(`ligatrix-portal-audit:${hash}`).digest("hex");
}

/**
 * The keyed hash of the head a store records: HMAC-SHA-256 of its count and
 * hash. Its label differs from an entry's, so an entry's `mac` can never
 * stand in for it.
 */
export function headMac(head, key) {
  return createHmac("sha256", key).update(`ligatrix-portal-head:${head.seq}:${head.hash}`).digest("hex");
}

const sameHex = (a, b) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Build the next entry of a chain whose head is `head` ({ seq, hash }).
 * With a `key`, the entry also carries its keyed hash in `mac`.
 */
export function nextEntry(head, { at, actor, action, request = null, data = {} }, { key } = {}) {
  const entry = { seq: head.seq + 1, at, actor, action, request, data, prev: head.hash };
  const hash = entryHash(entry);
  return key ? { ...entry, hash, mac: entryMac(hash, key) } : { ...entry, hash };
}

/** A 64-character lowercase hex value, as an anchor must be. */
export const isHash = (value) => typeof value === "string" && HEX64.test(value);

/**
 * Why the keyed hash `mac` does not vouch for the recorded `head`, or null
 * when it does.
 */
export function headMacProblem(head, mac, key) {
  if (mac === undefined) {
    return `the head requests.json records (entry ${head.seq}) carries no keyed hash: it was written without the audit key (as 0.2.0 wrote it), or its keyed hash was removed; to key it, run "portal audit tag --expect <head>" with the head from your latest export`;
  }
  if (!sameHex(mac, headMac(head, key))) {
    return `the head requests.json records (entry ${head.seq}) does not match the audit key: the head was rewritten without that key, as when entries are cut from the end`;
  }
  return null;
}

/**
 * Check a whole audit log.
 *
 * - `expect` is the head the store (or an export's `export.json`) recorded:
 *   with it, a log cut short, or one that runs past what was recorded, is
 *   named too. It sits beside the log, so it does not catch a full rewrite.
 * - `anchor` is a head kept outside the data folder (64 hex characters):
 *   some entry of the log must carry exactly that hash, so the log still
 *   passes through the point where the anchor was written down. Entries
 *   added after it are allowed; any change to that entry or one before it
 *   is refused.
 * - `key` is the audit key: every entry must then carry a `mac` that matches
 *   it, so an entry rewritten without the key is named. With `expect` too,
 *   `expectMac` (the store's `auditHeadMac`) must be the keyed hash of
 *   `expect`, so a head rewritten without the key is named; a missing one is
 *   refused.
 *
 * @param {string} text the file's contents
 * @param {{ expect?: { seq: number, hash: string }, expectMac?: string, anchor?: string, key?: string }} [options]
 * @returns {{ ok: boolean, entries: number, head: { seq: number, hash: string }, keyed: boolean, anchor: null | { seq: number, hash: string }, broken: null | { seq: number, line: number, reason: string } }}
 */
export function verifyAuditText(text, { expect, expectMac, anchor, key } = {}) {
  if (anchor !== undefined && !isHash(anchor)) throw new Error("the expected head must be 64 lowercase hex characters (a full SHA-256)");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let head = { seq: 0, hash: GENESIS };
  let found = anchor === GENESIS ? { seq: 0, hash: GENESIS } : null;
  const keyed = Boolean(key);
  const fail = (seq, line, reason) => ({ ok: false, entries: head.seq, head, keyed, anchor: found, broken: { seq, line, reason } });

  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const seq = head.seq + 1;
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      return fail(seq, line, `entry ${seq} (line ${line}) is not valid JSON`);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return fail(seq, line, `entry ${seq} (line ${line}) is not an object`);
    if (entry.seq !== seq) return fail(seq, line, `entry ${seq} (line ${line}) carries sequence number ${JSON.stringify(entry.seq)}`);
    if (entry.prev !== head.hash) {
      return fail(seq, line, `entry ${seq} (line ${line}) does not follow entry ${seq - 1}: its "prev" is not that entry's hash`);
    }
    if (typeof entry.hash !== "string" || !HEX64.test(entry.hash) || entry.hash !== entryHash(entry)) {
      return fail(seq, line, `entry ${seq} (line ${line}) was changed after it was written: its hash does not match its contents`);
    }
    const extra = Object.keys(entry).filter((k) => !OUTSIDE.includes(k) && !FIELDS.includes(k));
    if (extra.length > 0) return fail(seq, line, `entry ${seq} (line ${line}) has fields outside the hash: ${extra.join(", ")}`);
    if (entry.mac !== undefined && !isHash(entry.mac)) return fail(seq, line, `entry ${seq} (line ${line}) carries a keyed hash that is not 64 hex characters`);
    if (key) {
      if (entry.mac === undefined) {
        return fail(seq, line, `entry ${seq} (line ${line}) carries no keyed hash: it was written without the audit key, or its keyed hash was removed`);
      }
      if (!sameHex(entry.mac, entryMac(entry.hash, key))) {
        return fail(seq, line, `entry ${seq} (line ${line}) does not match the audit key: it was written or rewritten without that key`);
      }
    }
    head = { seq: entry.seq, hash: entry.hash };
    if (anchor !== undefined && !found && entry.hash === anchor) found = { ...head };
  }

  if (expect) {
    if (head.seq < expect.seq) {
      return fail(head.seq + 1, head.seq + 1, `entry ${head.seq + 1} is missing: the log ends at entry ${head.seq}, the store records ${expect.seq}`);
    }
    if (head.seq > expect.seq) {
      return fail(expect.seq + 1, expect.seq + 1, `entry ${expect.seq + 1} is not recorded in the store, which ends at entry ${expect.seq}`);
    }
    if (head.hash !== expect.hash) {
      return fail(head.seq, head.seq, `entry ${head.seq} is not the entry the store recorded as the last one`);
    }
    if (key) {
      const problem = headMacProblem(expect, expectMac, key);
      if (problem) return fail(expect.seq, expect.seq, problem);
    }
  }
  if (anchor !== undefined && !found) {
    return fail(head.seq, head.seq, `no entry carries the expected head ${anchor.slice(0, 12)}…: the trail was rewritten at or before the entry that head was taken from`);
  }
  return { ok: true, entries: head.seq, head, keyed, anchor: found, broken: null };
}

/** Check the audit log at `path`; a missing file is an empty log. */
export async function verifyAudit(path, options) {
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return verifyAuditText(text, options);
}

/** Every entry of a log, in order. Throws if the chain is broken. */
export function parseAudit(text) {
  const result = verifyAuditText(text);
  if (!result.ok) throw new Error(`audit trail is broken: ${result.broken.reason}`);
  return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

/** Whether a log's first entry carries a keyed hash. */
export function isKeyed(text) {
  const first = text.split("\n", 1)[0];
  try {
    return first !== "" && JSON.parse(first)?.mac !== undefined;
  } catch {
    return false;
  }
}

/**
 * An append-only writer. `append` writes one line and flushes it to disk
 * before it resolves. Callers serialise appends (the portal does, through one
 * queue), so the head it starts from is always the last line written.
 *
 * With a `key`, the whole log must already match it and every new entry
 * carries its keyed hash. Without one, a keyed log can be read but not
 * written, so it never gains entries the key does not cover.
 */
export async function openAuditLog(path, { key } = {}) {
  await mkdir(dirname(path), { recursive: true });
  const text = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const existing = verifyAuditText(text, { key });
  if (!existing.ok) throw new Error(`audit trail ${path} is broken: ${existing.broken.reason}`);
  const keyed = Boolean(key) || isKeyed(text);
  let head = existing.head;
  return {
    path,
    keyed,
    head: () => ({ ...head }),
    async append(event) {
      if (keyed && !key) throw new Error("this audit trail is keyed: set PORTAL_AUDIT_KEY to write to it");
      const entry = nextEntry(head, event, { key });
      const handle = await open(path, "a");
      try {
        await handle.write(`${JSON.stringify(entry)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      head = { seq: entry.seq, hash: entry.hash };
      return entry;
    },
  };
}
