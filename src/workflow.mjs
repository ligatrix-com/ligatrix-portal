// Approvals as data. A workflow file declares the states, the roles and every
// allowed transition; this module checks the file and is the only code that
// decides whether a request may move. Nothing else in the portal changes a
// request's status.

import { readFile } from "node:fs/promises";

const SLUG = /^[a-z][a-z0-9_]*$/;
const CONDITIONS = new Set(["amountBelow", "amountAtLeast"]);
const TONES = new Set(["new", "wait", "ok", "stop", "off"]);

/** True when a transition's condition holds for a request. */
export function conditionHolds(when, request) {
  if (!when) return true;
  const amount = request?.amountCents ?? 0;
  if (when.amountBelow !== undefined && !(amount < when.amountBelow)) return false;
  if (when.amountAtLeast !== undefined && !(amount >= when.amountAtLeast)) return false;
  return true;
}

/** The amounts at which every condition in the workflow changes its answer. */
export function boundaryAmounts(transitions) {
  const amounts = new Set([0, 100000000000]);
  for (const t of transitions) {
    for (const key of CONDITIONS) {
      const n = t.when?.[key];
      if (Number.isInteger(n)) [n - 1, n, n + 1].filter((x) => x >= 0).forEach((x) => amounts.add(x));
    }
  }
  return [...amounts].sort((a, b) => a - b);
}

/** Every state reachable from the initial state, following transitions. */
export function reachableStates(definition) {
  const seen = new Set([definition.initial]);
  const queue = [definition.initial];
  while (queue.length > 0) {
    const state = queue.shift();
    for (const t of definition.transitions) {
      if (t.from === state && !seen.has(t.to)) {
        seen.add(t.to);
        queue.push(t.to);
      }
    }
  }
  return seen;
}

/** States from which some terminal state can be reached. */
function statesThatFinish(definition) {
  const finish = new Set(Object.entries(definition.states).filter(([, s]) => s.terminal).map(([name]) => name));
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of definition.transitions) {
      if (finish.has(t.to) && !finish.has(t.from)) {
        finish.add(t.from);
        grew = true;
      }
    }
  }
  return finish;
}

/**
 * Every problem with a workflow definition; an empty list means it is usable.
 * @param {any} definition
 * @returns {string[]}
 */
export function validateWorkflow(definition) {
  const problems = [];
  if (!definition || typeof definition !== "object") return ["workflow must be a JSON object"];
  const { states, roles, transitions, initial } = definition;
  if (!states || typeof states !== "object" || Object.keys(states).length === 0) return ['needs a non-empty "states" object'];
  if (!roles || typeof roles !== "object" || Object.keys(roles).length === 0) return ['needs a non-empty "roles" object'];
  if (!Array.isArray(transitions) || transitions.length === 0) return ['needs a non-empty "transitions" list'];

  for (const name of [...Object.keys(states), ...Object.keys(roles)]) {
    if (!SLUG.test(name)) problems.push(`"${name}" must be lower case letters, digits and underscores`);
  }
  if (!Object.hasOwn(states, initial)) problems.push(`initial state "${initial}" is not declared`);
  for (const [name, state] of Object.entries(states)) {
    if (typeof state.label !== "string" || state.label === "") problems.push(`state "${name}" needs a "label"`);
    if (state.tone !== undefined && !TONES.has(state.tone)) problems.push(`state "${name}" has an unknown tone "${state.tone}"`);
    if (state.terminal && state.waitsOn) problems.push(`terminal state "${name}" cannot wait on a role`);
    if (!state.terminal && !Object.hasOwn(roles, state.waitsOn ?? "")) {
      problems.push(`state "${name}" must name the role it waits on ("waitsOn")`);
    }
  }

  transitions.forEach((t, i) => {
    const at = `transition ${i + 1} (${t?.from} → ${t?.action})`;
    if (!Object.hasOwn(states, t.from)) problems.push(`${at}: "from" state "${t.from}" is not declared`);
    if (!Object.hasOwn(states, t.to)) problems.push(`${at}: "to" state "${t.to}" is not declared`);
    if (!SLUG.test(t.action ?? "")) problems.push(`${at}: "action" must be a lower case name`);
    if (typeof t.label !== "string" || t.label === "") problems.push(`${at}: needs a "label"`);
    if (!Array.isArray(t.roles) || t.roles.length === 0) problems.push(`${at}: needs at least one role`);
    for (const role of t.roles ?? []) if (!Object.hasOwn(roles, role)) problems.push(`${at}: role "${role}" is not declared`);
    if (states[t.from]?.terminal) problems.push(`${at}: "${t.from}" is terminal and cannot have transitions`);
    if (t.when !== undefined) {
      for (const [key, value] of Object.entries(t.when)) {
        if (!CONDITIONS.has(key)) problems.push(`${at}: unknown condition "${key}"`);
        else if (!Number.isInteger(value) || value < 0) problems.push(`${at}: "${key}" must be a whole number of cents`);
      }
    }
  });
  if (problems.length > 0) return problems;

  // Deterministic: one action by one role in one state leads to one place,
  // for every amount at which a condition could change its answer.
  const amounts = boundaryAmounts(transitions);
  for (const from of Object.keys(states)) {
    for (const role of Object.keys(roles)) {
      const actions = new Set(transitions.filter((t) => t.from === from).map((t) => t.action));
      for (const action of actions) {
        for (const amountCents of amounts) {
          const matches = transitions.filter(
            (t) => t.from === from && t.action === action && t.roles.includes(role) && conditionHolds(t.when, { amountCents }),
          );
          if (matches.length > 1) {
            problems.push(`"${action}" by ${role} in "${from}" leads to more than one state at ${amountCents} cents`);
          }
        }
      }
    }
  }

  const reachable = reachableStates(definition);
  const finish = statesThatFinish(definition);
  for (const [name, state] of Object.entries(states)) {
    if (!reachable.has(name)) problems.push(`state "${name}" cannot be reached from "${initial}"`);
    if (!state.terminal && !transitions.some((t) => t.from === name)) problems.push(`state "${name}" has no way out and is not terminal`);
    if (!finish.has(name)) problems.push(`state "${name}" can never reach a terminal state`);
  }
  return [...new Set(problems)];
}

