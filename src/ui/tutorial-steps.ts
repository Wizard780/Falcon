/**
 * The first-run tutorial's steps, in order. Edit this list to change the tour.
 *
 * To add a step, copy one of the entries below and change it:
 *   title   one short line.
 *   body    one or two plain sentences (or a function of the tour's ctx returning them), addressed to "you". Write a key with key('tag'), never "F7",
 *           so a key someone rebound in Settings shows right (the ids are in keybinds.ts and keymap.ts).
 *   target  what the glow ring goes around: a CSS selector, or a function returning the element (or a
 *           list of them). Leave it out for a card in the middle of the window. A step whose target
 *           isn't on screen is skipped, unless it says `optional: true` (then its card shows centered).
 *   enter   runs when the step starts (put the cursor somewhere, select text).
 *   leave   runs when the step ends, either way (close what the step opened).
 *   keys    the shortcuts (binding ids) you may press during the step. Every other key and click is
 *           held back while the tour runs, except on the ring's target.
 *   done    for a hands-on step: true once you've done the thing. The tour moves on by itself; Next
 *           still works for someone who can't.
 *   look    the target can be seen but not clicked.
 *   near    what the card sits beside, when not the first target (a function, like target).
 * Removing, rewording or moving a step is just editing or moving its entry.
 *
 * The tour runs in its own sample document, a short guide to Falcon (tutorial-guide.ts), which nothing saves.
 */
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { keyLabel, keyText } from '../editor/keybinds';
import { schema } from '../editor/schema';
import { SAMPLE } from './tutorial-guide';

export { SAMPLE, sampleDoc } from './tutorial-guide';

/** What steps can reach: the sample document's editor, the command center, the outline's depth and Settings. */
export type TourCtx = {
  view: () => EditorView | null;
  ccOpen: () => boolean;
  closeCc: () => void;
  depth: () => number;
  setDepth: (n: number) => void;
  /** Settings, open at one page (its id in Settings.tsx), and closed again */
  openSettings: (page: string) => void;
  closeSettings: () => void;
};
type Found = Element | Element[] | null | undefined;
export type Step = {
  title: string;
  body: string | ((ctx: TourCtx) => string);
  target?: string | ((ctx: TourCtx) => Found);
  optional?: boolean;
  enter?: (ctx: TourCtx) => void;
  leave?: (ctx: TourCtx) => void;
  keys?: string[];
  done?: (ctx: TourCtx) => boolean;
  look?: boolean;
  near?: (ctx: TourCtx) => Element | null;
};

/** A key's name as this computer shows it (⌘K, F7), or '' when it has none. */
export const key = (id: string) => keyLabel(id);
/** A command as its button or menu names it, with its key when it has one: "Find (⌘F)". */
const named = (label: string, id: string) => (key(id) ? `${label} (${key(id)})` : label);
/** "Press F7 or click Tag", or just "Click Tag" when the command has no key. */
const pressOr = (id: string, button: string) => (key(id) ? `Press ${key(id)} or click ${button}` : `Click ${button}`);

/** Where `text` sits in the doc (within one paragraph), or null. */
export function findText(doc: PMNode, text: string): { from: number; to: number } | null {
  let at: { from: number; to: number } | null = null;
  doc.descendants((n, pos) => {
    if (at) return false;
    if (!n.isTextblock) return true;
    const i = n.textContent.indexOf(text);
    if (i >= 0) at = { from: pos + 1 + i, to: pos + 1 + i + text.length };
    return false;
  });
  return at;
}
/** Is all of `text` marked with `mark`? */
export function marked(doc: PMNode, text: string, mark: string): boolean {
  const r = findText(doc, text);
  if (!r) return false;
  let all = true;
  doc.nodesBetween(r.from, r.to, (n) => { if (n.isText && !schema.marks[mark].isInSet(n.marks)) all = false; });
  return all;
}
/** Does any of `text` carry `mark`? */
export function someMarked(doc: PMNode, text: string, mark: string): boolean {
  const r = findText(doc, text);
  if (!r) return false;
  let any = false;
  doc.nodesBetween(r.from, r.to, (n) => { if (n.isText && schema.marks[mark].isInSet(n.marks)) any = true; });
  return any;
}
/** The style of the paragraph holding `text`. */
export function styleOf(doc: PMNode, text: string): string | undefined {
  const r = findText(doc, text);
  return r ? doc.resolve(r.from).parent.attrs.style as string : undefined;
}

