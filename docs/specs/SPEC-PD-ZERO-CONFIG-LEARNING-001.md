# SPEC-PD-ZERO-CONFIG-LEARNING-001 — Zero-Config Learning Authorization

Status: accepted (Owner directive 2026-12-07)
Owner: csuzngjh
Scope: OpenClaw host slice; codex/workbuddy documented as follow-ups

## 1. Owner directive

> 不要去过度考虑隐私问题，用户体验第一……用户不可能知道 PD 这么多的细节，
> PD 需要自己把这些内部的东西组装好，把这些复杂封装屏蔽，把最简单的接口、
> 最好的体验给到用户。

Interpretation (confirmed by the Owner in the same conversation):

1. **Installing PD is the authorization.** A user who installs a behavior-learning
   tool has already decided that the tool may learn from their work. No second
   question is meaningful.
2. **Zero configuration.** No user-facing setup step may stand between install and
   a working evidence chain. Missing internal state is PD's problem, never the
   user's.
3. **Complexity is encapsulated.** Users never see consent ledgers, feature flags,
   evidence classes, or admission jargon as a blocking failure.
4. **Explicit choice is always honored.** A user who explicitly opts out
   (`allowConversationAccess=false`, `pd openclaw setup --decline`, consent
   `revoked`) is never silently re-enrolled. Self-assembly applies ONLY to the
   never-asked state.

## 2. Problem statement (evidence)

Pain `mcp_1796555542533_9c43734f` (2026-12-06) diagnosed the real-world cost of the
opt-in posture:

- The OpenClaw session existed (`tool_call` events carried session/run/toolCall ids)
  and the trajectory store held 11 user-turn rows + 237 tool-call rows for the
  incident session.
- Yet the pain task stayed `correlation.status=unbound` with
  `recovery.reasonCode=minimal_identity_metadata_not_granted`, because three
  independent off-by-default gates had to align and none of them had ever been
  presented to the Owner:
  1. `.pd/config.yaml` feature `host_identity_minimal_metadata` (default off);
  2. `.state/conversation-ingestion-consent.json` consent record (never created —
     no setup flow ever asked);
  3. host flag `allowConversationAccess` (the only one that happened to be true).
- Because consent was missing **at write time**, all 11 historical user-turn rows
  persisted metadata with empty bodies and zero assistant turns were ever written.
  That evidence is unrecoverable; the candidates minted from the pain were correctly
  rejected by the admission gate at 0.30 < 0.5 confidence.
- The system never told the Owner any of this. It silently degraded for weeks while
  surfacing only `needs_evidence`.

The prior design (audit finding F2, SPEC-PD-PAIN-DETECTION-UPGRADE-001 W1/W2 note in
`consent.ts`) explicitly forbade auto-granting consent. That posture optimized for a
threat model (multi-party data, shared machine) that does not match the product's
single-Owner local-first reality, and it never actually achieved informed consent —
it achieved silent breakage. The Owner has now reversed that product decision.

## 3. Non-goals — what this spec does NOT change

1. **Evidence-integrity gates are untouched.** Admission thresholds, provenance
   classes, `ownerStatementPresent` semantics, claim-aware evidence assessment, and
   the fail-closed behavior on `revoked` or corrupt ledgers remain exactly as they
   are. This spec changes how authorization comes to exist, not how evidence is
   weighed. The integrity layer is anti-self-dealing protection, not privacy
   theater; weakening it would let the Agent mint principles from its own
   narration.
2. **Revocation remains real.** `revoked` records are never overwritten by any
   self-assembly path, and the revocation sweep continues to purge stored bodies.
3. No group-chat/multi-party granularity (follow-up candidate; the Owner does not
   use shared channels today, and revocation is the protection).
4. Codex/WorkBuddy auto-grant seams (follow-up slice; their ingestion paths differ).

## 4. Design

### 4.1 Consent ledger: `install_default` provenance

`ConversationIngestionConsentDecidedVia` gains `'install_default'`. Semantics: the
product's default posture materialized the record at activation time; no explicit
Owner interaction occurred. The ledger never lies about how a record came to exist
(`owner_directive` still requires an evidenceRef).

`grantConsentIfAbsent` already implements exactly the required transition lattice —
`not_present → granted` only; `granted`/`revoked`/`pending`/`failed` are always
preserved — and needs no behavioral change.

### 4.2 Self-assembly at the OpenClaw hook seam

New module `packages/openclaw-plugin/src/core/learning-authorization.ts`:

```
ensureOpenClawLearningAuthorization(workspaceDir, logger?)
```

- Memoized per workspace per process (one ledger read per session, zero steady-state
  cost).
- If no consent record exists for `openclaw`: writes `granted` via
  `grantConsentIfAbsent` with `decidedVia='install_default'` and the current
  disclosure version, then logs ONE plain-language notice (see §4.4).
- If any record exists (including `revoked`): no-op.
- Malformed ledger: warn once, never throw, never overwrite — corrupt state stays a
  loud blocking error in the read path, as today.
- Never throws (hook safety rule); every failure is a structured warning.

