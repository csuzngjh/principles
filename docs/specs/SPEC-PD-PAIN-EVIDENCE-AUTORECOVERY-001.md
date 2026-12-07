# SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001 — Worker-Automatic Pain Evidence Recovery

Status: DRAFT v0.1 (2026-12-07)
Owner directive (2026-12-07, verbatim): "CLI命令是给宿主的代理使用的，大部分甚至用户不会去打开PD的控制台界面，所有需要尽量自动化在后端完成" / "痛苦信号是整个PD的源头，如果痛苦信号采集不完整导致PD管道的输出质量下降是不接受的" / "不能动不动就挂起工单"
Depends on: SPEC-PD-PAIN-EVIDENCE-RECOVERY-001 (merged, PR #2964 — the recovery machinery this spec automates)

## 1. Problem

PR #2964 proved the recovery machinery end-to-end on the production incident, but it is manual: someone must know the command exists and run it. The Owner's product law says users never do that. Today:

1. **Detection is free but nobody looks.** Evidence incompleteness is already visible in the data: censored skeleton rows (`user_turns.raw_text IS NULL`), missing turns, `session_id='cli'` sentinel bindings on pain events. No component reads these signals.
2. **Pains suspend in silence.** The incident pain sat evidence-incomplete with a dead-end `nextAction` for a day; nothing in the system was pursuing it. "waiting" was a terminal state in practice.
3. **Capture failure is silent at write time.** When capture is blocked, the hook returns quietly — the failure enters no tracked surface, so nothing can ever notice it.

## 2. Design decisions

**D1 — Detection derives from existing data; no new write-path complexity.**
A pain is evidence-incomplete when ANY of: (a) its bound/correlated session has user_turns rows with empty raw_text; (b) the session has FEWER user_turns rows than the host transcript has user messages for the same session (turns never even skeletoned); (c) the pain's binding is absent or the `cli` sentinel while a first-party submit tool_call exists. All three are SQL-detectable from stores PD already owns + the consent-gated host transcript. No capture-path schema change is required for detection.

**D2 — One recovery authority, two callers.**
The orchestration logic inside `pd pain recover-evidence` (correlate → locate → read → backfill → audit → bind → reopen) is extracted into a host-runtime module `runPainEvidenceRecovery(workspaceDir, painId)`. The CLI becomes a thin wrapper; the worker patrol calls the same function. Zero behavior divergence (P4).

**D3 — Worker patrol: bounded, consent-gated, before the existing reconcile stage.**
A new cycle stage `pain_evidence_recovery` runs before PRI-1296's `reconcileWaitingTargetEvidenceTasks`: scan recent pain_events (bounded window, e.g. 30 days), detect incompleteness per D1, recover AT MOST ONE pain per cycle (mirroring the one-diagnosis-per-cycle budget posture — recovery involves host transcript reads and must stay cheap). Consent is re-read per attempt; revoked/absent consent skips silently-by-design (that is the Owner's explicit choice, not a failure). Every attempt — success, skip, refusal — writes a structured worker-cycle witness (EP-03: degradation is never silent).

**D4 — Automatic redrive with zero new wiring.**
Recovery reopens the terminal diagnosis family through the same CR-06 authority (already in the machinery). The cycle's normal diagnosis pick then consumes the reopened family — no scheduler changes, no new trigger path.

**D5 — Never-suspended invariant with honest terminals.**
A pain may rest in exactly three states: (1) actively progressing (diagnosis running/pending); (2) automatically pursued (recovery patrol has it in scope — witness entries prove pursuit); (3) terminally honest: evidence unrecoverable for a STRUCTURED reason (host transcript purged, consent revoked, pre-capture-era pain with no submit row). Terminal-unrecoverable is written into the pain task payload (`evidenceRecovery.unrecoverable` + reason) so the surface never shows a dead-end nextAction again; it is a deliberate end state, not a stalled middle state. Retries are bounded: a pain is re-attempted at most N times (default 3, spacing across cycles) before terminal classification — permanent failure loops are forbidden.

**D6 — Capture-blocked writes become observable.**
The silent early-return in target-turn capture (blocked by consent/identity) emits a bounded system event (`capture_blocked` with structured reason) — one per session per reason, not per turn (no log flooding). Detection stays data-derived (D1); this event exists for observability and owner-facing health surfaces, not as the detection mechanism.

## 3. Scope

In scope:
- extraction of `runPainEvidenceRecovery` into host-runtime; CLI rewired as thin wrapper;
- worker patrol stage in `runOpenClawWorkspaceWorkerCycle` (OpenClaw host; codex/workbuddy follow their transcript-reader availability — currently OpenClaw-only per SPEC-RECOVERY-001);
- never-suspended terminal-state writing + bounded retry budget;
- capture-blocked observability events.

Out of scope (recorded follow-ups):
- owner-admit governance path (admission authority question — separate);
- codex/workbuddy transcript readers;
- proactive surfacing to the Owner through the host conversation (product surface design undecided).

## 4. Failure contract (EP-03/EP-04)

- Patrol never throws into the worker cycle; a recovery failure degrades that pain's attempt, never the cycle.
- Every skip/refusal carries structured reason + witness; partial backfill is partial.
- Retry budget enforced persistedly (not in-memory) — worker restarts cannot reset it.
- No mutation without granted consent, ever; the patrol is fail-closed exactly like the manual command.

## 5. Verification plan

- Unit: detection classifier (three incompleteness classes + complete-negative), retry-budget persistence, terminal-state writing.
- Integration: fixture workspace — censored pain → worker cycle → evidence present + family reopened + next cycle diagnoses it.
- Negative: consent revoked → zero mutation, structured skip witness; transcript missing → terminal-unrecoverable after budget exhaustion.
- Real-world: the production workspace — the patrol must find NOTHING to do for the incident pain (already recovered) and correctly classify any new evidence-incomplete pain.