const select = (ctx: TourCtx, text: string, caret = false) => {
  const v = ctx.view(), r = v && findText(v.state.doc, text);
  if (!v || !r) return;
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, r.from, caret ? r.from : r.to)).scrollIntoView());
  v.focus();
};
/** The paragraph holding `text`, as drawn. */
const line = (ctx: TourCtx, text: string) => {
  const v = ctx.view(), r = v && findText(v.state.doc, text);
  return v && r ? v.nodeDOM(v.state.doc.resolve(r.from).before()) as Element | null : null;
};
/** A Settings section by its heading (a page's first section is just `.st .st-body section`). */
const section = (title: string) => [...document.querySelectorAll('.st .st-body section')].find((e) => e.querySelector('h3')?.textContent === title) ?? null;
/** Settings at `page`, scrolled so the section titled `title` shows (once Settings has drawn it). */
const settingsAt = (c: TourCtx, page: string, title?: string) => {
  c.openSettings(page);
  if (title) requestAnimationFrame(() => requestAnimationFrame(() => section(title)?.scrollIntoView({ block: 'center' })));
};
const both = (ctx: TourCtx, text: string, button: string) => [line(ctx, text), document.querySelector(`[data-tour="${button}"]`)].filter((e): e is Element => !!e);

/** The outline step: it shows down to tags, so the tag you just made is there under the block, and then puts your own depth back. */
function outline(): Step {
  let mine: number | null = null;
  return {
    title: 'The outline',
    body: (c) => {
      const v = c.view(), made = !!v && styleOf(v.state.doc, SAMPLE.tag) === 'tag';
      return `This is the outline: every heading in the guide${made ? ', down to the tag you made under Practice card' : ''}. Click a row to jump to it. The numbers at the top pick how deep it goes, down to 4 for tags.`;
    },
    target: '.olp.shown',
    enter: (c) => { mine = c.depth(); c.setDepth(4); },
    leave: (c) => { if (mine !== null) c.setDepth(mine); mine = null; },
  };
}

