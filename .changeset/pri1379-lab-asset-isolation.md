---
"@principles/core": major
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Narrow the product `./runtime` export surface (PRI-1379, docs/architecture/PD-complexity-reduction-audit.md T5/C6): 40 lab-only symbols (synthetic baseline, proven-channel baseline, pain-flood simulation contracts) are removed from the `@principles/core/runtime` barrel. 31 of them are re-exposed through the new narrow `@principles/core/runtime/lab` subpath consumed by the pd-cli lab commands and their runner services; 9 symbols with zero production consumers are removed without re-export. `MVP_CHANNELS` stays on `./runtime` because pd-console production code (ApprovalsConsoleModel, approvals routes) consumes it. In-repo consumers are repointed in the same change; see the PRI-1379 records in export-admissions.json. pd-cli (import repoint only, CLI behavior unchanged) and the bundling installer are declared patch per the release-intent guard (N-3 / C4).
