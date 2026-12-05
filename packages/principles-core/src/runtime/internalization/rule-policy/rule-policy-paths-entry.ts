/**
 * Public subpath entry for `@principles/core/runtime/internalization/rule-policy-paths`.
 *
 * Only the two functions host-runtime consumes are public. `isWithinPrefix` and
 * `IS_WITHIN_PREFIX_SOURCE` stay core-internal (the policy compiler imports them
 * relatively in a later phase): an export with no production consumer would
 * widen the frozen surface without a stated need.
 */
export { toPolicyPathKey, matchesAnyPrefix } from './rule-policy-paths.js';
