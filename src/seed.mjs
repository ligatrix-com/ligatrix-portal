// Demo data for Corvane Supply Co., a fictional distributor used in this
// demo. Every request, role, address and amount below is invented. The clock
// is fixed, so a reset always writes the same records and the same hashes.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { CREDENTIALS_FILE, writeDemoCredentials } from "./credentials.mjs";
import { openPortal } from "./portal.mjs";
import { AUDIT_FILE, STORE_FILE } from "./store.mjs";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-11-02T08:30:00Z");

// [source, number, type, title, requester role, email, amount (cents), day, steps]
// A step is [action, role, hours after the one before, note].
const R = (role) => ({ role, email: `${role.toLowerCase().replace(/[^a-z]+/g, ".")}@corvane.example` });
export const SEED_REQUESTS = Object.freeze([
  ["purchasing", "PO-2201", "purchase", "Stretch wrap, 60 rolls for the Dock 2 line", R("Warehouse manager"), 186000, 0,
    [["triage", "operations", 2], ["approve", "manager", 5], ["fulfil", "operations", 30]]],
  ["portal", "W-1001", "purchase", "Replacement pallet jack wheels, set of 8", R("Warehouse manager"), 42800, 1,
    [["triage", "operations", 1], ["approve", "manager", 3], ["fulfil", "operations", 26]]],
  ["helpdesk", "HD-5120", "refund", "Refund for a damaged carton on order SO-10482", R("Customer service lead"), 31250, 2,
    [["triage", "operations", 4]]],
  ["portal", "W-1002", "access", "Warehouse system access for a seasonal picker", R("Warehouse manager"), undefined, 3, []],
  ["purchasing", "PO-2207", "purchase", "Second forklift battery charger", R("Facilities lead"), 685000, 3,
    [["triage", "operations", 2], ["approve", "manager", 20]]],
  ["helpdesk", "HD-5133", "support", "Label printer at Dock 1 prints blank labels", R("Dispatch lead"), undefined, 4,
    [["triage", "operations", 1], ["approve", "manager", 2], ["fulfil", "operations", 6]]],
  ["portal", "W-1003", "change", "Move the same-day order cut-off to 3:00 PM on Fridays", R("Sales manager"), undefined, 5,
    [["triage", "operations", 3], ["request_changes", "manager", 22, "Say which customers are told, and when."]]],
  ["purchasing", "PO-2215", "purchase", "Annual racking inspection", R("Facilities lead"), 240000, 6,
    [["triage", "operations", 2], ["approve", "manager", 4]]],
  ["helpdesk", "HD-5141", "refund", "Credit for a short-shipped order SO-10511", R("Customer service lead"), 8900, 7,
    [["triage", "operations", 1], ["approve", "manager", 2], ["fulfil", "operations", 3]]],
  ["purchasing", "PO-2219", "purchase", "Twelve handheld barcode scanners", R("Warehouse manager"), 1188000, 8,
    [["triage", "operations", 2], ["approve", "manager", 6], ["approve", "finance", 28]]],
  ["portal", "W-1004", "access", "Read-only reporting access for the outside accountant", R("Finance lead"), undefined, 9,
    [["triage", "operations", 2], ["reject", "manager", 5, "The monthly export already covers this; send that instead."]]],
  ["portal", "W-1005", "purchase", "Two chairs for the dispatch desk", R("Dispatch lead"), 96000, 10,
    [["withdraw", "requester", 20]]],
  ["helpdesk", "HD-5157", "support", "Customer site shows last month's prices for three items", R("Sales manager"), undefined, 11, []],
  ["purchasing", "PO-2226", "purchase", "Cold-room door repair", R("Facilities lead"), 742000, 12,
    [["triage", "operations", 1], ["approve", "manager", 3], ["reject", "finance", 24, "Get a second quote first."]]],
  ["portal", "W-1006", "change", "A second approver for refunds over 2,000.00", R("Finance lead"), undefined, 14,
    [["triage", "operations", 4]]],
  ["purchasing", "PO-2231", "purchase", "Pallet labels, 20,000", R("Dispatch lead"), 51500, 15,
    [["triage", "operations", 2], ["approve", "manager", 3]]],
  ["crm", "CS-88412", "refund", "Refund for a duplicate card payment on order SO-10530", R("Customer service lead"), 125000, 17,
    [["triage", "operations", 2]]],
  ["purchasing", "PO-2238", "purchase", "Dock leveller service contract, 12 months", R("Facilities lead"), 520000, 18,
    [["triage", "operations", 3], ["approve", "manager", 6]]],
  ["portal", "W-1007", "access", "Shipping account access for the new dispatch lead", R("Operations lead"), undefined, 19,
    [["triage", "operations", 1], ["approve", "manager", 2], ["fulfil", "operations", 4]]],
  ["crm", "CS-88440", "change", "New delivery zone for the north industrial park", R("Sales manager"), undefined, 21,
    [["triage", "operations", 2], ["request_changes", "manager", 5, "Add the delivery days and the minimum order."], ["resubmit", "requester", 20]]],
  ["portal", "W-1008", "purchase", "Safety boots for six warehouse staff", R("Warehouse manager"), 81000, 23, []],
  ["helpdesk", "HD-5190", "support", "Weekly stock report arrives without the totals row", R("Finance lead"), undefined, 24,
    [["triage", "operations", 3]]],
]);

