// The API's two kinds of credential.
//
// - The intake token lets another system send requests in, and nothing else:
//   POST /api/requests.
// - An approval credential belongs to one role. It reads requests and takes
//   steps on them as that role only; the role comes from the credential,
//   never from the request body.
//
// In production both come from the environment. For the demo, `portal reset`
// writes random ones into the data folder (credentials.json, readable by its
// owner only) and `portal start` prints them.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WORKFLOW_PATH } from "./portal.mjs";
import { writeFileAtomic } from "./store.mjs";
import { loadWorkflow } from "./workflow.mjs";

export const CREDENTIALS_FILE = "credentials.json";
export const CREDENTIALS_FORMAT = "ligatrix-portal-credentials/1";
const MIN_LENGTH = 16;

const roleNames = async (roles) => roles ?? (await loadWorkflow(WORKFLOW_PATH)).roleNames;
const fresh = (label) => `${label}-${randomBytes(18).toString("hex")}`;

/**
 * Check a set of credentials: every role has one, each is long enough, and
 * no two are the same, so a credential always names exactly one holder.
 * @returns {string[]} problems; an empty list means the set can be used
 */
export function credentialProblems({ intakeToken, approverTokens }, roles) {
  const problems = [];
  if (typeof intakeToken !== "string" || intakeToken.length < MIN_LENGTH) problems.push(`the intake token must be at least ${MIN_LENGTH} characters`);
  for (const role of roles) {
    const token = approverTokens?.[role];
    if (typeof token !== "string" || token.length < MIN_LENGTH) problems.push(`role "${role}" needs an approval credential of at least ${MIN_LENGTH} characters`);
  }
  for (const role of Object.keys(approverTokens ?? {})) if (!roles.includes(role)) problems.push(`role "${role}" is not in the workflow`);
  const all = [intakeToken, ...Object.values(approverTokens ?? {})].filter((t) => typeof t === "string");
  if (new Set(all).size !== all.length) problems.push("every credential must be different from every other");
  return problems;
}

/**
 * Parse PORTAL_APPROVER_TOKENS: `role=credential` pairs separated by commas,
 * for example `requester=…,operations=…,manager=…,finance=…`.
 */
export function parseApproverTokens(text) {
  const tokens = {};
  for (const part of String(text).split(",")) {
    const item = part.trim();
    if (item === "") continue;
    const at = item.indexOf("=");
    if (at <= 0) throw new Error(`PORTAL_APPROVER_TOKENS: "${item.slice(0, 20)}" is not role=credential`);
    const role = item.slice(0, at).trim();
    if (Object.hasOwn(tokens, role)) throw new Error(`PORTAL_APPROVER_TOKENS: role "${role}" is listed twice`);
    tokens[role] = item.slice(at + 1).trim();
  }
  return tokens;
}

/** Write new random demo credentials into the data folder; returns them. */
export async function writeDemoCredentials(dataDir, roles) {
  const names = await roleNames(roles);
  const credentials = {
    format: CREDENTIALS_FORMAT,
    note: "Demo credentials, random on every reset. Set PORTAL_INTAKE_TOKEN and PORTAL_APPROVER_TOKENS for real use.",
    intakeToken: fresh("intake"),
    approverTokens: Object.fromEntries(names.map((role) => [role, fresh(role)])),
  };
  await writeFileAtomic(join(dataDir, CREDENTIALS_FILE), `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  return credentials;
}

/** The demo credentials in the data folder, or null if there are none. */
export async function readDemoCredentials(dataDir) {
  let text;
  try {
    text = await readFile(join(dataDir, CREDENTIALS_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const value = JSON.parse(text);
  if (value?.format !== CREDENTIALS_FORMAT) throw new Error(`${CREDENTIALS_FILE} is not a ${CREDENTIALS_FORMAT} file`);
  return value;
}

/**
 * The credentials `portal start` serves with. Each kind comes from the
 * environment if it is set there, and otherwise from the demo file, which is
 * written first if it is missing.
 * @returns {Promise<{ intakeToken: string, approverTokens: Record<string, string>, fromFile: { intake: boolean, approvers: boolean }, wroteFile: boolean }>}
 */
export async function loadCredentials({ env, dataDir, roles }) {
  const names = await roleNames(roles);
  const fromEnv = { intake: Boolean(env.PORTAL_INTAKE_TOKEN), approvers: Boolean(env.PORTAL_APPROVER_TOKENS) };
  let file = null;
  let wroteFile = false;
  if (!fromEnv.intake || !fromEnv.approvers) {
    file = await readDemoCredentials(dataDir);
    if (!file) {
      file = await writeDemoCredentials(dataDir, names);
      wroteFile = true;
    }
  }
  const credentials = {
    intakeToken: fromEnv.intake ? env.PORTAL_INTAKE_TOKEN : file.intakeToken,
    approverTokens: fromEnv.approvers ? parseApproverTokens(env.PORTAL_APPROVER_TOKENS) : file.approverTokens,
  };
  const problems = credentialProblems(credentials, names);
  if (problems.length > 0) throw new Error(`credentials: ${problems.join("; ")}`);
  return { ...credentials, fromFile: { intake: !fromEnv.intake, approvers: !fromEnv.approvers }, wroteFile };
}
