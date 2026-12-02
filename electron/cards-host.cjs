// Search cards' index (cards.cjs) in a process of its own, started on the first search. The index is searched on disk,
// so this holds a few MB; reading .docx files and building the index is what's kept out of the app's own process.
// A few minutes without a search, this exits; the next search starts it again.
// Main owns the allowed folders, so the list of files to read is asked of it.
const { createCardIndex } = require('./cards.cjs');

const port = process.parentPort;
const asks = new Map();
let next = 0;
const listFiles = () => new Promise((resolve, reject) => {
  const id = ++next;
  asks.set(id, { resolve, reject });
  port.postMessage({ files: id });
});
// a scan that couldn't get the file list just doesn't happen; it must not take the searches down with it
process.on('unhandledRejection', () => {});

// a search's arrays are garbage once it's answered: collect them when typing stops, instead of whenever V8 gets to it.
// The memory-reducing kind ('last-resort') also gives back the young generation a burst of searches grew (a plain
// gc() left this process at ~60 MB instead of ~23).
require('v8').setFlagsFromString('--expose-gc');
const gc = require('vm').runInNewContext('gc');
const index = createCardIndex(process.argv[2], listFiles, {
  onRelease: () => process.exit(0),
  onQuiet: () => gc({ type: 'major', execution: 'sync', flavor: 'last-resort' }),
});
port.on('message', ({ data: m }) => {
  if (m.files) {
    const a = asks.get(m.files);
    asks.delete(m.files);
    if (m.error) a?.reject(new Error(m.error)); else a?.resolve(m.list);
    return;
  }
  index.search(m.query, m.limit, m.hide).then((r) => port.postMessage({ id: m.id, r }), (e) => port.postMessage({ id: m.id, error: String(e?.message ?? e) }));
});
