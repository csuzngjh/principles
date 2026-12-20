import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';
import { analyzeTurnEndMessages } from '@principles/core/runtime/internalization/rule-policy-gate';
import { recognizeCodeModeWriteCalls } from '../src/turn-end-code-mode-write-recognizer.js';

const registryResult = buildToolSemanticRegistry();
if (!registryResult.ok) throw new Error('baseline registry invalid');
const registry = registryResult.registry;

function analysis(code: string) {
  return recognizeCodeModeWriteCalls(code);
}

function realMessages(name: string): readonly unknown[] {
  const fixture = JSON.parse(readFileSync(new URL(`./fixtures/turn-end/${name}`, import.meta.url), 'utf8')) as { messages: unknown[] };
  return fixture.messages;
}

describe('recognizeCodeModeWriteCalls', () => {
  it('finds write and edit calls throughout a complex program', () => {
    const result = analysis(`
      const paths = ['a.txt'];
      async function run() {
        for (const path of paths) {
          if (path) await write({ path: 'docs/first.md', content: 'one' });
        }
        try {
          await edit({ path: 'docs/second.md', oldText: 'a', newText: 'b' });
        } finally {
          setTimeout(() => write({ path: 'docs/third.md', content: 'three' }), 0);
        }
      }
      return run();
    `);

    expect(result).toEqual({
      status: 'complete',
      writes: [
        { kind: 'write', path: 'docs/first.md', targetProven: true },
        { kind: 'edit', path: 'docs/second.md', targetProven: true },
        { kind: 'write', path: 'docs/third.md', targetProven: true },
      ],
    });
  });

  it('marks write calls with variable or missing literal paths as unproven rather than absent', () => {
    const result = analysis(`
      const target = 'out.txt';
      await write({ path: target, content: 'x' });
      await edit({ content: 'x' });
    `);

    expect(result).toEqual({
      status: 'complete',
      writes: [
        { kind: 'write', targetProven: false },
        { kind: 'edit', targetProven: false },
      ],
    });
  });

  it('does not count member calls or non-write helpers as writes', () => {
    const result = analysis(`
      await read({ path: 'input.txt' });
      await api.write({ path: 'not-helper.txt', content: 'x' });
      return json({ ok: true });
    `);

    expect(result).toEqual({ status: 'complete', writes: [] });
  });

  it('reports parse failure as incomplete evidence', () => {
    const result = analysis('await write({ path: "x.txt", content: "x"');

    expect(result.status).toBe('incomplete');
    expect(result.reason).toContain('parse');
  });

  it('reports over-size code as incomplete evidence', () => {
    const result = analysis(`//${'x'.repeat(33 * 1024)}\nreturn await read({ path: 'input.txt' });`);

    expect(result.status).toBe('incomplete');
    expect(result.reason).toContain('size');
  });

  it('makes the real write fixture evaluate to yes and the real read fixture to no', () => {
    const input = {
      toolSemantics: registry,
      projectRoot: '/repo',
      platform: 'linux',
      effectiveExemptPrefixes: ['.principles/', 'memory/'],
      recognizeCodeModeWrite: recognizeCodeModeWriteCalls,
    };
    const writeResult = analyzeTurnEndMessages({ ...input, messages: realMessages('agent-end-write.real.json') });
    const readResult = analyzeTurnEndMessages({ ...input, messages: realMessages('agent-end-read.real.json') });

    expect(writeResult.hasWrites).toBe('yes');
    expect(writeResult.deliverableWrites[0]).toMatchObject({
      toolName: 'exec',
      targetProven: true,
      targetPaths: ['pd-agentend-write.txt'],
    });
    expect(readResult.hasWrites).toBe('no');
    expect(readResult.deliverableWrites).toEqual([]);
  });
});
