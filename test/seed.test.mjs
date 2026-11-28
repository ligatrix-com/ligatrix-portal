import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadWorkflow } from "../src/workflow.mjs";
import { WORKFLOW_PATH, openPortal } from "../src/portal.mjs";
import { SEED_REQUESTS, clear, reset, seed, seedBody } from "../src/seed.mjs";
import { AUDIT_FILE, STORE_FILE } from "../src/store.mjs";
import { tempDir } from "../test-support/helpers.mjs";

const files = async (dir) => Promise.all([STORE_FILE, AUDIT_FILE].map((f) => readFile(join(dir, f), "utf8")));

test("seeding writes the same bytes every time", async () => {
  const [a, b] = [await tempDir(), await tempDir()];
  await seed(a);
  await seed(b);
  assert.deepEqual(await files(a), await files(b));
  const portal = await openPortal({ dataDir: a });
  assert.equal(portal.snapshot().requests.length, SEED_REQUESTS.length);
  assert.equal((await portal.verify()).ok, true);
});

test("the demo data puts a request in every state and is labelled as invented", async () => {
  const dir = await tempDir();
  const state = await seed(dir);
  const workflow = await loadWorkflow(WORKFLOW_PATH);
  assert.deepEqual(new Set(state.requests.map((r) => r.status)), new Set(workflow.stateNames));
  for (const row of SEED_REQUESTS) assert.match(seedBody(row).requester.email, /@corvane\.example$/);
  assert.match(await readFile(new URL("../src/seed.mjs", import.meta.url), "utf8"), /fictional/);
});

test("seeding refuses a folder that already holds requests", async () => {
  const dir = await tempDir();
  await seed(dir);
  await assert.rejects(seed(dir), /already holds requests; use reset/);
});

test("clear removes only the portal's three files, and reset seeds again", async () => {
  const dir = await tempDir();
  await reset(dir);
  await writeFile(join(dir, "notes.txt"), "kept\n");
  await clear(dir);
  assert.deepEqual(await readdir(dir), ["notes.txt"]);
  const before = await tempDir();
  await seed(before);
  await reset(dir);
  assert.deepEqual(await files(dir), await files(before));
});

test("without a key the demo trail is byte for byte the one 0.1.0 wrote: head 561117c85efa…", async () => {
  const dir = await tempDir();
  const state = await seed(dir);
  assert.equal(state.auditHead.seq, 63);
  assert.match(state.auditHead.hash, /^561117c85efa/);
  assert.doesNotMatch(await readFile(join(dir, AUDIT_FILE), "utf8"), /"mac"/);
});

test("reset writes new random demo credentials, readable by their owner only, one per role and all different", async () => {
  const dir = await tempDir();
  const { credentials: first } = await reset(dir);
  assert.equal((await stat(join(dir, "credentials.json"))).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(first.approverTokens), ["requester", "operations", "manager", "finance"]);
  const all = [first.intakeToken, ...Object.values(first.approverTokens)];
  assert.equal(new Set(all).size, 5);
  for (const token of all) assert.match(token, /^[a-z]+-[0-9a-f]{36}$/);
  const { credentials: second } = await reset(dir);
  assert.notEqual(second.intakeToken, first.intakeToken, "a reset never repeats a credential");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "credentials.json"), "utf8")).intakeToken, second.intakeToken);
});

test("a keyed seed carries a keyed hash on every entry, and opening it needs the same key", async () => {
  const dir = await tempDir();
  await seed(dir, { auditKey: "test-audit-key-not-a-real-one" });
  const lines = (await readFile(join(dir, AUDIT_FILE), "utf8")).trim().split("\n");
  assert.equal(lines.filter((line) => /"mac":"[0-9a-f]{64}"/.test(line)).length, 63);
  assert.equal((await (await openPortal({ dataDir: dir, auditKey: "test-audit-key-not-a-real-one" })).verify()).ok, true);
  await assert.rejects(openPortal({ dataDir: dir, auditKey: "a-different-key" }), /entry 1 \(line 1\) does not match the audit key/);
  assert.equal((await openPortal({ dataDir: dir })).keyed, true);
});
