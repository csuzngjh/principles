# Golden Trajectory Fixtures — intent separation (PRI-1326 audit F-4)

This directory holds two DIFFERENT kinds of test fixtures. Do not copy patterns
from one kind into the other, and do not treat a wiring fixture passing as
evidence of evidence-semantics correctness.

## Evidence-aware SEMANTIC exemplar

- `probe-rules.json` — the ONLY semantic exemplar in this directory: the rule
  bodies implement the PRI-1324 evidence contract (structured_path required on
  BOTH current and historical rows for same-target proof; weak evidence
  degrades to allow/unproven; historical failure/write evidence is used only
  after `callIdentityRelation === 'distinct_from_current'`). Consumers:
  host-runtime golden-trajectory tests and the PRI-1326 evidence-semantics
  scanner suite (keeps-the-exemplar-clean) in principles-core.
- Do NOT modify its rule bodies casually: the artifact digests are frozen
  (digest checks pin them), and the scanner suite imports the file directly.
- RuleCode generation guidance, Artificer prompt exemplars, and evidence-aware
  matrix work must reference THIS file's rules as the shape to imitate.

## Host-wiring fixtures

Every other inline RuleCode example across the repo's tests (raw
`input.action.normalizedPath` equality/regex examples in host wiring tests,
OpenClaw plugin tests, pd-cli tests) is a WIRING fixture: it proves that host
input reaches the rule engine correctly (path extraction, params summary,
sandbox wiring). It passes because the wiring works, NOT because the rule is
evidence-compatible — in fact most wiring examples use raw path matching, which
the PRI-1326 audit (F-4) shows teaches the wrong generation pattern when reused
as a semantic exemplar.

Rules of use (audit remediation item 6):
1. Wiring fixtures stay in wiring tests and keep their original purpose.
2. New evidence-semantics work must start from `probe-rules.json` or the
   generated matrix (`generateTargetEvidenceAdversarialCases`, case ids
   `te-v2-*`), never from wiring fixtures.
3. Do not batch-modify historical wiring examples (frozen assets referenced by
   path or digest); label, don't rewrite.
