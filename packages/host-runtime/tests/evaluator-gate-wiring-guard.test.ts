// Still-unique production assembly guards. Executor and CLI runtime suites cover gate propagation.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const CYCLE_SRC = fileURLToPath(new URL('../src/internalization-consumer-cycle.ts', import.meta.url));
// PRI-1301: 六种 Peer Runner 的构造本体 (共享单步执行器) 已独立成模块 —
// executor 侧断言 (构造/gateDeps 透传/治理注入) 读本模块; cycle 侧断言
// (输入装配/emitter 选择) 仍读 consumer cycle。
const EXECUTOR_SRC = fileURLToPath(new URL('../src/internalization-task-executor.ts', import.meta.url));
const RUN_ONCE_SRC = fileURLToPath(new URL('../../pd-cli/src/commands/runtime-internalization-run-once.ts', import.meta.url));
const CODEX_WORKER_SRC = fileURLToPath(new URL('../../codex-adapter/src/worker/workspace-worker.ts', import.meta.url));

function readSrc(p: string): string {
  return fs.readFileSync(p, 'utf8');
}

/** consumer cycle 的 evaluator 输入装配切片 (gateDeps/emitter 在此装配)。 */
function cycleEvaluatorInput(): string {
  const source = readSrc(CYCLE_SRC);
  const anchor = source.indexOf('repairDeps: createEvaluatorRepairDeps(workspaceDir');
  if (anchor < 0) return '';
  const start = source.lastIndexOf("case 'evaluator':", anchor);
  const end = source.indexOf("case '", anchor);
  if (start < 0 || end < 0) return '';
  return source.slice(start, end);
}

describe('PRI-634 A1 evaluator gateDeps wiring guard (shared cycle construction site)', () => {
  it('Guard A: shared cycle evaluator 输入注入 gateDeps: createProductionGateDeps(...)', () => {
    // PRI-634-F: the call now carries replay-parity options (toolSemantics
    // when the host declared them + the workspace root for path
    // normalization). The guarded invariant is the WIRING itself — the
    // canonical production gateDeps must be constructed at the cycle site
    // (PRI-1293 Phase 2B 收编后: 构造仍在 cycle, 注入经执行器透传)。
    expect(cycleEvaluatorInput()).toContain('gateDeps: createProductionGateDeps(');
  });

  it('AC-2: Codex worker 也不得另建 EvaluatorRunner（gate wiring 由 shared cycle 统一提供）', () => {
    const worker = readSrc(CODEX_WORKER_SRC);
    expect(worker).not.toContain('new EvaluatorRunner');
    expect(worker).toContain('runInternalizationConsumerCycle');
  });

  it('shared cycle evaluator 输入的事件走 workspace-scoped emitter 而非全局 storeEmitter', () => {
    // PRI-795 review P1: the emitter was renamed evaluatorEmitter →
    // workspaceEmitter because the ArtificerL2 adapter now shares it.
    expect(cycleEvaluatorInput()).toContain('eventEmitter: workspaceEmitter');
    expect(cycleEvaluatorInput()).not.toContain('eventEmitter: storeEmitter');
  });

  it('WorkspaceTelemetryEmitter 在 per-wake 装配处构造（workspaceDir 在作用域内）且落盘失败走注入回调', () => {
    const source = readSrc(CYCLE_SRC);
    expect(source).toContain('const workspaceEmitter = new WorkspaceTelemetryEmitter(storeEmitter, workspaceDir,');
    expect(source).toContain("'WORKSPACE_TELEMETRY_PERSIST_FAILED'");
  });

  it('Task 21.2 wiring guard: artificer 生产装配必须通过共享执行器接线 policy evidence provider', () => {
    // SPEC-PD-RULE-POLICY-001 21.2: the ArtificerL2Adapter generation assembly
    // is deleted; policy evidence is the single generation contract. The
    // durable invariant this guard now protects: the shared executor wires the
    // trajectory-backed evidence provider into EVERY production ArtificerRunner
    // construction — removing it makes generation fail loud, so this guard is
    // the drift tripwire against silent rewiring to a second path.
    const executor = readSrc(EXECUTOR_SRC);
    expect(executor).toContain('policyEvidence: createRulePolicyGenerationEvidenceProvider(');
    expect(executor).not.toContain('ArtificerL2Adapter');
    // The deleted free-code assembly must never reappear in the consumer cycle.
    expect(readSrc(CYCLE_SRC)).not.toContain('ArtificerL2Adapter');
  });
});

describe('PRI-708 rollout revision routing wiring guard', () => {
  /**
   * cycle 的 rollout 输入装配切片：PRI-1301 后执行器迁出, cycle 内只剩
   * dispatch 装配一处 `case 'rollout_reviewer':` — lastIndexOf 锚定它。
   */
  function cycleRolloutCase(): string {
    const source = readSrc(CYCLE_SRC);
    const start = source.lastIndexOf("case 'rollout_reviewer':");
    const end = source.indexOf('default:', start + "case 'rollout_reviewer':".length);
    if (start < 0 || end < 0) return '';
    return source.slice(start, end);
  }

  /** run-once 的 rollout 分支切片 (Phase 2B 收编后为 switch case 形态)。 */
  function runOnceRolloutBranch(): string {
    const source = readSrc(RUN_ONCE_SRC);
    // 注意: buildTestDoubleAdapter 内也有 `runnerKind === 'rollout_reviewer'`
    // （test-double payload 分支），必须锚定 dispatch switch 的 case 形态。
    const anchor = "case 'rollout_reviewer': {";
    const start = source.indexOf(anchor);
    const end = source.indexOf('default:', start);
    if (start < 0 || end < 0) return '';
    return source.slice(start, end);
  }

  it('Guard R1: shared cycle rollout 输入注入 canonical createRolloutGovernanceDeps（生产构造点）', () => {
    const slice = cycleRolloutCase();
    expect(slice).toContain('governanceDeps: createRolloutGovernanceDeps(workspaceDir, orchestrator');
    // 构造本体在共享执行器模块 (PRI-1301 独立模块)。
    expect(readSrc(EXECUTOR_SRC)).toContain('new RolloutReviewerRunner');
  });

  it('Guard R2: run-once rollout 分支从同一 canonical 工厂接线治理 deps，不得内联第二套 reopen', () => {
    // PRI-708 关闭的漂移正是「run-once 缺这根接线」——未来任何回退（删装配
    // 行 / 手写 inline reopen 回调）都会让 needs_revision 重新落 recovery-only
    // NHR。此 guard 与 parity 测试共同守住「多入口同语义」。
    const slice = runOnceRolloutBranch();
    expect(slice).toContain('createRolloutGovernanceDeps(');
    expect(slice).toContain('governanceDeps');
    // canonical 工厂委托 orchestrator.reopenTaskForRevision —— run-once 侧
    // 出现直接调用 = 第二套实现（漂移复发信号）。
    expect(slice).not.toContain('reopenTaskForRevision(');
    // 执行器把工厂产物的 reopenRevisionTarget 注入 RolloutReviewerRunner。
    expect(readSrc(EXECUTOR_SRC)).toContain('reopenRevisionTarget: input.governanceDeps.reopenRevisionTarget');
  });
});
