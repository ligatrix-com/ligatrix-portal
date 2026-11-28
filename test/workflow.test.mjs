import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { WORKFLOW_PATH } from "../src/portal.mjs";
import { boundaryAmounts, createWorkflow, loadWorkflow, reachableStates, validateWorkflow } from "../src/workflow.mjs";

const definition = JSON.parse(await readFile(WORKFLOW_PATH, "utf8"));
const workflow = await loadWorkflow(WORKFLOW_PATH);
const amounts = [undefined, ...boundaryAmounts(definition.transitions)];
const edgeKey = (from, action, role, to) => `${from} --${action}/${role}--> ${to}`;

// Every (from, action, role, to) the data declares, for each amount.
function declared(from, action, role, amountCents) {
  return definition.transitions.filter((t) => {
    if (t.from !== from || t.action !== action || !t.roles.includes(role)) return false;
    const a = amountCents ?? 0;
    if (t.when?.amountBelow !== undefined && !(a < t.when.amountBelow)) return false;
    if (t.when?.amountAtLeast !== undefined && !(a >= t.when.amountAtLeast)) return false;
    return true;
  });
}

test("the approvals workflow shipped with the portal is valid", () => {
  assert.deepEqual(validateWorkflow(definition), []);
  assert.equal(workflow.initial, "submitted");
  assert.deepEqual(workflow.stateNames.filter(workflow.isTerminal), ["fulfilled", "rejected", "withdrawn"]);
});

test("every state, role, action and boundary amount: a move is allowed exactly when the data declares it", () => {
  let checked = 0;
  const actions = [...workflow.actionNames, "delete", "reopen", "approve_all"];
  for (const status of workflow.stateNames) {
    for (const role of [...workflow.roleNames, "intruder"]) {
      for (const action of actions) {
        for (const amountCents of amounts) {
          const request = { status, amountCents };
          const decision = workflow.decide(request, action, role, "a note");
          const expected = declared(status, action, role, amountCents);
          assert.ok(expected.length <= 1, `the data is ambiguous at ${status}/${action}/${role}/${amountCents}`);
          if (expected.length === 1) {
            assert.equal(decision.ok, true, `${status} ${action} by ${role} at ${amountCents} should be allowed`);
            assert.equal(decision.to, expected[0].to);
          } else {
            assert.equal(decision.ok, false, `${status} ${action} by ${role} at ${amountCents} must be refused`);
          }
          checked += 1;
        }
      }
    }
  }
  assert.equal(checked, 8 * 5 * (workflow.actionNames.length + 3) * amounts.length);
});

test("walking every move the engine allows from the start reaches only declared states, by declared edges", () => {
  const allowedEdges = new Set(definition.transitions.flatMap((t) => t.roles.map((r) => edgeKey(t.from, t.action, r, t.to))));
  const reached = new Set();
  const usedEdges = new Set();
  for (const amountCents of amounts) {
    const seen = new Set([workflow.initial]);
    const queue = [workflow.initial];
    while (queue.length > 0) {
      const status = queue.shift();
      reached.add(status);
      for (const role of workflow.roleNames) {
        for (const t of workflow.available({ status, amountCents }, role)) {
          const decision = workflow.decide({ status, amountCents }, t.action, role, "a note");
          assert.equal(decision.ok, true);
          const edge = edgeKey(status, t.action, role, decision.to);
          assert.ok(allowedEdges.has(edge), `engine took an undeclared edge: ${edge}`);
          usedEdges.add(edge);
          if (!seen.has(decision.to)) {
            seen.add(decision.to);
            queue.push(decision.to);
          }
        }
      }
    }
  }
  assert.deepEqual([...reached].sort(), [...workflow.stateNames].sort());
  assert.deepEqual([...usedEdges].sort(), [...allowedEdges].sort(), "every declared edge is reachable for some amount");
});

test("terminal states allow nothing to anyone", () => {
  for (const status of workflow.stateNames.filter(workflow.isTerminal)) {
    for (const role of workflow.roleNames) assert.deepEqual(workflow.available({ status }, role), [], `${status}/${role}`);
  }
});

