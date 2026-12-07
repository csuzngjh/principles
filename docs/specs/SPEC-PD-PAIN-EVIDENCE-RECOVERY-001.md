# SPEC-PD-PAIN-EVIDENCE-RECOVERY-001 — Pain Evidence Recovery from Host Transcript

Status: DRAFT v0.1 (2026-12-07)
Owner directive: 2026-12-07 — "继续把这些过度拦截的东西拆了，把对痛苦信号创建有帮助的功能真实升级成正式功能"

## 1. Problem

Real-world evidence chain failure, fully diagnosed on pain `mcp_1796555542533_9c43734f`:

1. The capture machinery wrote content-free skeleton rows because consent never existed (fixed in PR #2954 for future captures — but historical incidents stay empty).
2. The existing target-turn reconcile patrol (`reconcileWaitingTargetEvidenceTasks`) only sees `waiting_for_target_evidence` tasks — a pain whose **binding** itself failed never enters the waiting set. It is invisible to every recovery mechanism.
3. The design rule "no recovery is EVER attempted from session stores" (SPEC TD §1.3) makes the host's own transcript — the one place where the complete contemporaneous record survives — architecturally unreachable.

Verified facts on the real incident (2026-12-06, session `548bde9a-…`):

- PD's own `tool_calls` rows carry the **full binding identity** (session_id, turn_id, tool_use_id) of the `pd_submit_pain` call — tool metadata is not consent-gated, so binding evidence is already first-party.
- The host transcript (`openclaw-agent.sqlite`, table `transcript_events`, 517 events for the session) holds every user/assistant message verbatim — including the Owner's original task (seq 8), the Owner's presses (seq 90/93), the Owner's frustration at pain creation (seq 107), and the assistant's completion claims.
- Most of that content was **visible to the agent at decision time** — it is `visible_at_decision_time` evidence, the strongest class for judging deviation.

## 2. Design decisions (Owner-level rationale)

**D1 — Host transcript becomes a legitimate evidence source, bounded and consent-gated.**
The §1.3 absolute prohibition is reversed as deliberate posture change under the zero-config authorization model (SPEC-PD-ZERO-CONFIG-LEARNING-001): the Owner's consent to learn from conversations covers reading the Owner's own host record of those same conversations. Constraints that preserve the original rule's intent:

- read-only, single session scope, correlated to a specific pain — never a bulk scan;
- requires CURRENT granted consent for that host (fail-closed, re-read at execution time);
- every recovered item carries provenance: host db path hash, session, seq, extraction timestamp;
- bounded (rows/bytes) exactly like live capture.

**D2 — Recovered content backfills PD's trajectory.db; skeleton rows are completed, not rewritten.**
The empty `user_turns` rows ARE those turns — created by live capture, censored at write time. Filling their empty text fields is completing the capture, not falsifying history. `assistant_turns` rows that never existed are inserted fresh. Epistemic honesty is preserved because `visible_at_decision_time` classifies the agent's information at decision time, not PD's copy time; the forensic fact of when PD recovered it is recorded in the audit ledger (`.state/recovery_actions.jsonl` family), one entry per filled row with source provenance and content hash. Skeleton rows with existing non-empty text are NEVER touched.

**D3 — Binding recovery correlates from PD's own tool_calls first; host transcript only for content.**
The `pd_submit_pain` tool_call rows carry session_id/turn_id/tool_use_id. Correlating the pain to its submission row is first-party evidence — no host transcript needed for identity.

**D4 — One CLI command, manual and confirmed; no automatic retroactive scanning.**
`pd pain recover-evidence --pain-id X [--dry-run] --confirm` — dry-run is the zero-mutation default preview (cli-4), --confirm executes (cli-5: refused runs mutate nothing). Automatic worker-side retroactive scanning is a deliberate follow-up exclusion: it is heavier, riskier, and the manual command already closes the validated need.

**D5 — Reuse the CR-06 reopen authority; no new reopen path.**
After backfill, the command reopens the diagnosis family through the SAME `reopenDiagnosticianFamilyAtomic` used by owner-statement recovery, then runs the diagnosis. Recovered evidence flows through the standard assembly (trajectory_reader → conversationWindow) because it now physically exists in the standard store — zero new wiring in diagnosis assembly.

## 3. Scope

In scope (OpenClaw host only — the validated incident path):

- `openclaw-transcript-reader` in host-runtime: read-only session extraction from the agent sqlite (plain + zstd-compressed `event_zstd` rows), schema-defensive (rc-1/2/3), bounded.
- Binding correlation + backfill writer + audit entries in host-runtime.
- `pd pain recover-evidence` CLI command in pd-cli.
- Reopen + diagnosis run integration.

Out of scope (recorded follow-ups):

- codex/workbuddy transcript recovery (different transcript formats; same design applies when needed);
- automatic worker retroactive scanning;
- owner-admit governance path (separate admission-authority question);
- the `pd pain retry --force` dead-end error message (separate UX bug, small fix).

## 4. Failure contract (EP-03/EP-04)

- Every refusal carries structured reason + nextAction: consent missing/revoked, host db absent/unreadable, session not found, no correlated submission row, malformed events.
- Never throws into the host; cli-2 exit stops; cli-1 single JSON result; cli-5 zero mutation without --confirm.
- Partial backfill is reported as partial with per-row witnesses — never as complete.
- Reader handles both plain `event_json` and zstd `event_zstd`; a row that fails decode is skipped with a bounded warning count, never fatal, never silent.

## 5. Verification plan

- Unit: transcript reader (plain+zstd fixture dbs), binding correlation, backfill writer idempotency (second run fills nothing), skeleton-preservation invariant.
- CLI: real Commander parser tests, dry-run zero-mutation proof, --confirm mutation proof, refusal matrix.
- Integration: fixture workspace with skeleton rows + fixture host transcript → recover → evidence present in store → audit rows written.
- Real-world validation: pain `mcp_1796555542533_9c43734f` in the Owner's production workspace — recover, re-run diagnosis, observe evidence-backed admission outcome.

---

## Owner direction addendum (2026-12-07, confirmed verbatim)

1. **CLI commands are for host agents, never for users.** Users will not run CLI and most will never open the PD console. Everything here must become automatic backend behavior: the worker must detect evidence-incomplete pains and execute this recovery autonomously; capture failure must become a first-class tracked event at write time with automatic recovery pursuit; a pain must never rest in a terminal "needs evidence" state — automatic pursuit is the only acceptable steady state.
2. Pain-capture completeness is existential: incomplete capture is source contamination for the entire pipeline (diagnosis → principles → RuleCode). It is treated as a system incident, not routine degradation.
3. The manual `pd pain recover-evidence` command delivered in this spec is the host-agent/operator fallback, not the primary path. The primary path is worker-automatic.

Implementation order confirmed by Owner: (1) worker-automatic recovery patrol; (2) capture-failure immediate tracking + self-healing; (3) no-pain-ever-suspended invariant.
