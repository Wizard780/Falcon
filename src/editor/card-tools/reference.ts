import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { clipboardHTML } from '../clipboard-styles';
import { isHistoryTransaction } from 'prosemirror-history';
import { Mapping, ReplaceStep } from 'prosemirror-transform';
import { isMarkStep } from '../bulk-marks';
import { Plugin, PluginKey, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { HIGHLIGHTS, schema } from '../schema';
import { readSetting, type SettingSpec } from '../tools';
import { cardAt } from '../commands';
import { P, pref } from '../prefs';
import { READ_ALLOW_META } from '../read';
import { mappingOf } from '../exact-mapping';
import { LOCKED } from './edit';
import { bodySelection } from './scope';
import { toast } from '../../ui/toast';

const M = schema.marks;

export const refHeading: SettingSpec = {
  section: 'Card tools', kind: 'toggle', default: true, key: 'falcon.reference.heading',
  label: 'Create Reference adds a heading', hint: 'Put a heading above the copied text',
};
const brackets = [['[', ']'], ['[[', ']]'], ['<', '>'], ['<<', '>>'], ['{', '}'], ['{{', '}}']];
export const refFormat = {
  section: 'Card tools', kind: 'choice', default: '<<', key: 'falcon.reference.format',
  label: 'Create Reference heading format',
  options: [...brackets.map(([left, right]) => [left, left + 'FOR REFERENCE' + right] as [string, string]), ['custom', 'Custom']],
} satisfies SettingSpec;
// Links saved before the heading format setting put the card's cite in the heading.
const LEGACY_HEADING = '<<%CITE% FOR REFERENCE>>';

/** The heading template Create Reference uses now: a preset as written, or the custom text exactly as typed. */
export function referenceTemplate(): string {
  const format = readSetting(refFormat);
  if (format !== 'custom') return refFormat.options.find(([key]) => key === format)![1];
  const custom = pref(P.referenceTemplate);
  return custom.trim() ? custom.slice(0, 200) : P.referenceTemplate.default;
}
/** A link's stored heading: links saved before heading formats (or by Falcon 0.2.4) store true or false. */
const templateOf = (heading: unknown) => heading === true ? LEGACY_HEADING : typeof heading === 'string' ? heading : '';

/** The template with %AUTHOR%, %YEAR% and %CITE% (any case) filled from the card's cite; everything else stays as typed. */
export function referenceHeading(cite: string, template: string): string {
  const date = /(?:^|[\s,]+|(?=['’(]))\(?['’]?(\d{4}|\d{2})[A-Z]?\)?[.,;:]?$/i.exec(cite);
  const fields: Record<string, string> = { author: date ? cite.slice(0, date.index) : cite, year: date?.[1] ?? '', cite };
  let missing = false;
  const heading = template.replace(/%(author|year|cite)%/gi, (_, key: string) => {
    const value = fields[key.toLowerCase()];
    if (!value) missing = true;
    return value;
  });
  // An empty field leaves no stray space: "<<%CITE% FOR REFERENCE>>" with no cite is "<<FOR REFERENCE>>".
  return missing ? heading.replace(/ +/g, ' ').replace(/([<[{]) | (?=[>\]}])/g, '$1').trim() : heading;
}
export const refShrink: SettingSpec = {
  section: 'Card tools', kind: 'choice', default: '3', key: 'falcon.reference.shrink',
  label: 'Create Reference makes the text smaller by',
  options: [['0', 'None'], ['1', '1 pt'], ['2', '2 pt'], ['3', '3 pt'], ['4', '4 pt']],
};
export const refHighlights: SettingSpec = {
  section: 'Card tools', kind: 'choice', default: 'shading', key: 'falcon.reference.highlights',
  label: 'Create Reference turns highlights into', hint: 'Same color: a background in each highlight\'s own color',
  options: [['shading', 'Gray background'], ['convert', 'Same color'], ['keep', 'Highlights'], ['remove', 'Nothing']],
};

/** The cite-marked words of the card's cite line, like "SMITH 24". */
function citeText(line: PMNode | null): string {
  let out = '', gap = false;
  line?.forEach((n) => {
    if (!n.isText) return;
    if (!M.cite.isInSet(n.marks)) { gap = !!out; return; }
    out += (gap ? ' ' : '') + n.text;
    gap = false;
  });
  return out.replace(/\s+/g, ' ').trim().toUpperCase();
}

type Options = { by: number; hl: string; heading: string | boolean };
function settings(): Options {
  return { by: Number(readSetting(refShrink)), hl: String(readSetting(refHighlights)), heading: readSetting(refHeading) ? referenceTemplate() : '' };
}

/** A cursor or selection inside a tag takes the whole card: the tag, cite and body up to the next card. */
function wholeCard(state: Pick<EditorState, 'doc' | 'selection'>) {
  const { $from, $to } = state.selection;
  const endsAtNextLine = $to.depth === 1 && $to.index(0) === $from.index(0) + 1 && $to.parentOffset === 0;
  if ($from.depth !== 1 || $from.parent.attrs.style !== 'tag' || !($from.sameParent($to) || endsAtNextLine)) return null;
  const card = cardAt(state.doc, $from.pos);
  if (!card) return null;
  let last = card.end - 1;
  // Leave the spacer lines before the next card behind, keeping blank lines inside this one.
  while (last > card.head && state.doc.child(last).content.size === 0) last--;
  return { card, first: card.head, last };
}

/**
 * The "for reference" excerpt: an optional heading line, then the text smaller and with its highlights turned into a
 * quiet gray background, so it can be pasted as context nobody mistakes for read evidence. A body selection copies
 * exactly the selected text; with `whole`, the cursor in a tag copies the whole card. Null otherwise.
 */
export function referenceNodes(state: Pick<EditorState, 'doc' | 'selection'>, options: Options = settings(), whole = true): PMNode[] | null {
  const card = whole ? wholeCard(state) : null;
  const b = card ?? bodySelection(state);
  if (!b) return null;
  const { doc, selection: sel } = state;
  const { by, hl } = options, heading = templateOf(options.heading);
  const out: PMNode[] = [];
  if (heading) {
    const text = referenceHeading(citeText(b.card.cite === null ? null : doc.child(b.card.cite)), heading);
    if (text) out.push(schema.nodes.paragraph.create(null, schema.text(text)));
  }
  const format = (p: PMNode): PMNode => {
    const runs: PMNode[] = [];
    p.forEach((n) => {
      if (!n.isText) { runs.push(n.isLeaf ? n : format(n)); return; }
      let marks = n.marks;
      const h = M.highlight.isInSet(marks);
      if (h && hl !== 'keep') {
        marks = M.highlight.removeFromSet(marks);
        const color = hl === 'shading' ? LOCKED : hl === 'convert' ? HIGHLIGHTS[h.attrs.color] ?? HIGHLIGHTS.yellow : null;
        if (color && !M.shading.isInSet(marks)) marks = M.shading.create({ color }).addToSet(marks);
      }
      if (by) {
        const natural = p.attrs.style === 'tag' || M.cite.isInSet(marks) ? 13 : 11;
        const pt = Math.max(1, (M.size.isInSet(marks)?.attrs.pt ?? natural) - by);
        marks = pt === natural ? M.size.removeFromSet(marks) : M.size.create({ pt }).addToSet(marks);
      }
      runs.push(n.mark(marks));
    });
    return p.copy(Fragment.fromArray(runs));
  };
  let start = sel.$from.start(1) + (b.first === sel.$from.index(0) ? 0 : sel.$from.parent.nodeSize);
  for (let i = b.first; i <= b.last; i++) {
    const p = doc.child(i);
    out.push(format(card ? p : p.cut(Math.max(0, sel.from - start), Math.min(p.content.size, sel.to - start))));
    start += p.nodeSize;
  }
  return out;
}

/** HTML for the clipboard: Falcon's own markup (so it pastes back exactly), with inline styles for Gmail, Docs and Word. */
export function referenceHTML(nodes: PMNode[]): string {
  return clipboardHTML(Fragment.fromArray(nodes));
}

/**
 * Create Reference: copy the excerpt to the clipboard as rich text, with plain text alongside.
 * A body excerpt pasted in this document stays linked to its source; a whole card copied from its tag is a plain copy.
 */
export const createReference: Command = (state, dispatch) => {
  const options = settings();
  const nodes = referenceNodes(state, options);
  if (!nodes) return false;
  if (!dispatch) return true;
  let html = referenceHTML(nodes);
  if (!wholeCard(state)) {
    const token = crypto.randomUUID();
    const { $from, $to } = state.selection;
    const from = $from.pos + ($from.parentOffset === $from.parent.content.size ? 2 : 0);
    const to = $to.pos - ($to.parentOffset === 0 ? 2 : 0);
    dispatch(state.tr.setMeta(pending, { token, from, to, ...options }));
    html = html.replace('<p', `<p data-falcon-reference="${token}"`);
  }
  const plain = nodes.map((n) => n.textBetween(0, n.content.size, '\n')).join('\n\n');
  const blob = (s: string, type: string) => new Blob([s], { type });
  // a promise chain, so a missing clipboard API (an old webview) lands in the same catch
  void Promise.resolve()
    .then(() => navigator.clipboard.write([new ClipboardItem({ 'text/html': blob(html, 'text/html'), 'text/plain': blob(plain, 'text/plain') })]))
    .catch(() => navigator.clipboard.writeText(plain))
    .then(() => toast.success('Copied the reference'), () => toast.error("Couldn't copy to the clipboard"));
  return true;
};

type Source = ReturnType<typeof settings> & { from: number; to: number };
type Link = Source & { start: number; end: number };
type Pending = Source & { token: string };
const pending = new PluginKey<Pending | null>('reference');

function excerpt(doc: PMNode, source: Source) {
  const { from, to } = source;
  if (from >= to || !doc.resolve(from).parent.inlineContent || !doc.resolve(to).parent.inlineContent) return null;
  const nodes = referenceNodes({ doc, selection: TextSelection.create(doc, from, to) }, source, false);
  return nodes && Fragment.fromArray(nodes);
}

function mapSource<T extends Source>(s: T, mapping: Mapping, doc: PMNode): T {
  let from = mapping.map(s.from, -1), to = mapping.map(s.to, 1);
  // Enter at either edge creates a new line outside the excerpt.
  const right = mapping.map(s.from, 1), left = mapping.map(s.to, -1);
  if (from < right && doc.resolve(from).parentOffset === doc.resolve(from).parent.content.size &&
      doc.resolve(from).index(0) < doc.resolve(right).index(0)) from = right;
  if (left < to && !doc.resolve(to).parentOffset && doc.resolve(left).index(0) < doc.resolve(to).index(0)) to = left;
  return { ...s, from, to };
}

// Typing and formatting usually touch one paragraph. Structural edits take the full validation path.
function inlineEdit(trs: readonly Transaction[], old: PMNode, doc: PMNode) {
  let from = Infinity, to = -1;
  for (const tr of trs) for (const step of tr.steps) {
    if (step instanceof ReplaceStep) {
      if (trs.length !== 1 || tr.steps.length !== 1 || step.slice.openStart || step.slice.openEnd ||
          (step.slice.size && !step.slice.content.firstChild?.isInline)) return null;
    } else if (!isMarkStep(step)) return null;
    from = Math.min(from, step.from);
    to = Math.max(to, step.to);
  }
  const a = old.resolve(from);
  if (a.depth !== 1 || !a.sameParent(old.resolve(to))) return null;
  // Clearing or filling the first line can change which paragraph supplies the citation.
  const index = a.index(0), line = doc.child(index);
  if (!a.parent.content.size || !line.content.size || a.parent.rangeHasMark(0, a.parent.content.size, M.cite) ||
      line.rangeHasMark(0, line.content.size, M.cite)) {
    const card = cardAt(old, from);
    if (card && (card.cite === index || card.cite !== cardAt(doc, from)?.cite)) {
      to = a.after();
      for (let i = index + 1; i < card.end; i++) to += old.child(i).nodeSize;
    }
  }
  return { from, to };
}

function moved(link: Link, from: number, to: number, start: number, end: number): Link {
  return link.from === from && link.to === to && link.start === start && link.end === end
    ? link : { ...link, from, to, start, end };
}

const plainPastes = new WeakSet<Slice>();

export const referencePlugin = new Plugin<Pending | null>({
  key: pending,
  state: {
    init: () => null,
    apply(tr, prev) {
      if (tr.getMeta(pending)) return tr.getMeta(pending);
      if (!prev || !tr.docChanged) return prev;
      const mapped = mapSource(prev, mappingOf(tr), tr.doc);
      return mapped.from < mapped.to ? mapped : null;
    },
  },
  props: {
    transformPasted(slice, _view, plain) {
      if (plain) plainPastes.add(slice);
      return slice;
    },
    handlePaste(view, event, slice) {
      if (plainPastes.has(slice)) return false;
      const { state } = view, copy = pending.getState(state);
      if (!copy || state.selection.$from.depth !== 1 || state.selection.$to.depth !== 1) return false;
      const { token, ...source } = copy;
      if (!event.clipboardData?.getData('text/html').includes(`data-falcon-reference="${token}"`)) return false;
      const { from, to, $from, empty } = state.selection;
      const links: Link[] = state.doc.attrs.references;
      if (links.some(l => source.from < l.end && source.to > l.start)) return false;
      const after = empty && from === source.to && $from.parentOffset === $from.parent.content.size;
      const before = empty && from === source.from && !$from.parentOffset;
      if (!before && !after && from <= source.to && to >= source.from) return false;
      const content = excerpt(state.doc, source);
      if (!content) return false;
      const tr = state.tr;
      if (before || after) tr.insert(before ? $from.before() : $from.after(), content);
      else tr.replaceSelection(new Slice(content, 0, 0));
      let start = -1;
      tr.doc.nodesBetween(Math.max(0, from - 1), tr.mapping.map(Math.min(to + 1, state.doc.content.size)), (node, pos) => {
        if (node === content.firstChild) start = pos;
        return false;
      });
      if (start < 0) return false;
      const link = { ...mapSource(source, tr.mapping, tr.doc), start, end: start + content.size };
      view.dispatch(tr.setMeta('newReference', link).setMeta('paste', true).setMeta('uiEvent', 'paste').scrollIntoView());
      return true;
    },
  },
  appendTransaction(trs, old, state) {
    const links: Link[] = old.doc.attrs.references ?? [];
    const paste = trs.findIndex(t => t.getMeta('newReference'));
    const added: Link | undefined = trs[paste]?.getMeta('newReference');
    if ((!links.length && !added) || !trs.some(t => t.docChanged) || trs.some(t => isHistoryTransaction(t) || t.getMeta('remoteReferences'))) return null;
    const mapping = new Mapping();
    for (const t of trs) mapping.appendMapping(mappingOf(t));
    const edit = inlineEdit(trs, old.doc, state.doc);
    const tr = state.tr, next: Link[] = [];
    for (const link of links) {
      const start = mapping.map(link.start, 1), end = mapping.map(link.end, -1);
      if (edit && (edit.to < link.from || edit.from > link.to) && (edit.to < link.start || edit.from > link.end)) {
        next.push(moved(link, mapping.map(link.from, -1), mapping.map(link.to, 1), start, end));
        continue;
      }
      // Direct edits to the copy turn it into ordinary text.
      if (start >= end || end > state.doc.content.size || link.end > old.doc.content.size) continue;
      const target = state.doc.slice(start, end);
      if (!old.doc.slice(link.start, link.end).eq(target)) continue;
      if (link.to > old.doc.content.size) continue;
      const source = mapSource(link, mapping, state.doc);
      const content = excerpt(state.doc, source);
      if (!content || (source.from < end && source.to > start)) continue;
      // Keep unchanged runs out of the undo history when a single word changes.
      const diff = target.content.findDiffStart(content);
      if (diff !== null && target.content.childCount !== content.childCount) {
        tr.replaceWith(tr.mapping.map(start), tr.mapping.map(end), content);
      } else if (diff !== null) {
        const { a, b } = target.content.findDiffEnd(content)!;
        const overlap = Math.max(0, diff - a, diff - b);
        const pos = tr.mapping.map(start);
        tr.replace(pos + diff, pos + a + overlap, state.doc.copy(content).slice(diff, b + overlap));
      }
      next.push(moved(link, source.from, source.to, start, end));
    }
    if (added) {
      const after = new Mapping();
      for (const t of trs.slice(paste + 1)) after.appendMapping(mappingOf(t));
      next.push({ ...mapSource(added, after, state.doc), start: after.map(added.start, 1), end: after.map(added.end, -1) });
    }
    const updated = tr.docChanged ? next.map(l => moved(l, tr.mapping.map(l.from, -1), tr.mapping.map(l.to, 1),
      tr.mapping.map(l.start, -1), tr.mapping.map(l.end, 1))) : next;
    if (updated.length !== links.length || updated.some((l, i) => l !== links[i])) tr.setDocAttribute('references', updated);
    if (trs.every(t => t.getMeta('addToHistory') === false)) tr.setMeta('addToHistory', false);
    if (trs.some(t => t.getMeta(READ_ALLOW_META) || t.getMeta('loro-sync$'))) tr.setMeta(READ_ALLOW_META, true);
    return tr.docChanged ? tr : null;
  },
});

// A different editor can move text without updating Falcon's offsets. Never replace an unrelated paragraph.
export function validReferences(doc: PMNode, links: unknown): Link[] {
  const valid: Link[] = [];
  if (!Array.isArray(links)) return valid;
  for (const item of links) {
    if (!item || typeof item !== 'object') continue;
    const { from, to, start, end, by, hl } = item;
    const { heading } = item;
    if (![from, to, start, end, by].every(Number.isSafeInteger) || by < 0 || by > 4 ||
        !(typeof heading === 'boolean' || (typeof heading === 'string' && heading.length <= 200)) || !['shading', 'convert', 'keep', 'remove'].includes(hl) ||
        from < 1 || from >= to || to >= doc.content.size || start < 0 || start >= end || end > doc.content.size ||
        doc.resolve(start).depth || doc.resolve(end).depth || (from < end && to > start) ||
        valid.some(l => (start < l.end && end > l.start) || (from < l.end && to > l.start) || (start < l.to && end > l.from))) continue;
    const link = { from, to, start, end, by, hl, heading };
    if (excerpt(doc, link)?.eq(doc.slice(start, end).content)) valid.push(link);
  }
  return valid;
}
