---
"@principles/core": patch
"@principles/host-runtime": patch
"create-principles-disciple": patch
---

Retention cleanup no longer deletes the decisions of a still-active shadow activation, which used to leave a rule stuck at `policy_shadow_aggregate_only` and unable to be promoted; the purge result and the trajectory-retention report now state how many expired decisions were kept for that reason. The Activation page offers Restart observation for a shadow whose evidence window can no longer be evaluated; it closes that activation and opens a fresh, digest-bound one, and is accepted only on a shadow activation. Shadow promotion thresholds are lowered to 5 samples / 1 match / 1 neutral control / 4h. Unavailable shadow evidence and pruned history states get plain-language copy.
