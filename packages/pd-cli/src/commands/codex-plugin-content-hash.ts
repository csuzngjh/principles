/**
 * Codex plugin bundle fingerprint used by hook trust (Codex 0.164.0+).
 * Byte-for-byte the algorithm in codex-rs hooks/src/engine/plugin_fingerprint.rs:
 * hash every bundle entry except generated Python bytecode, .venv, and .egg-info.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { selectMarketplaceCacheVersionDir } from '../services/codex-plugin-install.js';

function excluded(name: string): boolean {
  return name === '__pycache__' || name === '.venv' || name.endsWith('.pyc') || name.endsWith('.egg-info');
}

export function codexPluginContentHash(root: string): string {
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory()) throw new Error('plugin root is not a directory');
  const hash = createHash('sha256');
  hash.update('codex-plugin-bundle-v1');
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const relative = path.relative(root, current);
    const base = relative.length === 0 ? '' : path.basename(relative);
    if (relative.length > 0 && excluded(base)) continue;
    const name = Buffer.from(relative, 'utf8');
    const nameLength = Buffer.alloc(8);
    nameLength.writeBigUInt64LE(BigInt(name.length));
    hash.update(nameLength);
    hash.update(name);
    const metadata = fs.lstatSync(current);
    if (metadata.isDirectory()) {
      hash.update('directory');
      const entries = fs.readdirSync(current).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry !== undefined) pending.push(path.join(current, entry));
      }
    } else if (metadata.isFile()) {
      hash.update('file');
      const length = Buffer.alloc(8);
      length.writeBigUInt64LE(BigInt(metadata.size));
      hash.update(length);
      const bytes = fs.readFileSync(current);
      if (bytes.length !== metadata.size) throw new Error('plugin file changed while fingerprinting');
      hash.update(bytes);
    } else {
      throw new Error(`unsupported plugin entry type: ${current}`);
    }
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Current fingerprint of the marketplace plugin Codex actually loads. */
export function readInstalledCodexPluginContentHash(codexHome: string): { ok: true; hash: string } | { ok: false; reason: string } {
  const selected = selectMarketplaceCacheVersionDir(codexHome);
  if (selected === null) return { ok: false, reason: 'plugin_cache_missing' };
  const root = path.join(codexHome, 'plugins', 'cache', 'principles', 'principles-disciple', selected.dirName);
  try {
    return { ok: true, hash: codexPluginContentHash(root) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message.slice(0, 160) : 'plugin_content_unreadable' };
  }
}
