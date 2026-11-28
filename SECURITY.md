# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.2.x | Yes |
| < 0.2 | No |

## Reporting a vulnerability

Please do not open a public issue. Email **info@ligatrix.com** with:

- a description of the issue and its impact;
- the steps or a minimal request that reproduces it;
- the version of ligatrix-portal and of Node.js you used;
- any suggested fix, if you have one.

We acknowledge every report within 2 business days, keep you informed while we work on a fix, and credit you in the release
notes if you wish.

## What the portal does and does not protect

- The intake token (`PORTAL_INTAKE_TOKEN`) may only send requests in (`POST /api/requests`); every other API call
  answers it with `403`. Reading requests and taking steps needs an approval credential from `PORTAL_APPROVER_TOKENS`,
  one per role, which acts as its own role only: the role is taken from the credential, and a body naming another role
  is refused with `403`. Every credential is compared in constant time.
- Without those variables, `portal start` uses the demo credentials `portal reset` wrote to `credentials.json` in the
  data folder (random, readable by its owner only) and prints them. Set your own before real use.
- Pages need a signed sign-in cookie (HMAC-SHA-256, `HttpOnly`, `SameSite=Lax`, eight hours), every form carries a token
  tied to it, and every page is sent with a strict Content-Security-Policy and no scripts.
- Sign-in by role is for the demo: anyone who can reach the sign-in page can choose a role. Put the portal behind your
  company's own sign-in before real use, and serve it over HTTPS with `PORTAL_SECURE_COOKIES=1`.
- On its own, the audit trail shows an entry changed, removed or added by hand, a step the workflow does not allow,
  and a trail cut short while the recorded head is left as it was.
- With or without the key, verify, start, export and `portal audit tag` replay the trail through the workflow and
  refuse a `requests.json` that differs from the state it implies, naming the request and the field. A request
  approved, repriced or rewritten in `requests.json` alone, such as one moved past the finance step, is refused, so
  approvals cannot be skipped by editing the store.
- Someone with write access to the data folder can rewrite the trail with steps the workflow allows and recompute
  every hash, or cut entries off its end, and write a matching store and head into `requests.json`; without the key,
  the chain alone then verifies.
- With `PORTAL_AUDIT_KEY` set before the first entry and kept outside the data folder, every entry and the head in
  `requests.json` carry an HMAC-SHA-256. Verify, start, export and `scripts/restore.mjs` refuse a missing or wrong one,
  so an edit, a forge and a cut from the end made without the key are caught.
- The key does not catch a rollback: the whole data folder put back to an older copy, or replaced by another copy, that
  was validly keyed with the same key. Two such rollbacks pass keyed verify:
  - both files deleted: with `audit.jsonl` and `requests.json` gone, the next start treats the folder as new and keys
    an empty head;
  - a cut back to an export point: the trail cut back to the entry an earlier export recorded, with that export's
    `requests.json` copied in beside it.

  Only `portal audit verify --expect <head>`, with the head from the latest export (`auditHead.hash` in
  `data/export.json`) kept somewhere the server cannot write, catches these, both of them included. It does not catch a
  rollback to a copy taken at or after that head, so keep a new head after each export.
- Whoever holds the key can write entries and heads that match it. Keep it as you would any secret.
