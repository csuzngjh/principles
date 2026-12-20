/**
 * owner_brief telemetry registration (S3).
 *
 * BasePeerRunner composes every lifecycle event as `${runnerName}_${suffix}`.
 * A name that is not in the TelemetryEventType union is silently rewritten to
 * `degradation_triggered` by the emitter (ERR-060), so every name the owner_brief
 * runner can emit must be registered. The list below is the pinned contract:
 * the shared BasePeerRunner vocabulary, the terminal events the runner emits
 * itself (same shape as policy_refiner_*), and two events for the fallback and
 * rewrite branches.
 */
import { describe, it, expect } from 'vitest';
import { validateTelemetryEvent } from '../../../../telemetry-event.js';

const OWNER_BRIEF_EVENTS = [
  // shared BasePeerRunner lifecycle (runnerName = 'owner_brief')
  'owner_brief_task_leased',
  'owner_brief_context_built',
  'owner_brief_run_started',
  'owner_brief_run_failed',
  'owner_brief_output_invalid',
  'owner_brief_output_validated',
  'owner_brief_task_failed',
  'owner_brief_task_retried',
  'owner_brief_cancel_run_failed',
  'owner_brief_raw_output_snapshot_failed',
  'owner_brief_wrong_task_kind',
  'owner_brief_output_extraction_failed',
  'owner_brief_mark_failed_error',
  'owner_brief_mark_retry_error',
  'owner_brief_input_payload_persist_failed',
  'owner_brief_agent_draft_insert_failed',
  'owner_brief_agent_draft_inserted',
  'owner_brief_diag_llm_rate_limit_degraded',
  // runner-specific terminal events
  'owner_brief_task_succeeded',
  'owner_brief_update_output_failed',
  'owner_brief_artifact_write_failed',
  // degradation / rewrite observability (rc-9): a templated fallback and the single rewrite round must be visible
  'owner_brief_templated_fallback',
  'owner_brief_rewrite_requested',
  // one feedback retry for a length/count overrun (T1)
  'owner_brief_retry_requested',
] as const;

function eventOf(eventType: string) {
  return {
    eventType,
    traceId: 'trace-ob-1',
    timestamp: new Date().toISOString(),
    sessionId: 'session-ob-1',
    payload: {},
  };
}

describe('owner_brief_* telemetry registration', () => {
  it.each(OWNER_BRIEF_EVENTS)('accepts %s', (name) => {
    const result = validateTelemetryEvent(eventOf(name));
    expect(result.valid).toBe(true);
    expect(result.event?.eventType).toBe(name);
  });

  it('does not accept an unregistered owner_brief_* name (the union stays closed)', () => {
    expect(validateTelemetryEvent(eventOf('owner_brief_made_up_event')).valid).toBe(false);
  });
});
