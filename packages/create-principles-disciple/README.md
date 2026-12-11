# create-principles-disciple

MVP-First Prerequisite Installer for [Principles Disciple](https://github.com/csuzngjh/principles).

## What This Installer Delivers

| Component | Status | Description |
|-----------|--------|-------------|
| Runtime integration | Installed & verified | OpenClaw plugin with MVP activation channels |
| Operator CLI (`pd`) | Installed & verified | Command-line tool for diagnostics and demo |
| Review console | Installed & configured | Local web UI for principle review (loopback only) |

### MVP Activation Channels

Three MVP-Core channels are always enabled and cannot be disabled:

- `prompt` — soft principle injection
- `code_tool_hook` — RuleHost hard enforcement
- `defer_archive` — graceful deferral

Quiet and gone capabilities (gfi, nocturnal, idle_trigger) are **not surfaced** to users.

## Usage

### Interactive

```bash
npx create-principles-disciple
```

### Non-interactive / JSON

```bash
npx create-principles-disciple --yes --workspace "/path/to/workspace" --json
```

`--json` implies non-interactive. Output is exactly one parseable JSON object on stdout.

## Options

```text
--lang <en|zh>          Language preference (default: zh)
--force                 Force overwrite existing installation
--smart                 Smart merge mode (generate .update files)
--yes                   Non-interactive mode with defaults
--non-interactive       Skip prompts
--workspace <path>      Workspace directory
--json                  Output result as JSON (implies non-interactive)
--provider <name>       LLM provider for the pd.default runtime profile (openai/anthropic/deepseek)
--api-key-env <name>    NAME of the env var holding your LLM API key. Requires --provider
--model <id>            LLM model id (optional; the per-provider default applies when omitted)
--base-url <url>        OpenAI-compatible custom endpoint (optional; env: PD_BASE_URL)
```

## LLM runtime profile — required before the internal agents can run

PD's internal agents (diagnostician, dreamer, scribe, artificer, signal collector) call the LLM
provider **you** configure. PD ships no keys, stores no key values, and `--api-key-env` names an
environment variable rather than carrying a secret.

`--yes` without `--provider` installs in evidence-only mode: pain signals are captured and kept,
but diagnosis does not run and no principle is proposed. The post-install summary says so, and at any
later time `pd config doctor --workspace "<path>"` names the missing field. Full operator walkthrough:
[`docs/runbooks/USER_GUIDE.md`](../../docs/runbooks/USER_GUIDE.md) — “Before You Start: Give PD an LLM”.

## Post-Install Verification

The installer automatically verifies the installation during setup:

1. **Configuration** — `.pd/config.yaml` is generated and validated (ADR-0016: replaces the legacy `.pd/feature-flags.yaml`)
2. **Runtime-chain verification** — `pd config doctor --json` is executed against the installed CLI/core chain
3. **Console health** — `/api/health` is checked on the local console instance

After a successful install, you can re-verify at any time:

```bash
pd runtime canary --workspace "<path>" --json
```

## Console

The installer delivers a local pd-console web UI for principle review.

### Starting the Console

```bash
pd console --workspace "/path/to/workspace"
```

The console listens on **127.0.0.1 only** (loopback) — it is not accessible from other machines on the network. Non-loopback `--host` values are refused; there is no flag to override this.

Open `http://127.0.0.1:3100` in your browser to access the console.

### Console Security

- Binding is unconditionally loopback; a non-loopback `--host` refuses to start
- There is no token or password: opening the console is equivalent to using the current local OS session
- Cross-site requests are rejected via the `Host` / `Origin` / `Sec-Fetch-Site` allow-list; HTML responses are sent with `X-Frame-Options: DENY`

## Rerun / Reinstall

Re-running the installer updates the `.pd/config.yaml`. All three MVP-Core channels
are always enabled — the installer does not allow partial disabling of core channels.
The installer reads actual enabled channels from disk and reports them in the output.

## Update Failure Recovery

If an update fails, the installer automatically restores the previous working installation from backup. No manual recovery steps are needed.

If the installer cannot restore the backup (rare), re-run the installer with `--force`.

## Updating

PD supports updating through the Web UI:

1. Open PD Console (http://localhost:3100)
2. Navigate to Settings → Update
3. Check for updates and review version info
4. Click "Update Now" to apply

### Update Options

- **Merge Strategy**: How to handle workspace file changes
  - `smart`: Generate .update files for manual merge
  - `overwrite`: Force overwrite workspace files
  - `keep`: Keep existing workspace files unchanged
- **Backup**: Create backup before update (recommended for rollback support)

### API Endpoints

- `GET /api/update/check` — Check for available updates
- `POST /api/update/apply` — Apply an update
- `GET /api/update/status` — Get current update status
- `POST /api/update/rollback` — Rollback to previous version

## Commands

- `install` — Install PD (default command)
- `uninstall` — Remove PD (preserves user data)
- `status` — Show installation status

## Requirements

- Node.js >= 22.0.0

Self-contained native release assets are built locally (never cross-labelled) for:

| Platform | Architectures | Node.js major / ABI |
| --- | --- | --- |
| Windows | x64 | 22 / 127, 24 / 137, 26 / 147 |
| Linux | x64, arm64 | 22 / 127, 24 / 137, 26 / 147 |
| macOS | x64, arm64 | 22 / 127, 24 / 137, 26 / 147 |

Release builds require a fixed `SOURCE_DATE_EPOCH`. The output directory is published through one atomic rename and contains `payload/`, immutable `asset.tar`, and detached `asset.tar.sha256`. The installed machine does not run npm, lifecycle scripts, or native compilation.

PR feedback uses the single-target `.github/workflows/release-reproducibility.yml` quick check. Before npm publication, `publish-npm.yml` must call `.github/workflows/release-reproducibility-full.yml`: for every supported OS/CPU/Node target it builds the real production asset twice from a clean checkout, byte-compares the archives and detached digests, then installs from the archive without npm. Evidence limits: Node versions are pinned exactly, but GitHub runner images float beneath the label — the same-job double build controls toolchain drift within a job; cross-runner absolute byte-equality is not claimed. Committed dependency locks under `release-locks/` are regenerated by maintainers via `npm run generate:release-locks` and verified installable by `npm run check:release-locks`.

## License

Apache-2.0
