import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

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
  | { state: 'draft_saved_not_recorded' | 'unconfirmed' | 'recorded' | 'terminal'; text: string; revision: string };

type WriteStage = { stage: 'unconfirmed'; plan: string } | { stage: 'recorded' | 'terminal' };
type DraftInternal = LocalFeedbackDraftView & { submission?: WriteStage };

export type LocalFeedbackDraftSave = LocalFeedbackDraftView | { state: 'draft_changed' };

/** Paths come from the Companion main process's current physical selection
 * and canonical runtime storage resolver, never the rendered form. */
export type LocalDraftScopeReader = () => { workspaceDir: string; stateDbPath: string } | null;

const MAX_TEXT = 500;
const MAX_BYTES = 16_384;

function absent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT';
}

function hasDraftFields(value: unknown): value is { version: unknown; boundScope: unknown; text: unknown; revision: unknown; submission?: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && (Object.keys(value).length === 4 || (Object.keys(value).length === 5 && Object.hasOwn(value, 'submission')))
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
  function readAt({ scope, location }: Context): DraftInternal {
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
      const { version, boundScope, text, revision, submission } = payload;
      if (version !== 2 || boundScope !== scope || !validText(text)
        || typeof revision !== 'string' || !/^[0-9a-f-]{36}$/u.test(revision)) return { state: 'unavailable' };
      if (submission === undefined) return { state: 'draft_saved_not_recorded', text, revision };
      if (typeof submission !== 'object' || submission === null || Array.isArray(submission)) return { state: 'unavailable' };
      const stage: unknown = Reflect.get(submission, 'stage');
      const plan: unknown = Reflect.get(submission, 'plan');
      if (stage === 'unconfirmed' && typeof plan === 'string' && plan.length > 0 && plan.length <= 4608) {
        return { state: 'unconfirmed', text, revision, submission: { stage, plan } };
      }
      return (stage === 'recorded' || stage === 'terminal') && Object.keys(submission).length === 1
        ? { state: stage, text, revision, submission: { stage } } : { state: 'unavailable' };
    } catch (error) {
      return fd === undefined && absent(error) ? { state: 'empty' } : { state: 'unavailable' };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function readInternal(): DraftInternal {
    const current = currentBoundContext();
    return current === null ? { state: 'unavailable' } : readAt(current);
  }

  function read(): LocalFeedbackDraftView & { previous?: string } {
    const current = currentBoundContext();
    if (!current) return {state:'unavailable'};
    const view = readAt(current);
    if (view.state === 'unavailable') return {state:'unavailable'};
    let previous: string | undefined;
    try {
      const prefix = basename(current.location) + '.closed-';
      const archive = readdirSync(dirname(current.location)).filter(name => name.startsWith(prefix)
        && /^[1-9][0-9]{12}-[a-f0-9-]{36}$/u.test(name.slice(prefix.length))).sort().at(-1);
      if (archive) {
        const old = readAt({...current,location:join(dirname(current.location),archive)});
        if (old.state === 'terminal') previous = old.text;
      }
    } catch { /* Unavailable history must not hide a valid current draft. */ }
    const history = previous === undefined ? {} : {previous};
    return view.state === 'empty' ? { state:'empty', ...history } : { state:view.state,text:view.text,revision:view.revision,...history };
  }

  function archiveTerminal(revision: string): LocalFeedbackDraftSave {
    try {
      const current = currentBoundContext();
      if (!current) return {state:'unavailable'};
      const prior = readAt(current);
      if (prior.state !== 'terminal' || prior.revision !== revision) return {state:'draft_changed'};
      renameSync(current.location,current.location + '.closed-' + Date.now() + '-' + revision);
      return read();
    } catch { return {state:'unavailable'}; }
  }

  function writeDraft(text: string, expectedRevision: string | null, submission?: WriteStage): LocalFeedbackDraftSave {
    if (!validText(text)) return { state: 'unavailable' };
    let temporary: string | undefined;
    let fd: number | undefined;
    try {
      const current = currentBoundContext();
      if (current === null) return { state: 'unavailable' };
      const { scope, location } = current;
      const prior = readAt(current);
      if (prior.state === 'unavailable') return {state:'unavailable'};
      if (prior.state === 'terminal' || (prior.state === 'unconfirmed' && submission?.stage !== 'recorded' && submission?.stage !== 'terminal')) return {state:'draft_changed'};
      if ((prior.state === 'empty' ? null : prior.revision) !== expectedRevision) return { state: 'draft_changed' };
      const revision = randomUUID();
      const encrypted = cryptor.encrypt(JSON.stringify({ version: 2, boundScope: scope, text, revision, ...(submission ? { submission } : {}) }));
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
      if (checked.state === 'unavailable') return {state:'unavailable'};
      if ((checked.state === 'empty' ? null : checked.revision) !== expectedRevision) return { state: 'draft_changed' };
      renameSync(temporary, location);
      temporary = undefined;
      return { state: submission?.stage ?? 'draft_saved_not_recorded', text, revision };
    } catch {
      return { state: 'unavailable' };
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (temporary !== undefined) {
        try { unlinkSync(temporary); } catch { /* Scratch belonged to only this attempted save. */ }
      }
    }
  }

  return { read, readInternal, saveExplicitText: (text: string, revision: string | null) => writeDraft(text, revision),
    stageSubmit: (text: string, revision: string | null, plan: string) => writeDraft(text, revision, {stage:'unconfirmed',plan}),
    markRecorded: (text: string, revision: string) => writeDraft(text, revision, {stage:'recorded'}),
    markTerminal: (text: string, revision: string) => writeDraft(text, revision, {stage:'terminal'}), archiveTerminal,
    isCurrentBinding: () => currentBoundContext() !== null };
}
