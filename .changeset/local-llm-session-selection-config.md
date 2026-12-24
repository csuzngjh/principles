---
"@principles/core": minor
"@principles/host-runtime": minor
---

Add opt-in `sessionSelection` configuration in `.pd/config.yaml`, a pure local OpenAI-compatible / Ollama small-LLM relevance scorer (`scoreCandidatesWithLocalLlm`) compatible with 2-stage hierarchical routing, and unified config-driven wiring inside `createProductionHostRuntime` across all hosts (OpenClaw, Codex, WorkBuddy).
