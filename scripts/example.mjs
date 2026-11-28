// The portal end to end, over real HTTP, in a temporary folder:
// seed the demo data and its credentials, take requests in through the
// intake API (new, repeated, invalid, unauthorised), refuse a step sent with
// the intake token or as another role, walk one request through every
// approval with each role's own credential, verify the audit trail, export a
// handover package and restore it. Then skip a finance step in requests.json
// alone and watch verify and export refuse it; then skip one in the trail by
// hand and watch them refuse that; then finish that edit, recomputing every
// hash and the store's head, and watch the replay through the workflow and
// the head kept in the export each refuse it.
//
// Exits 1 if any step does not do what it should, so CI runs it on every push.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Writable } from "node:stream";
import { entryHash } from "../src/audit.mjs";
import { run } from "../src/cli.mjs";
import { readDemoCredentials } from "../src/credentials.mjs";
import { openPortal } from "../src/portal.mjs";
import { createHandler, listen } from "../src/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "portal-example-"));
const data = join(work, "portal-data");
let tick = Date.parse("2026-11-28T09:00:00Z");
const now = () => new Date((tick += 60000));
const print = (text) => process.stdout.write(text);
const fail = (message) => {
  throw new Error(message);
};

/** Run a `portal` command in-process, print what it prints, check its exit code. */
async function portalCommand(args, expected) {
  print(`\n$ portal ${args.join(" ")}\n`);
  let text = "";
  const sink = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      done();
    },
  });
  const code = await run([...args, "--data", data], { stdout: sink, stderr: sink, cwd: work, now, env: {} });
  print(text.replaceAll(`${work}/`, "").replaceAll(work, "."));
  if (code !== expected) fail(`"portal ${args.join(" ")}" exited ${code}, expected ${expected}`);
  return text;
}

