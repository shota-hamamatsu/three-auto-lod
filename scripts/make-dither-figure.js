// Generates docs/public/images/dither.svg (Japanese) and dither.en.svg (English): the screen-door
// patterns of a cross-fade, computed
// with the same interleaved gradient noise as the shader (src/render/crossFade.ts).
//
//   node scripts/make-dither-figure.js
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const N = 16; // pixels per side
const CELL = 11;
const GAP = 34;
const LABELS = {
  ja: {
    file: 'dither.svg',
    title: `相補的なディザ（${N}×${N} 画素, interleaved gradient noise）`,
    fadeIn: (p) => `フェードイン（進捗 ${p}）`,
    fadeOut: (p) => `フェードアウト（残り ${p}）`,
    draws: (op, p) => `noise ${op} ${p} を描く`,
    combined: '重ねた結果',
    combinedSub: 'どの画素もちょうど一方',
    newLevel: '新しいレベル',
    oldLevel: '古いレベル',
  },
  en: {
    file: 'dither.en.svg',
    title: `Complementary dither (${N}×${N} pixels)`,
    fadeIn: (p) => `Fade in (progress ${p})`,
    fadeOut: (p) => `Fade out (remaining ${p})`,
    draws: (op, p) => `draws noise ${op} ${p}`,
    combined: 'Combined',
    combinedSub: 'exactly one at every pixel',
    newLevel: 'New level',
    oldLevel: 'Old level',
  },
};

const fract = (x) => x - Math.floor(x);
// gl_FragCoord is at pixel centers (x + 0.5, y + 0.5).
const noise = (x, y) => fract(52.9829189 * fract((x + 0.5) * 0.06711056 + (y + 0.5) * 0.00583715));

const IN = '#3b82f6'; // new level, fading in
const OUT = '#f59e0b'; // old level, fading out
const EMPTY = '#e5e7eb';

/**
 * @param {typeof LABELS.ja} L
 * @param {number} p progress of the fade (0..1)
 */
function panels(L, p) {
  return [
    {
      title: L.fadeIn(p),
      sub: L.draws('&lt;', p), // escaped: the text goes into XML
      fill: (n) => (n < p ? IN : null),
    },
    {
      title: L.fadeOut(1 - p),
      sub: L.draws('≥', p),
      fill: (n) => (n >= 1 - (1 - p) ? OUT : null),
    },
    { title: L.combined, sub: L.combinedSub, fill: (n) => (n < p ? IN : OUT) },
  ];
}

const rows = [0.25, 0.5, 0.75];
const size = N * CELL;
const left = 24;
const top = 56;
const rowH = size + 70;
const width = left * 2 + 3 * size + 2 * GAP;
const height = top + rows.length * rowH + 10;

for (const L of Object.values(LABELS)) {
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, 'Segoe UI', 'Hiragino Sans', 'Noto Sans JP', sans-serif">
<rect width="${width}" height="${height}" rx="12" fill="#f8fafc"/>
<text x="${left}" y="30" font-size="16" font-weight="600" fill="#111827">${L.title}</text>
`;
  rows.forEach((p, r) => {
    const y0 = top + r * rowH;
    panels(L, p).forEach((panel, c) => {
      const x0 = left + c * (size + GAP);
      svg += `<text x="${x0}" y="${y0 + 14}" font-size="13" font-weight="600" fill="#111827">${panel.title}</text>\n`;
      svg += `<text x="${x0}" y="${y0 + 32}" font-size="12" fill="#4b5563">${panel.sub}</text>\n`;
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const color = panel.fill(noise(x, y)) ?? EMPTY;
          svg += `<rect x="${x0 + x * CELL}" y="${y0 + 42 + y * CELL}" width="${CELL - 1}" height="${CELL - 1}" fill="${color}"/>`;
        }
      }
      svg += '\n';
      if (c < 2) {
        const sx = x0 + size + GAP / 2;
        svg += `<text x="${sx}" y="${y0 + 42 + size / 2 + 6}" font-size="20" text-anchor="middle" fill="#6b7280">${c === 0 ? '+' : '='}</text>\n`;
      }
    });
  });
  svg += `<rect x="${width - 230}" y="14" width="12" height="12" fill="${IN}"/><text x="${width - 212}" y="25" font-size="12" fill="#111827">${L.newLevel}</text>
<rect x="${width - 130}" y="14" width="12" height="12" fill="${OUT}"/><text x="${width - 112}" y="25" font-size="12" fill="#111827">${L.oldLevel}</text>
</svg>
`;
  const out = fileURLToPath(new URL(`../docs/public/images/${L.file}`, import.meta.url));
  writeFileSync(out, svg);
  console.log(`wrote ${out}`);
}
