// Rebuild the portal's data folder from an export and prove nothing was lost.
//
// Usage: node scripts/restore.mjs <export-data-folder> [data-folder]
//
// The audit trail must verify against the head export.json recorded. Every
// entry is then replayed through the approvals workflow, and the requests it
// rebuilds must equal requests.json, request by request, with the same
// counts and value as export.json. Any difference is an error, exit code 1.
//
// export.json sits beside the trail, so on its own this does not catch a
// trail and export.json rewritten together. With PORTAL_AUDIT_KEY set, every
// entry's keyed hash and the keyed head in requests.json are checked as well,
// and the restored store is keyed; with PORTAL_AUDIT_EXPECT set to a head kept
// elsewhere, the trail must pass through it.

import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { verifyAuditText } from "../src/audit.mjs";
import { cents } from "../src/format.mjs";
import { WORKFLOW_PATH, openPortal, project } from "../src/portal.mjs";
import { AUDIT_FILE, STORE_FILE, validateState, withHeadMac, writeFileAtomic } from "../src/store.mjs";
import { loadWorkflow } from "../src/workflow.mjs";

const [from, to = "var/restore"] = process.argv.slice(2);
if (!from) {
  process.stderr.write("usage: node scripts/restore.mjs <export-data-folder> [data-folder]\n");
  process.exit(2);
}
const exportDir = resolve(from);
const dataDir = resolve(to);
const auditKey = process.env.PORTAL_AUDIT_KEY || undefined;
const anchor = process.env.PORTAL_AUDIT_EXPECT || undefined;

function differences(expected, actual) {
  const found = [];
  const byId = new Map(actual.requests.map((r) => [r.id, r]));
  for (const request of expected.requests) {
    const rebuilt = byId.get(request.id);
    if (!rebuilt) found.push(`${request.id} is in requests.json but no audit entry submits it`);
    else if (JSON.stringify(rebuilt) !== JSON.stringify(request)) found.push(`${request.id} differs from what its audit entries record`);
    byId.delete(request.id);
  }
  for (const id of byId.keys()) found.push(`${id} is in the audit trail but missing from requests.json`);
  if (expected.nextNumber !== actual.nextNumber) found.push(`next request number ${expected.nextNumber} != ${actual.nextNumber}`);
  return found;
}

try {
  const recorded = JSON.parse(await readFile(join(exportDir, "export.json"), "utf8"));
  const stored = JSON.parse(await readFile(join(exportDir, STORE_FILE), "utf8"));
  const trail = await readFile(join(exportDir, AUDIT_FILE), "utf8");

  const storeProblems = validateState(stored);
  if (storeProblems.length > 0) throw new Error(`requests.json: ${storeProblems.join("; ")}`);
  if (stored.auditHead.seq !== recorded.auditHead?.seq || stored.auditHead.hash !== recorded.auditHead?.hash) {
    throw new Error(`requests.json records entry ${stored.auditHead.seq} as the head, export.json entry ${recorded.auditHead?.seq}`);
  }
  const chain = verifyAuditText(trail, { expect: recorded.auditHead, expectMac: stored.auditHeadMac, key: auditKey, anchor });
  if (!chain.ok) throw new Error(`audit trail: ${chain.broken.reason}`);

  const workflow = await loadWorkflow(WORKFLOW_PATH);
  const entries = trail.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const rebuilt = project(entries, workflow);
  const found = differences(stored, rebuilt);
  const value = rebuilt.requests.reduce((sum, r) => sum + (r.amountCents ?? 0), 0);
  if (rebuilt.requests.length !== recorded.requests) found.push(`requests ${rebuilt.requests.length} != ${recorded.requests}`);
  if (value !== recorded.valueCents) found.push(`value ${value} != ${recorded.valueCents}`);
  if (found.length > 0) throw new Error(`restore does not match the export: ${found.join("; ")}`);

  const existing = await readdir(dataDir).catch(() => []);
  if (existing.includes(STORE_FILE) || existing.includes(AUDIT_FILE)) throw new Error(`${to} already holds portal data; restore into an empty folder`);
  await writeFileAtomic(join(dataDir, AUDIT_FILE), trail);
  await writeFileAtomic(join(dataDir, STORE_FILE), `${JSON.stringify(withHeadMac(rebuilt, auditKey), null, 2)}\n`);

  // Open the restored folder the way the portal will, and check it once more.
  const portal = await openPortal({ dataDir, auditKey });
  const reopened = await portal.verify();
  if (!reopened.ok || portal.recovered !== 0) throw new Error(`the restored folder does not open cleanly: ${reopened.broken?.reason ?? "store rebuilt"}`);

  process.stdout.write(
    `restored ${rebuilt.requests.length} requests and ${chain.entries} audit entries; every step replayed through the workflow; ` +
      `value $${cents(value)} matches the export of ${recorded.exportedOn}\n`,
  );
} catch (error) {
  process.stderr.write(`restore failed: ${error.message}\n`);
  process.exitCode = 1;
}
