---
"principles-disciple": patch
"create-principles-disciple": patch
---

Eliminate hot-path duplicate locking, duplicate prompt-hook work, and unnecessary synchronous Stage-2 context reads in `@principles/openclaw-plugin` (W2-2). Skip duplicate `recordSession`, `resolveSessionCorrectionAnchor`, `isConversationCaptureAuthorized`, and `resolveCurrentUserMessage` in `handleBeforePromptBuild` when `prepareOpenClawPromptRound` actually invoked `detectSync()`, while preserving session recording on early-return turns. Switch `TrajectoryDatabase.recordToolCall` and `recordPainEvent` to `upsertSessionUnlocked` inside a single `withWrite` lock and move schema convergence off the per-call hot path. Skip `buildStage2Context` synchronously when no LLM call will run and the candidate will not be queued for batch confirmation.
