// The HTTP server: the intake API, the JSON API and the server-rendered
// pages, on Node.js's own http module.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseAmount } from "./format.mjs";
import { PACKAGE_ROOT } from "./portal.mjs";
import { COOKIE_NAME, createSignIn, parseCookies, sameText } from "./signin.mjs";
import { auditPage, dashboardPage, layout, messagePage, newRequestPage, requestPage, requestsPage, signInPage } from "./views.mjs";

const JSON_LIMIT = 64 * 1024;
const FORM_LIMIT = 16 * 1024;
const ID = /^REQ-\d{4,}$/;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413, `body is larger than ${limit} bytes`);
    if (Number(req.headers["content-length"] ?? 0) > limit) {
      req.resume(); // drain it so the reply can still be read
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on("end", () => (size > limit ? reject(tooLarge()) : resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}
const sendJson = (res, status, value, headers = {}) =>
  send(res, status, `${JSON.stringify(value)}\n`, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
const sendHtml = (res, status, html, headers = {}) =>
  send(res, status, html, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...headers });
const redirect = (res, location, headers = {}) => send(res, 303, "", { Location: location, ...headers });

/** A path after sign-in may only point back into the portal. */
const safeNext = (next) => (typeof next === "string" && /^\/(?!\/)[\w\-/?=&.%]*$/.test(next) ? next : "/");

/**
 * Build the request handler.
 *
 * The API takes two kinds of bearer credential: `intakeToken`, which may only
 * send requests in (POST /api/requests), and `approverTokens`, one per role,
 * each of which reads requests and takes steps as its own role only.
 *
 * @param {{ portal: object, intakeToken?: string, approverTokens?: Record<string, string>, cookieSecret?: string, secureCookies?: boolean, now?: () => Date, log?: (line: string) => void }} options
 */
export function createHandler({ portal, intakeToken, approverTokens = {}, cookieSecret, secureCookies = false, now = () => new Date(), log = () => {} }) {
  const { workflow } = portal;
  const signIn = createSignIn({ secret: cookieSecret ?? randomBytes(32).toString("hex"), secure: secureCookies, roles: workflow.roleNames });
  const css = readFile(join(PACKAGE_ROOT, "src", "assets", "portal.css"), "utf8");
  const holders = [
    ...(intakeToken ? [{ token: intakeToken, kind: "intake", role: null }] : []),
    ...Object.entries(approverTokens)
      .filter(([role, token]) => workflow.roleNames.includes(role) && token)
      .map(([role, token]) => ({ token, kind: "role", role })),
  ];

  /** Who a request's bearer credential belongs to, or null. Every credential is compared, in constant time. */
  const holder = (req) => {
    const header = req.headers.authorization ?? "";
    if (!header.startsWith("Bearer ")) return null;
    const given = header.slice(7);
    let found = null;
    for (const h of holders) if (sameText(given, h.token) && !found) found = h;
    return found;
  };
  const unauthorised = (res) =>
    sendJson(res, 401, { errors: [{ path: "", message: "a valid bearer token is required" }] }, { "WWW-Authenticate": 'Bearer realm="portal"' });
  const forbidden = (res, message) => sendJson(res, 403, { errors: [{ path: "", message }] });

  async function readJson(req) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      throw Object.assign(new HttpError(400, "Content-Type must be application/json"), { path: "" });
    }
    const text = await readBody(req, JSON_LIMIT);
    try {
      return JSON.parse(text);
    } catch {
      throw Object.assign(new HttpError(400, "body is not valid JSON"), { path: "" });
    }
  }

  async function readForm(req) {
    return Object.fromEntries(new URLSearchParams(await readBody(req, FORM_LIMIT)));
  }

  // ---- JSON API -----------------------------------------------------------

  async function api(req, res, url) {
    const who = holder(req);
    if (!who) return unauthorised(res);
    const parts = url.pathname.split("/").filter(Boolean); // ["api", "requests", id?, "actions"?]

    if (parts[1] === "requests" && parts.length === 2 && req.method === "POST") {
      // Intake answers exactly as the contract says: anything but the intake
      // token is a wrong token here.
      if (who.kind !== "intake") return unauthorised(res);
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        if (error.status === 400) return sendJson(res, 400, { errors: [{ path: "", message: error.message }] });
        throw error;
      }
      const result = await portal.submit(body, { idempotencyKey: req.headers["idempotency-key"] ?? "", actor: body?.source ? `api:${body.source}` : undefined });
      if (!result.ok) return sendJson(res, 400, { errors: result.errors });
      const { id, status } = result.request;
      if (!result.duplicate) log(`intake ${id} from ${body.source}`);
      return sendJson(res, result.duplicate ? 200 : 201, { id, status, duplicate: result.duplicate }, result.duplicate ? {} : { Location: `/api/requests/${id}` });
    }
    // Everything else needs an approval credential, and acts as its role.
    if (who.kind !== "role") return forbidden(res, "the intake token can only send requests in; reads and steps need a role's credential");
    if (parts[1] === "requests" && parts.length === 2 && req.method === "GET") {
      const status = url.searchParams.get("status") ?? undefined;
      return sendJson(res, 200, { requests: portal.list({ status }) });
    }
    if (parts[1] === "requests" && parts.length >= 3 && ID.test(parts[2])) {
      const request = portal.get(parts[2]);
      if (!request) return sendJson(res, 404, { errors: [{ path: "", message: `no request ${parts[2]}` }] });
      if (parts.length === 3 && req.method === "GET") {
        return sendJson(res, 200, { request, actions: workflow.roleNames.flatMap((role) => workflow.available(request, role).map((t) => ({ action: t.action, role, to: t.to }))) });
      }
      if (parts.length === 4 && parts[3] === "actions" && req.method === "POST") {
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          if (error.status === 400) return sendJson(res, 400, { errors: [{ path: "", message: error.message }] });
          throw error;
        }
        const errors = [];
        if (typeof body?.action !== "string") errors.push({ path: "/action", message: "is required" });
        if (body?.role !== undefined && typeof body.role !== "string") errors.push({ path: "/role", message: "must be a string" });
        if (body?.note !== undefined && typeof body.note !== "string") errors.push({ path: "/note", message: "must be a string" });
        if (errors.length) return sendJson(res, 400, { errors });
        // The role is the credential's. A body that names another role is refused, not obeyed.
        if (body.role !== undefined && body.role !== who.role) {
          return forbidden(res, `this credential acts as ${who.role} only, not as ${body.role}`);
        }
        const result = await portal.act(parts[2], { action: body.action, role: who.role, note: body.note ?? "", actor: `api:${who.role}` });
        if (!result.ok) return sendJson(res, 409, { errors: [{ path: "/action", message: result.reason }], allowed: result.allowed });
        return sendJson(res, 200, { request: result.request, entry: result.entry.seq });
      }
    }
    if (parts[1] === "audit" && parts[2] === "verify" && parts.length === 3 && req.method === "GET") {
      return sendJson(res, 200, await portal.verify());
    }
    return sendJson(res, 404, { errors: [{ path: "", message: `no route ${req.method} ${url.pathname}` }] });
  }

  // ---- Pages --------------------------------------------------------------

  async function pages(req, res, url) {
    const cookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const role = signIn.read(cookie, now());
    const csrf = role ? signIn.formToken(cookie) : "";
    const page = (status, title, current, body) => sendHtml(res, status, layout({ title, current, role, workflow, csrf, body }));

    if (url.pathname === "/sign-in") {
      if (req.method === "GET") return page(200, "Sign in", null, signInPage({ workflow, next: safeNext(url.searchParams.get("next")) }));
      if (req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
          return page(403, "Refused", null, messagePage({ title: "Refused", message: "That form came from another site." }));
        }
        const form = await readForm(req);
        if (!workflow.roleNames.includes(form.role)) return page(400, "Sign in", null, signInPage({ workflow, next: "/" }));
        const { header } = signIn.issue(form.role, now());
        return redirect(res, safeNext(form.next), { "Set-Cookie": header });
      }
    }
    if (!role) {
      if (req.method !== "GET") return page(403, "Refused", null, messagePage({ title: "Signed out", message: "Sign in again and repeat the step." }));
      return redirect(res, `/sign-in?next=${encodeURIComponent(url.pathname + url.search)}`);
    }

    let form = null;
    if (req.method === "POST") {
      form = await readForm(req);
      if (!signIn.checkFormToken(cookie, form.csrf)) {
        return page(403, "Refused", null, messagePage({ title: "Refused", message: "This form has expired. Open the page again and repeat the step." }));
      }
    }

    if (url.pathname === "/sign-out" && req.method === "POST") return redirect(res, "/sign-in", { "Set-Cookie": signIn.clear() });

    if (url.pathname === "/" && req.method === "GET") {
      const body = dashboardPage({ summary: portal.summary(), workflow, entries: await portal.entries({ limit: 6 }), verify: await portal.verify(), now: now() });
      return page(200, "Dashboard", "/", body);
    }
    if (url.pathname === "/requests" && req.method === "GET") {
      const status = workflow.stateNames.includes(url.searchParams.get("status")) ? url.searchParams.get("status") : undefined;
      return page(200, "Requests", "/requests", requestsPage({ requests: portal.list({ status }), workflow, status, counts: portal.summary().byStatus }));
    }
    if (url.pathname === "/requests/new" && req.method === "GET") {
      return page(200, "New request", "/requests/new", newRequestPage({ csrf, formKey: randomBytes(8).toString("hex"), role, workflow, values: { type: "purchase" } }));
    }
    if (url.pathname === "/requests" && req.method === "POST") {
      const formKey = /^[0-9a-f]{16}$/.test(form.formKey ?? "") ? form.formKey : randomBytes(8).toString("hex");
      const body = {
        externalId: `portal:web-${formKey}`,
        source: "portal",
        type: form.type,
        title: (form.title ?? "").trim(),
        requester: { role: (form.role ?? "").trim() },
        occurredAt: now().toISOString(),
      };
      if ((form.details ?? "").trim() !== "") body.details = form.details.trim();
      if ((form.email ?? "").trim() !== "") body.requester.email = form.email.trim();
      const amount = parseAmount(form.amount);
      const errors = [];
      if (amount === null) errors.push({ path: "/amountCents", message: "must be an amount such as 1,250.00" });
      else if (amount !== undefined) Object.assign(body, { amountCents: amount, currency: "USD" });
      const result = errors.length ? { ok: false, errors } : await portal.submit(body, { actor: `web:${role}` });
      if (!result.ok) {
        return page(400, "New request", "/requests/new", newRequestPage({ csrf, formKey, role, workflow, values: form, errors: result.errors }));
      }
      return redirect(res, `/requests/${result.request.id}?submitted=1`);
    }
    const match = /^\/requests\/(REQ-\d{4,})(\/actions)?$/.exec(url.pathname);
    if (match) {
      const request = portal.get(match[1]);
      if (!request) return page(404, "Not found", "/requests", messagePage({ title: "Not found", message: `There is no request ${match[1]}.` }));
      if (!match[2] && req.method === "GET") {
        const notice = url.searchParams.has("submitted") ? "Request submitted and written to the audit trail." : url.searchParams.has("moved") ? "Done. The step is written to the audit trail." : null;
        const entries = await portal.entries({ request: request.id });
        return page(200, request.id, "/requests", requestPage({ request, workflow, entries, role, csrf, notice }));
      }
      if (match[2] && req.method === "POST") {
        const result = await portal.act(request.id, { action: form.action, role, note: form.note ?? "", actor: `web:${role}` });
        if (!result.ok) {
          const entries = await portal.entries({ request: request.id });
          return page(409, request.id, "/requests", requestPage({ request, workflow, entries, role, csrf, error: result.reason, note: form.note ?? "" }));
        }
        return redirect(res, `/requests/${request.id}?moved=1`);
      }
    }
    if (url.pathname === "/audit" && req.method === "GET") {
      return page(200, "Audit trail", "/audit", auditPage({ entries: await portal.entries(), verify: await portal.verify(), workflow }));
    }
    return page(404, "Not found", null, messagePage({ title: "Not found", message: "There is no page at this address." }));
  }

  return async function handle(req, res) {
    const url = new URL(req.url, "http://portal.local");
    try {
      if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });
      if (url.pathname === "/assets/portal.css") {
        return send(res, 200, await css, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=300" });
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return await api(req, res, url);
      return await pages(req, res, url);
    } catch (error) {
      if (error instanceof HttpError) {
        if (url.pathname.startsWith("/api/")) return sendJson(res, error.status, { errors: [{ path: "", message: error.message }] });
        return sendHtml(res, error.status, error.message);
      }
      log(`error ${req.method} ${url.pathname}: ${error.stack ?? error.message}`);
      if (res.headersSent) return res.end();
      if (url.pathname.startsWith("/api/")) return sendJson(res, 500, { errors: [{ path: "", message: "the portal could not complete this request; try again" }] });
      return sendHtml(res, 500, "The portal could not complete this request. Try again.");
    }
  };
}

/** Start listening. Resolves with the server and the address it listens on. */
export function listen(handler, { port = 3000, host = "127.0.0.1" } = {}) {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ server, url: `http://${host.includes(":") ? `[${host}]` : host}:${address.port}` });
    });
  });
}
