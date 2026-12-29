---
"create-principles-disciple": patch
---

@inquirer/prompts major-range bump 8.8.2 -> 10.0.2 in packages/create-principles-disciple (installer runtime dependency for interactive prompts). Verified API-compatible with every installer call site (select/confirm/input): full src and test typechecks pass unchanged against 10.x, so no code edit is required (unlike the tar 7->8 migration in #3356, which needed extractSync). Locks resynced across all tiers: root lock hoisted resolution 10.0.2, installer-nested lock 10.0.2, release-locks components re-resolved by the generator.
