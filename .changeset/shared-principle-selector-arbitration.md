---
"@principles/host-runtime": patch
---

Choose a single principle selection strategy for each prompt build, avoid running native-gap scoring alongside a configured session scorer, and use the shared implicit symbolic default for WorkBuddy. Reuse shared symbolic relevance admission for actionable small-corpus turns rather than injecting unrelated directives solely because they fit. Preserve Native fallback when the host lacks a trustworthy instruction or an unbound short input cannot establish relevance.
