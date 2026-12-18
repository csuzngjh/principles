/**
 * Dedicated adapter configuration for the owner-brief stage.
 *
 * Briefer and reviewer share one profile (one provider, one model), but the
 * adapter instance that serves them must not:
 *  - append a profile-level `systemPrompt` after the run's own system prompt
 *    (the owner-brief prompts must reach the model verbatim), and
 *  - re-ask the model after a schema miss (`maxRepairAttempts`), which the
 *    stage's call budget does not count. A schema miss degrades to the templated
 *    brief instead.
 */
import type { PiAiRuntimeAdapterConfig } from '../../adapter/pi-ai-runtime-adapter.js';

export function ownerBriefAdapterConfig(config: PiAiRuntimeAdapterConfig): PiAiRuntimeAdapterConfig {
  const { systemPrompt: _profileSystemPrompt, ...rest } = config;
  void _profileSystemPrompt;
  return { ...rest, singleRequest:true, maxRepairAttempts: 0, maxRetries: 0, outputPathStrategy: 'free_form_only' };
}