// The demo sign-in: a role held in a signed cookie, and the form tokens that
// tie every form post to that cookie.
//
// The cookie is "<role>.<expires>.<signature>", signed with HMAC-SHA-256. It
// holds nothing secret; the signature only stops a visitor from changing
// their role or extending the expiry. A real deployment puts the company's
// own sign-in in front of the portal and passes the role through instead.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const COOKIE_NAME = "portal_signin";
export const SIGNIN_HOURS = 8;

/** Compare two strings in constant time. */
export function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createSignIn({ secret = randomBytes(32).toString("hex"), secure = false, roles }) {
  const mac = (text) => createHmac("sha256", secret).update(text).digest("hex");

  return {
    /** The Set-Cookie header that signs `role` in until `now` plus eight hours. */
    issue(role, now = new Date()) {
      if (!roles.includes(role)) throw new Error(`unknown role "${role}"`);
      const expires = Math.floor(now.getTime() / 1000) + SIGNIN_HOURS * 3600;
      const value = `${role}.${expires}.${mac(`${role}.${expires}`)}`;
      const flags = ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${SIGNIN_HOURS * 3600}`];
      if (secure) flags.push("Secure");
      return { value, header: `${COOKIE_NAME}=${value}; ${flags.join("; ")}` };
    },

    /** The Set-Cookie header that signs out. */
    clear() {
      return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
    },

    /** The role a cookie value signs in, or null if it is missing, altered or expired. */
    read(value, now = new Date()) {
      const parts = String(value ?? "").split(".");
      if (parts.length !== 3) return null;
      const [role, expires, signature] = parts;
      if (!roles.includes(role) || !/^\d+$/.test(expires)) return null;
      if (!sameText(signature, mac(`${role}.${expires}`))) return null;
      if (Number(expires) * 1000 <= now.getTime()) return null;
      return role;
    },

    /** The token a form must carry, bound to the sign-in cookie it was shown with. */
    formToken: (cookieValue) => mac(`form:${cookieValue}`).slice(0, 32),
    checkFormToken: (cookieValue, token) => sameText(mac(`form:${cookieValue}`).slice(0, 32), token ?? ""),
  };
}

/** Parse a Cookie header into an object. */
export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}
