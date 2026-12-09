---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": minor
---

RulePolicy audit fixes (PRI-1342, R1 batch): the RuleHost gate recognises a `pd mode` / `pd activation` recovery command only behind the installer-owned absolute shim and reads it with the quoting rules of the shell that runs that shim. A Windows `.cmd` shim never treats a backslash as a quote escape, so `--reason "\"; <statement>; \""` is no longer exempted as a waiver; bare `pd activation list|deactivate` is no longer trusted. The declare/waive commands in a block message are rendered by the same core module that recognises them, so they pass the gate and run as printed on Windows (`& "<shim>"` when the path has a space). `cmd /c`, `powershell -Command`, `bash -c` and a backslash command path now classify as unparsed instead of an empty class list. `pd mode waive --reason-file <.principles/modes/*.txt>` carries a waiver reason whose punctuation a shell would act on; the block message's waive command uses it.
