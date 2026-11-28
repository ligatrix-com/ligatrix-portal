// Shared test helpers (kept outside test/ so the runner does not load them as
// a test file): throwaway data folders, a seeded portal, a running server and
// an in-process runner for the CLI that captures its output.

import { after } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { run } from "../src/cli.mjs";
import { openPortal } from "../src/portal.mjs";
import { seed } from "../src/seed.mjs";
import { createHandler, listen } from "../src/server.mjs";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const TOKEN = "test-intake-token-0123456789";
/** One approval credential per role, as PORTAL_APPROVER_TOKENS would give them. */
export const APPROVERS = Object.freeze({
  requester: "test-requester-credential",
  operations: "test-operations-credential",
  manager: "test-manager-credential",
  finance: "test-finance-credential",
});

const made = [];
const servers = [];
after(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A fresh, empty temporary folder, removed when the test file ends. */
export async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "portal-test-"));
  made.push(dir);
  return dir;
}

/** A clock that starts at `iso` and moves one minute on every reading. */
export function steppingClock(iso = "2026-11-27T09:00:00Z") {
  let t = Date.parse(iso);
  return () => {
    const d = new Date(t);
    t += 60000;
    return d;
  };
}

/** An empty portal on a fresh data folder. */
export async function emptyPortal(options = {}) {
  const dataDir = await tempDir();
  return openPortal({ dataDir, now: steppingClock(), ...options });
}

/** A portal holding the Corvane demo data. */
export async function seededPortal() {
  const dataDir = await tempDir();
  await seed(dataDir);
  return openPortal({ dataDir, now: steppingClock() });
}

/** A valid intake body; `overrides` replace its fields. */
export function intake(overrides = {}) {
  return {
    externalId: "crm:CS-1001",
    source: "crm",
    type: "refund",
    title: "Refund for a returned order",
    requester: { role: "Customer service lead", email: "service@corvane.example" },
    amountCents: 12500,
    currency: "USD",
    occurredAt: "2026-11-27T08:15:00Z",
    ...overrides,
  };
}

/** A running server on a free port, closed when the test file ends. */
export async function startServer(portal, options = {}) {
  const handler = createHandler({ portal, intakeToken: TOKEN, approverTokens: APPROVERS, cookieSecret: "test-cookie-secret", ...options });
  const { server, url } = await listen(handler, { port: 0 });
  servers.push(server);
  return url;
}

/** POST a JSON body to the intake API. */
export function postIntake(url, body, { token = TOKEN, key = body?.externalId, headers = {} } = {}) {
  const h = { "Content-Type": "application/json", ...headers };
  if (token !== null) h.Authorization = `Bearer ${token}`;
  if (key !== null && key !== undefined) h["Idempotency-Key"] = key;
  return fetch(`${url}/api/requests`, { method: "POST", headers: h, body: typeof body === "string" ? body : JSON.stringify(body) });
}

/** Headers for an API call with `role`'s approval credential, or with `token`. */
export function asRole(role, { token = APPROVERS[role], json = false } = {}) {
  return { Authorization: `Bearer ${token}`, ...(json ? { "Content-Type": "application/json" } : {}) };
}

/** POST a step to the actions API; `credential` is a role name or `{ token }`. */
export function postAction(url, id, body, credential) {
  const headers = typeof credential === "string" ? asRole(credential, { json: true }) : asRole(null, { token: credential.token, json: true });
  return fetch(`${url}/api/requests/${id}/actions`, { method: "POST", headers, body: JSON.stringify(body) });
}

/** Sign in through the form; returns the Cookie header value. */
export async function signIn(url, role) {
  const res = await fetch(`${url}/sign-in`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ role, next: "/" }),
    redirect: "manual",
  });
  return res.headers.get("set-cookie").split(";")[0];
}

/** The form token shown on a page. */
export function formToken(html) {
  return /name="csrf" value="([0-9a-f]+)"/.exec(html)?.[1];
}

class Capture extends Writable {
  text = "";
  _write(chunk, _encoding, callback) {
    this.text += chunk;
    callback();
  }
}

/**
 * Run the CLI in-process and capture what it prints. `onListen` is called if
 * `start` starts listening; closing its server ends the run.
 */
export async function cli(args, { cwd = ROOT, env = {}, onListen } = {}) {
  const stdout = new Capture();
  const stderr = new Capture();
  const code = await run(args, { stdout, stderr, cwd, env: { PATH: process.env.PATH, ...env }, now: steppingClock(), onListen });
  return { code, stdout: stdout.text, stderr: stderr.text };
}
