# ligatrix-portal

A working operations portal: request intake, approvals, audit trail and handover export.

![CI](https://github.com/ligatrix-com/ligatrix-portal/actions/workflows/ci.yml/badge.svg)

![The dashboard, signed in as the finance lead](docs/dashboard.png)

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
  `workflows/approvals.json`. A request of $5,000.00 or more goes to the finance lead after the manager; the portal
  refuses every move the data does not declare, and a test proves it for every state, role and amount boundary. The
  audit trail is the record: on start and on every command that reads the data (verify, export, `audit tag`), the
  portal replays the trail through that workflow and refuses a `requests.json` that differs from it, naming the request
  and the field. So a request approved, repriced or rewritten in `requests.json` alone is refused, with or without the
  key. A step forged into the trail itself, with every hash recomputed, is caught by the key (below); without the key,
  only a forged step the workflow does not allow is refused. Over the API, each role has its own credential and acts as
  that role only; the token other systems use to send requests in cannot approve anything.
- **A trail that shows a later edit.** Every step is appended to the audit trail with the SHA-256 of the entry before
  it. `portal audit verify` names the first entry that was changed by hand, removed or added, a step the workflow does
  not allow, and any request in `requests.json` that differs from what the trail says. Someone who can write the data
  folder can still rewrite the trail with steps the workflow allows, or cut entries off its end, and write a matching
  store and head. With a key in `PORTAL_AUDIT_KEY`, an edit, a forge or a cut from the end made without the key is
  caught as well. Only a head from the latest export kept outside that folder (`--expect <head>`) also catches a
  rollback the key cannot see: the whole folder put back to an older copy that was keyed at the time, both files
  deleted, or the trail cut back to an export point with that export's `requests.json`.
- **A dashboard people can use.** What is open, what waits on whom and the latest steps, on server-rendered pages with
  no scripts in the browser.
- **Nothing locked in.** `portal export` writes the code, the data, the documents and a restore drill as one handover
  package, which [ligatrix-handover](https://github.com/ligatrix-com/ligatrix-handover) checks, verifies and drills.

The demo company, Corvane Supply Co., is fictional. People appear only as roles, and every request is demo data.

## Quick start

Node.js 20 or later; nothing to install.

```sh
git clone https://github.com/ligatrix-com/ligatrix-portal.git && cd ligatrix-portal
npm start
```

Open <http://127.0.0.1:3000>, choose a role on the sign-in page and look around. The first start seeds 22 demo
requests; `npm run reset` puts them back exactly as they were and writes new demo credentials for the API. The start-up
lines print them: the intake token, then one approval credential per role. Set your own for real use (see
[Configuration](#configuration)).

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

Another system sends requests in with the intake token. That token can do nothing else.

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
| `401` | The bearer token is missing, wrong, or a role's approval credential |
| `413` | The body is larger than 64 KB |
| `5xx` | Try again; a retry with the same key is safe |

### The approvals API

Reading requests and taking steps needs an approval credential. Each one belongs to one role (requester, operations,
manager or finance) and acts as that role only: the role is taken from the credential, never from the body.

```sh
curl -s http://127.0.0.1:3000/api/requests/REQ-0018/actions \
  -H "Authorization: Bearer <the finance credential>" \
  -H "Content-Type: application/json" \
  --data '{ "action": "approve", "note": "Within the capital budget" }'
```

| Call | Does |
| --- | --- |
| `GET /api/requests[?status=in_review]` | Lists requests |
| `GET /api/requests/REQ-0023` | One request and the moves each role may make on it |
| `POST /api/requests/REQ-0023/actions` `{ "action", "note" }` | Takes a step as the credential's role: `200`, or `409` with the reason and the steps allowed |
| `GET /api/audit/verify` | Verifies the audit trail |

| Answer | When |
| --- | --- |
| `401` | The credential is missing or wrong |
| `403` | The intake token was used, or the body names a `role` other than the credential's |

### `portal audit verify [--data <dir>] [--expect <sha256>] [--json]`

Recomputes every entry's hash, follows every link and compares the last entry with the one the store recorded. Then it
replays the trail through the workflow and compares the state it implies with `requests.json`, request by request and
field by field, both ways. Start, export and `audit tag` make the same comparison, with or without the key, and refuse
on any difference. It prints the full head, so it can be written down:

```
✓ Audit trail verified: 63 entries, chained by SHA-256
  head   561117c85efa05498f3202b57a64f4c5f78f577671a38e1b3c17c4bdeac57e84
✗ Audit trail broken at entry 41: entry 41 (line 41) was changed after it was written: its hash does not match its contents
✗ requests.json does not match the audit trail: REQ-0005 status is approved in the store, the trail says finance_review
```

On its own, that catches an entry changed by hand, a removed, swapped or inserted entry, a step the workflow does not
allow, and any change to a request, the request count or the head made in `requests.json` alone. It catches a trail
cut short only while the store's head is left as it was. The head and the store sit beside the trail, so someone who can write the data folder can change an entry and
recompute every later hash with the package's own `entryHash`, or cut entries off the end, then write a matching store
and head into `requests.json`, and verify passes, as long as every step left in the trail is one the workflow allows.
Two things catch more:

- **`PORTAL_AUDIT_KEY`**, set before the first entry (with `portal reset` or the first start; a new data folder opened
  with the key gets its keyed head before its first entry). Every entry then also carries an HMAC-SHA-256 of its hash,
  and `requests.json` carries `auditHeadMac`, an HMAC-SHA-256 of the head it records: the entry count and the last
  hash. Verify with the key, start, export and `restore.mjs` check both, and refuse a missing or wrong one. So an edit,
  a forge and a cut from the end made without the key are caught. Keep the key outside the data folder, as you would
  any secret.
- **`--expect <sha256>`**, a head written down outside the data folder: `auditHead.hash` from the latest export's
  `data/export.json`, copied into the handover record, a ticket or a second system. Some entry must still carry exactly
  that hash. Entries added after it pass; a change to that entry or any before it fails. Only this catches a rollback:
  the whole data folder put back to an older copy, or replaced by another copy, that was validly keyed with the same
  key. Two rollbacks of that kind pass keyed verify, and `--expect` with the head from the latest export catches both:
  - **both files deleted**: with `audit.jsonl` and `requests.json` gone, the next start treats the folder as new and
    keys an empty head (or seeds the demo);
  - **a cut back to an export point**: the trail cut back to the entry an earlier export recorded, with that export's
    `requests.json` copied in beside it.

  A rollback to a copy taken at or after the head you kept is not caught, so keep a new head after each export.

```
✗ Audit trail broken at entry 62: the head requests.json records (entry 62) does not match the audit key: the head was rewritten without that key, as when entries are cut from the end
✗ Audit trail broken at entry 42: entry 42 (line 42) does not match the audit key: it was written or rewritten without that key
✗ Audit trail broken at entry 63: no entry carries the expected head 561117c85efa…: the trail was rewritten at or before the entry that head was taken from
```

`restore.mjs` checks the same way when `PORTAL_AUDIT_EXPECT` or `PORTAL_AUDIT_KEY` is set, and keys the head of the
folder it restores.

### `portal audit tag --expect <sha256> [--data <dir>]`

With the key set, verify, start and export refuse a keyed trail whose `requests.json` has no keyed head: a folder
written by 0.2.0, or one whose `requests.json` was lost. The refusal names this command, which writes that keyed head
once. The trail must match
the key and pass through `--expect`, the head from your latest export kept outside the folder; a missing
`requests.json` is rebuilt from the trail. The keyed head it writes vouches for the folder as it stands at that moment:
entries after the head you gave are taken as they stand, and the command names them. It never rewrites a keyed head
that does not match the key, nor a `requests.json` that differs from what the trail says. A trail written without the
key cannot be keyed later: open a new data folder with the key
set, and keep checking the old one with `--expect`.

```
✓ Keyed the head requests.json records: entry 63
  head   561117c85efa05498f3202b57a64f4c5f78f577671a38e1b3c17c4bdeac57e84
  passes through the expected head at entry 60; entries 61 to 63 after it are taken as they stand
```

### `portal export --out <dir> [--data <dir>] [--json]`

Writes the handover package: `HANDOVER.md`, `docs/` (architecture, runbook, access transfer, dependencies, decision
records), `checklists/`, `code/` (this repository), `data/` (`requests.json`, `audit.jsonl`, `requests.csv` and
`export.json` with the counts, the value and the audit head) and `drill.json`. The drill runs the portal's own tests, then
restores the data into an empty folder by replaying every audit entry through the workflow, and passes only if the result
matches the export. Refuses a folder that is not empty, a broken audit trail, and a `requests.json` that differs from
what the trail says.

### `portal reset`, `portal workflow check [file]`

`reset` clears the portal's three files from the data folder, seeds the demo data again and writes new random demo
credentials to `credentials.json`. `workflow check` validates a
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
| `PORTAL_INTAKE_TOKEN` | the demo value in `credentials.json` | The bearer token that may only send requests in |
| `PORTAL_APPROVER_TOKENS` | the demo values in `credentials.json` | One credential per role: `requester=…,operations=…,manager=…,finance=…`, each at least 16 characters and all different |
| `PORTAL_AUDIT_KEY` | unset | Keys every audit entry with HMAC-SHA-256; set it before the first entry and keep it outside the data folder |
| `PORTAL_COOKIE_SECRET` | a random value per start | Signs the sign-in cookie; set it so a restart keeps people signed in |
| `PORTAL_SECURE_COOKIES` | unset | `1` marks the cookie `Secure`, for a portal behind HTTPS |

The data folder holds `requests.json`, the current state, and `audit.jsonl`, the trail it was built from. Back up both;
the trail alone is enough to rebuild the state (with the key set, through `portal audit tag --expect <head>`). For the demo it also holds `credentials.json`, written by `portal reset`
(or by the first start, if it is missing) with random values, readable by its owner only. It is never exported, and it
is not used for a kind of credential set in the environment.

## The example

`npm run example` runs the whole portal in a temporary folder over real HTTP: it seeds the demo and its credentials,
sends [`examples/requests/refund.json`](examples/requests/) (then the same request again, one with no title and one with
a wrong token), and walks [`purchase.json`](examples/requests/purchase.json) through operations, the manager and finance,
each with its own credential. On the way it shows a step sent with the intake token, and the finance step sent with the
manager's credential, both refused with `403`. It verifies the audit trail, exports a handover package and restores it
from the export. Then it skips a finance step in `requests.json` alone, as a quiet edit would, and shows verify and
export refusing it, naming the request and the field. Then it skips that step in the trail by hand instead, and shows
verify naming that entry and export refusing to run. Last, it finishes that edit, recomputing every later hash and the
store's head: the chain holds, but replaying the trail through the workflow refuses the skipped step, and verify with
the head kept from the export refuses the rewrite too. It exits 1 if any step does not do what it should. Its last
line:

```
Every step did what it should.
```

## Design notes

- **The trail is the record; the store is a view of it.** Every step is appended to `audit.jsonl` first and flushed, then
  `requests.json` is replaced. Replaying the trail through the workflow rebuilds the store exactly, which is how the
  portal recovers from a stop between the two writes, how it checks the store each time it opens, verifies or exports,
  and how the handover drill proves a restore. All three use the same replay; the check and the drill also use the same
  comparison. With the key set,
  it rolls forward one entry at most, which is all such a stop leaves.
- **A hash chain, a recorded head, a key and an anchor outside the folder.** Each entry's hash covers its fields and
  the hash before it. An entry changed by hand fails its own hash. If only its hash is recomputed, the link to the next
  entry breaks. The store records the last entry, so a trail cut short with that head left alone is caught too. All of
  that sits in the data folder, so whoever can write it can recompute every later hash, or cut the end, and write the
  store and head to match. Then the chain alone verifies, as long as every step is one the workflow allows. With
  `PORTAL_AUDIT_KEY`, every entry and the recorded head carry an HMAC that cannot be recomputed without the key, so that
  edit, forge or cut is caught. An earlier copy of the folder was keyed with the same key, so putting it back is not
  caught by the key, nor is deleting both files or cutting the trail back to an export point with that export's
  `requests.json`. Only a head from the latest export, kept elsewhere (`--expect`), catches those rollbacks.
- **Two kinds of API credential.** The intake token only sends requests in, so a system that holds it, such as
  [ligatrix-integrations](https://github.com/ligatrix-com/ligatrix-integrations), cannot approve anything. Each role has
  its own approval credential. The role a step is written with comes from the credential, and a body that names another
  role is refused.
- **Approvals as data.** States, roles and moves live in one JSON file, validated when it loads: unknown states, dead
  ends, unreachable states and amount conditions that overlap are refused, so a workflow change is a reviewed data change.
- **One writer at a time.** A single in-process queue orders every write, so the idempotency check and the write that
  follows cannot interleave, and twenty simultaneous copies of one request create one.
- **A small JSON Schema validator.** About 150 lines implement the keywords the intake schema uses and refuse any other
  keyword when compiling, so the schema can never promise a check the portal does not make.
- **No browser scripts, no packages.** Pages are rendered on the server with a strict Content-Security-Policy; forms
  carry a token tied to the sign-in cookie. Sign-in by role on the pages is for the demo: a real deployment puts the
  portal behind the company's own sign-in. The API's credentials are not a demo: they come from the environment.

## Testing

```sh
npm test
npm run lint
```

116 tests on `node:test`: the workflow checked for every state, role, step and amount boundary, a breadth-first walk and a
5,000-step random walk that never leave the declared moves; the audit chain against a changed, removed, swapped or
inserted entry, a recomputed hash, a cut trail and stray fields; a full rewrite of the trail and its head, which passes
the chain alone and fails against an anchor and against the key; the last entry cut with the head and the request set
back, refused by the keyed head at verify, start, export and restore, with an entry's keyed hash copied in as the
head's, a deleted store and a head set back to the start; a request approved, repriced or rewritten in `requests.json`
alone (its status, its amount, its requester, an approver written in, a field removed), refused by verify, `--expect`,
export and start with and without the key, by a running portal's verify and export, and by `audit tag`; ordinary submit, approve, fulfil and restart still opening cleanly; `audit tag` for a folder with no keyed head; the store's atomic
writes and recovery, keyed and not; the intake
contract over HTTP, including repeats, simultaneous requests, a missing key and oversized bodies; the intake token
refused on every read and step, and each of the four roles' credentials refused as each of the other three (12 cases);
the pages' sign-in, form tokens and escaping; the export and its restore against a changed trail, record, total and a
forged move with valid hashes; and the CLI in-process and as a real process. CI runs the tests, the lint and `npm run example` on Node.js 20
and 22.

## Part of six

One example company, Corvane Supply Co., runs through six systems that work together:
[handover](https://github.com/ligatrix-com/ligatrix-handover) ·
[ledger](https://github.com/ligatrix-com/ligatrix-ledger) ·
[invoicing](https://github.com/ligatrix-com/ligatrix-invoicing) ·
[portal](https://github.com/ligatrix-com/ligatrix-portal) ·
[integrations](https://github.com/ligatrix-com/ligatrix-integrations) ·
[infra](https://github.com/ligatrix-com/ligatrix-infra).

## Versioning and support

Releases follow [Semantic Versioning](https://semver.org). While the version is 0.x, a minor release may change the
pages, the command-line output or the API beyond the intake contract; every change is listed in the
[changelog](CHANGELOG.md). The data files are versioned on their own (`"format": "ligatrix-portal/1"` in
`requests.json`, `"ligatrix-portal-export/1"` in `export.json`). The latest 0.2.x release is supported; report security
problems as described in [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE), Copyright (c) 2026 Ligatrix LLC.

---
Built and maintained by the [Ligatrix](https://ligatrix.com) team. We build systems like this for companies: [book a call](https://ligatrix.com/contact/sales).
