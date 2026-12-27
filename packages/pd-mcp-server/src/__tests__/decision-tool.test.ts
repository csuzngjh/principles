import { expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteConnection } from '@principles/core/runtime';
import { createDecisionRegistrationCapability } from '@principles/host-runtime';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createPdMcpServer } from '../server.js';
import { DECISION_TOOL_NAME } from '../decision-tool.js';

const workspaceDir = process.cwd();

it('commits only a verified live invocation and reads its original revision over the wire', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pd-decision-')));
  const connection = new SqliteConnection(root);
  const client = new Client({ name: 'decision-integration', version: '1' });
  let verified = false;
  let current = true;
  const decisionCapability = createDecisionRegistrationCapability(connection, 'codex', () => verified ? {
    projectRoot: root, sessionId: 'session-alpha', invocationKey: 'a'.repeat(64), turnId: 'turn-alpha', callId: 'call-alpha',
    stillAuthorized: () => current,
    async crossCheck() { return { acts: {} }; },
  } : null);
  const handle = createPdMcpServer({ workspaceDir: root, host: 'codex', enableDecisionTool: true, decisionCapability });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const submit = async (decision = 'Only review the source and provide recommendations.') =>
    (await client.callTool({ name: DECISION_TOOL_NAME, arguments: {
      situation: 'substantial', decision, goal: 'Review', doneWhen: 'Send findings', readOnly: true,
    } })).structuredContent;
  try {
    await Promise.all([client.connect(a), handle.mcpServer.connect(b)]);
    expect(await submit()).toMatchObject({ status: 'refused' });
    verified = true;
    expect(await submit()).toMatchObject({ status: 'registered', revision: 1, replayed: false, recordedActs: ['clarify'] });
    expect(await submit()).toMatchObject({ status: 'registered', revision: 1, replayed: true });
    expect(await submit('Different content for this same invocation.')).toMatchObject({ reason: 'invocation_conflict' });
    current = false;
    expect(await submit()).toMatchObject({ status: 'refused' });
    expect(connection.getDb().prepare('SELECT revision FROM mode_declarations').all()).toEqual([{ revision: 1 }]);
  } finally {
    await client.close();
    await handle.mcpServer.close();
    connection.close();
    rmSync(root, { recursive: true, force: true });
  }
});
const schema = { type: 'object' as const, properties: { decision: { type: 'string' } },
  required: ['decision'], additionalProperties: false };

it('requires a host and an independently assembled capability', () => {
  expect(() => createPdMcpServer({ workspaceDir, enableDecisionTool: true })).toThrow('decision_binding_required');
});

for (const host of ['codex', 'workbuddy', 'openclaw'] as const) {
  it('routes a no-write decision probe over MCP for ' + host, async () => {
    const calls: unknown[] = [];
    const handle = createPdMcpServer({ workspaceDir, host, enableDecisionTool: true,
      decisionCapability: { host, schema, async submit(input) {
        calls.push(input);
        return { status: 'unavailable', reason: 'session_not_ready', nextAction: 'Continue allowed work.' };
      } },
    });
    const client = new Client({ name: 'decision-probe', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(a), handle.mcpServer.connect(b)]);
      const listed = await client.listTools();
      expect(listed.tools.find(t => t.name === DECISION_TOOL_NAME)?.annotations?.readOnlyHint).toBe(false);
      const reply = await client.callTool({ name: DECISION_TOOL_NAME, arguments: { decision: 'review' } });
      expect(reply.structuredContent).toMatchObject({ status: 'unavailable', reason: 'session_not_ready' });
      const forged = await client.callTool({ name: DECISION_TOOL_NAME, arguments: { decision: 'review', sessionId: 'fake' } });
      expect(forged.isError).toBe(true);
      expect(calls).toEqual([{ decision: 'review' }]);
    } finally {
      await client.close();
      await handle.mcpServer.close();
    }
  });
}
