---

---

Explicitly no release needed: the pd-console and host-runtime/pd-cli/openclaw-plugin changes in this PR are test-only fixture repairs (SPEC-PD-FORMAL-VERIFICATION-002 blast radius) — no shipped behavior in those packages changes. The production behavioral surface is entirely in @principles/core, which the enforcement changeset already declares.
