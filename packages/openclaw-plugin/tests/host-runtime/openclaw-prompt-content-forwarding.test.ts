import { describe, expect, it } from 'vitest';
import { createOpenClawHostRuntime } from '../../src/host-runtime/openclaw-host-runtime.js';

describe('OpenClawHostRuntime before_prompt_build promptContent/turnId forwarding', () => {
  it('forwards admitted currentUserMessage and currentUserMessageId into HostEvent.context', async () => {
    let seenPromptContent: string | undefined;
    let seenTurnId: string | undefined;
    let transient: true | undefined;
    let preparedGap: true | undefined;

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
      transient = event.context.transientPromptInput;
      preparedGap = event.context.preparedContextLocalGap;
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
    expect(transient).toBeUndefined();
    expect(preparedGap).toBeUndefined();
  });

  it('falls back to prompt and context.runId when admitted fields are absent', async () => {
    let seenPromptContent: string | undefined;
    let seenTurnId: string | undefined;
    let transient: true | undefined;
    let preparedGap: true | undefined;

    const hostRuntime = createOpenClawHostRuntime({
      async beforePromptBuild() {
        return undefined;
      },
    });
    const originalDispatch = hostRuntime.runtime.dispatch.bind(hostRuntime.runtime);
    (hostRuntime.runtime as { dispatch: typeof originalDispatch }).dispatch = async (event) => {
      seenPromptContent = event.context.promptContent;
      seenTurnId = event.context.turnId;
      transient = event.context.transientPromptInput;
      preparedGap = event.context.preparedContextLocalGap;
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
    expect(transient).toBe(true);
    expect(preparedGap).toBe(true);
    await hostRuntime.dispatchBeforePromptBuild({prompt: "background context", messages: []},
      {workspaceDir: "/tmp/ws", sessionId: "sess-oc-2", trigger: "heartbeat", runId: "heartbeat"});
    expect(preparedGap).toBeUndefined();
  });

  it('degrades a payload whose accessors throw to "absent" forwarding instead of failing the prompt build (PRI-1137 P1-3)', async () => {
    let seenPromptContent: string | undefined = 'not observed';
    let seenTurnId: string | undefined = 'not observed';

    const hostRuntime = createOpenClawHostRuntime({
      async beforePromptBuild() {
        return undefined;
      },
      roundKeyProvider() {
        return undefined;
      },
    });
    const originalDispatch = hostRuntime.runtime.dispatch.bind(hostRuntime.runtime);
    (hostRuntime.runtime as { dispatch: typeof originalDispatch }).dispatch = async (event) => {
      seenPromptContent = event.context.promptContent;
      seenTurnId = event.context.turnId;
      return originalDispatch(event);
    };

    // Every field this forwarding reads is a throwing accessor.
    const malformed = {
      messages: [] as unknown[],
      get currentUserMessage(): string { throw new Error('malformed host payload'); },
      get prompt(): string { throw new Error('malformed host payload'); },
      get currentUserMessageId(): string { throw new Error('malformed host payload'); },
    };

    // A rejection here would fail the host's before_prompt_build hook and drop the
    // shared injection for the turn; the hook's own resolution is fail-open.
    await expect(
      hostRuntime.dispatchBeforePromptBuild(malformed, { workspaceDir: '/tmp/ws', sessionId: 'sess-oc-3' }),
    ).resolves.toBeUndefined();
    expect(seenPromptContent).toBeUndefined();
    expect(seenTurnId).toBeUndefined();
  });
});
