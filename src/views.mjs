// Server-rendered pages. Plain HTML and one stylesheet; no script runs in
// the browser. Every value from a request or the audit trail is escaped.

import { age, date, dateTime, escapeHtml as e, money } from "./format.mjs";

const TYPES = { purchase: "Purchase", refund: "Refund", access: "Access", support: "Support", change: "Change" };
export const typeLabel = (type) => TYPES[type] ?? type;

/** A status chip, coloured by the tone the workflow gives the state. */
export function statusChip(workflow, status) {
  const tone = workflow.tone(status);
  const cls = tone === "new" ? "status" : `status status-${tone}`;
  return `<span class="${cls}">${e(workflow.label(status))}</span>`;
}

/** Who did something, from the actor an audit entry records. */
export function actorLabel(workflow, actor) {
  const [kind, name] = String(actor).split(":");
  if (kind === "api") return `${name} (API)`;
  if (kind === "web") return `${workflow.roleLabel(name)} (web)`;
  if (kind === "role") return workflow.roleLabel(name);
  return String(actor);
}

/** What an audit entry records, in words. */
export function entryLabel(workflow, entry) {
  if (entry.action === "request.submitted") return "Submitted";
  if (entry.action === "request.moved") {
    const t = workflow.transitions.find((x) => x.from === entry.data.from && x.action === entry.data.action && x.to === entry.data.to);
    return `${t?.label ?? entry.data.action}: ${workflow.label(entry.data.from)} → ${workflow.label(entry.data.to)}`;
  }
  return entry.action;
}

const NAV = [
  ["/", "Dashboard"],
  ["/requests", "Requests"],
  ["/requests/new", "New request"],
  ["/audit", "Audit trail"],
];

/** The page frame: header bar, navigation, the signed-in role, content. */
export function layout({ title, current, role, workflow, csrf, body }) {
  const nav = NAV.map(([href, label]) => `<a href="${href}"${href === current ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  const who = role
    ? `<div class="who"><span>Signed in as <b>${e(workflow.roleLabel(role))}</b> <span class="tag">Demo</span></span>
        <form method="post" action="/sign-out"><input type="hidden" name="csrf" value="${e(csrf)}"><button class="link" type="submit">Sign out</button></form></div>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)} · Corvane operations portal</title>
<link rel="stylesheet" href="/assets/portal.css">
</head>
<body>
<header class="bar"><div class="bar-inner">
  <div class="brand"><strong>Corvane Supply Co.</strong><span>Operations portal</span></div>
  ${role ? `<nav class="nav" aria-label="Main">${nav}</nav>` : '<div class="nav"></div>'}
  ${who}
</div></header>
<main>
${body}
</main>
<footer>Corvane Supply Co. is a fictional distributor used in this demo. Every request, role and amount here is demo data.</footer>
</body>
</html>
`;
}

function chainLine(verify) {
  if (verify.ok) {
    return `<div class="chain"><span class="dot"></span><span>Audit trail verified: ${verify.entries} entries, each chained to the one before by SHA-256. Head <code>${e(verify.head.hash.slice(0, 12))}…</code></span></div>`;
  }
  const label = verify.store ? "The data does not match its audit trail:" : "Audit trail broken:";
  return `<div class="chain"><span class="dot dot-bad"></span><span><b>${label}</b> ${e(verify.broken.reason)}</span></div>`;
}

/** The dashboard: requests by status, what waits on whom, the latest audit entries. */
export function dashboardPage({ summary, workflow, entries, verify, now }) {
  const tiles = workflow.stateNames
    .map((s) => `<a class="tile" href="/requests?status=${s}"><b>${summary.byStatus[s]}</b><span>${e(workflow.label(s))}</span></a>`)
    .join("");
  const approving = new Set(workflow.transitions.filter((t) => t.action === "approve").map((t) => t.from));
  const waiting = summary.waiting.filter((r) => approving.has(r.status));
  const rows = waiting
    .map(
      (r) => `<tr>
  <td class="nowrap"><a href="/requests/${e(r.id)}">${e(r.id)}</a></td>
  <td>${e(r.title)}<div class="faint">${e(typeLabel(r.type))} · ${e(r.requester.role)}</div></td>
  <td class="num">${e(money(r.amountCents, r.currency))}</td>
  <td class="nowrap">${statusChip(workflow, r.status)}<div class="muted">${e(workflow.roleLabel(r.waitsOn))}</div></td>
  <td class="nowrap muted">${e(age(r.updatedAt, now))}</td>
