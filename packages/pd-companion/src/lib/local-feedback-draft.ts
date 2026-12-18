import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

/** Private Companion-side drafts. Not a Pain operation or an Owner grant.
 * The future native window supplies the physical workspace, never a URL or host payload.
 * The cryptor is local at-rest protection, not authentication or authorization. */
export interface LocalDraftCryptor {
  available(): boolean;
  encrypt(plaintext: string): Buffer;
  decrypt(ciphertext: Buffer): string;
}

export type LocalFeedbackDraftView =
  | { state: 'empty' }
  | { state: 'unavailable' }
  | { state: 'draft_saved_not_recorded'; text: string; revision: string };

export type LocalFeedbackDraftSave = LocalFeedbackDraftView | { state: 'draft_changed' };

/** Paths come from the Companion main process's current physical selection
 * and canonical runtime storage resolver, never the rendered form. */
export type LocalDraftScopeReader = () => { workspaceDir: string; stateDbPath: string } | null;

const MAX_TEXT = 500;
const MAX_BYTES = 16_384;

function absent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT';
}

function hasDraftFields(value: unknown): value is { version: unknown; boundScope: unknown; text: unknown; revision: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 4
    && Object.hasOwn(value, 'version') && Object.hasOwn(value, 'boundScope')
    && Object.hasOwn(value, 'text') && Object.hasOwn(value, 'revision');
}

function validText(text: unknown): text is string {
  return typeof text === 'string' && text.length <= MAX_TEXT && text.trim().length > 0;
}

/** For the single-instance Companion MAIN process only. The read+compare+
 * replace sequence below is synchronous: all its editor windows use this
 * same sequence. Not a lock against outside same-user writers. */
export function localFeedbackDraftStore(privateDir: string, readCurrentScope: LocalDraftScopeReader, cryptor: LocalDraftCryptor) {
  function context() {
    try {
      const current = readCurrentScope();
      if (current === null || !cryptor.available()) return null;
      const dir = lstatSync(privateDir, { bigint: true });
      if (!dir.isDirectory() || dir.isSymbolicLink()) return null;
      const workspace = realpathSync.native(current.workspaceDir);
      const db = realpathSync.native(current.stateDbPath);
      const dbRelative = relative(workspace, db);
      if (!dbRelative || isAbsolute(dbRelative) || dbRelative === '..' || dbRelative.startsWith('..' + sep)) return null;
      const dbStat = lstatSync(db, { bigint: true });
      if (!dbStat.isFile() || dbStat.ino === 0n) return null;
      const scope = createHash('sha256').update('pd.feedback-draft.v2\0').update(workspace)
        .update('\0' + dbStat.dev + ':' + dbStat.ino).digest('hex');
      return { scope, boundary: dir.dev + ':' + dir.ino, location: join(privateDir, 'feedback-draft-' + scope + '.bin') };
    } catch {
      return null;
    }
  }

  const bound = context();
  function currentBoundContext() {
    const current = context();
    return bound !== null && current !== null && current.scope === bound.scope && current.boundary === bound.boundary
      ? current
      : null;
  }

  type Context = NonNullable<ReturnType<typeof context>>;
  function readAt({ scope, location }: Context): LocalFeedbackDraftView {
    let fd: number | undefined;
    try {
      const entry = lstatSync(location);
      if (!entry.isFile() || entry.isSymbolicLink() || entry.size <= 0 || entry.size > MAX_BYTES) return { state: 'unavailable' };
      fd = openSync(location, 'r');
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || opened.size !== entry.size) return { state: 'unavailable' };
      const buffer = Buffer.alloc(entry.size);
      if (readSync(fd, buffer, 0, buffer.length, 0) !== buffer.length || fstatSync(fd).size !== entry.size) return { state: 'unavailable' };
      const payload: unknown = JSON.parse(cryptor.decrypt(buffer));
      if (!hasDraftFields(payload)) return { state: 'unavailable' };
      const { version, boundScope, text, revision } = payload;
      return version === 2 && boundScope === scope && validText(text)
        && typeof revision === 'string' && /^[0-9a-f-]{36}$/u.test(revision)
        ? { state: 'draft_saved_not_recorded', text, revision }
        : { state: 'unavailable' };
    } catch (error) {
      return fd === undefined && absent(error) ? { state: 'empty' } : { state: 'unavailable' };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function read(): LocalFeedbackDraftView {
    const current = currentBoundContext();
    return current === null ? { state: 'unavailable' } : readAt(current);
  }

  function saveExplicitText(text: string, expectedRevision: string | null): LocalFeedbackDraftSave {
    if (!validText(text)) return { state: 'unavailable' };
    let temporary: string | undefined;
    let fd: number | undefined;
    try {
      const current = currentBoundContext();
      if (current === null) return { state: 'unavailable' };
      const { scope, location } = current;
      const prior = readAt(current);
      if (prior.state === 'unavailable') return prior;
      if ((prior.state === 'empty' ? null : prior.revision) !== expectedRevision) return { state: 'draft_changed' };
      const revision = randomUUID();
      const encrypted = cryptor.encrypt(JSON.stringify({ version: 2, boundScope: scope, text, revision }));
      if (!Buffer.isBuffer(encrypted) || encrypted.length <= 0 || encrypted.length > MAX_BYTES) return { state: 'unavailable' };
      const pending = location + '.' + randomUUID() + '.tmp';
      fd = openSync(pending, 'wx', 0o600);
      temporary = pending;
      writeFileSync(fd, encrypted);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      const latest = currentBoundContext();
      if (latest === null) return { state: 'unavailable' };
      const checked = readAt(latest);
      if (checked.state === 'unavailable') return checked;
      if ((checked.state === 'empty' ? null : checked.revision) !== expectedRevision) return { state: 'draft_changed' };
      renameSync(temporary, location);
      temporary = undefined;
      return { state: 'draft_saved_not_recorded', text, revision };
    } catch {
      return { state: 'unavailable' };
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (temporary !== undefined) {
        try { unlinkSync(temporary); } catch { /* Scratch belonged to only this attempted save. */ }
      }
    }
  }

  return { read, saveExplicitText, isCurrentBinding: () => currentBoundContext() !== null };
}
