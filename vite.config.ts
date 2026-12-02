import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const page = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Dev server / static build for the examples/ directory. The library itself is built with tsc.
export default defineConfig({
  root: 'examples',
  server: {
    port: 5173,
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: '../dist-examples',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: page('./examples/index.html'),
        gltf: page('./examples/gltf/index.html'),
        hlod: page('./examples/hlod/index.html'),
      },
    },
  },
});
