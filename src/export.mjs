// `portal export --out <dir>`: a handover package of the whole portal, in the
// layout ligatrix-handover checks, packs, verifies and drills. The portal does
// not depend on that tool; it writes the same plain folder anyone can read.

import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { cents } from "./format.mjs";
import * as docs from "./handover-docs.mjs";
import { PACKAGE_ROOT } from "./portal.mjs";
import { AUDIT_FILE, STORE_FILE } from "./store.mjs";

export const EXPORT_FORMAT = "ligatrix-portal-export/1";

/** What goes into `code/`: the repository a new owner needs to run and change the portal. */
export const CODE_ENTRIES = Object.freeze([
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  ".editorconfig",
  ".gitignore",
  "bin",
  "src",
  "schemas",
  "workflows",
  "scripts",
  "test",
  "test-support",
  "examples",
  "docs",
]);
const SKIP = new Set(["node_modules", "var", ".git"]);

const CSV_COLUMNS = ["id", "external_id", "source", "type", "title", "requester_role", "amount_cents", "currency", "status", "received_at", "updated_at"];

/**
 * Quote a CSV field when it needs it (RFC 4180). A field a spreadsheet would
 * run as a formula gets a leading apostrophe, so a title typed into the
 * intake form cannot become a formula in whoever opens the CSV.
 */
export function csvField(value) {
  let text = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function requestsCsv(requests) {
  const rows = requests.map((r) =>
    [r.id, r.externalId, r.source, r.type, r.title, r.requester.role, r.amountCents, r.currency, r.status, r.receivedAt, r.updatedAt].map(csvField).join(","),
  );
  return `${[CSV_COLUMNS.join(","), ...rows].join("\n")}\n`;
}

/** The figures the restore must reproduce. */
export function exportRecord(state, workflow, exportedAt) {
  const byStatus = Object.fromEntries(workflow.stateNames.map((s) => [s, 0]));
  for (const r of state.requests) byStatus[r.status] += 1;
  return {
    format: EXPORT_FORMAT,
    exportedAt,
    exportedOn: exportedAt.slice(0, 10),
    requests: state.requests.length,
    byStatus,
    valueCents: state.requests.reduce((sum, r) => sum + (r.amountCents ?? 0), 0),
    auditEntries: state.auditHead.seq,
    auditHead: state.auditHead,
  };
}

async function isEmptyOrMissing(dir) {
  try {
    return (await readdir(dir)).length === 0;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

const inside = (child, parent) => child === parent || child.startsWith(parent + sep);

/** The portal's own test files, as the drill runs them. */
export async function testFiles(root = PACKAGE_ROOT) {
  const names = await readdir(join(root, "test"));
  return names.filter((n) => n.endsWith(".test.mjs")).sort().map((n) => `test/${n}`);
}

/**
 * Write the handover package.
 * @param {{ portal: object, out: string, now?: () => Date, root?: string }} options
 * @returns {Promise<{ out: string, files: number, record: object }>}
 */
export async function exportHandover({ portal, out, now = () => new Date(), root = PACKAGE_ROOT }) {
  const target = resolve(out);
  if (!(await isEmptyOrMissing(target))) throw new Error(`${out} is not empty; choose a new folder`);
  for (const entry of CODE_ENTRIES) {
    if (inside(target, resolve(root, entry))) throw new Error(`${out} is inside the portal's own ${entry}; choose a folder outside it`);
  }
  if (inside(resolve(portal.dataDir), target)) throw new Error(`${out} holds the portal's data folder; choose another folder`);

  const verify = await portal.verify();
  if (!verify.ok) {
    const what = verify.store ? "the data does not match its audit trail" : "the audit trail is broken";
    throw new Error(`${what}, so nothing was exported: ${verify.broken.reason}`);
  }

  const state = portal.snapshot();
  const record = exportRecord(state, portal.workflow, now().toISOString());
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const tests = await testFiles(root);
  const facts = { ...record, version: pkg.version, testFiles: tests.length };

  // code/: the repository itself.
  await mkdir(join(target, "code"), { recursive: true });
  for (const entry of CODE_ENTRIES) {
    const from = join(root, entry);
    try {
      await stat(from);
    } catch {
      continue;
    }
    await cp(from, join(target, "code", entry), {
      recursive: true,
      filter: (path) => !relative(root, path).split(sep).some((part) => SKIP.has(part)),
    });
  }

  // data/: the records, the trail that produced them, and what they add up to.
  await mkdir(join(target, "data"), { recursive: true });
  await copyFile(join(portal.dataDir, STORE_FILE), join(target, "data", STORE_FILE));
  await copyFile(join(portal.dataDir, AUDIT_FILE), join(target, "data", AUDIT_FILE));
  await writeFile(join(target, "data", "requests.csv"), requestsCsv(state.requests));
  await writeFile(join(target, "data", "export.json"), `${JSON.stringify(record, null, 2)}\n`);

  // The documents and the drill.
  const write = async (path, text) => {
    await mkdir(join(target, path, ".."), { recursive: true });
    await writeFile(join(target, path), text);
  };
  await write("HANDOVER.md", docs.handoverMd(facts));
  await write("docs/architecture.md", docs.architectureMd(facts));
  await write("docs/runbook.md", docs.runbookMd(facts));
  await write("docs/access-transfer.md", docs.accessTransferMd(facts));
  await write("docs/dependencies.md", docs.dependenciesMd(facts));
  for (const [name, text] of docs.DECISIONS) await write(`docs/decisions/${name}`, text);
  await write("checklists/handover-checklist.md", docs.checklistMd(facts));
  const drill = {
    steps: [
      { name: "Run the portal's own tests", cwd: "code", run: ["node", "--test", ...tests] },
      {
        name: "Restore the data and replay its audit trail",
        cwd: "code",
        run: ["node", "scripts/restore.mjs", "../data", "var/restore"],
        expect: { stdout: "matches the export" },
      },
    ],
  };
  await write("drill.json", `${JSON.stringify(drill, null, 2)}\n`);

  const files = (await readdir(target, { recursive: true, withFileTypes: true })).filter((d) => d.isFile()).length;
  return { out: target, files, record, value: cents(record.valueCents) };
}
