// The request store: one JSON file, replaced atomically on every write.
//
// A write goes to a temporary file in the same folder, is flushed to disk,
// and is renamed over the old file, so a reader or a crash sees either the
// old state or the new one and never half of each.

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GENESIS, headMac, isHash } from "./audit.mjs";

export const STORE_FORMAT = "ligatrix-portal/1";
export const STORE_FILE = "requests.json";
export const AUDIT_FILE = "audit.jsonl";

/** The state of a portal with no requests yet. */
export function emptyState() {
  return { format: STORE_FORMAT, nextNumber: 1, requests: [], keys: {}, auditHead: { seq: 0, hash: GENESIS } };
}

/** Write `text` to `path` atomically: temporary file, flush, rename. */
export async function writeFileAtomic(path, text, { mode = 0o666 } = {}) {
  await mkdir(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temp, "w", mode);
  try {
    await handle.write(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Problems with a parsed store file; an empty list means it can be used. */
export function validateState(state) {
  const problems = [];
  if (!state || typeof state !== "object") return ["store must be a JSON object"];
  if (state.format !== STORE_FORMAT) problems.push(`format is ${JSON.stringify(state.format)}, expected "${STORE_FORMAT}"`);
  if (!Number.isInteger(state.nextNumber) || state.nextNumber < 1) problems.push("nextNumber must be a positive whole number");
  if (!Array.isArray(state.requests)) problems.push("requests must be a list");
  if (!state.keys || typeof state.keys !== "object") problems.push("keys must be an object");
  if (!state.auditHead || !Number.isInteger(state.auditHead.seq) || typeof state.auditHead.hash !== "string") {
    problems.push("auditHead must be { seq, hash }");
  }
  if (state.auditHeadMac !== undefined && !isHash(state.auditHeadMac)) problems.push("auditHeadMac must be 64 lowercase hex characters");
  if (problems.length > 0) return problems;
  const ids = new Set();
  for (const request of state.requests) {
    if (ids.has(request.id)) problems.push(`request ${request.id} appears twice`);
    ids.add(request.id);
    if (state.keys[request.externalId] !== request.id) problems.push(`request ${request.id} is missing from the key index`);
  }
  if (Object.keys(state.keys).length !== state.requests.length) problems.push("the key index and the requests disagree");
  return problems;
}

/** Read the store in `dir`; a folder with no store yet is an empty portal. */
export async function readState(dir) {
  let text;
  try {
    text = await readFile(join(dir, STORE_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return emptyState();
    throw error;
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    throw new Error(`${join(dir, STORE_FILE)} is not valid JSON`);
  }
  const problems = validateState(state);
  if (problems.length > 0) throw new Error(`${join(dir, STORE_FILE)}: ${problems.join("; ")}`);
  return state;
}

/**
 * `state` with `auditHeadMac`, the keyed hash of its head, when there is a
 * key, and without it when there is none.
 */
export function withHeadMac(state, key) {
  const { auditHeadMac: _old, ...rest } = state;
  return key ? { ...rest, auditHeadMac: headMac(rest.auditHead, key) } : rest;
}

/** Replace the store in `dir` with `state`. */
export async function writeState(dir, state) {
  await writeFileAtomic(join(dir, STORE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/** Request numbers: REQ-0001, REQ-0002 … */
export const requestId = (n) => `REQ-${String(n).padStart(4, "0")}`;

/** Run async functions one at a time, in the order they were queued. */
export function createQueue() {
  let tail = Promise.resolve();
  return (fn) => {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  };
}
