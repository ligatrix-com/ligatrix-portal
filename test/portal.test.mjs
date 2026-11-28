import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GENESIS, headMac, parseAudit } from "../src/audit.mjs";
import { openPortal, project } from "../src/portal.mjs";
import { seed } from "../src/seed.mjs";
import { AUDIT_FILE, STORE_FILE } from "../src/store.mjs";
import { emptyPortal, intake, seededPortal, steppingClock, tempDir } from "../test-support/helpers.mjs";

const auditLines = async (portal) => (await readFile(portal.auditPath, "utf8")).trim().split("\n").length;

test("an accepted request is stored, numbered and written to the trail", async () => {
  const portal = await emptyPortal();
  const result = await portal.submit(intake());
  assert.equal(result.ok, true);
  assert.equal(result.duplicate, false);
  assert.equal(result.request.id, "REQ-0001");
  assert.equal(result.request.status, "submitted");
  assert.equal(result.request.receivedAt, "2026-11-27T09:00:00.000Z");
  const [entry] = await portal.entries();
  assert.equal(entry.action, "request.submitted");
  assert.equal(entry.actor, "api:crm");
  assert.deepEqual(entry.data.intake, intake());
  assert.equal((await portal.submit(intake({ externalId: "crm:CS-1002" }))).request.id, "REQ-0002");
});

test("the same key twice returns the first request and writes nothing", async () => {
  const portal = await emptyPortal();
  const first = await portal.submit(intake());
  const before = await readFile(portal.auditPath, "utf8");
  const again = await portal.submit(intake({ title: "A different title, same key" }));
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.request, first.request);
  assert.equal(await readFile(portal.auditPath, "utf8"), before);
  assert.equal(portal.snapshot().requests.length, 1);
});

test("twenty simultaneous submissions of one key create one request", async () => {
  const portal = await emptyPortal();
  const results = await Promise.all(Array.from({ length: 20 }, () => portal.submit(intake())));
  assert.equal(results.filter((r) => !r.duplicate).length, 1);
  assert.equal(new Set(results.map((r) => r.request.id)).size, 1);
  assert.equal(await auditLines(portal), 1);
});

test("simultaneous submissions of different keys get distinct, gapless numbers", async () => {
  const portal = await emptyPortal();
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => portal.submit(intake({ externalId: `crm:CS-${2000 + i}` }))));
  assert.deepEqual(results.map((r) => r.request.id).sort(), Array.from({ length: 12 }, (_, i) => `REQ-${String(i + 1).padStart(4, "0")}`));
  assert.equal((await portal.verify()).ok, true);
});

test("a refused request writes nothing", async () => {
  const portal = await emptyPortal();
  assert.deepEqual((await portal.submit(intake({ amountCents: -5 }))).errors.map((e) => e.path), ["/amountCents"]);
  assert.deepEqual((await portal.submit(intake({ externalId: "helpdesk:T-1" }))).errors, [{ path: "/externalId", message: 'must start with its source, "crm:"' }]);
  assert.deepEqual((await portal.submit(intake(), { idempotencyKey: "crm:other" })).errors, [{ path: "/externalId", message: "does not equal the Idempotency-Key header" }]);
  assert.match((await portal.submit(intake(), { idempotencyKey: "" })).errors[0].message, /Idempotency-Key header is required/);
  assert.equal(portal.snapshot().requests.length, 0);
  assert.equal(await readFile(portal.auditPath, "utf8").catch(() => ""), "");
});

test("moves follow the workflow; a refused or unknown move writes nothing", async () => {
  const portal = await emptyPortal();
  const { request } = await portal.submit(intake({ amountCents: 750000 }));
  const refused = await portal.act(request.id, { action: "approve", role: "manager" });
  assert.deepEqual(refused, { ok: false, code: "refused", reason: 'Department manager cannot "approve" a request that is submitted', allowed: [] });
  assert.equal((await portal.act("REQ-9999", { action: "triage", role: "operations" })).code, "not-found");
  assert.equal(await auditLines(portal), 1);

  for (const [action, role, to] of [["triage", "operations", "in_review"], ["approve", "manager", "finance_review"], ["approve", "finance", "approved"], ["fulfil", "operations", "fulfilled"]]) {
    const moved = await portal.act(request.id, { action, role, note: action === "approve" ? "  within budget  " : "" });
    assert.equal(moved.ok, true, `${action} by ${role}`);
    assert.equal(moved.request.status, to);
  }
  const moves = (await portal.entries({ request: request.id })).filter((e) => e.action === "request.moved").reverse();
  assert.deepEqual(moves.map((e) => `${e.data.from}>${e.data.to}`), ["submitted>in_review", "in_review>finance_review", "finance_review>approved", "approved>fulfilled"]);
  assert.equal(moves[1].data.note, "within budget");
  assert.equal("note" in moves[0].data, false);
  assert.equal((await portal.act(request.id, { action: "reject", role: "operations", note: "late" })).code, "refused");
});

