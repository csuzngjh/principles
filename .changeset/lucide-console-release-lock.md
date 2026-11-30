---
'create-principles-disciple': patch
---

Reconcile the console release lock for the lucide-react dependency bump: the self-contained installer payload now resolves lucide-react 1.84.x (satisfying ^1.82.0) instead of the stale 1.78.0 entry that broke release staging.