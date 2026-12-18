import { condense, condenseBySettings, uncondense } from './commands';
import type { SettingSpec, ToolSection } from './tools';
import { editing } from './card-tools/scope';
import {
  backgroundToHighlight, condenseWithWarning, extractCard, extractUndertag, highlightToBackground, lockHighlighting, repairPdf, undertagQuotes,
} from './card-tools/edit';
import { createReference, refFormat, refHeading, refHighlights, refShrink } from './card-tools/reference';
import { addQuickCard, manageQuickCards } from './quick-cards/commands';

/** The toolbar's Card menu: operations on the card at the cursor. */
export const CARD_TOOLS: ToolSection[] = [
  { title: 'Condense', items: [
    { id: 'condense', label: 'Condense', run: editing(condenseBySettings), key: 'F3', hint: 'Collapse extra spaces, keeping or merging the paragraphs as Settings picks' },
    { id: 'condenseMerge', label: 'Condense without paragraph integrity', run: editing(condense('merge')), key: 'Alt-F3', hint: 'Merge the paragraphs into one' },
    { id: 'condensePilcrows', label: 'Condense with pilcrows', run: editing(condense('pilcrows')), key: 'Mod-Alt-F3', hint: 'Merge the paragraphs, marking each old break with ¶' },
    { id: 'condenseWarning', label: 'Condense With Warning', run: condenseWithWarning(false), hint: 'Merge the selected paragraphs between [PARAGRAPH INTEGRITY PAUSES] and RESUMES lines' },
    { id: 'condenseWarningShrink', label: 'Condense With Warning and Shrink', run: condenseWithWarning(true), hint: 'Condense With Warning, then shrink the unread text' },
    { id: 'uncondense', label: 'Uncondense', run: editing(uncondense), key: 'Mod-Alt-Shift-F3', hint: 'Split the paragraphs back apart at the ¶ marks' },
    { id: 'repairPdf', label: 'Repair PDF text', run: editing(repairPdf), hint: 'Join words a PDF broke across lines, fix ﬁ and ﬂ, and take out page headers and page numbers' },
  ] },
  { title: 'Excerpt', items: [
    { id: 'createReference', label: 'Create Reference', run: createReference, hint: 'Copy the selected body text, or the whole card from its tag. A pasted body excerpt stays linked; editing it unlinks it.' },
    { id: 'extractUndertag', label: 'Extract Undertag', run: extractUndertag, hint: 'Copy the selected text into a new undertag under the tag' },
    { id: 'extractCard', label: 'Extract Card', run: extractCard, key: 'Alt-Shift-F8', hint: 'Copy the selected text into a new card below, with this tag and cite' },
  ] },
  { title: 'Highlighting', items: [
    { id: 'lockHighlighting', label: 'Lock Highlighting', run: lockHighlighting, hint: 'Turn highlights into a light gray background, in the selection or the whole card' },
    { id: 'highlightToBackground', label: 'Highlight to Background', run: highlightToBackground, hint: 'Turn the selection\'s highlights into a background of the same color' },
    { id: 'backgroundToHighlight', label: 'Background to Highlight', run: backgroundToHighlight, hint: 'Turn the selection\'s backgrounds into the nearest highlight color' },
  ] },
  { title: 'Quick cards', items: [
    { id: 'addQuickCard', label: 'Add quick card…', run: addQuickCard, key: 'Mod-Shift-e', hint: 'Keep the selection, or the card or section at the cursor, to drop in anywhere by typing its shortcut' },
    { id: 'manageQuickCards', label: 'Manage quick cards…', run: manageQuickCards, hint: 'Every quick card: rename, change its shortcut or tags, edit it, import or export' },
  ] },
];
/** This feature's rows in Settings > Editor. */
export const cardToolSettings: SettingSpec[] = [refHeading, refFormat, refShrink, refHighlights, undertagQuotes];
