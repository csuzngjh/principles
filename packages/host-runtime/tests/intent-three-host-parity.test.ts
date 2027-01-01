import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  buildActiveIntentPrompt,
  INTENT_INJECT_MAX_UTF8_BYTES,
  createProductionHostRuntime,
  decideSessionIntentInjection,
  INTENT_INJECT_MAX_CHARS_PER_TURN,
  readIntentInjectionEvidence,
  recordSessionIntentInjected,
  resetHostIntentDocCacheForTest,
  type ActiveIntentPromptResult,
} from '../src/index.js';
import type { HostEventEmitter } from '@principles/core/host';
import { listPendingIntentProposals } from '../src/intent-proposal-capture.js';

const AUTHORED_INTENT_ZH = `# INTENT.md

## 1. Why

保护 Owner 注意力，让每次代理执行都对齐项目真实目标。

## 2. Desired Outcome

三端都能稳定看到同一份项目意图并产生可观测闭环。

## 3. Non-negotiables

禁止静默降级；禁止未授权修改主工作区。

## 4. Stop / Escalation

涉及生产配置或破坏性变更时立刻停下询问 Owner。

## 5. Current Strategic Focus

优先验证三端意图激活与 R5 审计闭环。
`;

function writeConfig(workspaceDir: string, intentEnabled: boolean): void {
  const pdDir = path.join(workspaceDir, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });
  fs.writeFileSync(
    path.join(pdDir, 'config.yaml'),
    yaml.dump({
      version: 1,
      features: {
        prompt: { category: 'core', enabled: true },
        code_tool_hook: { category: 'core', enabled: true },
        defer_archive: { category: 'core', enabled: true },
        intent_engineering: { category: 'quiet', enabled: intentEnabled },
      },
      runtimeProfiles: { 'openclaw.default': { type: 'openclaw', source: 'default' } },
      internalAgents: { defaultRuntime: 'openclaw.default', agents: { diagnostician: { enabled: true } } },
      ui: { diagnostics: { mode: 'simple' } },
    }),
    'utf8',
  );
}

function writeIntent(workspaceDir: string, content: string): void {
  const dir = path.join(workspaceDir, '.principles');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'INTENT.zh-CN.md'), content, 'utf8');
}

