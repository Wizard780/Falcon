# Falcon v1 editor: progress

## Task
First working Falcon: Electron app (Mac + Windows), whose editor feels close to 1:1 with CardMirror (CM).
Editing mechanics come first: underline, highlight, emphasis, cite, headings, card boundaries.
CM is a reference only. Read its manual and run its behavior, but write Falcon's own code.

## Done means
1. `node scripts/probe.mjs falcon` gives the same mark map as CM (`shots/probe-cm.json`) on every case,
   except cases listed under "Known differences" with a reason.
2. The side-by-side page screenshots (`scripts/scenario.mjs cm|falcon`) show the same structure and marks.
3. Mouse: double-click word, drag by word, triple-click paragraph, click-drag snaps to words after the first word.
4. Chrome follows the approved prototype (`prototypes/falcon.html`): two-row formatting grid where each button previews its style,
   outline docked on the page's left with 1–4 levels (on by default), slim left rail, and status bar.
5. Open and save Verbatim .docx (round-trip test passes), and plain-text paste with F2.
6. `npm test` passes, `npm run build` passes, and the Electron app launches headless and renders the editor.
7. CI builds Mac and Windows (GitHub Actions matrix).

## Baseline (2026-11-01)
- Repo had no code (README only). CM web build served from `~/Downloads/debateskills/_work/cardmirror/dist` on :5301.
- CM probe results are saved in `shots/probe-cm.json`.

## Decisions
- Flat paragraph model (`paragraph` with `style` attr), like Word/Verbatim, instead of CM's card containers.
  Card boundary behavior comes from keymaps.
- Plain CSS taken from the prototype, not Tailwind. The editor chrome is small, and Tailwind adds nothing here yet.
- Default body font is Calibri (Verbatim default), falling back to Carlito and Arial.

## Known differences from CM
- F5 (Hat) and Alt-F8 (copy previous cite): CM's web build can't use these keys in the browser, so the probe
  shows a difference. Falcon does what CM's manual describes.
