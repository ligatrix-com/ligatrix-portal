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
- On its own, the audit trail shows an entry changed, removed or added by hand, and a trail cut short. It does not stop
  someone with write access to the data folder from rewriting the trail and recomputing every hash and the recorded
  head; the chain alone then verifies. To catch that, keep the head from each export (`auditHead.hash` in
  `data/export.json`) somewhere they cannot write and run `portal audit verify --expect <head>`, or set
  `PORTAL_AUDIT_KEY` before the first entry and keep the key outside the data folder.
