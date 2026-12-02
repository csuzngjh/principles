# Narration Timing Reference

Source of truth: `packages/website/video/homepage-demo/voiceover/scenes.json`
(the existing 30-second film). The new product walkthrough reuses this rhythm
for its opening chapter and extends it per chapter.

## 30-second reference film

| Scene | Start | End | Dur | 中文 | English |
| --- | --- | --- | --- | --- | --- |
| 1 | 0.0 | 4.0 | 4.0 s | 只让它修按钮，却又改了整页。 | You asked for a button fix. It rewrote the page. |
| 2 | 4.0 | 8.0 | 4.0 s | 你反复提醒：超出范围，先问我。 | You keep saying: ask before expanding scope. |
| 3 | 8.0 | 13.0 | 5.0 s | PD 将相关纠正整理成原则建议。 | PD turns related corrections into a proposed principle. |
| 4 | 13.0 | 17.0 | 4.0 s | 你审查、修改，再决定是否采用。 | You review, edit, and decide whether to adopt it. |
| 5a | 17.0 | 21.4 | 4.4 s | 下一次遇到类似情况，原则用于指导行为； | In a similar task, the principle guides behavior. |
| 5b | 21.4 | 25.0 | 3.6 s | 是否改善，仍看实际表现。 | Check what actually changes. |
| 6a | 25.0 | 27.2 | 2.2 s | 少一点重复纠正。 | Fewer repeated corrections. |
| 6b | 27.2 | 30.0 | 2.8 s | 决定权在你，随时可撤回。 | You stay in control — withdraw anytime. |

## Speaking-rate budget

| Language | Measured | Budget for new copy |
| --- | --- | --- |
| 中文 | ~4.0–4.8 characters/second | ≤ 4.5 chars/s (≈ 27 chars per 6 s) |
| English | ~2.5–3.0 words/second | ≤ 2.6 words/s (≈ 15 words per 6 s) |

Leave at least 0.4 s of silence after each sentence. Never stretch a sentence to
fill a scene; shorten the sentence instead.

## Per-chapter narration plan (draft, not recorded)

| Chapter | Target length | Beats | Notes |
| --- | --- | --- | --- |
| 01 The Problem | 35–50 s | correction → repeated correction → cost | One concrete example; no statistics |
| 02 What is PD | 60–80 s | evidence → diagnosis → proposal → review → activation | Architecture diagram on screen |
| 03 How PD Works | 90–120 s | shadow observation → Owner review → live | Say "shadow cannot block" explicitly |
| 04 Product Tour | 90–120 s | Focus → Pain → Principles → Activation → Control Center | Real Console capture only |
| 05 Real Demonstration | 60–120 s | one real correction → proposal → approval | No scripted "perfect" outcome |
| 06 Governance | 60–90 s | reversible, observable, fail-open | No claims about model training |
| 07 Getting Started | 45–60 s | install → gateway → console → health | Commands exactly as shipped |

## Voice direction

- Calm, precise, unhurried. No sales energy, no "revolutionary".
- Chinese: lower pitch (−4 to −6 Hz vs neutral), 0% rate, clear sentence-final
  falling tone.
- English: neutral US/UK, 0–8% rate, no upward inflection at sentence ends.
- Record 0.5 s of room tone before and after every take.
