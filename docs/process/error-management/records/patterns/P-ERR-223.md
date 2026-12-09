<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "pattern",
  "recordId": "P-ERR-223",
  "displayId": "ERR-223",
  "title": "One command text, three grammars: the gate's recogniser, the hint renderer and the real shell parse a recovery command differently — an exemption bypass (a backslash is not a quote escape in PowerShell) and a self-lock (the printed hint is refused by the gate that printed it)",
  "status": "active",
  "category": "Security & Safety",
  "ep": "EP-08",
  "createdAt": "2026-12-09",
  "source": "RulePolicy full audit 2026-12-08 / PRI-1342 R1"
}
-->

- **What happened**: A RuleHost rule may block every shell command of a session and tell the agent how to recover (`pd mode declare|waive`); the gate exempts exactly that command as a recovery control. The recogniser (core `bash-risk.ts`) tokenised the text with POSIX rules, where a backslash escapes a quote, while host-runtime rendered the hint with its own quoting code. On Windows the same text runs in PowerShell and, through the installer's `.cmd` shim, in cmd.exe, where a backslash is not an escape: `--reason "\"; Set-Content …; \""` read as one quoted word and was exempted, while the shells ran two statements. In the other direction the hint carried a bare backslash path (refused by the recogniser, which rejects any backslash outside quotes) or a spaced path as `"…"` without the `&` call operator, so following PD's own instruction was blocked again: under a catch-all rule the session could neither declare nor waive.
- **Why it's wrong**: Untrusted command text is judged safe by a parser that is not the program that will execute it; every difference between the two grammars is an exemption for whatever sits in the gap. And a writer/reader pair for one text form kept as two implementations drifts silently — the property suite only generated a POSIX shim, so the Windows shape was never round-tripped, on any CI runner.
- **Correct approach**: One module owns both ends: `renderPdRecoveryCommand` prints a command and `identifyRecoveryControl` reads it back; the renderer refuses to print what the recogniser would not accept, and the recogniser chooses its grammar from the shape of the trusted shim path (never `process.platform`), modelled on measured shell behaviour. Quotes are not a safety boundary on a Windows shim: shell operators are refused everywhere and free text with punctuation travels in a file (`--reason-file`).
- **How to prevent**: (1) Whenever code decides that a command text is "only X" for an exemption, name the interpreter that will run it and derive the grammar from measurements of that interpreter, not from another shell's rules. (2) The component that prints a command and the component that accepts it must be one implementation, with a round-trip test over every path shape (plain, spaced, forward slashes): `recovery-control-mode-surfaces.test.ts` and its property file (7d, 7f, 7g) are that gate and were red before the fix. (3) Prove a recovery path end to end through the real host hook on the platform whose shells differ (Codex hook on Windows, evidence in the PRI-1342 R1 PR).
- **Related, not the same root cause**: ERR-043 (a printed command that could not run) and ERR-194 / ERR-143 (quoting when *writing* into a shell) are writer-side; ERR-146 is a guard weaker than its stated rule. This record names the reader-side mismatch — the validating parser is not the executing interpreter — together with the writer/reader split as one cause.
- **Source**: RulePolicy full audit 2026-12-08 (P0 ×2), reproduced by the supervisor and by the real Codex hook; PRI-1342 R1
- **Date**: 2026-12-09
