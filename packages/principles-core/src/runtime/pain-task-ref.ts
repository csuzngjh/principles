/**
 * Canonical pain-id ↔ task-ref spelling rule.
 *
 * Internal helper shared by the workspace read models (pain recall and the
 * principle-effectiveness read model) so both resolve a task row back to its
 * pain id by exactly one rule. Pure string logic — no I/O.
 */

export const DIAGNOSIS_TASK_PREFIX = 'diagnosis_';

/**
 * `tasks.input_ref` of a split-pipeline sub-run is the diagnosis task id
 * (`diagnosis_<painId>`), not the canonical pain id: split-diagnostician-runner
 * names the router task `diag_router-diagnosis_<painId>` and every sub-task's
 * input_ref points at its parent diagnosis task. Strip exactly ONE
 * `diagnosis_` prefix; ambiguous remainders stay unchanged (same rule as the
 * canonical retry pain id derivation in evidence-chain-contract.ts).
 */
export function canonicalPainIdFromTaskRef(ref: string): string {
  if (!ref.startsWith(DIAGNOSIS_TASK_PREFIX)) return ref;
  const remainder = ref.slice(DIAGNOSIS_TASK_PREFIX.length);
  if (remainder.length === 0 || remainder.startsWith(DIAGNOSIS_TASK_PREFIX)) return ref;
  return remainder;
}
