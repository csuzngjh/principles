---
title: Slash Commands Reference
description: Complete reference for all Principles Disciple slash commands, including usage, parameters, examples, and workflows.
---

# Slash Commands Reference

PD interacts with you through OpenClaw slash commands. This document lists all available commands with plain-language usage instructions.

::: tip Reading Guide
New here? Start with the [User Guide](./user-guide) to understand PD's core concepts, then come back here to look up specific commands.
:::

## Quick Reference Table

All commands start with `/pd-` (short aliases start with `/pd` + a single letter). They never conflict with OpenClaw's built-in commands.

| Command | Short | Category | One-line Purpose |
|---------|-------|----------|------------------|
| [`/pd-init`](#pd-init) | `/pdi` | Setup | Interview and draft the 3-section Principle Context |
| [`/pd-bootstrap`](#pd-bootstrap) | `/pdb` | Setup | Scan local toolchain (rg/sg/fd, etc.) |
| [`/pd-research`](#pd-research) | `/pdr` | Setup | Ask Agent to research tool upgrades |
| [`/pd-help`](#pd-help) | `/pdh` | Setup | List commands in-session |

---

## Setup Commands

### `/pd-init`

**Short**:`/pdi`

Initializes a new workspace. The command itself only outputs guidance text — the actual initialization is done by the Agent following that guidance: it interviews you to establish your project's strategic focus.

**Usage**

```
/pd-init
```

**What Happens**

1. The command tells the Agent to read existing context in the `OKR/` directory
2. The Agent interviews you: long-term background, important constraints, and the current long-term direction
3. The Agent drafts three Principle Context sections (Long-term Background / Important Constraints / Current Direction) and shows the draft — the Owner copies or edits `CURRENT_FOCUS.md` manually; the command never writes the file

**When to Use**

- The first time you use PD in a new workspace
- When project direction shifts significantly and you need to realign

::: tip
`/pd-init` does not directly generate `PRINCIPLES.md` or `THINKING_OS.md` — those files are created automatically by PD's background services when first needed.
:::

---

### `/pd-bootstrap`

**Short**:`/pdb`

Scans your local environment to detect which development tools are installed (rg, sg, fd, qmd, ast-grep, shellcheck) and writes the result to `.state/SYSTEM_CAPABILITIES.json`.

**Usage**

```
/pd-bootstrap
```

**Example Output**

```
🔍 Environment perception complete.
**Detected tools:** `rg`, `fd`, `ast-grep`
**Platform:** darwin
Capabilities saved to `.state/SYSTEM_CAPABILITIES.json`.
```

**When to Use**

- The first time you use PD after installation
- After installing a new tool (e.g., you just installed ast-grep) and want PD to be aware of it

---

### `/pd-research`

**Short**:`/pdr`

Asks the Agent to use web search to research the latest tools in a category and output a "Tool Upgrade Proposal". Text-only output, no side effects.

**Usage**

```
/pd-research [category]
```

**Parameters**

| Parameter | Required | Description |
|-----------|----------|-------------|
| `category` | No | Tool category to research; defaults to "modern high-performance CLI tools for coding and architecture" |

**Examples**

```
/pd-research
/pd-research fast code search tools
```

**When to Use**

- When you want to learn about the latest tools in a category (code search, doc generation, etc.)
- When `/pd-bootstrap` shows a missing tool and you want alternatives

---

### `/pd-help`

**Short**:`/pdh`

Quickly view all PD commands in-session. Since OpenClaw's `/help` does not automatically list plugin commands, PD provides its own help command.

**Usage**

```
/pd-help
```

::: tip
Can't remember the commands? Just type `/pdh` to see a quick reference table of all commands.
:::

## Operations outside OpenClaw chat

- Run `pd health --json` in the workspace for PD health.
- Run `pd console open` in the workspace to review evidence and manage activations.
- To record a correction in the current chat, use the `pd-pain-signal` skill and its session-bound `pd_submit_pain` MCP tool. Obtain explicit Owner authorization and report success only when the tool returns a recorded receipt.