export const STEPS: Step[] = [
  {
    title: 'Welcome to Falcon',
    body: () => 'Falcon is where you cut, organize and read debate evidence. This tour walks through it one part at a time, in a guide to Falcon that explains everything else. Esc skips the tour.',
  },
  {
    title: 'Home',
    body: 'This button opens Home: your recent files, a new document or speech doc, and SpeechDrop, which joins a round\'s room so you can upload your speech and open the other team\'s.',
    target: '.fstrip .sb-logo',
    look: true,
  },
  {
    title: 'Your open files',
    body: () => `Every file you have open is here. Shift-click one to put it side by side with the file you're in${key('recentDoc') ? `, and ${key('recentDoc')} flips between your recent files` : ''}. The tour opened a guide to Falcon, with a card at the top to practice on.`,
    target: '.fstrip .fs-docs',
    look: true,
  },
  // ---- cut a card ----
  {
    title: 'Make a tag',
    body: () => `Your cursor is on the practice card's first line. ${pressOr('tag', 'Tag')} to make it the card's tag.`,
    target: (c) => both(c, SAMPLE.tag, 'tag'),
    near: (c) => line(c, SAMPLE.body),
    enter: (c) => select(c, SAMPLE.tag, true),
    keys: ['tag'],
    done: (c) => { const v = c.view(); return !!v && styleOf(v.state.doc, SAMPLE.tag) === 'tag'; },
  },
  {
    title: 'Mark the cite',
    body: () => `The author and year are selected. ${pressOr('cite', 'Cite')} to mark them as the cite.`,
    target: (c) => both(c, SAMPLE.cite, 'cite'),
    near: (c) => line(c, SAMPLE.body),
    enter: (c) => select(c, SAMPLE.author),
    keys: ['cite'],
    done: (c) => { const v = c.view(); return !!v && marked(v.state.doc, SAMPLE.author, 'cite'); },
  },
  {
    title: 'Underline',
    body: () => `A sentence is selected. ${pressOr('underline', 'Underline')} to underline it.`,
    target: (c) => both(c, SAMPLE.body, 'underline'),
    enter: (c) => select(c, SAMPLE.sentence),
    keys: ['underline'],
    done: (c) => { const v = c.view(); return !!v && marked(v.state.doc, SAMPLE.sentence, 'underline'); },
  },
  {
    title: 'Emphasis',
    body: () => `Emphasis boxes the words that matter most, so they stand out when you read. ${pressOr('emphasis', 'Emphasis')} on the words selected.`,
    target: (c) => both(c, SAMPLE.body, 'emphasis'),
    enter: (c) => select(c, SAMPLE.emph),
    keys: ['emphasis'],
    done: (c) => { const v = c.view(); return !!v && marked(v.state.doc, SAMPLE.emph, 'emphasis'); },
  },
  {
    title: 'Highlight',
    body: () => `Now highlight the part you'll read aloud. ${pressOr('highlight', 'Highlight')}.`,
    target: (c) => both(c, SAMPLE.body, 'highlight'),
    enter: (c) => select(c, SAMPLE.sentence),
    keys: ['highlight'],
    done: (c) => { const v = c.view(); return !!v && marked(v.state.doc, SAMPLE.sentence, 'highlight'); },
  },
  {
    title: 'Shrink',
    body: () => `Shrink makes the words you don't read smaller, so the card takes less room. ${pressOr('shrink', 'Shrink')}${key('regrow') ? `, and ${key('regrow')} puts them back` : ''}.`,
    target: (c) => both(c, SAMPLE.body, 'shrink'),
    enter: (c) => select(c, SAMPLE.sentence, true),
    keys: ['shrink'],
    done: (c) => { const v = c.view(); return !!v && someMarked(v.state.doc, SAMPLE.body, 'size'); },
  },
  {
    title: 'Colors',
    body: () => `The arrows beside Highlight, Background color and Font color pick their colors. Click Highlight with nothing selected for a paintbrush that highlights whatever you drag over, until Esc. To mark a card for a Marked Doc, make all of its text red.`,
    target: '.toolbar [data-pop="highlight"]',
    look: true,
  },
  {
    title: 'The Card menu',
    body: () => `The Card menu works on the card at your cursor. Condense${key('condense') ? ` (${key('condense')})` : ''} cleans up the spaces and broken lines in pasted text, and Repair PDF text fixes words a PDF split. It can also pull part of a card into a new card, or save it as a quick card.`,
    target: '.toolbar [data-pop="card"]',
    look: true,
  },
  {
    title: 'The Doc menu',
    body: 'The Doc menu cleans up a whole file. Auto-Format to Verbatim styles a file from Google Docs or a PDF, Standardize Highlighting turns every highlight into one color, and Insert adds a table, picture or footnote.',
    target: '.toolbar [data-pop="doc"]',
    look: true,
  },
  {
    title: 'Headings',
    body: () => `Pocket, Hat and Block make the headings that organize a file, from biggest to smallest. Analytic is a point you make without a card, Undertag is a note under a tag, and ${named('Clear', 'clear')} turns a line back into plain text.`,
    target: '[data-tour="styles"]',
    look: true,
  },
  // ---- find your way ----
  outline(),
  {
    title: 'Search the outline',
    body: 'The magnifier filters the outline to the headings that match what you type. Right-click a row to select, copy or delete that heading with everything under it, or to number a card. Select several rows first to alphabetize them.',
    target: '.olp.shown [aria-label="Search the outline"]',
    look: true,
  },
  {
    title: 'Read mode',
    body: () => `Read mode${key('read') ? ` (${key('read')})` : ''} shows only what you read aloud: headings, tags, cites, analytics and highlights. While it's on, the file can't be edited, and Space drops a marker where you stopped.`,
    target: '.tools [aria-label="Read mode"]',
    look: true,
  },
  {
    title: 'The status bar',
    body: 'The bar at the bottom counts the words you\'d read aloud and how long Reader 1 and Reader 2 would take, for the whole file or just what you select. Its zoom buttons sit on the right.',
    target: 'footer.status',
    look: true,
  },
  {
    title: 'Search',
    body: () => `${named('Find', 'find')} searches this file${key('replace') ? `, and ${key('replace')} replaces too` : ''}. ${named('Search files', 'search')} finds a file by name, and ${named('Search cards', 'searchCards')} searches every card in your files: Enter opens the card, and ${keyText('Mod-Enter')} drops it into the file you're in.`,
    target: '.tools [aria-label="Find"]',
    look: true,
  },
  {
    title: 'The command center',
    body: () => (key('commands')
      ? `Press ${key('commands')} to open the command center. It runs any command, changes settings, and goes to any heading. Type ? in it to see the shortcuts, like h for headings or "card 12".`
      : 'The command center runs any command, changes settings, and goes to any heading. Give it a key in Settings.'),
    target: '.cc',
    optional: true,
    keys: ['commands'],
    done: (c) => c.ccOpen(),
    leave: (c) => c.closeCc(),
    look: true,
  },
  // ---- round day ----
  {
    title: 'Send to speech',
    body: () => `${key('sendToSpeech') ? `Press ${key('sendToSpeech')} to send` : 'Send to speech sends'} the card at your cursor to your speech document, below the last one you sent. This button makes a file the speech document.`,
    target: '.tools [aria-label="Speech doc"]',
    look: true,
  },
  {
    title: 'Save a copy',
    body: () => `Save As${key('saveAs') ? ` (${key('saveAs')})` : ''} saves the file as it is, or a copy for the round: a Send Doc without your analytics and undertags, a Read Doc with only what you read aloud, or a Marked Doc with only the cards you turned red.`,
    target: '.tools [aria-label="Save As…"]',
    look: true,
  },
  {
    title: 'The timer',
    body: 'The timer runs your speech. Click it for the timer window, with both sides\' prep, and right-click any clock to reset it.',
    target: '.timer.clock',
    look: true,
  },
  {
    title: 'Speech and timers',
    body: 'Round picks Policy, LD or PF, which sets the speeches and prep the timer steps through. Further down, set how fast each of your speakers reads, for the read times in the status bar.',
    target: '.st .st-body section',
    optional: true, // Settings opens as the step starts, after the tour checks for its target
    enter: (c) => c.openSettings('speech'),
    leave: (c) => c.closeSettings(),
    look: true,
  },
  // ---- your setup ----
  {
    title: 'Your folders',
    body: () => `In the desktop app, add the folders your files live in, like your team's Dropbox. Search files${key('search') ? ` (${key('search')})` : ''} and Search cards read them, and a starred file comes first.`,
    target: '.st .st-body section',
    optional: true,
    enter: (c) => c.openSettings('search'),
    leave: (c) => c.closeSettings(),
    look: true,
  },
  {
    title: 'Templates',
    body: 'A template is a set of files you open together, like an aff and its frontlines. Make one here with New template and Add files…, then open it from the command center: type t and its name.',
    target: '.st .st-body section',
    optional: true,
    enter: (c) => c.openSettings('templates'),
    leave: (c) => c.closeSettings(),
    look: true,
  },
  {
    title: 'Quick cards',
    body: () => `A quick card is one you read every round, saved to drop in anywhere. ${key('addQuickCard') ? `${key('addQuickCard')} saves the card at your cursor. ` : ''}Later, type ! and its shortcut, and Tab puts it in. Manage quick cards… here lists them all.`,
    target: '.st .st-body section',
    optional: true, // Settings opens as the step starts, after the tour checks for its target
    enter: (c) => c.openSettings('quickcards'),
    leave: (c) => c.closeSettings(),
    look: true,
  },
  {
    title: 'Keybindings',
    body: 'Every shortcut is here. Click one and press new keys to change it, so Falcon can match the keys you know from Verbatim. The tour and its guide always show your keys.',
    target: '.st .st-body section',
    optional: true, // Settings opens as the step starts, after the tour checks for its target
    enter: (c) => c.openSettings('keys'),
    leave: (c) => c.closeSettings(),
    look: true,
  },
  {
    title: 'Bring your settings',
    body: 'Coming from CardMirror? Import reads its settings file. Export saves all of yours, to move them to another computer.',
    target: () => section('Transfer'),
    optional: true, // Settings opens as the step starts, after the tour checks for its target
    enter: (c) => settingsAt(c, 'general', 'Transfer'),
    leave: (c) => c.closeSettings(),
    look: true,
  },
  {
    title: 'Sharing',
    body: 'Sharing sends a card straight to a teammate\'s Falcon and starts live editing, where you edit one file together. Both go through a relay you set up once in Settings > Sharing.',
    target: '.fstrip .share-b',
    optional: true,
    look: true,
  },
  {
    title: 'Settings',
    body: () => `Settings${key('settings') ? ` (${key('settings')})` : ''} changes every key, the theme, the fonts and how each style looks, and replays this tour. To read the guide this tour ran in at your own pace, type Open Falcon guide in the command center.`,
    target: '.fstrip [aria-label="Settings"]',
    look: true,
  },
];
