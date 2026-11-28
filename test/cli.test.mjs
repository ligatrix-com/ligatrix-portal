import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GENESIS, entryHash } from "../src/audit.mjs";
import { VERSION } from "../src/cli.mjs";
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
 * entries 42 to 63 with the exported entryHash, and record the new head in
 * requests.json beside the trail.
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
