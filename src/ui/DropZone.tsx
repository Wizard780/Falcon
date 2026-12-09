import { useEffect, useRef, useState } from 'react';
import { reducedMotion } from './motion';
import './drop-zone.css';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
type Look = 'off' | 'open' | 'reject' | 'taking';

/** What a drag carries, from its item types (names only show up on the drop). Images are the editor's (images.ts). */
function carried(dt: DataTransfer | null): { docx: number; other: number; images: number } | null {
  if (!dt || !dt.types.includes('Files')) return null;
  let docx = 0, other = 0, images = 0;
  for (const it of Array.from(dt.items)) {
    if (it.kind !== 'file') continue;
    // no type: the OS knew no MIME for it, so it may be a .docx (the drop checks names)
    if (it.type === DOCX || !it.type) docx++; else if (it.type.startsWith('image/')) images++; else other++;
  }
  return { docx, other, images };
}

/** The part of the window the drop zone covers: Home when it's up, else the editor (one file or the split). */
function zoneRect(): DOMRect {
  for (const sel of ['.home.open', '.app[data-split] .split', '.f-main']) {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) return r;
  }
  return new DOMRect(0, 0, innerWidth, innerHeight);
}

/**
 * A .docx dragged anywhere onto Falcon: the editor dims behind a dotted drop zone whose dots swell around the
 * pointer, and the drop dissolves it, dot by dot, onto the opened file. SpeechDrop's room takes its own drops,
 * and image files go into the document as before.
 */
export function DropZone({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [look, setLook] = useState<Look>('off');
  const [count, setCount] = useState(0);
  const [inside, setInside] = useState(false);
  const [quick, setQuick] = useState(false); // just dissolved: gone at once, no fade back over the opened file
  const lookRef = useRef(look);
  lookRef.current = look;
  const filesRef = useRef(onFiles);
  filesRef.current = onFiles;
  const zone = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let quiet = 0; // dragover fires every 50-350ms while a drag is over the window, even standing still: its silence is the leave
    let rect: DOMRect | null = null; // measured once per drag
    const hide = () => { clearTimeout(quiet); rect = null; if (lookRef.current !== 'taking') setLook('off'); setInside(false); };
    const ours = (e: DragEvent) => !(e.target instanceof Element && e.target.closest('.sd.open[data-own-drops]'));
    // .docx (or maybe), or other files to say no to; pictures with no .docx go to the editor, which inserts them
    const wanted = (e: DragEvent) => { const c = carried(e.dataTransfer); return c && ours(e) && (c.docx || !c.images) ? c : null; };
    const over = (e: DragEvent) => {
      const c = wanted(e);
      if (!c) return; // not files, SpeechDrop's, or pictures for the page
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer!.dropEffect = c.docx ? 'copy' : 'none';
      clearTimeout(quiet);
      quiet = window.setTimeout(hide, 450);
      if (lookRef.current === 'taking') return;
      const el = zone.current;
      if (!rect && el) {
        rect = zoneRect();
        Object.assign(el.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
      }
      if (el && rect) { el.style.setProperty('--x', `${e.clientX - rect.left}px`); el.style.setProperty('--y', `${e.clientY - rect.top}px`); }
      setQuick(false);
      setLook(c.docx ? 'open' : 'reject');
      setCount(c.docx);
      setInside(!!rect && e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom);
    };
    const drop = (e: DragEvent) => {
      if (!wanted(e)) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(quiet);
      rect = null;
      const files = Array.from(e.dataTransfer!.files).filter((f) => /\.docx$/i.test(f.name));
      if (!files.length) { setLook('off'); setInside(false); return; }
      setLook('taking');
      window.setTimeout(() => { setQuick(true); setLook('off'); setInside(false); }, reducedMotion() ? 0 : 760);
      filesRef.current(files);
    };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) hide(); }; // left the window
    window.addEventListener('dragenter', over, true);
    window.addEventListener('dragover', over, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', drop, true);
    window.addEventListener('dragend', hide, true);
    return () => {
      clearTimeout(quiet);
      window.removeEventListener('dragenter', over, true);
      window.removeEventListener('dragover', over, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', drop, true);
      window.removeEventListener('dragend', hide, true);
    };
  }, []);

  const label = look === 'reject' ? 'Falcon opens .docx files' : look === 'taking' ? 'Opening' : inside ? 'Release to open' : 'Drop to open';
  const sub = look === 'reject' ? 'Word documents only' : count > 1 ? `${count} documents` : 'Word document · .docx';
  return (
    <div ref={zone} className={`dropzone ${look}${inside ? ' inside' : ''}${quick ? ' quick' : ''}${reducedMotion() ? ' still' : ''}`} aria-hidden={look === 'off'} role="status">
      <i className="dz-dots" />
      <i className="dz-bloom b1" /><i className="dz-bloom b2" /><i className="dz-bloom b3" />
      <svg className="dz-edge" aria-hidden><rect x="1" y="1" rx="18" ry="18" /></svg>
      <div className="dz-mid">
        <span className="dz-icon" aria-hidden>
          {count > 1 && look !== 'reject' && <i className="dz-back" />}
          <svg viewBox="0 0 40 50" width="40" height="50">
            <path d="M5 1.5h20l11.5 11.5v32a3.5 3.5 0 0 1-3.5 3.5H5A3.5 3.5 0 0 1 1.5 45V5A3.5 3.5 0 0 1 5 1.5Z" className="dz-sheet" />
            <path d="M25 1.5V13h11.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" opacity=".45" />
            <path className="dz-arrow" d="M19 38V22m-6 6 6-6 6 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <b>{label}</b>
        <small>{sub}</small>
      </div>
    </div>
  );
}
