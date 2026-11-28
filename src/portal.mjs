// The portal: intake, approvals and the audit trail, behind one queue.
//
// Every change is first appended to the audit trail and then applied to the
// store, one change at a time. The store is a projection of the trail: replay
// the trail through the workflow and you get the store back, which is how a
// restore proves it lost nothing (see `project`). Opening the portal, verify
// and export replay the trail the same way and refuse a store that differs
// from it, so an edit to `requests.json` alone is caught, with or without the
// audit key (see `storeProblem`).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, headMacProblem, openAuditLog, parseAudit, verifyAuditText } from "./audit.mjs";
import { compile } from "./schema.mjs";
import { AUDIT_FILE, STORE_FILE, STORE_FORMAT, createQueue, emptyState, readState, requestId, withHeadMac, writeState } from "./store.mjs";
import { loadWorkflow } from "./workflow.mjs";

export const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SCHEMA_PATH = join(PACKAGE_ROOT, "schemas", "intake-request.schema.json");
export const WORKFLOW_PATH = join(PACKAGE_ROOT, "workflows", "approvals.json");

const INTAKE_FIELDS = ["externalId", "source", "type", "title", "details", "requester", "amountCents", "currency", "occurredAt"];

/** The intake schema's validator. */
export async function loadIntakeValidator(path = SCHEMA_PATH) {
  return compile(JSON.parse(await readFile(path, "utf8")));
}

/**
 * Every reason an intake body cannot be accepted, as `{ path, message }`.
 * The schema first, then the rules a schema cannot express: the external id
 * is namespaced by its own source, and the Idempotency-Key header repeats it.
 */
export function intakeErrors(validate, body, idempotencyKey) {
  const { errors } = validate(body);
  if (errors.length > 0) return errors;
  const prefix = body.externalId.slice(0, body.externalId.indexOf(":"));
  if (prefix !== body.source) {
    return [{ path: "/externalId", message: `must start with its source, "${body.source}:"` }];
  }
  if (idempotencyKey === undefined || idempotencyKey === "") {
    return [{ path: "/externalId", message: "the Idempotency-Key header is required and must equal externalId" }];
  }
  if (idempotencyKey !== body.externalId) {
    return [{ path: "/externalId", message: "does not equal the Idempotency-Key header" }];
  }
  return [];
}

/** A stored request built from an accepted intake body. */
function requestFrom(id, intake, status, at) {
  const request = { id };
  for (const key of INTAKE_FIELDS) if (intake[key] !== undefined) request[key] = structuredClone(intake[key]);
  return { ...request, status, receivedAt: at, updatedAt: at };
}

/**
 * Rebuild the store from audit entries, replaying every move through the
 * workflow. Throws, naming the entry, if any entry records a move the
 * workflow does not allow.
 */
