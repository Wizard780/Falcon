/**
 * The tour's sample document: a short guide to Falcon, with an unformatted practice card near the top that the
 * hands-on steps format. It's built when the tour starts, so every key it names is the one bound right now.
 *
 * Each paragraph is a style and its runs: a string is plain text, [text, ...marks] is marked text. Edit the text
 * freely, but keep the practice card's lines (SAMPLE) as they are, or change tutorial-steps.ts with them: the steps
 * find their lines by this text.
 */
import type { Node as PMNode, Mark } from 'prosemirror-model';
import { IS_MAC, keyLabel } from '../editor/keybinds';
import { schema, type ParaStyle } from '../editor/schema';

/** The practice card, unformatted: a tag line, a cite line and a body paragraph. */
export const SAMPLE = {
  name: 'Tutorial',
  block: 'Practice card',
  tag: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit',
  cite: 'Varius 24 (Marcus Varius, fellow at the Collegium Loremense, "Dolor Sit Amet," Journal of Ipsum Studies, March 2024)',
  author: 'Varius 24',
  body: 'Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium. Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione. Neque porro quisquam est, qui dolorem ipsum quia dolor sit amet, consectetur, adipisci velit.',
  sentence: 'Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit',
  /** inside the sentence: the words the Emphasis step boxes */
  emph: 'quia voluptas sit aspernatur',
};

type Run = string | [string, ...string[]];
/** A key as this computer shows it, in brackets after the command: " (⌘O)", or nothing when it has none. */
const k = (id: string) => (keyLabel(id) ? ` (${keyLabel(id)})` : '');
/** A key on its own: "F7", or "its key" when it has none (Settings > Keybindings gives it one). */
const kk = (id: string) => keyLabel(id) || 'its key';
const copyKey = () => (IS_MAC ? 'Option' : 'Ctrl'); // page-drag.ts copyModifier

