import { realpathSync } from 'node:fs';
import { SqliteConnection, computeFeatureFlagsFromConfig } from '@principles/core/runtime';
import {
  decisionRegistrationSchema, digestDecisionRegistrationInput, isDecisionRegistrationEnabledForHost,
  loadPdConfigForPlugin, readHostDecisionAttestation, registerModeDeclaration,
} from '@principles/host-runtime';
import type { OpenClawPluginApi } from '../openclaw-sdk.js';
import { validateWorkspaceDir } from '../core/workspace-dir-validation.js';
import { OPENCLAW_DECISION_REGISTER_TOOL_NAME as name } from './pain-receipt-fallback.js';

function enabled(dir: string) {
  const config = loadPdConfigForPlugin(dir);
  return config.ok && computeFeatureFlagsFromConfig(config.effective).flags.host_identity_minimal_metadata?.enabled === true
    && isDecisionRegistrationEnabledForHost(dir, 'openclaw');
}

function receipt(details: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
}

export function registerNativeDecisionTool(api: OpenClawPluginApi): void {
  if (typeof api.registerTool !== 'function') {
    api.logger.warn('[PD] OpenClaw decision registration unsupported_for_pre_action');
    return;
  }
  api.registerTool(({ workspaceDir, sessionId }) => {
    if (!sessionId || !workspaceDir || validateWorkspaceDir(workspaceDir)) return null;
    let dir: string;
    try {
      dir = realpathSync.native(workspaceDir);
      if (!enabled(dir)) return null;
    } catch {
      api.logger.warn('[PD] decision workspace unavailable');
      return null;
    }
    return {
      name,
      description: 'Record a consequential choice and its basis before acting. Skip routine tasks. Registration grants no permission. Never include secrets or private reasoning.',
      parameters: decisionRegistrationSchema,
      async execute(callId, input, signal) {
        let connection: SqliteConnection | undefined;
        try {
          const read = () => readHostDecisionAttestation({
            governanceWorkspace: dir, host: 'openclaw', sessionId, callId, request: input,
          });
          const proof = read();
          if (signal?.aborted || !enabled(dir) || proof.status !== 'attested' || proof.attestation.projectRoot !== dir) {
            return receipt({ status: 'refused', reason: 'identity_unverified', nextAction: 'Continue only independently authorized work.' });
          }
          connection = new SqliteConnection({ workspaceDir: dir, readonly: false, bootstrapIfMissing: false });
          const invocationKey = proof.attestation.key;
          return receipt(await registerModeDeclaration({
            connection, governanceWorkspace: dir, host: 'openclaw', projectRoot: dir, sessionId, input,
            ...(signal ? { signal } : {}),
            source: { invocationKey, requestDigest: digestDecisionRegistrationInput(input) },
            stillAuthorized: () => {
              const current = read();
              return current.status === 'attested' && current.attestation.key === invocationKey
                && current.attestation.projectRoot === dir && enabled(dir) && realpathSync.native(workspaceDir) === dir;
            },
          }));
        } catch {
          return receipt({ status: 'unavailable', reason: 'admission_unavailable', nextAction: 'Check the workspace and retry with the same call identity.' });
        } finally {
          connection?.close();
        }
      },
    };
  }, { name });
}
