// A small JSON Schema (draft 2020-12) validator for the keywords the portal's
// schemas use. Compiling a schema that uses any other keyword throws, so a
// schema can never quietly ask for a rule this validator does not enforce.
//
// Errors carry a JSON Pointer to the value at fault ("/requester/role"), the
// same shape the intake API returns.

const ANNOTATIONS = new Set(["$schema", "$id", "title", "description", "$comment", "examples"]);
const ASSERTIONS = new Set([
  "type",
  "enum",
  "const",
  "required",
  "properties",
  "additionalProperties",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "format",
]);
const TYPES = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);
const FORMATS = new Set(["date-time"]);

/** Escape one property name for a JSON Pointer (RFC 6901). */
export const pointer = (base, key) => `${base}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;

/** The JSON type of a value, with integers told apart from other numbers. */
export function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/;

/** True for an RFC 3339 date-time with a real calendar date and an offset. */
export function isDateTime(text) {
  const m = RFC3339.exec(text);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > days) return false;
  if (hour > 23 || minute > 59 || second > 60) return false;
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  return true;
}

const length = (text) => [...text].length; // code points, as the specification counts

function compileNode(schema, at) {
  if (schema === true || schema === false) return schema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError(`schema at ${at || "/"} must be an object or a boolean`);
  }
  for (const key of Object.keys(schema)) {
    if (!ANNOTATIONS.has(key) && !ASSERTIONS.has(key)) {
      throw new TypeError(`schema keyword "${key}" at ${at || "/"} is not supported by this validator`);
    }
  }
  const node = { ...schema };
  if (node.type !== undefined) {
    const list = Array.isArray(node.type) ? node.type : [node.type];
    for (const t of list) if (!TYPES.has(t)) throw new TypeError(`unknown type "${t}" at ${at || "/"}`);
    node.type = list;
  }
  if (node.format !== undefined && !FORMATS.has(node.format)) {
    throw new TypeError(`format "${node.format}" at ${at || "/"} is not supported by this validator`);
  }
  if (node.pattern !== undefined) node.pattern = new RegExp(node.pattern, "u");
  if (node.properties !== undefined) {
    node.properties = Object.fromEntries(
      Object.entries(node.properties).map(([k, v]) => [k, compileNode(v, pointer(`${at}/properties`, k))]),
    );
  }
  if (node.additionalProperties !== undefined) {
    node.additionalProperties = compileNode(node.additionalProperties, `${at}/additionalProperties`);
  }
  return node;
}

function equal(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function check(node, value, path, errors) {
  if (node === true) return;
  if (node === false) {
    errors.push({ path, message: "is not allowed" });
    return;
  }
  const actual = typeOf(value);
  if (node.type) {
    const ok = node.type.some((t) => t === actual || (t === "number" && actual === "integer"));
    if (!ok) {
      errors.push({ path, message: `must be ${node.type.map((t) => (/^[aeiou]/.test(t) ? `an ${t}` : `a ${t}`)).join(" or ")}` });
      return; // the other rules would only repeat the same fault
    }
  }
  if (node.enum && !node.enum.some((option) => equal(option, value))) {
    errors.push({ path, message: `must be one of: ${node.enum.map((o) => JSON.stringify(o)).join(", ")}` });
  }
  if (node.const !== undefined && !equal(node.const, value)) {
    errors.push({ path, message: `must be ${JSON.stringify(node.const)}` });
  }
  if (actual === "string") {
    if (node.minLength !== undefined && length(value) < node.minLength) {
      errors.push({ path, message: `must be at least ${node.minLength} characters` });
    }
    if (node.maxLength !== undefined && length(value) > node.maxLength) {
      errors.push({ path, message: `must be at most ${node.maxLength} characters` });
    }
    if (node.pattern && !node.pattern.test(value)) {
      errors.push({ path, message: `does not match the pattern ${node.pattern.source}` });
    }
    if (node.format === "date-time" && !isDateTime(value)) {
      errors.push({ path, message: "must be an RFC 3339 date-time, such as 2026-11-28T09:30:00Z" });
    }
  }
  if (actual === "integer" || actual === "number") {
    if (node.minimum !== undefined && value < node.minimum) errors.push({ path, message: `must be at least ${node.minimum}` });
    if (node.maximum !== undefined && value > node.maximum) errors.push({ path, message: `must be at most ${node.maximum}` });
  }
  if (actual === "object") {
    for (const key of node.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push({ path: pointer(path, key), message: "is required" });
    }
    for (const [key, child] of Object.entries(value)) {
      if (node.properties && Object.hasOwn(node.properties, key)) {
        check(node.properties[key], child, pointer(path, key), errors);
      } else if (node.additionalProperties !== undefined) {
        if (node.additionalProperties === false) errors.push({ path: pointer(path, key), message: "is not an allowed property" });
        else check(node.additionalProperties, child, pointer(path, key), errors);
      }
    }
  }
}

/**
 * Compile a schema into a validator. Throws on any keyword it does not enforce.
 * @param {object} schema
 * @returns {(value: unknown) => { valid: boolean, errors: { path: string, message: string }[] }}
 */
export function compile(schema) {
  const root = compileNode(schema, "");
  return (value) => {
    const errors = [];
    check(root, value, "", errors);
    return { valid: errors.length === 0, errors };
  };
}
