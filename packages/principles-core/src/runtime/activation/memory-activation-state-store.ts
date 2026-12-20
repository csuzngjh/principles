import type { ActivationStateReadModel, ActivationStatusRecord, PIArtifactSnapshot, ActivationArtifactReadModel } from './activation-types.js';
import { assertChannelActionLegal } from './activation-transitions.js';

export class MemoryActivationStateStore implements ActivationStateReadModel {
  private readonly activations = new Map<string, ActivationStatusRecord>();

  async getActivationStatus(idempotencyKey: string): Promise<ActivationStatusRecord | null> {
    // Bug-Q fix: filter out deactivated records so dispatcher allows re-activation.
    // Mirrors SqliteActivationStateStore's `WHERE deactivated_at IS NULL` clause.
    const record = this.activations.get(idempotencyKey);
    if (!record || record.deactivatedAt !== null) return null;
    return record;
  }

  async recordActivation(record: ActivationStatusRecord): Promise<void> {
    assertChannelActionLegal(record.channel, record.action);
    const existing = this.activations.get(record.idempotencyKey);
    if (existing && existing.deactivatedAt === null) {
      throw new Error(
        `Activation transition guard refused overwrite of active activation '${existing.activationId}' under idempotency_key '${record.idempotencyKey}'`,
      );
    }
    this.activations.set(record.idempotencyKey, record);
  }

  async listPromptActivations(includeDeactivated = false): Promise<ActivationStatusRecord[]> {
    const result: ActivationStatusRecord[] = [];
    for (const record of this.activations.values()) {
      if (record.channel === 'prompt' && (includeDeactivated || record.deactivatedAt === null)) {
        result.push(record);
      }
    }
    return result.sort((a, b) => a.activatedAt.localeCompare(b.activatedAt));
  }

  async listCodeToolHookActivations(includeDeactivated = false): Promise<ActivationStatusRecord[]> {
    const result: ActivationStatusRecord[] = [];
    for (const record of this.activations.values()) {
      if (record.channel === 'code_tool_hook' && (includeDeactivated || record.deactivatedAt === null)) {
        result.push(record);
      }
    }
    return result.sort((a, b) => a.activatedAt.localeCompare(b.activatedAt));
  }

  async listAllActivations(): Promise<ActivationStatusRecord[]> {
    const result: ActivationStatusRecord[] = [];
    for (const record of this.activations.values()) {
      result.push(record);
    }
    return result.sort((a, b) => a.activatedAt.localeCompare(b.activatedAt));
  }

  async deactivateActivation(activationId: string, deactivatedAt: string): Promise<boolean> {
    for (const [key, record] of this.activations.entries()) {
      if (record.activationId === activationId && record.deactivatedAt === null) {
        this.activations.set(key, { ...record, deactivatedAt });
        return true;
      }
    }
    return false;
  }
}

export class MemoryArtifactReadModel implements ActivationArtifactReadModel {
  private readonly artifacts = new Map<string, PIArtifactSnapshot>();

  addArtifact(artifact: PIArtifactSnapshot): void {
    this.artifacts.set(artifact.artifactId, artifact);
  }

  async getArtifactById(artifactId: string): Promise<PIArtifactSnapshot | null> {
    return this.artifacts.get(artifactId) ?? null;
  }
}
