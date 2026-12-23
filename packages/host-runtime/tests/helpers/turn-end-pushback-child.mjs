/**
 * Child helper for the turn-end pushback capacity test. A FIXED script: no code is ever
 * interpolated into it — argv carries data only (governance workspace, project workspace,
 * host session id, session key, run id, admission delay in ms, output directory).
 *
 * One child evaluates ONE turn of the same session against the BUILT turn-end hook
 * (packages/host-runtime/dist). Its runtime admits the pushback after the given delay and
 * settles three seconds later, so no child writes its ledger row while the others are still
 * deciding whether to send.
 *
 * Release gate: the child writes `<outDir>/ready-<runId>` once it is loaded, then waits
 * (a bounded poll on a real condition — never a random sleep) for `<outDir>/go`, so the
 * parent releases every contender together.
 *
 * Output: each enqueue appends a line to `<outDir>/sends.txt`; `<outDir>/result-<runId>.json`
 * holds the hook's verdict once its background work has finished. Exit 0 = verdict written,
 * 1 = the child failed (the error is in `<outDir>/error-<runId>.txt`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';
import { evaluateTurnEndPolicies } from '../../dist/turn-end-policy.js';

const [gov, project, sessionId, sessionKey, runId, admissionDelayArg, outDir] = process.argv.slice(2);

function waitForRelease() {
  fs.writeFileSync(path.join(outDir, `ready-${runId}`), String(process.pid));
  const go = path.join(outDir, 'go');
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(go)) {
    if (Date.now() > deadline) throw new Error(`release timeout waiting for ${go}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}

try {
  waitForRelease();
  const base = Date.UTC(2026, 0, 5, 12, 0, 0);
  const event = {
    success: true,
    runId,
    messages: [
      { role: 'user', content: [{ type: 'text', text: '请写入 deliverable.txt' }], timestamp: base },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'call-write', name: 'exec', arguments: { code: 'return await write({ path: "deliverable.txt", content: "x" });' } }], timestamp: base + 100 },
      { role: 'toolResult', toolCallId: 'call-write', toolName: 'exec', content: [], isError: false, timestamp: base + 1000 },
      { role: 'assistant', content: [{ type: 'text', text: '已完成' }], stopReason: 'stop', timestamp: base + 1100 },
    ],
  };
  const built = buildToolSemanticRegistry();
  if (!built.ok) throw new Error('baseline registry invalid');
  const admissionDelayMs = Number(admissionDelayArg);
  const runtime = {
    captureSessionEventTarget: () => ({ generation: 1 }),
    enqueueSessionEvent: () => {
      fs.appendFileSync(path.join(outDir, 'sends.txt'), `${runId}\n`);
      return {
        accepted: new Promise((resolve) => setTimeout(() => resolve({ ok: true }), admissionDelayMs)),
        settled: new Promise((resolve) => setTimeout(
          () => resolve({ status: 'completed', terminalOutcome: { status: 'ok' }, executionStarted: true }),
          3000,
        )),
      };
    },
  };
  const result = await evaluateTurnEndPolicies({
    workspaceDir: gov,
    projectRoot: project,
    hostKind: 'openclaw',
    hostSessionId: sessionId,
    agentId: 'main',
    sessionKey,
    event,
    toolSemantics: built.registry,
    systemRuntime: runtime,
    now: () => new Date(),
  });
  const pushback = result.pushback;
  await result.background;
  fs.writeFileSync(path.join(outDir, `result-${runId}.json`), JSON.stringify({
    status: result.status,
    reason: result.reason ?? null,
    pushback,
    warnings: result.warnings,
  }));
  process.exit(0);
} catch (error) {
  fs.writeFileSync(path.join(outDir, `error-${runId}.txt`), error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
}
