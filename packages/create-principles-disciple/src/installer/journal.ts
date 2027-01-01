import { existsSync, readFileSync } from 'fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { t } from '../i18n.js';
import { getPdDir } from '../mvp-config.js';
import { parseEmbeddedProductIdentity, ProductIdentityError } from '../update/product-identity.js';
import { appendJournalTransition, type ReleaseMetadataDigestSource, type TransactionState } from '../update/transaction-journal.js';
import type { PostInstallGuidance } from '../install-summary.js';

/** Observability record for one installer transaction (ADR-0024 D-2). */
export interface InstallJournalRecord {
  readonly transactionId: string;
  /** Journal file: `~/.pd/transactions/<transactionId>.jsonl` (D-6, runtime scope). */
  readonly journalPath: string;
  /** True when a mid-flight journal append failed (Tier-2 degradation) and
   * later transitions were skipped — the backup/restore safety net remained
   * authoritative for this transaction. */
  readonly degraded: boolean;
}

// ---------------------------------------------------------------------------
// ADR-0024 D-2 (PRI-664): transaction journal integration.
//
// The installer already owned digest verification, backup/rename-swap and
// failure recovery; what it lacked was an auditable transaction lifecycle.
// This glue reuses the EXISTING transaction journal (update/transaction-
// journal.ts — one JSONL file per transaction under ~/.pd/transactions/,
// journal-first append+fsync ordering). No new journal system, no history
// duplication (D-7 convergence stays with the console-side task).
//
// Journal failure policy (documented in
// docs/architecture/installer-journal-integration-analysis.md §3.2):
// - Tier 1 — the FIRST ('planned') append fails before any mutation:
//   the caller REFUSES to install (fail loud, zero side effects).
// - Tier 2 — a later append fails mid-mutation: degrade (log + mark +
//   skip further appends) and continue under the backup/restore safety
//   net, which does not depend on the journal. Journal failure must not
//   brick the installation.
// ---------------------------------------------------------------------------

