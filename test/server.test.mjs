import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { APPROVERS, TOKEN, asRole, emptyPortal, formToken, intake, postAction, postIntake, seededPortal, signIn, startServer } from "../test-support/helpers.mjs";

const json = async (res) => ({ status: res.status, body: await res.json() });
const auth = { Authorization: `Bearer ${TOKEN}` };
const ROLES = Object.keys(APPROVERS);
const form = (fields) => ({ "Content-Type": "application/x-www-form-urlencoded", body: new URLSearchParams(fields) });
async function postForm(url, path, cookie, fields) {
  const { body, ...headers } = form(fields);
  return fetch(`${url}${path}`, { method: "POST", headers: { ...headers, Cookie: cookie }, body, redirect: "manual" });
}
const page = (url, path, cookie) => fetch(`${url}${path}`, { headers: { Cookie: cookie }, redirect: "manual" });

test("intake: 201 for a new request, 200 and duplicate for the same key, written once", async () => {
  const portal = await emptyPortal();
  const url = await startServer(portal);
  const first = await postIntake(url, intake());
  assert.equal(first.status, 201);
  assert.equal(first.headers.get("location"), "/api/requests/REQ-0001");
  assert.deepEqual(await first.json(), { id: "REQ-0001", status: "submitted", duplicate: false });
  const again = await json(await postIntake(url, intake({ title: "Sent again by a retry" })));
  assert.deepEqual(again, { status: 200, body: { id: "REQ-0001", status: "submitted", duplicate: true } });
  assert.equal((await readFile(portal.auditPath, "utf8")).trim().split("\n").length, 1);
  assert.equal(portal.get("REQ-0001").title, "Refund for a returned order");
});

test("intake: 400 names the path of every fault", async () => {
  const url = await startServer(await emptyPortal());
  const missing = intake();
  delete missing.title;
  assert.deepEqual(await json(await postIntake(url, missing)), { status: 400, body: { errors: [{ path: "/title", message: "is required" }] } });
  const bad = await json(await postIntake(url, intake({ type: "invoice", amountCents: 1.5 })));
  assert.deepEqual(bad.body.errors.map((e) => e.path), ["/type", "/amountCents"]);
  assert.deepEqual((await json(await postIntake(url, intake(), { key: null }))).body.errors[0].path, "/externalId");
  assert.match((await json(await postIntake(url, intake(), { key: "crm:CS-9" }))).body.errors[0].message, /Idempotency-Key/);
  assert.equal((await postIntake(url, "{ not json")).status, 400);
  assert.deepEqual((await json(await postIntake(url, intake(), { headers: { "Content-Type": "text/plain" } }))).body.errors[0], { path: "", message: "Content-Type must be application/json" });
});

test("intake: 401 without the right bearer token, checked before the body is read", async () => {
  const url = await startServer(await emptyPortal());
  for (const token of [null, "wrong-token", `${TOKEN}x`, ""]) {
    const res = await postIntake(url, "{ not even json", { token });
    assert.equal(res.status, 401, `token ${token}`);
    assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="portal"');
  }
  const noToken = await startServer(await emptyPortal(), { intakeToken: undefined });
  assert.equal((await postIntake(noToken, intake())).status, 401, "no token configured means no intake");
});

