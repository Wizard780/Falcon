import { useEffect, useRef, useState } from 'react';
import { reducedMotion } from './motion';
import './drop-shelf.css';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
type Look = 'off' | 'open' | 'reject' | 'taking';

/** What a drag carries, from its item types (names only show up on the drop). Images are the editor's (images.ts). */
function carried(dt: DataTransfer | null): { docx: number; other: number; images: number } | null {
  if (!dt || !dt.types.includes('Files')) return null;
  let docx = 0, other = 0, images = 0;
  for (const it of Array.from(dt.items)) {
    if (it.kind !== 'file') continue;
    if (it.type === DOCX) docx++; else if (it.type.startsWith('image/')) images++; else other++;
  }
  return { docx, other, images };
}

/**
 * A .docx dragged anywhere onto Falcon: a shelf drops out of the top edge, springs open, and swallows the file on
 * the drop. SpeechDrop's room takes its own drops, and image files go into the document as before.
 */
export function DropShelf({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [look, setLook] = useState<Look>('off');
  const [count, setCount] = useState(0);
  const [near, setNear] = useState(false);
  const lookRef = useRef(look);
  lookRef.current = look;
  const filesRef = useRef(onFiles);
  filesRef.current = onFiles;
  const shelf = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let quiet = 0; // dragover fires every ~50ms while a drag is over the window, even standing still: its silence is the leave
    const hide = () => { clearTimeout(quiet); if (lookRef.current !== 'taking') setLook('off'); setNear(false); };
    const ours = (e: DragEvent) => !(e.target instanceof Element && e.target.closest('.sd.open'));
    const over = (e: DragEvent) => {
      const c = carried(e.dataTransfer);
      if (!c || !ours(e) || (!c.docx && c.images && !c.other)) return; // not files, SpeechDrop's, or pictures for the page
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer!.dropEffect = c.docx ? 'copy' : 'none';
      clearTimeout(quiet);
      quiet = window.setTimeout(hide, 250);
      if (lookRef.current === 'taking') return;
      setLook(c.docx ? 'open' : 'reject');
      setCount(c.docx);
      const r = shelf.current?.getBoundingClientRect();
      setNear(!!r && e.clientY < r.bottom + 90 && Math.abs(e.clientX - (r.left + r.width / 2)) < r.width / 2 + 120);
    };
    const drop = (e: DragEvent) => {
      const c = carried(e.dataTransfer);
      if (!c || !ours(e) || (!c.docx && c.images && !c.other)) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(quiet);
      setNear(false);
      const files = Array.from(e.dataTransfer!.files).filter((f) => /\.docx$/i.test(f.name));
      if (!files.length) { setLook('off'); return; }
      setLook('taking');
      window.setTimeout(() => setLook('off'), reducedMotion() ? 0 : 520);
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

  const label = look === 'reject' ? 'Falcon opens .docx files' : look === 'taking' ? 'Opening' : near ? 'Release to open' : 'Drop to open';
  const sub = look === 'reject' ? 'Word documents only' : count > 1 ? `${count} documents` : 'Word document';
  return (
    <div ref={shelf} className={`shelf ${look}${near ? ' near' : ''}${reducedMotion() ? ' still' : ''}`} aria-hidden={look === 'off'} role="status">
      <div className="shelf-in">
        <span className="shelf-doc" aria-hidden>
          {count > 1 && look !== 'reject' && <i className="shelf-doc-back" />}
          <svg viewBox="0 0 24 30" width="24" height="30">
            <path d="M3 1h12l6 6v20a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2Z" fill="currentColor" opacity=".16" />
            <path d="M15 1v6h6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" opacity=".5" />
            <path d="M5.5 14h11M5.5 18h11M5.5 22h7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity=".7" />
          </svg>
        </span>
        <span className="shelf-tx">
          <b>{label}</b>
          <small>{sub}</small>
        </span>
      </div>
    </div>
  );
}
