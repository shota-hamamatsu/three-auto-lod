import { defineConfig } from 'vite';

// Dev server for the examples/ directory. The library itself is built with tsc.
export default defineConfig({
  root: 'examples',
  server: {
    port: 5173,
  },
});
