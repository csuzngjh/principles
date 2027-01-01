
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { resolveApplyFullTimeoutMs, resolveCheckTimeoutMs } from './update-timeout.js';
import {
  loadPdConfig,
  computeFlagsFromLoadResult,
  getFeedbackMaintainerEmail,
  getFeedbackChannelConfig,
  type FeedbackChannelConfig,
} from './config/pd-config-store.js';
import { resolveOwnerIdentity, defaultOwnerIdentityHomeDir } from '@principles/core/runtime';
import { createProductTelemetryService, scheduleProductTelemetryExport, CONSOLE_REQUEST_BUDGET_MS } from '@principles/host-runtime';
import { assertLoopbackBind } from './bind-guard.js';
import { guardConsoleApiRequest } from './utils/request-guard.js';
import { WorkspaceConfigStore } from './config/WorkspaceConfigStore.js';
import { getPdHome, PdHomeConfigurationError } from './utils/pd-home.js';
import { EXPERIMENT_CONSOLE_PORT, defaultConsolePort } from './console-ports.js';
import { WorkspaceService } from './models/WorkspaceService.js';
import {
  handleFeedbackReportsRoute,
  handleFeedbackChannelsRoute,
  disposeFeedbackReportModels,
} from './routes/feedback-reports.js';
import { handleFailedTasksRoute, disposeFailedTasksModels } from './routes/failed-tasks.js';
import { handlePipelineHealthRoute, disposePipelineHealthModels } from './routes/pipeline-health.js';
import { handleDiagnosticianRoute } from './routes/diagnostician.js';
import { handleServiceHostRoute, createCliServiceHostStatusRuntime } from './routes/service-host.js';
import { handleConsoleTargetsRoute } from './routes/console-targets.js';
import { judgeScopeRequest, readAcrossTargets, readPageRequest, SCOPE_HEADER } from './merged-read.js';
import {
  BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER,
  chooseAggregateAnchor,
  consoleInstanceId,
  createTargetCatalogManager,
  readTargetRequest,
  resolveRequestTarget,
  type ConsoleScopeMode,
  type TargetCatalogManager,
} from './console-targets.js';
import { handleApprovalsRoute, disposeApprovalsModels } from './routes/approvals.js';
import { handleHealthRoute, handleIngestionHealthRoute, disposeHealthModels, collectCodexGovernanceCached } from './routes/health.js';
import { handlePrinciplesRoute, handleCorePrinciplesRoute, disposePrinciplesModels } from './routes/principles.js';
import { handleLifecycleRoute, disposeLifecycleModels } from './routes/lifecycle.js';
import { handleExaminerRoute } from './routes/examiner.js';
import { handleActivationsRoute, disposeActivationsModels } from './routes/activations.js';
import { handleRulePolicyRoute } from './routes/rule-policy.js';
import { handleReceiptsRoute, disposeReceiptsModels } from './routes/receipts.js';
import { handleApprovalsGroupedRoute, disposeApprovalsGroupedModels } from './routes/approvals-grouped.js';
import { handleGovernanceRoute, handleGovernanceExperienceRoute, resolveOwnerConfigSnapshot, disposeGovernanceModels } from './routes/governance.js';
import { handleOwnerDecisionsRoute } from './routes/owner-decisions.js';
import { handleEvidenceDispositionRoute } from './routes/evidence-disposition.js';
import { handleRuleCandidateBindingsRoute } from './routes/rule-candidate-bindings.js';
import { handleEvidenceOutcomesRoute } from './routes/evidence-outcomes.js';
import { handleDesignGateRoute } from './routes/design-gate.js';
import { handleOwnerDecisionInboxRoute, handleOwnerDecisionViewRoute, handleOwnerDecisionLibraryRoute, parseOwnerDecisionViewSubPath } from './routes/owner-decision.js';
import { handleOwnerIdentityRoute } from './routes/owner-identity.js';
import { handleEvidenceChainRoute, disposeEvidenceChainModels } from './routes/evidence-chain.js';
import { handleIntentRoute, disposeIntentModels } from './routes/intent.js';
import { handleIntentDecisionsRoute, disposeIntentDecisionModels } from './routes/intent-decisions.js';
import { handleOnboardingRoute, disposeOnboardingModels } from './routes/onboarding.js';
import { createWorkspacesRoutes } from './routes/workspaces.js';
import { handleUpdateRoute } from './routes/update.js';
import { handleUpdateHistoryRoute, handleUpdateHistoryPruneRoute, reconcileUpdateHistoryFromJournals } from './routes/update-history.js';
import { handleUpdateTransactionRoute } from './routes/update-transaction.js';
import { handleConfigRoute } from './routes/config.js';
import { handlePainInboxRoute } from './routes/pain-inbox.js';
import { handleIngestionFlowStatusRoute } from './routes/ingestion-flow-status.js';
import { handleDatasetHealth } from './routes/dataset-health.js';
import { handleHostChainRoute } from './routes/host-chain.js';
import { handlePrincipleUsageRoute } from './routes/principle-usage.js';
import { sendJson, sendNotFound, sendError } from './utils/response.js';
import { activeReleaseRecordPath, CONSOLE_AGGREGATION_PROTOCOL_VERSION, deriveInstallationId, getInstallLayoutPathsFromPdHome, processOwnerScope } from '@principles/install-layout';
import {
  consoleIdentityUrl,
  decideReleaseHandoverWatch,
  HANDOVER_BIND_WAIT_MS,
  HANDOVER_HEALTHY_TIMEOUT_MS,
  HANDOVER_RELISTEN_RETRY_MS,
  isInstalledConsoleCode,
  listenWithHandoverRetry,
  performReleaseHandover,
  probeConsolePid,
  startConsoleSuccessor,
  startReleaseHandoverWatch,
  stopSuccessor,
  waitUntilAnswer,
  type SuccessorProcess,
} from './release-handover.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// WEB_ROOT calculation: server is at PKG_ROOT/dist/server/index.js
// So PKG_ROOT is dirname(dirname(dirname(__filename)))
// And WEB_ROOT is PKG_ROOT/dist/web
// We compute it directly instead of through PKG_ROOT to avoid Windows path issues
function computeWebRoot(dir: string): string {
  const segments = dir.split(path.sep).filter(Boolean);
  // If installed: [..., 'pd-console', 'dist', 'server'] -> [..., 'pd-console', 'dist', 'web']
  // If dev:        [..., 'pd-console', 'src', 'server'] -> [..., 'pd-console', 'dist', 'web']
  const distIdx = segments.lastIndexOf('dist');
  if (distIdx !== -1 && distIdx < segments.length - 1 && segments[distIdx + 1] === 'server') {
    // Installed mode: replace 'server' with 'web'
    const base = segments.slice(0, distIdx + 1);
    return path.join(...base, 'web');
  }
  // Fallback: use original computation
  return path.resolve(dir, '..', '..', 'dist', 'web');
}
const WEB_ROOT = computeWebRoot(__dirname);

/** The version of THIS console build — the package the running code was shipped in. */
const CONSOLE_BUILD_VERSION: string = (() => {
  try {
    // dist/server/index.js → package root; dev (src/server) resolves the same file.
    const manifest: unknown = createRequire(import.meta.url)('../../package.json');
    const version = typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, 'version') : undefined;
    return typeof version === 'string' ? version : 'unknown';
  } catch {
    return 'unknown';
  }
})();

