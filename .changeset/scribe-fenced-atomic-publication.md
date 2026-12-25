---
"@principles/core": patch
---

Keep Scribe principle publication and terminal task/run success in the existing fenced SQLite transaction, so an expired worker cannot replace the successful retry's principle artifact or overwrite its run output.
