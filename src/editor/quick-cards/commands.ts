/** The quick-card commands (Card menu, command center, Settings > Keybindings). The app opens their dialogs on these events. */
import type { Command } from 'prosemirror-state';
import { levelOf } from '../schema';
import { sendContent } from '../speech';

export const QC_ADD_EVENT = 'falcon-qc-add';
export const QC_MANAGE_EVENT = 'falcon-qc-manage';
/** What Add quick card captured: the paragraphs as JSON, and a name to start from. */
export type AddRequest = { content: object[]; name: string };

/** Add quick card: the selected paragraphs, or with a bare caret the card or heading section it sits in (what ~ sends). */
export const addQuickCard: Command = (state, _dispatch, view) => {
  const got = sendContent(state);
  if (!got) return false;
  if (view) {
    let head = '';
    got.content.forEach((n) => { if (!head && levelOf(n) && n.textContent.trim()) head = n.textContent; });
    const name = (head || got.label).trim().replace(/\s+/g, ' ');
    const detail: AddRequest = { content: got.content.toJSON() as object[], name: name.length > 60 ? `${name.slice(0, 59).trimEnd()}…` : name };
    dispatchEvent(new CustomEvent(QC_ADD_EVENT, { detail }));
  }
  return true;
};

export const manageQuickCards: Command = (_state, _dispatch, view) => {
  if (view) dispatchEvent(new Event(QC_MANAGE_EVENT));
  return true;
};
