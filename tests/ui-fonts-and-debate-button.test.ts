import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

describe('Debate drawer Upload to Caselist button & flex sizing', () => {
  const css = read('src/ui/debate.css');

  it('prevents vertical flex shrinking on scrolling .db-body children and .db-btn', () => {
    expect(css).toMatch(/\.db-body\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/);
    expect(css).toMatch(/\.db-btn\s*\{[^}]*flex-shrink:\s*0/);
  });

  it('gives full-width primary CTA buttons proper height and padding', () => {
    expect(css).toMatch(/\.db-btn\.full:not\(\.sm\):not\(\.xs\)\s*\{[^}]*height:\s*38px/);
    expect(css).toMatch(/\.db-btn\.full:not\(\.sm\):not\(\.xs\)\s*\{[^}]*padding:\s*0\s+16px/);
  });

  it('keeps DebateDrawer prose and cite text on the configured UI font with no unstyled <pre> blocks', () => {
    const drawerTsx = read('src/ui/DebateDrawer.tsx');
    expect(css).toMatch(/\.db-drawer\s*\{[^}]*var\(--ui-font\)/);
    expect(drawerTsx).not.toMatch(/<pre[\s>]/);
  });
});

describe('Strict UI font vs Editor font boundary', () => {
  const styles = read('src/styles.css');
  const outline = read('src/ui/outline.css');
  const timer = read('src/ui/timer-window.css');
  const collab = read('src/ui/collab.css');

  it('scopes editor font (--doc-font) to the editor and keeps outline and open-files sidebars on --ui-font', () => {
    expect(styles).toMatch(/\.ProseMirror\s*\{[^}]*font-family:\s*var\(--doc-font\)/);
    expect(styles).not.toMatch(/\.olp\s*\{[^}]*var\(--doc-font\)/);
    expect(outline).toMatch(/\.sb-row\.ol\s+\.cite\s*\{[^}]*var\(--ui-font\)/);
    expect(styles).not.toMatch(/\.files\s*\{[^}]*var\(--doc-font\)/);
    expect(styles).not.toMatch(/\.fs-docs\s*\{[^}]*var\(--doc-font\)/);
  });

  it('keeps app chrome strictly on --ui-font (no hardcoded system-ui/Inter overrides on toolbar or timer)', () => {
    expect(styles).toMatch(/input,\s*select,\s*textarea\s*\{\s*font-family:\s*inherit;/);
    expect(styles).toMatch(/\.bar\s*\{[^}]*var\(--ui-font\)/);
    expect(styles).toMatch(/\.b\s+\.pv\s*\{\s*font:\s*700\s+14px\/1\s+var\(--ui-font\)/);
    expect(styles).not.toMatch(/\.b\s+\.pv\s*\{[^}]*system-ui/);
    expect(timer).toMatch(/body\s*\{[^}]*var\(--ui-font,/);
    expect(collab).toMatch(/\.rg-cmd\s+code\s*\{[^}]*var\(--mono\)/);
  });
});
