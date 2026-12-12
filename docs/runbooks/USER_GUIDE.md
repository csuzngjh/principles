# Principles Disciple User Guide

This guide focuses on the commands and workflows that are actually useful in the current release. The version is defined by the installer's `package.json`; this guide does not pin a milestone number.

## What The System Does

Principles Disciple now has two main responsibilities:

1. Protect the workspace while the agent is working.
2. Turn repeated mistakes into reusable internalized behavior through principles, rule implementations, and replay evaluation.

You do not need to understand the full architecture to use it. Most people only need the commands below.

### Principle Lifecycle

Principles go through four statuses:

| Status | Meaning |
|--------|---------|
| `candidate` | Newly proposed, not yet reviewed |
| `probation` | Under trial / shadow mode — active but monitored for side effects |
| `active` | Officially in effect |
| `archived` | Kept for history, not active |

## Before You Start: Give PD an LLM

PD's internal agents — diagnostician, dreamer, scribe, artificer, signal collector — make their
LLM calls with **your** provider account. PD ships no keys and stores no key values.

Three fields on the `pd.default` profile in `<workspace>/.pd/config.yaml` decide whether they can run:

```yaml
runtimeProfiles:
  pd.default:
    type: pi-ai
    provider: anthropic            # installer accepts openai | anthropic | deepseek
    model: claude-3-5-haiku-latest
    apiKeyEnv: ANTHROPIC_API_KEY   # NAME of the env var holding your key, not the key
    # Optional structured-output path. Omit it for the historical default
    # (tool_call_first). Supported values: tool_call_first, json_mode_first,
    # free_form_only. Use json_mode_first for providers that do not reliably
    # honor tool_choice but do honor OpenAI-compatible JSON-schema mode.
    # outputPathStrategy: json_mode_first
```

Pick them at install time instead, if you prefer:

```bash
npx create-principles-disciple --yes --provider anthropic --api-key-env ANTHROPIC_API_KEY
```

Or set them in the console: `pd console open --workspace "<path>"` → Control Center → runtime profiles.

**If you skip this**: pain evidence is still captured and kept, but diagnosis does not run and no
principle is proposed. `pd config doctor --workspace "<path>"` reports `needs_setup` and names the
missing field; Control Center marks the section `Needs Config`.

## Everyday Entry Points

Use the terminal for workspace health and to open the Console. Substitute the confirmed absolute workspace path:

```bash
pd health --workspace "<path>" --json
pd console open --workspace "<path>"
```

For an explicitly Owner-authorized correction in the current OpenClaw session, use the `pd-pain-signal` skill and the configured, session-bound MCP tool `pd_submit_pain`. If that tool is unavailable, report the limitation; do not guess the session or retry through another write path. The operator-only CLI recovery flow for a completed, verified session is documented in the skill and is not an anchored MCP submission.

### Migrating from legacy OpenClaw commands

| Previous workflow | Supported route |
| --- | --- |
| Status or friction reset | Check health with `pd health`. There is no replacement for the old friction-reset operation. |
| Reporting Pain in chat | Use the session-bound MCP tool described above. Review the result in PD Console. |
| Context and focus | Follow the [Principle Context guide](../../packages/website/docs/principle-context.md); only the Owner edits the confirmed `CURRENT_FOCUS.md`. |
| Samples, exports, principle and implementation actions | Inspect evidence, review a pending Owner decision and manage existing activations where controls are available in PD Console. The historical OpenClaw commands do not have one-to-one replacements; do not assume old implementation or replay behavior still exists. |

The plugin no longer registers OpenClaw slash commands. See [current entry points](../../packages/website/docs/slash-commands.md).

## How To Read Internalization Routes

Internalization route recommendations look like:

- `prompt`
- `code_tool_hook` (RuleHost)
- `defer_archive`

Interpret them like this:

- `prompt`: the principle likely needs prompt/SOP shaping first
- `code_tool_hook` (RuleHost): the principle is deterministic or high-risk enough for a code implementation
- `defer_archive`: there is not enough evidence yet, or forcing implementation would be premature

These are recommendations, not automatic actions.

## Troubleshooting

### The deployment or workspace seems unhealthy

Start with `pd health --workspace "<path>" --json`. For configuration prerequisites run `pd config doctor --workspace "<path>"`; for a particular task or decision, inspect the workspace's Console.

### A governed change is still waiting for review

Open the corresponding item in Console and review the evidence, verdict and available Owner actions. Missing evidence or an unavailable action is not authorization to change activation state directly.

### "It captures pain but never proposes a principle"