test("a random walk of 5,000 attempted moves never leaves the declared edges", () => {
  let seed = 7;
  const random = (n) => {
    seed = (seed * 48271) % 2147483647; // Park-Miller, so every run walks the same path
    return Math.floor((seed / 2147483647) * n);
  };
  const actions = [...workflow.actionNames, "skip"];
  const edges = new Set(definition.transitions.map((t) => `${t.from}>${t.to}`));
  let request = { status: workflow.initial, amountCents: 0 };
  let moved = 0;
  for (let i = 0; i < 5000; i++) {
    if (workflow.isTerminal(request.status)) request = { status: workflow.initial, amountCents: [0, 499999, 500000, 2500000][random(4)] };
    const decision = workflow.decide(request, actions[random(actions.length)], workflow.roleNames[random(4)], random(2) ? "why" : "");
    if (decision.ok) {
      assert.ok(edges.has(`${request.status}>${decision.to}`));
      request = { ...request, status: decision.to };
      moved += 1;
    }
  }
  assert.ok(moved > 200, `only ${moved} moves were taken`);
});

test("the amount decides whether a manager's approval goes to finance", () => {
  assert.equal(workflow.decide({ status: "in_review", amountCents: 499999 }, "approve", "manager").to, "approved");
  assert.equal(workflow.decide({ status: "in_review", amountCents: 500000 }, "approve", "manager").to, "finance_review");
  assert.equal(workflow.decide({ status: "in_review" }, "approve", "manager").to, "approved", "no amount counts as zero");
});

test("a refusal says why and lists what the role may do instead", () => {
  const refused = workflow.decide({ status: "submitted" }, "approve", "manager");
  assert.deepEqual(refused, { ok: false, reason: 'Department manager cannot "approve" a request that is submitted', allowed: [] });
  assert.deepEqual(workflow.decide({ status: "submitted" }, "approve", "operations").allowed, ["triage", "reject"]);
  assert.match(workflow.decide({ status: "nowhere" }, "triage", "operations").reason, /not a state/);
  assert.match(workflow.decide({ status: "submitted" }, "triage", "auditor").reason, /not a role/);
});

test("rejecting and asking for changes need a note", () => {
  assert.match(workflow.decide({ status: "in_review" }, "reject", "manager", "  ").reason, /needs a note/);
  assert.equal(workflow.decide({ status: "in_review" }, "reject", "manager", "Over budget").ok, true);
  assert.equal(workflow.decide({ status: "in_review" }, "request_changes", "manager").ok, false);
});

test("validation refuses broken workflows, naming the fault", () => {
  const broken = (change) => {
    const copy = structuredClone(definition);
    change(copy);
    return validateWorkflow(copy).join("\n");
  };
  assert.match(broken((d) => (d.transitions[0].to = "limbo")), /"to" state "limbo" is not declared/);
  assert.match(broken((d) => (d.initial = "draft")), /initial state "draft" is not declared/);
  assert.match(broken((d) => d.transitions[0].roles.push("auditor")), /role "auditor" is not declared/);
  assert.match(broken((d) => d.transitions.push({ from: "rejected", action: "reopen", label: "Reopen", roles: ["manager"], to: "submitted" })), /"rejected" is terminal/);
  assert.match(broken((d) => (d.states.archived = { label: "Archived", terminal: true })), /"archived" cannot be reached/);
  assert.match(
    broken((d) => {
      d.states.parked = { label: "Parked", waitsOn: "operations" };
      d.transitions.push({ from: "submitted", action: "park", label: "Park", roles: ["operations"], to: "parked" });
    }),
    /"parked" has no way out[\s\S]*"parked" can never reach a terminal state/,
  );
  assert.match(broken((d) => delete d.transitions[3].when), /"approve" by manager in "in_review" leads to more than one state at 500000 cents/);
  assert.match(broken((d) => (d.transitions[3].when = { amountOver: 1 })), /unknown condition "amountOver"/);
  assert.match(broken((d) => (d.transitions[3].when = { amountBelow: 1.5 })), /whole number of cents/);
  assert.match(broken((d) => delete d.states.in_review.waitsOn), /must name the role it waits on/);
  assert.match(broken((d) => (d.states.approved.tone = "loud")), /unknown tone "loud"/);
  assert.deepEqual(validateWorkflow(null), ["workflow must be a JSON object"]);
  assert.throws(() => createWorkflow({ ...definition, transitions: [] }), /is not valid: needs a non-empty "transitions" list/);
});

test("reachability is computed from the data", () => {
  assert.deepEqual([...reachableStates(definition)].sort(), Object.keys(definition.states).sort());
  assert.deepEqual(boundaryAmounts(definition.transitions), [0, 499999, 500000, 500001, 100000000000]);
});
