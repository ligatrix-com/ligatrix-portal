# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-28

### Added

- Request intake: `POST /api/requests` with a bearer token, checked against `schemas/intake-request.schema.json` by an
  in-repository JSON Schema validator; the `Idempotency-Key` header must equal the `externalId`, and a repeated key
  returns the first request without writing anything. The form at `/requests/new` takes requests in by the same rules.
- Approvals defined as data in `workflows/approvals.json`: eight states, four roles and twelve moves, with purchases of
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
