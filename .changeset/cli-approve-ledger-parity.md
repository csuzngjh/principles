---
"@principles/core": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---
`pd activation approve` now upgrades the ledger principle behind the approved artifact to `active`, the same post-activation step the Console approve entry performs. Before, a CLI approval left `principle_training_state.json` at `candidate` while `activations` said live; a retry on an already-approved activation repairs such a ledger. A retry only repairs a ledger still waiting for that activation: if the Owner archived or deprecated the principle since, that later decision is kept and reported as a `ledgerWarning` instead of being silently overwritten. The ledger's `updatePrinciple` gained an optional `onlyFromStatus` precondition that is evaluated inside the single-writer lock, and the ledger adapter exposes it as `completeActivation`.
