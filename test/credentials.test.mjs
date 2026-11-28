import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { credentialProblems, loadCredentials, parseApproverTokens, readDemoCredentials } from "../src/credentials.mjs";
import { tempDir } from "../test-support/helpers.mjs";

const ROLES = ["requester", "operations", "manager", "finance"];
const APPROVERS = "requester=req-credential-0001,operations=ops-credential-0001,manager=mgr-credential-0001,finance=fin-credential-0001";

test("PORTAL_APPROVER_TOKENS is parsed as role=credential pairs, and malformed lists are refused", () => {
  assert.deepEqual(parseApproverTokens(` ${APPROVERS.replaceAll(",", " , ")} ,`), {
    requester: "req-credential-0001",
    operations: "ops-credential-0001",
    manager: "mgr-credential-0001",
    finance: "fin-credential-0001",
  });
  assert.throws(() => parseApproverTokens("finance"), /is not role=credential/);
  assert.throws(() => parseApproverTokens("finance=a,finance=b"), /role "finance" is listed twice/);
});

test("a credential set must cover every role, with long and different values", () => {
  const good = { intakeToken: "intake-credential-01", approverTokens: parseApproverTokens(APPROVERS) };
  assert.deepEqual(credentialProblems(good, ROLES), []);
  const { finance: _f, ...missing } = good.approverTokens;
  assert.match(credentialProblems({ ...good, approverTokens: missing }, ROLES).join(), /role "finance" needs an approval credential/);
  assert.match(credentialProblems({ ...good, intakeToken: "short" }, ROLES).join(), /intake token must be at least 16/);
  assert.match(credentialProblems({ ...good, intakeToken: "fin-credential-0001" }, ROLES).join(), /every credential must be different/);
  assert.match(credentialProblems({ ...good, approverTokens: { ...good.approverTokens, owner: "owner-credential-01" } }, ROLES).join(), /role "owner" is not in the workflow/);
});

test("start takes each kind from the environment when set, and from the demo file otherwise, writing it once", async () => {
  const dataDir = await tempDir();
  const env = { PORTAL_INTAKE_TOKEN: "intake-credential-01", PORTAL_APPROVER_TOKENS: APPROVERS };
  const fromEnv = await loadCredentials({ env, dataDir, roles: ROLES });
  assert.deepEqual([fromEnv.intakeToken, fromEnv.approverTokens.manager, fromEnv.fromFile, fromEnv.wroteFile], ["intake-credential-01", "mgr-credential-0001", { intake: false, approvers: false }, false]);
  assert.equal(await readDemoCredentials(dataDir), null, "nothing is written when the environment has both");

  const demo = await loadCredentials({ env: {}, dataDir, roles: ROLES });
  assert.deepEqual([demo.fromFile, demo.wroteFile], [{ intake: true, approvers: true }, true]);
  const again = await loadCredentials({ env: {}, dataDir, roles: ROLES });
  assert.deepEqual([again.intakeToken, again.wroteFile], [demo.intakeToken, false], "the file is read, not replaced");
  const mixed = await loadCredentials({ env: { PORTAL_INTAKE_TOKEN: "intake-credential-01" }, dataDir, roles: ROLES });
  assert.deepEqual([mixed.intakeToken, mixed.approverTokens.finance], ["intake-credential-01", demo.approverTokens.finance]);
  assert.equal(JSON.parse(await readFile(join(dataDir, "credentials.json"), "utf8")).format, "ligatrix-portal-credentials/1");
  await assert.rejects(loadCredentials({ env: { ...env, PORTAL_APPROVER_TOKENS: "finance=fin-credential-0001" }, dataDir, roles: ROLES }), /role "requester" needs an approval credential/);
});
