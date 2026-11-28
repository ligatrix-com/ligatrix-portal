// The audit trail: one JSON line per event, appended and never rewritten.
//
// Each entry carries the SHA-256 of the entry before it (`prev`) and its own
// SHA-256 over every other field (`hash`), so changing, removing or
// reordering any entry breaks the chain at that entry. Cutting entries off
// the end leaves a valid chain, so the store also records the head (the
// count and the last hash) and `verifyAudit` compares the two.

import { createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";

export const GENESIS = "0".repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;
const FIELDS = ["seq", "at", "actor", "action", "request", "data", "prev"];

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

/** Build the next entry of a chain whose head is `head` ({ seq, hash }). */
export function nextEntry(head, { at, actor, action, request = null, data = {} }) {
  const entry = { seq: head.seq + 1, at, actor, action, request, data, prev: head.hash };
  return { ...entry, hash: entryHash(entry) };
}

/**
 * Check a whole audit log.
 *
 * `expect` is the head recorded elsewhere (the store, or an export's
 * `export.json`): with it, a log cut short, or one that runs past what was
 * recorded, is named too.
 *
 * @param {string} text the file's contents
 * @param {{ expect?: { seq: number, hash: string } }} [options]
 * @returns {{ ok: boolean, entries: number, head: { seq: number, hash: string }, broken: null | { seq: number, line: number, reason: string } }}
 */
export function verifyAuditText(text, { expect } = {}) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let head = { seq: 0, hash: GENESIS };
  const fail = (seq, line, reason) => ({ ok: false, entries: head.seq, head, broken: { seq, line, reason } });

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
    const extra = Object.keys(entry).filter((k) => k !== "hash" && !FIELDS.includes(k));
    if (extra.length > 0) return fail(seq, line, `entry ${seq} (line ${line}) has fields outside the hash: ${extra.join(", ")}`);
    head = { seq: entry.seq, hash: entry.hash };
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
  }
  return { ok: true, entries: head.seq, head, broken: null };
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

/**
 * An append-only writer. `append` writes one line and flushes it to disk
 * before it resolves. Callers serialise appends (the portal does, through one
 * queue), so the head it starts from is always the last line written.
 */
export async function openAuditLog(path) {
  await mkdir(dirname(path), { recursive: true });
  const existing = await verifyAudit(path);
  if (!existing.ok) throw new Error(`audit trail ${path} is broken: ${existing.broken.reason}`);
  let head = existing.head;
  return {
    path,
    head: () => ({ ...head }),
    async append(event) {
      const entry = nextEntry(head, event);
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
