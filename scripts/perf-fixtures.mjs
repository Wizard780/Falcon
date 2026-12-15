// Generate repeatable files for scripts/perf.mjs and tests/window-big-file.mjs.
//   docs=$(node scripts/perf-fixtures.mjs)
//   RUNS=3 FALCON_FIND=e node scripts/perf.mjs dist "$docs/perf.json" "$docs/large.docx"
//   node tests/window-big-file.mjs dist "$docs/large.docx" "$docs/medium.docx"
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

const files = unzipSync(readFileSync(new URL('../.claude/skills/verify-falcon/fixtures/marked.docx', import.meta.url)));
const xml = strFromU8(files['word/document.xml']);
const [pocket, hat, block, tag, cite, text] = xml.match(/<w:p>.*?<\/w:p>/g);
const runs = text.slice('<w:p>'.length, -'</w:p>'.length);
const words = ('Debate evidence can travel across a quiet city before sunrise. Many participants read their research aloud and ' +
  'share material between the teams. This page measures changes in ordinary text with various lengths and punctuation ' +
  'including a longer example of evidence in multiple areas of the document. ').split(' ');
let seed = 1414;
function random(n) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % n;
}

// Vary line wrapping, runs and heading depth. Include one hit near the end for long jumps.
const paragraphs = [];
for (let i = 0; i < 2250; i++) {
  if (i % 300 === 0) paragraphs.push(pocket.replace('Seed Pocket', 'Pocket ' + i));
  if (i % 75 === 0) paragraphs.push(hat.replace('Seed Hat', 'Hat ' + i));
  if (i % 10 === 0) paragraphs.push(block.replace('Economy Block', 'Block ' + i));
  paragraphs.push(tag.replace('Growth is slowing', 'Growth is slowing ' + i), cite.replace('Smith 24', 'Source ' + i + ' 2026'));
  for (let k = 0; k < 5; k++) {
    let line = '';
    for (let j = 0, n = 1 + random(7); j < n; j++) {
      const phrase = Array.from({ length: random(12) + 2 }, () => words[random(words.length)]).join(' ');
      line += runs.replace('Global ', phrase + ' ').replace('two percent', random(1000) / 10 + ' percent');
    }
    if (i === 2244 && k === 3) line += '<w:r><w:t>uniquesentinel</w:t></w:r>';
    paragraphs.push('<w:p>' + line + '</w:p>');
  }
}

const dir = mkdtempSync(join(tmpdir(), 'falcon-perf-'));
function save(name, body) {
  const doc = xml.slice(0, xml.indexOf('<w:p>')) + body.join('') + xml.slice(xml.lastIndexOf('</w:p>') + '</w:p>'.length);
  files['word/document.xml'] = strToU8(doc);
  writeFileSync(join(dir, name + '.docx'), zipSync(files, { mtime: new Date(2026, 0, 1) }));
}
save('medium', paragraphs.slice(0, 1800));
save('large', paragraphs);
// A file where most cards have no highlights, then one with long gaps between cards.
save('tags', paragraphs.map((p, i) => i % 90 ? p.replace(/<w:(?:highlight|rStyle)[^>]*\/>/g, '') : p));
save('sparse', paragraphs.map((p, i) => {
  // A styled hidden caret immediately before the second visible heading.
  if (i === 89) return '<w:p><w:r><w:rPr><w:b/><w:sz w:val="16"/></w:rPr><w:t>Unread card text</w:t></w:r></w:p>';
  if (i % 90 === 0) return tag.replace('Growth is slowing', 'Card ' + i);
  if (i % 90 === 1) return text;
  return p.replace(/<w:(?:highlight|rStyle|pStyle)[^>]*\/>/g, '');
}));
console.log(dir);
