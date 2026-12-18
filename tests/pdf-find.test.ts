import { describe, expect, it } from 'vitest';
import { findInRuns } from '../src/pdf/find';

describe('findInRuns', () => {
  const runs = [{ str: 'Dismantling Ableism in Social', hasEOL: true }, { str: 'Work Employment. Social work' }];
  it('finds case-insensitively, across a line end read as a space', () => {
    expect(findInRuns(runs, 'social WORK')).toEqual([
      { from: { run: 0, off: 23 }, to: { run: 1, off: 4 } },
      { from: { run: 1, off: 17 }, to: { run: 1, off: 28 } },
    ]);
  });
  it('a match ending a run ends in that run', () => {
    expect(findInRuns(runs, 'social')[0]).toEqual({ from: { run: 0, off: 23 }, to: { run: 0, off: 29 } });
  });
  it('takes the query literally and ignores blanks', () => {
    expect(findInRuns([{ str: 'a.b (c)' }], '(c)')).toEqual([{ from: { run: 0, off: 4 }, to: { run: 0, off: 7 } }]);
    expect(findInRuns(runs, '   ')).toEqual([]);
    expect(findInRuns(runs, 'nothing here')).toEqual([]);
  });
});
