import { defineConfig } from 'vitest/config';
import { alias } from './vite.config';
// loro-prosemirror is inlined so the loro-crdt alias reaches it too: one copy of the CRDT's wasm, as in the app's build.
// framer-motion, lucide-react, and sonner are inlined so the react -> preact/compat alias reaches them: left external
// they load real React, and its hooks throw inside Preact's renders (the + menu, src/ui/CreateMenu.tsx; toasts, src/ui/toast.tsx).
// Icons come in one per file (lucide-react/icons/<name>): the package root pulls in all ~2,200 icons, which every test file mounting App paid for
// Threads share one process: about 10% less CPU and 20% less RAM than a process per worker
export default defineConfig({ resolve: { alias }, test: { environment: 'jsdom', pool: 'threads', include: ['tests/**/*.test.ts'], server: { deps: { inline: ['loro-prosemirror', 'framer-motion', 'lucide-react', 'sonner'] } } } });
