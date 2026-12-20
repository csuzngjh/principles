---
"@principles/host-runtime": patch
---

Internal refactor (PRI-1359): split `governance-signal-admission.ts` into cohesive, strictly acyclic modules (`governance-admission-storage`, `shared-correction-keyword-store`, `governance-ingress-facts`, `governance-continuation`) behind a verbatim re-export facade with no public API changes. Also fixes one latent continuation bug: a `recordPain` result with `status: 'skipped'` no longer writes a dangling `diagnostician_task_id` onto the admission marker; the caller receives `{ ok: false, reason: 'task_submit_skipped:…' }` and reconciliation retries later.
