import { defineConfig } from 'vitest/config';
import { alias } from './vite.config';
// loro-prosemirror is inlined so the loro-crdt alias reaches it too: one copy of the CRDT's wasm, as in the app's build.
// framer-motion and lucide-react are inlined so the react -> preact/compat alias reaches them: left external they load
// real React, and its hooks throw inside Preact's renders (the + menu, src/ui/CreateMenu.tsx). lucide-react's exports
// send Node to its CommonJS build, whose require('react') no alias reaches, so tests take its ES build as the app does
export default defineConfig({ resolve: { alias: [...alias, { find: /^lucide-react$/, replacement: 'lucide-react/dist/esm/lucide-react.mjs' }] }, test: { environment: 'jsdom', include: ['tests/**/*.test.ts'], server: { deps: { inline: ['loro-prosemirror', 'framer-motion', 'lucide-react'] } } } });
