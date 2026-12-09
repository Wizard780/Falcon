# Open a PDF, Auto-Format to Verbatim

Open…, dropping a file on the window, and Open With / double-click on the desktop take a PDF. Falcon reads it into a new, unsaved document in Verbatim styles: headings from the PDF's tags (Google Docs downloads carry H1-H4), else from size; cites, tags and analytics found from how the text looks; underlines, highlights, emphasis boxes, links and shrunk text kept on their words. Save asks where its .docx goes. A PDF never becomes a recent.

Doc menu > Cleanup > Auto-Format to Verbatim (also in the command center) does the same finding for an open file: the selection, or the whole document, in one undoable step. Opening a .docx with no tags that Auto-Format would give some (a Google Docs download) shows a toast with an Auto-Format button.

## Sub-features

- `pdf-open` Open… with a PDF: styles and marks, Save gives a .docx that reopens the same.
- `auto-format` the toast on an unstyled .docx, its result, and one Undo.
- `desktop` a PDF on the command line opens with pdf.js in its worker; it isn't a recent; reading it by path again is refused.

## Driving it

- `$V run .claude/skills/verify-falcon/journeys/pdf-open.mjs` (web): opens `tests/fixtures/pdf/card-tagged.pdf` and `fixtures/unstyled.docx`.
- `$V run .claude/skills/verify-falcon/journeys/pdf-open-desktop.mjs` (needs a current `dist/`): hidden Electron.
- `tests/fixtures/pdf/make.mjs` remakes the PDF fixtures (Chrome prints them the way Google Docs does). `fixtures/unstyled.docx` was made by LibreOffice from bold 13 pt HTML.

## Not covered

- Pictures in a PDF are left out. A scan (no text layer) says so; there's no OCR.
- Dropping a PDF is driven by `journeys/drop-open.mjs` (web). On the desktop a dropped PDF takes the same bytes path (`openBytes` → `readDocument`), since `falcon:open-dropped` only hands back .docx paths; that isn't driven separately.
