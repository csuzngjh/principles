import { describeGovernedCorrectionWorker } from '../../../tests/helpers/governed-correction-worker-fixture.js';
import { readWorkbuddyWorkerLiveness, runWorkbuddyWorkspaceWorkerCycle } from '../src/worker/workspace-worker.js';

describeGovernedCorrectionWorker('workbuddy', runWorkbuddyWorkspaceWorkerCycle, readWorkbuddyWorkerLiveness);
