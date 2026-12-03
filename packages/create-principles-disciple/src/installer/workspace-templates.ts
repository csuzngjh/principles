import { existsSync, readdirSync, statSync, writeFileSync } from 'fs';
import fse from 'fs-extra';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { generateConfigYamlContent, ExistingConfigVerifyInfraError, validateExistingConfigYamlForPreserve, getConfigYamlPath, type RuntimeProfileInput } from '../mvp-config.js';
import { validateWorkspacePath } from './workspace-paths.js';

interface CopyOptions {
  pluginDir: string;
  language: string;
  workspaceDir: string;
  mode: 'smart' | 'force';
}

export async function copyCoreTemplates(opts: CopyOptions): Promise<number> {
  let count = 0;
  const coreSrc = path.join(opts.pluginDir, 'templates', 'langs', opts.language, 'core');
  const fallbackSrc = path.join(opts.pluginDir, 'templates', 'langs', 'en', 'core');
  const actualSrc = existsSync(coreSrc) ? coreSrc : (existsSync(fallbackSrc) ? fallbackSrc : null);

  if (!actualSrc) return 0;

  const files = readdirSync(actualSrc).filter(f => f.endsWith('.md'));
  for (const file of files) {
    const srcPath = path.join(actualSrc, file);
    const destPath = path.join(opts.workspaceDir, file);

    // 验证目标路径安全
    validateWorkspacePath(destPath, opts.workspaceDir);

    if (existsSync(destPath) && opts.mode === 'smart') {
      await fse.copy(srcPath, `${destPath}.update`, { overwrite: true });
    } else {
      await fse.ensureDir(opts.workspaceDir);
      await fse.copy(srcPath, destPath, { overwrite: true });
    }
    count++;
  }
  return count;
}

export async function copyPrinciplesLayer(opts: CopyOptions): Promise<number> {
  let count = 0;

  // 根据语言选择源目录
  const langPrinciplesSrc = path.join(opts.pluginDir, 'templates', 'langs', opts.language, 'principles');
  const defaultPrinciplesSrc = path.join(opts.pluginDir, 'templates', 'workspace', '.principles');
  const actualPrinciplesSrc = existsSync(langPrinciplesSrc) ? langPrinciplesSrc : defaultPrinciplesSrc;

  const principlesDest = path.join(opts.workspaceDir, '.principles');

  if (!existsSync(actualPrinciplesSrc)) return 0;

  const files = readdirSync(actualPrinciplesSrc);

  for (const file of files) {
    const srcPath = path.join(actualPrinciplesSrc, file);
    const destPath = path.join(principlesDest, file);
    if (statSync(srcPath).isDirectory()) continue;

    // 验证目标路径安全
    validateWorkspacePath(destPath, opts.workspaceDir);

    if (existsSync(destPath) && opts.mode === 'smart') {
      await fse.copy(srcPath, `${destPath}.update`, { overwrite: true });
    } else {
      await fse.ensureDir(principlesDest);
      await fse.copy(srcPath, destPath, { overwrite: true });
    }
    count++;
  }

  const modelsSrc = path.join(actualPrinciplesSrc, 'models');
  const modelsDest = path.join(principlesDest, 'models');
  if (existsSync(modelsSrc)) {
    await fse.ensureDir(modelsDest);
    await fse.copy(modelsSrc, modelsDest, { overwrite: true });
    count += readdirSync(modelsDest).length;
  }
  return count;
}

export async function generateConfigYamlConfig(
  workspaceDir: string,
  runtimeProfile?: RuntimeProfileInput,
): Promise<string> {
  const configPath = getConfigYamlPath(workspaceDir);
  const configDir = path.dirname(configPath);
  await fse.ensureDir(configDir);
  // Fix-4 (P0-BUG-4): pass through the runtime profile so the generated
  // config.yaml's pd.default profile is pre-filled (avoids silent LLM
  // failures on first run).
  // CodeQL TOCTOU fix: use 'wx' (exclusive create) instead of existsSync
  // + default write. The 'wx' flag atomically creates the file and fails
  // with EEXIST if it already exists — eliminating the race between a
  // separate check and the write. If the file exists (pre-existing or
  // created concurrently), EEXIST is caught below and we preserve the
  // existing config (PRI-308).
  try {
    // codeql[js/insecure-temporary-file] — configPath is the selected workspace's durable .pd/config.yaml, not a shared temporary file; 'wx' performs exclusive creation and EEXIST preserves the existing config.
    writeFileSync(
      configPath, // lgtm[js/insecure-temporary-file]
      generateConfigYamlContent(runtimeProfile),
      { encoding: 'utf8', flag: 'wx' },
    );
    return configPath;
  } catch (err) {
    // rc-2: instanceof Error is the runtime guard; the cast extends the type
    // with the optional `code` property present on Node.js fs errors.
    if (!(err instanceof Error) || (err as Error & { code?: string }).code !== 'EEXIST') throw err;
  }

  // PRI-308: preserve existing valid config.yaml (file exists — either
  // pre-existing or created concurrently between ensureDir and writeFileSync).
  // PRI-645: the config is preserved verbatim — the PRI-523 host-flag
  // migration that wrote registry-default entries here is retired (defaults
  // belong to the registry; effective values are unchanged).
  try {
    validateExistingConfigYamlForPreserve(workspaceDir);
    // Existing config is structurally valid — preserve it
    logger.info(`Existing .pd/config.yaml is valid, preserving it`);
    // rc-9-no-silent-fallback: when the user supplied a runtimeProfile via
    // --provider/--api-key-env but an existing valid config.yaml was found,
    // the profile is NOT written. Emit a clear warning so the user knows
    // their --provider/--api-key-env flags were ignored and how to update
    // the profile manually.
    if (runtimeProfile) {
      logger.warn(
        `--provider/--api-key-env were provided but an existing valid .pd/config.yaml was found. ` +
        `The runtime profile was not written. To update it, edit .pd/config.yaml or run: pd console open --workspace "${workspaceDir}"`,
      );
    }
    return configPath;
  } catch (e) {
    if (e instanceof ExistingConfigVerifyInfraError) {
      // Read failure (EPERM/EBUSY/...) while verifying the existing config:
      // the config file is NOT necessarily malformed. Do NOT advise deleting
      // it — that would destroy a valid Owner config.
      const reason = e instanceof Error ? e.message : String(e);
      throw new Error(
        `Failed to verify existing .pd/config.yaml: ${reason}. ` +
        'The existing config was left unchanged. Close other tools holding the file, check disk permissions and free space, then re-run the installer.',
        { cause: e },
      );
    }
    // Existing config is malformed — fail loud, do not overwrite
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`Existing .pd/config.yaml is malformed: ${reason}. Delete the file and re-run the installer, or fix it manually.`, { cause: e });
  }
}