/**
 * Identity of THIS console process across its whole lifetime (SPEC §4.0): the
 * launcher uses it to tell "the instance I probed" from "another process that
 * took the port since", and never to confuse a rebuilt process with a reused
 * one. Computed once — a value derived per request would change under the
 * launcher.
 */
const CONSOLE_INSTANCE_ID: string = consoleInstanceId();

/**
 * The OS account this process runs as, read once at boot. It is an instance
 * fact like the pid: a value sampled per request could differ within one
 * process lifetime for no reason the launcher could act on.
 */
const CONSOLE_OWNER_SCOPE: string = processOwnerScope();

/** How often an aggregate instance re-samples its targets (SPEC §4.1: bounded, derived, never per request). */
const TARGET_CATALOG_REFRESH_INTERVAL_MS = 30_000;

// ── CLI arg parsing ──────────────────────────────────────────────────────────────────────

interface ServerOptions {
  /**
   * The workspace the instance is anchored at. `null` in one case only: an
   * aggregate instance that was opened without a workspace names none here,
   * and `main()` anchors it at a verified target before anything is served.
   */
  workspace: string | null;
  port: number;
  host: string;
  /**
   * `single` (default): the instance serves its bound workspace only — the
   * behavior every isolated, dev and test instance keeps. `aggregate`: it also
   * serves every governance workspace this installation bound to a host,
   * addressed per request by opaque target (SPEC §4.0/§4.2).
   */
  scope: ConsoleScopeMode;
}

function parseScope(value: string | undefined): ConsoleScopeMode {
  if (value === 'aggregate') return 'aggregate';
  if (value === undefined || value === 'single') return 'single';
  console.error('Invalid --scope: ' + value + '. Must be single or aggregate.');
  process.exit(1);
}

function resolveWorkspaceDir(argv: string[]): string {
  const args = argv.slice(2);
  let explicitWorkspace: string | undefined = undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--workspace' && i + 1 < args.length) {
      const next = args[i + 1];
      if (next !== undefined) {
        explicitWorkspace = path.resolve(next);
      }
      break;
    }
  }

  if (explicitWorkspace) {
    if (!fs.existsSync(explicitWorkspace)) {
      console.error('Workspace directory does not exist: ' + explicitWorkspace);
      process.exit(1);
    }
    return explicitWorkspace;
  }

  const configStore = new WorkspaceConfigStore();
  const workspaces = configStore.getWorkspaces();
  const enabled = workspaces.filter(e => e.config?.enabled !== false);
  if (enabled.length > 0) {
    const [first] = enabled;
    if (first) {
      const resolved = path.resolve(first.path);
      if (fs.existsSync(resolved)) {
        console.log('[pd-console] No --workspace flag; using registered workspace: ' + resolved);
        return resolved;
      }
      console.warn('[pd-console] Registered workspace path does not exist: ' + resolved + ', falling back to cwd');
    }
  }

  return process.cwd();
}

/**
 * The workspace named on the command line, or none. A blank value is no
 * value: a launcher that has no workspace to name passes no flag at all, and
 * `--workspace ""` must never mean "the working directory".
 */
function resolveExplicitWorkspace(argv: string[]): string | null {
  const args = argv.slice(2);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--workspace' && i + 1 < args.length) {
      const next = args[i + 1];
      if (next === undefined || next.trim().length === 0) return null;
      const explicitWorkspace = path.resolve(next);
      if (!fs.existsSync(explicitWorkspace)) {
        console.error('Workspace directory does not exist: ' + explicitWorkspace);
        process.exit(1);
      }
      return explicitWorkspace;
    }
  }
  return null;
}

function parseArgs(argv: string[], mode: 'production' | 'experiment' = 'production'): ServerOptions {
  const args = argv.slice(2);
  // PRI-872 §3: production keeps 3100; an experiment instance defaults to
  // 13100 so a bare dev start cannot grab the production port. --port wins.
  let port = defaultConsolePort(mode);
  let host = '127.0.0.1';
  let scope: ConsoleScopeMode = 'single';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && i + 1 < args.length) {
      const portStr = args[i + 1];
      if (portStr !== undefined) {
        const parsed = parseInt(portStr, 10);
        if (Number.isNaN(parsed) || parsed < 1 || parsed > 65535) {
          console.error('Invalid port: ' + portStr + '. Must be 1-65535.');
          process.exit(1);
        }
        port = parsed;
        i++;
      }
    } else if (args[i] === '--host' && i + 1 < args.length) {
      const next = args[i + 1];
      if (next !== undefined) {
        host = next;
        i++;
      }
    } else if (args[i] === '--scope' && i + 1 < args.length) {
      scope = parseScope(args[i + 1]);
      i++;
    }
  }

  // The aggregate scope is how the installation's entry opens its Console,
  // and that entry often names no workspace at all: the instance then takes
  // the first workspace it can verify as its anchor (see `main()`). It must
  // NOT fall back to a registered directory or to the working directory —
  // the anchor receives writes (the update history) and so has to be a
  // workspace this installation actually bound. Every other start keeps the
  // resolution it always had: explicit, then the registered, then the cwd.
  const workspace = scope === 'aggregate' ? resolveExplicitWorkspace(argv) : resolveWorkspaceDir(argv);

  return { workspace, port, host, scope };
}

/**
 * The Console has no application-level credential any more. Old launchers,
 * shell profiles and scripts may still pass `--token` / `--no-auth`; they are
 * ignored (unknown args never failed parsing) but the operator gets one line
 * explaining why their secret no longer does anything.
 */
export function warnAboutLegacyAuthArgs(argv: string[]): void {
  const args = argv.slice(2);
  if (args.includes('--token')) {
    console.warn('[pd-console] --token is no longer used: the Console has no token authentication. The value is ignored.');
  }
  if (args.includes('--no-auth')) {
    console.warn('[pd-console] --no-auth is no longer needed: the Console never requires authentication. The flag is ignored.');
  }
  if (process.env.PD_CONSOLE_TOKEN && process.env.PD_CONSOLE_TOKEN.length > 0) {
    console.warn('[pd-console] PD_CONSOLE_TOKEN is no longer used: the Console has no token authentication. The value is ignored.');
  }
}

// ── MIME type helpers ──────────────────────────────────────────────────────────────────────

const MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

// ── Security helpers ──────────────────────────────────────────────────────────────────

function safeStaticPath(rootDir: string, requestPath: string): string | null {
  const resolved = path.resolve(rootDir, requestPath);
  if (!resolved.startsWith(rootDir + path.sep) && resolved !== rootDir) {
    return null;
  }
  if (requestPath.includes('..')) {
    return null;
  }
  return resolved;
}

