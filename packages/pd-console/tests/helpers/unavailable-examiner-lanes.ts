import { vi } from 'vitest';
import * as hostRuntime from '@principles/host-runtime';
import { ActivationsConsoleModel } from '../../src/server/models/ActivationsConsoleModel.js';
import { ReceiptsConsoleModel } from '../../src/server/models/ReceiptsConsoleModel.js';

/** Fault injection at independent evidence-lane boundaries. Each delegate
 * genuinely opens a missing SQLite source; the production route, principle
 * projection, evidence aggregation and freeze logic remain real. No detached
 * production ledger is introduced to simulate the obsolete two-store outage. */
export function useUnavailableExaminerLanes(missingWorkspace:string): () => void {
  const activations = ActivationsConsoleModel.prototype.getActivations;
  const receipts = ReceiptsConsoleModel.prototype.getPrincipleReceipts;
  const audit = ReceiptsConsoleModel.prototype.getEvidenceAudit;
  const injection = hostRuntime.readPromptActivationInjectionStatuses;
  const spies = [
    vi.spyOn(ActivationsConsoleModel.prototype,'getActivations').mockImplementation(function(...args){ return activations.apply(new ActivationsConsoleModel(missingWorkspace),args); }),
    vi.spyOn(ReceiptsConsoleModel.prototype,'getPrincipleReceipts').mockImplementation(function(...args){ return receipts.apply(new ReceiptsConsoleModel(missingWorkspace),args); }),
    vi.spyOn(ReceiptsConsoleModel.prototype,'getEvidenceAudit').mockImplementation(function(...args){ return audit.apply(new ReceiptsConsoleModel(missingWorkspace),args); }),
    vi.spyOn(hostRuntime,'readPromptActivationInjectionStatuses').mockImplementation(opts => injection({...opts,workspaceDir:missingWorkspace})),
  ];
  return ()=>{for(const spy of spies)spy.mockRestore();};
}
