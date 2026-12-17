import { describe, expect, it } from 'vitest';
import { createOpenClawHostRuntime } from '../../src/host-runtime/openclaw-host-runtime.js';

describe('OpenClawHostRuntime before_prompt_build promptContent/turnId forwarding', () => {
  it('forwards admitted currentUserMessage and currentUserMessageId into HostEvent.context', async () => {
    let seenPromptContent: string | undefined;
    let seenTurnId: string | undefined;

    const hostRuntime = createOpenClawHostRuntime({
      async beforePromptBuild(_event, _ctx, _prompt) {
        return undefined;
      },
      roundKeyProvider(_event, _ctx) {
        return undefined;
      },
    });

    // Spy on runtime.dispatch to inspect the normalized HostEvent built by OpenClawHostRuntime.
    const originalDispatch = hostRuntime.runtime.dispatch.bind(hostRuntime.runtime);
    (hostRuntime.runtime as { dispatch: typeof originalDispatch }).dispatch = async (event) => {
      seenPromptContent = event.context.promptContent;
      seenTurnId = event.context.turnId;
      return originalDispatch(event);
    };

    await hostRuntime.dispatchBeforePromptBuild(
      {
        prompt: 'raw fallback prompt',
        currentUserMessage: 'admitted owner instruction',
        currentUserMessageId: 'msg-admitted-42',
        messages: [],
      },
      {
        workspaceDir: '/tmp/ws',
        sessionId: 'sess-oc-1',
        runId: 'run-fallback-99',
      },
    );

    expect(seenPromptContent).toBe('admitted owner instruction');
    expect(seenTurnId).toBe('msg-admitted-42');
  });

  it('falls back to prompt and context.runId when admitted fields are absent', async () => {
    let seenPromptContent: string | undefined;
    let seenTurnId: string | undefined;

    const hostRuntime = createOpenClawHostRuntime({
      async beforePromptBuild() {
        return undefined;
      },
    });
    const originalDispatch = hostRuntime.runtime.dispatch.bind(hostRuntime.runtime);
    (hostRuntime.runtime as { dispatch: typeof originalDispatch }).dispatch = async (event) => {
      seenPromptContent = event.context.promptContent;
      seenTurnId = event.context.turnId;
      return originalDispatch(event);
    };

    await hostRuntime.dispatchBeforePromptBuild(
      {
        prompt: 'plain user prompt',
        messages: [],
      },
      {
        workspaceDir: '/tmp/ws',
        sessionId: 'sess-oc-2',
        runId: 'run-99',
      },
    );

    expect(seenPromptContent).toBe('plain user prompt');
    expect(seenTurnId).toBe('run-99');
  });
});