test("intake: a body over 64 KB is refused with 413", async () => {
  const url = await startServer(await emptyPortal());
  const big = JSON.stringify(intake({ details: "x".repeat(70 * 1024) }));
  assert.equal((await postIntake(url, big)).status, 413);
  // Without a Content-Length the limit is counted as the body arrives.
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest(`${url}/api/requests`, { method: "POST", headers: { ...auth, "Content-Type": "application/json", "Transfer-Encoding": "chunked" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    for (let i = 0; i < 70; i++) req.write("x".repeat(1024));
    req.end();
  });
  assert.equal(status, 413);
});

test("API: list, read and move requests with a role's credential; 409 for a refused move, 404 for an unknown one", async () => {
  const portal = await seededPortal();
  const url = await startServer(portal);
  const list = await json(await fetch(`${url}/api/requests?status=finance_review`, { headers: asRole("finance") }));
  assert.deepEqual(list.body.requests.map((r) => r.status), ["finance_review", "finance_review"]);
  const id = list.body.requests[0].id;
  const one = await json(await fetch(`${url}/api/requests/${id}`, { headers: asRole("operations") }));
  assert.deepEqual(one.body.actions, [
    { action: "approve", role: "finance", to: "approved" },
    { action: "reject", role: "finance", to: "rejected" },
  ]);
  const refused = await json(await postAction(url, id, { action: "approve" }, "manager"));
  assert.equal(refused.status, 409, "the manager's credential acts as the manager, whom the workflow refuses here");
  assert.match(refused.body.errors[0].message, /cannot "approve"/);
  assert.deepEqual(refused.body.allowed, []);
  assert.deepEqual((await json(await postAction(url, id, {}, "finance"))).body.errors, [{ path: "/action", message: "is required" }]);
  assert.deepEqual((await json(await postAction(url, id, { action: "approve", role: 7 }, "finance"))).body.errors, [{ path: "/role", message: "must be a string" }]);
  const done = await json(await postAction(url, id, { action: "approve", note: "Budget confirmed" }, "finance"));
  assert.equal(done.status, 200, "the role is the credential's, so the body need not name it");
  assert.equal(done.body.request.status, "approved");
  assert.equal(done.body.entry, 64);
  const [entry] = await portal.entries({ limit: 1 });
  assert.deepEqual([entry.actor, entry.data.role], ["api:finance", "finance"]);
  assert.equal((await fetch(`${url}/api/requests/REQ-9999`, { headers: asRole("finance") })).status, 404);
  assert.equal((await fetch(`${url}/api/requests`, { headers: {} })).status, 401);
  assert.equal((await fetch(`${url}/api/requests`, { headers: asRole(null, { token: "test-finance-credentialx" }) })).status, 401);
  assert.equal((await fetch(`${url}/api/nothing`, { headers: asRole("finance") })).status, 404);
  const verify = await json(await fetch(`${url}/api/audit/verify`, { headers: asRole("manager") }));
  assert.deepEqual([verify.body.ok, verify.body.entries], [true, 64]);
});

test("API: the intake token sends requests in and nothing else: 403 on every read and every step", async () => {
  const portal = await seededPortal();
  const url = await startServer(portal);
  const id = portal.list({ status: "finance_review" })[0].id;
  for (const body of [{ action: "approve", role: "finance" }, { action: "approve", role: "manager" }, { action: "approve" }]) {
    const res = await json(await postAction(url, id, body, { token: TOKEN }));
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.match(res.body.errors[0].message, /the intake token can only send requests in/);
  }
  for (const path of ["/api/requests", `/api/requests/${id}`, "/api/audit/verify"]) {
    assert.equal((await fetch(`${url}${path}`, { headers: auth })).status, 403, path);
  }
  assert.equal(portal.get(id).status, "finance_review", "the request did not move");
  assert.equal(portal.summary().auditEntries, 63, "nothing was written to the audit trail");
});

test("API: each role's credential acts as that role only: all 12 other-role steps are refused with 403", async () => {
  const portal = await seededPortal();
  const url = await startServer(portal);
  const id = portal.list({ status: "finance_review" })[0].id;
  let refused = 0;
  for (const holder of ROLES) {
    for (const other of ROLES.filter((r) => r !== holder)) {
      const res = await json(await postAction(url, id, { action: "approve", role: other, note: "x" }, holder));
      assert.equal(res.status, 403, `${holder} acting as ${other}`);
      assert.equal(res.body.errors[0].message, `this credential acts as ${holder} only, not as ${other}`);
      refused += 1;
    }
  }
  assert.equal(refused, ROLES.length * (ROLES.length - 1));
  assert.equal(refused, 12);
  assert.equal(portal.get(id).status, "finance_review");
  assert.equal(portal.summary().auditEntries, 63, "no refused step was written");
  // Naming its own role is allowed.
  assert.equal((await postAction(url, id, { action: "approve", role: "finance" }, "finance")).status, 200);
});

test("API: an approval credential is a wrong token for intake, so intake answers 401 as the contract says", async () => {
  const portal = await emptyPortal();
  const url = await startServer(portal);
  for (const role of ROLES) assert.equal((await postIntake(url, intake(), { token: APPROVERS[role] })).status, 401, role);
  assert.equal(portal.snapshot().requests.length, 0);
});

test("pages: signed out, every page sends you to sign in and back", async () => {
  const url = await startServer(await seededPortal());
  const res = await fetch(`${url}/requests?status=approved`, { redirect: "manual" });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/sign-in?next=%2Frequests%3Fstatus%3Dapproved");
  const signInPage = await fetch(`${url}/sign-in?next=%2Frequests`);
  assert.match(await signInPage.text(), /name="next" value="\/requests"/);
  const back = await postForm(url, "/sign-in", "", { role: "manager", next: "/requests" });
  assert.equal(back.headers.get("location"), "/requests");
  const cookie = back.headers.get("set-cookie");
  assert.match(cookie, /^portal_signin=manager\.\d+\.[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=28800$/);
  for (const next of ["//elsewhere.example/", "https://elsewhere.example/", "/\\elsewhere"]) {
    assert.equal((await postForm(url, "/sign-in", "", { role: "manager", next })).headers.get("location"), "/", next);
  }
  assert.equal((await postForm(url, "/sign-in", "", { role: "owner" })).status, 400);
  const foreign = await fetch(`${url}/sign-in`, { method: "POST", headers: { Origin: "https://elsewhere.example", ...form({}) }, body: new URLSearchParams({ role: "finance" }), redirect: "manual" });
  assert.equal(foreign.status, 403);
});

test("pages: a changed or forged sign-in cookie is not accepted", async () => {
  const url = await startServer(await seededPortal());
  const cookie = await signIn(url, "requester");
  assert.equal((await page(url, "/", cookie)).status, 200);
  const [name, value] = cookie.split("=");
  const [, expires, mac] = value.split(".");
  for (const forged of [`${name}=finance.${expires}.${mac}`, `${name}=requester.${Number(expires) + 1}.${mac}`, `${name}=requester.${expires}.${"0".repeat(64)}`, `${name}=finance`]) {
    assert.equal((await page(url, "/", forged)).status, 303, forged);
  }
  const otherServer = await startServer(await seededPortal(), { cookieSecret: "a-different-secret" });
  assert.equal((await page(otherServer, "/", cookie)).status, 303, "a cookie from another secret");
});

test("pages: the dashboard shows counts, what waits for approval and the latest entries", async () => {
  const url = await startServer(await seededPortal());
  const cookie = await signIn(url, "finance");
  const res = await page(url, "/", cookie);
  const html = await res.text();
  assert.match(html, /22 requests, 14 open/);
  assert.match(html, /Waiting for approval/);
  assert.match(html, /Latest audit entries/);
  assert.match(html, /Audit trail verified: 63 entries/);
  assert.match(html, /Finance lead/);
  assert.doesNotMatch(html, /<script/i);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'; style-src 'self'/);
  for (const path of ["/requests", "/requests?status=rejected", "/requests/new", "/requests/REQ-0001", "/audit"]) {
    assert.equal((await page(url, path, cookie)).status, 200, path);
  }
  assert.equal((await page(url, "/requests/REQ-9999", cookie)).status, 404);
  assert.equal((await page(url, "/nowhere", cookie)).status, 404);
});

test("pages: text from a request is escaped", async () => {
  const portal = await emptyPortal();
  await portal.submit(intake({ title: '<img src=x onerror="alert(1)">', details: "</textarea><b>bold</b>" }));
  const url = await startServer(portal);
  const html = await (await page(url, "/requests/REQ-0001", await signIn(url, "operations"))).text();
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<b>bold<\/b>/);
});

test("pages: the request form creates one request, even if sent twice", async () => {
  const portal = await emptyPortal();
  const url = await startServer(portal);
  const cookie = await signIn(url, "requester");
  const html = await (await page(url, "/requests/new", cookie)).text();
  const csrf = formToken(html);
  const formKey = /name="formKey" value="([0-9a-f]{16})"/.exec(html)[1];
  const fields = { csrf, formKey, type: "purchase", title: "Label printer ribbons", role: "Shipping clerk", email: "", amount: "1,250.00", details: "" };
  const first = await postForm(url, "/requests", cookie, fields);
  assert.equal(first.status, 303);
  assert.equal(first.headers.get("location"), "/requests/REQ-0001?submitted=1");
  assert.equal((await postForm(url, "/requests", cookie, fields)).headers.get("location"), "/requests/REQ-0001?submitted=1");
  assert.equal(portal.snapshot().requests.length, 1);
  const stored = portal.get("REQ-0001");
  assert.deepEqual([stored.externalId, stored.amountCents, stored.currency, stored.requester], [`portal:web-${formKey}`, 125000, "USD", { role: "Shipping clerk" }]);
  assert.equal((await portal.entries())[0].actor, "web:requester");

  const invalid = await postForm(url, "/requests", cookie, { ...fields, formKey: "0123456789abcdef", title: "", amount: "12,50" });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /must be an amount such as 1,250.00/);
  const empty = await postForm(url, "/requests", cookie, { ...fields, formKey: "0123456789abcdee", title: "" });
  assert.match(await empty.text(), /at least 3 characters/);
  assert.equal(portal.snapshot().requests.length, 1);
});

