---
'@principles/pd-cli': patch
---

PRI-1325: harden the Windows Service Host scheduler run-once lifecycle. Windows scheduler registrations now use an explicit quiet batch mode that does not depend on interactive-console stdout, exits deterministically after the managed run has settled, and can refresh exact pre-quiet PD registrations without weakening foreign-task protection. Early lock-acquisition refusals now persist structured reason/nextAction diagnostics to run-once-status.json when the status location is writable, without fabricating discovery or execution evidence.
