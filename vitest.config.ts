import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// `three/tsl` of three r170 / r171 cannot be loaded in Node (it reads `self`), so the WebGPU
// tests run with newer three only (CI tests r170 too, see .github/workflows/ci.yml).
const threeRevision = Number(
  (
    JSON.parse(readFileSync('node_modules/three/package.json', 'utf8')) as { version: string }
  ).version.split('.')[1],
);

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    exclude: threeRevision < 172 ? ['test/webgpu.test.ts'] : [],
  },
});
