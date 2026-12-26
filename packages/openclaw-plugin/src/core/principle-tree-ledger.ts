/** Shared SQLite principle ledger API. */
export {
  // Types
  type Principle,
  type Rule,
  type Implementation,
  type PrincipleValueMetrics,
  type LedgerPrinciple,
  type LedgerRule,
  type LedgerTreeStore,
  type LegacyPrincipleTrainingState,
  type LegacyPrincipleTrainingStore,
  type HybridLedgerStore,
  type ImplementationLifecycleState,
  type PrincipleSubtree,
  // Constants
  TREE_NAMESPACE,
  // Lock
  LockAcquisitionError,
  // I/O + mutators
  loadLedger,
  addPrincipleToLedger,
  updatePrinciple,
  getPrincipleSubtree,
  updatePrincipleValueMetrics,
} from '@principles/core/principle-tree-ledger';
