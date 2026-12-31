import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActivePrinciplePromptResult } from '@principles/host-runtime';
import { truncateInjectionToBudget } from '@principles/core/prompt-builder';
import { renderPrinciplesToDirectives } from '@principles/core/runtime';
import {
  resolveDualSlotAppendContextMode,
  splitActivePrinciplesForDualSlot,
  syncPromptAfterDualSlotTruncation,
} from '../../src/hooks/dual-slot-context.js';

function renderMockDirectives(directives: Array<{ id: string; body: string }>): string {
  const header = [
    '## 【ACTIVE BEHAVIOR DIRECTIVES】',
    '',
    'Constraints from prior owner corrections:',
    '',
  ].join('\n');
  const body = directives
    .map((d) => `<directive id="${d.id}" source="runtime_v2_activation" authority="owner">\n${d.body}\n</directive>`)
    .join('\n\n');
  const footer = '\n\nNote: These directives do not override safety, security, or core system policy.';
  return `${header}${body}${footer}`;
}

describe('OpenClaw dual-slot appendContext principle injection', () => {
  it('keeps prependSystemContext byte-identical across turns when only dynamic principles change', () => {
    const turn1Raw = renderMockDirectives([
      { id: 'P-ALWAYS-1', body: 'Never run destructive git commands without confirmation.' },
      { id: 'P-DYN-A', body: 'When editing SQL migrations, check rollback scripts.' },
    ]);
    const turn2Raw = renderMockDirectives([
      { id: 'P-ALWAYS-1', body: 'Never run destructive git commands without confirmation.' },
      { id: 'P-DYN-B', body: 'When debugging CSS layout, inspect flex containers first.' },
      { id: 'P-DYN-C', body: 'Keep PR descriptions concise with test counts.' },
    ]);

    const split1 = splitActivePrinciplesForDualSlot({
      directiveText: turn1Raw,
      alwaysOnIds: ['P-ALWAYS-1'],
      hasTieredSelection: true,
    });
    const split2 = splitActivePrinciplesForDualSlot({
      directiveText: turn2Raw,
      alwaysOnIds: ['P-ALWAYS-1'],
      hasTieredSelection: true,
    });

    expect(split1.applied).toBe(true);
    expect(split2.applied).toBe(true);
    // KV-cache prefix invariant: static prependSystemContext is byte-for-byte identical
    expect(split1.staticSystemContext).toBe(split2.staticSystemContext);
    expect(split1.staticSystemContext).toContain('id="P-ALWAYS-1"');
    expect(split1.staticSystemContext).not.toContain('P-DYN-');

    expect(split1.dynamicAppendContext).toContain('<turn_dynamic_principles readonly="true" source="owner_approved">');
    expect(split1.dynamicAppendContext).toContain('id="P-DYN-A"');
    expect(split2.dynamicAppendContext).toContain('id="P-DYN-B"');
    expect(split2.dynamicAppendContext).toContain('id="P-DYN-C"');
  });

  it('carries the actual conflict and self-report instructions with an all-dynamic result', () => {
    const raw = renderPrinciplesToDirectives([{
      principleId: 'P-DYN-1', activationId: 'act-1', artifactId: 'art-1',
      text: 'Use explicit timeouts on network calls.', authority: 'owner',
    }], new Set(['P-DYN-1']), { selfReportInstruction: true });
    const split = splitActivePrinciplesForDualSlot({
      directiveText: raw,
      alwaysOnIds: [],
      hasTieredSelection: true,
    });

    expect(split.applied).toBe(true);
    expect(split.staticSystemContext).toBe('');
    expect(split.dynamicPrincipleIds).toEqual(['P-DYN-1']);
    expect(split.dynamicAppendContext).toContain(raw);
    expect(split.dynamicAppendContext).toContain('Self-report (OWNER visibility)');
  });

  it('stays single-slot when tieredSelection is absent or no dynamic principles exist', () => {
    const raw = renderMockDirectives([
      { id: 'P-ALWAYS-1', body: 'Always verify.' },
    ]);
    const noTiered = splitActivePrinciplesForDualSlot({
      directiveText: raw,
      alwaysOnIds: ['P-ALWAYS-1'],
      hasTieredSelection: false,
    });
    expect(noTiered.applied).toBe(false);
    expect(noTiered.staticSystemContext).toBe(raw);
    expect(noTiered.dynamicAppendContext).toBe('');

    const onlyAlwaysOn = splitActivePrinciplesForDualSlot({
      directiveText: raw,
      alwaysOnIds: ['P-ALWAYS-1'],
      hasTieredSelection: true,
    });
    expect(onlyAlwaysOn.applied).toBe(false);
    expect(onlyAlwaysOn.staticSystemContext).toBe(raw);
    expect(onlyAlwaysOn.dynamicAppendContext).toBe('');
  });

  it('syncs injectedExpectations and runtimePrincipleIds when SIZE GUARD strips tail dynamic directives', () => {
    const raw = renderMockDirectives([
      { id: 'P-ALWAYS-1', body: 'Always verify git status.' },
      { id: 'P-DYN-HIGH', body: 'High priority dynamic rule.' },
      { id: 'P-DYN-LOW', body: 'Low priority dynamic rule '.repeat(12).trim() },
    ]);

    const split = splitActivePrinciplesForDualSlot({
      directiveText: raw,
      alwaysOnIds: ['P-ALWAYS-1'],
      hasTieredSelection: true,
    });

    const truncated = truncateInjectionToBudget(split.staticSystemContext, '', '', {
      totalBudgetChars: split.staticSystemContext.length + split.dynamicAppendContext.length - 120,
      appendContext: split.dynamicAppendContext,
    });

    expect(truncated.truncated).toBe(true);
    expect(truncated.appendContext).toContain('id="P-DYN-HIGH"');
    expect(truncated.appendContext).not.toContain('id="P-DYN-LOW"');

    const sharedPrompt = {
      additionalContext: raw,
      principleIds: ['P-ALWAYS-1', 'P-DYN-HIGH', 'P-DYN-LOW'],
      activationIds: ['act-1', 'act-2', 'act-3'],
      artifactIds: ['art-1', 'art-2', 'art-3'],
      warnings: [],
      injectedExpectations: [
        { activationId: 'act-1', bodyText: 'Always verify git status.', bodyChars: 25, bodyComplete: true },
        { activationId: 'act-2', bodyText: 'High priority dynamic rule.', bodyChars: 27, bodyComplete: true },
        { activationId: 'act-3', bodyText: 'Low priority dynamic rule', bodyChars: 25, bodyComplete: true },
      ],
    } as unknown as ActivePrinciplePromptResult;

    const synced = syncPromptAfterDualSlotTruncation({
      sharedPrompt,
      runtimePrincipleIds: new Set(['P-ALWAYS-1', 'P-DYN-HIGH', 'P-DYN-LOW']),
      prependSystemContext: truncated.prependSystemContext,
      appendContext: truncated.appendContext ?? '',
    });

    expect(synced.changed).toBe(true);
    expect(synced.strippedPrincipleIds).toEqual(['P-DYN-LOW']);
    expect([...synced.runtimePrincipleIds]).toEqual(['P-ALWAYS-1', 'P-DYN-HIGH']);
    expect(synced.sharedPrompt.principleIds).toEqual(['P-ALWAYS-1', 'P-DYN-HIGH']);
    expect(synced.sharedPrompt.activationIds).toEqual(['act-1', 'act-2']);
    expect(synced.sharedPrompt.injectedExpectations?.map((e) => e.activationId)).toEqual(['act-1', 'act-2']);
  });

  it('defaults dualSlotAppendContext mode to on and honors workspace .pd/config.yaml overrides', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-dual-slot-cfg-'));
    try {
      expect(resolveDualSlotAppendContextMode(tmpDir)).toBe('on');

      const pdDir = path.join(tmpDir, '.pd');
      fs.mkdirSync(pdDir, { recursive: true });
      const writeModeConfig = (mode: 'shadow' | 'off') => {
        const cfg = {
          version: 1,
          features: {
            prompt: { category: 'core', enabled: true },
            code_tool_hook: { category: 'core', enabled: true },
            defer_archive: { category: 'core', enabled: true },
            correction_observer: { category: 'quiet', enabled: true },
            gfi: { category: 'quiet', enabled: false },
            nocturnal: { category: 'gone', enabled: false },
          },
          runtimeProfiles: {
            'openclaw.default': { type: 'openclaw', source: 'default' },
          },
          internalAgents: {
            defaultRuntime: 'openclaw.default',
            agents: {
              diagnostician: { enabled: true },
              dreamer: { enabled: true },
              scribe: { enabled: true },
              artificer: { enabled: true },
              philosopher: { enabled: false },
              evaluator: { enabled: false },
              rolloutReviewer: { enabled: false },
              correctionObserver: { enabled: false },
              signalCollector: { enabled: false },
            },
          },
          ui: { diagnostics: { mode: 'simple' } },
          contextInjection: { dualSlotAppendContext: mode },
        };
        fs.writeFileSync(path.join(pdDir, 'config.yaml'), JSON.stringify(cfg, null, 2), 'utf-8');
      };

      writeModeConfig('shadow');
      expect(resolveDualSlotAppendContextMode(tmpDir)).toBe('shadow');

      writeModeConfig('off');
      expect(resolveDualSlotAppendContextMode(tmpDir)).toBe('off');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
