# Music and SFX Licensing Checklist

No track may enter an edit until every box below is checked and the license file
is archived next to the asset.

## Required for every music cue

- [ ] Track title, artist/composer, and source URL recorded.
- [ ] License type recorded: CC0 / CC BY / paid royalty-free / commissioned.
- [ ] License text or invoice saved as a file in this folder.
- [ ] Commercial use and monetization explicitly allowed.
- [ ] Derivative works (cutting, looping, re-timing) explicitly allowed.
- [ ] Attribution requirement known; credit line written if required.
- [ ] No Content ID / copyright-claim risk on the target platform.
- [ ] Not a "no copyright infringement intended" disclaimer track.
- [ ] Not a trending commercial song, film score, or game soundtrack.

## Editorial fit

- [ ] 90–110 BPM, minimal/ambient, no vocals (voice-over clarity).
- [ ] Loop-friendly; no hard ending inside the loop region.
- [ ] Low mid-range energy (200–500 Hz) so it does not fight the voice.
- [ ] One emotional arc, not a trailer build.
- [ ] Cue points align with chapters: 0 / 8 / 17 / 25 s for the 30 s film.

## SFX

- [ ] Source and license recorded for every file.
- [ ] No recognizable branded sounds (OS notifications, phone ringtones).
- [ ] Short, quiet, and subordinate to narration.
- [ ] No fake "success" chime that implies a product outcome.

## Archive layout

```
07-audio/music-reference/<track-slug>/
  track.wav
  LICENSE.txt        (or invoice / license screenshot)
  SOURCE.md          (URL, artist, license, download date)
```

`music-reference/` is a candidate folder. Do not place an unlicensed track there
"just for timing" in a shared build.
