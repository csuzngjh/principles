import { describeGovernedCorrectionWorker } from '../../../../tests/helpers/governed-correction-worker-fixture.js';
import { readCodexWorkerLiveness, runCodexWorkspaceWorkerCycle } from '../../src/worker/workspace-worker.js';

describeGovernedCorrectionWorker('codex', runCodexWorkspaceWorkerCycle, readCodexWorkerLiveness);
