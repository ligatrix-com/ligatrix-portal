// The documents of a handover export, written from what the portal holds at
// the moment of the export. The layout follows ligatrix-handover's package
// format: HANDOVER.md, docs/, checklists/, code/, data/ and drill.json.

import { cents } from "./format.mjs";

const money = (amount) => `$${cents(amount)}`;

export function handoverMd(f) {
  return `# Corvane operations portal: handover

> Corvane Supply Co. is a fictional distributor used in this demo. Every
> request, role, address and amount in this package is invented to show what a
> complete handover of the portal looks like.

## Summary

The operations portal is where Corvane Supply Co. takes in requests (purchases,
refunds, access, support and changes), routes each one through its approvals,
and keeps an audit trail of every step that cannot be quietly edited. Requests
arrive from a web form and from other systems through a JSON API. The portal
keeps its records as two plain files, so its whole working state can be
exported, handed over and restored without any service of ours.

## Handover details

| Item | Value |
| --- | --- |
| System | Corvane operations portal, version ${f.version} |
| Handed over by | Ligatrix |
| Received by | Corvane Supply Co. IT, operations lead (it@corvane.example) |
| Handover date | ${f.exportedOn} |
| Source repository | https://github.com/ligatrix-com/ligatrix-portal |
| Production address | https://ops.corvane.example |

## What you receive

- [The source code](code/), complete, with its ${f.testFiles} test files.
- [The data export](data/) taken on ${f.exportedOn}: ${f.requests} requests and the ${f.auditEntries}
  audit entries that produced them, with the counts, the value and the audit
  trail's last hash recorded in \`data/export.json\`.
- [Architecture notes](docs/architecture.md): the parts of the portal and how they fit.
- [Runbook](docs/runbook.md): how to run, test, back up and restore.
- [Access transfer](docs/access-transfer.md): every account and secret, moved to you.
- [Dependencies](docs/dependencies.md): everything the portal needs, with its licence.
- [Decision records](docs/decisions/): why the portal is built the way it is.
- [Handover checklist](checklists/handover-checklist.md): what was verified, item by item.
- The restore drill (\`drill.json\`): it runs the portal's own tests, then
  rebuilds the records from the audit trail and compares them with the export.

## How to check this package yourself

\`\`\`sh
handover verify corvane-portal.handover.tgz
handover drill corvane-portal.handover.tgz
\`\`\`

Without the tool: \`node --test\` inside \`code/\` runs the tests, and
\`node scripts/restore.mjs ../data var/restore\` inside \`code/\` restores the data.

## Support after handover

Fixes for defects in the delivered code continue for 60 days after the
handover date, by email to the address in the contract, with a reply within
one business day. After that the portal is fully Corvane's: nothing in it
calls back to Ligatrix, and no licence key, account or service of ours is
needed to run, change or redeploy it.

## Sign-off

- [x] Sending side: every access item transferred and its own access removed
- [x] Receiving side: the restore drill run by your own team and passed
`;
}

