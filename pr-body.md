## Summary

**Owner decision 2026-12-08 (option A), after a live reproduction investigation.**

MCP-ingested pains whose host-session claim never verified at submit time keep the `cli`/`unknown` sentinel in `pain_events.session_id` forever. The behavior-example pack assembler matches Owner-selected tool calls against exactly that field — and the sentinel session contains zero tool calls by construction, so **no valid selection exists** and RuleCode evidence attach is structurally impossible for those pains. Observed in production: `artificer-c16cae24-…` permanently parked in `needs_human_review`; attach attempts refused with `session_mismatch … must belong to pain session cli` (reproduced live before this fix).

The investigation showed the framing "assembler defect" was wrong: the session-match enforcement is PRI-983 provenance integrity and stays. The real gap is the P2.1 pattern — **existing capability, disconnected information flow**: recovery already correlates the real host session first-party (the submit `tool_calls` row) and heals the *diagnosis* binding, but nothing ever completed the *capture record* itself. This PR closes that:

- `applyPainSessionReanchor` re-anchors sentinel rows to the verified session during `runPainEvidenceRecovery` (the single recovery authority — CLI and worker patrol both ride it, zero divergence);
- **never overwrites real capture provenance**: the sentinel-only predicate is restated inside the UPDATE itself (the classifier is advisory, the SQL is the invariant), and a real divergent session surfaces as `conflict_real_session` instead of being replaced;
- audited as `pain_session_reanchor` in `recovery_actions.jsonl`; idempotent; **independent of the diagnosis reopen discipline** — the re-anchor changes nothing diagnosis consumes, so it never justifies a reopen on its own (incident 2026-12-07 discipline preserved);
- `classifyPainEvidenceCompleteness` gains `incomplete_sentinel_capture_rows`: sentinel rows are a recoverable incompleteness even when payload binding and turn evidence are complete — otherwise the patrol classifies such pains `complete` and skips them forever (the convergence hole). Gated on `correlation.status === 'ok'` so uncorrelatable pains never burn retry budget toward a wrong terminal verdict;
- CLI `pd pain recover-evidence` passes the outcome through in `--json` and names re-anchor/conflict in the human preview.

After merge + release + workspace upgrade, production convergence is automatic: the next patrol cycle classifies the affected pain incomplete, runs recovery (evidence already complete → zero reopen), re-anchors the rows, and the parked artificer becomes evidence-attachable.

#### Test plan

- [x] Unit: classify (reanchorable / already_anchored / conflict / row-not-found / mixed rows), apply idempotency, **mutation-proof SQL-guard bypass** (direct call on a real-session row updates 0 rows)
- [x] Unit: classifier fires `incomplete_sentinel_capture_rows` for payload-bound but sentinel-rowed pains, clears after re-anchoring, and does NOT fire when correlation is absent
- [x] Integration through the real runner: sentinel row re-anchored end-to-end, audit ledger entry present, zero-change rerun neither reopens nor rewrites — **mutation-proven red when the wiring is disabled**
- [x] `host-runtime` full suite green; `openclaw-plugin` worker suite (21/21) green; eslint clean; all 11 workspaces build
- [ ] CI

#### Error Experience / Task Risk Contract

- `npm run error:context` (plan + diff modes): EP-03 HIGH, EP-04 HIGH, EP-02 MEDIUM reviewed. EP-03: re-anchor outcome is a typed field surfaced on the success path (ERR-204 compliant — conflict/write-failure never fold into `recovered`); catches degrade to honest typed statuses in module style. EP-04: the command's parser behavior is unchanged (output-field passthrough only); the command has no pre-existing parser-level suite — disclosed, not expanded here (P3). EP-02: production-wiring integration test through the real runner included; cross-package consumer (worker patrol) exercised by its own suite.

#### Disclosed residuals

- Why the pain went unbound at submit time on 2026-12-06 (missing claim vs failed verification) is a separate upstream question — possibly an agent-guidance gap on `pd_submit_pain`; recommend a follow-up issue rather than widening this PR.
- Pains recovered before this fix keep sentinel rows until their next patrol pass — convergence is automatic via the new classifier branch (this is the intended design, documented in code comments).

Generated with [Devin](https://devin.ai)
