import type { Transaction } from 'prosemirror-state';
import type { Mapping } from 'prosemirror-transform';

/**
 * Condense makes one plain replace for many edits, which maps every position inside it to its edges. It puts the
 * mapping of the edits themselves here, and what holds a position someone can see (other people's carets, linked
 * excerpts, Find's place, Back) maps through that instead. Any other change: its own mapping.
 */
export const EXACT_MAPPING = 'falcon:exact-mapping';
export const mappingOf = (tr: Transaction): Mapping => (tr.getMeta(EXACT_MAPPING) as Mapping | undefined) ?? tr.mapping;