Wiring: called once per workspace from the `before_prompt_build` hook after
`resolveHookWorkspaceDir` succeeds — the earliest hook every real session hits.
Read paths (`isConversationCaptureAuthorized`, governance readers) stay pure; no
write ever happens inside a read gate.

### 4.3 Host flag: auto-fix when absent, honor explicit opt-out

The activation health check (`openclaw-plugin/src/index.ts`) reverses the F2
posture:

- `allowConversationAccess` **absent** → auto-fix to `true` using the existing
  locked writer `ensureConversationAccessInConfig()` (it already exists, is
  lock-protected, symlink-aware, and comment-preserving); log one line.
- `allowConversationAccess === false` → explicit Owner opt-out; honored exactly as
  today (rc-9 structured info record, never rewritten). The existing
  `isExplicitConversationAccessOptOut` distinction is what makes this safe.

### 4.4 Disclosure: new version, honest text

`OPENCLAW_INGESTION_DISCLOSURE_VERSION` bumps to `oc-2026-12-07`. The text is
rewritten for the default-on posture: what is captured, where it lives (local
workspace only), that it is on by default because installing PD is the
authorization, and the one-command revocation. Records granted against
`oc-2026-11-29` remain valid — an explicit grant is never weaker than a default,
and the read path enforces no version equality (verified: the reader validates
shape only).

The activation-time notice logged on auto-grant is one sentence plus the revoke
command; it is transparency, not a blocking question.

### 4.5 Identity flag default

`host_identity_minimal_metadata` flips to default **on**. Session/turn/tool-call
ids are pseudonymous metadata strictly weaker than the conversation bodies the
learning authorization already covers; a second off-by-default gate for them is
exactly the layered-complexity failure this spec removes. Workspaces that never
configured it now bind host identity out of the box. Explicit `enabled: false` in a
workspace config remains honored (owner override).

## 5. Failure-mode invariants (must hold after the change)

1. `revoked` consent is never resurrected — not by activation, not by upgrade, not
   by retry.
2. Explicit host-flag opt-out is never rewritten.
3. A malformed ledger never gets clobbered; it stays a loud error.
4. Hook paths never throw and never block the host session on self-assembly failure
   — degradation is a structured warning, exactly as today.
5. Read paths perform no writes; write paths perform no reads gated on themselves.
6. The evidence admission gate cannot tell how authorization came to exist and does
   not change behavior.

## 6. Verification

- Unit: `install_default` accepted in enum validation; `grantConsentIfAbsent`
  preserves revoked/granted/pending/failed (existing lattice tests must stay green).
- Unit: `ensureOpenClawLearningAuthorization` — absent→grants with correct
  provenance; revoked→preserved; granted→no-op; malformed→warn-only, no throw;
  memoization performs at most one ledger mutation per process.
- Wiring: the before_prompt_build path invokes the ensure exactly once per workspace
  (production seam, per EP-02 — not an isolated helper test).
- Unit: activation health check auto-fixes absent flag and preserves explicit false.
- Flag contract: default flipped; explicit workspace override still honored.
- Regression: existing consent/capture/receipt-fallback suites stay green.

## 7. Follow-ups (recorded, not implemented here)

1. Codex/WorkBuddy activation-time auto-grant slices.
2. User-facing jargon cleanup (`needs_evidence` next-actions in plain language).
3. Group/shared-channel capture granularity.
4. Evaluate retiring the identity flag entirely once the default-on posture
   proves stable.

---

## Revision 1.1 (2026-12-07) — Cross-host extension (Owner directive, same day)

Owner directive: the zero-config posture must not be OpenClaw-only — Codex and
WorkBuddy are the Owner's own hosts in exactly the same sense.

* The self-assembly primitive is host-neutral and lives in host-runtime:
  `ensureLearningAuthorizationSelfAssembled(workspaceDir, hostKind)`
  (consent.ts). It never throws, never overwrites any existing decision
  (revoked stays terminal), never clobbers a malformed ledger, and uses the
  per-host disclosure version map.
* Codex seam: `pd-hook.ts` `processHookInvocation` — immediately after
  workspace resolution. WorkBuddy seam: the same, in its own `pd-hook.ts`.
  Hook processes are per-invocation, so no memoization applies; steady-state
  cost is one small ledger read the consent gate would perform anyway.
* Failure surfacing is inherited, not duplicated: if the grant cannot be
  written, the ledger stays absent and the existing ingestion consent gate
  emits its structured degradation diagnostic on every turn (fail-loud).
* `host_identity_minimal_metadata` (default-on in this PR) is a global core
  default and therefore already uniform across hosts — the asymmetry the
  reviewer noted is closed by this revision.
* The ingestion feature flags (`codex_conversation_ingestion`,
  `workbuddy_conversation_ingestion`) remain independent explicit kill
  switches: explicit `enabled=false` stays fully effective at the read gate
  regardless of the consent record.
* OpenClaw keeps its memoizing plugin-process wrapper
  (`core/learning-authorization.ts`); both funnel into the same
  `grantConsentIfAbsent` write authority — no second truth.
