# Specs Index (Active vs. Historical)

Inventory of `142` files under `docs/specs/` generated as part of `PLAN-PD-ARCH-SLIMDOWN-001` Phase 1 (`PRI-1358` / P1-2).

No spec files are moved here so existing cross-links in `AGENTS.md`, `packages/`, BDD step files, and historical reports remain intact. Use this index to distinguish specifications actively bound to code/tests/workflows from completed or design-only historical records.

## Summary

| Category | Count | Meaning |
| --- | ---: | --- |
| Active — BDD feature contracts (`features/`) | 26 | Directly loaded by automated BDD step tests or GitHub workflows |
| Active — Code/script-referenced specs | 14 | Directly referenced by filename or path in `packages/`, `scripts/`, `.github/`, or `AGENTS.md` |
| Release delivery spec suite (`PD_Release_Delivery_SPEC_v1.2/`) | 9 | Companion documents for the release delivery spec (`README.md` is the canonical entrypoint) |
| Historical / unreferenced design specs | 93 | Completed, superseded, or prose-only specs with no direct filename reference in code/tests/workflows |

## Active: Code, Script & Workflow-Referenced Specs

### Non-Feature Specs

| File | Direct Code/Test/Workflow Refs |
| --- | ---: |
| `CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md` | 2 |
| `PD-AA-PRI-1105-B-TRIM-IMPLEMENTATION-CARD-v0.1.md` | 1 |
| `PD-AA-PRI-1109-JOURNAL-RECONCILE-DESIGN-v0.2.md` | 1 |
| `PD-AA-PRI-1114-BEHAVIOR-EVIDENCE-LINK-DESIGN-v0.2.md` | 1 |
| `PD-AA-PRI-1122-DECISIONS-GLM-EXPERIMENT-CARD-v0.1.md` | 2 |
| `PD-AA-PRI-1122-DECISIONS-SYNTHETIC-DEV-v0.1.json` | 2 |
| `PD-AA-PRI-1122-SINGLE-MODEL-BUDGET-CARD-v0.2.md` | 1 |
| `PD-AA-PRI-1122-SINGLE-MODEL-FROZEN-CASES-v0.1.json` | 1 |
| `PD-AA-PRI-1122-SINGLE-MODEL-RUN-MANIFEST-v0.1.json` | 2 |
| `PD-AA-PRI-1140-FROZEN-CASES-v0.1.md` | 1 |
| `SPEC-PD-EXAMINER-001-v0.3.md` | 4 |
| `SPEC-PD-PL-001-principle-learning-dataset-v0.3.md` | 9 |
| `SPEC-PD-SERVICE-HOST-001.md` | 1 |
| `principle-purification.md` | 1 |

### BDD Feature Contracts (`features/`)

| File | Direct Test/Workflow Refs |
| --- | ---: |
| `features/cli/json-output.feature` | 2 |
| `features/cli/principles-stats.feature` | 1 |
| `features/codex-governance/codex-consent-reversibility.feature` | 1 |
| `features/codex-governance/codex-owner-loop.feature` | 1 |
| `features/codex-governance/codex-signal-admission.feature` | 1 |
| `features/companion/degraded-paths.feature` | 1 |
| `features/companion/launch-result.feature` | 1 |
| `features/companion/notification-dedup.feature` | 1 |
| `features/companion/release-watch.feature` | 1 |
| `features/companion/supervisor-lifecycle.feature` | 1 |
| `features/examiner/examiner-evaluation-journey.feature` | 1 |
| `features/receipt/console-receipt-history.feature` | 1 |
| `features/receipt/intervention-evidence.feature` | 1 |
| `features/receipt/principle-application-ledger.feature` | 1 |
| `features/receipt/principle-receipt-block-copy.feature` | 1 |
| `features/receipt/receipt-self-report.feature` | 1 |
| `features/rule-policy/rule-policy-owner-journeys.feature` | 1 |
| `features/story-a/codex-shared-host-runtime.feature` | 1 |
| `features/story-a/openclaw-shared-host-runtime-parity.feature` | 1 |
| `features/story-a/owner-approve-prompt-ui.feature` | 1 |
| `features/story-a/owner-approve-prompt.feature` | 2 |
| `features/story-a/principle-governance-projection.feature` | 1 |
| `features/story-a/rulecode-owner-live-decision.feature` | 2 |
| `features/story-a/workbuddy-owner-loop.feature` | 1 |
| `features/story-a/workbuddy-shared-host-runtime.feature` | 1 |
| `features/update/commercial-update-system.feature` | 1 |

## Release Delivery Spec Suite (`PD_Release_Delivery_SPEC_v1.2/`)

Companion documents to `PD_Release_Delivery_SPEC_v1.2/README.md` (no direct filename references in code, retained as part of the spec bundle):

