import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { entryHash, nextEntry, parseAudit } from "../src/audit.mjs";
import { EXPORT_FORMAT, csvField, exportHandover, requestsCsv, testFiles } from "../src/export.mjs";
import { ROOT, emptyPortal, seededPortal, tempDir } from "../test-support/helpers.mjs";

const run = promisify(execFile);
const EXPORTED_AT = () => new Date("2026-11-28T10:00:00Z");

const portal = await seededPortal();
const out = join(await tempDir(), "handover");
const result = await exportHandover({ portal, out, now: EXPORTED_AT });
const readOut = (path) => readFile(join(out, path), "utf8");

/** Run the exported restore against a copy of the exported data, changed by `change`. */
async function restore(change = async () => {}) {
  const copy = await tempDir();
  await cp(join(out, "data"), join(copy, "data"), { recursive: true });
  await change(join(copy, "data"));
  try {
    const { stdout } = await run(process.execPath, [join(out, "code", "scripts", "restore.mjs"), join(copy, "data"), join(copy, "restored")]);
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}
async function editTrail(dir, edit) {
  const entries = parseAudit(await readFile(join(dir, "audit.jsonl"), "utf8"));
  await writeFile(join(dir, "audit.jsonl"), `${edit(entries).map((e) => JSON.stringify(e)).join("\n")}\n`);
}

/** Headings with nothing under them before the next heading of the same or a higher level. */
function emptySections(text) {
  const lines = text.split("\n");
  const empty = [];
  lines.forEach((line, i) => {
    const level = /^(#{1,6}) /.exec(line)?.[1].length;
    if (!level) return;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === "") j += 1;
    const next = /^(#{1,6}) /.exec(lines[j] ?? "")?.[1].length;
    if (j >= lines.length || (next && next <= level)) empty.push(line);
  });
  return empty;
}

test("the package holds every file the handover contract names", async () => {
  const names = (await readdir(out, { recursive: true })).map((n) => n.split("\\").join("/"));
  for (const path of [
    "HANDOVER.md",
    "drill.json",
    "docs/architecture.md",
    "docs/runbook.md",
    "docs/access-transfer.md",
    "docs/dependencies.md",
    "docs/decisions/0001-record-architecture-decisions.md",
    "checklists/handover-checklist.md",
    "data/requests.json",
    "data/audit.jsonl",
    "data/requests.csv",
    "data/export.json",
    "code/package.json",
    "code/src/portal.mjs",
    "code/scripts/restore.mjs",
    "code/schemas/intake-request.schema.json",
  ]) {
    assert.ok(names.includes(path), `missing ${path}`);
  }
  assert.ok(!names.some((n) => /(^|\/)(node_modules|var|\.git)(\/|$)/.test(n)), "no local folders are copied");
  const files = (await readdir(out, { recursive: true, withFileTypes: true })).filter((d) => d.isFile()).length;
  assert.equal(result.files, files);
});

test("export.json records the counts, the value and the audit head", async () => {
  const record = JSON.parse(await readOut("data/export.json"));
  assert.equal(record.format, EXPORT_FORMAT);
  assert.equal(record.exportedAt, "2026-11-28T10:00:00.000Z");
  assert.equal(record.exportedOn, "2026-11-28");
  assert.equal(record.requests, 22);
  assert.equal(record.auditEntries, 63);
  assert.equal(record.valueCents, 3997450);
  assert.deepEqual(record.auditHead, portal.snapshot().auditHead);
  assert.equal(record.byStatus.fulfilled, 5);
});

test("the drill runs the portal's own tests, by name, then a restore", async () => {
  const drill = JSON.parse(await readOut("drill.json"));
  assert.equal(drill.steps.length, 2);
  assert.deepEqual(drill.steps[0].run, ["node", "--test", ...(await testFiles(ROOT))]);
  assert.ok(drill.steps[0].run.length > 8, "the test files are listed one by one");
  assert.deepEqual(drill.steps[1].run, ["node", "scripts/restore.mjs", "../data", "var/restore"]);
  assert.deepEqual(drill.steps[1].expect, { stdout: "matches the export" });
});

test("the documents hold no placeholders and no unticked boxes", async () => {
  for (const path of ["HANDOVER.md", "docs/architecture.md", "docs/runbook.md", "docs/access-transfer.md", "docs/dependencies.md", "checklists/handover-checklist.md"]) {
    const text = await readOut(path);
    assert.doesNotMatch(text, /\b(TODO|TBD|FIXME)\b|<fill in>|- \[ \]/i, path);
    assert.deepEqual(emptySections(text), [], `${path} has an empty section`);
  }
  assert.match(await readOut("docs/dependencies.md"), /uses no third-party packages/);
  assert.match(await readOut("HANDOVER.md"), /22 requests/);
});

test("the CSV quotes what needs quoting", async () => {
  assert.equal(csvField('Say "hi", then go'), '"Say ""hi"", then go"');
  assert.equal(csvField("plain"), "plain");
  assert.equal(csvField(undefined), "");
  assert.equal(csvField("=SUM(A1)"), "'=SUM(A1)", "a formula is not run by a spreadsheet");
  const csv = await readOut("data/requests.csv");
  assert.equal(csv.trim().split("\n").length, 23);
  assert.equal(requestsCsv([]).trim().split("\n").length, 1);
});

test("the exported restore rebuilds the data and says it matches", async () => {
  const { code, stdout } = await restore();
  assert.equal(code, 0);
  assert.match(stdout, /restored 22 requests and 63 audit entries; every step replayed through the workflow; value \$39,974\.50 matches the export of 2026-11-28/);
});

test("the restore fails on a changed trail, a changed record, a forged move, two different heads and a changed total", async () => {
  const tampered = await restore((dir) => editTrail(dir, (entries) => entries.map((e) => (e.seq === 10 ? { ...e, actor: "role:finance" } : e))));
  assert.equal(tampered.code, 1);
  assert.match(tampered.stderr, /audit trail: entry 10 .* was changed after it was written/);

  const status = await restore(async (dir) => {
    const state = JSON.parse(await readFile(join(dir, "requests.json"), "utf8"));
    state.requests[0].status = "approved";
    await writeFile(join(dir, "requests.json"), JSON.stringify(state));
  });
  assert.match(status.stderr, /restore does not match the export: REQ-0001 status is approved in the store, the trail says fulfilled\n$/);

  // A move the workflow forbids, appended with correct hashes and a matching head.
  const forged = await restore(async (dir) => {
    let head;
    await editTrail(dir, (entries) => {
      const last = entries.at(-1);
      const submitted = portal.list({ status: "submitted" })[0];
      const entry = nextEntry({ seq: last.seq, hash: last.hash }, { at: "2026-11-27T12:00:00.000Z", actor: "role:requester", action: "request.moved", request: submitted.id, data: { action: "fulfil", role: "requester", from: "submitted", to: "fulfilled" } });
      assert.equal(entry.hash, entryHash(entry));
      head = { seq: entry.seq, hash: entry.hash };
      return [...entries, entry];
    });
    const record = JSON.parse(await readFile(join(dir, "export.json"), "utf8"));
    await writeFile(join(dir, "export.json"), JSON.stringify({ ...record, auditHead: head }));
    const state = JSON.parse(await readFile(join(dir, "requests.json"), "utf8"));
    await writeFile(join(dir, "requests.json"), JSON.stringify({ ...state, auditHead: head }));
  });
  assert.equal(forged.code, 1);
  assert.match(forged.stderr, /entry 64 records a move the workflow does not allow/);

  const heads = await restore(async (dir) => {
    const record = JSON.parse(await readFile(join(dir, "export.json"), "utf8"));
    await writeFile(join(dir, "export.json"), JSON.stringify({ ...record, auditHead: { seq: 62, hash: record.auditHead.hash } }));
  });
  assert.match(heads.stderr, /requests\.json records entry 63 as the head, export\.json entry 62/);

  const value = await restore(async (dir) => {
    const record = JSON.parse(await readFile(join(dir, "export.json"), "utf8"));
    await writeFile(join(dir, "export.json"), JSON.stringify({ ...record, valueCents: record.valueCents + 1 }));
  });
  assert.match(value.stderr, /value 3997450 != 3997451/);
});

test("the export refuses a used folder, a folder inside the code, and a broken trail", async () => {
  await assert.rejects(exportHandover({ portal, out }), /is not empty/);
  await assert.rejects(exportHandover({ portal, out: join(ROOT, "src", "x") }), /inside the portal's own src/);
  await assert.rejects(exportHandover({ portal, out: join(portal.dataDir, "..") }), /holds the portal's data folder|is not empty/);
  const broken = await emptyPortal();
  await mkdir(broken.dataDir, { recursive: true });
  await writeFile(broken.auditPath, '{"seq":1}\n');
  await assert.rejects(exportHandover({ portal: broken, out: join(await tempDir(), "x") }), /the audit trail is broken, so nothing was exported/);
});

test("the package never carries the demo credentials", async () => {
  const dataDir = await tempDir();
  const { openPortal } = await import("../src/portal.mjs");
  const { reset } = await import("../src/seed.mjs");
  await reset(dataDir);
  const target = join(await tempDir(), "package");
  await exportHandover({ portal: await openPortal({ dataDir }), out: target, now: EXPORTED_AT });
  const names = await readdir(target, { recursive: true });
  assert.ok(names.length > 20);
  assert.deepEqual(names.filter((n) => n.endsWith("credentials.json")), []);
  const text = (await Promise.all(names.filter((n) => /\.(json|jsonl|md|csv)$/.test(n)).map((n) => readFile(join(target, n), "utf8")))).join("\n");
  const { intakeToken } = JSON.parse(await readFile(join(dataDir, "credentials.json"), "utf8"));
  assert.equal(text.includes(intakeToken), false, "no credential value appears in any exported file");
});