/**
 * A checked, frozen workflow with the questions the portal asks of it.
 * Throws with every problem if the definition is not valid.
 */
export function createWorkflow(definition) {
  const problems = validateWorkflow(definition);
  if (problems.length > 0) throw new Error(`workflow "${definition?.name ?? "?"}" is not valid: ${problems.join("; ")}`);
  const def = structuredClone(definition);
  const transitions = def.transitions;

  const workflow = {
    name: def.name,
    version: def.version,
    initial: def.initial,
    states: def.states,
    roles: def.roles,
    transitions,
    stateNames: Object.keys(def.states),
    roleNames: Object.keys(def.roles),
    /** Every action names that appear anywhere in the workflow. */
    actionNames: [...new Set(transitions.map((t) => t.action))],
    isTerminal: (state) => Boolean(def.states[state]?.terminal),
    label: (state) => def.states[state]?.label ?? state,
    tone: (state) => def.states[state]?.tone ?? "new",
    roleLabel: (role) => def.roles[role] ?? role,
    waitsOn: (state) => def.states[state]?.waitsOn ?? null,

    /** The transitions a role may take on a request now. */
    available(request, role) {
      return transitions.filter((t) => t.from === request.status && t.roles.includes(role) && conditionHolds(t.when, request));
    },

    /**
     * Decide one move. Returns the transition to apply, or the reason it is refused.
     * @returns {{ ok: true, transition: object, to: string } | { ok: false, reason: string, allowed: string[] }}
     */
    decide(request, action, role, note = "") {
      const allowed = workflow.available(request, role).map((t) => t.action);
      if (!Object.hasOwn(def.states, request.status)) {
        return { ok: false, reason: `"${request.status}" is not a state of the ${def.name} workflow`, allowed: [] };
      }
      if (!Object.hasOwn(def.roles, role)) return { ok: false, reason: `"${role}" is not a role of the ${def.name} workflow`, allowed: [] };
      const transition = workflow.available(request, role).find((t) => t.action === action);
      if (!transition) {
        const where = def.states[request.status].label.toLowerCase();
        return { ok: false, reason: `${def.roles[role]} cannot "${action}" a request that is ${where}`, allowed };
      }
      if (transition.noteRequired && String(note).trim() === "") {
        return { ok: false, reason: `"${transition.label}" needs a note saying why`, allowed };
      }
      return { ok: true, transition, to: transition.to };
    },
  };
  return Object.freeze(workflow);
}

/** Read, check and build a workflow from a JSON file. */
export async function loadWorkflow(path) {
  const text = await readFile(path, "utf8");
  let definition;
  try {
    definition = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error.message}`);
  }
  return createWorkflow(definition);
}