function guide(): [ParaStyle, ...Run[]][] {
  const mod = IS_MAC ? '⌘' : 'Ctrl';
  return [
    ['pocket', 'Welcome to Falcon'],
    ['normal', 'Falcon is where you cut, file and read your debate cards. Its files are ordinary Word .docx files in Verbatim\'s format, so what you make here works in Verbatim, and the other way round. The heading at the top, in a box, is a pocket: the largest heading there is.'],
    ['normal', 'Nothing in this guide is saved unless you save it, so edit it as much as you like. The tour\'s copy closes when the tour ends, and Open Falcon guide in the command center (or Settings > General) opens it again any time. Each heading below covers one part of Falcon: click one in the outline on the left to jump to it.'],

    ['hat', 'Try it: cut a card'],
    ['normal', 'The card below has no formatting yet. The tour walks you through it, or try it yourself: make the first line a tag, mark the cite, then underline, emphasize and highlight the part you\'d read, and shrink the rest.'],
    ['block', SAMPLE.block],
    ['normal', SAMPLE.tag],
    ['normal', SAMPLE.cite],
    ['normal', SAMPLE.body],

    ['hat', 'Your files'],
    ['normal', `Open…${k('open')} opens any Verbatim file or PDF, and so does dropping one onto the window. Save${k('save')} keeps your changes in that same .docx, ready for Word, Verbatim or a teammate. ${kk('new')} starts a blank file, ${kk('close')} closes the one you're in, and Home${k('home')} lists your recent files.`],
    ['normal', `Save As${k('saveAs')} can also save a different kind of copy: a Send Doc leaves out your analytics and undertags, a Read Doc keeps only what you read aloud, and a Marked Doc keeps only the cards you marked by turning all of their text red.`],
    ['normal', `To see files side by side, Shift-click one in the rail: it splits in beside the file you have open, and Shift-click takes it out again. ${kk('recentDoc')} flips between your recent files, with a preview of each. Settings > General > Workspace picks tabs in one window, a window per file, or side-by-side slots.`],
    ['normal', 'If Falcon closes without warning, it brings your open files back as they were (Settings > General > Crash recovery). That copy stays on this computer, so save a file before you share it. If Dropbox or a teammate changes a file you have open, the bottom bar says so and asks whose changes to keep.'],

    ['hat', 'Cutting from articles and PDFs'],
    ['normal', `Copy from a website and ${kk('pastePlain')} pastes it as plain text, without the site's fonts and colors. ${kk('condense')} condenses the card at your cursor: it takes out the extra spaces and blank lines pasted text brings. ${kk('condenseMerge')} merges its paragraphs into one, ${kk('condensePilcrows')} merges them and marks each old break with ¶, and ${kk('uncondense')} splits them back apart.`],
    ['normal', 'Open a PDF and it opens as itself in a tab, to read and copy from. Edit as document turns it into a Falcon file you can cut. Text you paste from a PDF has its broken words, ligatures and page numbers fixed, and Card > Repair PDF text does the same for text already in a file.'],
    ['normal', `Cutting two cards from one article? On the new card's cite line, ${kk('copyCite')} copies the cite from the card above. ${kk('changeCase')} cycles the selection through lowercase, UPPERCASE and Title Case.`],

    ['hat', 'Headings and card styles'],
    ['normal', 'A file has four sizes of heading, from biggest to smallest: pocket, hat, block, tag. Analytics and undertags get their own styles too. These are their keys, and you can change any of them in Settings > Keybindings:'],
    ['normal', `${kk('pocket')} pocket, ${kk('hat')} hat, ${kk('block')} block, ${kk('tag')} tag, ${kk('analytic')} analytic, ${kk('undertag')} undertag.`],
    ['normal', `Press a style's key and the paragraph you're in takes that style. Select several paragraphs first to style them all at once, and ${kk('clear')} turns them back into plain text.`],
    ['block', 'A block sits under a hat and holds cards'],
    ['tag', 'Each card starts with a tag: its claim in one line'],
    ['undertag', 'An undertag is a smaller line below the tag, for a caveat or some context.'],
    ['normal', ['Okafor 25', 'cite'], ', Senior Analyst at the Institute for Water Security, "Dry Years Ahead," Coastal Review, 2/11/2025, https://example.org'],
    ['normal', 'Under the cite goes the text of the article. ', [`${kk('underline')} underlines`, 'underline'], ', ', [`${kk('emphasis')} adds emphasis`, 'emphasis'], ', and ', [`${kk('highlight')} highlights the part you read aloud`, 'underline', 'highlight'], `. ${kk('shrink')} makes the words you skip smaller (press it again to shrink more, ${kk('regrow')} to undo), and ${kk('cite')} marks the cite, like "Okafor 25" above.`],
    ['analytic', 'An analytic is a point you make yourself, without evidence to back it.'],
    ['normal', `The arrow beside Highlight picks its color, and Highlight with nothing selected turns on a paintbrush: everything you drag over is highlighted until you press Esc. ${kk('shading')} gives text a background color, and the A button colors the text itself. The size box and the two A buttons beside it change the font size.`],
    ['normal', `Double-click selects a word and triple-click a paragraph. Hold ${mod} as you select to add more stretches, and one key formats all of them at once.`],

    ['hat', 'The Doc and Card menus'],
    ['normal', 'The Card menu, in the tool row, works on the card at your cursor: the condense commands, Repair PDF text, Extract Card to copy what you selected into a new card with the same tag and cite, Lock Highlighting to start a fresh pass over an old one, and quick cards.'],
    ['normal', 'The Doc menu works on the whole file. Auto-Format to Verbatim finds the tags, cites and headings in a Google Docs download or a converted PDF and styles them. Standardize Highlighting turns every highlight into your color, handy for a teammate\'s file in green. Its other commands turn analytics into tags, remove empty headings, fix gaps in underlining, and add or remove links.'],
    ['normal', `Doc > Insert adds a table, a picture or a footnote${k('insertFootnote')}. Pictures can also be pasted or dropped onto the page. Compare Text, in the command center, shows two texts side by side with the differences marked, to check a card against its article.`],
    ['normal', `A quick card is a card you read every round. Select it, or put your cursor in it, and press ${kk('addQuickCard')} to save it with a shortcut. Then type ! and the shortcut anywhere, and Tab drops the card in. Manage quick cards…, in the Card menu or Settings > Quick cards, lists them all.`],

    ['hat', 'The outline'],
    ['normal', `Every heading in the file shows in the outline on the left. A click on a row takes you to that heading, and a double-click folds the row away. The 1 to 4 buttons choose how many levels it shows. Dragging a row moves the heading with everything below it. Hold ${copyKey()} as you drag and Falcon copies it instead.`],
    ['normal', `Right-click a row to select, cut, copy or delete that heading with everything under it, or to number a card. Shift-click or ${mod}-click rows to pick several, then alphabetize them. The magnifier at the top filters the outline to what you type, and resting your pointer on a tag shows its card.`],
    ['normal', `On the page, hover a card and a grip shows in the margin beside its tag: drag it to move the card, or hold ${copyKey()} to copy it. ${kk('number')} numbers the card at your cursor and ${kk('sub')} letters it under the number above. The numbers show in Falcon but aren't saved in the file.`],

    ['hat', 'Moving around'],
    ['normal', `${kk('nextHeading')} and ${kk('prevHeading')} move heading to heading, ${kk('nextTag')} jumps to the next card's tag, and ${kk('nextBlock')} to the next block. ${kk('cardUp')} and ${kk('cardDown')} move the card at your cursor up and down past its neighbors.`],
    ['normal', `${kk('selectSection')} selects the card or heading at your cursor with everything under it, ${kk('copySection')} copies it, and ${kk('deleteSection')} deletes it.`],
    ['normal', `Type a card's cite anywhere in its file, like this mention of Okafor 25, and it links to the card: hover it to preview the card, click it to jump there, and ${kk('linkBack')} brings you back.`],
    ['normal', `${kk('zoomIn')} and ${kk('zoomOut')} zoom the page, and ${kk('zoomReset')} puts it back to 100%.`],

    ['hat', 'Read mode and timers'],
    ['normal', `Read mode${k('read')}, the eye in the tool row, shows only what you read aloud: headings, tags, cites, analytics and highlights. While it's on, the file can't be edited, copying takes only the words it shows, and Space drops a marker where you stopped. ${kk('marker')} drops one outside read mode too. Settings > Editor > Reading picks what read mode shows.`],
    ['normal', 'At the bottom of the window, Reader 1 and Reader 2 are how long each of your speakers would take to read the file, or just the selection. Change their reading speeds in Settings > Speech and timers.'],
    ['normal', 'The timer in the top bar runs your speech. Click it for the timer window with both sides\' prep, and right-click any clock to reset it. Settings > Speech and timers picks your round (Policy, LD or PF) and can put a prep clock in the top bar.'],

    ['hat', 'Build a speech'],
    ['normal', `Press ${kk('sendToSpeech')} to send the card at your cursor, or what you selected, to your speech doc. The first send makes a Speech file in the rail, marked S, and each send lands below the last. The file you're in never changes, and Undo on the message takes a send back.`],
    ['normal', `New speech doc${k('newSpeech')} starts one yourself, and the mic in the tool row makes the open file your speech doc. Settings > Speech and timers can add a Send button to the top bar.`],
    ['normal', 'To mark the cards you actually read, select each one and make all of its text red with the A button. Save As > Marked Doc then keeps only those cards, under their headings.'],
    ['normal', 'SpeechDrop, on Home, joins a round\'s room by its code. Upload sends the file you came from as it is, unsaved changes and analytics included, so to share a Send Doc, save one first and choose it. A .docx in the room opens as a Falcon tab.'],

    ['hat', 'Find your evidence'],
    ['normal', `Find${k('find')} searches this file, and ${kk('replace')} opens it with a Replace box. Find lists headings and tags first, and ${kk('findInOrder')} goes in page order from your cursor instead.`],
    ['normal', `Search files${k('search')} finds any file by name. Pick one and choose Search blocks to list its blocks and cards, and put one into your file without opening it. Search cards${k('searchCards')} searches the tags, cites and headings of every card in your files: Enter opens the card, and ${mod}+Enter drops it into the file you're in.`],
    ['normal', 'Both read the folders you add in Settings > File search, like your team\'s Dropbox, in the desktop app. Star or pin a file there to put it at the top.'],
    ['normal', 'A template is a set of files you open together, like an aff and its frontlines. Make one in Settings > Templates with New template and Add files…, then open it from the command center: type t and its name.'],
    ['normal', `The command center${k('commands')} runs any command, changes settings, and goes to any heading or cite. Type ? in it to see what it takes: h and a name jumps to a heading, f to a file, q to a quick card, and typed values like "card 12", "zoom 150" or "speech 6" do what they say.`],

    ['hat', 'Work with your team'],
    ['normal', 'Copy a card into Gmail, Google Docs or Word and it keeps its formatting. Cards pasted in from Word, Docs or CardMirror keep theirs.'],
    ['normal', 'The Sharing button in the rail sends a card straight to a teammate\'s Falcon, where it arrives as a message without taking their focus, and starts live editing, where you and your teammates edit one file together and see each other type.'],
    ['normal', 'Both go through a relay, which you set up once in Settings > Sharing: the ? beside Relay walks you through it. Then swap pairing codes with a teammate, and Send Card to… sends the card at your cursor.'],

    ['hat', 'Set it up your way'],
    ['normal', `Settings${k('settings')}, the gear at the bottom of the rail, changes every key, the theme, the fonts and how each style looks. Its search box finds any setting by name, and Settings > Appearance has a dark page for reading at night.`],
    ['normal', 'Coming from CardMirror? Settings > General > Import reads its settings file, and Export saves yours to move to another computer.'],
    ['normal', `In the desktop app, turn on AI features in Settings > AI and add your key, then ${kk('aiCite')} turns a pasted citation or link into a finished cite. Right-click a word with a red underline for spelling suggestions.`],
    ['normal', 'Replay this tour any time from Settings > General, or type Replay tutorial in the command center.'],
  ];
}

export function sampleDoc(): PMNode {
  const run = (r: Run) => {
    if (typeof r === 'string') return schema.text(r);
    const [text, ...marks] = r;
    return schema.text(text, marks.map((m): Mark => schema.marks[m].create()));
  };
  return schema.node('doc', null, guide().map(([style, ...runs]) => schema.node('paragraph', { style }, runs.map(run))));
}
