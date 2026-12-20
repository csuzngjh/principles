---
"@principles/workbuddy-adapter": patch
---

Enable the shared Stage-2 context deferral in the WorkBuddy workspace worker only when conversation ingestion is enabled, so a pending correction waits for transient transcript ordering instead of classifying without context; with ingestion off `source_order` can never arrive, so the worker keeps the previous no-context path (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5 follow-up).
