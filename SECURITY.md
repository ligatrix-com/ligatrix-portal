# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |
| < 0.1 | No |

## Reporting a vulnerability

Please do not open a public issue. Email **info@ligatrix.com** with:

- a description of the issue and its impact;
- the steps or a minimal request that reproduces it;
- the version of ligatrix-portal and of Node.js you used;
- any suggested fix, if you have one.

We acknowledge every report within 2 business days, keep you informed while we work on a fix, and credit you in the release
notes if you wish.

## What the portal does and does not protect

- The intake API accepts only the bearer token in `PORTAL_INTAKE_TOKEN`, compared in constant time.
- Pages need a signed sign-in cookie (HMAC-SHA-256, `HttpOnly`, `SameSite=Lax`, eight hours), every form carries a token
  tied to it, and every page is sent with a strict Content-Security-Policy and no scripts.
- Sign-in by role is for the demo: anyone who can reach the sign-in page can choose a role. Put the portal behind your
  company's own sign-in before real use, and serve it over HTTPS with `PORTAL_SECURE_COOKIES=1`.
- The audit trail shows an edit made after the fact; it does not stop someone with write access to the data folder from
  replacing both files. Keep a copy of the audit head (`portal audit verify --json`) somewhere they cannot write.
