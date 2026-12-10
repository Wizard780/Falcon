# Decode on open (Labs)

Opening a file decodes it in over the page: the visible page (`.f-main`) turns into a wall of characters in the paper's
own colors (gray glyphs and dots), a blue front sweeps down, and the file shows through behind it, cell by cell.
The timing is replayed from a measured 60 fps clip (`src/ui/decode-timeline.ts`, 27x96 cells), from 0.5 s in to fully
decoded at 2 s, so it runs about 1.5 s. It's one `canvas.decode-in` (fixed, `z-index: 30`, no pointer events) that
removes itself.

## Sub-features

- `open` plays for a file you open: Open…, Home's recents, file search, a drop, SpeechDrop. Not for last session's
  files, a template's set, a tab switch or a file already open.
- `skip` any key, click, scroll or window resize finishes it at once. A second open replaces the first.
- `setting` Settings > Labs > Decode on open (`falcon.decodeOpen`, off by default, also in the command center).
- `reduce-motion` Reduce motion (the setting or the OS) turns it off.

## How to get to it (user POV)

- Settings > Labs > Decode on open to turn it on, then open any file.

## Driving it with falcon-verify

- **Journey.** `$V run .claude/skills/verify-falcon/journeys/decode-open.mjs`. Fourteen `ok` lines: an open plays nothing by default, the Labs toggle starts off and turning it on is stored, the overlay covers
  `.f-main` exactly, comes and goes once, runs 1.3 to 1.9 s, a key ends it, a tab switch plays nothing, turning it off
  is stored as `off` and stops it, and with Slots it plays over the slot's pane.
- **Proof.** `evidence/decode-open/` holds `mid-decode.png`, `decoded.png`, `labs-page.png` and `results.txt`.
