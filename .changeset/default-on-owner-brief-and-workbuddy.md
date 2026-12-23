---
"@principles/core": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Enable `owner_brief_generation` and `host.workbuddy` feature flags by default while keeping both quiet and explicitly disableable via `.pd/config.yaml`.

Aligns the installer's read-only `pd setup status` governance projection with the runtime's effective-flag resolution: an absent or malformed `host.workbuddy` key now falls to the registry default (ON), so status no longer reports OFF (or an enable hint) for a config the runtime already treats as ON; an explicit `enabled: false` opt-out is still reported as OFF. `pd health --host workbuddy` relabels the now-unreachable `DEFAULT_OFF` state (the state string itself is unchanged for JSON-contract stability). `@principles/pd-console` also changed in this PR, but it is a private package and therefore not changesets-managed.
