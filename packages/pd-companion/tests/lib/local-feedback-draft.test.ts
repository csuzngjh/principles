import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, copyFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localFeedbackDraftStore, type LocalDraftCryptor } from '../../src/lib/local-feedback-draft.js';

let dir: string;
let key: Buffer;
// Production at-rest protection is not implemented here. The fixture uses
// authenticated encryption so storage tests exercise wrong-key/corrupt reads.
const cryptor: LocalDraftCryptor = {
  available: () => true,
  encrypt(plaintext) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  },
  decrypt(bytes) {
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
  },
};
const comment = 'Synthetic only: ask before removing footage.';
let home: string;
const scope = (name: string) => () => ({ workspaceDir: join(home, name), stateDbPath: join(home, name, 'state.db') });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pd-companion-feedback-'));
  dir = join(home, 'private');
  mkdirSync(dir);
  for (const name of ['A', 'B']) {
    mkdirSync(join(home, name));
    writeFileSync(join(home, name, 'state.db'), '');
  }
  key = randomBytes(32);
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe('private Companion feedback draft, never a Pain submission', () => {
  it('open and read write nothing; explicit save is private, not recorded, and reopens', () => {
    expect(localFeedbackDraftStore(dir, scope('A'), cryptor).read()).toEqual({ state: 'empty' });
    expect(readdirSync(dir)).toEqual([]);
    expect(localFeedbackDraftStore(dir, scope('A'), cryptor).saveExplicitText(comment, null)).toMatchObject({ state: 'draft_saved_not_recorded', text: comment });
    const [file] = readdirSync(dir);
    expect(readFileSync(join(dir, file!)).includes(Buffer.from(comment))).toBe(false);
    expect(localFeedbackDraftStore(dir, scope('A'), cryptor).read()).toMatchObject({ state: 'draft_saved_not_recorded', text: comment });
    expect(localFeedbackDraftStore(dir, scope('B'), cryptor).read()).toEqual({ state: 'empty' });
  });

  it('does not replace an existing draft when the device key is unavailable or wrong', () => {
    localFeedbackDraftStore(dir, scope('A'), cryptor).saveExplicitText(comment, null);
    const [file] = readdirSync(dir);
    const before = readFileSync(join(dir, file!));
    expect(localFeedbackDraftStore(dir, scope('A'), { ...cryptor, available: () => false }).saveExplicitText('new', null)).toEqual({ state: 'unavailable' });
    key = randomBytes(32);
    expect(localFeedbackDraftStore(dir, scope('A'), cryptor).saveExplicitText('new', null)).toEqual({ state: 'unavailable' });
    expect(readFileSync(join(dir, file!))).toEqual(before);
  });

  it('a copied draft is not accepted in a different workspace or overwritten', () => {
    localFeedbackDraftStore(dir, scope('A'), cryptor).saveExplicitText(comment, null);
    const [first] = readdirSync(dir);
    const other = localFeedbackDraftStore(dir, scope('B'), cryptor);
    other.saveExplicitText('A different workspace draft.', null);
    const second = readdirSync(dir).find((file) => file !== first)!;
    copyFileSync(join(dir, first!), join(dir, second));
    const before = readFileSync(join(dir, second));
    expect(other.read()).toEqual({ state: 'unavailable' });
    expect(other.saveExplicitText('new', null)).toEqual({ state: 'unavailable' });
    expect(readFileSync(join(dir, second))).toEqual(before);
  });

  it('rejects empty and oversized text without creating a draft', () => {
    const store = localFeedbackDraftStore(dir, scope('A'), cryptor);
    expect(store.saveExplicitText('   ', null)).toEqual({ state: 'unavailable' });
    expect(store.saveExplicitText('x'.repeat(501), null)).toEqual({ state: 'unavailable' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('rejects stale editor revisions and preserves the newly saved version', () => {
    const a = localFeedbackDraftStore(dir, scope('A'), cryptor);
    const b = localFeedbackDraftStore(dir, scope('A'), cryptor);
    const original = a.saveExplicitText(comment, null);
    if (original.state !== 'draft_saved_not_recorded') throw new Error('first draft not written');
    expect(b.read()).toEqual(original);
    const next = a.saveExplicitText('New edit.', original.revision);
    expect(next).toMatchObject({ state: 'draft_saved_not_recorded', text: 'New edit.' });
    expect(b.saveExplicitText('Old window edit.', original.revision)).toEqual({ state: 'draft_changed' });
    expect(b.saveExplicitText('Old empty window edit.', null)).toEqual({ state: 'draft_changed' });
    expect(b.read()).toEqual(next);
  });

  it('fails closed for absent private root, unknown scope, replaced DB or external DB', () => {
    const store = localFeedbackDraftStore(dir, scope('A'), cryptor);
    const original = store.saveExplicitText(comment, null);
    if (original.state !== 'draft_saved_not_recorded') throw new Error('first draft not written');
    const [saved] = readdirSync(dir);
    const snapshot = readFileSync(join(dir, saved!));
    expect(localFeedbackDraftStore(join(home, 'absent'), scope('A'), cryptor).read()).toEqual({ state: 'unavailable' });
    expect(localFeedbackDraftStore(dir, () => null, cryptor).read()).toEqual({ state: 'unavailable' });
    expect(localFeedbackDraftStore(dir, () => ({ ...scope('A')(), stateDbPath: scope('B')().stateDbPath }), cryptor).read()).toEqual({ state: 'unavailable' });
    const db = scope('A')().stateDbPath;
    renameSync(db, db + '.before');
    writeFileSync(db, '');
    expect(store.read()).toEqual({ state: 'unavailable' });
    expect(store.saveExplicitText('Old DB edit.', original.revision)).toEqual({ state: 'unavailable' });
    expect(localFeedbackDraftStore(dir, scope('A'), cryptor).read()).toEqual({ state: 'empty' });
    expect(readFileSync(join(dir, saved!))).toEqual(snapshot);
  });


  it('a previously empty editor cannot save into another newly selected workspace', () => {
    let selected = 'A';
    const openOldWindow = localFeedbackDraftStore(dir, () => scope(selected)(), cryptor);
    expect(openOldWindow.read()).toEqual({ state: 'empty' });
    selected = 'B';
    expect(openOldWindow.saveExplicitText(comment, null)).toEqual({ state: 'unavailable' });
    expect(readdirSync(dir)).toEqual([]);
  });


  it('keeps ad hoc saves separate and privately reopens the exact pending plan until recorded', () => {
    const real = localFeedbackDraftStore(dir, scope('A'), cryptor);
    const draft = real.saveExplicitText(comment, null);
    if (draft.state !== 'draft_saved_not_recorded') throw new Error('expected draft');
    expect(real.readInternal().submission).toBeUndefined();
    const pending = real.stageSubmit(comment, draft.revision, 'opaque original PD operation');
    if (pending.state !== 'unconfirmed') throw new Error('expected pending');
    const reopened = localFeedbackDraftStore(dir, scope('A'), cryptor);
    expect(reopened.read()).toEqual({state:'unconfirmed',text:comment,revision:pending.revision});
    expect(reopened.readInternal().submission).toEqual({stage:'unconfirmed',plan:'opaque original PD operation'});
    expect(reopened.saveExplicitText('new attempt',pending.revision)).toEqual({state:'draft_changed'});
    expect(localFeedbackDraftStore(dir,scope('B'),cryptor).read()).toEqual({state:'empty'});
    const recorded = reopened.markRecorded(comment,pending.revision);
    if (recorded.state !== 'recorded') throw new Error('expected receipt');
    expect(reopened.read()).toEqual(recorded);
    expect(reopened.readInternal().submission).toEqual({stage:'recorded'});
    expect(reopened.saveExplicitText(comment,recorded.revision)).toMatchObject({state:'draft_saved_not_recorded'});
    expect(reopened.readInternal().submission).toBeUndefined();
  });


  it('archives a terminal unconfirmed original and starts a genuinely empty draft', () => {
    const store = localFeedbackDraftStore(dir, scope('A'), cryptor);
    const pending = store.stageSubmit(comment,null,'opaque original');
    if (pending.state !== 'unconfirmed') throw new Error('expected pending');
    const terminal = store.markTerminal(comment,pending.revision);
    if (terminal.state !== 'terminal') throw new Error('expected terminal');
    expect(store.saveExplicitText('replacement',terminal.revision)).toEqual({state:'draft_changed'});
    expect(store.archiveTerminal(terminal.revision)).toEqual({state:'empty',previous:comment});
    const reopened = localFeedbackDraftStore(dir,scope('A'),cryptor);
    expect(reopened.read()).toEqual({state:'empty',previous:comment});
    expect(reopened.readInternal().submission).toBeUndefined();
    expect(localFeedbackDraftStore(dir,scope('B'),cryptor).read()).toEqual({state:'empty'});
  });

});
