import { createHash } from 'node:crypto';
import path from 'node:path';

/** The target catalog and the individual rule projection must attest the same scope. */
export const ruleAttentionWorkspaceKey = (dir: string): string =>
  createHash('sha256').update(path.resolve(dir)).digest('hex');
