/** Split files: the outline pane stacks one section per file, and the lines between them drag to resize. */

/** Shorter than this when the drag ends, a section folds to its name bar (the old fixed minimum). */
export const STACK_FOLD_AT = 96;

/**
 * Moves the line under section `k` by `dy` px. Growing one side takes from the other, nearest section
 * first; a section already at its floor passes the push on to the next, so one drag can cross several.
 * `px` are the sections' heights, `floor` their folded heights. Returns new heights with the same total.
 */
export function dragStack(px: number[], floor: number[], k: number, dy: number): number[] {
  const out = px.slice();
  const take = (from: number[], amount: number) => {
    let need = amount;
    for (const j of from) { const t = Math.max(0, Math.min(need, out[j] - floor[j])); out[j] -= t; need -= t; if (need <= 0) break; }
    return amount - need;
  };
  const below = [...out.keys()].slice(k + 1), above = [...out.keys()].slice(0, k + 1).reverse();
  if (dy > 0) out[k] += take(below, dy);
  else if (dy < 0) out[k + 1] += take(above, -dy);
  return out;
}
