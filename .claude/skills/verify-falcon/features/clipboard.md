# Clipboard (rich copy out, smart paste in)

A Falcon copy carries the Verbatim look as inline styles, so it pastes into Gmail, Google Docs and Word with cites bold 13pt, underline, boxed emphasis, highlights (with `mso-highlight` for Word) and heading sizes. Pasting into Falcon turns other apps' formatting back into Verbatim styles.

## Sub-features

- `copy-out` Cmd-C/cut/drag, the outline's copy and Create Reference all serialize through `src/editor/clipboard-styles.ts` (`freezeStyles`).
- `read-copy` In Read mode a copy (Cmd-C, a menu's Copy, the outline's Copy) takes only the words Read mode shows, through the same serializer, so its formatting is the ordinary copy's. A tag, analytic or undertag in a card's table is drawn in line but copies as its own line, to keep its style. Cells next to each other copy as the one line they're drawn as, and several separate selections copy one per line. `readSlice` in `src/editor/save-modes.ts` builds it from `readView`. With nothing visible selected, the clipboard keeps what it had.
- `roundtrip` Falcon's own copy pastes back unchanged: on paste, `style` is dropped from every `f-*` element and the classes decide.
- `paste-in` Word (Verbatim class names or direct formatting), Google Docs, Gmail and CardMirror (`pmd-*`) HTML is rebuilt in `src/editor/paste.ts`: underline + bold or box is emphasis, bold at 13pt or more is a cite, Word's 15 highlight colors are kept (other backgrounds dropped), text shrunk below 10.5pt keeps its size. h1-h4 give pocket/hat/block/tag; bold alone never makes a heading (a cite alone on a line looks the same). Smart paste off (Settings): paragraphs, bold, italic only.
- `inline-lines` One analytic or undertag line pasted onto a line with words sits next to them and takes that line's look. On an empty line, or over a whole line, it keeps its style. Tags and headings always take their own line. Backspace at the start of an analytic joins it to the line above (`journeys/analytics-inline.mjs`).
- `pdf-repair` A plain text paste from a PDF (Settings > Editor > Repair PDF text on paste, on by default) goes through `src/editor/pdf-repair.ts`: a word hyphenated across lines is joined when the spelling dictionary knows it (the desktop preload's `isWordMisspelled`; the web build has none, so it only drops the break), a compound after self-/well-/long-… keeps its hyphen, ﬁ/ﬂ become letters, and repeated running headers and page numbers go. Card menu > Repair PDF text does the same to the selection's (or card's) paragraphs in place (`journeys/pdf-repair.mjs`; the dictionary join is in `scripts/electron-smoke.mjs`).

## Driving it with falcon-verify

- **Journey.** `$V run .claude/skills/verify-falcon/journeys/clipboard.mjs`: 14 `ok` lines. It opens the seed, boxes `next year` with F10, Mod-A + the real copy command, renders the copied HTML in a page with none of Falcon's CSS (screenshot `02-pasted-elsewhere.png`), copies it back out with Chromium's own copy (read from the real clipboard, classes and `data-*` stripped like Gmail) and pastes both versions back.
- **Read mode.** `$V run .claude/skills/verify-falcon/journeys/read-copy.mjs`: 12 `ok` lines. It drags across a card in Read mode, copies, and pastes with a real Mod-V into a page without Falcon's CSS (screenshot `pasted-read-mode-copy.png`) and into a new Falcon file. It also picks words with Cmd-click and copies those, and tries to drag the selection out with Option held, which Read mode stops.
- **Word.** `scripts/paste-word.mjs` (also in CI) pastes `tests/fixtures/word-clipboard.html`.

## Gotchas

- Reading `e.clipboardData` in a `copy` listener only sees data a handler set (ProseMirror does). A plain contenteditable's copy is written after the event: grant `clipboard-read` and use `navigator.clipboard.read()`.
- Select with Mod-A, not a DOM range: ProseMirror reads DOM selection changes asynchronously.
- The real Word/Docs/Gmail apps aren't driven; their clipboard shapes are modeled in `tests/clipboard.test.ts`.