- `PD_Release_Delivery_SPEC_v1.2/PD_RELEASE_DELIVERY_ACCEPTANCE_PLAN.md`
- `PD_Release_Delivery_SPEC_v1.2/PD_RELEASE_DELIVERY_EXECUTION_RUNBOOK.md`
- `PD_Release_Delivery_SPEC_v1.2/README.md`
- `PD_Release_Delivery_SPEC_v1.2/SPEC-PD-RELEASE-ARCH-SIMPLIFICATION-001.md`
- `PD_Release_Delivery_SPEC_v1.2/SPEC-PD-RELEASE-DELIVERY-001.md`
- `PD_Release_Delivery_SPEC_v1.2/SPEC-PD-RELEASE-FOOTPRINT-001.md`
- `PD_Release_Delivery_SPEC_v1.2/SPEC-PD-RELEASE-RELIABILITY-001.md`
- `PD_Release_Delivery_SPEC_v1.2/SPEC-SELF-REVIEW-AND-EVIDENCE-20261102.md`
- `PD_Release_Delivery_SPEC_v1.2/SPEC-V1.2-REVISION-NOTES.md`

## Historical / Unreferenced Design Specs

Documents with no direct filename reference in `packages/`, `scripts/`, `.github/`, or `AGENTS.md`. Some remain governing design references cited by short spec ID in comments or ADRs (e.g., `SPEC-PD-ADAPTIVE-CUE-ENGINE-001`, `SPEC-PD-TR-001`); confirm before retiring or moving any individual file.

