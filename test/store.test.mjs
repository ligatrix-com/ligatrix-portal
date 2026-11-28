import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GENESIS } from "../src/audit.mjs";
import { STORE_FILE, createQueue, emptyState, readState, requestId, validateState, writeFileAtomic, writeState } from "../src/store.mjs";
import { tempDir } from "../test-support/helpers.mjs";

test("a folder with no store is an empty portal", async () => {
  assert.deepEqual(await readState(await tempDir()), emptyState());
  assert.deepEqual(emptyState().auditHead, { seq: 0, hash: GENESIS });
});

test("an atomic write replaces the file and leaves no temporary file behind", async () => {
  const dir = await tempDir();
  const path = join(dir, "nested", "file.json");
  await writeFileAtomic(path, "one\n");
  await writeFileAtomic(path, "two\n");
  assert.equal(await readFile(path, "utf8"), "two\n");
  assert.deepEqual(await readdir(join(dir, "nested")), ["file.json"]);
});

test("the store round-trips and refuses a file that is not a portal store", async () => {
  const dir = await tempDir();
  const state = { ...emptyState(), nextNumber: 2, requests: [{ id: "REQ-0001", externalId: "crm:1", status: "submitted" }], keys: { "crm:1": "REQ-0001" } };
  await writeState(dir, state);
  assert.deepEqual(await readState(dir), state);
  await writeFile(join(dir, STORE_FILE), "{");
  await assert.rejects(readState(dir), /is not valid JSON/);
  await writeFile(join(dir, STORE_FILE), JSON.stringify({ ...state, format: "other/9" }));
  await assert.rejects(readState(dir), /format is "other\/9"/);
});

test("validation names a duplicate request and a key index that disagrees", () => {
  const base = emptyState();
  const r = { id: "REQ-0001", externalId: "crm:1", status: "submitted" };
  assert.deepEqual(validateState({ ...base, requests: [r, r], keys: { "crm:1": "REQ-0001" } }), ["request REQ-0001 appears twice", "the key index and the requests disagree"]);
  assert.deepEqual(validateState({ ...base, requests: [r], keys: {} }), ["request REQ-0001 is missing from the key index", "the key index and the requests disagree"]);
  assert.deepEqual(validateState({ ...base, nextNumber: 0 }), ["nextNumber must be a positive whole number"]);
  assert.deepEqual(validateState("x"), ["store must be a JSON object"]);
});

test("request numbers are padded and keep counting past 9999", () => {
  assert.equal(requestId(1), "REQ-0001");
  assert.equal(requestId(12345), "REQ-12345");
});

test("the queue runs one job at a time, in order, and survives a failing job", async () => {
  const queue = createQueue();
  const order = [];
  let running = 0;
  const job = (name, ms, fail = false) =>
    queue(async () => {
      running += 1;
      assert.equal(running, 1, "two jobs ran at once");
      await new Promise((r) => setTimeout(r, ms));
      order.push(name);
      running -= 1;
      if (fail) throw new Error(name);
      return name;
    });
  const results = await Promise.allSettled([job("a", 15), job("b", 1, true), job("c", 5)]);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
});
