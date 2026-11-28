// The `portal` command line: start the server, reset the demo data, verify
// the audit trail, export a handover package, check a workflow file.

import { readFileSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs as parse } from "node:util";
import { headMacProblem, isHash, parseAudit, verifyAuditText } from "./audit.mjs";
import { CREDENTIALS_FILE, loadCredentials } from "./credentials.mjs";
import { exportHandover } from "./export.mjs";
import { PACKAGE_ROOT, WORKFLOW_PATH, openPortal, project, storeProblem, verifyData } from "./portal.mjs";
import { reset, seed } from "./seed.mjs";
import { AUDIT_FILE, STORE_FILE, readState, withHeadMac, writeState } from "./store.mjs";
import { createHandler, listen } from "./server.mjs";
import { loadWorkflow } from "./workflow.mjs";

export const VERSION = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).version;

const HELP = {
  main: `Usage:
  portal <command> [options]

Commands:
  start                  Serve the portal; seeds the demo data into an empty data folder
  reset                  Clear the data folder and seed the demo data again
  audit verify           Check every audit entry, the head the store recorded, the
                         store against the trail and, with --expect, a head kept
                         outside the data folder
  audit tag --expect <h> Key the store's head once, for a keyed trail that has none yet
  export --out <dir>     Write a handover package of the code, the data and the documents
  workflow check [file]  Check a workflow file (the approvals workflow by default)

Options:
  --data <dir>           Data folder (default: $PORTAL_DATA_DIR, or var/portal)
  -h, --help             Show help for a command
  -v, --version          Show the version
`,
  start: `Usage: portal start [--port <n>] [--host <address>] [--data <dir>] [--no-seed]

Serves the dashboard, the request pages and the intake API. An empty data
folder is seeded with the Corvane demo data unless --no-seed is given.

Environment:
  PORT                    Port to listen on (default 3000)
  HOST                    Address to listen on (default 127.0.0.1)
  PORTAL_DATA_DIR         Data folder (default var/portal)
  PORTAL_INTAKE_TOKEN     Bearer token that may only send requests in (POST /api/requests)
  PORTAL_APPROVER_TOKENS  One approval credential per role: role=credential,role=credential,...
                          Unset, the demo values in <data>/credentials.json are used and printed
  PORTAL_AUDIT_KEY        Keys every audit entry and the store's head with HMAC-SHA-256;
                          set it before the first entry
  PORTAL_COOKIE_SECRET    Secret that signs the sign-in cookie; a random one is made if unset
  PORTAL_SECURE_COOKIES   Set to 1 behind HTTPS to mark the cookie Secure
`,
  reset: `Usage: portal reset [--data <dir>]

Removes requests.json, audit.jsonl and credentials.json from the data folder,
and nothing else, then seeds the Corvane demo data again and writes new random
demo credentials. With PORTAL_AUDIT_KEY set, every audit entry is keyed.
`,
  audit: `Usage: portal audit verify [--data <dir>] [--expect <sha256>] [--json]
       portal audit tag --expect <sha256> [--data <dir>]

verify checks that every entry follows the one before it, that no entry's
hash was changed by hand, and that the log ends where the store says it
does. Then it replays the log through the workflow and checks that
requests.json is exactly the state it implies, with or without the key, so a
request changed in requests.json alone is named with the field. Exits 1 and
names the first entry, or the request and field, that does not match.

The store sits beside the log, so whoever can write the data folder can
rewrite the log, or cut entries off its end, and write the matching head,
and these checks alone then pass. Two options catch that:
  PORTAL_AUDIT_KEY    With the key the log was written with, every entry's
                      keyed hash and the store's keyed head are checked too,
                      so an edit, a forge or a cut from the end made without
                      the key is named. A missing keyed head is refused.
  --expect <sha256>   A head written down outside the data folder earlier (the
                      latest export's auditHead, a ticket, a second system).
                      Some entry must still carry exactly that hash; entries
                      added after it are fine, and any change to it or before
                      it fails. Only this catches a rollback the key cannot
                      see: the whole folder put back to an older copy keyed at
                      the time, both files deleted, or the trail cut back to an
                      export point with that export's requests.json.

tag writes the store's keyed head once, for a keyed trail whose store has
none (written by 0.2.0, or lost): the trail must match the key and pass
through --expect, the head from your latest export. Entries after that head
are taken as they stand. A trail written without the key cannot be keyed.
`,
  export: `Usage: portal export --out <dir> [--data <dir>] [--json]

Writes a handover package into an empty folder: HANDOVER.md, docs/,
checklists/, code/ (this repository), data/ (the requests, the audit trail,
a CSV and export.json) and drill.json. Refuses if the audit trail is broken.
`,
  workflow: `Usage: portal workflow check [file]

Checks a workflow file: every state declared, reachable and able to finish,
every role declared, one outcome per action, role and amount.
`,
};