test("replaying the trail rebuilds exactly the store", async () => {
  const portal = await seededPortal();
  const entries = parseAudit(await readFile(portal.auditPath, "utf8"));
  assert.deepEqual(project(entries, portal.workflow), portal.snapshot());
});

test("replaying refuses a trail holding a move the workflow forbids", async () => {
  const portal = await emptyPortal();
  const { request } = await portal.submit(intake());
  const entries = parseAudit(await readFile(portal.auditPath, "utf8"));
  const forged = { seq: 2, at: "2026-11-27T10:00:00.000Z", actor: "role:requester", action: "request.moved", request: request.id, data: { action: "fulfil", role: "requester", from: "submitted", to: "fulfilled" } };
  assert.throws(() => project([...entries, forged], portal.workflow), /entry 2 records a move the workflow does not allow/);
  assert.throws(() => project([...entries, { ...forged, data: { ...forged.data, from: "approved" } }], portal.workflow), /from "approved", but it was "submitted"/);
  assert.throws(() => project([...entries, { ...forged, request: "REQ-0042" }], portal.workflow), /REQ-0042, which was never submitted/);
  assert.throws(() => project([...entries, { ...entries[0], seq: 2 }], portal.workflow), /out of order or twice/);
});

test("if the store was not written after the trail, opening rebuilds it from the trail", async () => {
  const portal = await emptyPortal();
  await portal.submit(intake());
  const behind = await readFile(join(portal.dataDir, STORE_FILE), "utf8");
  await portal.submit(intake({ externalId: "crm:CS-1002" }));
  await writeFile(join(portal.dataDir, STORE_FILE), behind);
  const reopened = await openPortal({ dataDir: portal.dataDir, now: steppingClock() });
  assert.equal(reopened.recovered, 1);
  assert.equal(reopened.snapshot().requests.length, 2);
  assert.equal((await reopened.verify()).ok, true);
});

test("a store and trail that disagree are refused, not merged", async () => {
  const portal = await emptyPortal();
  await portal.submit(intake());
  const state = JSON.parse(await readFile(join(portal.dataDir, STORE_FILE), "utf8"));
  await writeFile(join(portal.dataDir, STORE_FILE), JSON.stringify({ ...state, auditHead: { seq: 1, hash: "f".repeat(64) } }));
  await assert.rejects(openPortal({ dataDir: portal.dataDir }), /the store and the audit trail disagree/);
  await writeFile(join(portal.dataDir, STORE_FILE), JSON.stringify({ ...state, auditHead: { seq: 5, hash: "f".repeat(64) } }));
  await assert.rejects(openPortal({ dataDir: portal.dataDir }), /disagree/);
  await rm(join(portal.dataDir, AUDIT_FILE));
  await writeFile(join(portal.dataDir, STORE_FILE), JSON.stringify(state));
  await assert.rejects(openPortal({ dataDir: portal.dataDir }), /disagree/, "a store whose trail was deleted");
});

test("when the store cannot be written the portal stops taking changes, and reopening recovers", async () => {
  const portal = await emptyPortal();
  await portal.submit(intake());
  const store = join(portal.dataDir, STORE_FILE);
  await rm(store);
  await mkdir(join(store, "blocked"), { recursive: true }); // a folder where the file should be
  await assert.rejects(portal.submit(intake({ externalId: "crm:CS-1002" })), /the store could not be written/);
  await assert.rejects(portal.act("REQ-0001", { action: "triage", role: "operations" }), /the store could not be written/);
  assert.equal(await auditLines(portal), 2, "the trail kept the change, and only that one");
  await rm(store, { recursive: true });
  const reopened = await openPortal({ dataDir: portal.dataDir });
  assert.equal(reopened.recovered, 2);
  assert.deepEqual(reopened.list().map((r) => r.externalId), ["crm:CS-1001", "crm:CS-1002"]);
});

const KEY = "test-audit-key-not-a-real-one";

