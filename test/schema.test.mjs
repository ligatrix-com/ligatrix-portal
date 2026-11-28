import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SCHEMA_PATH, loadIntakeValidator } from "../src/portal.mjs";
import { compile, isDateTime, pointer, typeOf } from "../src/schema.mjs";
import { intake } from "../test-support/helpers.mjs";

const validate = await loadIntakeValidator();
const paths = (body) => validate(body).errors.map((e) => e.path);

test("the intake schema is the shared contract's copy, byte for byte", async () => {
  const bytes = await readFile(SCHEMA_PATH);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest, "39f4b0144e7668041b674639da7ad716ff4c45390a6048b560933b734c031722");
});

test("a complete request is valid, and so is one with only the required fields", () => {
  assert.deepEqual(validate(intake()), { valid: true, errors: [] });
  const minimal = intake();
  for (const key of ["amountCents", "currency", "details"]) delete minimal[key];
  delete minimal.requester.email;
  assert.equal(validate(minimal).valid, true);
});

test("every required field is named when it is missing", () => {
  for (const key of ["externalId", "source", "type", "title", "requester", "occurredAt"]) {
    const body = intake();
    delete body[key];
    assert.deepEqual(validate(body).errors, [{ path: `/${key}`, message: "is required" }], key);
  }
  assert.deepEqual(paths(intake({ requester: {} })), ["/requester/role"]);
});

test("unknown properties are refused at every level", () => {
  assert.deepEqual(paths(intake({ priority: "high" })), ["/priority"]);
  assert.deepEqual(paths(intake({ requester: { role: "Finance lead", phone: "555" } })), ["/requester/phone"]);
});

test("types are checked, and an integer is not any number", () => {
  assert.deepEqual(validate(intake({ amountCents: 12.5 })).errors, [{ path: "/amountCents", message: "must be an integer" }]);
  assert.deepEqual(paths(intake({ amountCents: "1250" })), ["/amountCents"]);
  assert.deepEqual(paths(intake({ title: 42 })), ["/title"]);
  assert.deepEqual(paths(intake({ requester: "Finance lead" })), ["/requester"]);
  assert.deepEqual(validate([]).errors, [{ path: "", message: "must be an object" }]);
  assert.deepEqual(validate(null).errors, [{ path: "", message: "must be an object" }]);
});

test("enum, pattern, minimum and maximum", () => {
  assert.match(validate(intake({ type: "invoice" })).errors[0].message, /must be one of: "purchase", "refund"/);
  assert.deepEqual(paths(intake({ externalId: "CRM:1" })), ["/externalId"]);
  assert.deepEqual(paths(intake({ externalId: "crm:has space" })), ["/externalId"]);
  assert.deepEqual(paths(intake({ source: "c" })), ["/source"]);
  assert.deepEqual(paths(intake({ currency: "usd" })), ["/currency"]);
  assert.deepEqual(paths(intake({ requester: { role: "Finance lead", email: "not-an-address" } })), ["/requester/email"]);
  assert.deepEqual(paths(intake({ amountCents: -1 })), ["/amountCents"]);
  assert.equal(validate(intake({ amountCents: 0 })).valid, true);
  assert.equal(validate(intake({ amountCents: 100000000000 })).valid, true);
  assert.deepEqual(paths(intake({ amountCents: 100000000001 })), ["/amountCents"]);
});

test("string lengths count characters, not UTF-16 units", () => {
  assert.equal(validate(intake({ title: "Café" })).valid, true);
  assert.equal(validate(intake({ title: "📦📦📦" })).valid, true, "three characters, six UTF-16 units");
  assert.deepEqual(paths(intake({ title: "📦📦" })), ["/title"]);
  assert.equal(validate(intake({ title: "x".repeat(140) })).valid, true);
  assert.deepEqual(paths(intake({ title: "x".repeat(141) })), ["/title"]);
  assert.deepEqual(paths(intake({ details: "y".repeat(4001) })), ["/details"]);
});

test("date-time follows RFC 3339 strictly", () => {
  for (const ok of ["2026-11-27T08:15:00Z", "2026-11-27T08:15:00.123Z", "2026-11-27t08:15:00+01:00", "2028-02-29T00:00:00Z", "2026-12-31T23:59:60Z"]) {
    assert.equal(isDateTime(ok), true, ok);
  }
  for (const bad of ["2026-11-27", "2026-11-27T08:15:00", "2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-11-31T00:00:00Z", "2026-11-27T24:00:00Z", "2026-11-27 08:15:00Z", "2026-11-27T08:15:00+25:00", "Fri, 27 Nov 2026 08:15:00 GMT"]) {
    assert.equal(isDateTime(bad), false, bad);
  }
  assert.deepEqual(paths(intake({ occurredAt: "yesterday" })), ["/occurredAt"]);
});

test("a schema keyword or format the validator does not enforce is refused when compiling", () => {
  assert.throws(() => compile({ type: "object", minProperties: 1 }), /keyword "minProperties" at \/ is not supported/);
  assert.throws(() => compile({ properties: { a: { oneOf: [] } } }), /keyword "oneOf" at \/properties\/a/);
  assert.throws(() => compile({ type: "string", format: "email" }), /format "email"/);
  assert.throws(() => compile({ type: "text" }), /unknown type "text"/);
});

test("boolean schemas, const and JSON Pointer escaping", () => {
  const check = compile({ type: "object", properties: { "a/b": { const: 1 }, "c~d": false }, additionalProperties: true });
  assert.deepEqual(check({ "a/b": 2, "c~d": 0, extra: 1 }).errors, [
    { path: "/a~1b", message: "must be 1" },
    { path: "/c~0d", message: "is not allowed" },
  ]);
  assert.equal(pointer("", "x/y~z"), "/x~1y~0z");
  assert.deepEqual([typeOf(1), typeOf(1.5), typeOf(null), typeOf([]), typeOf({})], ["integer", "number", "null", "array", "object"]);
});