</tr>`,
    )
    .join("\n");
  const feed = entries
    .map(
      (x) => `<li><div class="line1"><span>${x.request ? `<a href="/requests/${e(x.request)}">${e(x.request)}</a> ` : ""}${e(entryLabel(workflow, x))}</span><span class="faint mono">#${x.seq}</span></div>
<div class="line2">${e(actorLabel(workflow, x.actor))} · ${e(dateTime(x.at))}</div></li>`,
    )
    .join("\n");
  const body = `<div class="head"><div><h1>Dashboard</h1>
<p class="lede">${summary.total} requests, ${summary.open} open, worth ${e(money(summary.openValueCents))}.</p></div>
<a class="button" href="/requests/new">New request</a></div>
<div class="tiles">${tiles}</div>
<div class="grid">
<section class="panel" aria-labelledby="waiting">
  <div class="panel-head"><h2 id="waiting">Waiting for approval</h2><span class="muted">${waiting.length} requests, oldest first</span></div>
  <table><thead><tr><th>Request</th><th>Title</th><th class="num">Amount</th><th>Waiting on</th><th>For</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="5" class="muted">Nothing is waiting for approval.</td></tr>'}</tbody></table>
</section>
<section class="panel" aria-labelledby="latest">
  <div class="panel-head"><h2 id="latest">Latest audit entries</h2><a href="/audit">All entries</a></div>
  <ul class="feed">${feed || '<li class="muted">No entries yet.</li>'}</ul>
  ${chainLine(verify)}
</section>
</div>`;
  return body;
}

/** Every request, filtered by status. */
export function requestsPage({ requests, workflow, status, counts }) {
  const all = Object.values(counts).reduce((a, b) => a + b, 0);
  const filters = [`<a href="/requests"${status ? "" : ' aria-current="true"'}>All ${all}</a>`]
    .concat(workflow.stateNames.map((s) => `<a href="/requests?status=${s}"${status === s ? ' aria-current="true"' : ""}>${e(workflow.label(s))} ${counts[s]}</a>`))
    .join("");
  const rows = [...requests]
    .reverse()
    .map(
      (r) => `<tr>
  <td class="nowrap"><a href="/requests/${e(r.id)}">${e(r.id)}</a></td>
  <td>${e(r.title)}</td>
  <td>${e(typeLabel(r.type))}</td>
  <td>${e(r.requester.role)}</td>
  <td class="num">${e(money(r.amountCents, r.currency))}</td>
  <td>${statusChip(workflow, r.status)}</td>
  <td class="nowrap muted">${e(date(r.updatedAt))}</td>
</tr>`,
    )
    .join("\n");
  return `<div class="head"><div><h1>Requests</h1><p class="lede">Newest first.</p></div><a class="button" href="/requests/new">New request</a></div>
<div class="filters">${filters}</div>
<section class="panel"><table>
<thead><tr><th>Request</th><th>Title</th><th>Type</th><th>Requester</th><th class="num">Amount</th><th>Status</th><th>Updated</th></tr></thead>
<tbody>${rows || '<tr><td colspan="7" class="muted">No requests with this status.</td></tr>'}</tbody></table></section>`;
}

function happyPath(workflow, request) {
  const path = ["submitted", "in_review"];
  if ((request.amountCents ?? 0) >= 500000 || request.status === "finance_review") path.push("finance_review");
  path.push("approved", "fulfilled");
  if (!path.includes(request.status)) path.push(request.status);
  return `<ol class="path">${path.map((s) => `<li${s === request.status ? ' class="here"' : ""}>${e(workflow.label(s))}</li>`).join("")}</ol>`;
}

/** One request: its facts, what the signed-in role may do, and its trail. */
export function requestPage({ request, workflow, entries, role, csrf, error, notice, note = "" }) {
  const facts = [
    ["Type", typeLabel(request.type)],
    ["Requester", request.requester.role],
    ["Email", request.requester.email ?? ""],
    ["Amount", money(request.amountCents, request.currency) || "None"],
    ["Source", request.source],
    ["External id", request.externalId],
    ["Occurred", dateTime(request.occurredAt)],
    ["Received", dateTime(request.receivedAt)],
  ].filter(([, v]) => v !== "");
  const available = workflow.available(request, role);
  const waits = workflow.waitsOn(request.status);
  const actions = available.length
    ? `<form method="post" action="/requests/${e(request.id)}/actions" class="stack">
  <input type="hidden" name="csrf" value="${e(csrf)}">
  <label><span>Note <span class="hint">${available.some((t) => t.noteRequired) ? "Needed to reject or ask for changes." : "Optional."}</span></span>
  <textarea name="note" maxlength="1000">${e(note)}</textarea></label>
  <div class="actions">${available
    .map((t, i) => `<button type="submit" name="action" value="${e(t.action)}" class="${t.to === "rejected" || t.to === "withdrawn" ? "danger" : i === 0 ? "" : "quiet"}">${e(t.label)}</button>`)
    .join("")}</div>