function serveFile(res: http.ServerResponse, filePath: string): boolean {
  try {
    // A single read is enough: a missing path or a directory throws here,
    // which maps to the same `false` the previous exists+stat checks returned.
    // Check-then-read would let the file change between the two calls.
    const data = fs.readFileSync(filePath);
    const contentType = contentTypeFor(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.length,
      // The Console is fully usable without a login now, so a hostile page
      // must not be able to frame it and harvest clicks.
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

// ── Async handler wrapper ──────────────────────────────────────────────────────────────

// PRI-1202: this is the single budget authority. host-runtime derives the CLI
// recovery probe budget from the same constant (strictly smaller), so a probe
// can never outlive the request that awaits it.
export const REQUEST_TIMEOUT_MS = CONSOLE_REQUEST_BUDGET_MS;
// PRI-1213: the one route that waits on a remote provider. The probe itself is
// bounded (15s model list + 20s minimal chat, no retries); this only keeps the
// transport wrapper from 504-ing before that bound is reached.
const CONNECTION_PROBE_TIMEOUT_MS = 60_000;
const UPDATE_APPLY_TIMEOUT_MS = 120000;
// Full update downloads a tarball + copies files — allow 3 min for slow networks.
// PD_UPDATE_APPLY_FULL_TIMEOUT_MS (ms) overrides it for slow-disk machines:
// a real RM apply can legitimately exceed 3 minutes there, and a 504 while
// the update SUCCEEDS server-side is the worst possible signal (observed in
// the PRI-671 upgrade gate on Windows/AV-slow disks). Same knob pattern as
// the installer's PD_INSTALL_TIMEOUT_MS.
const UPDATE_APPLY_FULL_TIMEOUT_MS = resolveApplyFullTimeoutMs();
// A check refreshes the signed channel over the network (TUF metadata + channel
// document + release metadata, several sequential requests to the metadata
// host). Measured on a CN network against GitHub Pages: normally ~1.2s, but a
// single slow DNS/TLS leg pushes it past 12s, which the old 10s default turned
// into a 504 "Request timeout" on every page load (observed ~1 run in 5).
// PRI-1101: 30s was outlived at least once by a healthy check, and the late
// success was then dropped. The replacement 120s is an empirical budget that
// covers observed slow runs (~12.5s), NOT a bound on the inner operation: tuf-js
// allows 3 x 100s per request across >=4 sequential requests (~1200s worst
// case), so a check above 120s can still be cut off. See update-timeout.ts.
// Same knob pattern as apply-full: PD_UPDATE_CHECK_TIMEOUT_MS (ms) overrides.
const UPDATE_CHECK_TIMEOUT_MS = resolveCheckTimeoutMs();

type AsyncRouteHandler = (req: http.IncomingMessage, response: http.ServerResponse) => Promise<void>;

/**
 * Collapse line breaks before a request value reaches a log line, so a crafted
 * path cannot forge additional log entries (log injection).
 */
function sanitizeForLog(value: string): string {
  return value.replace(/\r/g, '').replace(/\n/g, '');
}

function asyncHandler(fn: AsyncRouteHandler, timeoutMs: number = REQUEST_TIMEOUT_MS): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (innerReq, innerRes) => {
    const timeoutId = setTimeout(() => {
      if (!innerRes.headersSent) {
        // The route keeps running after this point; record the real cause
        // before any dropped late write, so the log never leads with a
        // transport error (ERR_HTTP_HEADERS_SENT) instead of the timeout.
        console.warn(
          '[pd-console] Request timed out after %dms: %s',
          timeoutMs,
          sanitizeForLog(`${innerReq.method ?? 'GET'} ${innerReq.url ?? ''}`),
        );
        sendJson(innerRes, 504, { success: false, error: 'Request timeout' });
        innerRes.end();
      }
    }, timeoutMs);

    fn(innerReq, innerRes)
      .finally(() => clearTimeout(timeoutId))
      .catch((err: unknown) => {
        clearTimeout(timeoutId);
        if (!innerRes.headersSent) {
          const message = err instanceof Error ? err.message : 'Internal server error';
          sendJson(innerRes, 500, { success: false, error: message });
        } else {
          console.error('[pd-console] Unhandled rejection after headers sent:', err);
        }
      });
  };
}

// ── Application services ─────────────────────────────────────────────────

/**
 * What every route reads from a workspace's own PD config. Resolved per
 * request in the aggregate scope, so that an addressed target's flags and
 * feedback settings govern its requests — never the startup workspace's.
 */
interface WorkspaceContext {
  feedbackFlags: Record<string, { enabled: boolean }>;
  maintainerEmail: string;
  channelConfig: FeedbackChannelConfig;
}

interface AppServices extends WorkspaceContext {
  /** Optional isolated reader for a bounded, local preview. Decisions always use the workspace store. */
  readBrief?: Parameters<typeof handleApprovalsRoute>[5];
  workspaceDir: string;
  configStore: WorkspaceConfigStore;
  workspaceService: WorkspaceService;
  /** `single` unless the launcher asked for the aggregate scope (SPEC §4.0). */
  scopeMode: ConsoleScopeMode;
  /** The installation this process belongs to, derived from its PD home. */
  installationId: string;
  /** Present in aggregate scope: the verified targets requests may be dispatched to. */
  targetCatalog: TargetCatalogManager | null;
}

export interface InitServicesOptions {
  readonly scopeMode?: ConsoleScopeMode;
  /** How the installation id is derived; the default reads this process's PD home. */
  readonly installationId?: string;
  /**
   * The target list an aggregate instance serves. `main()` creates it before
   * the workspace is even known (the anchor comes out of its first sample)
   * and hands it here; when absent, the aggregate creates its own.
   */
  readonly targetCatalog?: TargetCatalogManager;
}

function readWorkspaceContext(workspaceDir: string): WorkspaceContext {
  const configResult = loadPdConfig(workspaceDir);
  const pdFlags = computeFlagsFromLoadResult(configResult);
  // SPEC v0.8 §9.4 (L3): OpenClaw auto-execution flag, reported as a
  // configuration fact on the backlog page. Default on; the console never
  // executes it (L3 runs inside the OpenClaw service).
  const openclawDiagnosticianConsumerEnabled = pdFlags.flags.openclaw_diagnostician_consumer?.enabled ?? true;
  if (!configResult.ok) {
    console.warn('[pd-console] PD config loading failed (using defaults):', configResult.errors.map(e => e.reason).join('; '));
  }
  return {
    feedbackFlags: {
      openclaw_diagnostician_consumer: { enabled: openclawDiagnosticianConsumerEnabled },
    },
    // Read feedback.maintainer_email from .pd/config.yaml. Falls back to a
    // placeholder (maintainer@example.com) when absent; UI/email channel honours
    // that default at the channel-level (not here). Used to build mailto: URLs in
    // feedback reports so the owner can open a pre-filled email directly.
    maintainerEmail: getFeedbackMaintainerEmail(workspaceDir),
    // Read the feedback submit-channel parameters (ingest_url / ingest_token /
    // github_repo / github_proxy). Presence of a key enables its channel.
    channelConfig: getFeedbackChannelConfig(workspaceDir),
  };
}

export async function initServices(workspaceDir: string, options: InitServicesOptions = {}): Promise<AppServices> {
  const configStore = new WorkspaceConfigStore();
  const workspaceService = new WorkspaceService(configStore);
  const scopeMode = options.scopeMode ?? 'single';
  const context = readWorkspaceContext(workspaceDir);

  // PRI-853 (SPEC §12.1): an update carried by the detached bootstrap executor
  // may reach a terminal state after its initiating Console died — derive the
  // missing Owner-facing history entries from the transaction journal. Best
  // effort only: history reconciliation never blocks console startup.
  try {
    reconcileUpdateHistoryFromJournals(workspaceDir, getPdHome().pdHome);
  } catch (error) {
    console.warn('[pd-console] update history reconciliation skipped:', error instanceof Error ? error.message : error);
  }

  const installationId = options.installationId ?? deriveInstallationId(getPdHome().pdHome);
  return {
    workspaceDir,
    configStore,
    workspaceService,
    ...context,
    scopeMode,
    installationId,
    targetCatalog: scopeMode === 'aggregate'
      ? options.targetCatalog ?? createTargetCatalogManager(createCliServiceHostStatusRuntime(), installationId)
      : null,
  };
}

export async function closeServices(): Promise<void> {
  disposeFeedbackReportModels();
  disposeFailedTasksModels();
  disposePipelineHealthModels();
  disposeReceiptsModels();
  disposeApprovalsModels();
  disposeApprovalsGroupedModels();
  disposeHealthModels();
  disposePrinciplesModels();
  disposeLifecycleModels();
  disposeActivationsModels();
  disposeGovernanceModels();
  disposeEvidenceChainModels();
  disposeIntentModels();
  disposeIntentDecisionModels();
  disposeOnboardingModels();
}

// ── Route handler ───────────────────────────────────────────────────────────

export function handleRequest(services: AppServices): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const { handleWorkspacesRoute } = createWorkspacesRoutes(services.configStore, services.workspaceService);

  // Named so the all-hosts read below can send a source's request through
  // this very handler: a source is read exactly as a single-target request is.
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const urlPath = req.url?.split('?')[0] ?? '/';

    // GET /
    if (urlPath === '/') {
      const indexPath = path.join(WEB_ROOT, 'index.html');
      if (!serveFile(res, indexPath)) {
        sendJson(res, 404, { error: 'not_found', message: 'Run npm run build:ui first' });
      }
      return;
    }

    // GET /assets/*
    if (urlPath.startsWith('/assets/')) {
      const relativePath = urlPath.slice('/assets/'.length);
      const safePath = safeStaticPath(path.join(WEB_ROOT, 'assets'), relativePath);
      if (safePath === null) {
        sendJson(res, 403, { error: 'forbidden' });
        return;
      }
      if (!serveFile(res, safePath)) {
        sendJson(res, 404, { error: 'not_found' });
      }
      return;
    }

    // Origin/Host guard for all /api/* routes. The console has no credential;
    // this is what keeps other browser origins (and DNS rebinding) out while
    // letting local non-browser clients through.
    if (urlPath.startsWith('/api/')) {
      const rejection = guardConsoleApiRequest(req);
      if (rejection !== null) {
        sendError(res, rejection.status, rejection.error, rejection.message, { nextAction: rejection.nextAction });
        return;
      }

      // ── API routes ──────────────────────────────────────────────────
      // PRI-1139: canonical API paths are version-neutral. The deprecated
      // `/api/v1/` prefix is a frozen wire literal kept as a read alias: strip
      // it once here, then dispatch on the canonical `/api/...` form below, so
      // both spellings reach the exact same handler branch by construction.
      const routePath = urlPath.startsWith('/api/v1/') ? `/api/${urlPath.slice('/api/v1/'.length)}` : urlPath;

      // The Console's own target list (SPEC §4.0/§4.1): instance-level, so it
      // is answered here and is itself never dispatched to a target.
      if (routePath === '/api/console/targets' || routePath === '/api/console/targets/refresh') {
        const catalog = services.targetCatalog;
        if (catalog === null) {
          sendError(res, 404, 'not_found', 'This Console instance serves one workspace; it has no target list.');
          return;
        }
        asyncHandler(() => handleConsoleTargetsRoute(req, res, { subPath: routePath.slice('/api/console'.length), catalog }))(req, res);
        return;
      }

      // The all-hosts read scope (SPEC §3.1.7/§4.2/§7): a merged list read is
      // answered by every readable target and merged — through this same
      // handler, once per source. Everything the scope header cannot mean is
      // refused here, before any route runs.
      const scopeHeader = req.headers[SCOPE_HEADER];
      if (scopeHeader !== undefined) {
        const query = new URL(req.url ?? '/', 'http://console.local').searchParams;
        const verdict = judgeScopeRequest({
          scopeHeader: Array.isArray(scopeHeader) ? scopeHeader[0] : scopeHeader,
          method: req.method ?? 'GET',
          namesTarget: readTargetRequest(req).workspaceRef !== null,
          scopeMode: services.scopeMode,
          routePath,
          hostParam: query.get('host'),
        });
        if (verdict.kind === 'refused') {
          sendError(res, verdict.status, verdict.error, verdict.message, { nextAction: verdict.nextAction });
          return;
        }
        if (verdict.kind === 'merge') {
          let page: ReturnType<typeof readPageRequest> = null;
          try {
            page = readPageRequest(query, verdict.spec);
          } catch {
            sendError(res, 400, 'bad_request', 'The page bounds of this read are malformed.', { nextAction: 'Drop the limit and offset parameters, or send non-negative integers.' });
            return;
          }
          const catalog = services.targetCatalog?.current();
          if (catalog === undefined || catalog.status === 'pending' || catalog.status === 'unavailable') {
            const pending = catalog?.status === 'pending';
            sendError(res, 503, pending ? 'targets_pending' : 'targets_unavailable', pending ? 'The workspace targets have not been sampled yet.' : catalog?.degradedReason ?? 'The workspace targets could not be read.', { nextAction: pending ? 'Retry shortly; the first sample runs at startup.' : catalog?.nextAction ?? 'Retry, or run pd service status in a terminal.' });
            return;
          }
          asyncHandler(async () => {
            const answer = await readAcrossTargets({ req, spec: verdict.spec, catalog, hostKind: verdict.hostKind, page, dispatch: handler });
            sendJson(res, answer.status, answer.payload);
          })(req, res);
          return;
        }
      }

      // Request-level target dispatch (SPEC §4.2): which directory every route
      // below is served against. Resolved ONCE, here, from the verified
      // catalog — before any handler runs, so every refusal happens before any
      // mutation. Without a target it is the primary workspace, which is
      // exactly the single-workspace behavior; the process-global workspace is
      // never changed.
      const targetResolution = resolveRequestTarget({
        request: readTargetRequest(req),
        routePath,
        mutating: req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE',
        scopeMode: services.scopeMode,
        primaryWorkspaceDir: services.workspaceDir,
        catalog: services.targetCatalog?.current(),
      });
      if (!targetResolution.ok) {
        sendError(res, targetResolution.status, targetResolution.error, targetResolution.message, {
          nextAction: targetResolution.nextAction,
          ...(targetResolution.details ?? {}),
        });
        return;
      }
      const { workspaceDir, target } = targetResolution;
      if (
        target !== null
        && req.method === 'GET'
        && (
          routePath === '/api/approvals'
          || routePath === '/api/rule-policy/attention'
          || routePath === '/api/governance/evidence-disposition'
          || routePath.startsWith('/api/governance/evidence-disposition/')
        )
      ) {
        // Echo the resolved binding, never the incoming request. A read can race a directory refresh.
        res.setHeader(WORKSPACE_REF_HEADER, target.workspaceRef);
        res.setHeader(BINDING_REVISION_HEADER, target.bindingRevision);
      }
      // The workspace that answers also supplies the config its routes read.
      // In the aggregate scope that is the addressed target's, read here per
      // request — the startup workspace's flags and feedback settings must
      // not leak into another target's answer.
      const context: WorkspaceContext = services.scopeMode === 'aggregate' ? readWorkspaceContext(workspaceDir) : services;

      // GET /api/feedback/submit/channels — submit-ladder probe
      if (routePath === '/api/feedback/submit/channels') {
        asyncHandler(() => handleFeedbackChannelsRoute(req, res, {
          workspaceDir,
          channelConfig: context.channelConfig,
          featureFlags: context.feedbackFlags,
          maintainerEmail: context.maintainerEmail,
        }))(req, res);
        return;
      }

      // GET/POST /api/feedback/reports, /api/feedback/reports/:id,
      // POST /api/feedback/reports/:id/submit
      if (routePath === '/api/feedback/reports' || routePath.startsWith('/api/feedback/reports/')) {
        const subPath = routePath.slice('/api/feedback/reports'.length);
        asyncHandler(() => handleFeedbackReportsRoute(req, res, { workspaceDir, subPath, featureFlags: context.feedbackFlags, maintainerEmail: context.maintainerEmail, channelConfig: context.channelConfig }))(req, res);
        return;
      }

      // SPEC v0.8 §9.2/§9.4: POST /api/diagnostician/:taskId/run (L2) and
      // GET /api/diagnostician/backlog (L2b). The route never executes the
      // diagnosis in-process; see routes/diagnostician.ts.
      if (routePath === '/api/diagnostician' || routePath.startsWith('/api/diagnostician/')) {
        const subPath = routePath.slice('/api/diagnostician'.length);
        asyncHandler(() => handleDiagnosticianRoute(req, res, { workspaceDir, subPath, featureFlags: context.feedbackFlags }))(req, res);
        return;
      }

      // SPEC-PD-SERVICE-HOST-001 §7/§8.2 (PRI-1281 Phase 3): READ-ONLY
      // Service Host status — the Console never owns scheduler lifecycle;
      // the route spawns `pd service status --json` (the same single
      // implementation the CLI uses).
      if (routePath === '/api/service-host' || routePath.startsWith('/api/service-host/')) {
        const subPath = routePath.slice('/api/service-host'.length);
        asyncHandler(() => handleServiceHostRoute(req, res, { subPath }))(req, res);
        return;
      }

      // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §3.4: read-only
      // pipeline metrics (queue/latency/reliability/provider) derived from
      // state.db. Registered before the failed-tasks mount (different prefix).
      if (routePath === '/api/pipeline-health') {
        asyncHandler(() => handlePipelineHealthRoute(req, res, { workspaceDir, featureFlags: context.feedbackFlags }))(req, res);
        return;
      }

      // Task 9: GET /api/failed-tasks, /api/failed-tasks/:id
      if (routePath === '/api/failed-tasks' || routePath.startsWith('/api/failed-tasks/')) {
        const subPath = routePath.slice('/api/failed-tasks'.length);
        asyncHandler(() => handleFailedTasksRoute(req, res, { workspaceDir, subPath, featureFlags: context.feedbackFlags }))(req, res);
        return;
      }

      // PRI-533: GET /api/receipts/counts, /api/receipts/principles/:id
      if (routePath === '/api/receipts' || routePath.startsWith('/api/receipts/')) {
        const subPath = routePath.slice('/api/receipts'.length);
        asyncHandler(() => handleReceiptsRoute(req, res, workspaceDir, subPath))(req, res);
        return;
      }

      // GET /api/approvals/grouped (MUST be before approvals catch-all)
      if (routePath === '/api/approvals/grouped') {
        asyncHandler(() => handleApprovalsGroupedRoute(req, res, workspaceDir))(req, res);
        return;
      }

      // GET /api/approvals, /api/approvals/:id, POST /api/approvals/:id/approve, /api/approvals/:id/reject
      if (routePath.startsWith('/api/approvals')) {
        const subPath = routePath.slice('/api/approvals'.length);
        // ADR-0022: the registered Owner identity (env > ~/.pd/owner.json) is the
        // principal recorded on a RulePolicy shadow approval's digest binding.
        const approvalsIdentity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        const approvalsOwner = approvalsIdentity.ownerId !== null && approvalsIdentity.credentialId !== null
          ? { ownerId: approvalsIdentity.ownerId, credentialId: approvalsIdentity.credentialId } : null;
        asyncHandler(() => handleApprovalsRoute(req, res, workspaceDir, subPath, approvalsOwner, services.readBrief))(req, res);
        return;
      }

      // GET /api/principles/core — read-only PD Core Principles reference
      // (MUST be before the /api/principles catch-all so "core" is not parsed
      // as a principle id; the /api/principles mount does not expose it.)
      if (routePath === '/api/principles/core') {
        asyncHandler(() => handleCorePrinciplesRoute(req, res))(req, res);
        return;
      }

      // PRI-1139: ONE canonical principles mount. Owner-decision sub-paths
      // dispatch BEFORE the plain principles catch-all so the static inbox
      // path is never parsed as /:id (SPEC §15); both the deprecated
      // /api/v1/principles alias and the pre-cutover unversioned mount reach
      // this same branch.
      if (routePath === '/api/principles' || routePath.startsWith('/api/principles/')) {
        const subPath = routePath.slice('/api/principles'.length);
        if (subPath === '/owner-decision-inbox') {
          asyncHandler(() => handleOwnerDecisionInboxRoute({ req, res, workspaceDir, featureFlags: context.feedbackFlags, now: () => new Date().toISOString() }))(req, res);
          return;
        }
        if (subPath === '/owner-decision-library') {
          asyncHandler(() => handleOwnerDecisionLibraryRoute({ req, res, workspaceDir, featureFlags: context.feedbackFlags, now: () => new Date().toISOString() }))(req, res);
          return;
        }
        const ownerDecisionHandled = parseOwnerDecisionViewSubPath(subPath) !== null;
        if (ownerDecisionHandled) {
          asyncHandler(async () => {
            await handleOwnerDecisionViewRoute({ req, res, workspaceDir, featureFlags: context.feedbackFlags, now: () => new Date().toISOString(), subPath });
          })(req, res);
          return;
        }
        asyncHandler(() => handlePrinciplesRoute({ req, res, workspaceDir, subPath, featureFlags: context.feedbackFlags }))(req, res);
        return;
      }


      // Workspace management routes
      if (routePath === '/api/workspaces' || routePath.startsWith('/api/workspaces/')) {
        const subPath = routePath.slice('/api/workspaces'.length);
        asyncHandler(() => handleWorkspacesRoute(req, res, subPath))(req, res);
        return;
      }

      // POST /api/update/history/prune — Owner history cleanup (keep newest N).
      // Exact match BEFORE the /api/update/history branch and the update
      // catch-all; keep arrives as ?keep=<int>, default 5.
      if (routePath === '/api/update/history/prune') {
        asyncHandler(() => handleUpdateHistoryPruneRoute(req, res, workspaceDir))(req, res);
        return;
      }

      // GET /api/update/history (MUST be before update catch-all)
      if (routePath === '/api/update/history') {
        asyncHandler(() => handleUpdateHistoryRoute(req, res, workspaceDir, ''))(req, res);
        return;
      }

      // GET /api/update/recovery, GET /api/update/transaction/:id,
      // POST /api/update/recovery/resolve (MUST be before the update
      // catch-all; PRI-848/853 surfaces — resolve runs the pure journal
      // decision, it does not re-point installation state itself).
      if (routePath === '/api/update/recovery' || routePath.startsWith('/api/update/recovery/') || routePath.startsWith('/api/update/transaction/')) {
        const subPath = routePath.slice('/api/update'.length);
        asyncHandler(() => handleUpdateTransactionRoute(req, res, subPath))(req, res);
        return;
      }

      // Update routes: GET /api/update/check, POST /api/update/apply-full
      // (handleUpdateRoute 404s every other subPath)
      if (routePath === '/api/update' || routePath.startsWith('/api/update/')) {
        const subPath = routePath.slice('/api/update'.length);
        const isApply = subPath === '/apply';
        const isApplyFull = subPath === '/apply-full';
        const isCheck = subPath === '/check';
        const timeout = isApplyFull ? UPDATE_APPLY_FULL_TIMEOUT_MS
          : isApply ? UPDATE_APPLY_TIMEOUT_MS
          : isCheck ? UPDATE_CHECK_TIMEOUT_MS
          : undefined;
        asyncHandler(
          () => handleUpdateRoute(req, res, workspaceDir, subPath),
          timeout,
        )(req, res);
        return;
      }

      // Config API routes: /api/config/summary, /api/config/catalog,
      // /api/config/agents/:name/binding, /api/config/readiness/:name
      if (routePath === '/api/config' || routePath.startsWith('/api/config/')) {
        const subPath = routePath.slice('/api/config'.length);
        asyncHandler(
          () => handleConfigRoute(req, res, { workspaceDir, subPath }),
          subPath === '/connection-test' ? CONNECTION_PROBE_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
        )(req, res);
        return;
      }

      // SPEC-PD-PAIN-DETECTION-UPGRADE-001 R2: Pain Inbox routes
      if (routePath === '/api/pain-inbox' || routePath.startsWith('/api/pain-inbox/')) {
        const subPath = routePath.slice('/api/pain-inbox'.length);
        asyncHandler(
          () => handlePainInboxRoute(req, res, { workspaceDir, subPath }),
          REQUEST_TIMEOUT_MS,
        )(req, res);
        return;
      }

      // SPEC-PD-PAIN-DETECTION-UPGRADE-001 R3: Pain perception 7d flow status
      if (routePath === '/api/ingestion/dataset-health') {
        asyncHandler(() => handleDatasetHealth(req, res, workspaceDir), REQUEST_TIMEOUT_MS)(req, res);
        return;
      }

      if (routePath === '/api/ingestion/flow-status') {
        asyncHandler(
          () => Promise.resolve(handleIngestionFlowStatusRoute(req, res, { workspaceDir: workspaceDir })),
          REQUEST_TIMEOUT_MS,
        )(req, res);
        return;
      }

      // PRI-1371 (Pain B2): per-host principle usage + collection breakpoints.
      // PRI-1376: the route also reads the codex hooks-trust verdict through
      // the SAME cached CLI-authority collector the health route uses, so its
      // budget must cover the model's 30s subprocess timeout on a cold cache
      // (same reasoning as /api/health/ingestion below).
      if (routePath === '/api/ingestion/principle-usage') {
        asyncHandler(
          () => handlePrincipleUsageRoute(req, res, {
            workspaceDir: workspaceDir,
            collectCodexGovernance: collectCodexGovernanceCached,
          }),
          45_000,
        )(req, res);
        return;
      }

      // SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1: per-host 16-stage
      // expandable pipeline chain (first-breakpoint highlight).
      if (routePath === '/api/ingestion/chain') {
        asyncHandler(
          () => handleHostChainRoute(req, res, { workspaceDir: workspaceDir }),
          REQUEST_TIMEOUT_MS,
        )(req, res);
        return;
      }

      // CR8: GET /api/lifecycle/principles/:principleId
      if (routePath.startsWith('/api/lifecycle')) {
        const subPath = routePath.slice('/api/lifecycle'.length);
        asyncHandler(() => handleLifecycleRoute(req, res, workspaceDir, subPath))(req, res);
        return;
      }

      // SPEC-PD-EXAMINER-001 v0.9 §8: Examiner offline studies (local-dev
      // scope — the route answers 503 when the lab tooling is not present).
      if (routePath === '/api/examiner' || routePath.startsWith('/api/examiner/')) {
        const subPath = routePath.slice('/api/examiner'.length);
        asyncHandler(() => handleExaminerRoute(req, res, workspaceDir, subPath))(req, res);
        return;
      }

      // RulePolicy activation/session governance (read-only overview plus Owner-gated writes)
      if (routePath === '/api/rule-policy' || routePath.startsWith('/api/rule-policy/')) {
        const subPath = routePath.slice('/api/rule-policy'.length);
        const identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        const ownerActor = identity.ownerId && identity.credentialId
          ? { principal: { kind: 'configured_owner' as const, ownerId: identity.ownerId }, authentication: { method: 'local_owner_session' as const, credentialId: identity.credentialId } }
          : null;
        asyncHandler(() => handleRulePolicyRoute(req, res, { workspaceDir, subPath, ownerActor }))(req, res);
        return;
      }

      // CR8: GET /api/activations
      if (routePath === '/api/activations' || routePath.startsWith('/api/activations/')) {
        const subPath = routePath.slice('/api/activations'.length);
        // ADR-0022 (PRI-578): single resolver — env > ~/.pd/owner.json > none
        const identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        // The OS session is the credential now: a registered Owner identity is
        // enough to act as the configured Owner from the local Console.
        const ownerActor = identity.ownerId && identity.credentialId
          ? { principal: { kind: 'configured_owner' as const, ownerId: identity.ownerId }, authentication: { method: 'local_owner_session' as const, credentialId: identity.credentialId } }
          : null;
        asyncHandler(() => handleActivationsRoute(req, res, workspaceDir, subPath, {
          ownerActor,
          breakGlassActor: { principal: { kind: 'break_glass', reason: 'local_no_auth_emergency' }, authentication: { method: 'local_break_glass' } },
        }))(req, res);
        return;
      }

      // ADR-0022 (PRI-578): /api/owner-identity — GET status, POST register, DELETE unregister
      if (routePath === '/api/owner-identity' || routePath.startsWith('/api/owner-identity/')) {
        const subPath = routePath.slice('/api/owner-identity'.length);
        asyncHandler(() => handleOwnerIdentityRoute(req, res, defaultOwnerIdentityHomeDir(), subPath))(req, res);
        return;
      }

      // PRI-585: GET /api/governance/experience (flag-gated read-only snapshot)
      if (routePath === '/api/governance/experience') {
        asyncHandler(() => handleGovernanceExperienceRoute(req, res, {
          workspaceDir,
          featureFlags: context.feedbackFlags,
          ownerConfig: resolveOwnerConfigSnapshot(resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir())),
        }))(req, res);
        return;
      }

      // CR8: GET /api/governance/queue
      if (routePath === '/api/governance/queue') {
        asyncHandler(() => handleGovernanceRoute(req, res, workspaceDir))(req, res);
        return;
      }

      if (routePath === '/api/governance/rule-candidate-bindings' || routePath.startsWith('/api/governance/rule-candidate-bindings/')) {
        const { ownerId, credentialId } = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        asyncHandler(() => handleRuleCandidateBindingsRoute(req, res, {
          workspaceDir,
          subPath: routePath.slice('/api/governance/rule-candidate-bindings'.length),
          ownerIdentity: ownerId !== null && credentialId !== null
            ? { ownerId, credentialId } : null,
        }))(req, res);
        return;
      }

      if (routePath === '/api/governance/evidence-disposition' || routePath.startsWith('/api/governance/evidence-disposition/')) {
        const subPath = routePath === '/api/governance/evidence-disposition'
          ? ''
          : routePath.slice('/api/governance/evidence-disposition'.length);
        const dispIdentity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        const ownerIdentity = dispIdentity.ownerId !== null && dispIdentity.credentialId !== null
          ? { ownerId: dispIdentity.ownerId, credentialId: dispIdentity.credentialId }
          : null;
        asyncHandler(() => handleEvidenceDispositionRoute(req, res, { workspaceDir, subPath, ownerIdentity }))(req, res);
        return;
      }

      // PRI-629: GET/POST /api/governance/owner-decisions — unified Owner Inbox
      // (read projection + resolution). Identity derived server-side (SPEC §29):
      // configured owner when registered, else the authenticated console operator.
      if (routePath === '/api/governance/owner-decisions' || routePath.startsWith('/api/governance/owner-decisions/')) {
        const subPath = routePath.slice('/api/governance/owner-decisions'.length);
        const odIdentity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        const { ownerId, credentialId } = odIdentity;
        const authEnabledForOwner = ownerId !== null && credentialId !== null;
        asyncHandler(() => handleOwnerDecisionsRoute(req, res, {
          workspaceDir,
          subPath,
          ownerIdentity: authEnabledForOwner
            ? { ownerId, credentialId }
            : null,
        }))(req, res);
        return;
      }

      if (routePath.startsWith('/api/governance/design-gate/')) {
        const identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        const { ownerId, credentialId } = identity;
        asyncHandler(() => handleDesignGateRoute(req, res, {
          workspaceDir,
          subPath: routePath.slice('/api/governance/design-gate'.length),
          ownerIdentity: ownerId !== null && credentialId !== null
            ? { ownerId, credentialId } : null,
        }))(req, res);
        return;
      }

      // PRI-466/477: GET/POST/PUT /api/intent (+ /init, /content sub-paths)
      if (routePath === '/api/intent' || routePath.startsWith('/api/intent/')) {
        const subPath = routePath === '/api/intent' ? '' : routePath.slice('/api/intent'.length);
        asyncHandler(() => handleIntentRoute(req, res, { workspaceDir, subPath }))(req, res);
        return;
      }

      // PRI-470: IntentDecisionRecord (POST/GET /api/intent-decisions, /:id, /summary)
      if (routePath === '/api/intent-decisions' || routePath.startsWith('/api/intent-decisions/')) {
        const subPath = routePath.slice('/api/intent-decisions'.length);
        asyncHandler(() => handleIntentDecisionsRoute(req, res, workspaceDir, subPath))(req, res);
        return;
      }

      // Onboarding wizard: POST /api/onboarding/run-demo — spawns `pd demo story-a`
      // (spec 2026-06-30-new-user-onboarding-design.md §6.3 改动 5)
      if (routePath === '/api/onboarding' || routePath.startsWith('/api/onboarding/')) {
        const subPath = routePath === '/api/onboarding' ? '' : routePath.slice('/api/onboarding'.length);
        asyncHandler(() => handleOnboardingRoute(req, res, { workspaceDir, subPath }))(req, res);
        return;
      }

      // PRI-331: GET /api/evidence-chain
      // P1-2: GET /api/evidence-chain/assistant-turn?id=&session= (verbatim turn)
      if (routePath === '/api/evidence-chain' || routePath === '/api/evidence-chain/assistant-turn') {
        asyncHandler(() => handleEvidenceChainRoute(req, res, workspaceDir))(req, res);
        return;
      }

      // PD v2 Phase 1: POST /api/evidence/outcomes — Owner outcome feedback
      // into the normalized evidence ledger. Identity derived server-side,
      // same rule as owner-decisions (configured owner or authenticated
      // console operator; never a body-supplied identity).
      if (routePath === '/api/evidence/outcomes') {
        const eoIdentity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
        const { ownerId, credentialId } = eoIdentity;
        const authEnabledForOwner = ownerId !== null && credentialId !== null;
        asyncHandler(() => handleEvidenceOutcomesRoute(req, res, {
          workspaceDir,
          ownerIdentity: authEnabledForOwner
            ? { ownerId, credentialId }
            : null,
        }))(req, res);
        return;
      }

      // GET /api/health. The `instance` block is the first half of the
      // aggregation protocol (SPEC §4.0): WHICH installation, protocol and
      // scope answered — a path only on a single-workspace instance.
      if (routePath === '/api/health' || routePath === '/api/health/workspace') {
        asyncHandler(() => handleHealthRoute(req, res, {
          workspaceDir,
          authenticationMode: 'no_auth',
          webIndexExists: fs.existsSync(path.join(WEB_ROOT, 'index.html')),
          instanceIdentity: {
            installationId: services.installationId,
            instanceId: CONSOLE_INSTANCE_ID,
            consoleVersion: CONSOLE_BUILD_VERSION,
            scopeMode: services.scopeMode,
            aggregationProtocolVersion: CONSOLE_AGGREGATION_PROTOCOL_VERSION,
            ownerScope: CONSOLE_OWNER_SCOPE,
            bindingRevision: services.targetCatalog?.current().bindingRevision ?? null,
          },
        }))(req, res);
        return;
      }

      // GET /api/health/ingestion — PRI-1171 ticket ⑦: unified three-host
      // conversation-ingestion health (verbatim CLI passthrough, read-only
      // status, never trajectory browsing). The route budget must COVER the
      // model's 30s CLI subprocess timeout — a 504 from the default timeout
      // would render "unable to determine" while the CLI is still working.
      if (routePath === '/api/health/ingestion') {
        asyncHandler(() => handleIngestionHealthRoute(req, res, {
          workspaceDir,
        }), 45_000)(req, res);
        return;
      }

      // 404 fallback for API routes
      sendNotFound(res, `Route ${routePath} not found`);
      return;
    }

    // 404 fallback
    sendNotFound(res, 'Not found');
  };

  return handler;
}