- `BEHAVIORAL_LEARNING_MVP_ACCEPTANCE_v3.md`
- `GFI_COMPLETE_REMOVAL_SPEC.md`
- `PD Adaptive Activation SPEC v0.6.md`
- `PD Principle Context SPEC v1.1.md`
- `PD-AA-EVAL-CASES-DRAFT-v0.1.md`
- `PD-AA-PRI-1105-B-TRIM-FROZEN-CASES-v0.1.md`
- `PD-AA-PRI-1110-HOST-PROFILE-SOURCE-MAP.md`
- `PD-AA-PRI-1122-MODEL-FEASIBILITY-SELF-REVIEW.md`
- `PD-AA-PRI-1122-TWO-STAGE-SELECTOR-DESIGN-v0.1.md`
- `PD-AA-PRI-1140-MIN-ACTIVATION-IMPLEMENTATION-CARD-v0.1.md`
- `PD-AA-PRI-1161-BOILERPLATE-HOIST-IMPLEMENTATION-CARD-v0.1.md`
- `PD-AA-PRI-1162-ROUND-KEY-IMPLEMENTATION-CARD-v0.1.md`
- `PD-CAE-SPEC-v1.0-REVIEW-20261128.md`
- `PD-CAE-SPEC-v1.1-20261128.md`
- `PD-Console-SPEC-v0.6.md`
- `PD-PRI-1171-UNIFIED-TRAJECTORY-INGESTION-SPEC-v0.1.md`
- `PD-PRI-1171-UNIFIED-TRAJECTORY-INGESTION-TECH-DESIGN-v0.1.md`
- `PD_CORE_VALUE_PIPELINE_GOVERNANCE_SPEC.md`
- `PD_EVIDENCE_INTEGRITY_DIAGNOSTIC_CONFIDENCE_SPEC_v1.1.md`
- `PD_EVIDENCE_INTEGRITY_DIAGNOSTIC_CONFIDENCE_TECH_PLAN_v1.1.md`
- `PD_PHASE_1_5_OWNER_DECISION_REGISTER_v1.0.md`
- `PD_PHASE_1_5_SPEC_v1.0.md`
- `PD_PHASE_1_5_TECHNICAL_IMPLEMENTATION_PLAN_v1.0.md`
- `PD_POC_B_SKILLS_OVER_MCP_SPEC_v1.1.md`
- `PD_POC_C_REAL_HOST_MCP_COMPATIBILITY_SPEC_v0.2.md`
- `PRI-1165_HOST_SIDE_ISOLATION_SPEC_v0.1.md`
- `PRI-1299-PHASE0-ACCEPTANCE-REPORT-v1.0.md`
- `PRI-1299-PHASE0-SUBAGENT-INVESTIGATION-SUMMARY-v1.0.md`
- `PRI-1299-ROOT-CAUSE-ANALYSIS-LIFECYCLE-UNIFICATION-SPEC-v1.1.md`
- `PRI-769-feature-flag-lifecycle-governance-spec.md`
- `PRI-917-semantic-reuse-adjudication-v0.3.3.md`
- `PRI-932-activation-lifecycle-authority.md`
- `PRI-932-activation-writer-reality-map.md`
- `PRI-932-legacy-history-recoverability.md`
- `PRI-932-phase-a2-adversarial-review.md`
- `PRI_815_TRINITY_SIMPLIFICATION_IMPLEMENTATION_SPEC_v0.3.md`
- `SPEC-OGQ-001-decision-trust-principle-necessity-v1.2.md`
- `SPEC-PD-ADAPTIVE-CUE-ENGINE-001.md`
- `SPEC-PD-AGENT-CAPABILITY-API-001-v0.5.md`
- `SPEC-PD-AGENT-PAIN-INGRESS-001-REVIEW.md`
- `SPEC-PD-AGENT-PAIN-INGRESS-001-TECHNICAL-DESIGN.md`
- `SPEC-PD-AGENT-PAIN-INGRESS-001.md`
- `SPEC-PD-CODEMODE-001-v0.2.md`
- `SPEC-PD-CONSOLE-READABILITY-002-Reality-Audit-指令.md`
- `SPEC-PD-CONSOLE-READABILITY-002-v1.2.md`
- `SPEC-PD-CROSS-HOST-KEYWORD-PAIN-001-v0.2.md`
- `SPEC-PD-EXAMINER-001-v0.10.1.md`
- `SPEC-PD-EXAMINER-001-v0.7.md`
- `SPEC-PD-FEEDBACK-RESILIENCE-001-TECHNICAL-DESIGN.md`
- `SPEC-PD-FEEDBACK-RESILIENCE-001.md`
- `SPEC-PD-FORMAL-VERIFICATION-001.md`
- `SPEC-PD-FORMAL-VERIFICATION-002.md`
- `SPEC-PD-FORMAL-VERIFICATION-003.md`
- `SPEC-PD-HOMEPAGE-VIDEO-002-hyperframes-remake-v1.0.md`
- `SPEC-PD-INTENT-UNIFICATION-001 v2.0.md`
- `SPEC-PD-LAB-CORE-10-v0.2.md`
- `SPEC-PD-LAB-CORE-10-v0.3.md`
- `SPEC-PD-LAB-EXPERIMENT-INTEGRATION-001-v0.3.md`
- `SPEC-PD-MULTI-HOST-BEHAVIOR-EVENT-IDENTITY-001-v0.1.md`
- `SPEC-PD-PAIN-DETECTION-UPGRADE-001.md`
- `SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001.md`
- `SPEC-PD-PAIN-EVIDENCE-RECOVERY-001.md`
- `SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001-v0.3.1.md`
- `SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001-v0.3.md`
- `SPEC-PD-PI12-COMPAT-001-v0.2.md`
- `SPEC-PD-PIPELINE-BEHAVIOR-OUTCOMES-001-v0.1.md`
- `SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`
- `SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001-v1.0.md`
- `SPEC-PD-PIPELINE-SPINE-001-TECHNICAL-DESIGN.md`
- `SPEC-PD-PIPELINE-SPINE-001.md`
- `SPEC-PD-PRR-001-Gate-A-to-B-admission-matrix-20261017.md`
- `SPEC-PD-PRR-001-Gate-B-experiment-plan-20261017.md`
- `SPEC-PD-PRR-001-Gate-B-owner-decision-card-20261017.md`
- `SPEC-PD-PRR-001-Gate-B0-AC-preregistration-20261022.md`
- `SPEC-PD-PRR-001-principle-pain-recall-v1.3.md`
- `SPEC-PD-RULE-ASSOCIATION-005-shadow-implementation.md`
- `SPEC-PD-RULE-POLICY-001-v0.3.md`
- `SPEC-PD-RULE-POLICY-001-v0.4.md`
- `SPEC-PD-RULE-POLICY-001-v0.5.md`
- `SPEC-PD-SERVICE-HOST-001-TECHNICAL-DESIGN.md`
- `SPEC-PD-STRATEGIC-INTENT-ANCHORING-001.md`
- `SPEC-PD-TR-001-trajectory-retention-2026-11-11.md`
- `SPEC-PD-ZERO-CONFIG-LEARNING-001.md`
- `SPEC-PRI-1281-SCHEDULER-LIFECYCLE-RELIABILITY-001.md`
- `SPEC-RULECODE-QUALITY-001-v0.2-ZCODE-EXECUTION.md`
- `SPEC-RULECODE-QUALITY-001-v0.2.md`
- `TD-PD-PAIN-DETECTION-UPGRADE-001.md`
- `TD-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`
- `TECH-PD-INTENT-UNIFICATION-001.md`
- `TECH-PD-LAB-EXPERIMENT-INTEGRATION-001-v0.3.md`
- `TECH-PD-STRATEGIC-INTENT-ANCHORING-001.md`
- `diagnostician-artifact-store-convergence.md`
- `features/README.md`