export function architectureMd() {
  return `# Corvane operations portal: architecture

## Components

| Part | Where | What it does |
| --- | --- | --- |
| Intake | \`code/src/portal.mjs\`, \`code/schemas/intake-request.schema.json\` | Checks every request against the intake schema, refuses a key seen before, and gives each new request a number. |
| Schema validator | \`code/src/schema.mjs\` | Enforces the JSON Schema keywords the intake schema uses, and refuses a schema that asks for any other. |
| Approvals | \`code/workflows/approvals.json\`, \`code/src/workflow.mjs\` | The states, roles and transitions, as data. The workflow code is the only code that decides whether a request may move. |
| Audit trail | \`code/src/audit.mjs\` | One JSON line per step, each carrying the SHA-256 of the one before, and an HMAC-SHA-256 when \`PORTAL_AUDIT_KEY\` is set. Verify names the first entry that does not match. |
| Credentials | \`code/src/credentials.mjs\` | The intake token, which only sends requests in, and one approval credential per role. |
| Store | \`code/src/store.mjs\` | The current requests, as one JSON file replaced atomically on every write. |
| Web and API | \`code/src/server.mjs\`, \`code/src/views.mjs\` | Server-rendered pages and the JSON API, on Node.js's own HTTP module. |
| Export and restore | \`code/src/export.mjs\`, \`code/scripts/restore.mjs\` | Writes this package; rebuilds the records from it and proves nothing was lost. |

## Data and storage

Two files in the data folder (\`var/portal/\` by default): \`audit.jsonl\`, the
append-only trail, and \`requests.json\`, the current state of every request
with the last audit entry it reflects. Every change is appended to the trail
first and then written to the store, one at a time. The store is a projection
of the trail: replaying the trail through the workflow rebuilds it exactly,
which is what the restore does, and what the portal does each time it opens,
verifies or exports: a \`requests.json\` that differs from what the trail says
is refused, naming the request and the field. Amounts are integer cents.

## Integrations

Other systems send requests to \`POST /api/requests\` with the intake token and an
\`Idempotency-Key\` header. A repeated key returns the request it first created
and writes nothing, so a sender can retry safely. The intake token can do
nothing else: reading requests and taking steps on them needs an approval
credential, one per role, and each acts as its own role only.

## Environments

| Environment | Address | Data |
| --- | --- | --- |
| Production | https://ops.corvane.example | Live requests |
| Local | a developer machine with Node.js 20 or later | The demo data, or a restored export |

## Security

The intake API needs the intake token, and every other API call an approval
credential bound to one role; the role is taken from the credential, never
from the request. All are compared in constant time. The web pages
need a sign-in; every form carries a token bound to the sign-in cookie, and
every page is served with a strict content security policy and no scripts.
The portal holds no card or bank details.

## Known limitations

- One process writes at a time: the queue that orders writes lives inside that
  process, so the portal must not run as several copies on one data folder.
- On its own, the audit chain catches an entry changed by hand, a removed or
  inserted entry, a step the workflow does not allow, and a trail cut short
  while the store's head is left alone. A request changed in
  \`requests.json\` alone is refused, with or without the key. Someone who can
  write the data folder can still rewrite an entry, keeping every step one the
  workflow allows, recompute every later hash, or cut entries off the end, and
  write a matching store and head, and the chain alone then verifies.
  \`PORTAL_AUDIT_KEY\`, set from the first entry, keys every entry and the
  store's head, so that edit, forge or cut made without the key is caught.
  Only \`portal audit verify --expect <head>\`, with the head from the latest
  export kept outside the data folder, catches the whole folder put back to an
  older keyed copy, both files deleted, or the trail cut back to an export
  point with that export's \`requests.json\`.
- The demo sign-in is a role picker. In production it sits behind the
  company's own sign-in.
`;
}

export function runbookMd() {
  return `# Corvane operations portal: runbook

## Start locally

Node.js 20 or later; nothing to install.

\`\`\`sh
cd code
npm test
npm start
\`\`\`

\`npm start\` serves the portal on http://127.0.0.1:3000 and seeds the demo data
when the data folder is empty. \`npm run reset\` puts the demo data back.

## Deploy and roll back

1. Tag the release in the repository (\`git tag v0.2.1\`).
2. Copy the tagged folder to the server, set \`PORTAL_DATA_DIR\`,
   \`PORTAL_INTAKE_TOKEN\`, \`PORTAL_APPROVER_TOKENS\`, \`PORTAL_AUDIT_KEY\` and
   \`PORTAL_COOKIE_SECRET\`, and restart the service.
3. To roll back, copy the previous tag's folder and restart. The data format
   is versioned (\`"format": "ligatrix-portal/1"\`), so no data step is needed
   within the same format.

## Back up

Run \`portal export --out <folder>\` every night and keep 30 days. Each export
is a complete copy: the requests, the audit trail and the documents. Copy
\`auditHead.hash\` from each export's \`data/export.json\` into the IT ticket for
that night, where the server cannot write.

## Restore

\`\`\`sh
cd code
node scripts/restore.mjs /path/to/export/data /path/to/new/data-folder
\`\`\`

The script stops with exit code 1 and names the problem if the audit trail is
broken, an entry records a move the workflow does not allow, or the rebuilt
requests, counts or value differ from \`export.json\`.

## Rotate keys

Set a new \`PORTAL_INTAKE_TOKEN\`, give it to each sending system, and restart.
Set new \`PORTAL_APPROVER_TOKENS\` and give each role only its own. A new
\`PORTAL_COOKIE_SECRET\` signs everyone out. \`PORTAL_AUDIT_KEY\` is not rotated
in place: every entry is keyed with it, so keep it as long as the trail.

## Daily checks

- \`portal audit verify --expect <last ticket's head>\` prints "verified" and the
  entry count.
- Last night's export exists and its restore passes.

## Escalation

Corvane IT, operations lead, then the on-call engineer named in the IT rota.
`;
}

