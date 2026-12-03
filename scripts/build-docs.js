// Builds the documentation site (VitePress) and the examples into docs/.vitepress/dist.
//
//   node scripts/build-docs.js            base /three-auto-lod/
//   DOCS_BASE=/my-repo/ node scripts/build-docs.js
//
// The examples are built with Vite into <dist>/examples so that the docs can link to and
// embed them (GitHub Pages serves both).
import { execFileSync } from 'node:child_process';

const raw = process.env.DOCS_BASE || '/three-auto-lod/';
const base = `/${raw.replace(/^\/+|\/+$/g, '')}/`.replace(/^\/\/$/, '/');

/** @param {string[]} args */
function run(args) {
  console.log(`> ${args.join(' ')}`);
  execFileSync(process.execPath, args, { stdio: 'inherit' });
}

run(['node_modules/vitepress/bin/vitepress.js', 'build', 'docs', '--base', base]);
run([
  'node_modules/vite/bin/vite.js',
  'build',
  '--base',
  `${base}examples/`,
  '--outDir',
  '../docs/.vitepress/dist/examples',
]);