That is almost always the LLM runtime profile, not the pipeline. Diagnosing and proposing are LLM
calls made with your own provider account; when `provider`, `model` or `apiKeyEnv` is missing the
agents report `needs_setup` and stay off. Run `pd config doctor --workspace "<path>"` — it names the
missing field — then see
[Before You Start: Give PD an LLM](#before-you-start-give-pd-an-llm).

## Evaluating A Principle With Examiner

### What Examiner Does

Examiner is where the console evaluates whether a **single principle** actually changes behavior. It places that principle in a fixed set of comparison cases, runs the research pipeline, and produces a report.

The evaluated object is always one specific Principle (selected by principle id) — never the whole library, and never a single task run.

### How It Differs From Viewing Principle Details

| | Principle detail | Examiner |
|---|---|---|
| Question answered | What this principle says and what state it is in | Whether injecting it actually changed behavior |
| Data source | Ledger and activation records | Frozen experiment inputs + comparison runs + statistics |
| Output | Facts and status | Conclusion, evidence boundary, and next step |

Examiner never makes an automatic decision and never changes a principle's status.

### When To Use It

- A new principle is about to be promoted and you want to see its effect first.
- An active principle went live but did not produce the expected effect.
- You suspect the principle introduced a side effect.
- You changed the principle text or its rules and need to re-evaluate.

### First Run: Enter From Principle Detail

1. Open Controls → Principles.
2. Choose an `active` principle.
3. Click "Evaluate this principle's behavioral effect".
4. The console opens Examiner with that principle already selected.

Non-`active` principles do not show an executable entry, because the current research contract only accepts active principles. Finish the governance decision first, then come back.

### How To Read Production Evidence

The Examiner home page shows the selected principle's production evidence: ledger status, runtime activation, the production prompt-injection projection, and RuleCode attribution.

When evidence cannot be read, the page shows an explicit failure with a retry action — it never renders as "there is no evidence". Those are different facts: one is unavailable data, the other is confirmed absence.

### How To Tell Whether A Principle Can Be Evaluated (Eligibility)

Once a principle is selected, the configure page runs a read-only **eligibility pre-check**. There are three outcomes:

| Status | Meaning | What you can do |
|---|---|---|
| `ELIGIBLE` | The study can be created | Create it |
| `DEGRADED` | Creation is allowed, but some production data is unavailable | Create it, and keep the affected conclusions qualified |
| `BLOCKED` | It cannot be evaluated right now | Follow the reason and next step shown in the panel |

Common blockers:

- **Unsupported principle status**: only active principles can be evaluated.
- **Intervention not identifiable**: the workspace attributes a RuleCode to this principle but cannot show the two are independently controllable, so a bundled result cannot be attributed to the principle alone.
- **Research suite unavailable**: the selected suite does not compile.
- **Study root not writable**: the workspace research output directory failed its isolation check.

The pre-check writes nothing. When it says "creatable", creation re-runs the same checks on the server; when it says BLOCKED, creation is refused.

### How To Create A Study

1. Choose a principle.
2. Choose an experiment mode: `isolated_principle` (compare the single principle) or `full_library_incremental` (keep the library baseline).
3. Choose a server-fixed Challenge Suite (`didactic-pair` or `calibration-core`).
4. Create it.

After creation the page shows the Study ID, the production-snapshot difference markers, and the frozen inputs. Once frozen, later runs never re-read production data.

### How To Run Preflight

Preflight checks the study's integrity before execution and lists every blocker and warning:

- blocker: must be fixed; execution is refused until it is.
- warning: execution may proceed, but the result must be read with that limitation.

### How To Run An Offline Study

The offline run uses a deterministic offline simulator with **zero model calls**. It validates the research pipeline itself: input freezing, arm assignment, execution, statistics and report generation.

It **does not** prove that a real agent improved, and it does not prove a causal effect in production.

### How To Read Report V2

The first screen of a study report is the Owner Summary:

- **Conclusion**: one sentence plus a status tag.
- **What this confirmed**: three to five facts that actually matter.
- **What this cannot prove yet**: the current evidence boundary.
- **Evidence integrity**: coverage, as-of time, unresolved items, treatment fidelity, runtime loaded, control contamination, limitations.
- **Suggested next step**: gather more production evidence, repair identifiability, complete human Gold review, continue Host Readiness checks, wait for F2 authorization, or return to Principle Governance.

The report always states which execution mode produced it: offline contract validation (offline-stub), host readiness check (host-dry-run), or real host execution (f2-real-host).

### Owner Decision Handoff

The report page ends with a link back to principle governance. It only navigates: the target principle is unchanged, the report id maps to its study id, no principle status is modified, and no second decision system is created.

### Current Capability Limits And Safety Boundaries

- Every offline evaluation in this release is **offline contract validation**, not a real behavior experiment.
- **Host Dry-run** checks host run conditions (CLI, isolation, authorization file) with zero model calls; passing it is not evidence that behavior was validated.
- **F2 real-host execution is not enabled in the console.** The button is disabled and explains why; even if you call the API directly, the server still runs the Stage R and Owner authorization checks.
- **Independent human Gold review (Gate 1) is not complete.** Passing automated tests does not mean the challenge suite has independent human Gold review, so no formally trustworthy effect verdict is issued before Gate 1 clears.
- Evaluation results only support the Owner's next governance decision. They never auto-promote, auto-archive, or modify a principle.

## Console

If your deployment exposes the plugin UI, open:

```text
http://127.0.0.1:3100
```

Or launch it directly with the CLI:

```bash
pd console open --workspace "<path>"
```

Use the console for:

- reviewing queue and trend data
- inspecting correction samples
- watching principle and implementation activity at a glance

## Bottom Line

1. Use `pd health` for workspace status.
2. Use the authorized, session-bound MCP tool for current-session corrections.
3. Use PD Console for evidence and available Owner review or activation controls.