/** Parse arguments; throws a usage error (exit 2) on anything unknown. */
export function parseArgs(args) {
  try {
    return parse({
      args,
      allowPositionals: true,
      options: {
        data: { type: "string" },
        out: { type: "string" },
        expect: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        json: { type: "boolean" },
        "no-seed": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw Object.assign(new Error(error.message), { usage: true });
  }
}

/**
 * Run one command. Resolves with the exit code; `start` resolves when the
 * server closes.
 * @param {string[]} args
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, env?: Record<string, string | undefined>, cwd?: string, now?: () => Date, onListen?: (info: { url: string, server: import("node:http").Server, token: string }) => void }} [io]
 */
export async function run(args, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const out = (text) => stdout.write(text);
  const err = (text) => stderr.write(text);

  let parsed;
  try {
    parsed = parseArgs(args);
  } catch (error) {
    err(`portal: ${error.message}\nRun "portal --help" for usage.\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) return out(`${VERSION}\n`), 0;
  if (command === "help") {
    const topic = rest[0] ?? "main";
    if (!HELP[topic]) return err(`portal: no help for "${topic}"\n`), 2;
    return out(HELP[topic]), 0;
  }
  if (!command) return out(HELP.main), values.help ? 0 : 2;
  if (!HELP[command]) return err(`portal: unknown command "${command}"\nRun "portal --help" for usage.\n`), 2;
  if (values.help) return out(HELP[command]), 0;

  const dataDir = resolve(cwd, values.data ?? env.PORTAL_DATA_DIR ?? join("var", "portal"));
  const now = io.now ?? (() => new Date());
  const auditKey = env.PORTAL_AUDIT_KEY || undefined;

  try {
    if (command === "start") return await start({ values, env, dataDir, now, out, err, auditKey, onListen: io.onListen });

    if (command === "reset") {
      const { state } = await reset(dataDir, { auditKey });
      out(`Reset ${dataDir}: ${state.requests.length} demo requests and ${state.auditHead.seq} audit entries for Corvane Supply Co. (fictional)\n`);
      out(`  new demo credentials in ${join(dataDir, CREDENTIALS_FILE)}${auditKey ? "; every entry keyed with PORTAL_AUDIT_KEY" : ""}\n`);
      return 0;
    }

    if (command === "audit") {
      if (rest[0] !== "verify" && rest[0] !== "tag") return err('portal: "audit" needs a subcommand: portal audit verify, or portal audit tag\n'), 2;
      if (values.expect !== undefined && !isHash(values.expect)) {
        return err("portal: --expect needs the full head: 64 lowercase hex characters, as in export.json's auditHead.hash\n"), 2;
      }
      if (rest[0] === "tag") return await tagHead({ dataDir, anchor: values.expect, key: auditKey, out, err });
      // Read the files directly: opening the portal refuses a broken trail,
      // and this command exists to say where it is broken.
      const workflow = await loadWorkflow(WORKFLOW_PATH);
      const result = await verifyData({ dataDir, workflow, key: auditKey, anchor: values.expect });
      if (values.json) out(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.ok) {
        out(`✓ Audit trail verified: ${result.entries} entries, chained by SHA-256${result.keyed ? " and keyed with PORTAL_AUDIT_KEY" : ""}\n`);
        out(`  head   ${result.head.hash}\n`);
        if (result.anchor) out(`  passes through the expected head at entry ${result.anchor.seq}\n`);
      } else if (result.store) out(`✗ ${result.store.reason}\n`);
      else out(`✗ Audit trail broken at entry ${result.broken.seq}: ${result.broken.reason}\n`);
      return result.ok ? 0 : 1;
    }

    if (command === "export") {
      if (!values.out) return err("portal: export needs --out <dir>\n"), 2;
      const portal = await openPortal({ dataDir, now, auditKey });
      const result = await exportHandover({ portal, out: resolve(cwd, values.out), now });
      if (values.json) out(`${JSON.stringify(result, null, 2)}\n`);
      else {
        const r = result.record;
        out(`✓ Exported the portal to ${values.out}: ${result.files} files\n`);
        out(`  data   ${r.requests} requests, ${r.auditEntries} audit entries, $${result.value} requested\n`);
        out(`  head   ${r.auditHead.hash.slice(0, 12)}… (recorded in data/export.json)\n`);
      }
      return 0;
    }

    if (command === "workflow") {
      if (rest[0] !== "check") return err('portal: "workflow" needs a subcommand: portal workflow check [file]\n'), 2;
      const file = rest[1] ? resolve(cwd, rest[1]) : join(PACKAGE_ROOT, "workflows", "approvals.json");
      const workflow = await loadWorkflow(file);
      out(`✓ Workflow "${workflow.name}" is valid: ${workflow.stateNames.length} states, ${workflow.roleNames.length} roles, ${workflow.transitions.length} transitions\n`);
      return 0;
    }
  } catch (error) {
    err(`portal: ${error.message}\n`);
    return 1;
  }
  return 2;
}

/**
 * `portal audit tag`: write the store's keyed head once, for a keyed trail
 * whose store has none. The trail must match the key and pass through a head
 * kept outside the folder; a missing store is rebuilt from the trail.
 */
async function tagHead({ dataDir, anchor, key, out, err }) {
  if (!key) return err("portal: audit tag needs PORTAL_AUDIT_KEY, the key the audit trail was written with\n"), 2;
  if (anchor === undefined) return err("portal: audit tag needs --expect <sha256>: the head from your latest export, kept outside the data folder\n"), 2;
  const text = await readFile(join(dataDir, AUDIT_FILE), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const chain = verifyAuditText(text, { key, anchor });
  if (!chain.ok) return out(`✗ Audit trail broken at entry ${chain.broken.seq}: ${chain.broken.reason}\n`), 1;
  const missing = await access(join(dataDir, STORE_FILE)).then(() => false, () => true);
  let state;
  if (missing) {
    state = project(parseAudit(text), await loadWorkflow(WORKFLOW_PATH));
  } else {
    state = await readState(dataDir);
    if (state.auditHeadMac !== undefined) {
      const problem = headMacProblem(state.auditHead, state.auditHeadMac, key);
      if (problem) return out(`✗ ${problem}; it is not rewritten: restore the folder from an export\n`), 1;
      const differs = storeProblem(state, text, await loadWorkflow(WORKFLOW_PATH));
      if (differs) return out(`✗ ${differs}; nothing written\n`), 1;
      return out(`✓ ${STORE_FILE} already carries the keyed head for entry ${state.auditHead.seq}; nothing written\n`), 0;
    }
    if (state.auditHead.seq !== chain.head.seq || state.auditHead.hash !== chain.head.hash) {
      return out(`✗ the head ${STORE_FILE} records (entry ${state.auditHead.seq}) is not the trail's last entry (entry ${chain.head.seq}); nothing written\n`), 1;
    }
    // Never key a store that is not what the trail says.
    const problem = storeProblem(state, text, await loadWorkflow(WORKFLOW_PATH));
    if (problem) return out(`✗ ${problem}; nothing written\n`), 1;
  }
  await writeState(dataDir, withHeadMac(state, key));
  out(`✓ ${missing ? `Rebuilt ${STORE_FILE} from the audit trail and keyed its head` : `Keyed the head ${STORE_FILE} records`}: entry ${chain.head.seq}\n`);
  out(`  head   ${chain.head.hash}\n`);
  const after = chain.anchor.seq < chain.head.seq ? `; entries ${chain.anchor.seq + 1} to ${chain.head.seq} after it are taken as they stand` : "";
  out(`  passes through the expected head at entry ${chain.anchor.seq}${after}\n`);
  return 0;
}

async function start({ values, env, dataDir, now, out, err, auditKey, onListen }) {
  const port = Number(values.port ?? env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return err(`portal: --port must be a port number\n`), 2;
  const host = values.host ?? env.HOST ?? "127.0.0.1";
  let portal = await openPortal({ dataDir, now, auditKey });
  if (portal.keyed && !auditKey) throw new Error("this audit trail is keyed: set PORTAL_AUDIT_KEY to the key it was written with");
  if (portal.recovered > 0) out(`Rebuilt the store from the audit trail (${portal.recovered} entries it had not recorded)\n`);
  if (portal.snapshot().requests.length === 0 && !values["no-seed"]) {
    await seed(dataDir, { auditKey });
    portal = await openPortal({ dataDir, now, auditKey });
    out(`Seeded ${dataDir} with the Corvane demo data (fictional)\n`);
  }
  const credentials = await loadCredentials({ env, dataDir, roles: portal.workflow.roleNames });
  const token = credentials.intakeToken;
  const handler = createHandler({
    portal,
    intakeToken: token,
    approverTokens: credentials.approverTokens,
    cookieSecret: env.PORTAL_COOKIE_SECRET || undefined,
    secureCookies: env.PORTAL_SECURE_COOKIES === "1",
    now,
    log: (line) => err(`${now().toISOString()} ${line}\n`),
  });
  const { server, url } = await listen(handler, { port, host });
  out(`Corvane operations portal on ${url}\n`);
  out(`  data          ${dataDir} (${portal.snapshot().requests.length} requests${portal.keyed ? ", audit trail keyed" : ""})\n`);
  const { fromFile } = credentials;
  if (fromFile.intake || fromFile.approvers) {
    out(`  demo credentials from ${join(dataDir, CREDENTIALS_FILE)}${credentials.wroteFile ? " (written now)" : ""}; for real use set${fromFile.intake ? " PORTAL_INTAKE_TOKEN" : ""}${fromFile.intake && fromFile.approvers ? " and" : ""}${fromFile.approvers ? " PORTAL_APPROVER_TOKENS" : ""}\n`);
    if (fromFile.intake) out(`  intake        ${token}  (sends requests in, nothing else)\n`);
    if (fromFile.approvers) {
      for (const role of portal.workflow.roleNames) out(`  ${role.padEnd(13)} ${credentials.approverTokens[role]}  (reads, and acts as ${role} only)\n`);
    }
  }
  out("Press Ctrl+C to stop.\n");
  onListen?.({ url, server, token, approverTokens: credentials.approverTokens });
  return new Promise((resolveExit) => {
    const stop = () => server.close(() => resolveExit(0));
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    server.once("close", () => resolveExit(0));
  });
}
