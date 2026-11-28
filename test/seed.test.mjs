import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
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

test("clear removes only the portal's two files, and reset seeds again", async () => {
  const dir = await tempDir();
  await seed(dir);
  await writeFile(join(dir, "notes.txt"), "kept\n");
  await clear(dir);
  assert.deepEqual(await readdir(dir), ["notes.txt"]);
  const before = await tempDir();
  await seed(before);
  await reset(dir);
  assert.deepEqual(await files(dir), await files(before));
});