test("pages: a form without its token is refused, and the step is not taken", async () => {
  const portal = await seededPortal();
  const url = await startServer(portal);
  const cookie = await signIn(url, "operations");
  assert.equal((await postForm(url, "/requests/REQ-0001/actions", cookie, { action: "triage" })).status, 403);
  assert.equal((await postForm(url, "/requests/REQ-0001/actions", cookie, { action: "triage", csrf: "0".repeat(32) })).status, 403);
  assert.equal((await postForm(url, "/requests/REQ-0001/actions", "", { action: "triage" })).status, 403, "signed out");
  assert.equal(portal.summary().auditEntries, 63);
});

test("pages: a step taken on the request page is written as the signed-in role", async () => {
  const portal = await seededPortal();
  const url = await startServer(portal);
  const [id] = portal.list({ status: "submitted" }).map((r) => r.id);
  const cookie = await signIn(url, "operations");
  const csrf = formToken(await (await page(url, `/requests/${id}`, cookie)).text());
  const refused = await postForm(url, `/requests/${id}/actions`, cookie, { csrf, action: "reject", note: "" });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /needs a note saying why/);
  const moved = await postForm(url, `/requests/${id}/actions`, cookie, { csrf, action: "triage" });
  assert.equal(moved.headers.get("location"), `/requests/${id}?moved=1`);
  assert.equal(portal.get(id).status, "in_review");
  assert.equal((await portal.entries({ limit: 1 }))[0].actor, "web:operations");
  const after = await (await page(url, `/requests/${id}?moved=1`, cookie)).text();
  assert.match(after, /The step is written to the audit trail/);
});

test("pages: signing out clears the cookie", async () => {
  const url = await startServer(await seededPortal());
  const cookie = await signIn(url, "manager");
  const csrf = formToken(await (await page(url, "/", cookie)).text());
  const res = await postForm(url, "/sign-out", cookie, { csrf });
  assert.equal(res.headers.get("location"), "/sign-in");
  assert.match(res.headers.get("set-cookie"), /^portal_signin=; .*Max-Age=0/);
});

test("health and the stylesheet answer without signing in", async () => {
  const url = await startServer(await emptyPortal());
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true });
  const css = await fetch(`${url}/assets/portal.css`);
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  assert.match(await css.text(), /:root/);
});

test("secure cookies are marked Secure when the portal runs behind HTTPS", async () => {
  const url = await startServer(await emptyPortal(), { secureCookies: true });
  const res = await postForm(url, "/sign-in", "", { role: "finance" });
  assert.match(res.headers.get("set-cookie"), /; Secure/);
});