</form>`
    : `<p class="muted">${
        workflow.isTerminal(request.status)
          ? `This request is ${e(workflow.label(request.status).toLowerCase())}. Nothing more can happen to it.`
          : `Nothing for the ${e(workflow.roleLabel(role).toLowerCase())} to do here. It waits on the ${e(workflow.roleLabel(waits).toLowerCase())}.`
      }</p>`;
  const trail = [...entries]
    .reverse()
    .map(
      (x) => `<li><div class="line1"><span>${e(entryLabel(workflow, x))}</span><span class="faint mono">#${x.seq}</span></div>
<div class="line2">${e(actorLabel(workflow, x.actor))} · ${e(dateTime(x.at))} · <span class="mono">${e(x.hash.slice(0, 10))}</span></div>${
        x.data?.note ? `<div class="line2">“${e(x.data.note)}”</div>` : ""
      }</li>`,
    )
    .join("\n");
  return `<p class="crumb"><a href="/requests">Requests</a> / ${e(request.id)}</p>
<div class="head"><div><h1>${e(request.title)}</h1><p class="lede">${e(request.id)} · ${statusChip(workflow, request.status)}</p></div></div>
${notice ? `<div class="notice notice-ok">${e(notice)}</div>` : ""}
${error ? `<div class="notice notice-stop">${e(error)}</div>` : ""}
<div class="grid-detail">
<div class="column">
<section class="panel"><div class="panel-head"><h2>Request</h2><span class="muted">${e(typeLabel(request.type))}</span></div>
<dl class="facts">${facts.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join("")}</dl>
${request.details ? `<div class="prose">${e(request.details)}</div>` : ""}
</section>
<section class="panel"><div class="panel-head"><h2>Where it is</h2><span class="muted">${workflow.isTerminal(request.status) ? "Closed" : `Waits on the ${e(workflow.roleLabel(waits).toLowerCase())}`}</span></div>
${happyPath(workflow, request)}</section>
</div>
<div class="column">
<section class="panel"><div class="panel-head"><h2>Your action</h2><span class="muted">${e(workflow.roleLabel(role))}</span></div>
<div class="panel-body">${actions}</div></section>
<section class="panel"><div class="panel-head"><h2>Audit trail</h2><span class="muted">${entries.length} entries</span></div>
<ul class="feed">${trail}</ul></section>
</div>
</div>`;
}

/** The intake form. Errors are shown beside the field they belong to. */
export function newRequestPage({ values = {}, errors = [], csrf, formKey, role, workflow }) {
  const err = (field) => {
    const found = errors.filter((x) => x.path === `/${field}` || x.path.startsWith(`/${field}/`));
    return found.length ? ` <span class="field-error">${e(found.map((x) => x.message).join("; "))}</span>` : "";
  };
  const other = errors.filter((x) => !["/type", "/title", "/details", "/requester", "/amountCents", "/currency"].some((p) => x.path.startsWith(p)));
  const options = Object.entries(TYPES)
    .map(([v, l]) => `<option value="${v}"${values.type === v ? " selected" : ""}>${l}</option>`)
    .join("");
  return `<p class="crumb"><a href="/requests">Requests</a> / New</p>
