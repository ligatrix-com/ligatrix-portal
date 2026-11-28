// The `portal` command line: start the server, reset the demo data, verify
// the audit trail, export a handover package, check a workflow file.

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { parseArgs as parse } from "node:util";
import { verifyAudit } from "./audit.mjs";
import { exportHandover } from "./export.mjs";
import { PACKAGE_ROOT, openPortal } from "./portal.mjs";
import { reset, seed } from "./seed.mjs";
import { AUDIT_FILE, readState } from "./store.mjs";
import { createHandler, listen } from "./server.mjs";
import { loadWorkflow } from "./workflow.mjs";

export const VERSION = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).version;

const HELP = {
  main: `Usage:
  portal <command> [options]

Commands:
  start                  Serve the portal; seeds the demo data into an empty data folder
  reset                  Clear the data folder and seed the demo data again
  audit verify           Check every audit entry and the head the store recorded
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
  PORTAL_INTAKE_TOKEN     Bearer token for the intake API; a throwaway one is made and printed if unset
  PORTAL_COOKIE_SECRET    Secret that signs the sign-in cookie; a random one is made if unset
  PORTAL_SECURE_COOKIES   Set to 1 behind HTTPS to mark the cookie Secure
`,
  reset: `Usage: portal reset [--data <dir>]

Removes requests.json and audit.jsonl from the data folder, and nothing else,
then seeds the Corvane demo data again.
`,
  audit: `Usage: portal audit verify [--data <dir>] [--json]

Checks that every entry follows the one before it, that no entry was changed,
and that the log ends where the store says it does. Exits 1 and names the
first entry that does not match.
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

  try {
    if (command === "start") return await start({ values, env, dataDir, now, out, err, onListen: io.onListen });

    if (command === "reset") {
      const state = await reset(dataDir);
      out(`Reset ${dataDir}: ${state.requests.length} demo requests and ${state.auditHead.seq} audit entries for Corvane Supply Co. (fictional)\n`);
      return 0;
    }

    if (command === "audit") {
      if (rest[0] !== "verify") return err('portal: "audit" needs a subcommand: portal audit verify\n'), 2;
      // Read the files directly: opening the portal refuses a broken trail,
      // and this command exists to say where it is broken.
      const state = await readState(dataDir);
      const result = await verifyAudit(join(dataDir, AUDIT_FILE), { expect: state.auditHead });
      if (values.json) out(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.ok) out(`✓ Audit trail verified: ${result.entries} entries, chained by SHA-256 (head ${result.head.hash.slice(0, 12)}…)\n`);
      else out(`✗ Audit trail broken at entry ${result.broken.seq}: ${result.broken.reason}\n`);
      return result.ok ? 0 : 1;
    }

    if (command === "export") {
      if (!values.out) return err("portal: export needs --out <dir>\n"), 2;
      const portal = await openPortal({ dataDir, now });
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

async function start({ values, env, dataDir, now, out, err, onListen }) {
  const port = Number(values.port ?? env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return err(`portal: --port must be a port number\n`), 2;
  const host = values.host ?? env.HOST ?? "127.0.0.1";
  let portal = await openPortal({ dataDir, now });
  if (portal.recovered > 0) out(`Rebuilt the store from the audit trail (${portal.recovered} entries it had not recorded)\n`);
  if (portal.snapshot().requests.length === 0 && !values["no-seed"]) {
    await seed(dataDir);
    portal = await openPortal({ dataDir, now });
    out(`Seeded ${dataDir} with the Corvane demo data (fictional)\n`);
  }
  const token = env.PORTAL_INTAKE_TOKEN || randomBytes(16).toString("hex");
  const handler = createHandler({
    portal,
    intakeToken: token,
    cookieSecret: env.PORTAL_COOKIE_SECRET || undefined,
    secureCookies: env.PORTAL_SECURE_COOKIES === "1",
    now,
    log: (line) => err(`${now().toISOString()} ${line}\n`),
  });
  const { server, url } = await listen(handler, { port, host });
  out(`Corvane operations portal on ${url}\n`);
  out(`  data          ${dataDir} (${portal.snapshot().requests.length} requests)\n`);
  if (!env.PORTAL_INTAKE_TOKEN) out(`  intake token  ${token} (throwaway, for this run only; set PORTAL_INTAKE_TOKEN to choose one)\n`);
  out("Press Ctrl+C to stop.\n");
  onListen?.({ url, server, token });
  return new Promise((resolveExit) => {
    const stop = () => server.close(() => resolveExit(0));
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    server.once("close", () => resolveExit(0));
  });
}
