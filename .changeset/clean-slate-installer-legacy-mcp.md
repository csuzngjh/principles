---
"create-principles-disciple": patch
---

Retire the install-layout compatibility twin and the WorkBuddy legacy user-level MCP migration path. The installer now consumes `mcpServerDir` / `getMcpServerEntry` directly from `@principles/install-layout`, and the plugin-bundled MCP binding is the single current WorkBuddy MCP source.
