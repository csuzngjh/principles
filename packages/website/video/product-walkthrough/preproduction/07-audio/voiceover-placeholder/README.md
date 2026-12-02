# Voice-over Placeholder

No voice-over was generated for this pack.

## Why

- The task forbids fabricating product behavior, and a synthetic voice reading
  unverified claims would be harder to audit than plain text.
- No TTS provider was configured, and installing one was not necessary to prove
  the production pipeline.

## What to record

Use `../narration-timing.md` as the script and timing sheet. Record per chapter,
not per sentence, so the editor can cut on sentence boundaries.

## File naming

```
voiceover/
  zh/
    01-problem.wav
    02-product.wav
    ...
  en/
    01-problem.wav
    ...
```

## Delivery

- 48 kHz / 24-bit WAV, mono source accepted.
- 0.5 s room tone at head and tail.
- One file per chapter; no music, no processing beyond a clean gain stage.
- Name the take with a date suffix if re-recorded (`01-problem-2026-11-20.wav`).

## Do not

- Do not ship placeholder beeps or TTS as if they were final narration.
- Do not claim an outcome in the voice-over that the visuals do not show.