- Card numbering, comments, multi-doc workspace, collab, AI, and installer signing aren't built yet.
- Native drag-and-drop of selected text is off (CM's page drag also needs Mod-Shift-Alt).

## Stages (results)
- [x] scaffold: Vite + React + ProseMirror + Electron
- [x] schema + commands + keymap: probe 48/50 cases match CM (the 2 left are the CM web-key limits above)
- [x] chrome: two-row toolbar with style previews, docked outline (levels 1–4, counts), status bar with read times
- [x] mouse selection: all 8 gestures in scripts/mouse.mjs match CM exactly
- [x] docx import/export: 6 real Verbatim files (up to 17 MB, 10.8k paragraphs) round-trip exactly; python-docx reads the export
- [x] electron shell: headless smoke test passes; packaged .app launches; saves limited to user-chosen .docx paths
- [x] perf: 10.8k-paragraph file types at ~22ms dispatch-to-frame (tiny doc floor is 16.7ms), opens in ~3s
- [x] find bar, heading jumps, card moving
- [x] subagent review, PR #1 merged, CI green
- [x] release v0.1.0 published (CI-built arm64 dmg + Windows NSIS exe): https://github.com/Wizard780/Falcon/releases/tag/v0.1.0

## Failed attempts
- Electron in tests: ELECTRON_RUN_AS_NODE=1 is inherited from the host app here and turns Electron into Node. Scripts unset it.
- Hidden Electron windows have no OS focus, so the browser's own caret keys (Shift-Arrow) do nothing in tests. The smoke test selects through the editor.
- CM's Open uses showOpenFilePicker. The side-by-side script deletes it so CM falls back to a file input.
- Bisecting the 'oB' typing bug by commit was misleading: it was timing-dependent. A pause sweep (fails at 0ms, passes at 50ms) pointed at layout, not code.
- Leaving clicks inside a selection to the browser caused a late caret collapse after double-click. Now the editor handles every plain press.

## Stage: chrome matches the prototype; one v0.1.0 release (2026-11-01)
User report: the first release didn't look like prototypes/falcon.html, the scrolling animations differed,
and the Mac app opened as "damaged" without showing up in Privacy & Security.
Done means:
- Editor screen matches the prototype's editor screen (shots: /tmp/fcmp proto-doc vs app-doc): 56px file strip
  with a hover files panel, docked outline (sliding lit pill, sliding 1-4 highlight, filter, hidden tick strip with peek, Cmd-\),
  centered Classic two-row toolbar, graphite status bar.
- Home at launch and on Cmd-T (date, beam title, matrix clock, New/Open, recents with peek and undoable Clear).
- Scrolling: outline click scrolls smoothly; the lit row follows the scroll position, not the caret; the outline list follows it.
- Parity unchanged: probe 51/53, mouse 8/8, Word paste OK; npm test and build pass; Electron smoke passes.
- Mac DMG is ad-hoc signed and passes codesign deep strict verification (the 0.2.0 one wasn't: that was "damaged").
- Old releases v0.1.0 and v0.2.0 deleted, and one new v0.1.0 published from the merge commit.
Results:
- [x] chrome + home ported from the prototype's own CSS/JS (side.css, unslop.css, home.css, top-api.js Classic, kit.js, beam.js)
- [x] probe 51/53, mouse 8/8, paste OK, smoke OK (Home at launch, Esc closes, openPath refuses unpicked files)
- [x] big file: scroll median frame 16.7ms with the outline tracking; jump to the last heading lands at 16px
Decisions:
- Toolbar keeps the prototype's grid; Send became Read (no send-to-speech yet), line weight became Shrink.
- Recents reopen through a main-process list of dialog-picked paths (userData/recent-paths.json); nothing else is readable.
- Home has no favorites, tournament line or speech-doc button: there's no real data behind them yet.
Failed attempts:
- Native smooth scrollTo with a scrollend correction landed thousands of px short on big files (estimated heights
  from content-visibility). A rAF scroll that re-reads the target each frame lands exactly.

## Stage: rail, several open docs, font size, Settings (2026-11-01, PR from rail-tabs-settings)
User report (two scrawls): the hover files panel is gimmicky and can't open files; hiding the outline is hard to undo;
at depth 3 a block's chevron didn't show its tags; no way to switch between open files; no font size readout; no settings;
"can't save as". (Cmd-S did write the file: the edit was on disk. The missing piece was a visible Save / Save As.)
Done means / results (scripts/ui-check.mjs, 20/20 ok):
- [x] fixed rail: Home, New, Open, Save, Save As, Find, Outline, Read; Settings at the bottom. Hover panel removed.
- [x] several open docs: Open adds a tab (a blank Untitled is replaced), list above the outline, x closes (asks if unsaved),
      Ctrl-Tab / Mod-Shift-[ ] cycle, Mod-W closes; undo history and scroll kept per doc
- [x] depth 3: a block's chevron shows its tags
- [x] font size box (reads the selection, list of sizes); Settings (zoom, timer length, outline, shortcut list)
- [x] Mac File menu (labels only: registerAccelerator false, the page handles the keys)
- [x] crash recovery (falcon.autosave.v2) keeps every unsaved doc, not just the active one; quitting with unsaved docs asks
- [x] Settings and read mode block doc-swapping keys and menu items
- [x] probe 51/53, mouse 8/8, smoke OK, npm test + build OK
Decisions:
- Open files are listed in the outline pane, not a tab strip, so the toolbar keeps its two rows.
- Tests run Electron with FALCON_USER_DATA (a temp profile). Before this the smoke test wrote into the user's real profile.


Merge PR #2. Next by value: card numbering, send-to-speech, comments. Paste from a live Word clipboard once on a machine where opening Word is fine.

## Stage: tools row, files in the rail, prototype Settings (2026-11-01)
User recording: move the rail's file/view buttons into a row above the outline, put open files back in the rail, and make Settings look like prototypes/falcon.html.
- [x] `.tools` row (New, Open, Save, Save As | Find, Outline, Read) sits above the outline, level with the toolbar's second row and the logo
- [x] rail: Home, one button per open doc (hover name, hover ×, middle-click closes, unsaved dot, scrolls past ~8 docs), Settings
- [x] Settings: section nav with search (/), breadcrumb, Restore defaults, cards of rows; only settings that work (highlighter, zoom, outline, depth, speech length, keybindings)
- [x] checks: ui-check 28/28, vitest 32 pass, electron smoke passes, review fixes (inert behind Settings, rail overflow, stale tooltip)
- Note: the toolbar needs a ~1100px window to show in full; narrower, it packs closer and scrolls sideways.

## Stage: tables, pictures and footnotes (2026-11-02, branch tables-images)
Gap from cardmirror-gap.md: opening a file with tables, images or footnotes and saving it flattened or lost them,
the only gap that could destroy a user's work. The user also asked for easier editing and resizing, and for
pasted tables and pictures to be easy to edit.
Done means:
- Real files open with their tables (spans, merges, shading, header rows), pictures and footnotes, and a save → reopen gives the same document.
- Saved files are valid Word packages (python-docx reads them, every part is well-formed XML) with no text lost against the originals.
- Columns and pictures resize by mouse. The table bar, Tab between cells, footnote editing and insert, and paste of tables and screenshots all work in the real app.
- npm test, tsc, build, every verify-falcon journey and the Electron smoke test pass.
Results:
- [x] 12 real debate files from ~/Downloads (up to 872 pictures, 14 tables, footnotes) round-trip exactly. python-docx opens every save. Text is unchanged except no-break hyphens (already written as characters before this) and Word's duplicate text-box fallback, now read once.
- [x] vitest 213 pass (28 new in tests/media.test.ts). A second review found 5 more (a lone footnote or picture lost on cut/paste, crop lost on copy, bad picture data failing a save, nested layout tables, cell-only borders): fixed. Subagent review: 9 important findings fixed (footnote popup focus on arrow keys, shift-click cell selection, footnote links, per-keystroke footnote scan, borders, crop, unsupported picture types, motion/Enter in cells, fetching on open) plus the low ones (sanitized pasted footnotes and cell colors, adjacent tables, sticky broken overlay, multi-picture order). Journey tables-images-footnotes: 43 ok; all 13 journeys pass after merging main (smart paste rework). Typing on the 871-picture file: 16.7ms median, 20ms p90 (crash-recovery autosave stores each picture once; before that fix, p90 was over 1s). The other 10 web journeys and desktop-shell pass.
Decisions:
- prosemirror-tables for tables (column resizing, cell selection, fixTables), the one new dependency.
- Pictures are data URLs in the document, so big picture-heavy files hold their bytes in memory. A web picture that can't be fetched stays a linked picture.
- Footnotes are one-character atoms carrying their note as JSON, so find, read times and positions are unaffected and cut/paste/undo carry the note whole.
- Floating pictures open in line with the text (their position is lost, the picture isn't). Text boxes come out as paragraphs after their line. Tables nested in a cell are flattened into that cell.
- An inner column edge takes width from its neighbour, like Word, so a table stays page-wide. A document always ends with a paragraph after a final table.
- Table borders: a table with lines saves with plain single lines (custom border colours aren't kept); a table Word draws without lines stays without them (shown with faint dashed guides). Cell shading, widths, spans and header rows are kept.
- Word's picture crop (srcRect) is kept and shown. Endnotes open as footnotes so their text is kept (they save as footnotes).
- Pasted pictures in formats Word can't hold (WebP, AVIF, SVG…) are redrawn as PNG on the way in. Opening a file never fetches the web pictures linked inside it; only pasted ones are fetched.
- Charts, SmartArt, shapes and OLE objects without a picture are still dropped on open (as before this work); pictures inside footnotes too.
Open:
- Word's own clipboard gives pictures as file:// paths the page can't read, so a mixed text+picture copy from Word brings the text only. Copying the picture alone, or a screenshot, works.
- Not opened in Microsoft Word itself (no Word launch here). Package structure matches Word's own output and python-docx reads it.

## Stage: command center (2026-11-02, branch command-center)
User ask: CardMirror's Mod-Shift-Space control center, but it does everything and more. Files and the quick-card library stay out: a co-founder is building those (Cmd-K) and will join them in later.
Done means / results:
- [x] Mod-Shift-Space opens a bar laid out like CardMirror's Search Everything (low over the page, results above the box, hint strip, badges, one Esc closes, Enter on a toggle flips it, Enter on a cycle steps it)
- [x] every key binding, fixed key and toolbar action is a command (unit test fails if a new binding or pref is missing); every Settings row is a Toggle or Cycle row
- [x] beyond CardMirror: choice lists (Tab), typed choices (`light`), typed values (`zoom 150`, `14pt`, `card 12`, `depth 2`, `speech 6`), headings and cards by cite in the open file with page peeking, find/replace rows, Shift-Enter keeps it open, Mod-Z undoes the doc from it, Tab opens the row in Settings, recents, fuzzy and initials matching, dimmed rows that can't run here
- [x] vitest 181 pass, build passes, journeys command-center 35/35 plus keybindings, settings, file-search, card-formatting, find-replace, outline all ok, electron smoke ok
Decisions:
- Sources live in `src/ui/cc-sources.ts`; a files/library source can be added beside them without touching the UI.
- Settings rows read and write the same prefs as Settings; labels match Settings rows so Tab lands on them.
- Not driven in Electron: the palette itself (the smoke test only proves the desktop app still launches and renders).

## Stage: home redesign (2026-11-02, branch home-redesign)
User: the home screen was "very ugly". Picked: recent files first, quiet like the editor, cut the animated title; then a list with a preview, more background, the app's own fonts, square buttons.
- [x] header: date, a greeting by time of day, file and card counts, New / Open, the dot clock (kept)
- [x] recent files as a list (tile, name over folder and cards, when); ↑↓ or hover picks one, click or Enter opens it
- [x] beside it the picked file drawn as a page in Verbatim's styles (pocket, hats, blocks, stand-in cards highlighted in the pen color), a second sheet under it, a glass caption with Open
- [x] background: the dot field, a light from the top left, a glow in the pen color behind the page; no title beam (removed from home-fx.ts)
- [x] empty state: a blank Untitled page with New document; under ~960px of room the page hides and the list fills the width
- [x] vitest 307 pass, tsc clean; journeys settings, themes, open-save-docx, desktop-shell pass; driven in the web build (keys, hover, 1440/1100/860 widths, empty)

## Stage: performance (2026-11-02, branch perf)
User ask: app is bloated, slow and CPU-heavy; at least 50% faster, optimise React, drop bloat dependencies, shrink the bundle, OK on weak internet, better with large files. Show a chart per goal.
Done means: each goal measured before (origin/main build) and after with `scripts/perf.mjs` (headless Chromium, median of 5, 5 real files up to 30 MB of document.xml), output unchanged (import: old vs new toJSON on 655 real files; save: every saved part byte-identical on 3 files), npm test, tsc, build, Electron smoke and a real Electron open/save/reopen of the 30 MB file pass.
Results (30 MB Nordics file unless noted; perf-results/before.json, after.json, report.html):
- [x] open 5.23 s -> 0.98 s (-81%); 20 MB 3.46 -> 0.74 s (-79%)
- [x] CPU per keystroke 73 -> 23 ms (-68%); per scroll frame 54 -> 23 ms (-57%); key to screen 67 -> 28 ms
- [x] save freeze 602 -> 232 ms (-61%), same bytes
- [~] first-screen JS+CSS 250 -> 162 KB gzipped (-35%); all JS 741 -> 553 KB (-25%); ready to type on slow 3G 5.95 -> 4.21 s (-29%). Below 50%: what's left on the first screen is the editor engine (ProseMirror ~216 KB, Preact, the editor)
- [x] idle CPU already ~0 before and after (the 36 ms/s seen at first was Home's one-time title sweep); JS heap after GC unchanged
What did it:
- DOMParser (3.1 s of a 4.9 s open) replaced by src/docx/xml.ts, a small reader with the DOM calls the importer uses
- react-dom -> preact/compat: react-dom saved the selection before every render by walking every text node of the focused editor (~30 ms/render on big files)
- content-visibility: auto -> hidden unless src/editor/window.ts marks a paragraph near the screen; the browser's per-paragraph intersection observers cost ~18 ms per key and scroll frame
- big saves zip in fflate's workers; clean text skips escaping
- Settings, command center, Cmd-K and the .docx code load on first use and at idle
Decisions:
- Far off-screen paragraphs are content-visibility: hidden, so screen readers don't see them (auto kept them readable).
- Preact 10.29.8, not the new 11.x major. React's API stays the source of truth (@types/react, aliases in vite.config.ts).
Failed attempts:
- No content-visibility at all: 97 ms per key and 3.2 s open. The skipping is needed; only who decides changed.
- React.lazy + Suspense for the modals: the re-render lands outside Preact's act in tests; replaced by a small `later()` loader.
Open:
- Find selects a match but doesn't scroll to it (main does the same; not from this work).

## Stage: resizable rail (2026-11-02, branch rail-resize)
User ask: drag the left rail wider so the open files' names show.
- [x] a handle on the rail's right edge (`.rail-grip`, a separator: drag, arrow keys, Home/End); double-click resets to icons only
- [x] 56px (icons) to 300px; short of 98px it snaps back to icons, from there it opens to at least 140px, where names show (`src/ui/rail.ts`)
- [x] wide: logo, files and Settings show their names, each file gets a close button, and the hover files panel stays shut
- [x] width kept in `falcon.rail` (like zoom and outline), so it survives a restart; held to 30% of a narrow window
- [x] the toolbar packs closer by its own width (a container query) instead of the window's, so a wide rail doesn't clip it
- [x] vitest 313 pass (tests/rail.test.ts), tsc clean; drove it in the web build and in Electron (drag, relaunch on the same profile, double-click)
- [x] behind a setting, off by default (Settings > Appearance > Resizable rail, `falcon.railResize`, also in the command center): off, no handle and icons only; the dragged width is kept for when it's back on

## Stage: toolbar fills the bar, Grey theme, reader speeds for tags (2026-11-02, branch ui-polish on top of sel-read-words)
User ask (screenshots): the toolbar left a gap between the tools row and Pocket; black is too harsh, wants a greyish theme; nicer spacing; the status bar should give a selection's words and read time; each reader needs a card speed and a tags-and-analytics speed (CardMirror's tagWpm).
- [x] toolbar groups run as one evenly spaced row (4px, like the buttons inside a group) right after the tools row; spreading them apart split Cite/Emphasis off from the styles. Read and the timer at the far right, rows 6px apart
- [x] Grey preset (#202124 chrome, white page), between Dark and Light
- [x] status bar: `Sel: 7 words · 0:02 / 0:01`, only the read words (highlighted, tags, analytics, cites), set off by a divider
- [x] Settings > Speech and timers: Reader 1/2 cards, Reader 1/2 tags and analytics (Same as cards by default); cites count with tags, as in CardMirror; CardMirror settings import maps readers[n].tagWpm
- [x] vitest 332 pass, tsc clean; journeys themes, settings, command-center, card-formatting, outline ok
- [x] the outline pane's right edge drags it from 200 to 560px (40% of a narrow window), double-click resets to 280, arrows step it; kept in falcon.outlineWidth. The toolbar stays beside the tools row at any outline width
- [x] the card drag grip (six dots) hides once the mouse leaves the text (300ms grace so crossing the margin onto it still works); it used to stay stuck beside the last card. With narrow margins it sat 12px outside the page, clipped and under the outline's resize edge; it now stays inside the page

## Stage: starred files in file search (2026-11-03, branch starred-files)
User ask: in the library (file search folders, e.g. four Dropboxes), star a file so it shows first and marked as starred, and its same-named copies in the other Dropboxes stop showing.
- [x] star from Cmd-K with Alt-P (CardMirror's key) or the row's star button; starred rows get a gold star, sit under "Starred" first with no query, and outrank every other match
- [x] a starred file hides its copies, the same path inside another search folder (not open docs, not a same-named file in another folder); its row says "N more hidden" and the tooltip explains
- [x] rows name the search folder a file came from (`Team Dropbox › DA`), so same-named files can be told apart
- [x] stored in falcon.starredFiles; vitest file-search covers ranking and hiding; journey starred-files drives it with a stand-in bridge

## Fix: card grip covered the start of a line (2026-11-03, branch grip-click)
User report: the six-dot card grip won't let you click the text next to it.
- [x] with narrow margins the grip (pulled inside the page in #71) sat over the first 6 to 9px of each tag, so a click there grabbed the grip; it now slims to fit the margin (pad - 2px, 8 to 16px wide) and ends before the text
- [x] the outline's resize edge sits inside the pane (6px) instead of 4px over the page
- [x] checked at narrow and normal margins, 100% and 150% zoom: a click 2px into a tag puts the caret at its start, and the grip's center is still the grip
- [x] follow-up report "the cursor won't let me select it": the left margin (where the grip lives) was a dead zone, so a click or drag starting beside a line did nothing. A press in the margin now goes to the line's near edge (Word and CardMirror put the caret at the line's start), and the grip itself tells a click (caret at its line's start), a sideways drag (selects from the line's start) and an up/down drag (moves the card) apart. Journey margin-click covers it at normal and narrow margins

## Fix: backfiles open with the underline Word shows (2026-11-03, branch import-run-overrides)
Bug hunt (Aarav asked for "bugs and everything"): opened 500 of his .docx files through the importer and compared what Word shows with what Falcon shows and saves.
- [x] a run that keeps the Underline or Emphasis style but switches its underline off (`<w:u w:val="none"/>`, usually shrunk unread text) showed, and saved, as underlined: 101k characters in 106 of 500 files. It now shows without it; Emphasis with its underline off stays boxed only where Word still draws the box. A run's `<w:bdr w:val="none"/>` turns an Emphasis box off (underline stays)
- [x] character styles with no Falcon name lost their look: "Heading 4 Char" cites showed plain, "Strong" not bold, "8-point small" full size (45k characters in 95 of 500 files). Their bold (only on text that isn't bold already), italic, size and color now carry over
- [x] his own NATO block files open and save exactly as before (effective formatting diffed run by run)
- [x] vitest tests/import-overrides.test.ts (fails on main), journey backfile-overrides; before/after screenshot of a real Impact Defense card

## Stage: falcon on launch (2026-11-03, branch launch-falcon)
User ask: an animated falcon that sweeps in whenever the app opens and settles at the top, with Home itself exactly the same; smooth animation, a more complex falcon.
- [x] src/ui/falcon.ts draws a peregrine in SVG: layered coverts, secondaries and primaries built feather by feather, a far wing behind, barred chest, fanned tail, dark crown and mustache, hooked beak; eye ring and cere in the pen color (--ink)
- [x] on a page load that starts on Home it flies over Home on an overlay (in low from the left, past close, banking up and round), wingbeats integrated by phase so the rate can slow into a glide without a jump, banking through a low-pass, an ease-out all the way to a soft landing; 2.5 s
- [x] lands in .hm-perch, the empty strip above the date, and holds still (no loop, so Home stays at ~0 idle CPU); Home's layout is identical during, after, and with the flight off
- [x] follow-up ("falcon too close to top"; "falcon on the left to the words, get rid of the good morning, look like our logo but masculine and detailed"): the greeting is gone; the date and the line under it sit right of the logo; what lands is the logo, the app icon's head drawn in detail (hood, mustache, heavy brow over a pen-colored eye ring, notched beak, hackles, chevron feathers), growing out of the bird's eye as the bird fades
- [x] follow-up ("the transition from falcon to the logo is messy, it should be smoother"): one continuous hand-off, 1.8 to 2.95 s: the wings fold back along the body as it comes in, wings and body dissolve, and the head blends into the logo, which rides on the bird's eye (same place, bank and scale) until the bird is down, so there is never a second head; smoothstep eases throughout
- [x] any key or click lands it; Settings > Appearance > Falcon on launch (falcon.launchFalcon, on) and Reduce motion skip the flight
- [x] vitest 416 pass, tsc clean; journey launch-falcon (10 ok) films the flight and the landing in the web build

## Fix: crash recovery for block files (2026-11-03, branch big-file-recovery)
Bug hunt: opening either NATO block file said "too big for crash recovery, so save often". Crash recovery lived in localStorage (about 5M characters), so any doc over 400k (every block file and most backfiles) had none.
- [x] the desktop app keeps the docs localStorage can't hold in `userData/recovery.json` (written through a temp file, only the newest copy queued), up to 10M of content; small docs stay in localStorage as before, and the rail comes back in its order across the two
- [x] cost measured on real files: a block file's copy takes ~7 ms, a 30 MB backfile with pictures ~60 ms, once per pause in typing (800 ms debounce, at idle)
- [x] the web build has no file, so it keeps the 400k limit and the warning
- [x] vitest tests/big-recovery.test.ts (3 of 4 fail on main); scripts/electron-recovery.mjs kills the real app mid-edit and relaunches: the edit is back, unsaved, on a generated file and on a copy of NATO AT Neg; electron-smoke passes with `recovery` added to the bridge
- Note: in the app tests, a backup taken inside the same `act` as the typing records the doc as saved, because the render that marks it unsaved waits for the act to end. Not an app bug; wait in a second act (`typeAndBackUp`)


## Stage: performance, round 2 (2026-11-09, branch perf-2)
User ask: big files open faster; lightweight, less CPU and GPU even with many files open; at least 50% better in every category; a before/after chart.
Before = origin/main e43ebaca built in its own worktree. Both builds measured by this branch's `scripts/perf.mjs` (headless Chromium) and `scripts/perf-electron.mjs` (real app, all processes), runs interleaved.
Done means (30 MB Nordics file, 15k paragraphs, unless noted), each at least 50% better:
- open: `firstMs`
- CPU: `cpuPerKey`, `cpuPerScrollFrame`
- GPU and drawing: `paintPerScrollFrame + gpuPerScrollFrame` (trace: paint, layerize, commit, raster, GPU tasks)
- many files (all fixtures in one window): `openAllMs`, `switchCpu`, `idleMsPerSec`
- weight: `heapMB`, `domNodes`, Electron `memMB` with three big files open
Guards: import toJSON identical old vs new on the real-file corpus; saved parts byte-identical; vitest, tsc, build, Electron smoke and the verify-falcon journeys pass. The bench's meaning of "first screen" and "settled" stays as it is.
Baseline (1 run, to be re-measured interleaved): open 1.2 s; 43 ms CPU a key (5 ms script); 32 ms a scroll frame; 428k DOM nodes; a tab switch to the big file ~0.9 s of CPU; Electron 1.5 GB with three files.
Profile: every paragraph has DOM (content-visibility only skips layout and paint), so open, switch, memory and style recalc all scale with file size; each key forces layout (getClientRects, offsetHeight); each scroll frame calls caretPositionFromPoint and getBoundingClientRect.
Results (median of 3 alternated runs at the final commit, before -> after; perf-results/round2.json):
- [x] open: 30 MB file 1.11 -> 0.50 s (-55%); 20 MB file 0.79 -> 0.37 s (-53%)
- [x] CPU: per key 37 -> 14 ms (-61%); per scroll frame 28 -> 9 ms (-68%)
- [~] drawing + raster per scroll frame 9.5 -> 6.0 ms (-37%): paint 7.2 -> 4.0 (-45%), raster 2.3 -> 2.0. Raster is at the floor a 1,289-paragraph file also pays (2.1 ms: 400 px of new text a frame)
- [x] many files: three opened in a row 5.4 -> 1.9 s (-65%)
- [~] tab switch 384 -> 232 ms CPU (-40%), 434 -> 244 ms to the frame. What's left is mostly the crash-recovery copy of the doc switched to (data safety, left alone)
- [x] weight: heap 104 -> 43 MB (-59%); DOM nodes 428k -> 27k (-94%); Electron with three files 1627 -> 808 MB (-50%), launch to all open 5.2 -> 1.5 s
- [x] idle, Electron, three files open, all processes: 14.9 -> 1.1 ms/s (-93%) once the caret has rested (12 s after the opens), GPU process 5.4 -> 0.02; in the first seconds after the opens 18.3 -> 5.8 (-68%), GPU 7.8 -> 3.9 (-51%)
- [~] idle, headless, three files, 1.5-6.5 s after the opens: 11.0 -> 5.9 ms/s (-47%)
- [!] save freeze 216 -> 238 ms (+10%), in both passes; cause not found
- unchanged: bundle size, cold load, small files (already at the frame floor)
What did it:
- far paragraphs are empty placeholders with a kept or estimated height (window.ts node views); only text near the screen, the caret's neighbours and the doc's ends have DOM
- import: platform unzip and base64, the body read block by block, text copied out of the XML, marks cached per distinct rPr (1,508 real files import identically)
- `:root:has([data-drag])` restyled the whole page on every inserted element; now a class
- scroll: each end of the drawn range moves on its own; exact zoom (a sub-pixel shift redrew every tile); outline tracking from a few rects; the outline doesn't re-render every row
- idle: the hidden Home glow and the toast's hidden fade no longer draw frames; the caret stops blinking after 5 s without input (stays shown); a GC after opens, in the page and in main
Decisions:
- The caret resting after 5 s is the one thing a user can see. It is most of an idle window's CPU and GPU.
- Far text isn't in the DOM: spellcheck and screen readers see only what's near the screen (before, it was hidden from them too).
Guards: vitest 589 pass, tsc clean, 33 verify-falcon journeys pass, Electron smoke and recovery scripts pass, tests/window-big-file.mjs 21/21 + split 3/3, recovery.json byte-identical, export code untouched.
Open:
- Home showing costs 112 ms/s in Electron (93 GPU): the breathing glow redraws the window every frame. Stepping it or pausing it when minimised would change intended motion; not done.
- A typing pause in a big file re-serialises the whole doc for crash recovery (29 MB of JSON for Nordics).

## Stage: live co-editing (2026-11-11, branch live-editing, stacked on #147 relay-help)
Task: two or more people open the same doc by invite and see each other's edits live (CardMirror-style), from Settings > Sharing and the command center. End-to-end encrypted through the user's own free relay. Loro + loro-prosemirror (MIT, chosen in tech-stack.md). No CardMirror code.
Done means:
- [x] free-tier maths by a script from Cloudflare's published limits (`node scripts/live-free-tier.mjs`), numbers below
- [x] headless spike: two Falcon editors through Loro converge under concurrent F-keys, tables and footnotes; undo is local only; a block file types at usable speed (`tests/live-binding.test.ts`)
- [x] relay: a hibernating Room DO that only rebroadcasts ciphertext, new migration, Send Card tests still pass; an old relay without rooms is detected and the user told to redeploy (RelayGuide says so)
- [x] invites: the room key goes to a contact through Send Card's seal + inbox
- [x] UI: Settings > Sharing and the command center: start/stop for the open doc, invite a contact, accept an invite, who's in it, carets; leaving keeps the doc; .docx save after a session works
- [x] (scope added by the user) pairing codes carry their owner's relay (code v2): everyone can run their own relay, each with its own free allowance; cards and invites go to the recipient's relay, the room lives on the host's
- [x] verify-falcon journey (two contexts, `wrangler dev`): concurrent typing + formatting converge, disconnect/reconnect, late joiner, leaving, .docx saved and reopened with the same mark map; npm test, tsc, send-card and relay-guide journeys pass
- [ ] fresh-subagent review fixed; PR against main noting it's stacked on #147; CI green. No version bump (#147 has 0.1.12)
Baseline (origin/relay-help 99ab853d, fresh npm ci): vitest 674 pass / 1 skipped, tsc clean, relay tests 8/8.

Free plan (read 2026-11-11 from developers.cloudflare.com: DO pricing + limits, Workers limits; all daily, reset 00:00 UTC, fail with an error past the cap):
Worker requests 100k; DO requests 100k (incoming WebSocket messages count 1/20, outgoing free); DO duration 13,000 GB-s (128 MB × wall clock while active and not eligible to hibernate); rows written 100k (setAlarm and deletes count); rows read 5M; SQLite-backed DOs only.
A round = 2 h, 400 ms client batches, 2 ms room handler per frame, 6 connects a person, one late joiner (twice) fetching an 8 MB snapshot from a peer:

| design | 4 people, editing 50% of the time | 4 people, editing 100% | runs out first |
| --- | --- | --- | --- |
| Falcon: hibernating room, rebroadcast only, 400 ms batches, peer snapshot | 1,829 DO req, 9 GB-s, 0 rows → **54 rounds/day** | 3,629 DO req, 18 GB-s → **27 rounds/day** | DO requests |
| same with 2 / 3 people (50%) | 108 / 72 rounds/day | 54 / 36 | DO requests |
| no batching (one message per transaction, ~8/s) | 17 rounds/day | 8 | DO requests |
| a storage row per update, late joiner reads them back | 2 rounds/day | 1 | rows written |
| ws.accept() instead of hibernation | 14 rounds/day | 14 | duration (900 GB-s a round) |

Duration is never the limit with hibernation: even at 50 ms a frame a worst-case round is 450 GB-s (27 rounds still bound by requests). Worker requests (24 a round) only matter shared with Send Card.
So the design is forced: hibernation API, no storage row per update (the room writes and reads nothing), batched frames, late joiners and reconnects sync from a peer by version vector.
Risk: the pricing page doesn't say the 20:1 WebSocket ratio applies on Free; Send Card's README assumes it. Without it a worst-case 4-person round is 72k DO requests (1 round/day).

Spike (tests/live-binding.test.ts, jsdom, Falcon's real schema + plugins, updates queued so both sides edit concurrently):
- [x] joiner starts from the host snapshot exactly (mark maps and Loro JSON equal)
- [x] concurrent F9/F11/F10/F8/F7 plus typing on both sides converge
- [x] F9 and F10 on overlapping words at once: Loro keeps both marks (an invalid PM mark set, `doc.check()` throws); live-doc's `settle` removes the excluded one the same way on every peer (later in the schema stays: emphasis over underline, sub over sup). Checked: with settle off the test fails with "Invalid collection of marks"
- [x] tables: typing in two cells + a row and a column added at once converge to a valid rectangular table, but only when ONE peer runs Falcon's appendTransaction tidiers on remote changes (fixTables on both peers adds the missing cell twice, then the rows are too long, and so on: 2 columns became 7 vs 8). live-doc `guard` lets only the fixer run them on remote changes
- [x] footnotes added on both sides converge; editing the same note at once keeps one version (the note is one attr: last writer wins), the same on both
- [x] undo/redo take back only my own typing and formatting (Loro UndoManager through editor/live-hooks.ts); history comes out of a live state
- [x] big file, 4,830 paragraphs (1,200 cards): seed 0.3 s, snapshot 0.9 MB, join 0.15 s, 3.6 ms per key in the binding, 10 ms for a remote batch; 14,893 paragraphs: seed 1.1 s, 2.8 MB, join 0.5 s, 13 ms a key, 40 ms a remote batch
Decisions:
- Loro + loro-prosemirror works; no fallback to prosemirror-collab.
- Inline wasm (`loro-crdt/base64`), loaded only when a session starts: Electron loads the page from file://, where fetching a .wasm fails, and the 5 MB chunk shouldn't slow every launch.
- The binding replaces the whole doc on each remote change. editor.ts runs it through `narrowLoroReplace` (via live-hooks, so the editor never imports the CRDT): one replace per run of changed top-level nodes, matched by identity, so decorations, kept heights and the caret map normally.
- After attaching, the binding's node map is pointed at the editor's own nodes (`updateLoroToPmState` once, no ops when equal). Without it a remote batch on a 15k-paragraph file took 351 ms (fixTables re-walking everything), with it 40 ms.
- The binding stops listening while its doc is out of the editor (tab switched away): it would write into whatever doc the editor holds. Shown again it rebuilds from Loro.
Known limits: a paragraph split (Enter) is a delete plus a new paragraph in the binding, so text someone typed at the same moment after the split point lands at the end of the first half (both peers agree, nothing lost). The binding deletes absent null attrs, which Loro records as ops (harmless; the harness must deliver them, not drop them).
Failed attempts:
- First narrowing used one findDiffStart/findDiffEnd range: a batch touching the start and end of the doc replaced everything between. Replaced by per-gap narrowing.
Relay (relay/src/index.ts, migration v2 `new_sqlite_classes: ["Room"]`):
- [x] Room DO: hibernation API, no storage, no alarms; who's in it lives in socket attachments. Updates to everyone else, a joiner's ask to the peer in longest (the next on a retry: a half-dead socket can't stall a join), answers to one slot. 8 people, 1 MiB frames. `GET /v1/rooms` is answered by the Worker alone (an older relay: 404). Over the daily limit the upgrade gets a socket that says daily_limit (the browser can't see an upgrade's status)
- [x] relay tests 14/14 (8 Send Card + 6 rooms, including "a burst of frames leaves no rows": only wrangler dev's own `__miniflare_do_name` table exists, production has none)
Client (src/collab/live.ts, live-doc.ts, crypto.ts; ui/Live.tsx):
- [x] frames: [msg u32][piece u16][pieces u16][slice], parts inside; sealed AES-GCM with the room key, AAD = "falcon room v1" + room id + kind. Only this peer's own commits go out (subscribeLocalUpdates), at most one frame per 400 ms with its caret; reconnects and late joiners sync by version vector with one peer and send back what that peer lacks
- [x] fail closed: any socket loss retries (1 s to 30 s); daily_limit pauses until 00:00 UTC; an old relay says to redeploy; the doc stays editable throughout
- [x] tests/live-session.test.ts (8, an in-memory relay with rooms): join, convergence, an idle peer sends 0 frames while a typist sends ≤ 1 per 400 ms, drop + reconnect, late joiner, leave, a joiner who arrives before anyone with the doc, daily limit, old relay, relay down
- [x] invites ride in Send Card's sealed envelope (Card.invite, empty content: an older Falcon shows "a card this Falcon can't open"), kept apart from cards (not in the rail's count)
- [x] UI: Settings > Sharing > Live editing (This document: Start / Invite… / Leave; Invites to you), the Live editing panel (who's in it with their caret color, Invite per contact, Invites to you with Join/Dismiss, Leave), command center (Live editing, Start live editing, Leave live editing), status bar `Live · Blake and Casey`, carets as a bar in the person's color with their name on hover. One session per window. A joined doc opens as an unsaved tab
Pairing codes v2 (user's scope addition, 2026-11-11):
- [x] src/collab/code.ts: [2][key][kind][relay][crc]; a falcon-relay.<sub>.workers.dev relay is stored as its subdomain (76 letters for an 11-letter subdomain; a full localhost URL is 100). v1 still parses (relay null). Every one-letter typo in a v2 code is caught (unit test, every position × every letter); every two-letter typo was checked once by brute force: 0 of 1.48M (v1) and 0 of 2.74M (workers.dev v2) read as another valid code
- [x] contacts are matched by key, so the same person with a new relay replaces their old entry; a card goes to the relay the contact's code carries, else mine; each relay's daily limit pauses sends to it alone; a card carries the sender's code, so Add contact gets their relay
- [x] my code carries my relay and changes with it; the panel says people need the new one (after a Copy); with no relay my code is v1 and the panel says nobody can send to me yet (I can still send to codes that carry a relay)
- [x] invites name the room's relay (the host's) and the joiner connects there; invites go to the invitee's relay
- [x] RelayGuide: teammates don't paste your relay; each sets up their own (or a team shares one) and you swap codes. relay/README.md the same, plus rooms and updating an old relay
Verification (run 20261112T003507, origin/relay-help + this branch):
- vitest 725 pass / 1 skipped (baseline 674), tsc clean, relay tests 14/14; the live and collab suites 5 runs in a row clean (49 each); tests/live-real-docs.test.ts: going live leaves real files unchanged (3 fixtures always; locally 24 real files, 137 tables, 80 pictures)
- journeys (final run 20261112T012507): live-editing 49 ok (A and C on relay 1, B on relay 2: the invite went to relay 2, B's room socket to relay 1; a put-away live tab takes Send to speech; an older relay via a checked-in stand-in), live-editing-desktop 12 ok (the Electron file:// page loads the CRDT chunk only when a session starts, edits both ways), send-card 52 ok (A on relay 1, B on relay 2, both ways), plus send-card-desktop, relay-guide and the undo-using journeys (results below)
Decisions:
- Falcon listens to Loro in the binding's place (live-doc `listen`): the binding put the caret back from cursors computed against already-changed text, so typing ahead of someone's caret in their paragraph moved it (seen in the desktop journey screenshot: "Body from And back. the desktop."). The narrowed replace maps the caret instead; undo keeps the binding's restore
- The invite carries the room's relay (the user's design), though an earlier review suggested using only the invitee's own relay: joining is an explicit click, from a contact named in the toast
- An invite stays listed after joining (Join again, from the same invite, if the session drops or you leave); Dismiss removes it
- Live editing on a doc swaps its prosemirror-history for Loro's undo; leaving brings a fresh history back
Failed attempts:
- A live panel class `.lv` collided with the outline's level picker (flex row, mono buttons): renamed co-live
- `crypto.ts` importing `./code` broke Node's direct imports of it (relay tests, journeys): the invite relay is checked in service.ts instead
Known limits:
- Concurrent table structure changes are tidied by one peer (the one in the room longest); if that peer has the doc's tab put away, a ragged table waits until someone edits it
- Settling underline vs emphasis is a local edit, so it lands on the undo stack of the peer that settled it
- No session persistence across app restarts: a session ends when its window closes; the invite stays, so Join again works while anyone is in the room
Browser numbers (headless Chromium, the web build, 4,830-paragraph block file, scratch script):
- typing (keydown to frame, median / p90): alone 12.5 / 15 ms; live with the other's caret in the same card 13.8 / 16.7 ms; live while the other types elsewhere 12.2 / 14 ms. Carets cost nothing noticeable
- start live editing 1.4 s (command center, seed, panel); a joiner has the doc open and live in 1.1 s (an 0.9 MB snapshot in 4 pieces)
- found and fixed: a joiner who already had the host's caret froze 72 s (the binding's carets plugin logged the whole doc as JSON once per paragraph, 2,416 console errors, while its node map was still empty); now 0 errors, 1.1 s
Review (fresh subagent, read-only) and what came of it:
- [x] a joined doc's attrs reached inline styles unchecked (CSS injection: url() beacons, overlays) and table spans were unbounded: the schema now checks every value it draws into a style; spans, styles and content a node can't hold are repaired as they come from Loro, and the repair goes back into Loro; caret colors are plain hex
- [x] /v1/rooms answering anything but 200 was taken as "an old relay" and retrying stopped, so a spent day at first connect said "redeploy": only 404 means old now; 429 pauses until 00:00 UTC; 5xx retries
- [x] Send to speech into a live speech doc in a background tab was dropped while the toast said Sent, and that tab's state went stale (crash recovery, block search, unsaved dot): a put-away live tab is now kept current from Loro and takes edits (unit test + journey)
- [x] offline edits could miss the room when no peer answered the ask: sent from the version at the drop
- [x] smaller: half-received messages cleared on close/leave; leaving empties the carets store; the catch-up frame counts toward the batch window; a stranger's invite flood can't push out a contact's (oldest stranger's goes first); the free-tier maths counts each connect's handshake frames (numbers above barely move)
- not changed: an invite's relay can be any http(s) address, LAN included (joining is an explicit click on a named invite; the user asked for the invite to carry the relay); the two-letter typo guarantee was checked for workers.dev codes only (a full-URL code is longer: every one-letter typo is still caught)
Second review (fresh subagent, after the fixes above): nothing broke the hard constraints in ordinary use; hostile-peer and narrow cases fixed:
- [x] the binding's rebuild throws on a node with a non-string name (or a child that's neither node nor text), so one such write stopped all later remote changes showing: taken out of Loro and rebuilt (test: a raw Loro peer writes it and keeps typing; fails without the fix)
- [x] a caret whose bytes don't decode broke the carets plugin on every remote change: left out, and the plugin drops carets rather than throwing (test fails without the fix)
- [x] pictures from Loro: only embedded or web sources, sane sizes. A Falcon with other document types would drop what it can't build and then delete it for everyone: each name frame carries a schema fingerprint, and a mismatch ends the session (the doc stays)
- [x] an invite from a stranger is toasted as "A code not in your contacts", not the name they typed; a joiner whose first answer brings no doc asks the next peer; reassembly is capped; the code-changed note shows only when one relay replaced another
Known limits (not done):
- caret colors come from the Loro peer id (6 colors), so two people can share one; names on hover tell them apart
- web (https) pictures in a live doc load from where they point, as they do in an opened .docx (cards strip them; a live doc is joined on purpose)
- an invite's relay can be any http(s) address, LAN included (joining is a click on a named invite)
- a session ends when its window closes; Join again from the same invite works while anyone is in the room
- the binding deletes absent null attrs (a few bytes per table cell edit); settling underline vs emphasis lands on the settling peer's undo stack
Next action: PR against main (#147 merged at c28e1767, so the PR is just this branch), watch CI.

## Stage: performance, round 3 (2026-12-01, branch card-search-memory, PR #185)
User ask: card search memory 100x lower (done in PR #185's first commits), then: first build lower than 424 MB, card search faster,
and the whole app (10 files open) better on every metric: memory, speed, CPU, GPU, without losing any function. Show it empirically.
Honest floors (written before starting, so the report can't claim 100x everywhere):
- idle CPU (1.6 ms/s with 10 files, all processes) and idle GPU (0.01 ms/s) are already ~0; a 60 Hz frame is 16.7 ms, so per-key
  latency on small files can't drop below that; an empty Electron helper process is ~15 MB.
Instruments: scripts/perf-electron.mjs (real app, all processes; scroll/GPU only valid in a FALCON_BENCH window that paces frames),
scripts/perf.mjs (headless: per-key CPU/latency, open, tab switch, save freeze), scratchpad card-search harnesses (Electron footprint).
Fixture: 10 real files of the user's (3 of ~2.9k cards, then 554, 308, 170 (16 MB, pictures), 93, 61, 30, 16 cards), copied to scratch.
Before = origin/main b0d818b9 built in .claude/worktrees/perf-base. Runs interleaved.
Baseline, Electron, 10 files, SETTLE 12 s (workingSetSize): total 954 MB (renderer 591, main 207, GPU 108, network 48),
idle 1.6 ms/s, open 2.6 s.
Guards: import toJSON identical on the corpus, saved parts byte-identical, vitest, tsc, build, verify-falcon journeys, Electron smoke,
recovery, window-big-file; hibernating a background doc must keep undo, selection, scroll, unsaved state, recovery and live editing.
Card search follow-ups from review: host must use the memory-reducing GC (it shipped a plain gc()); search during a rebuild must not
wait seconds; quiet-time rest must not drop the small caches typing reuses; equivalence of partial-commit and keep-path indexes on
real data; convert4's 635 MB upgrade spike.
Results so far (macOS footprint unless noted; card search on the 1.45M-card index; app on the 10-file fixture):
- [x] card search host, real utilityProcess, paced typing over IPC: 784 MB -> 44 MB right after typing, 24 MB 30 s later
      (latency p50 5.4 -> ~6-9 ms, p90 21 -> ~37-40 ms, max 33 -> ~65-80 ms: broad 2-3 letter prefixes read postings from disk)
- [x] rebuild after one change: peak 1884 -> 100 MB, held 1884 -> 45 MB (24 MB after 30 s); a search waits <= 374 ms (was 547; 3.5 s in
      the first version of this PR)
- [x] full first build: peak 7927 -> 427 MB, held 7807 -> 30 MB; upgrade of a 0.1.24 index: 14.7 s once, peak 238 MB
- [x] exactness: 12,000 real queries (current index), 4,000 each on the first-build, rebuild and upgrade indexes: 0 mismatches;
      parseDocx identical on 19,613 files; import toJSON identical on 1,510 files
- [x] outline rows keyed by heading (were keyed by doc position, so a pause in typing rebuilt ~570 rows): CPU per key 37 -> 34 ms on a
      20k-paragraph file; new journey outline-edit-above
- [x] imported text one-byte where it fits: JS heap 65.6 -> 57.1 MB (20k-paragraph file), 95.3 -> 81.5 MB (3 files); open +3%
Findings (not changed):
- typing in a 20k-paragraph file is ~31 ms key to frame: Chromium's own InsertText forces a full layout of the page's 20k children
  (~6 ms, twice a key). Only collapsing far paragraphs out of the layout tree (a windowing rewrite) fixes it; ceiling ~31 -> ~17 ms on
  such files only. Not done here.
- the rest of the app's memory is the documents' own content (31.5M characters of text in the 10 files) and the active document's DOM;
  background-doc hibernation would save ~100 MB of ~500 but slows tab switches and touches undo, recovery and live editing. Not done.
- idle CPU/GPU are already ~0 (1.6 ms/s, 0.01 ms/s with 10 files).
- [x] Home: the outline and page under it aren't drawn once Home has faded in: Home idle GPU process 203 -> 164 MB, all processes
      309 -> 270 MB, CPU ~0.1% both; tests and scripts now wait for the editor attached, not visible (crash recovery waited forever)
- [~] whole app, 10 files open, interleaved (footprint): 497/518 -> 489/512 MB, idle CPU ~1.3-1.8 ms/s both, open ~2.6 s both: no
      real change. The page's JS heap swings ~20 MB run to run without a forced GC; with one (perf.mjs) it is 13% lower.
Findings (not changed): launch spikes the GPU process to ~600-850 MB for ~5 s (ANGLE/Metal and first raster; a bare window does the
same on a smaller scale) before settling; first-build peak ~427 MB is the build's Maps and parse garbage, not the inflate.
Verification: vitest 903 pass, tsc clean, 57 verify-falcon journeys (1,122 checks) pass apart from 4 checks that fail the same on
main (command-center empty box, settings "ten panes", window-big-file Backspace join and outline jump offset), crash recovery passes.
Next action: user review and merge of PR #185.

### Round 4: fixes from an independent verification (a63d053d)
- The scan swallowed builder errors as "file gone", so a rebuild could commit 0 cards. Fixed, with a test.
- The first scan now commits every 100 files (main parity) and still doubles. Test added.
- The cold rebuild's 1-byte vocabulary reads stalled search about 2 s. Now copied in 1 MB chunks: stall ≤ 45 ms, rebuild 4.9 → 2.5 s, and the output is byte-identical.
- convert4 and the stale rebuild carry gh/gh2, so lone-surrogate tags aren't merged. Test added. The real upgrade's bytes are unchanged.
- vitest 906 passed, tsc clean.
