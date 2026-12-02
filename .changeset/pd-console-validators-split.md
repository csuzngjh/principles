---
"create-principles-disciple": patch
---

Split the PD Console runtime validators (`src/ui/utils/validators.ts`, 5,394 lines) into one module per business domain under `src/ui/utils/validators/`, behind a thin re-export barrel. Pure structural change: every validator moved verbatim, no validation rule changed, and consumers keep importing from `utils/validators.js`.
