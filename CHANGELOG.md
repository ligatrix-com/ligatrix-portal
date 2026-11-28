# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.3] - 2026-11-28

### Security

- `portal audit tag` on a folder whose head was already keyed answered « already carries the keyed head; nothing
  written » without comparing the store with the trail, so a `requests.json` edited by hand was reported as fine there
  (start, export and `audit verify` already refused it). It now refuses it, naming the request and the field.
- The store comparison reads each field's own value only, so a field named `__proto__` added by hand is named like any
  other.

## [0.2.2] - 2026-11-28

### Security

- The audit trail is now the truth for the store, with or without `PORTAL_AUDIT_KEY`. Before, someone who could write
  the data folder could set a request to approved in `requests.json` alone, skipping the finance step: the portal
  opened it, operations could fulfil it, and keyed `audit verify --expect` and export passed, because only the restore
  drill replayed the trail. Now start, every command that reads the store (`audit verify`, `export`, `audit tag`) and
  the portal's own verify replay the trail through the workflow and refuse a `requests.json` that differs from the
  state it implies, naming the request and the field, for example « REQ-0005 status is approved in the store, the
  trail says finance_review ». A changed amount, requester or status, a field added or removed, a request added,
  dropped or reordered, and a changed request number or head are all refused.

### Changed

- The replay is `project`, the one the restore already used, and the comparison is `storeDifferences` in
  `src/portal.mjs`, which `scripts/restore.mjs` now uses too; its refusals name the field instead of the whole request.
- `verify` results carry `store`: whether `requests.json` matches the trail, and why not. `audit verify` prints
  « requests.json does not match the audit trail: … » for such a difference.
- The refusal for a keyed folder with no keyed head, as 0.2.0 wrote it, names `portal audit tag --expect <head>`.
- The README, `SECURITY.md` and the exported handover notes say what the replay catches, and name the two rollbacks
  that pass keyed verify and that `--expect` with the head from the latest export catches: both files deleted, and the
  trail cut back to an export point with that export's `requests.json`.
- `npm run example` shows a finance step skipped in `requests.json` alone being refused, and the recomputed trail edit
  refused by the replay as well as by the head kept from the export.

## [0.2.1] - 2026-11-28

### Security

- With `PORTAL_AUDIT_KEY` set, a cut from the end of the audit trail is refused. Before, someone who could write the
  data folder could delete the last entry, point `auditHead` in `requests.json` at the entry before it and set the
  request back, and keyed verify passed, because the key covered each entry but not the recorded head.
  `requests.json` now carries `auditHeadMac`, an HMAC-SHA-256 of that head (the entry count and the last hash), and
  `audit verify`, start, export and `scripts/restore.mjs` refuse a missing or wrong one while the key is set.
- With the key, a missing `requests.json` beside a trail that holds entries is refused, and the store is rolled
  forward one entry at most, which is all a stop between two writes leaves.

### Added

- `portal audit tag --expect <sha256>` writes the keyed head once, for a keyed folder written by 0.2.0 or one whose
  `requests.json` was lost. The trail must match the key and pass through the head from the latest export; a keyed head
  that does not match is never rewritten.
- `headMac` and `headMacProblem` in `src/audit.mjs`; `verifyAuditText` takes `expectMac`.

### Changed

- The README, `SECURITY.md` and the handover runbook say exactly what each check catches: the key catches an edit, a
  forge and a cut from the end made without it; only `--expect`, with the head from the latest export kept outside the
  folder, catches the whole folder put back to an older copy keyed at the time.
- `scripts/restore.mjs` refuses an export whose `requests.json` and `export.json` record different heads.

## [0.2.0] - 2026-11-28

### Security

- The actions API no longer takes the role from the request body. Before, the one intake token could approve a request
  as any role, the finance lead included. There are now two kinds of credential:
  - the intake token (`PORTAL_INTAKE_TOKEN`) may only send requests in, with `POST /api/requests`;
  - an approval credential, one per role (`PORTAL_APPROVER_TOKENS`, `role=credential,...`), reads requests and takes steps
    as its own role only.
  The intake token gets `403` on every other call. A body that names a role other than the credential's gets `403`.
  An approval credential sent to intake gets `401`, as the intake contract says for a wrong token.
- `portal audit verify --expect <sha256>` checks the trail against a head kept outside the data folder. Before, someone
  who could write that folder could change an entry, recompute every later hash and the store's head, and verify passed.
  It still does without an anchor or a key, and the documents now say so.

### Added

- `PORTAL_AUDIT_KEY`: when set before the first entry, every audit entry also carries an HMAC-SHA-256 of its hash.
  Verify, export, start and `scripts/restore.mjs` check it and name the first entry rewritten without the key. The
  unkeyed chain is unchanged, so the demo trail's head is the same as in 0.1.0.
- `portal reset` writes random demo credentials to `credentials.json` in the data folder, readable by its owner only.
  `portal start` prints them, and writes them first if they are missing. They are never exported.
- `scripts/restore.mjs` reads `PORTAL_AUDIT_EXPECT` and `PORTAL_AUDIT_KEY`.
- A Part of six section in the README, linking the other five systems.
- `.gitleaks.toml`, which allows the two fixed form keys in the server tests and nothing else.

### Changed

- `portal audit verify` prints the full head on a second line, so it can be written down. Its `--json` result has
  `keyed` and `anchor`.
- `POST /api/requests/:id/actions` takes `{ "action", "note" }`. A `role` is optional and must be the credential's.
- `portal reset` also clears and rewrites `credentials.json`.
- `npm run example` uses each role's own credential. It shows a step sent with the intake token, and one sent as another
  role, both refused. It also shows a full rewrite of the trail passing the chain alone and failing against the head kept
  from the export.
- The README, the security policy and the handover documents say exactly what the audit trail catches without an anchor
  or a key. The dashboard screenshot now comes first in the README.

### Known issue

- Commit 9411d05 adds tests that import `test-support/helpers.mjs`, which arrives only in the next commit, so `npm test`
  fails at that one commit. History is not rewritten; every later commit passes.

## [0.1.0] - 2026-11-28

### Added

- Request intake: `POST /api/requests` with a bearer token, checked against `schemas/intake-request.schema.json` by an
  in-repository JSON Schema validator; the `Idempotency-Key` header must equal the `externalId`, and a repeated key
  returns the first request without writing anything. The form at `/requests/new` takes requests in by the same rules.
- Approvals defined as data in `workflows/approvals.json`: eight states, four roles and twelve moves, with requests of
  $5,000.00 or more sent to the finance lead. The workflow is validated when it loads, and every move it does not declare
  is refused.
- An append-only audit trail in `audit.jsonl`, each entry chained to the one before by SHA-256; `portal audit verify`
  names the first entry that was changed, removed or added, and a trail cut short.
- A store that is rebuilt from the audit trail when the two disagree after a stop, and that stops taking changes if it
  cannot be written.
- Server-rendered pages with sign-in by role: the dashboard (requests by status, what waits for approval, the latest audit
  entries), the request list, each request with its steps, the request form and the audit trail.
- `portal export --out <dir>`: a handover package with the code, the data, the documents and a restore drill that
  replays every audit entry through the workflow and matches the export's totals.
- `npm start` and `npm run reset` with 22 demo requests for Corvane Supply Co., a fictional distributor.
- `npm run example`: the portal end to end over HTTP, ending with a changed audit entry being refused.
