import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
  assert.equal(reset.stdout, `Reset ${data}: 22 demo requests and 63 audit entries for Corvane Supply Co. (fictional)\n`);
  const verify = await cli(["audit", "verify", "--data", data]);
  assert.equal(verify.code, 0);
  assert.match(verify.stdout, /^✓ Audit trail verified: 63 entries, chained by SHA-256 \(head [0-9a-f]{12}…\)\n$/);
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

test("start seeds an empty folder, serves the portal and stops cleanly", async () => {
  const data = await tempDir();
  const child = spawn(process.execPath, [join(ROOT, "bin", "portal.mjs"), "start", "--port", "0", "--data", data], {
    env: { PATH: process.env.PATH, PORTAL_INTAKE_TOKEN: "cli-test-token-0123" },
  });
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
  assert.doesNotMatch(stdout, /intake token/, "a token set in the environment is not printed");
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true });
  const listed = await fetch(`${url}/api/requests`, { headers: { Authorization: "Bearer cli-test-token-0123" } });
  assert.equal((await listed.json()).requests.length, 22);
  const code = await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
  assert.equal(code, 0);
});

test("start refuses a port that is not a port", async () => {
  const result = await cli(["start", "--port", "http", "--data", await tempDir()]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--port must be a port number/);
});
