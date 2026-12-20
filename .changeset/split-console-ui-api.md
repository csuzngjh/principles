---
"create-principles-disciple": patch
---

Split `pd-console/src/ui/api.ts` (2,791L) into 5 cohesive acyclic modules (`api-client.ts`, `api-receipts-audit.ts`, `api-design-gate.ts`, `api-examiner.ts`, `api-pain-perception.ts`) behind the verbatim `ui/api.ts` facade (PRI-1359 P2-5). Zero public API or behavior changes.
