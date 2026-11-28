# ligatrix-portal

A working operations portal: request intake, approvals, audit trail and handover export.

![CI](https://github.com/ligatrix-com/ligatrix-portal/actions/workflows/ci.yml/badge.svg)

![An operations portal and the run that proves it](docs/portal.svg)

## Why

Every company runs on requests: a purchase order, a refund, a change to a process. They arrive by email, by chat and
from three different systems, and the questions that follow are always the same. Who has to approve this? Is it waiting
on me? Was the refund over the limit approved by finance, or did someone skip that step? And when the people who built
the tool leave, can the company still run it?

This portal answers those questions with a small system a team can read in an afternoon:

- **One way in.** Requests arrive through one intake API, or the form on the portal, and each is checked against a
  published JSON Schema. A request sent twice by a retrying system is taken in once.
- **Approvals that cannot be skipped.** Who may move a request, and to where, is written as data in
  `workflows/approvals.json`. A purchase of $5,000.00 or more goes to the finance lead after the manager; the portal
  refuses every move the data does not declare, and a test proves it for every state, role and amount boundary.
- **A trail that shows any later edit.** Every step is appended to the audit trail with the SHA-256 of the entry before
  it. `portal audit verify` names the first entry that was changed, removed or added afterwards.
- **A dashboard people can use.** What is open, what waits on whom and the latest steps, on server-rendered pages with
  no scripts in the browser.
- **Nothing locked in.** `portal export` writes the code, the data, the documents and a restore drill as one handover
  package, which [ligatrix-handover](https://github.com/ligatrix-com/ligatrix-handover) checks, verifies and drills.

The demo company, Corvane Supply Co., is fictional. People appear only as roles, and every request is demo data.

![The dashboard, signed in as the finance lead](docs/dashboard.png)

## Quick start

Node.js 20 or later; nothing to install.

```sh
git clone https://github.com/ligatrix-com/ligatrix-portal.git && cd ligatrix-portal
npm start
```

Open <http://127.0.0.1:3000>, choose a role on the sign-in page and look around. The first start seeds 22 demo
requests; `npm run reset` puts them back exactly as they were. The start-up lines print a throwaway intake token for the
API unless you set your own.

```sh
npm test
npm run example
```

## Usage

### `portal start [--port <n>] [--host <address>] [--data <dir>] [--no-seed]`

Serves the portal. An empty data folder is seeded with the demo data unless `--no-seed` is given. If the audit trail
holds steps the store missed (the process stopped between the two writes), the store is rebuilt from the trail first.

The pages, after signing in as one of the four roles (requester, operations lead, department manager, finance lead):

| Page | What it shows |
| --- | --- |
| `/` | Requests by status, what waits for approval and on whom, the latest audit entries |
| `/requests` | Every request, filtered by status |
| `/requests/new` | The request form; it posts through the same intake rules as the API |
| `/requests/REQ-0018` | One request, the steps your role may take on it, and its audit entries |
| `/audit` | The whole audit trail, with the result of verifying it |

![A request waiting for the finance lead](docs/request.png)

### The intake API

```sh
curl -s http://127.0.0.1:3000/api/requests \
  -H "Authorization: Bearer $PORTAL_INTAKE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: crm:CS-88471" \
  --data @examples/requests/refund.json
```

The body must match [`schemas/intake-request.schema.json`](schemas/intake-request.schema.json), and the
`Idempotency-Key` header must equal its `externalId`, which starts with its own `source` (`crm:CS-88471`).

| Answer | When |
| --- | --- |
| `201` `{ "id": "REQ-0023", "status": "submitted", "duplicate": false }` | A new request |
| `200` `{ "id": "REQ-0023", "status": "submitted", "duplicate": true }` | That key was seen before; nothing is written |
| `400` `{ "errors": [{ "path": "/title", "message": "is required" }] }` | The body, its type or its key is wrong |
| `401` | The bearer token is missing or wrong |
| `413` | The body is larger than 64 KB |
| `5xx` | Try again; a retry with the same key is safe |

With the same token:

| Call | Does |
| --- | --- |
| `GET /api/requests[?status=in_review]` | Lists requests |
| `GET /api/requests/REQ-0023` | One request and the moves each role may make on it |
| `POST /api/requests/REQ-0023/actions` `{ "action", "role", "note" }` | Takes a step: `200`, or `409` with the reason and the steps allowed |
| `GET /api/audit/verify` | Verifies the audit trail |

### `portal audit verify [--data <dir>] [--json]`

Recomputes every entry's hash, follows every link and compares the last entry with the one the store recorded:

```
✓ Audit trail verified: 63 entries, chained by SHA-256 (head 561117c85efa…)
✗ Audit trail broken at entry 41: entry 41 (line 41) was changed after it was written: its hash does not match its contents
```

### `portal export --out <dir> [--data <dir>] [--json]`

Writes the handover package: `HANDOVER.md`, `docs/` (architecture, runbook, access transfer, dependencies, decision
records), `checklists/`, `code/` (this repository), `data/` (`requests.json`, `audit.jsonl`, `requests.csv` and
`export.json` with the counts, the value and the audit head) and `drill.json`. The drill runs the portal's own tests, then
restores the data into an empty folder by replaying every audit entry through the workflow, and passes only if the result
matches the export. Refuses a folder that is not empty, and a broken audit trail.

### `portal reset`, `portal workflow check [file]`

`reset` clears the portal's two files from the data folder and seeds the demo data again. `workflow check` validates a
workflow file: every state reachable, every state able to finish, one destination for each step at every amount.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | The audit trail, the data or the workflow has a problem, named in the output |
| `2` | Wrong usage: unknown command or option, missing argument |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT`, `HOST` | `3000`, `127.0.0.1` | Where `portal start` listens (`--port`, `--host` win) |
| `PORTAL_DATA_DIR` | `var/portal` | The data folder (`--data` wins) |
| `PORTAL_INTAKE_TOKEN` | a random value per start | The bearer token the intake API accepts |
| `PORTAL_COOKIE_SECRET` | a random value per start | Signs the sign-in cookie; set it so a restart keeps people signed in |
| `PORTAL_SECURE_COOKIES` | unset | `1` marks the cookie `Secure`, for a portal behind HTTPS |

The data folder holds two files: `requests.json`, the current state, and `audit.jsonl`, the trail it was built from.
Back up both; the trail alone is enough to rebuild the state.

## The example

`npm run example` runs the whole portal in a temporary folder over real HTTP: it seeds the demo, sends
[`examples/requests/refund.json`](examples/requests/) (then the same request again, one with no title and one with a wrong
token), walks [`purchase.json`](examples/requests/purchase.json) through operations, the manager and finance, verifies the
audit trail, exports a handover package and restores it from the export. Then it changes one approval in the trail by hand,
as a quiet edit would, and shows verify naming that entry and export refusing to run. It exits 1 if any step does not do
what it should. Its last line:

```
Every step did what it should.
```

## Design notes

- **The trail is the record; the store is a view of it.** Every step is appended to `audit.jsonl` first and flushed, then
  `requests.json` is replaced. Replaying the trail through the workflow rebuilds the store exactly, which is how the
  portal recovers from a stop between the two writes and how the handover drill proves a restore.
- **A hash chain, plus a recorded head.** Each entry's hash covers its fields and the hash before it, so a changed entry
  breaks its own hash and a recomputed one breaks the next link. The store records the last entry, so a trail cut short
  is caught too.
- **Approvals as data.** States, roles and moves live in one JSON file, validated when it loads: unknown states, dead
  ends, unreachable states and amount conditions that overlap are refused, so a workflow change is a reviewed data change.
- **One writer at a time.** A single in-process queue orders every write, so the idempotency check and the write that
  follows cannot interleave, and twenty simultaneous copies of one request create one.
- **A small JSON Schema validator.** About 150 lines implement the keywords the intake schema uses and refuse any other
  keyword when compiling, so the schema can never promise a check the portal does not make.
- **No browser scripts, no packages.** Pages are rendered on the server with a strict Content-Security-Policy; forms
  carry a token tied to the sign-in cookie. Sign-in by role is for the demo: a real deployment puts the portal behind the
  company's own sign-in.

## Testing

```sh
npm test
npm run lint
```

87 tests on `node:test`: the workflow checked for every state, role, step and amount boundary, a breadth-first walk and a
5,000-step random walk that never leave the declared moves; the audit chain against a changed, removed, swapped or
inserted entry, a recomputed hash, a cut trail and stray fields; the store's atomic writes and recovery; the intake
contract over HTTP, including repeats, simultaneous requests, a missing key and oversized bodies; the pages' sign-in,
form tokens and escaping; the export and its restore against a changed trail, record, total and a forged move with valid
hashes; and the CLI in-process and as a real process. CI runs the tests, the lint and `npm run example` on Node.js 20
and 22.

## Versioning and support

Releases follow [Semantic Versioning](https://semver.org). While the version is 0.x, a minor release may change the
pages, the command-line output or the API beyond the intake contract; every change is listed in the
[changelog](CHANGELOG.md). The data files are versioned on their own (`"format": "ligatrix-portal/1"` in
`requests.json`, `"ligatrix-portal-export/1"` in `export.json`). The latest 0.1.x release is supported; report security
problems as described in [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE), Copyright (c) 2026 Ligatrix LLC.

---
Built and maintained by the [Ligatrix](https://ligatrix.com) team. We build systems like this for companies: [book a call](https://ligatrix.com/contact/sales).