// Longer descriptions for some of the rows, as a requester would write them.
const DETAILS = Object.freeze({
  "PO-2201": "The Dock 2 line goes through about 15 rolls a week. This covers the rest of the quarter at the current price.",
  "HD-5120": "Two of the six cartons arrived crushed. Photos are attached to the helpdesk ticket; the customer has kept the goods.",
  "PO-2207": "One charger serves three forklifts at night now and the morning shift starts on half-charged batteries.",
  "W-1003": "Carriers collect at 4:00 PM on Fridays. A 3:00 PM cut-off gives the pickers an hour back.",
  "PO-2219": "Replaces the scanners bought in 2021. Four of the current twelve no longer hold a charge for a full shift.",
  "PO-2226": "The cold-room door does not close on its own. The quote includes a new closer and two hinges.",
  "CS-88412": "The customer was charged twice for the same order. The payment provider shows both charges as settled.",
  "PO-2238": "Covers both dock levellers: two visits a year and call-outs within one business day.",
  "CS-88440": "Three customers in the north industrial park asked for next-day delivery. It is 18 miles from the warehouse.",
  "W-1008": "Six pairs, sizes on the attached list. The current boots are past the replacement date.",
});

/** The intake body for one seed row. */
export function seedBody([source, number, type, title, requester, amountCents, day]) {
  const body = {
    externalId: `${source}:${number}`,
    source,
    type,
    title,
    ...(DETAILS[number] ? { details: DETAILS[number] } : {}),
    requester,
    occurredAt: new Date(START + day * DAY).toISOString().replace(".000Z", "Z"),
  };
  if (amountCents !== undefined) Object.assign(body, { amountCents, currency: "USD" });
  return body;
}

/**
 * Write the demo data into an empty data folder: every request, and every
 * step it has taken, through the same portal code a person or system uses.
 * With an `auditKey`, every audit entry is keyed with it.
 */
export async function seed(dataDir, { auditKey } = {}) {
  let clock = START;
  const portal = await openPortal({ dataDir, now: () => new Date(clock), auditKey });
  if (portal.snapshot().requests.length > 0) throw new Error(`${dataDir} already holds requests; use reset to start again`);
  const rows = SEED_REQUESTS.map((row) => ({ row, at: START + row[6] * DAY + HOUR }));
  // Intake and steps are written in time order, as they would have happened.
  const events = [];
  rows.forEach(({ row, at }, index) => {
    events.push({ at, order: index, kind: "submit", row });
    let t = at;
    for (const [action, role, hours, note] of row[7]) {
      t += hours * HOUR;
      events.push({ at: t, order: index, kind: "act", row, action, role, note });
    }
  });
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  const ids = new Map();
  for (const event of events) {
    clock = event.at;
    const body = seedBody(event.row);
    if (event.kind === "submit") {
      const actor = body.source === "portal" ? "web:requester" : `api:${body.source}`;
      const result = await portal.submit(body, { actor });
      if (!result.ok) throw new Error(`seed row ${body.externalId}: ${JSON.stringify(result.errors)}`);
      ids.set(body.externalId, result.request.id);
    } else {
      const result = await portal.act(ids.get(body.externalId), { action: event.action, role: event.role, note: event.note });
      if (!result.ok) throw new Error(`seed row ${body.externalId}: ${result.reason}`);
    }
  }
  return portal.snapshot();
}

/** Remove the portal's own files from a data folder, and nothing else. */
export async function clear(dataDir) {
  for (const name of [STORE_FILE, AUDIT_FILE, CREDENTIALS_FILE]) await rm(join(dataDir, name), { force: true });
}

/**
 * Clear the data folder, seed it again and write new demo credentials: an
 * intake token and one approval credential per role, random on every reset.
 * @returns {Promise<{ state: object, credentials: object }>}
 */
export async function reset(dataDir, { auditKey, roles } = {}) {
  await clear(dataDir);
  const state = await seed(dataDir, { auditKey });
  const credentials = await writeDemoCredentials(dataDir, roles);
  return { state, credentials };
}
