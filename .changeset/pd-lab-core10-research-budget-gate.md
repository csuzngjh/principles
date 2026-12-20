---
'@principles/core': minor
---

Add the PD-Lab CORE-10 research request-budget ledger engine and research send gate to `@principles/core/runtime` (registered io-seam `pd-lab-request-budget`): `createRequestBudget` (atomic attempt claims with role sub-limits, one-shot settle with unknown/failed/unknown keeping durable reservations, emergency stop marker), `createResearchSendGateFetch` (fresh stop/revocation re-read before every send, https-only endpoint pinning, redirect refusal), plus fetch threading through the L2 agent-loop adapter config and the pi-ai connection probe so a controlled research child can route sends through the gate.
