import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Node as PMNode } from 'prosemirror-model';
import { resetPrefs } from '../src/editor/prefs';
import { schema } from '../src/editor/schema';
import { historyManager, setHistoryBackendForTest } from '../src/editor/version-history';
import { VersionHistory, type VersionHistoryProps } from '../src/ui/VersionHistory';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc') as () => void;
const { createHistoryStore } = createRequire(import.meta.url)('../electron/history.cjs');
const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => { await cleanup?.(); cleanup = null; });

describe('Version history', () => {
  it('lets go of the documents from earlier namings', async () => {
    resetPrefs();
    localStorage.clear();
    Element.prototype.scrollIntoView = () => {};
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-vh-free-'));
    const store = createHistoryStore(tmp);
    setHistoryBackendForTest(store);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    cleanup = async () => {
      await act(async () => { root.unmount(); });
      host.remove();
      historyManager.destroy();
      await store.clearAll();
      setHistoryBackendForTest(null);
      resetPrefs();
      await fs.rm(tmp, { recursive: true, force: true });
    };

    // every document Version history reads back from storage to show and compare
    const docs: WeakRef<PMNode>[] = [];
    // a plain wrapper, not vi.spyOn: a spy keeps every result it returned
    const fromJSON = PMNode.fromJSON;
    PMNode.fromJSON = (s, json) => { const d = fromJSON.call(PMNode, s, json); if (d.type.name === 'doc') docs.push(new WeakRef(d)); return d; };
    const restore = cleanup!;
    cleanup = async () => { PMNode.fromJSON = fromJSON; await restore(); };
    let current = schema.node('doc', null, [schema.node('paragraph', { style: 'tag' }, [schema.text('Start '.repeat(200))])]);
    const props = (open: boolean): VersionHistoryProps => ({
      open, initialNameMode: open, onClose: () => {}, docId: 7, docName: 'Aff', docPath: '/x/Aff.docx', dirty: true,
      getCurrentDoc: () => current, onRestore: () => {}, onCopyToTab: () => {}, flash: () => {},
    });
    const loaded = () => !host.querySelector('.vh-loading');

    for (let i = 0; i < 8; i++) {
      current = current.copy(current.content.addToEnd(schema.node('paragraph', { style: 'tag' }, [schema.text(`Edit ${i} `.repeat(100))])));
      await act(async () => { root.render(createElement(VersionHistory, props(true))); });
      const form = await vi.waitUntil(() => host.querySelector('.vh-name-bar'), { interval: 10 });
      await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
      await vi.waitUntil(() => host.querySelectorAll('.vh-row').length === i + 2 && loaded(), { interval: 10 });
      await act(async () => { root.render(createElement(VersionHistory, props(false))); });
    }
    for (let i = 0; i < 3; i++) { gc(); await tick(10); }
    expect(docs.length).toBeGreaterThan(8);
    // each naming shows the new version against the one before; the closed panel may keep the last pair, no older one
    expect(docs.slice(0, -2).filter((d) => d.deref()).length).toBe(0);
  }, 30_000);
});
