---
title: PD Entry Points
description: Use PD through its OpenClaw skill, CLI, and Console.
---

# PD Entry Points

The PD plugin no longer registers OpenClaw slash commands.

| To do this | Use |
| --- | --- |
| Record an anchored correction during a conversation | Ask the agent to use the `pd-pain-signal` skill and its session-bound `pd_submit_pain` MCP tool, with explicit Owner authorization. |
| Check health and configuration | Run `pd health --json` or `pd config doctor` from the workspace terminal. |
| Review evidence and manage principles | Run `pd console open` from the workspace terminal. |
| Find terminal commands | Run `pd --help`. |
| Set long-term decision context | Follow the [Principle Context guide](./principle-context.md). The Owner controls the confirmed context. |

See the [User Guide](./user-guide) for practical workflows.