export interface InstallerJournal {
  readonly transactionId: string;
  readonly journalPath: string;
  readonly releaseId: string;
  readonly productVersion: string;
  /**
   * PRI-926: the version the update started FROM. ReleaseManager apply only —
   * the active record's productVersion at plan time, journaled once on the
   * planned transition. Absent for installer-initiated (install-*)
   * transactions, which are not Owner-facing update history.
   */
  readonly preUpdateProductVersion?: string;
  /**
   * Embedded product identity (SPEC §12): the payload's stamped source commit.
   * Null = the payload carries no embedded identity (legacy shape) — provenance
   * is then visibly unavailable in journal/active.json, never faked.
   */
  readonly sourceCommit: string | null;
  /**
   * Provenance of `productVersion`: `embedded` (installer read the payload's
   * stamp) or `signed_channel` (ReleaseManager adopted a signed release).
   * These are the only two producible values — see `InstallerProductVersionSource`.
   */
  readonly productVersionSource: InstallerProductVersionSource;
  readonly releaseMetadataDigest: string;
  /** PRI-664 review: provenance of releaseMetadataDigest ('manifest' | 'package_manifest' | 'fallback' | 'signed_channel'). */
  readonly releaseMetadataDigestSource: ReleaseMetadataDigestSource;
  /**
   * PRI-698 Phase 1: dual-slot generation continuity. Standalone installs keep
   * the historical `1`; an externally adopted transaction (ReleaseManager
   * apply orchestration) supplies activeRecord.generation + 1.
   */
  readonly generation: number;
  degraded: boolean;
  /** Last successfully journaled state — the `from` for failure-path transitions. */
  lastState: TransactionState | null;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Identity of the payload being installed (SPEC §12). The PRODUCT VERSION comes
 * only from the EMBEDDED identity stamp (`_release/product-identity.json`,
 * written by the asset build BEFORE the artifact bytes were hashed) — there is
 * no manifest fallback for it any more, and a payload without a stamp is
 * refused rather than guessed (contract below).
 *
 * `releaseMetadataDigest` keeps its own, unrelated provenance ladder
 * (`manifest` → `package_manifest` → `fallback`): that digest is an integrity
 * marker whose source is a REAL fact, so the journal never stores a placeholder
 * where a verifiable value is available (same discipline as
 * legacy-migration.ts), and the last-resort `fallback` hashes the literal
 * reason string only to satisfy the journal's 64-hex format requirement.
 * Nothing in that ladder may be promoted to the product version.
 *
 * PRI-709 P0-2 (PRI-698 audit F-1): without an embedded stamp the installer
 * once derived `productVersion` from a component package manifest — the
 * exact promotion of a diagnostic to product authority that stamped every
 * legacy-installer machine with `bundled-1.74.1-*` (PRI-874).
 *
 * Embedded-stamp contract (fail-closed, rc-2/rc-3): the payload MUST carry
 * `_release/product-identity.json`. A PRESENT but malformed stamp throws
 * BEFORE any install mutation (the caller journals `planned` before the
 * first filesystem mutation, so a throw here leaves the runtime untouched).
 * A MISSING stamp now throws too — component manifest versions are
 * diagnostics and are never promoted to the product version. Only
 * train/asset builds stamp their payloads (PRI-874 publish guards); a tree
 * without a stamp is not an installable release.
 */
/**
 * The ONLY producible product-version provenances:
 * - `embedded`       — the installer read the payload's `_release/product-identity.json`;
 * - `signed_channel` — ReleaseManager adopted a signed release document.
 *
 * PRI-874 review: `package_manifest` and `unavailable` were dropped. Once the
 * component-manifest fallback was deleted, no production seam could return
 * either value, so advertising them described a branch no seam can reach (the
 * ERR-099 class this repository's error index forbids). This is a compile-time
 * narrowing only: the value lives in the in-memory installer transaction and is
 * NOT part of the persisted journal/active.json schema, so no stored row is
 * reinterpreted.
 */
export type InstallerProductVersionSource = 'embedded' | 'signed_channel';

export interface InstallerPayloadIdentity {
  readonly productVersion: string;
  readonly sourceCommit: string | null;
  readonly productVersionSource: InstallerProductVersionSource;
  readonly releaseMetadataDigest: string;
  readonly releaseMetadataDigestSource: ReleaseMetadataDigestSource;
}

export function resolveInstallerPayloadIdentity(pluginDir: string): InstallerPayloadIdentity {
  const pdCliPkgPath = path.join(pluginDir, 'pd-cli', 'package.json');
  const assetManifestPath = path.join(pluginDir, '_release', 'manifest.json');
  const embeddedIdentityPath = path.join(pluginDir, '_release', 'product-identity.json');
  let releaseMetadataDigest: string;
  let releaseMetadataDigestSource: ReleaseMetadataDigestSource;
  if (existsSync(assetManifestPath)) {
    releaseMetadataDigest = sha256File(assetManifestPath);
    releaseMetadataDigestSource = 'manifest';
  } else if (existsSync(pdCliPkgPath)) {
    releaseMetadataDigest = sha256File(pdCliPkgPath);
    releaseMetadataDigestSource = 'package_manifest';
  } else {
    releaseMetadataDigest = createHash('sha256').update('installer-payload-missing-identity').digest('hex');
    releaseMetadataDigestSource = 'fallback';
  }
  if (existsSync(embeddedIdentityPath)) {
    // Present stamp: strict validation, no fallback. A malformed identity must
    // stop the install before it mutates anything rather than journal a guess.
    let embeddedValue: unknown;
    try {
      embeddedValue = JSON.parse(readFileSync(embeddedIdentityPath, 'utf8')) as unknown;
    } catch (error) {
      throw new ProductIdentityError(
        'productIdentity',
        `The release payload's embedded product identity is not valid JSON (${embeddedIdentityPath}): `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const embedded = parseEmbeddedProductIdentity(embeddedValue);
    return {
      productVersion: embedded.productVersion,
      sourceCommit: embedded.sourceCommit,
      productVersionSource: 'embedded',
      releaseMetadataDigest,
      releaseMetadataDigestSource,
    };
  }
  // PRI-874: no embedded identity → refuse the install. A component manifest
  // version is a diagnostic and is never promoted to the product version
  // (rc-3 fail-loud; this legacy fallback is what produced the
  // `bundled-1.74.1-*` downgrades). The digest computed above keeps its
  // provenance label for journals of refused attempts.
  throw new ProductIdentityError(
    'productIdentity',
    `The release payload has no embedded product identity (missing: ${embeddedIdentityPath}). `
    + 'Component manifest versions are diagnostics and are never the product version, so the install is refused. '
    + 'Next action: install a payload produced by the release train or build-release-asset (both stamp _release/product-identity.json).',
  );
}

/** Opens one installer transaction: `~/.pd/transactions/<transactionId>.jsonl`. */
export function beginInstallerJournal(pluginDir: string, preResolvedIdentity?: InstallerPayloadIdentity): InstallerJournal {
  // PRI-874 review: `install()` resolves the identity as a PRE-FLIGHT (before
  // the gateway is stopped or the workspace is created) and hands the result
  // here, so the identity is computed exactly once and the journal cannot
  // disagree with what the pre-flight validated. Callers that open a journal
  // directly (tests, ReleaseManager adoption) keep the old single-argument
  // behavior and resolve inside this function.
  const { productVersion, sourceCommit, productVersionSource, releaseMetadataDigest, releaseMetadataDigestSource } = preResolvedIdentity ?? resolveInstallerPayloadIdentity(pluginDir);
  const transactionId = `install-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const journalPath = path.join(getPdDir(), 'transactions', `${transactionId}.jsonl`);
  const releaseId = `bundled-${productVersion}-${releaseMetadataDigest.slice(0, 12)}`;
  return { transactionId, journalPath, releaseId, productVersion, sourceCommit, productVersionSource, releaseMetadataDigest, releaseMetadataDigestSource, generation: 1, degraded: false, lastState: null };
}

/**
 * Append one transition durably (append + fsync) BEFORE the side effect it
 * describes. Throws on failure — the caller decides Tier-1 (refuse before
 * mutation) vs Tier-2 (degrade and continue).
 *
 * PRI-1376: the `confirmed` transition may additionally carry the per-host
 * post-update guidance (`postInstall`) so the Console update page can tell the
 * Owner which host needs which manual step — the journal is the transport
 * between the installer process (the only holder of the host results) and the
 * Console's transaction reader.
 */
// eslint-disable-next-line @typescript-eslint/max-params -- (from, to, detail, postInstall) mirrors the JournalTransition shape it appends
export function journalInstallerTransition(
  journal: InstallerJournal,
  from: TransactionState | null,
  to: TransactionState,
  detail: string,
  postInstall?: PostInstallGuidance,
): void {
  appendJournalTransition(journal.journalPath, {
    at: new Date().toISOString(),
    from,
    to,
    transactionId: journal.transactionId,
    releaseId: journal.releaseId,
    productVersion: journal.productVersion,
    // Embedded provenance only: legacy payloads without a stamp journal no
    // sourceCommit at all (the field's absence IS the visible unavailable
    // marker), so a strict reader never mistakes a fallback for a fact.
    ...(journal.sourceCommit !== null ? { sourceCommit: journal.sourceCommit } : {}),
    releaseMetadataDigest: journal.releaseMetadataDigest,
    releaseMetadataDigestSource: journal.releaseMetadataDigestSource,
    // PRI-698 Phase 1: standalone installs keep generation 1; an externally
    // adopted transaction (ReleaseManager apply) carries the dual-slot
    // generation chain forward (activeRecord.generation + 1).
    generation: journal.generation,
    detail,
    // PRI-1376: present ONLY when this install produced host guidance — the
    // field's absence is the visible "no per-host steps" marker (rc-9), never
    // an empty placeholder.
    ...(postInstall !== undefined ? { postInstall } : {}),
  });
  journal.lastState = to;
}

/** Tier-2 wrapper: on append failure, degrade (mark + warn) instead of throwing. */
// eslint-disable-next-line @typescript-eslint/max-params -- (from, to, detail, postInstall) mirrors the JournalTransition shape it appends
export function journalInstallerTransitionDegrading(
  journal: InstallerJournal,
  from: TransactionState | null,
  to: TransactionState,
  detail: string,
  postInstall?: PostInstallGuidance,
): void {
  if (journal.degraded) return;
  try {
    journalInstallerTransition(journal, from, to, detail, postInstall);
  } catch (error) {
    journal.degraded = true;
    logger.error(
      `${t('journal_write_degraded').replace('{stage}', to)} ${t('journal_write_detail')} `
      + `${t('install_detail')}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function installerJournalRecord(journal: InstallerJournal): InstallJournalRecord {
  return { transactionId: journal.transactionId, journalPath: journal.journalPath, degraded: journal.degraded };
}
