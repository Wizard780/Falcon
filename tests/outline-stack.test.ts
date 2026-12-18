import { describe, expect, it } from 'vitest';
import { dragStack } from '../src/ui/outline-stack';

const floor = [40, 40, 40];

describe('dragStack', () => {
  it('moves the line between two sections, keeping the total', () => {
    expect(dragStack([200, 200, 200], floor, 0, 50)).toEqual([250, 150, 200]);
    expect(dragStack([200, 200, 200], floor, 1, -30)).toEqual([200, 170, 230]);
  });

  it('pushes past a section at its floor onto the next one', () => {
    expect(dragStack([200, 200, 200], floor, 0, 250)).toEqual([450, 40, 110]);
    expect(dragStack([200, 200, 200], floor, 1, -250)).toEqual([110, 40, 450]);
  });

  it('stops when every section on that side is at its floor', () => {
    expect(dragStack([200, 200, 200], floor, 0, 999)).toEqual([520, 40, 40]);
    expect(dragStack([200, 200, 200], floor, 0, -999)).toEqual([40, 360, 200]);
  });
});
