---
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Pain evidence recovery: pains detected by the host hook or approved from the Pain Inbox (no `submit_pain` tool row) were refused on their first patrol attempt and parked unrecoverable. They now recover through the session PD's own capture bound them to; transcript reading admits every Owner turn of a long session; backfill recovers an Owner turn missed in the middle of a session and a message the host recorded twice; assistant chunks already contained in a captured reply are no longer re-inserted as new evidence (which re-opened completed diagnosis families). `pd pain recover-evidence` and the worker event report the recovered Owner turns.

Review hardening of the same paths: a long captured message is matched by its full text (the reader returns every message live capture could have inlined uncut) and is no longer re-inserted as a copy; an assistant chunk counts as present only inside the reply of its own host run, so an independent reply — a later one, or one that merely repeats earlier text — keeps its own row and point in time; session turn lists present a recovered mid-session turn in event order; an unreadable store is retried on the next patrol cycle instead of being parked as a permanent verdict; and recovery no longer writes evidence behind a running diagnosis — it is deferred to the next cycle, and when a diagnosis wins the race for the family after evidence landed, a durable reopen request makes the next patrol cycle re-open the family over the recovered evidence. The patrol serves pending requests before every other pain, and recovery honors such a request before it resolves the session binding — a binding that has become unreadable on a later cycle no longer ends the request unfulfilled, and a request whose family is still in flight waits instead of being refused.