<div class="head"><div><h1>New request</h1><p class="lede">It starts as submitted and waits on the operations lead.</p></div></div>
${other.length ? `<div class="notice notice-stop">${other.map((x) => e(x.message)).join("<br>")}</div>` : ""}
<div class="grid-detail"><div class="column"><section class="panel"><div class="panel-body">
<form method="post" action="/requests" class="stack" novalidate>
  <input type="hidden" name="csrf" value="${e(csrf)}">
  <input type="hidden" name="formKey" value="${e(formKey)}">
  <div class="row2">
    <label><span>Type${err("type")}</span><select name="type">${options}</select></label>
    <label><span>Amount <span class="hint">Leave empty if no money is involved.</span>${err("amountCents")}</span>
      <input type="text" name="amount" inputmode="decimal" placeholder="1,250.00" value="${e(values.amount ?? "")}"></label>
  </div>
  <label><span>Title${err("title")}</span><input type="text" name="title" maxlength="140" value="${e(values.title ?? "")}"></label>
  <label><span>Details <span class="hint">What is needed, and why.</span>${err("details")}</span><textarea name="details" maxlength="4000">${e(values.details ?? "")}</textarea></label>
  <div class="row2">
    <label><span>Requester's role${err("requester")}</span><input type="text" name="role" value="${e(values.role ?? workflow.roleLabel(role))}"></label>
    <label><span>Email <span class="hint">Optional.</span>${err("requester/email")}</span><input type="email" name="email" value="${e(values.email ?? "")}"></label>
  </div>
  <div class="actions"><button type="submit">Submit request</button><a class="button quiet" href="/requests">Cancel</a></div>
</form></div></section></div>
<div class="column"><section class="panel"><div class="panel-head"><h2>What happens next</h2></div><div class="panel-body muted">
<p>The operations lead sends it for review, and the department manager approves it, asks for changes or rejects it.</p>
<p>Requests of $5,000.00 or more also need the finance lead's approval.</p>
<p>Every step is written to the audit trail, with who took it and when.</p></div></section></div></div>`;
}

/** The whole audit trail, newest first, with the result of verifying it. */
export function auditPage({ entries, verify, workflow }) {
  const rows = entries
    .map(
      (x) => `<tr>
  <td class="num mono">${x.seq}</td>
  <td class="nowrap muted">${e(dateTime(x.at))}</td>
  <td>${e(actorLabel(workflow, x.actor))}</td>
  <td>${x.request ? `<a href="/requests/${e(x.request)}">${e(x.request)}</a>` : ""}</td>
  <td>${e(entryLabel(workflow, x))}</td>
  <td class="mono faint">${e(x.hash.slice(0, 12))}</td>
</tr>`,
    )
    .join("\n");
  return `<div class="head"><div><h1>Audit trail</h1><p class="lede">Append-only. Each entry carries the SHA-256 of the one before it, so an edit anywhere breaks the chain at that entry.</p></div></div>
<section class="panel">${chainLine(verify)}
<table><thead><tr><th class="num">#</th><th>When</th><th>Who</th><th>Request</th><th>What</th><th>Hash</th></tr></thead>
<tbody>${rows || '<tr><td colspan="6" class="muted">No entries yet.</td></tr>'}</tbody></table></section>`;
}

/** The demo sign-in: choose a role. */
export function signInPage({ workflow, next }) {
  const buttons = workflow.roleNames
    .map((r) => `<button type="submit" name="role" value="${e(r)}"><b>${e(workflow.roleLabel(r))}</b><span class="muted">${e(describeRole(r))}</span></button>`)
    .join("");
  return `<div class="signin"><section class="panel">
<div class="panel-head"><h2>Sign in to the operations portal</h2><span class="tag">Demo</span></div>
<div class="panel-body">
<p class="muted">Choose a role. In a real deployment this page is replaced by the company's own sign-in.</p>
<form method="post" action="/sign-in" class="roles">
<input type="hidden" name="next" value="${e(next)}">
${buttons}
</form></div></section></div>`;
}

function describeRole(role) {
  return (
    { requester: "Submits and withdraws", operations: "Triages and fulfils", manager: "Approves and rejects", finance: "Approves large amounts" }[role] ?? ""
  );
}

/** A plain message page (not found, refused). */
export function messagePage({ title, message }) {
  return `<div class="head"><div><h1>${e(title)}</h1><p class="lede">${e(message)}</p></div></div><p><a href="/">Back to the dashboard</a></p>`;
}
