/**
 * A node made into one Falcon can lay out, whoever built it: a live session's peers (collab/live-doc.ts), or a quick card
 * read from storage or an import file. A table cell spanning a billion columns, content a node can't hold, a paragraph
 * style or indent that doesn't exist, a picture from anywhere but the page itself: each is fixed or left out.
 */
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { imageSrc, PARA_STYLES, schema } from './schema';

const MAX_SPAN = 63;
const spanOf = (v: unknown) => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_SPAN ? (v as number) : 1);
/** A picture's size: a positive number of pixels a page can hold, else null (its own size). */
const px = (v: unknown) => (typeof v === 'number' && v > 0 && v <= 5000 ? v : null);
/** Word's crop, fractions cut from each side, when they leave some picture to show; else null (no crop). */
const cropOf = (c: unknown) => {
  if (!c || typeof c !== 'object') return null;
  const { l, t, r, b } = c as Record<string, unknown>;
  const ok = [l, t, r, b].every((x) => typeof x === 'number' && x >= 0 && x < 1);
  return ok && (l as number) + (r as number) < 1 && (t as number) + (b as number) < 1 ? c : null;
};
/**
 * `n` as Falcon can lay it out; null to leave it out (a picture whose source isn't an embedded or web picture, or with
 * `embedded`, isn't an embedded one: a web picture would be fetched each time it's drawn).
 */
export function repairNode(n: PMNode, embedded = false): PMNode | null {
  if (n.type === schema.nodes.image) {
    const src = imageSrc(n.attrs.src);
    if (!src || (embedded && !src.startsWith('data:'))) return null; // not data: or http(s) (a file: or anything else): nothing to draw
    const width = px(n.attrs.width), height = width ? px(n.attrs.height) : null, crop = cropOf(n.attrs.crop);
    return src === n.attrs.src && width === n.attrs.width && height === n.attrs.height && crop === n.attrs.crop ? n : n.type.create({ ...n.attrs, src, width, height, crop }, null, n.marks);
  }
  if (n.isLeaf) return n;
  let kids: PMNode[] | null = null;
  n.forEach((c, _o, i) => {
    const r = repairNode(c, embedded);
    if (r !== c && !kids) { kids = []; n.forEach((x, _p, j) => { if (j < i) kids!.push(x); }); }
    if (r) kids?.push(r);
  });
  let attrs = n.attrs;
  const role = n.type.spec.tableRole;
  if (role === 'cell' || role === 'header_cell') {
    const cw = n.attrs.colwidth, colspan = spanOf(n.attrs.colspan), rowspan = spanOf(n.attrs.rowspan);
    const colwidth = Array.isArray(cw) && cw.length === colspan && cw.every((x) => typeof x === 'number' && x >= 0 && x < 1e5) ? cw : null;
    if (colspan !== n.attrs.colspan || rowspan !== n.attrs.rowspan || colwidth !== cw) attrs = { ...attrs, colspan, rowspan, colwidth };
  } else if (n.type === schema.nodes.paragraph) {
    const style = (PARA_STYLES as readonly unknown[]).includes(n.attrs.style) ? n.attrs.style : 'normal';
    const indent = Number.isInteger(n.attrs.indent) && n.attrs.indent >= 0 && n.attrs.indent <= 8 ? n.attrs.indent : 0;
    if (style !== n.attrs.style || indent !== n.attrs.indent) attrs = { ...attrs, style, indent };
  }
  const content = kids ? Fragment.fromArray(kids) : n.content;
  if (attrs === n.attrs && content === n.content && n.type.validContent(content)) return n;
  if (n.type.validContent(content)) return n.type.create(attrs, content, n.marks);
  // content this node can't hold: what's missing is filled in (a cell with no paragraph gets one), else it becomes its text
  return n.type.createAndFill(attrs, content, n.marks) ?? n.type.createAndFill(attrs) ?? schema.nodes.paragraph.create(null, n.textContent ? schema.text(n.textContent) : null);
}

