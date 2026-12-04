---
"create-principles-disciple": patch
---

Make the Windows legacy-worker process scan tolerant of short-lived node processes that exit during enumeration. The scan now distinguishes proven-exited empty-command rows from live processes whose command line is genuinely unreadable; the latter remain fail-closed, preserving the Service Host ownership safety gate.
