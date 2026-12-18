import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import { ErrorBoundary } from './ui/ErrorBoundary';
// Carlito has Calibri's metrics (SIL OFL), so Verbatim files wrap the same on machines without Office.
// Only woff2 Latin/Latin-ext subsets load at startup; optional UI fonts load on demand in display.ts.
import './ui/fonts/carlito.css';
import './ui/fonts/geist.css';
import './styles.css';
import './ui/debate.css';
import { bridge } from './editor/host';
import { installQuiet } from './ui/quiet';

if (bridge.platform) document.documentElement.classList.add('desktop', bridge.platform === 'darwin' ? 'mac' : 'win');

installQuiet(); // the caret stops blinking when nothing's happening (see quiet.ts)

createRoot(document.getElementById('root')!).render(<ErrorBoundary><App /></ErrorBoundary>);
