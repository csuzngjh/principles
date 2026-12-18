/**
 * Post-run invariant checkers for the M3 stateful harness
 * (SPEC-PD-FORMAL-VERIFICATION-002 §4.4).
 */
import { NORMAL_STATUS_EDGES, TRANSITION_AUTHORITIES } from '../../../store/task/task-status-transitions.js';
import type { ObservedTransition } from '../helpers/status-transition-observer.js';

/**
 * The closed union every persisted status change must belong to (I1):
 * normal edges (no authority needed) plus every exceptional edge declared
 * by a census-verified transition authority.
 */
export function closedWorldEdges(): Set<string> {
  const edges = new Set<string>();
  for (const [from, tos] of Object.entries(NORMAL_STATUS_EDGES)) {
    for (const to of tos) edges.add(`${from}->${to}`);
  }
  for (const authority of Object.values(TRANSITION_AUTHORITIES)) {
    for (const edge of authority.edges) {
      edges.add(`${edge[0]}->${edge[1]}`);
    }
  }
  return edges;
}

export interface I1Violation {
  readonly transition: ObservedTransition;
  readonly edge: string;
}

/**
 * I1 — transition legality. Every observed persisted transition must be a
 * member of the closed union. The observer trigger sits underneath the
 * enforcement layer, so an illegal write that somehow bypassed the SQL
 * predicate would still be caught here.
 */
export function checkI1ClosedWorld(transitions: readonly ObservedTransition[]): I1Violation[] {
  const legal = closedWorldEdges();
  const violations: I1Violation[] = [];
  for (const t of transitions) {
    const edge = `${t.fromStatus}->${t.toStatus}`;
    if (!legal.has(edge)) {
      violations.push({ transition: t, edge });
    }
  }
  return violations;
}

export interface I8aViolation {
  readonly taskId: string;
}

/**
 * I8a — dependency safety, scoped to the enforcement the system actually
 * promises: no ORCHESTRATOR-gated execution (completion write) may happen
 * against a non-succeeded dependency. The orchestrator wakeOnce gate is the
 * enforcement layer; executions reached through it must never violate.
 *
 * The direct lease path (base-peer-runner shape — production runners re-lease
 * inside run()) is deliberately ungated per the PR-A audit's defense-in-depth
 * acceptance: violations there are an accepted-risk surface, MEASURED as
 * bypass telemetry (checkI8aBypass) rather than asserted zero — asserting
 * zero on a path the harness itself drives adversarially would be a
 * non-actionable flake-by-design, not a signal.
 */
export function checkI8a(executions: readonly { taskId: string; depsSatisfied: boolean; leasePath: string }[]): I8aViolation[] {
  return executions
    .filter((e) => !e.depsSatisfied && e.leasePath === 'orchestrator')
    .map((e) => ({ taskId: e.taskId }));
}

/** Accepted-risk telemetry: dep-unsatisfied executions on the ungated direct path. */
export function checkI8aBypass(executions: readonly { taskId: string; depsSatisfied: boolean; leasePath: string }[]): I8aViolation[] {
  return executions
    .filter((e) => !e.depsSatisfied && e.leasePath === 'direct')
    .map((e) => ({ taskId: e.taskId }));
}
