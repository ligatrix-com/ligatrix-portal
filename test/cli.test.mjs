import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GENESIS, entryHash } from "../src/audit.mjs";
import { VERSION } from "../src/cli.mjs";
import { exportHandover } from "../src/export.mjs";
import { openPortal } from "../src/portal.mjs";
import { ROOT, cli, tempDir } from "../test-support/helpers.mjs";

test("help, version and usage errors", async () => {
  const help = await cli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage:\n  portal <command> \[options\]/);
  assert.equal((await cli([])).code, 2);
  assert.deepEqual(await cli(["--version"]), { code: 0, stdout: `${VERSION}\n`, stderr: "" });
  assert.equal(VERSION, JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).version);
  assert.match((await cli(["export", "--help"])).stdout, /Usage: portal export --out <dir>/);
  assert.match((await cli(["help", "audit"])).stdout, /Usage: portal audit verify/);
  const unknown = await cli(["deploy"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown command "deploy"/);
  assert.equal((await cli(["reset", "--colour"])).code, 2);
  assert.equal((await cli(["audit"])).code, 2);
  assert.equal((await cli(["export"])).code, 2);
});

test("reset seeds the demo data, and audit verify passes on it", async () => {
  const data = await tempDir();
  const reset = await cli(["reset", "--data", data]);
  assert.equal(reset.code, 0);
  assert.equal(reset.stdout, `Reset ${data}: 22 demo requests and 63 audit entries for Corvane Supply Co. (fictional)\n  new demo credentials in ${join(data, "credentials.json")}\n`);
  const verify = await cli(["audit", "verify", "--data", data]);
  assert.equal(verify.code, 0);
  assert.match(verify.stdout, /^✓ Audit trail verified: 63 entries, chained by SHA-256\n  head   561117c85efa[0-9a-f]{52}\n$/, "the unkeyed demo trail is the same as in 0.1.0");
  const asJson = JSON.parse((await cli(["audit", "verify", "--json", "--data", data])).stdout);
  assert.deepEqual([asJson.ok, asJson.entries], [true, 63]);
});

test("audit verify names the first changed entry and exits 1", async () => {
  const data = await tempDir();
  await cli(["reset", "--data", data]);
  const path = join(data, "audit.jsonl");
  const lines = (await readFile(path, "utf8")).split("\n");
  lines[40] = lines[40].replace(/"amountCents":\d+|"role":"[a-z]+"/, (m) => (m.startsWith('"role"') ? '"role":"finance"' : '"amountCents":1'));
  await writeFile(path, lines.join("\n"));
  const result = await cli(["audit", "verify", "--data", data]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "✗ Audit trail broken at entry 41: entry 41 (line 41) was changed after it was written: its hash does not match its contents\n");
});

/**
 * The expert reader's forge, step by step: seed, write the head down
 * elsewhere, change entry 42 (the finance rejection of REQ-0014), recompute
 * entries 42 to 63 with the exported entryHash, and write the new head and
 * the request's new time into requests.json beside the trail.
 */