let url;
let credentials;
/** POST one body to the intake API and check the status it answers with. */
async function intake(label, body, { token = credentials.intakeToken, key = body.externalId, expected }) {
  print(`\n$ POST /api/requests  ${label}\n`);
  const headers = { "Content-Type": "application/json", "Idempotency-Key": key };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${url}/api/requests`, { method: "POST", headers, body: JSON.stringify(body) });
  const reply = await res.json();
  const said = reply.errors ? reply.errors.map((e) => `${e.path ? `${e.path} ` : ""}${e.message}`).join("; ") : `${reply.id} ${reply.duplicate ? "duplicate: nothing written" : reply.status}`;
  print(`${res.status} ${said}\n`);
  if (res.status !== expected) fail(`intake "${label}" answered ${res.status}, expected ${expected}`);
  return reply;
}

let server;
try {
  await portalCommand(["reset"], 0);
  // The demo credentials reset just wrote: one intake token, one per role.
  credentials = await readDemoCredentials(data);
  const { intakeToken, approverTokens } = credentials;

  /** POST a step with a bearer credential; print and check the answer. */
  async function step(id, body, token, expected) {
    const res = await fetch(`${url}/api/requests/${id}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const reply = await res.json();
    if (res.status !== expected) fail(`${body.action} on ${id} answered ${res.status}, expected ${expected}: ${JSON.stringify(reply)}`);
    return { status: res.status, reply };
  }

  const portal = await openPortal({ dataDir: data, now });
  ({ server, url } = await listen(createHandler({ portal, intakeToken, approverTokens, now }), { port: 0 }));
  const refund = JSON.parse(await readFile(join(root, "examples", "requests", "refund.json"), "utf8"));
  const purchase = JSON.parse(await readFile(join(root, "examples", "requests", "purchase.json"), "utf8"));

  const first = await intake("refund.json", refund, { expected: 201 });
  const again = await intake("refund.json, sent again", refund, { expected: 200 });
  if (again.id !== first.id || again.duplicate !== true) fail("the repeated request was not recognised");
  const { title: _title, ...untitled } = { ...refund, externalId: "crm:CS-88472" };
  await intake("refund with no title", untitled, { expected: 400 });
  await intake("refund, wrong token", refund, { token: "guessed", expected: 401 });
  const big = await intake("purchase.json, $7,850.00", purchase, { expected: 201 });

  print(`\n$ approve ${big.id} with the intake token\n`);
  const withIntake = await step(big.id, { action: "triage", role: "operations" }, intakeToken, 403);
  print(`${withIntake.status} ${withIntake.reply.errors[0].message}\n`);

  print(`\n$ approve ${big.id}: operations, then the manager, each with its own credential\n`);
  const path = [];
  for (const [action, role] of [["triage", "operations"], ["approve", "manager"]]) {
    path.push((await step(big.id, { action }, approverTokens[role], 200)).reply.request.status);
  }
  print(`200 ${["submitted", ...path].join(" → ")}\n`);

  print(`\n$ approve ${big.id} as finance, with the manager's credential\n`);
  const asFinance = await step(big.id, { action: "approve", role: "finance", note: "Within the capital budget" }, approverTokens.manager, 403);
  print(`${asFinance.status} ${asFinance.reply.errors[0].message}\n`);

  print(`\n$ approve ${big.id} with the finance lead's credential\n`);
  const done = await step(big.id, { action: "approve", note: "Within the capital budget" }, approverTokens.finance, 200);
  path.push(done.reply.request.status);
  print(`200 ${path.at(-2)} → ${path.at(-1)}, written as api:finance\n`);
  if (path.join() !== "in_review,finance_review,approved") fail(`the purchase took the path ${path.join(" → ")}`);

  const skip = await step(first.id, { action: "fulfil" }, approverTokens.operations, 409);
  print(`\n$ fulfil ${first.id} before anyone approved it\n${skip.status} ${skip.reply.errors[0].message}\n`);

  await portalCommand(["audit", "verify"], 0);
  await portalCommand(["export", "--out", "handover"], 0);

  print("\n$ node handover/code/scripts/restore.mjs handover/data restored\n");
  const restore = await promisify(execFile)(process.execPath, [join(work, "handover", "code", "scripts", "restore.mjs"), join(work, "handover", "data"), join(work, "restored")]);
  print(restore.stdout);
  if (!restore.stdout.includes("matches the export")) fail("the restore did not match the export");

  print("\n# Now skip a finance step in requests.json alone, as a quiet edit would.\n");
  const storePath = join(data, "requests.json");
  const storeText = await readFile(storePath, "utf8");
  const edited = JSON.parse(storeText);
  const waiting = edited.requests.find((r) => r.status === "finance_review");
  if (!waiting) fail("no demo request waits on finance");
  waiting.status = "approved";
  await writeFile(storePath, JSON.stringify(edited, null, 2));
  await portalCommand(["audit", "verify"], 1);
  await portalCommand(["export", "--out", "handover-2"], 1);
  await writeFile(storePath, storeText);

  print("\n# Now skip the finance step in the trail instead.\n");
  const trail = join(data, "audit.jsonl");
  const lines = (await readFile(trail, "utf8")).split("\n");
  const index = lines.findIndex((line) => line.includes(`"request":"${big.id}"`) && line.includes('"to":"finance_review"'));
  if (index < 0) fail("the manager's approval is not in the trail");
  lines[index] = lines[index].replace('"to":"finance_review"', '"to":"approved"');
  await writeFile(trail, lines.join("\n"));
  await portalCommand(["audit", "verify"], 1);
  await portalCommand(["export", "--out", "handover-3"], 1);

  print("\n# Now finish that edit: recompute every later hash and the head.\n");
  const entries = lines.filter(Boolean).map((line) => JSON.parse(line));
  for (let i = index; i < entries.length; i++) {
    entries[i].prev = entries[i - 1].hash;
    entries[i].hash = entryHash(entries[i]);
  }
  await writeFile(trail, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const store = JSON.parse(await readFile(join(data, "requests.json"), "utf8"));
  store.auditHead = { seq: entries.at(-1).seq, hash: entries.at(-1).hash };
  await writeFile(join(data, "requests.json"), JSON.stringify(store, null, 2));
  // The chain now holds: every hash and the store's head were rewritten
  // together. Replaying the trail through the workflow still refuses the
  // skipped step, and the head written down at the export, kept where this
  // edit cannot reach, refuses the rewrite as well.
  await portalCommand(["audit", "verify"], 1);
  const kept = JSON.parse(await readFile(join(work, "handover", "data", "export.json"), "utf8")).auditHead.hash;
  print("\n# The head kept from the export catches the rewrite too:\n");
  await portalCommand(["audit", "verify", "--expect", kept], 1);

  print("\nEvery step did what it should.\n");
} catch (error) {
  process.stderr.write(`\nexample failed: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  server?.close();
  await rm(work, { recursive: true, force: true });
}
