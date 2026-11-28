// The portal end to end, over real HTTP, in a temporary folder:
// seed the demo data, take requests in through the intake API (new, repeated,
// invalid, unauthorised), walk one through every approval, verify the audit
// trail, export a handover package and restore it, then change one entry in
// the trail by hand and watch verify and export refuse it.
//
// Exits 1 if any step does not do what it should, so CI runs it on every push.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Writable } from "node:stream";
import { run } from "../src/cli.mjs";
import { openPortal } from "../src/portal.mjs";
import { createHandler, listen } from "../src/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "portal-example-"));
const data = join(work, "portal-data");
const TOKEN = "example-intake-token-not-for-production";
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
/** POST one body to the intake API and check the status it answers with. */
async function intake(label, body, { token = TOKEN, key = body.externalId, expected }) {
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

  const portal = await openPortal({ dataDir: data, now });
  ({ server, url } = await listen(createHandler({ portal, intakeToken: TOKEN, now }), { port: 0 }));
  const refund = JSON.parse(await readFile(join(root, "examples", "requests", "refund.json"), "utf8"));
  const purchase = JSON.parse(await readFile(join(root, "examples", "requests", "purchase.json"), "utf8"));

  const first = await intake("refund.json", refund, { expected: 201 });
  const again = await intake("refund.json, sent again", refund, { expected: 200 });
  if (again.id !== first.id || again.duplicate !== true) fail("the repeated request was not recognised");
  const { title: _title, ...untitled } = { ...refund, externalId: "crm:CS-88472" };
  await intake("refund with no title", untitled, { expected: 400 });
  await intake("refund, wrong token", refund, { token: "guessed", expected: 401 });
  const big = await intake("purchase.json, $7,850.00", purchase, { expected: 201 });

  print(`\n$ approve ${big.id}: operations, manager, finance\n`);
  const path = [];
  for (const [action, role] of [["triage", "operations"], ["approve", "manager"], ["approve", "finance"]]) {
    const res = await fetch(`${url}/api/requests/${big.id}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ action, role, note: role === "finance" ? "Within the capital budget" : "" }),
    });
    const reply = await res.json();
    if (res.status !== 200) fail(`${action} by ${role} answered ${res.status}: ${JSON.stringify(reply)}`);
    path.push(reply.request.status);
  }
  print(`200 ${["submitted", ...path].join(" → ")}\n`);
  if (path.join() !== "in_review,finance_review,approved") fail(`the purchase took the path ${path.join(" → ")}`);

  const skip = await fetch(`${url}/api/requests/${first.id}/actions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ action: "fulfil", role: "operations" }),
  });
  print(`\n$ fulfil ${first.id} before anyone approved it\n${skip.status} ${(await skip.json()).errors[0].message}\n`);
  if (skip.status !== 409) fail(`fulfilling an unapproved request answered ${skip.status}`);

  await portalCommand(["audit", "verify"], 0);
  await portalCommand(["export", "--out", "handover"], 0);

  print("\n$ node handover/code/scripts/restore.mjs handover/data restored\n");
  const restore = await promisify(execFile)(process.execPath, [join(work, "handover", "code", "scripts", "restore.mjs"), join(work, "handover", "data"), join(work, "restored")]);
  print(restore.stdout);
  if (!restore.stdout.includes("matches the export")) fail("the restore did not match the export");

  print("\n# Now skip the finance step in the trail, as a quiet edit would.\n");
  const trail = join(data, "audit.jsonl");
  const lines = (await readFile(trail, "utf8")).split("\n");
  const index = lines.findIndex((line) => line.includes(`"request":"${big.id}"`) && line.includes('"to":"finance_review"'));
  if (index < 0) fail("the manager's approval is not in the trail");
  lines[index] = lines[index].replace('"to":"finance_review"', '"to":"approved"');
  await writeFile(trail, lines.join("\n"));
  await portalCommand(["audit", "verify"], 1);
  await portalCommand(["export", "--out", "handover-2"], 1);

  print("\nEvery step did what it should.\n");
} catch (error) {
  process.stderr.write(`\nexample failed: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  server?.close();
  await rm(work, { recursive: true, force: true });
}
