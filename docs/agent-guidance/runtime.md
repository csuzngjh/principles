# 9. Runtime Contract — Stable IDs

Apply this gate when code handles untrusted runtime data such as:

* parsed JSON;
* LLM output;
* SQLite/DB rows;
* diagnostic JSON;
* artifact metadata;
* YAML/config input;
* external host input.

These IDs remain stable.

## `rc-1-treat-as-unknown`

Treat untrusted runtime values as `unknown` until validated.

Never use `any` as a trust-boundary escape hatch.

## `rc-2-no-as-bypass`

Do not use TypeScript `as` assertions to replace runtime validation of untrusted data.

Use actual guards/schema validation.

## `rc-3-fail-loud-missing`

Required fields must fail explicitly when missing or malformed.

Do not silently skip required invalid data.

## `rc-4-validate-array-elements`

Validating “is array” is insufficient.

Validate relevant element types/content.

## `rc-5-object-hasown-not-in`

For untrusted object-key membership checks, prefer:

`Object.hasOwn(...)`

instead of relying on inherited-property behavior of `in`.

## `rc-6-lineage-consistency`

Lineage/evidence identifiers describing the same event/task/run/pain must come from internally consistent authority.

Test mismatch cases.

## `rc-7-loop-state-freshness`

Retry/repair loops must distinguish:

* current state;
* next state;
* persisted/recorded state.

Do not reuse stale iteration errors or results.

## `rc-8-safe-serialization`

Unknown values used in previews/logs/telemetry must be serialized safely and with bounded output.

Do not assume raw `JSON.stringify` is safe for arbitrary unknown values.

## `rc-9-no-silent-fallback`

Graceful degradation must be observable.

Include:

* structured reason;
* notes;
* telemetry;
* logs;
* nextAction

as appropriate.

Silent fallback is a bug when the fallback changes meaningful behavior.

---

# 10. CLI / Operator Contract — Stable IDs

Apply this gate when touching CLI registration, operator workflows or `packages/pd-cli/src/commands/**`.

## `cli-1-strict-json`

`--json` stdout must contain exactly the documented machine-readable JSON result.

No banners or mixed explanatory stdout.

## `cli-2-exit-stops`

Exit paths must actually terminate control flow.

If tests stub `process.exit`, prove no later mutation occurs.

## `cli-3-negated-flags-parser-tests`

Commander `--no-*` behavior requires real parser/registration tests.

## `cli-4-dry-run-confirm-mutex`

Mutating commands must preserve established dry-run / confirmation semantics.

When both flags exist, enforce the intended mutual-exclusion contract.

## `cli-5-failure-no-mutation`

Failed validation, unsupported operations, failed diagnoses and failed upstream stages must not perform forbidden state mutations.

## `cli-6-output-next-action`

Degraded/refused/failed operator results should contain a structured reason and useful next action.

## `cli-7-test-wiring`

When behavior depends on command-line parsing or registration, test actual command wiring, not only handlers.

---
