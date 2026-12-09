<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "pattern",
  "recordId": "P-ERR-224",
  "displayId": "ERR-224",
  "title": "A classifier reports 'could not parse' as an empty result — indistinguishable from 'has no classes', so rules keyed on the result stay silent for shell wrappers and Windows executable spellings",
  "status": "active",
  "category": "Schema & Type Mistakes",
  "ep": "EP-03",
  "createdAt": "2026-12-09",
  "source": "RulePolicy full audit 2026-12-08 / PRI-1342 R1"
}
-->

- **What happened**: `classifyCommand` returned `[]` — no command classes — for a command it could not classify: `cmd /c git push`, `powershell -Command "git push"`, `bash -c "git commit"`, and any executable written with a backslash path or an `.exe` / `.cmd` / `.bat` suffix (`C:\Program Files\Git\git.exe push`). A RulePolicyV2 rule that triggers on `action.commandClasses` (`vcs_publish`, `vcs_commit`, …) therefore did not trigger for those forms, while the list looked like a definite "nothing matched".
- **Why it's wrong**: An empty collection is a claim ("this command has none of these classes"); an unparsed wrapper is the absence of a claim. Encoding the second as the first is a silent fail-open for every consumer that reads the list.
- **Correct approach**: Keep the contract's existing "unknown" marker (`unparsed: true`) for anything the classifier cannot read — wrapper interpreters, a backtick, a backslash in command position, gh with an unknown leading flag — and derive the program name the way the file system does: the basename after `/` or `\`, case-folded, with `.exe` / `.cmd` / `.bat` stripped.
- **How to prevent**: When a classifier returns a collection, define and test the representation of "could not classify" separately from "classified as none", and cover the wrapper interpreters and the platform spellings of every program the classifier knows (`command-class.test.ts` and `command-class.property.test.ts` Property 19 — red before the fix).
- **Source**: RulePolicy full audit 2026-12-08 (P1), reproduced by the supervisor; PRI-1342 R1
- **Date**: 2026-12-09