describe('INTENT-ACTIVATION-V2 three-host parity & event-level read model', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-intent-parity-'));
    resetHostIntentDocCacheForTest();
  });

  afterEach(() => {
    resetHostIntentDocCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(['absent', 'stale-false', 'malformed'] as const)('dispatches matching intent across three hosts with 0 principles and %s config', async (kind) => {
    if (kind !== 'absent') {
      writeConfig(tmpDir, false);
      if (kind === 'malformed') fs.writeFileSync(path.join(tmpDir, '.pd', 'config.yaml'), 'features: [');
    }
    writeIntent(tmpDir, AUTHORED_INTENT_ZH);

    const emitted: Record<string, unknown>[] = [];
    const emitter: HostEventEmitter = {
      recordRuntimeActivationsInjected: (data) => {
        emitted.push(data as unknown as Record<string, unknown>);
      },
    } as HostEventEmitter;

    let openclawIntent: ActiveIntentPromptResult | undefined;
    let openclawPrincipleContext = '';
    const openclawRt = createProductionHostRuntime({
      hostKind: 'openclaw',
      events: emitter,
      beforePromptBuild: (event, prompt, intent) => {
        openclawPrincipleContext = prompt.additionalContext;
        openclawIntent = intent;
        return { decision: 'allow', source: event.source };
      },
    });
    await openclawRt.dispatch({
      kind: 'before_prompt_build',
      source: 'openclaw',
      context: { workspaceDir: tmpDir, sessionId: 's-oc', promptContent: '你好' },
      rawPayload: {},
    });

    const codexRt = createProductionHostRuntime({ hostKind: 'codex', events: emitter });
    const codexRes = await codexRt.dispatch({
      kind: 'before_prompt_build',
      source: 'codex',
      context: { workspaceDir: tmpDir, sessionId: 's-cx', promptContent: 'hi there' },
      rawPayload: {},
    });

    const workbuddyRt = createProductionHostRuntime({ hostKind: 'workbuddy', events: emitter });
    const wbRes = await workbuddyRt.dispatch({
      kind: 'before_prompt_build',
      source: 'workbuddy',
      context: { workspaceDir: tmpDir, sessionId: 's-wb', promptContent: 'implement feature X' },
      rawPayload: {},
    });

    // OpenClaw principle additionalContext must NOT contain INTENT (prevents double injection & dual-slot corruption)
    expect(openclawPrincipleContext).not.toContain('<intent_anchor>');
    expect(openclawIntent?.injected).toBe(true);
    expect(openclawIntent?.authoredSectionCount).toBe(5);

    // Codex & WorkBuddy receive intent block directly even with zero active principles (no state.db)
    expect(codexRes.decision).toBe('modify');
    expect(codexRes.additionalContext).toContain('<intent_anchor>');
    expect(codexRes.additionalContext).not.toContain('<intent_friction>');
    expect(codexRes.additionalContext).not.toContain('<intent_check>');

    expect(wbRes.decision).toBe('modify');
    expect(wbRes.additionalContext).toContain('<intent_anchor>');

    // Prefix stability across unrelated prompts
    expect(codexRes.additionalContext).toBe(wbRes.additionalContext);

    // Zero-principle telemetry emitted for all 3 hosts with matching doc hash
    expect(emitted).toHaveLength(3);
    const hashes = emitted.map((ev) => ev.intentDocHash);
    expect(hashes[0]).toBeTruthy();
    expect(new Set(hashes).size).toBe(1);
    expect(emitted.every((ev) => ev.intentInjected === true && ev.intentSectionCount === 5)).toBe(true);
  });

  it('only captures durable explicit intent from current user prompt events, not transient prepared content', async () => {
    writeIntent(tmpDir, AUTHORED_INTENT_ZH);
    const runtime = createProductionHostRuntime({ hostKind: 'openclaw' });
    await runtime.dispatch({
      kind: 'before_prompt_build', source: 'openclaw',
      context: { workspaceDir: tmpDir, sessionId: 's-oc', turnId: 'raw-run',
        promptContent: 'PD intent: Prepared context must not be persisted', transientPromptInput: true, preparedContextLocalGap: true },
      rawPayload: {},
    });
    await runtime.dispatch({
      kind: 'before_prompt_build', source: 'openclaw',
      context: { workspaceDir: tmpDir, sessionId: 's-oc', promptContent: 'PD intent: Unbound input must not be persisted' },
      rawPayload: {},
    });
    expect(listPendingIntentProposals(tmpDir, 'zh-CN')).toHaveLength(0);

    for (const hostKind of ['openclaw', 'codex', 'workbuddy'] as const) {
      const host = createProductionHostRuntime({ hostKind });
      await host.dispatch({
        kind: 'before_prompt_build', source: hostKind,
        context: { workspaceDir: tmpDir, sessionId: 'owner-' + hostKind,
          ...(hostKind !== 'workbuddy' ? { turnId: 'native-turn' } : {}),
          promptContent: 'PD intent: Verified Owner statement from ' + hostKind },
        rawPayload: {},
      });
    }
    const pending = listPendingIntentProposals(tmpDir, 'zh-CN');
    expect(pending).toHaveLength(3);
    expect(pending.every(p => p.triggerKind === 'explicit_command' && p.proposedText.startsWith('Verified Owner'))).toBe(true);
  });

  it('respects the shared bound and reports only the complete sections of an oversized document', () => {
    writeIntent(tmpDir, AUTHORED_INTENT_ZH + '超长策略'.repeat(1200));
    const result = buildActiveIntentPrompt(tmpDir);
    const body = /<intent_doc>\n([\s\S]*?)\n<\/intent_doc>/.exec(result.block)?.[1];
    expect(body).toBeDefined();
    expect(body!.length).toBeLessThanOrEqual(INTENT_INJECT_MAX_CHARS_PER_TURN);
    expect(body).toContain('[truncated: intent doc exceeds injection budget]');
    expect(result.authoredSectionCount).toBe(5);
    expect(result.deliveryBasis?.completeSections).toEqual(['why', 'desiredOutcome', 'nonNegotiables', 'stopEscalation']);
  });

  it('skips unstructured text but injects authored intent with stale disabled configuration', async () => {
    writeIntent(tmpDir, 'Freeform text with no standard headings.');
    const unstructured = buildActiveIntentPrompt(tmpDir);
    expect(unstructured.injected).toBe(false);
    expect(unstructured.block).toBe('');
    expect(unstructured.authoredSectionCount).toBe(0);

    writeIntent(tmpDir, AUTHORED_INTENT_ZH);
    writeConfig(tmpDir, false);
    const authored = buildActiveIntentPrompt(tmpDir);
    expect(authored.injected).toBe(true);
    expect(authored.block).toContain('<intent_anchor>');
  });

  it('readIntentInjectionEvidence counts zero-principle events, dedupes eventId, and reports no_logs honestly', () => {
    const stateDir = path.join(tmpDir, '.state');
    const missing = readIntentInjectionEvidence({ stateDir, workspaceDir: tmpDir, windowDays: 7 });
    expect(missing.status).toBe('no_logs');
    expect(missing.observedHosts).toEqual([]);

    const logsDir = path.join(stateDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const now = new Date('2026-12-31T05:00:00.000Z');
    const recentTs = '2026-12-30T12:00:00.000Z';
    const oldTs = '2026-12-01T12:00:00.000Z';
    const lines = [
      JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: recentTs, data: { eventId: 'e1', workspaceDir: tmpDir, sessionId: 's1', hostKind: 'openclaw', activationIds: [], intentInjected: true, intentDocHash: 'h1', intentSectionCount: 3 } }),
      // Duplicate eventId — must dedupe
      JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: recentTs, data: { eventId: 'e1', workspaceDir: tmpDir, sessionId: 's1', hostKind: 'openclaw', activationIds: [], intentInjected: true, intentDocHash: 'h1', intentSectionCount: 3 } }),
      JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: recentTs, data: { eventId: 'e2', workspaceDir: tmpDir, sessionId: 's2', hostKind: 'codex', activationIds: [], intentInjected: true, intentDocHash: 'h1', intentSectionCount: 3 } }),
      // Stripped / not injected — must not count
      JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: recentTs, data: { eventId: 'e3', workspaceDir: tmpDir, sessionId: 's3', hostKind: 'workbuddy', activationIds: [], intentInjected: false } }),
      // Outside 7d window — must not count
      JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: oldTs, data: { eventId: 'e4', workspaceDir: tmpDir, sessionId: 's4', hostKind: 'workbuddy', activationIds: [], intentInjected: true } }),
      // Different workspace — must not count
      JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: recentTs, data: { eventId: 'e5', workspaceDir: path.join(tmpDir, 'other'), sessionId: 's5', hostKind: 'workbuddy', activationIds: [], intentInjected: true } }),
    ];
    fs.writeFileSync(path.join(logsDir, 'events_2026-12-30.jsonl'), lines.join('\n') + '\n', 'utf8');

    const report = readIntentInjectionEvidence({ stateDir, workspaceDir: tmpDir, windowDays: 7, now });
    expect(report.status).toBe('available');
    expect(report.injectionsTotal).toBe(2);
    expect(report.injectionsByHost).toEqual({ openclaw: 1, codex: 1, workbuddy: 0 });
    expect(report.observedHosts).toEqual(['openclaw', 'codex']);
  });

  it('renders identical bounded Chinese evidence for all three production runtimes', async () => {
    writeIntent(tmpDir, AUTHORED_INTENT_ZH + '中文战略原则'.repeat(550));
    const emitted: string[] = [];
    const events = { recordRuntimeActivationsInjected(data) {
      if (data.intentDelivery) emitted.push(data.intentDelivery.blockDigest);
    } } as HostEventEmitter;
    const rendered: string[] = [];
    for (const hostKind of ['openclaw', 'codex', 'workbuddy'] as const) {
      const rt = createProductionHostRuntime({ hostKind, events, ...(hostKind === 'openclaw'
        ? { beforePromptBuild: (_event, _prompt, intent) => {
            rendered.push(intent?.block ?? ''); return { decision: 'allow' as const, source: 'openclaw' };
          } } : {}) });
      const result = await rt.dispatch({ kind: 'before_prompt_build', source: hostKind,
        context: { workspaceDir: tmpDir, sessionId: hostKind, turnId: 'one', promptContent: 'hi' }, rawPayload: {} });
      if (hostKind !== 'openclaw') rendered.push(result.additionalContext ?? '');
    }
    expect(rendered).toHaveLength(3);
    expect(new Set(rendered).size).toBe(1);
    expect(emitted).toHaveLength(3);
    expect(new Set(emitted).size).toBe(1);
    expect(Buffer.byteLength(rendered[0]!, 'utf8')).toBeLessThanOrEqual(INTENT_INJECT_MAX_UTF8_BYTES);
    expect(rendered[0]).toContain('[truncated: intent doc exceeds injection budget]');
  });

  it('does not suppress the next prompt with an expired cache entry in an idle workspace', () => {
    writeIntent(tmpDir, AUTHORED_INTENT_ZH);
    const intent = buildActiveIntentPrompt(tmpDir);
    recordSessionIntentInjected({ workspaceDir: tmpDir, hostKind: 'codex', sessionId: 'idle',
      contentHash: intent.contentHash!, now: Date.now() - 8 * 86400000 });
    expect(decideSessionIntentInjection({ workspaceDir: tmpDir, hostKind: 'codex', sessionId: 'idle',
      eventKind: 'before_prompt_build', intent }).shouldInject).toBe(true);
  });

  it('enforces UTF-8 byte ceiling on multibyte Chinese intent docs so Codex never triggers output_spill', () => {
    writeIntent(tmpDir, AUTHORED_INTENT_ZH + '中文战略原则'.repeat(550));
    const capped = buildActiveIntentPrompt(tmpDir);
    expect(capped.injected).toBe(true);
    expect(capped.byteLength).toBeLessThanOrEqual(INTENT_INJECT_MAX_UTF8_BYTES);
    expect(Buffer.byteLength(capped.block, 'utf8')).toBe(capped.byteLength);
    expect(capped.block).toContain('[truncated: intent doc exceeds injection budget]');
    expect(capped.deliveryBasis?.completeSections).toEqual(['why', 'desiredOutcome', 'nonNegotiables', 'stopEscalation']);
  });

  it('dedupes Codex/WorkBuddy UserPromptSubmit after SessionStart, re-injects on compact or mid-session edit, and skips resume duplicates', async () => {
    writeIntent(tmpDir, AUTHORED_INTENT_ZH);
    const intentV1 = buildActiveIntentPrompt(tmpDir);
    expect(intentV1.injected).toBe(true);
    expect(intentV1.contentHash).toBeTruthy();

    const startDecision = decideSessionIntentInjection({
      workspaceDir: tmpDir,
      hostKind: 'codex',
      sessionId: 'sess-p2',
      eventKind: 'session_start',
      sessionStartSource: 'startup',
      intent: intentV1,
    });
    expect(startDecision).toMatchObject({ shouldInject: true, reason: 'session_start_fresh' });
    recordSessionIntentInjected({
      workspaceDir: tmpDir,
      hostKind: 'codex',
      sessionId: 'sess-p2',
      contentHash: intentV1.contentHash!,
    });

    const codexRt = createProductionHostRuntime({ hostKind: 'codex' });
    const turn1 = await codexRt.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:user_prompt_submit',
      context: { workspaceDir: tmpDir, sessionId: 'sess-p2', promptContent: 'first turn' },
      rawPayload: {},
    });
    expect(turn1.decision).toBe('allow');
    expect(turn1.additionalContext).toBeUndefined();

    const resumeSame = decideSessionIntentInjection({
      workspaceDir: tmpDir,
      hostKind: 'codex',
      sessionId: 'sess-p2',
      eventKind: 'session_start',
      sessionStartSource: 'resume',
      intent: intentV1,
    });
    expect(resumeSame).toMatchObject({ shouldInject: false, reason: 'session_start_already_injected' });

    const compactSame = decideSessionIntentInjection({
      workspaceDir: tmpDir,
      hostKind: 'codex',
      sessionId: 'sess-p2',
      eventKind: 'session_start',
      sessionStartSource: 'compact',
      intent: intentV1,
    });
    expect(compactSame).toMatchObject({ shouldInject: true, reason: 'session_start_fresh' });

    writeIntent(tmpDir, AUTHORED_INTENT_ZH + '\n补充：本轮新增约束。\n');
    resetHostIntentDocCacheForTest(tmpDir);
    const turn2 = await codexRt.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:user_prompt_submit',
      context: { workspaceDir: tmpDir, sessionId: 'sess-p2', promptContent: 'second turn after edit' },
      rawPayload: {},
    });
    expect(turn2.decision).toBe('modify');
    expect(turn2.additionalContext).toContain('补充：本轮新增约束。');

    // A successful dispatch is not delivery: acknowledge the observed output as the adapter does.
    const unconfirmed = await codexRt.dispatch({
      kind: 'before_prompt_build', source: 'codex:user_prompt_submit',
      context: { workspaceDir: tmpDir, sessionId: 'sess-p2', promptContent: 'retry before any host output' }, rawPayload: {},
    });
    expect(unconfirmed.additionalContext).toContain('补充：本轮新增约束。');
    const changed = buildActiveIntentPrompt(tmpDir);
    expect(turn2.additionalContext).toContain(changed.block);
    recordSessionIntentInjected({ workspaceDir: tmpDir, hostKind: 'codex', sessionId: 'sess-p2', contentHash: changed.contentHash! });

    const turn3 = await codexRt.dispatch({
      kind: 'before_prompt_build',
      source: 'codex:user_prompt_submit',
      context: { workspaceDir: tmpDir, sessionId: 'sess-p2', promptContent: 'third turn unchanged' },
      rawPayload: {},
    });
    expect(turn3.decision).toBe('allow');
    expect(turn3.additionalContext).toBeUndefined();
  });
});
