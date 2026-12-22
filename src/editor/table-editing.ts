import type { Node as PMNode } from 'prosemirror-model';
import { Plugin } from 'prosemirror-state';
import { TableMap, tableEditing } from 'prosemirror-tables';

/** Whether fixTables would act on any table (it does on an empty list of problems too). Tables sit only at the top level (schema.ts), and TableMap keeps its answer per node. */
function hasBadTable(doc: PMNode): boolean {
  for (let i = 0; i < doc.childCount; i++) {
    const n = doc.child(i);
    if (n.type.spec.tableRole === 'table' && TableMap.get(n).problems) return true;
  }
  return false;
}

/**
 * prosemirror-tables' tableEditing, without its slow look for tables to fix. After every change its fixTables compares
 * the old and new docs, looking only 3 blocks ahead for a match: a cut of more blocks than that sets every paragraph
 * below against an unrelated one (~350 ms in a 20k-paragraph file). It only ever changes a table with problems, so
 * when no table has any, it is given the same doc twice, which it skips; the selection is still tidied.
 */
export function quickTableEditing(): Plugin {
  const base = tableEditing();
  const append = base.spec.appendTransaction!;
  return new Plugin({
    ...base.spec,
    appendTransaction: (trs, old, state) => append.call(base, trs, old.doc === state.doc || hasBadTable(state.doc) ? old : state, state),
  });
}