test("a new keyed folder gets a keyed empty head at once, and every write keys the head it records", async () => {
  const portal = await emptyPortal({ auditKey: KEY });
  const empty = JSON.parse(await readFile(join(portal.dataDir, STORE_FILE), "utf8"));
  assert.deepEqual([empty.auditHead.seq, empty.auditHeadMac], [0, headMac({ seq: 0, hash: GENESIS }, KEY)]);
  await portal.submit(intake());
  const state = JSON.parse(await readFile(join(portal.dataDir, STORE_FILE), "utf8"));
  assert.equal(state.auditHeadMac, headMac(state.auditHead, KEY));
  assert.equal((await portal.verify()).ok, true);
  const plain = await emptyPortal();
  await plain.submit(intake());
  assert.equal("auditHeadMac" in JSON.parse(await readFile(join(plain.dataDir, STORE_FILE), "utf8")), false, "no key, no field");
});

test("keyed: a stop between the two writes is rolled forward; a store further behind, or missing, is refused", async () => {
  const portal = await emptyPortal({ auditKey: KEY });
  await portal.submit(intake());
  const store = join(portal.dataDir, STORE_FILE);
  const afterOne = await readFile(store, "utf8");
  await portal.submit(intake({ externalId: "crm:CS-1002" }));
  await writeFile(store, afterOne); // the trail holds entry 2, the store stopped at entry 1
  await assert.rejects(openPortal({ dataDir: portal.dataDir }), /this audit trail is keyed: set PORTAL_AUDIT_KEY to rebuild the store from it/, "not without the key");
  const reopened = await openPortal({ dataDir: portal.dataDir, auditKey: KEY });
  assert.equal(reopened.recovered, 1);
  assert.equal((await reopened.verify()).ok, true);

  await reopened.submit(intake({ externalId: "crm:CS-1003" }));
  await writeFile(store, afterOne);
  await assert.rejects(openPortal({ dataDir: portal.dataDir, auditKey: KEY }), /the keyed audit trail is 2 entries ahead of requests\.json/);
  await rm(store);
  await assert.rejects(openPortal({ dataDir: portal.dataDir, auditKey: KEY }), /requests\.json is missing or records no keyed head, but the keyed audit trail holds 3 entries/);
});

test("keyed: the round-2 cut (last entry deleted, head and request set back) will not open", async () => {
  const dataDir = await tempDir();
  await seed(dataDir, { auditKey: KEY });
  const lines = (await readFile(join(dataDir, AUDIT_FILE), "utf8")).split("\n").filter(Boolean);
  const cut = JSON.parse(lines.pop());
  await writeFile(join(dataDir, AUDIT_FILE), `${lines.join("\n")}\n`);
  const last = JSON.parse(lines.at(-1));
  const state = JSON.parse(await readFile(join(dataDir, STORE_FILE), "utf8"));
  const request = state.requests.find((r) => r.id === cut.request);
  Object.assign(request, { status: cut.data.from, updatedAt: request.receivedAt });
  await writeFile(join(dataDir, STORE_FILE), JSON.stringify({ ...state, auditHead: { seq: last.seq, hash: last.hash } }));
  await assert.rejects(openPortal({ dataDir, auditKey: KEY }), /the head requests\.json records \(entry 62\) does not match the audit key/);
  await writeFile(join(dataDir, STORE_FILE), JSON.stringify({ ...state, auditHead: { seq: last.seq, hash: last.hash }, auditHeadMac: last.mac }));
  await assert.rejects(openPortal({ dataDir, auditKey: KEY }), /does not match the audit key/, "entry 62's own keyed hash does not stand in for the head's");
  const { auditHeadMac: _tag, ...untagged } = state;
  await writeFile(join(dataDir, STORE_FILE), JSON.stringify({ ...untagged, auditHead: { seq: 0, hash: GENESIS }, requests: [], keys: {}, nextNumber: 1 }));
  await assert.rejects(openPortal({ dataDir, auditKey: KEY }), /records no keyed head, but the keyed audit trail holds 62 entries/, "a head set back to the start");
});

test("the summary counts by status, oldest waiting first, with open value", async () => {
  const portal = await seededPortal();
  const s = portal.summary();
  assert.equal(s.total, 22);
  assert.equal(s.open, 14);
  assert.equal(s.auditEntries, 63);
  assert.equal(s.openValueCents, 2921750);
  assert.deepEqual(s.byStatus, { submitted: 4, in_review: 4, changes_requested: 1, finance_review: 2, approved: 3, fulfilled: 5, rejected: 2, withdrawn: 1 });
  assert.equal(s.waiting.length, 14);
  assert.ok(s.waiting.every((r, i, all) => i === 0 || all[i - 1].updatedAt <= r.updatedAt));
  assert.deepEqual(new Set(s.waiting.map((r) => r.waitsOn)), new Set(["operations", "manager", "requester", "finance"]));
  assert.equal(portal.list({ status: "finance_review" }).length, 2);
  assert.equal((await portal.entries({ limit: 3 })).length, 3);
});