export function project(entries, workflow) {
  const state = emptyState();
  const byId = new Map();
  for (const entry of entries) {
    if (entry.action === "request.submitted") {
      const intake = entry.data?.intake;
      if (!intake || entry.request !== requestId(state.nextNumber) || state.keys[intake.externalId]) {
        throw new Error(`entry ${entry.seq} submits ${entry.request} out of order or twice`);
      }
      const request = requestFrom(entry.request, intake, workflow.initial, entry.at);
      state.requests.push(request);
      state.keys[intake.externalId] = request.id;
      byId.set(request.id, request);
      state.nextNumber += 1;
    } else if (entry.action === "request.moved") {
      const request = byId.get(entry.request);
      if (!request) throw new Error(`entry ${entry.seq} moves ${entry.request}, which was never submitted`);
      const { action, role, from, to, note } = entry.data ?? {};
      if (from !== request.status) throw new Error(`entry ${entry.seq} moves ${request.id} from "${from}", but it was "${request.status}"`);
      const decision = workflow.decide(request, action, role, note);
      if (!decision.ok || decision.to !== to) {
        throw new Error(`entry ${entry.seq} records a move the workflow does not allow: ${decision.reason ?? `${from} → ${to}`}`);
      }
      request.status = to;
      request.updatedAt = entry.at;
    } else {
      throw new Error(`entry ${entry.seq} has an unknown action "${entry.action}"`);
    }
    state.auditHead = { seq: entry.seq, hash: entry.hash };
  }
  return state;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// A field's own value only, never one inherited: a stored "__proto__" key is a field like any other.
const own = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.value;
const shown = (value) => (typeof value === "string" ? value : canonicalJson(value));

/** Name every field where `stored` and `replayed` differ, both ways, nested fields by their dotted path. */
function fieldDifferences(prefix, path, stored, replayed, found) {
  if (isObject(stored) && isObject(replayed)) {
    const keys = [...Object.keys(stored), ...Object.keys(replayed).filter((k) => !Object.hasOwn(stored, k))];
    for (const key of keys) fieldDifferences(prefix, path ? `${path}.${key}` : key, own(stored, key), own(replayed, key), found);
    return;
  }
  if (canonicalJson(stored) === canonicalJson(replayed)) return;
  const label = prefix ? `${prefix} ${path}` : path;
  if (stored === undefined) found.push(`${label} is missing from the store, the trail says ${shown(replayed)}`);
  else if (replayed === undefined) found.push(`${label} is ${shown(stored)} in the store, the trail records none`);
  else found.push(`${label} is ${shown(stored)} in the store, the trail says ${shown(replayed)}`);
}

/**
 * Every way a stored state differs from the state its audit trail implies
 * (`project`), naming the request and the field: every field of every
 * request, both ways, then the request number, the key index and the head.
 * The keyed head (`auditHeadMac`) is checked on its own, against the key.
 * An empty list means the store is exactly what the trail says.
 */
export function storeDifferences(stored, replayed) {
  const found = [];
  const byId = new Map(replayed.requests.map((r) => [r.id, r]));
  for (const request of stored.requests) {
    const rebuilt = byId.get(request.id);
    if (!rebuilt) found.push(`${request.id} is in ${STORE_FILE}, but no audit entry submits it`);
    else fieldDifferences(request.id, "", request, rebuilt, found);
    byId.delete(request.id);
  }
  for (const id of byId.keys()) found.push(`${id} is in the audit trail, but missing from ${STORE_FILE}`);
  if (found.length === 0 && stored.requests.map((r) => r.id).join() !== replayed.requests.map((r) => r.id).join()) {
    found.push(`the requests in ${STORE_FILE} are not in the order the trail submits them`);
  }
  const { requests: _s, auditHeadMac: _sm, ...storedRest } = stored;
  const { requests: _r, auditHeadMac: _rm, ...replayedRest } = replayed;
  fieldDifferences("", "", storedRest, replayedRest, found);
  return found;
}

/**
 * Replay the trail `text` through the workflow and compare the state it
 * implies with `stored`. Returns why they disagree, or null when the store is
 * exactly what the trail says. The trail is the record: a store edited by
 * hand, without a matching step in the trail, is named here whether or not
 * the trail is keyed.
 */
export function storeProblem(stored, text, workflow) {
  let replayed;
  try {
    replayed = project(parseAudit(text), workflow);
  } catch (error) {
    return `the audit trail does not replay through the workflow: ${error.message}`;
  }
  const found = storeDifferences(stored, replayed);
  return found.length === 0 ? null : `${STORE_FILE} does not match the audit trail: ${found.join("; ")}`;
}

/** The audit trail's text; a missing file is an empty trail. */
export async function readTrail(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

/**
 * Verify a data folder: the trail's chain against the head the store records
 * (or `recorded`, the state a running portal holds), the audit key and an
 * optional anchor; then, if the chain holds, the store in the folder against
 * the state the trail implies. `store` is null when the chain itself is
 * broken, and otherwise says whether the store matches.
 * @param {{ dataDir: string, workflow: object, key?: string, anchor?: string, recorded?: { auditHead: object, auditHeadMac?: string } }} options
 */
export async function verifyData({ dataDir, workflow, key, anchor, recorded }) {
  const stored = await readState(dataDir);
  const head = recorded ?? stored;
  const text = await readTrail(join(dataDir, AUDIT_FILE));
  const result = verifyAuditText(text, { expect: head.auditHead, expectMac: head.auditHeadMac, key, anchor });
  if (!result.ok) return { ...result, store: null };
  const problem = storeProblem(stored, text, workflow);
  if (!problem) return { ...result, store: { matches: true, reason: null } };
  return { ...result, ok: false, broken: { seq: null, line: null, reason: problem }, store: { matches: false, reason: problem } };
}

/**
 * Open the portal on a data folder.
 * `auditKey` (from `PORTAL_AUDIT_KEY`) keys every entry and the head the
 * store records: the trail and that head must already match it, and every
 * write carries their keyed hashes. A store missing, or with no keyed head,
 * beside a keyed trail that holds entries is refused, so the keyed head is
 * checked before the store is ever rebuilt from the trail. With the key or
 * without it, the trail is then replayed through the workflow and the store
 * must be exactly the state it implies, or the portal does not open.
 * @param {{ dataDir: string, now?: () => Date, workflowPath?: string, schemaPath?: string, auditKey?: string }} options
 */
export async function openPortal({ dataDir, now = () => new Date(), workflowPath = WORKFLOW_PATH, schemaPath = SCHEMA_PATH, auditKey }) {
  const workflow = await loadWorkflow(workflowPath);
  const validate = await loadIntakeValidator(schemaPath);
  const auditPath = join(dataDir, AUDIT_FILE);
  const key = auditKey || undefined;
  const audit = await openAuditLog(auditPath, { key });
  let state = await readState(dataDir);
  let recovered = 0;

  if (key) {
    const fresh = audit.head().seq === 0 && state.auditHead.seq === 0 && state.auditHeadMac === undefined && state.requests.length === 0;
    if (fresh) {
      // A new keyed folder: write its keyed empty head first, so even a stop
      // during the very first write leaves a keyed head to roll forward from.
      state = withHeadMac(emptyState(), key);
      await writeState(dataDir, state);
    } else if (state.auditHead.seq === 0 && state.auditHeadMac === undefined && audit.head().seq > 0) {
      throw new Error(`${STORE_FILE} is missing or records no keyed head, but the keyed audit trail holds ${audit.head().seq} entries: restore the folder from an export, or run "portal audit tag --expect <head>" with the head from your latest export`);
    } else {
      const problem = headMacProblem(state.auditHead, state.auditHeadMac, key);
      // A missing keyed head already names "portal audit tag", the command that adds one.
      if (problem) throw new Error(state.auditHeadMac === undefined ? problem : `${problem}: run "portal audit verify --data ${dataDir}"`);
    }
  }

  // The trail is written before the store. If a write was cut short between
  // the two, the trail is ahead: rebuild the store from it.
  if (audit.head().seq !== state.auditHead.seq || audit.head().hash !== state.auditHead.hash) {
    const entries = parseAudit(await readTrail(auditPath));
    const known = entries.find((e) => e.seq === state.auditHead.seq);
    const behind = state.auditHead.seq === 0 || (known && known.hash === state.auditHead.hash);
    if (!behind || state.auditHead.seq > audit.head().seq) {
      throw new Error(`the store and the audit trail disagree: run "portal audit verify --data ${dataDir}"`);
    }
    if (audit.keyed && !key) throw new Error("this audit trail is keyed: set PORTAL_AUDIT_KEY to rebuild the store from it");
    // A stop between the two writes leaves the trail one entry ahead, never
    // more. With a key, nothing further is rolled forward on trust.
    if (key && audit.head().seq - state.auditHead.seq > 1) {
      throw new Error(`the keyed audit trail is ${audit.head().seq - state.auditHead.seq} entries ahead of ${STORE_FILE}; a stop between two writes leaves one: run "portal audit verify --data ${dataDir}"`);
    }
    recovered = audit.head().seq - state.auditHead.seq;
    state = withHeadMac(project(entries, workflow), key);
    await writeState(dataDir, state);
  } else {
    // The trail is the record. Replay it and refuse a store that differs,
    // so a request moved, repriced or rewritten in requests.json alone,
    // without its step in the trail, is never acted on.
    const problem = storeProblem(state, await readTrail(auditPath), workflow);
    if (problem) throw new Error(`${problem}. The trail is the record: restore the folder from an export`);
  }

  const queue = createQueue();
  const stamp = () => now().toISOString();
  const find = (id) => state.requests.find((r) => r.id === id) ?? null;

  /** Apply one change: append to the trail, then replace the store. */
  let halted = null;
  async function commit(event, apply) {
    if (halted) throw halted;
    const entry = await audit.append({ at: stamp(), ...event });
    const next = structuredClone(state);
    apply(next, entry);
    next.auditHead = audit.head();
    const written = withHeadMac(next, key);
    try {
      await writeState(dataDir, written);
    } catch (error) {
      // The trail holds the change and the store does not. Stop taking
      // writes; opening the portal again rebuilds the store from the trail.
      halted = new Error(`the store could not be written (${error.message}); restart the portal to rebuild it from the audit trail`);
      throw halted;
    }
    state = written;
    return entry;
  }

  const portal = {
    dataDir,
    workflow,
    validate,
    recovered,
    auditPath,
    /** Whether the trail is keyed with an audit key. */
    keyed: audit.keyed,

    /** A copy of the current state. */
    snapshot: () => structuredClone(state),
    get: (id) => structuredClone(find(id)),
    list({ status } = {}) {
      return structuredClone(state.requests.filter((r) => status === undefined || r.status === status));
    },

    /**
     * Take one request in. A key seen before returns the request it created
     * and writes nothing.
     * @returns {Promise<{ ok: true, duplicate: boolean, request: object } | { ok: false, errors: { path: string, message: string }[] }>}
     */
    submit(body, { idempotencyKey = body?.externalId, actor } = {}) {
      return queue(async () => {
        const errors = intakeErrors(validate, body, idempotencyKey);
        if (errors.length > 0) return { ok: false, errors };
        const existing = state.keys[body.externalId];
        if (existing) return { ok: true, duplicate: true, request: structuredClone(find(existing)) };
        const id = requestId(state.nextNumber);
        const intake = Object.fromEntries(INTAKE_FIELDS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
        await commit({ actor: actor ?? `api:${body.source}`, action: "request.submitted", request: id, data: { intake } }, (next, entry) => {
          next.requests.push(requestFrom(id, intake, workflow.initial, entry.at));
          next.keys[body.externalId] = id;
          next.nextNumber += 1;
        });
        return { ok: true, duplicate: false, request: structuredClone(find(id)) };
      });
    },

    /**
     * Move a request through the workflow.
     * @returns {Promise<{ ok: true, request: object, entry: object } | { ok: false, code: "not-found" | "refused", reason: string, allowed: string[] }>}
     */
    act(id, { action, role, note = "", actor }) {
      return queue(async () => {
        const request = find(id);
        if (!request) return { ok: false, code: "not-found", reason: `no request ${id}`, allowed: [] };
        const decision = workflow.decide(request, action, role, note);
        if (!decision.ok) return { ok: false, code: "refused", reason: decision.reason, allowed: decision.allowed };
        const data = { action, role, from: request.status, to: decision.to };
        if (String(note).trim() !== "") data.note = String(note).trim();
        const entry = await commit({ actor: actor ?? `role:${role}`, action: "request.moved", request: id, data }, (next, e) => {
          const r = next.requests.find((x) => x.id === id);
          r.status = decision.to;
          r.updatedAt = e.at;
        });
        return { ok: true, request: structuredClone(find(id)), entry };
      });
    },

    /** Audit entries, newest first, optionally for one request. */
    async entries({ request, limit } = {}) {
      const all = parseAudit(await readTrail(auditPath));
      const chosen = all.filter((e) => request === undefined || e.request === request).reverse();
      return limit === undefined ? chosen : chosen.slice(0, limit);
    },

    /**
     * Verify the trail against the head the store recorded, the audit key
     * the portal was opened with (every entry and that head), and an
     * optional anchor kept elsewhere; then replay it and check that
     * requests.json in the data folder is exactly the state it implies.
     */
    verify: ({ anchor } = {}) => verifyData({ dataDir, workflow, key, anchor, recorded: state }),

    /** What the dashboard shows: counts by status, what waits on whom, totals. */
    summary() {
      const byStatus = Object.fromEntries(workflow.stateNames.map((s) => [s, 0]));
      for (const r of state.requests) byStatus[r.status] += 1;
      const waiting = state.requests
        .filter((r) => !workflow.isTerminal(r.status))
        .map((r) => ({ ...structuredClone(r), waitsOn: workflow.waitsOn(r.status) }))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      const open = state.requests.filter((r) => !workflow.isTerminal(r.status));
      const openValueCents = open.reduce((sum, r) => sum + (r.amountCents ?? 0), 0);
      return { total: state.requests.length, open: open.length, byStatus, waiting, openValueCents, auditEntries: state.auditHead.seq };
    },
  };
  return portal;
}

export { STORE_FORMAT };