export function accessTransferMd() {
  return `# Corvane operations portal: access transfer

## Repository

- [x] Repository moved to the corvane-example organisation, owned by Corvane IT
- [x] Ligatrix's team removed from the repository

## Servers and hosting

- [x] Production server account held by Corvane IT
- [x] Ligatrix's SSH keys removed from the server and the removal confirmed by Corvane IT

## Domains and DNS

- [x] ops.corvane.example managed in Corvane's own DNS account

## Secrets

- [x] PORTAL_INTAKE_TOKEN, PORTAL_APPROVER_TOKENS and PORTAL_COOKIE_SECRET replaced by Corvane IT after the handover
- [x] PORTAL_AUDIT_KEY held by Corvane IT only, outside the server's data folder
- [x] No other key or password is held by the portal; confirmed by a search of the repository and the server

## Admin users

- [x] Corvane's operations lead holds the only admin account on the server
- [x] Every Ligatrix account on the server deleted

## Third-party services

None. The portal calls no outside service; other systems call it.
`;
}

export function dependenciesMd() {
  return `# Corvane operations portal: dependencies

## Runtime

| Dependency | Version | Licence | Used for |
| --- | --- | --- | --- |
| Node.js | 20 or later | MIT | Runs the portal, its tests and the restore |

## Libraries

The portal uses no third-party packages: everything is written against
Node.js's own modules, so there is no lockfile to keep and nothing to update
but Node.js.

## Hosted services

None.
`;
}

export const DECISIONS = [
  [
    "0001-record-architecture-decisions.md",
    `# 1. Record architecture decisions

## Status

Accepted, 2026-11-02.

## Context

The portal will be handed over to Corvane's own team. They need to know why
it is built as it is, so that a sound choice is not undone by accident.

## Decision

Every decision that shapes the portal is written down here as a numbered
record: its context, the decision and its consequences.

## Consequences

A new engineer reads the records before changing the design. A decision that
is reversed gets a new record that says so, and the old one stays.
`,
  ],
  [
    "0002-approvals-as-data.md",
    `# 2. Approvals as data

## Status

Accepted, 2026-11-02.

## Context

Approval rules change: a new threshold, a new role, a step added for one type
of request. When the rules are spread through the code, nobody can say for
sure which moves are possible.

## Decision

The states, roles and transitions live in \`workflows/approvals.json\`. One
module reads it, checks it (every state reachable, every state able to finish,
one outcome per action and amount) and decides every move. A test walks every
state, role, action and boundary amount and proves no other move is possible.

## Consequences

Changing an approval rule is a change to one file, reviewed like code and
checked by the same tests. The restore replays every recorded step through the
workflow, so a step the rules do not allow cannot hide in the data.
`,
  ],
  [
    "0003-chained-audit-trail.md",
    `# 3. A chained, append-only audit trail

## Status

Accepted, 2026-11-02.

## Context

An auditor must be able to trust that the record of who approved what has not
been changed since it was written.

## Decision

Every step is one JSON line, appended and flushed before the store changes.
Each line carries the SHA-256 of the line before it and its own SHA-256. The
store records the last entry's number and hash. \`portal audit verify\` checks
the chain and the head, and names the first entry that does not match.

## Consequences

An edited, removed, reordered or added entry is named. The store can always be
rebuilt from the trail. Someone who can rewrite every later entry and the
store can still forge a history or cut its end. A key kept outside the data folder
(\`PORTAL_AUDIT_KEY\`) catches that, and each export's head is kept elsewhere
too, because only that head catches an older copy of the folder put back.
`,
  ],
];

export function checklistMd(f) {
  return `# Corvane operations portal: handover checklist

## Build and tests

- [x] Clean copy of the delivered source runs its ${f.testFiles} test files with no failures
- [x] No third-party packages to install

## Data

- [x] Export of ${f.exportedOn} taken and included in \`data/\`: ${f.requests} requests, ${f.auditEntries} audit entries, ${money(f.valueCents)} requested in all
- [x] Audit trail verified before the export, and its last hash recorded in \`data/export.json\`

## Restore drill

- [x] Package restored into an empty folder on a machine that never ran the portal
- [x] Every file matched its checksum and every drill step passed

## Access

- [x] Every item in the access transfer confirmed by Corvane IT

## Sign-off

- [x] Sending side signed
- [x] Receiving side signed
`;
}
