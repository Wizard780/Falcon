import { describe, expect, it } from 'vitest';
import { outlineOf } from '../src/editor/outline';
import { schema, type ParaStyle } from '../src/editor/schema';
import { outlineRows } from '../src/ui/Outline';

const p = (style: ParaStyle, text: string) => schema.node('paragraph', { style }, [schema.text(text)]);
const shown = (paras: [ParaStyle, string][], depth: number, opened: string[] = []) => {
  const items = outlineOf(schema.node('doc', null, paras.map(([s, t]) => p(s, t))));
  const keys = new Set(items.filter((it) => opened.includes(it.text)).map((it) => it.key));
  return outlineRows(items, depth, new Set(), keys, null, false).map((r) => r.item.text);
};

describe('outline depth counts steps of nesting, not heading levels', () => {
  // an O/V pocket of tags beside a pocket of blocks, as a file made without hats has them
  const file: [ParaStyle, string][] = [
    ['pocket', 'O/V'], ['tag', 'NPT failed'], ['normal', 'card'],
    ['pocket', 'C1'], ['block', '#1 Spending'], ['tag', 'Deterrence'], ['normal', 'card'],
  ];
  it("shows a pocket's tags when it has nothing between them", () => {
    expect(shown(file, 2)).toEqual(['O/V', 'NPT failed', 'C1', '#1 Spending']);
  });
  it('fills a level the file skips with the next one down', () => {
    expect(shown(file, 1)).toEqual(['O/V', 'C1']);
    expect(shown(file, 3)).toEqual(['O/V', 'NPT failed', 'C1', '#1 Spending', 'Deterrence']);
  });
  it('shows tags alone at depth 1 when a file has no headings above them', () => {
    expect(shown([['tag', 'A'], ['normal', 'x'], ['tag', 'B']], 1)).toEqual(['A', 'B']);
  });
  it('still opens a heading by hand past the depth', () => {
    expect(shown(file, 1, ['C1'])).toEqual(['O/V', 'C1', '#1 Spending']);
  });
  it('is unchanged for a file with every level', () => {
    const full: [ParaStyle, string][] = [['pocket', 'P'], ['hat', 'H'], ['block', 'B'], ['tag', 'T']];
    expect(shown(full, 3)).toEqual(['P', 'H', 'B']);
  });
});
