---
"@principles/core": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Keep every Owner-approved prompt revision bound to the version it replaces, whichever producer created the approval target: a replacement now refuses with `prompt_replacement_reviewed_base_changed` when the live version was itself put in place by a replacement and the approved artifact's lineage does not reference it. Retrying an older decision can therefore no longer retire a newer explicitly approved version. Sibling replacements over a plain (never-replaced) live base keep their established same-principle contract, and a failed record commit now reports the persisted guard reason instead of an opaque failure.
