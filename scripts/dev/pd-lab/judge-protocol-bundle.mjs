#!/usr/bin/env node
/**
 * PD-Lab v0.2 S5: Minimal jp-pd-lab@1 protocol bundle assembler CLI.
 *
 * Strictly reuses scripts/dev/pd-lab/judge-protocol.mjs pure functions:
 * buildJudgePackage, swapJudgePackage, parseJudgeResponse, buildProtocolRecord,
 * validateProtocolRecord, checkPackageForLeaks.
 *
 * NEVER calls any external model API and NEVER uses legacy lab:eval/lab:summary.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildJudgePackage,
  swapJudgePackage,
  parseJudgeResponse,
  buildProtocolRecord,
  validateProtocolRecord,
  checkPackageForLeaks,
  judgePackageProblem,
} from './judge-protocol.mjs';

export const JUDGE_PROTOCOL_BUNDLE_SCHEMA = 'pd-lab-judge-protocol-bundle.v1';

const USAGE = [
  'usage: judge-protocol-bundle.mjs \\',
  '  --input <assembly-spec.json> --out <bundle.json> [--judgments-out <judgments.json>]',
].join('\n');

function bundleError(reason, nextAction, detail = {}, exitCode = 1) {
  const err = new Error(`${reason} [nextAction: ${nextAction}]`);
  err.reason = reason;
  err.nextAction = nextAction;
  err.detail = detail;
  err.exitCode = exitCode;
  return err;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw bundleError('invalid_argument', 'check CLI usage flags', { token }, 2);
    const key = token.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      throw bundleError('missing_option_value', `provide a value for --${key}`, { key }, 2);
    }
    options[key] = val;
    i += 1;
  }
  for (const req of ['input', 'out']) {
    if (!options[req]) throw bundleError('missing_required_option', `pass --${req}`, { option: req }, 2);
  }
  return options;
}

export function assembleJudgeProtocolBundle(spec) {
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.items) || spec.items.length === 0) {
    throw bundleError('invalid_assembly_spec', 'provide a JSON object with a non-empty items array', {}, 2);
  }
  const entries = [];
  const judgments = [];

  for (let i = 0; i < spec.items.length; i += 1) {
    const item = spec.items[i];
    if (!item || typeof item !== 'object') {
      throw bundleError('invalid_item', `items[${i}] must be an object`, { index: i });
    }
    let blindPackage = item.blindPackage;
    let secretBinding = item.secretBinding;
    if (!blindPackage && item.blindPackageInput) {
      const built = buildJudgePackage(item.blindPackageInput);
      if (!built.ok) {
        throw bundleError('blind_package_build_failed', 'fix blindPackageInput leaks or missing fields', {
          index: i,
          code: built.code,
          message: built.message,
          ...(Array.isArray(built.violations) ? { violations: built.violations } : {}),
        });
      }
      blindPackage = built.blindPackage;
      if (secretBinding !== undefined && (
        secretBinding?.packageId !== built.secretBinding.packageId
        || secretBinding?.displayOrder !== built.secretBinding.displayOrder
        || secretBinding?.identityMap?.A !== built.secretBinding.identityMap.A
        || secretBinding?.identityMap?.B !== built.secretBinding.identityMap.B
      )) {
        throw bundleError('secret_binding_conflict', 'use the package builder identity binding', { index: i });
      }
      secretBinding = built.secretBinding;
    }
    if (!blindPackage || typeof blindPackage !== 'object') {
      throw bundleError('missing_blind_package', `items[${i}] requires blindPackage or blindPackageInput`, { index: i });
    }
    const pkgProblem = judgePackageProblem(blindPackage);
    if (pkgProblem !== null) {
      throw bundleError('invalid_blind_package', 'fix the package structure and frozen protocol fields', { index: i, problem: pkgProblem });
    }
    if (!secretBinding || typeof secretBinding !== 'object') {
      throw bundleError('missing_secret_binding', `items[${i}] requires secretBinding`, { index: i });
    }
    if (item.swap === true) {
      const swappedPackageId = typeof item.swappedPackageId === 'string' && item.swappedPackageId.trim().length > 0
        ? item.swappedPackageId.trim()
        : `${blindPackage.packageId}-swap`;
      const swapped = swapJudgePackage(blindPackage, secretBinding, swappedPackageId);
      if (!swapped.ok) {
        throw bundleError('swap_failed', 'verify secretBinding and packageId before position swap', {
          index: i,
          code: swapped.code,
          message: swapped.message,
        });
      }
      blindPackage = swapped.blindPackage;
      secretBinding = swapped.secretBinding;
    }

    const violations = checkPackageForLeaks(blindPackage);
    if (violations.length > 0) {
      throw bundleError('blind_package_leak_detected', 'remove arm-identifying tokens before bundling', {
        index: i,
        violations,
      });
    }

    const noOutputFailure = item.attemptStatus === 'FAILED' && item.rawResponse === undefined;
    const parsed = noOutputFailure ? {} : parseJudgeResponse(item.rawResponse);
    if (!noOutputFailure && !parsed.ok) {
      throw bundleError('judge_response_parse_failed', 'reject malformed judge response; never coerce to TIE', {
        index: i,
        code: parsed.code,
        message: parsed.message,
      });
    }

    const record = buildProtocolRecord({
      judgmentId: item.judgmentId,
      assignmentKey: item.assignmentKey,
      attempt: item.attempt,
      ...(item.attemptStatus !== undefined ? { attemptStatus: item.attemptStatus } : {}),
      blindPackage,
      secretBinding,
      parsed,
      evidence: item.evidence ?? [],
      judgeModel: item.judgeModel,
      generatorModel: item.generatorModel,
      modelRelationDisclosure: item.modelRelationDisclosure,
      ...(item.judgeSlotId !== undefined ? { judgeSlotId: item.judgeSlotId } : {}),
    });

    const validation = validateProtocolRecord(record);
    if (!validation.ok) {
      throw bundleError('protocol_record_invalid', 'fix invalid protocol record fields', {
        index: i,
        problems: validation.problems,
      });
    }

    entries.push({
      blindPackage,
      secretBinding,
      rawResponse: item.rawResponse,
      record,
    });
    judgments.push(record);
  }

  const bundle = {
    schema: JUDGE_PROTOCOL_BUNDLE_SCHEMA,
    entries,
    ...(Array.isArray(spec.arbitrations) ? { arbitrations: spec.arbitrations } : {}),
    ...(spec.judgeSlots !== undefined ? { judgeSlots: spec.judgeSlots } : {}),
    ...(spec.assignments !== undefined ? { assignments: spec.assignments } : {}),
  };

  return { bundle, judgments };
}

const THIS_FILE = fileURLToPath(import.meta.url);

function isDirectCliRun() {
  return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(THIS_FILE);
}

if (isDirectCliRun()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const inputPath = path.resolve(opts.input);
    const outPath = path.resolve(opts.out);
    const judgmentsPath = opts['judgments-out'] ? path.resolve(opts['judgments-out']) : undefined;
    const pathKey = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
    if (judgmentsPath !== undefined && pathKey(judgmentsPath) === pathKey(outPath)) {
      throw bundleError('output_path_conflict', 'use separate bundle and judgments output paths', {}, 2);
    }
    const spec = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    const { bundle, judgments } = assembleJudgeProtocolBundle(spec);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmpOut = `${outPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpOut, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpOut, outPath);
    if (judgmentsPath !== undefined) {
      fs.mkdirSync(path.dirname(judgmentsPath), { recursive: true });
      const tmpJ = `${judgmentsPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpJ, `${JSON.stringify(judgments, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpJ, judgmentsPath);
    }
    process.stdout.write(`${JSON.stringify({ ok: true, schema: bundle.schema, entryCount: bundle.entries.length, out: outPath })}\n`);
  } catch (error) {
    const payload = {
      ok: false,
      reason: error?.reason ?? 'bundle_assembly_failed',
      nextAction: error?.nextAction ?? 'inspect assembly spec and stderr',
      message: error instanceof Error ? error.message : String(error),
      ...(error?.detail ? { detail: error.detail } : {}),
    };
    process.stderr.write(`${JSON.stringify(payload)}\n${USAGE}\n`);
    process.exit(error?.exitCode ?? 1);
  }
}
