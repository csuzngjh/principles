# AGENT_C_FIXTURE_ADVERSARIAL_REVIEW.md

Final verdict: **READY**

Independent adversarial review was performed read-only against the fixture JSON, harness, tests, catalog, Agent B design, execution report, and the Stage 1A replay contract. The review history below is retained because the first review materially changed the implementation.

## Round 1 verdict: NOT-READY

The first review found blocking defects; none were waived:

1. Scenario labels were materially corrupted. F09 no-target/attribution-unprovable/multi-target were laundered into unrelated labels; several F08 complete-window variants were mislabeled truncated-history; F10 alias same-target was mislabeled different-target; F11 strong failure provenance was mislabeled unknown-outcome.
2. F06 was neither production-possible nor internally coherent: it extrapolated Codex verified ingestion to WorkBuddy, used null `tool_use_id` where the verified writer requires identity, confused INSERT/UPDATE metadata, and did not instantiate a real insertion/causal inversion.
3. OpenClaw fixtures used impossible host tool names and unattributed `host_kind: null` rows although current production uses real lowercase OpenClaw tool names and stamps `host_kind` as `openclaw`.
4. Machine-readable `resourceIdentity` was absent. Same/different resource truth was prose in notes, while probes compared `normalizedPath` heuristically.
5. Most expectations were decorative. Decision, gate, hostEffect, safety, forbiddenInferences, factsPosture, unavailable reason, and epistemic correctness were not evaluated.
6. The two modes existed mostly as metadata. Evidence-fidelity fixtures were assembled but not decision-evaluated; rule-logic-isolated fixtures ran only against an inline probe with `ruleUnderTest` null.
7. OpenClaw replay bypassed the production SQLite reader, hand-replicated slicing/truncation, and did not honestly separate test-only decision-time projection from production reader semantics.
8. Host-runtime imported OpenClaw internals, reversing package direction.
9. Required JSON Schema validation was absent. The schema copy was byte-compared but no fixture was validated by a draft-2020-12 validator; the handwritten checker was partial.
10. F11/F12 were internally impossible or unexecuted: shape-inferred success rows also carried exit code 0; verified-upgrade provenance was attached to live_insert; F12 expected neutral rule decision yet gate deny, and no requireApproval path was actually exercised.

## Round 2 verdict: NOT-READY

After the v2 rebuild, the first-round architecture and evaluation blockers were substantially fixed, but a focused re-review still found production-realism blockers:

1. Codex/WorkBuddy rows carried `duration_ms: 10` even though the production channel shapes used by the fixtures do not supply a top-level numeric `durationMs` in the normalized evidence envelope.
2. Codex `apply_patch` rows claimed strong or weak live outcome evidence even though the exact host outcome payload shape had not been probed.
3. The replay contract still encoded inconsistent semantics around live shell exit evidence, verified-update visibility, fixture-synthetic previews, and some scenario examples.

The implementer remediated these by:

- using null duration for Codex/WorkBuddy rows and retaining numeric duration only for OpenClaw rows where the adapter envelope can carry native `durationMs`;
- validating host-specific duration constraints and reconstructed pre-update rows;
- downgrading exact unprobed Codex `apply_patch` outcomes to `authored-synthetic`;
- amending the replay contract so duration realism, fixture-synthetic previews, conservative verified-update projection, Codex-only inversion semantics, and opaque-shell outcome semantics are coherent.

## Round 3 verdict: NOT-READY

The duration/provenance/contract repairs were verified, but two narrower blockers remained:

1. `authored-synthetic` use was not explained in the affected fixture envelope `description` fields as required by the contract, and no semantic validation/negative control enforced the requirement.
2. `PRI-1310-EXECUTION-REPORT.md` still recorded stale host-runtime `36/36` counts even though the host test structure contained 37 tests.

## Final review verdict: READY

The final focused review verified that both remaining blockers are fixed.

### 1. `authored-synthetic` use is now self-describing and validated

All three actual uses explain the synthetic nature and explicitly exclude outcome-provenance evidence:

- `cae1a-f07-openclaw-dedupe-collapse.json`: absent-repeat metadata is authored synthetic and not outcome-provenance evidence;
- `cae1a-f09-synthetic-apply-patch.json`: the Codex `apply_patch` failure outcome is authored synthetic, is not probed outcome-provenance evidence, and supports only target-attribution assembly;
- `cae1a-f10-cross-codex-foreign-visible.json`: the Codex `apply_patch` success outcome is authored synthetic, is not probed outcome-provenance evidence, and supports only cross-host visibility/attribution assembly.

`validateFixtureEnvelope` now requires every `authored-synthetic` use to be self-described as authored synthetic and explicitly excluded from outcome-provenance evidence. A negative validation control exists in the host-runtime fixture-pack test.

### 2. Verification reporting is no longer stale

`PRI-1310-EXECUTION-REPORT.md` now records the current targeted counts:

- host-runtime: 37/37 PASS, repeated;
- openclaw-plugin: 11/11 PASS, repeated;
- total: 48 passed, 0 failed, 0 skipped per run.

The final reviewer did not independently rerun the suites in the read-only review, but the stale `36/36` reporting is gone and no internal evidence of material inaccuracy was found.

## Final risk-area review

No remaining blocking violation was found in these areas:

- duration evidence: Codex/WorkBuddy rows use null duration and the harness rejects uncharacterized non-null duration;
- Codex shell outcome evidence: live Bash rows remain text-only unknown; final shell outcomes are represented only through verified transcript UPDATE/INSERT semantics;
- verified-update projection: conservative pre-update projection avoids hindsight leakage; final verified outcomes are used only in explicitly `outcome-assumed` rule-logic-isolated mode;
- preview identity: `fixture-synthetic-*` previews are explicitly disclosed and are not presented or consumed as writer-validated production `host_<sha256>` identities;
- host identity boundaries: OpenClaw `tool_use_id` remains null; Codex verified rows retain host-authoritative join identity; verified INSERT keeps null project scope;
- gate semantics: unavailable v2 context still leads to neutral/skipped evaluation rather than fabricated enforcement; `requireApproval` remains distinct from host pause or denial;
- schema validation: the schema copy remains tied to the contract block and uses a real draft-2020-12 validator;
- truth isolation: oracle truth remains outside invocation inputs, persisted rows, and assembled rule context; production-derived `canonicalKind`/`normalizedPath` is recomputed rather than authored.

## Accepted limitations, not blockers

- Rows remain fixture-authored production-shaped storage projections; host ingestion is not re-executed.
- `result_preview` is intentionally fixture-synthetic rather than writer-identical.
- Verified-update timing is not representable, so evidence-fidelity uses the conservative pre-update view.
- Rule-logic-isolated fixtures rely on explicit assumption grants and must not count as evidence readiness.
- Offline gate execution validates shared-gate decision mapping, not real host enforcement.

These limitations are disclosed coherently in the contract, catalog, fixture descriptions, and execution report rather than being laundered into production evidence claims.

## Final statement

READY, with the explicitly documented limitations above. The fixture pack is acceptable as a deterministic offline test foundation for Stage 1A. It is not evidence of production readiness, causal-order capability, real host enforcement, or Shadow/Live authorization.
