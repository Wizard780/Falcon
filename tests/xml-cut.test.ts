import { expect, it } from 'vitest';
import { parseXml } from '../src/docx/xml';

it('a document cut off anywhere says so; right after the slash of <w:p/> it used to read from the top again until memory ran out', () => {
  const xml = '<?xml version="1.0"?><w:d xmlns:w="u"><!-- c --><w:p a="1"/><w:p><w:t>x &amp; y</w:t></w:p></w:d>';
  expect(parseXml(xml).documentElement.children).toHaveLength(2);
  for (let i = 0; i < xml.length; i++) expect(() => parseXml(xml.slice(0, i)), xml.slice(0, i)).toThrow('bad XML');
});