async function forge(data) {
  const path = join(data, "audit.jsonl");
  const entries = (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const target = entries[41];
  assert.deepEqual([target.seq, target.request, target.data.role, target.data.to], [42, "REQ-0014", "finance", "rejected"]);
  target.at = "2026-11-15T09:00:00.000Z";
  target.data.note = "Approved on the phone; reject it anyway.";
  for (let i = 41; i < entries.length; i++) {
    entries[i].prev = i === 0 ? GENESIS : entries[i - 1].hash;
    entries[i].hash = entryHash(entries[i]);
  }
  await writeFile(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const store = JSON.parse(await readFile(join(data, "requests.json"), "utf8"));
  store.auditHead = { seq: entries.at(-1).seq, hash: entries.at(-1).hash };
  // A full rewrite writes the store to match the rewritten trail as well:
  // the step's new time is the request's last update.
  store.requests.find((r) => r.id === "REQ-0014").updatedAt = target.at;
  await writeFile(join(data, "requests.json"), JSON.stringify(store, null, 2));
  return store.auditHead;
}

test("the reader's forge: a full rewrite passes plain verify, and --expect with the head kept elsewhere refuses it", async () => {
  const data = await tempDir();
  await cli(["reset", "--data", data]);
  const anchor = JSON.parse((await cli(["audit", "verify", "--json", "--data", data])).stdout).head.hash;
  const before = await cli(["audit", "verify", "--expect", anchor, "--data", data]);
  assert.equal(before.code, 0);
  assert.match(before.stdout, /passes through the expected head at entry 63\n$/);

  const forgedHead = await forge(data);
  assert.notEqual(forgedHead.hash, anchor);
  const plain = await cli(["audit", "verify", "--data", data]);
  assert.equal(plain.code, 0, "without an anchor or a key, a full rewrite verifies: the README says so");
  const anchored = await cli(["audit", "verify", "--expect", anchor, "--data", data]);
  assert.equal(anchored.code, 1);
  assert.equal(anchored.stdout, `✗ Audit trail broken at entry 63: no entry carries the expected head ${anchor.slice(0, 12)}…: the trail was rewritten at or before the entry that head was taken from\n`);
  assert.equal((await cli(["audit", "verify", "--expect", anchor.slice(0, 12), "--data", data])).code, 2, "a short head is a usage error");
});

test("the reader's forge on a keyed trail: verify with the key names entry 42, and the portal will not open it", async () => {
  const data = await tempDir();
  const env = { PORTAL_AUDIT_KEY: "test-audit-key-not-a-real-one" };
  const reset = await cli(["reset", "--data", data], { env });
  assert.match(reset.stdout, /every entry keyed with PORTAL_AUDIT_KEY\n$/);
  const keyed = await cli(["audit", "verify", "--data", data], { env });
  assert.match(keyed.stdout, /^✓ Audit trail verified: 63 entries, chained by SHA-256 and keyed with PORTAL_AUDIT_KEY\n/);
  await forge(data);
  const result = await cli(["audit", "verify", "--data", data], { env });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "✗ Audit trail broken at entry 42: entry 42 (line 42) does not match the audit key: it was written or rewritten without that key\n");
  const exported = await cli(["export", "--out", join(await tempDir(), "package"), "--data", data], { env });
  assert.equal(exported.code, 1);
  assert.match(exported.stderr, /entry 42 \(line 42\) does not match the audit key/);
  assert.equal((await cli(["audit", "verify", "--data", data], { env: { PORTAL_AUDIT_KEY: "a-different-key" } })).code, 1);
});

/**
 * The round-2 cut: delete the last audit entry, point the store's head at the
 * entry before it and put that request back as it was, with no hash
 * recomputed. Returns the head that was cut off.
 */
async function cutLast(data) {
  const path = join(data, "audit.jsonl");
  const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
  const cut = JSON.parse(lines.pop());
  assert.deepEqual([cut.seq, cut.request, cut.data.from], [63, "REQ-0022", "submitted"]);
  await writeFile(path, `${lines.join("\n")}\n`);
  const last = JSON.parse(lines.at(-1));
  const store = JSON.parse(await readFile(join(data, "requests.json"), "utf8"));
  store.auditHead = { seq: last.seq, hash: last.hash };
  const request = store.requests.find((r) => r.id === cut.request);
  request.status = cut.data.from;
  request.updatedAt = request.receivedAt;
  await writeFile(join(data, "requests.json"), JSON.stringify(store, null, 2));
  return { seq: cut.seq, hash: cut.hash };
}

test("the round-2 cut on a keyed trail: last entry deleted, head and state set back; verify, export and restore refuse it", async () => {
  const data = await tempDir();
  const env = { PORTAL_AUDIT_KEY: "test-audit-key-not-a-real-one" };
  await cli(["reset", "--data", data], { env });
  await cutLast(data);
  const result = await cli(["audit", "verify", "--data", data], { env });
  assert.equal(result.code, 1, result.stdout);
  assert.equal(result.stdout, "✗ Audit trail broken at entry 62: the head requests.json records (entry 62) does not match the audit key: the head was rewritten without that key, as when entries are cut from the end\n");
  const exported = await cli(["export", "--out", join(await tempDir(), "package"), "--data", data], { env });
  assert.equal(exported.code, 1);
  assert.match(exported.stderr, /the head requests\.json records \(entry 62\) does not match the audit key/);
  assert.equal((await cli(["audit", "verify", "--data", data])).code, 0, "without the key the cut is not caught: that needs the key or --expect");

  // The same cut in a keyed export's data, export.json's head set back too, is refused by the restore.
  const good = await tempDir();
  await cli(["reset", "--data", good], { env });
  const pkg = join(await tempDir(), "package");
  assert.equal((await cli(["export", "--out", pkg, "--data", good], { env })).code, 0);
  await cutLast(join(pkg, "data"));
  const record = JSON.parse(await readFile(join(pkg, "data", "export.json"), "utf8"));
  const state = JSON.parse(await readFile(join(pkg, "data", "requests.json"), "utf8"));
  await writeFile(join(pkg, "data", "export.json"), JSON.stringify({ ...record, auditHead: state.auditHead, auditEntries: 62 }));
  const restore = (extra) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [join(ROOT, "scripts", "restore.mjs"), join(pkg, "data"), join(pkg, "restored")], { env: { PATH: process.env.PATH, ...extra } });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.once("exit", (code) => resolve({ code, stderr }));
    });
  const refused = await restore(env);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^restore failed: audit trail: the head requests\.json records \(entry 62\) does not match the audit key/);
});

