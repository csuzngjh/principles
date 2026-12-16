---
"@principles/core": major
"principles-disciple": patch
"create-principles-disciple": patch
---

SPEC-PD-FORMAL-VERIFICATION-002 PR D (OD-2-A, PRI-1351): remove six internalization guard functions from the `@principles/core` public runtime surface that the M0 census proved have zero production callers, plus three orphan types consumed only by them. Removed from `./runtime`: `validateTaskTransition`, `decideArtifactRejectionFeedback`, `areDependenciesMet`, `isResultRefImmutable`, `canUpdateLastError`, `recordRejection`, and the types `TransitionValidation`, `RejectionFeedbackResult`, `RejectionFeedbackAction`. These guards were declared-but-never-invoked copies of logic the live write path either inlines with richer semantics (dependency gating inside `validateInternalizationTaskReady`) or no longer needs after the SQLite write-boundary enforcement landed in PR B. No runtime behavior changes: the deleted symbols had no callers by construction, verified by full-tree grep across all packages and by typecheck. `canTransitionTo` is retained as the normal-edge predicate delegating to the census-verified edge table (OD-3).
