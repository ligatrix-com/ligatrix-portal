// The portal: intake, approvals and the audit trail, behind one queue.
//
// Every change is first appended to the audit trail and then applied to the
// store, one change at a time. The store is a projection of the trail: replay
// the trail through the workflow and you get the store back, which is how a
// restore proves it lost nothing (see `project`).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { headMacProblem, openAuditLog, parseAudit, verifyAudit } from "./audit.mjs";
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

/**
 * Open the portal on a data folder.
 * `auditKey` (from `PORTAL_AUDIT_KEY`) keys every entry and the head the
 * store records: the trail and that head must already match it, and every
 * write carries their keyed hashes. A store missing, or with no keyed head,
 * beside a keyed trail that holds entries is refused, so the keyed head is
 * checked before the store is ever rebuilt from the trail.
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
      throw new Error(`${STORE_FILE} is missing or records no keyed head, but the keyed audit trail holds ${audit.head().seq} entries: restore the folder from an export`);
    } else {
      const problem = headMacProblem(state.auditHead, state.auditHeadMac, key);
      if (problem) throw new Error(`${problem}: run "portal audit verify --data ${dataDir}"`);
    }
  }

  // The trail is written before the store. If a write was cut short between
  // the two, the trail is ahead: rebuild the store from it.
  if (audit.head().seq !== state.auditHead.seq || audit.head().hash !== state.auditHead.hash) {
    const entries = parseAudit(await readFile(auditPath, "utf8").catch(() => ""));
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
      const all = parseAudit(await readFile(auditPath, "utf8").catch(() => ""));
      const chosen = all.filter((e) => request === undefined || e.request === request).reverse();
      return limit === undefined ? chosen : chosen.slice(0, limit);
    },

    /**
     * Verify the trail against the head the store recorded, the audit key
     * the portal was opened with (every entry and that head), and an
     * optional anchor kept elsewhere.
     */
    verify: ({ anchor } = {}) => verifyAudit(auditPath, { expect: state.auditHead, expectMac: state.auditHeadMac, key, anchor }),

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