test("audit tag keys the head once, for a keyed folder that has none, against a head kept outside it", async () => {
  const data = await tempDir();
  const env = { PORTAL_AUDIT_KEY: "test-audit-key-not-a-real-one" };
  await cli(["reset", "--data", data], { env });
  const store = join(data, "requests.json");
  const { auditHeadMac: _tag, ...asOld } = JSON.parse(await readFile(store, "utf8")); // as 0.2.0 wrote it
  await writeFile(store, JSON.stringify(asOld, null, 2));
  const untagged = await cli(["audit", "verify", "--data", data], { env });
  assert.equal(untagged.code, 1);
  assert.match(untagged.stdout, /^✗ Audit trail broken at entry 63: the head requests\.json records \(entry 63\) carries no keyed hash/);
  assert.equal((await cli(["export", "--out", join(await tempDir(), "p"), "--data", data], { env })).code, 1);

  const entries = (await readFile(join(data, "audit.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const head = entries.at(-1).hash;
  assert.equal((await cli(["audit", "tag", "--expect", head, "--data", data])).code, 2, "no key");
  assert.equal((await cli(["audit", "tag", "--data", data], { env })).code, 2, "no head kept outside");
  const wrong = await cli(["audit", "tag", "--expect", "a".repeat(64), "--data", data], { env });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stdout, /^✗ Audit trail broken at entry 63: no entry carries the expected head aaaaaaaaaaaa…/);

  const tagged = await cli(["audit", "tag", "--expect", entries[59].hash, "--data", data], { env });
  assert.equal(tagged.code, 0, tagged.stderr);
  assert.equal(tagged.stdout, `✓ Keyed the head requests.json records: entry 63\n  head   ${head}\n  passes through the expected head at entry 60; entries 61 to 63 after it are taken as they stand\n`);
  assert.equal((await cli(["audit", "verify", "--data", data], { env })).code, 0);
  assert.equal((await cli(["audit", "tag", "--expect", head, "--data", data], { env })).stdout, "✓ requests.json already carries the keyed head for entry 63; nothing written\n");

  await cutLast(data);
  const cut = await cli(["audit", "tag", "--expect", entries[59].hash, "--data", data], { env });
  assert.equal(cut.code, 1, "a wrong keyed head is never rewritten");
  assert.match(cut.stdout, /does not match the audit key: .*; it is not rewritten: restore the folder from an export\n$/);
});

test("audit tag rebuilds a lost store from a keyed trail, and will not key a trail written without the key", async () => {
  const data = await tempDir();
  const env = { PORTAL_AUDIT_KEY: "test-audit-key-not-a-real-one" };
  await cli(["reset", "--data", data], { env });
  const store = join(data, "requests.json");
  const before = JSON.parse(await readFile(store, "utf8"));
  const head = before.auditHead.hash;
  await rm(store);
  assert.equal((await cli(["audit", "verify", "--data", data], { env })).code, 1, "a missing store has no keyed head");
  const rebuilt = await cli(["audit", "tag", "--expect", head, "--data", data], { env });
  assert.equal(rebuilt.code, 0, rebuilt.stderr);
  assert.match(rebuilt.stdout, /^✓ Rebuilt requests\.json from the audit trail and keyed its head: entry 63\n.*\n  passes through the expected head at entry 63\n$/);
  assert.deepEqual(JSON.parse(await readFile(store, "utf8")), before);

  const plain = await tempDir();
  await cli(["reset", "--data", plain]);
  const anchor = JSON.parse((await cli(["audit", "verify", "--json", "--data", plain])).stdout).head.hash;
  const refused = await cli(["audit", "tag", "--expect", anchor, "--data", plain], { env });
  assert.equal(refused.code, 1);
  assert.match(refused.stdout, /entry 1 \(line 1\) carries no keyed hash/);
});

test("export writes the package and prints what it holds", async () => {
  const data = await tempDir();
  await cli(["reset", "--data", data]);
  const out = join(await tempDir(), "package");
  const result = await cli(["export", "--out", out, "--data", data]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^✓ Exported the portal to .*: \d+ files\n  data   22 requests, 63 audit entries, \$39,974\.50 requested\n  head   [0-9a-f]{12}… \(recorded in data\/export\.json\)\n$/);
  const again = await cli(["export", "--out", out, "--data", data]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /is not empty; choose a new folder/);
});

test("workflow check reads a workflow file and names what is wrong with it", async () => {
  assert.match((await cli(["workflow", "check"])).stdout, /^✓ Workflow "approvals" is valid: 8 states, 4 roles, 12 transitions\n$/);
  const file = join(await tempDir(), "broken.json");
  const definition = JSON.parse(await readFile(join(ROOT, "workflows", "approvals.json"), "utf8"));
  definition.transitions[0].to = "limbo";
  await writeFile(file, JSON.stringify(definition));
  const result = await cli(["workflow", "check", file]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /"to" state "limbo" is not declared/);
});

test("start seeds an empty folder, prints the demo credentials it serves with and stops cleanly", async () => {
  const data = await tempDir();
  const child = spawn(process.execPath, [join(ROOT, "bin", "portal.mjs"), "start", "--port", "0", "--data", data], {
    env: { PATH: process.env.PATH, PORTAL_INTAKE_TOKEN: "cli-test-token-0123" },
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), 15000);
  let stdout = "";
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no address after 10 s: ${stdout}`)), 10000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const found = /on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (found && stdout.includes("Ctrl+C")) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    });
    child.once("exit", (code) => reject(new Error(`exited ${code}: ${stdout}`)));
  });
  assert.match(stdout, /Seeded .* with the Corvane demo data \(fictional\)/);
  assert.match(stdout, /demo credentials from .*credentials\.json \(written now\); for real use set PORTAL_APPROVER_TOKENS\n/);
  assert.doesNotMatch(stdout, /cli-test-token-0123|  intake  /, "a token set in the environment is not printed");
  const file = JSON.parse(await readFile(join(data, "credentials.json"), "utf8"));
  assert.equal((await stat(join(data, "credentials.json"))).mode & 0o777, 0o600);
  for (const role of ["requester", "operations", "manager", "finance"]) assert.ok(stdout.includes(` ${file.approverTokens[role]}  (reads, and acts as ${role} only)`), role);
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true });
  const listed = await fetch(`${url}/api/requests`, { headers: { Authorization: `Bearer ${file.approverTokens.finance}` } });
  assert.equal((await listed.json()).requests.length, 22);
  assert.equal((await fetch(`${url}/api/requests`, { headers: { Authorization: "Bearer cli-test-token-0123" } })).status, 403);
  const code = await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
  clearTimeout(killer);
  assert.equal(code, 0);
});

test("start refuses a port that is not a port", async () => {
  const result = await cli(["start", "--port", "http", "--data", await tempDir()]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--port must be a port number/);
});

/** Change one request in requests.json only, as a hand edit would; the trail is left alone. */
async function editStore(data, id, change) {
  const path = join(data, "requests.json");
  const store = JSON.parse(await readFile(path, "utf8"));
  const request = store.requests.find((r) => r.id === id);
  change(request);
  await writeFile(path, `${JSON.stringify(store, null, 2)}\n`);
}

/** Every door that reads the store, with these settings: verify, verify with the head kept elsewhere, export and start. */
async function doors(data, env, anchor) {
  return {
    verify: await cli(["audit", "verify", "--data", data], { env }),
    anchored: await cli(["audit", "verify", "--expect", anchor, "--data", data], { env }),
    exported: await cli(["export", "--out", join(await tempDir(), "package"), "--data", data], { env }),
    started: await startDoor(data, env),
  };
}

/** `portal start` on `data`: whether it began serving (then closed at once), and what it printed. */
async function startDoor(data, env) {
  let served = false;
  const onListen = ({ server }) => {
    served = true;
    server.close();
  };
  const result = await cli(["start", "--port", "0", "--data", data], { env, onListen });
  return { ...result, code: served ? "served" : result.code };
}

const KEYED = { PORTAL_AUDIT_KEY: "test-audit-key-not-a-real-one" };

for (const [label, env] of [["with the key", KEYED], ["without the key", {}]]) {
  test(`the round-3 edit ${label}: REQ-0005 set to approved in requests.json alone is refused by verify, --expect, export and start`, async () => {
    const data = await tempDir();
    await cli(["reset", "--data", data], { env });
    const anchor = JSON.parse((await cli(["audit", "verify", "--json", "--data", data], { env })).stdout).head.hash;
    await editStore(data, "REQ-0005", (r) => {
      assert.deepEqual([r.amountCents, r.status], [685000, "finance_review"], "REQ-0005 waits on finance");
      r.status = "approved";
    });
    const reason = "requests.json does not match the audit trail: REQ-0005 status is approved in the store, the trail says finance_review";
    const { verify, anchored, exported, started } = await doors(data, env, anchor);
    assert.equal(verify.code, 1);
    assert.equal(verify.stdout, `✗ ${reason}\n`);
    assert.equal(anchored.code, 1, "the head kept elsewhere is still in the trail, and the store is refused all the same");
    assert.equal(anchored.stdout, `✗ ${reason}\n`);
    assert.equal(exported.code, 1);
    assert.equal(exported.stderr, `portal: ${reason}. The trail is the record: restore the folder from an export\n`);
    assert.equal(started.code, 1, "the portal does not open, so operations cannot fulfil REQ-0005");
    assert.equal(started.stderr, exported.stderr);
    const asJson = JSON.parse((await cli(["audit", "verify", "--json", "--data", data], { env })).stdout);
    assert.deepEqual([asJson.ok, asJson.entries, asJson.store], [false, 63, { matches: false, reason }]);
    await assert.rejects(openPortal({ dataDir: data, auditKey: env.PORTAL_AUDIT_KEY }), /REQ-0005 status is approved in the store, the trail says finance_review/);
  });
}

test("a store edit of the amount, or of who asked and who approved, is refused with and without the key", async () => {
  const edits = [
    ["the amount", (r) => (r.amountCents = 485000), "REQ-0005 amountCents is 485000 in the store, the trail says 685000"],
    ["the requester", (r) => (r.requester.role = "Finance lead"), "REQ-0005 requester.role is Finance lead in the store, the trail says Facilities lead"],
    ["an approver written in", (r) => (r.approvedBy = "Finance lead"), "REQ-0005 approvedBy is Finance lead in the store, the trail records none"],
    ["a field removed", (r) => delete r.details, "REQ-0005 details is missing from the store, the trail says "],
  ];
  for (const env of [KEYED, {}]) {
    for (const [what, change, named] of edits) {
      const data = await tempDir();
      await cli(["reset", "--data", data], { env });
      const anchor = JSON.parse((await cli(["audit", "verify", "--json", "--data", data], { env })).stdout).head.hash;
      await editStore(data, "REQ-0005", change);
      const { verify, anchored, exported, started } = await doors(data, env, anchor);
      for (const [door, result] of Object.entries({ verify, anchored, exported, started })) {
        assert.equal(result.code, 1, `${what}, ${door}`);
        assert.ok(`${result.stdout}${result.stderr}`.includes(named), `${what}, ${door}: ${result.stdout}${result.stderr}`);
      }
    }
  }
});

test("a store edited while the portal runs: its verify and export refuse it, and the store and the trail it holds stay as they were", async () => {
  const data = await tempDir();
  await cli(["reset", "--data", data], { env: KEYED });
  const portal = await openPortal({ dataDir: data, auditKey: KEYED.PORTAL_AUDIT_KEY });
  assert.deepEqual((await portal.verify()).store, { matches: true, reason: null });
  await editStore(data, "REQ-0005", (r) => (r.status = "approved"));
  const verify = await portal.verify();
  assert.equal(verify.ok, false);
  assert.match(verify.broken.reason, /REQ-0005 status is approved in the store, the trail says finance_review/);
  await assert.rejects(exportHandover({ portal, out: join(await tempDir(), "x") }), /^Error: the data does not match its audit trail, so nothing was exported: requests\.json does not match/);
  assert.equal(portal.get("REQ-0005").status, "finance_review", "the running portal acts on what the trail says");
  const refused = await portal.act("REQ-0005", { action: "fulfil", role: "operations" });
  assert.equal(refused.code, "refused");
});

test("audit tag will not key a store that is not what the trail says", async () => {
  const data = await tempDir();
  await cli(["reset", "--data", data], { env: KEYED });
  const anchor = JSON.parse((await cli(["audit", "verify", "--json", "--data", data], { env: KEYED })).stdout).head.hash;
  // A 0.2.0 keyed folder: no keyed head yet. Its refusal names the command that adds one.
  await editStore(data, "REQ-0005", () => {});
  const path = join(data, "requests.json");
  const { auditHeadMac: _drop, ...untagged } = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify(untagged, null, 2));
  const started = await startDoor(data, KEYED);
  assert.equal(started.code, 1);
  assert.match(started.stderr, /carries no keyed hash: .*; to key it, run "portal audit tag --expect <head>" with the head from your latest export\n$/);
  assert.match((await cli(["audit", "verify", "--data", data], { env: KEYED })).stdout, /run "portal audit tag --expect <head>"/);
  await editStore(data, "REQ-0005", (r) => (r.status = "approved"));
  const tagged = await cli(["audit", "tag", "--expect", anchor, "--data", data], { env: KEYED });
  assert.equal(tagged.code, 1);
  assert.equal(tagged.stdout, "✗ requests.json does not match the audit trail: REQ-0005 status is approved in the store, the trail says finance_review; nothing written\n");
  assert.equal(JSON.parse(await readFile(path, "utf8")).auditHeadMac, undefined);
});

test("audit tag on a store already keyed still refuses one that is not what the trail says", async () => {
  const data = await tempDir();
  await cli(["reset", "--data", data], { env: KEYED });
  const anchor = JSON.parse((await cli(["audit", "verify", "--json", "--data", data], { env: KEYED })).stdout).head.hash;
  await editStore(data, "REQ-0005", (r) => (r.status = "approved"));
  const tagged = await cli(["audit", "tag", "--expect", anchor, "--data", data], { env: KEYED });
  assert.equal(tagged.code, 1);
  assert.equal(tagged.stdout, "✗ requests.json does not match the audit trail: REQ-0005 status is approved in the store, the trail says finance_review; nothing written\n");
});

test("a field the trail never wrote is named, even one called __proto__", async () => {
  const data = await tempDir();
  await cli(["reset", "--data", data], { env: KEYED });
  const path = join(data, "requests.json");
  const text = await readFile(path, "utf8");
  await writeFile(path, text.replace('"id": "REQ-0005",', '"id": "REQ-0005", "__proto__": {},'));
  assert.notEqual(await readFile(path, "utf8"), text);
  const verified = await cli(["audit", "verify", "--data", data], { env: KEYED });
  assert.equal(verified.code, 1);
  assert.match(verified.stdout, /REQ-0005 __proto__ is \{\} in the store, the trail records none/);
});

test("ordinary use still opens cleanly, keyed and not: submit, approve, fulfil, restart, verify and export", async () => {
  for (const auditKey of [KEYED.PORTAL_AUDIT_KEY, undefined]) {
    const data = await tempDir();
    const env = auditKey ? KEYED : {};
    let portal = await openPortal({ dataDir: data, auditKey });
    const body = { externalId: "crm:CS-9001", source: "crm", type: "purchase", title: "Forklift battery", requester: { role: "Warehouse manager", email: "warehouse.manager@corvane.example" }, amountCents: 720000, currency: "USD", occurredAt: "2026-11-27T08:15:00Z" };
    const { request } = await portal.submit(body);
    for (const [action, role] of [["triage", "operations"], ["approve", "manager"], ["approve", "finance"], ["fulfil", "operations"]]) {
      assert.equal((await portal.act(request.id, { action, role })).ok, true, `${action} as ${role}`);
    }
    portal = await openPortal({ dataDir: data, auditKey });
    assert.equal(portal.recovered, 0);
    assert.equal(portal.get(request.id).status, "fulfilled");
    assert.deepEqual((await portal.verify()).store, { matches: true, reason: null });
    assert.equal((await cli(["audit", "verify", "--data", data], { env })).code, 0);
    assert.equal((await cli(["export", "--out", join(await tempDir(), "package"), "--data", data], { env })).code, 0);
  }
});
