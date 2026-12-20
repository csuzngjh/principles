import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventLogService, EventLog } from '../../src/core/event-log.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

describe('EventLog', () => {
  let tempDir: string;
  let eventLog: EventLog;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'event-log-test-'));
    eventLog = new EventLog(tempDir);
  });

  afterEach(() => {
    eventLog.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes an authorized governance action to the canonical daily event stream', () => {
    eventLog.recordGovernanceAction({
      action: 'deactivate',
      activationId: 'act-566',
      actor: 'cli',
      reasonCode: 'owner_requested_rollback',
      outcome: 'authorized',
    }, { flushImmediately: true });

    const eventsPath = path.join(tempDir, 'logs', `events_${new Date().toISOString().slice(0, 10)}.jsonl`);
    const entry = JSON.parse(fs.readFileSync(eventsPath, 'utf8').trim()) as Record<string, unknown>;
    expect(entry['type']).toBe('governance_action');
    expect(entry['category']).toBe('approved');
    expect(entry['data']).toEqual({
      action: 'deactivate',
      activationId: 'act-566',
      actor: 'cli',
      reasonCode: 'owner_requested_rollback',
      outcome: 'authorized',
    });
  });

  it('persists invocation start before process disposal and keeps closure separate from success', () => {
    eventLog.recordAdaptiveDelivery('session-aa', { hookInvocationId: 'hook-aa', receiptState: 'open', execution: 'unknown', payload: 'unknown', selection: 'unavailable', selectionPending: true, submission: 'unknown' });
    const eventsPath = path.join(tempDir, 'logs', `events_${new Date().toISOString().slice(0, 10)}.jsonl`);
    const start = JSON.parse(fs.readFileSync(eventsPath, 'utf8').trim());
    expect(start).toMatchObject({ type: 'adaptive_delivery', category: 'written', data: { receiptState: 'open', submission: 'unknown' } });
    eventLog.recordAdaptiveDelivery('session-aa', { hookInvocationId: 'hook-aa', receiptState: 'closed', execution: 'degraded', payload: 'none', selection: 'unavailable', submission: 'unknown' });
    const records = fs.readFileSync(eventsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ category: 'written', data: { hookInvocationId: 'hook-aa', receiptState: 'closed', execution: 'degraded' } });
  });

  it('rejects journal upgrades that lack independent evidence', () => {
    expect(() => eventLog.recordAdaptiveDelivery('session-aa', { hookInvocationId: 'hook-aa', receiptState: 'reconciled', execution: 'completed', payload: 'confirmed', selection: 'selected', submission: 'unknown' })).toThrow('independentlyVerified');
    expect(eventLog.getBufferedEvents()).toHaveLength(0);
  });

  describe('EventLogService', () => {
    it('should provide singleton access', () => {
      const logger1 = EventLogService.get(tempDir);
      const logger2 = EventLogService.get(tempDir);

      expect(logger1).toBe(logger2);
      
      logger1.dispose();
    });

    it('should dispose and clear all cached instances', () => {
      const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'event-log-service-a-'));
      const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'event-log-service-b-'));

      try {
        const loggerA = EventLogService.get(dirA);
        const loggerB = EventLogService.get(dirB);

        const disposeSpyA = vi.spyOn(loggerA, 'dispose');
        const disposeSpyB = vi.spyOn(loggerB, 'dispose');

        EventLogService.disposeAll();

        expect(disposeSpyA).toHaveBeenCalled();
        expect(disposeSpyB).toHaveBeenCalled();
        expect(EventLogService.get(dirA)).not.toBe(loggerA);
      } finally {
        EventLogService.disposeAll();
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
      }
    });
  });

  describe('telemetry redaction', () => {
    it('redacts lin_api_ token from rulehost_evaluated filePath', () => {
      const sensitivePath = 'curl -s -H "Authorization: lin_api_TEST_REDACT_ME_1234567890ABCDEF" https://api.linear.app';
      eventLog.recordRuleHostEvaluated({
        toolName: 'bash',
        filePath: sensitivePath,
        matched: true,
        decision: 'allow',
        ruleId: 'r1',
      });
      eventLog.flush();

      const eventsFile = path.join(tempDir, 'logs', 'events_' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).not.toContain('lin_api_TEST_REDACT_ME');
      expect(content).toContain('[REDACTED]');
    });

    it('redacts Authorization header from tool_call data', () => {
      eventLog.recordToolCall('s1', {
        toolName: 'bash',
        command: 'curl -H "Authorization: Bearer sk-TEST_REDACT_ME_1234567890" https://api.example.com',
        error: undefined,
        gfi: 0,
      });
      eventLog.flush();

      const eventsFile = path.join(tempDir, 'logs', 'events_' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).not.toContain('sk-TEST_REDACT_ME_1234567890');
      expect(content).not.toContain('Bearer sk-TEST_REDACT_ME');
      expect(content).toContain('[REDACTED]');
    });

    it('redacts ghp_ token from tool_call data', () => {
      eventLog.recordToolCall('s1', {
        toolName: 'bash',
        command: 'ghp_TEST_REDACT_ME_1234567890ABCDEFGHIJKLMN',
        error: undefined,
        gfi: 0,
      });
      eventLog.flush();

      const eventsFile = path.join(tempDir, 'logs', 'events_' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).not.toContain('ghp_TEST_REDACT_ME');
      expect(content).toContain('[REDACTED]');
    });

    it('redacts Bearer token in tool_call data', () => {
      eventLog.recordToolCall('s1', {
        toolName: 'bash',
        command: 'curl -H "Authorization: Bearer TEST_REDACT_ME_TOKEN_1234567890"',
        error: undefined,
        gfi: 0,
      });
      eventLog.flush();

      const eventsFile = path.join(tempDir, 'logs', 'events_' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).not.toContain('TEST_REDACT_ME_TOKEN');
      expect(content).toContain('[REDACTED]');
    });

    it('redacts env assignment in tool_call data', () => {
      eventLog.recordToolCall('s1', {
        toolName: 'bash',
        command: 'LINEAR_API_KEY=lin_api_TEST_REDACT_ME_1234567890ABCDEF curl -s https://api.linear.app',
        error: undefined,
        gfi: 0,
      });
      eventLog.flush();

      const eventsFile = path.join(tempDir, 'logs', 'events_' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).not.toContain('lin_api_TEST_REDACT_ME');
      expect(content).toContain('[REDACTED]');
    });

    it('preserves normal file path in rulehost_evaluated', () => {
      const normalPath = 'src/app.ts';
      eventLog.recordRuleHostEvaluated({
        toolName: 'write',
        filePath: normalPath,
        matched: true,
        decision: 'allow',
        ruleId: 'r1',
      });
      eventLog.flush();

      const eventsFile = path.join(tempDir, 'logs', 'events_' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).toContain(normalPath);
    });

    it('non-telemetry types are not affected', () => {
      eventLog.recordPainSignal('s1', {
        source: 'tool_failure',
        score: 75,
        reason: 'normal pain signal',
      });
      eventLog.flush();

      const eventsFile = path.join(tempDir, 'logs', 'events_' + new Date().toISOString().slice(0, 10) + '.jsonl');
      const content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).toContain('normal pain signal');
    });

    it('redaction failure returns masked payload, not raw secrets', () => {
      // Contract check: the catch block in redactEventData must NOT return raw data.
      // This is a static regression test for the ERR-002 fail-safe fix.
      const eventLogSource = fs.readFileSync(
        path.resolve(__dirname, '../../src/core/event-log.ts'),
        'utf-8'
      );
      // Find the catch block lines (after '} catch')
      const afterCatch = eventLogSource.match(/\}[\s\n]*catch[\s\n]*\([^)]*\)[\s\n]*\{([\s\S]*?)\}[\s\n]*(?:private|public|\n)/);
      // If found, verify it doesn't contain 'return data'
      if (afterCatch) {
        expect(afterCatch[1]).not.toMatch(/return\s+data/);
      }
      // The catch block must produce a masked result with redactionStatus
      expect(eventLogSource).toContain('redactionStatus');
      expect(eventLogSource).toContain('redactionDataDropped');
      expect(eventLogSource).toContain('redactionReason');
    });

    it('verifies that EventLog persistence path does not store raw secret and stores masked fallback on redaction failure', () => {
      // 1. Success case: log a sensitive command
      eventLog.recordToolCall('s1', {
        toolName: 'bash',
        command: 'curl -H "Authorization: Bearer sk-TEST_REDACT_ME_999" https://api.openai.com',
        error: undefined,
        gfi: 0,
      });
      eventLog.flush();

      const todayStr = new Date().toISOString().slice(0, 10);
      const eventsFile = path.join(tempDir, 'logs', `events_${todayStr}.jsonl`);
      let content = fs.readFileSync(eventsFile, 'utf-8');
      expect(content).not.toContain('sk-TEST_REDACT_ME_999');
      expect(content).toContain('[REDACTED]');

      // 2. Redaction failure case: use a throwing getter to trigger catch block
      const badData = {
        toolName: 'bash',
        get command(): string {
          throw new Error('Simulated getter crash');
        },
        error: undefined,
        gfi: 0,
      };

      eventLog.recordToolCall('s1', badData as any);
      eventLog.flush();

      content = fs.readFileSync(eventsFile, 'utf-8');
      // The raw data must not be written, and instead the failure marker is present
      expect(content).toContain('"redactionFailure":true');
      expect(content).toContain('"redactionStatus":"failed"');
      expect(content).toContain('"redaction.status":"failed"');
      expect(content).toContain('Simulated getter crash');
    });
  });

  describe('PRI-491: recordRuleHostSkipped', () => {
    function readEvents(): unknown[] {
      const eventsFile = path.join(
        tempDir,
        'logs',
        'events_' + new Date().toISOString().slice(0, 10) + '.jsonl',
      );
      const content = fs.readFileSync(eventsFile, 'utf-8');
      return content
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    }

    it('persists a rulehost_skipped event with mode, reason, and nextAction', () => {
      eventLog.recordRuleHostSkipped({
        activationId: 'act-skip-1',
        artifactId: 'art-skip-1',
        ruleId: 'R_SKIP_1',
        mode: 'shadow',
        reason: 'rule_required_fact_unavailable: design_approval',
        nextAction: 'Provide the required runtime fact or deactivate this activation',
      });
      eventLog.flush();

      const events = readEvents();
      const skipEvent = events.find(
        (e) => (e as Record<string, unknown>)['type'] === 'rulehost_skipped',
      ) as Record<string, unknown> | undefined;

      expect(skipEvent).toBeDefined();
      const data = skipEvent!['data'] as Record<string, unknown>;
      expect(data['activationId']).toBe('act-skip-1');
      expect(data['artifactId']).toBe('art-skip-1');
      expect(data['ruleId']).toBe('R_SKIP_1');
      expect(data['mode']).toBe('shadow');
      expect(data['reason']).toContain('rule_required_fact_unavailable');
      expect(data['nextAction']).toContain('Provide the required runtime fact');
    });

    it('persists a rulehost_skipped event without mode for unsupported action', () => {
      eventLog.recordRuleHostSkipped({
        activationId: 'act-bad-action',
        artifactId: 'art-bad',
        ruleId: 'R_BAD',
        reason: 'unsupported action: some_future_action',
        nextAction: 'Deactivate and recreate the activation through RuleHostWriter',
      });
      eventLog.flush();

      const events = readEvents();
      const skipEvent = events.find(
        (e) => (e as Record<string, unknown>)['type'] === 'rulehost_skipped',
      ) as Record<string, unknown> | undefined;

      expect(skipEvent).toBeDefined();
      const data = skipEvent!['data'] as Record<string, unknown>;
      expect(data['mode']).toBeUndefined();
      expect(data['reason']).toContain('unsupported action');
    });

    it('records multiple skip events without overwriting', () => {
      eventLog.recordRuleHostSkipped({
        activationId: 'act-skip-a',
        artifactId: 'art-a',
        ruleId: 'R_A',
        mode: 'shadow',
        reason: 'rule_required_fact_unavailable: design_approval',
        nextAction: 'Provide the required runtime fact',
      });
      eventLog.recordRuleHostSkipped({
        activationId: 'act-skip-b',
        artifactId: 'art-b',
        ruleId: 'R_B',
        mode: 'live',
        reason: 'unsupported context version: 3',
        nextAction: 'Regenerate artifact with requiresContextVersion 1 or 2',
      });
      eventLog.flush();

      const events = readEvents();
      const skipEvents = events.filter(
        (e) => (e as Record<string, unknown>)['type'] === 'rulehost_skipped',
      );

      expect(skipEvents).toHaveLength(2);
      const ids = skipEvents.map(
        (e) => ((e as Record<string, unknown>)['data'] as Record<string, unknown>)['activationId'],
      );
      expect(ids).toEqual(expect.arrayContaining(['act-skip-a', 'act-skip-b']));
    });

    it('uses failure category for skipped events', () => {
      eventLog.recordRuleHostSkipped({
        activationId: 'act-cat-test',
        artifactId: 'art-cat',
        ruleId: 'R_CAT',
        mode: 'shadow',
        reason: 'rule_context_v2_unavailable',
        nextAction: 'Restore trajectory storage',
      });
      eventLog.flush();

      const events = readEvents();
      const skipEvent = events.find(
        (e) => (e as Record<string, unknown>)['type'] === 'rulehost_skipped',
      ) as Record<string, unknown> | undefined;

      expect(skipEvent).toBeDefined();
      expect(skipEvent!['category']).toBe('failure');
    });
  });
});
