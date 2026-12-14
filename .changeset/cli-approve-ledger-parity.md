---
"@principles/pd-cli": patch
"create-principles-disciple": patch
---
`pd activation approve` now upgrades the ledger principle behind the approved artifact to `active`, the same post-activation step the Console approve entry performs. Before, a CLI approval left `principle_training_state.json` at `candidate` while `activations` said live; a retry on an already-approved activation repairs such a ledger.
