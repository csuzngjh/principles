---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Fix the Console approval reading entries (Today, the compact reader, the full workbench): a sentence that merely mentions a technical identifier is no longer hidden, the original text is always expandable, and an approval that cannot be adopted says why and where to go next.

Add the Owner approval brief behind the `owner_brief_generation` flag (default off, Console settings switch): each pending approval can show a plain-language brief of what happened, what the assistant will do, what adoption means and the risks, with every line resting on the original sentence it cites. The brief is bound to the exact approval revision, is revalidated against current material on every read, is replaced by excerpts when generation fails or the material changes, and is withdrawn when its source is revoked. Adopting or declining records which brief version was shown; a failure to record that is reported, never silent.