// ── Server startup ───────────────────────────────────────────────────────────

/** How this process was asked to start; the defaults describe the packaged entry. */
export interface ConsoleLaunch {
  /** The command line to serve with (`[node, entry, ...flags]`); defaults to this process's own. */
  readonly argv?: readonly string[];
  /**
   * Successor mode (release handover): the predecessor is still releasing the
   * port as this process boots, so "address in use" means "try again", not "stop".
   */
  readonly keepTryingToBind?: boolean;
}

export async function main(launch: ConsoleLaunch = {}): Promise<void> {
  // PRI-872: resolve the PD home BEFORE anything else. Everything below
  // (registry, update history, backups, gateway probes) derives from it, and a
  // broken experiment configuration must stop the process here instead of
  // silently serving the production install.
  let pdHome: ReturnType<typeof getPdHome>;
  try {
    pdHome = getPdHome();
  } catch (error) {
    if (error instanceof PdHomeConfigurationError) {
      console.error(`[pd-console] Refusing to start: ${error.reason}`);
      console.error(`[pd-console] ${error.message}`);
      console.error(`[pd-console] Next: ${error.nextAction}`);
      for (const [key, value] of Object.entries(error.details)) {
        console.error(`[pd-console]   ${key}=${value}`);
      }
      process.exit(1);
    }
    throw error;
  }

  const argv = launch.argv === undefined ? process.argv : [...launch.argv];
  const { workspace: namedWorkspace, port, host, scope } = parseArgs(argv, pdHome.mode);
  warnAboutLegacyAuthArgs(argv);

  if (pdHome.mode === 'experiment') {
    console.log(`[pd-console] Environment: experiment (PD_EXPERIMENT_ROOT=${pdHome.experimentRoot ?? ''})`);
    console.log(`[pd-console] PD home: ${pdHome.pdHome}`);
    console.log(`[pd-console] Workspace registry: ${pdHome.consoleConfigDir}`);
    console.log(`[pd-console] OpenClaw home: ${pdHome.openclawHome}`);
  } else {
    console.log(`[pd-console] Environment: production (PD home: ${pdHome.pdHome})`);
  }

  // The OS session is the trust boundary: the Console never has an
  // application-level credential, so it must never be reachable off-machine.
  assertLoopbackBind(host);

  const installationId = deriveInstallationId(pdHome.pdHome);
  // The catalog is created before the workspace is known: an aggregate
  // instance that names no workspace takes its anchor from the first sample.
  const targetCatalog = scope === 'aggregate' ? createTargetCatalogManager(createCliServiceHostStatusRuntime(), installationId) : null;
  let workspace = namedWorkspace;
  if (workspace === null && targetCatalog !== null) {
    const anchor = chooseAggregateAnchor(await targetCatalog.refresh());
    if (anchor === null) {
      // Loud, and in a shape the launcher can relay (SPEC §4.0: an unusable
      // entry is a structured failure, never a Console serving some directory).
      const catalog = targetCatalog.current();
      targetCatalog.stop();
      console.error(`[pd-console] No workspace of this installation can be verified: status=${catalog.status}${catalog.degradedReason !== null ? ` (${catalog.degradedReason})` : ''}.`);
      if (catalog.nextAction !== null) console.error(`[pd-console] ${catalog.nextAction}`);
      console.error('[pd-console] Refusing to start: console_no_verified_workspace | next: Bind this directory to a host (npx create-principles-disciple inside the workspace), or manage it on its own with: pd console open --scope single --workspace <dir>');
      process.exit(1);
      return;
    }
    workspace = anchor.canonicalDir;
    console.log(`[pd-console] No --workspace flag; anchored at verified workspace '${sanitizeForLog(anchor.name)}' (${anchor.hostKinds.join(', ')}).`);
  }
  if (workspace === null) throw new Error('unreachable: a single-scope instance always resolves a workspace');
  const services = await initServices(workspace, { scopeMode: scope, installationId, ...(targetCatalog !== null ? { targetCatalog } : {}) });
  // Aggregate scope keeps its target list current in the background (SPEC
  // §4.1): the first sample starts now and no request ever waits on the CLI
  // unless it explicitly asks for a refresh.
  services.targetCatalog?.start(TARGET_CATALOG_REFRESH_INTERVAL_MS);
  const stopServices = async (): Promise<void> => {
    services.targetCatalog?.stop();
    await closeServices();
  };

  // Backups live in the canonical <PD_HOME>/.pd/backups root and the Console
  // only ever reads/uses that location. Relocating legacy backup directories
  // (the old <openclawHome>/pd-backups root, extensions/ siblings) is an
  // EXPLICIT installer operation — never an implicit console-startup move of
  // Owner files.

  const server = http.createServer(handleRequest(services));

  // Anonymous Product Telemetry v1 (PRI-595~603): one fire-and-forget export
  // attempt per console startup. The console process is the long-lived PD
  // surface for Codex-host installations (the pd-hook subprocess is too
  // short-lived to host async export). All gating (flag + consent +
  // environment eligibility) happens inside the service; failures are
  // contained and never affect console behavior.
  scheduleProductTelemetryExport(
    createProductTelemetryService({ logger: { info: (m) => console.log(m), warn: (m) => console.warn(m) } }),
    workspace,
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[pd-console] Received ${signal}, shutting down...`);
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await stopServices();
    process.exit(0);
  };

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  const stopAccepting = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Keep-alive connections idle in a browser tab must not hold the port
      // hostage; requests still in flight are left to finish, within a bound.
      server.closeIdleConnections();
      setTimeout(resolve, 2000).unref();
    });
  };

  // Release handover: once this process is serving, it must not outlive the
  // release it serves. The watch re-reads the active release record; when an
  // update has replaced it, a successor on the installed code takes this port
  // and this process exits (see release-handover.ts for the safety contract).
  let watchingRelease = false;

  // Only a console that IS the installed one may start "the successor beside
  // this file" and call it the new release; decided once, at boot.
  const handover = decideReleaseHandoverWatch(
    process.env,
    isInstalledConsoleCode(path.dirname(__filename), getInstallLayoutPathsFromPdHome(pdHome).consoleDir),
  );
  let handoverOffAnnounced = false;
  /** The successor this process started, for as long as a called-off handover may have to stop it. */
  let successor: SuccessorProcess | null = null;

  // PRI-872: a second instance on an occupied port must fail with an
  // actionable message, not an unhandled 'error' stack. The usual cause is the
  // production console already listening on 3100. A handover successor is the
  // one legitimate second instance: it was started before its predecessor let
  // go of the port, so for a bounded time it retries instead of giving up.
  const listener = listenWithHandoverRetry({
    server,
    port,
    host,
    retryInUseForMs: launch.keepTryingToBind === true ? HANDOVER_BIND_WAIT_MS : 0,
    onListening: () => {
      console.log('[pd-console] Listening on http://' + host + ':' + port);
      console.log('[pd-console] Workspace: ' + workspace);
      if (services.scopeMode === 'aggregate') {
        console.log(`[pd-console] Scope: aggregate (protocol v${CONSOLE_AGGREGATION_PROTOCOL_VERSION}) — every governance workspace of this installation is served by target.`);
      }
      console.log('[pd-console] Auth: none (local OS session)');
      // rc-9: a console that will NOT hand itself over says so and why — the
      // alternative is an update that quietly ends on "restart required".
      if (!handover.watch) {
        if (!handoverOffAnnounced) {
          handoverOffAnnounced = true;
          console.log(`[pd-console] Release handover off: ${handover.reason}.`);
        }
        return;
      }
      if (watchingRelease) return;
      watchingRelease = true;
      startReleaseHandoverWatch({
        recordPath: activeReleaseRecordPath(pdHome.pdHome),
        onSuperseded: () => {
          void performReleaseHandover({
            log: (message) => console.log(message),
            startSuccessor: () => {
              successor = startConsoleSuccessor(
                { args: argv.slice(2) },
                (message) => console.log(message),
              );
              return successor;
            },
            stopAccepting,
            waitForSuccessor: () => waitUntilAnswer(
              () => probeConsolePid(consoleIdentityUrl(host, port), 1000),
              HANDOVER_HEALTHY_TIMEOUT_MS,
            ),
            // Only the process this one started is ever stopped, and only when
            // it failed to answer: it may be holding the port while it does.
            abandonSuccessor: () => stopSuccessor(successor),
            // A successor that was just stopped may still be letting go of the port.
            resumeAccepting: () => listener.relisten(HANDOVER_RELISTEN_RETRY_MS),
            exit: (code) => {
              void stopServices().finally(() => process.exit(code));
            },
          });
        },
      });
    },
    giveUp: (error) => {
      if (error.code === 'EADDRINUSE') {
        console.error(`[pd-console] Port ${port} is already in use on ${host}.`);
        console.error(pdHome.mode === 'production'
          ? `[pd-console] Another console is probably serving this installation. Stop it, or pick another port with --port.`
          : `[pd-console] Stop the process holding the port, or pass a different --port (the experiment default is ${EXPERIMENT_CONSOLE_PORT}).`);
      } else {
        console.error('[pd-console] Server error:', error);
      }
      process.exit(1);
    },
  });
}

// cli-7 / PRI-892 precedent: importing this module (a test driving
// handleRequest directly, for example) must NOT start a production console.
// The unguarded call bound port 3100 and initialized the first registered
// workspace — including the real ~/.pd history reconciliation and the
// ~/.openclaw/extensions backup migration — as an import side effect.
// Node hands argv[1] as the unresolved link path while import.meta.url is the
// realpath, so canonicalize before comparing.
function isMainModuleEntry(): boolean {
  const [, entry] = process.argv;
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModuleEntry()) {
  main().catch((err: unknown) => {
    console.error('[pd-console] Fatal startup error:', err);
    process.exit(1);
  });
}
