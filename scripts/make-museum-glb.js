// Generates a large fictional art museum as a .glb, a test model for LoD / HLOD (procedural and
// deterministic: the same options give the same file). Not part of the package.
//
//   node scripts/make-museum-glb.js <out.glb> [--rooms-x 8] [--rooms-z 6] [--floors 3] [--seed 1]
//
// The default (8 x 6 cells, 3 floors) is ~17 MB: 132 rooms, 5,278 meshes sharing 188 glTF meshes,
// ~3.9M triangles, 42 materials, 17 embedded PNG textures. The GLB is written by a small writer
// below (GLTFExporter needs browser APIs).
import { writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const [outPath, ...rest] = process.argv.slice(2);
if (!outPath) {
  console.error(
    'usage: node scripts/make-museum-glb.js <out.glb> [--rooms-x N] [--rooms-z N] [--floors N] [--seed N]',
  );
  process.exit(1);
}
const opt = { 'rooms-x': 8, 'rooms-z': 6, floors: 3, seed: 1 };
for (let i = 0; i < rest.length; i += 2) opt[rest[i].replace(/^--/, '')] = Number(rest[i + 1]);

const {
  BoxGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  ExtrudeGeometry,
  Group,
  LatheGeometry,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Path,
  PlaneGeometry,
  Euler,
  Quaternion,
  Shape,
  SphereGeometry,
  Texture,
  TorusGeometry,
  TorusKnotGeometry,
  Vector2,
  Vector3,
} = THREE;

// ---------------------------------------------------------------- random

let seed = opt.seed >>> 0 || 1;
function random() {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const rand = (a, b) => a + (b - a) * random();
const pick = (arr) => arr[Math.floor(random() * arr.length)];

// ---------------------------------------------------------------- PNG textures

function encodePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function hsl(h, s, l) {
  h = ((h % 1) + 1) % 1;
  const k = (n) => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const smooth = (e0, e1, x) => {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

function makeTexture(name, size, shade) {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = shade(x / size, y / size);
      const o = (y * size + x) * 4;
      rgba[o] = Math.max(0, Math.min(255, c[0]));
      rgba[o + 1] = Math.max(0, Math.min(255, c[1]));
      rgba[o + 2] = Math.max(0, Math.min(255, c[2]));
      rgba[o + 3] = 255;
    }
  }
  const tex = new Texture();
  tex.name = name;
  tex.userData.png = encodePng(size, size, rgba);
  return tex;
}

// Five painting styles; each painting texture is one style with random colors.
function paintingShader(style) {
  const hue = random();
  const pal = [0, 1, 2, 3, 4].map((i) =>
    hsl(hue + i * rand(0.08, 0.3), rand(0.35, 0.8), rand(0.25, 0.75)),
  );
  const noise = (x, y) =>
    Math.sin(x * 13.1 + Math.sin(y * 7.3) * 2) * 0.03 + Math.sin(y * 91.7 + x * 3) * 0.015;
  switch (style) {
    case 0: {
      // color fields
      const cut1 = rand(0.3, 0.45);
      const cut2 = rand(0.55, 0.75);
      return (x, y) => {
        const n = noise(x, y);
        const inside = smooth(0.06, 0.09, x) * smooth(0.06, 0.09, 1 - x);
        const field = y < cut1 ? pal[1] : y < cut2 ? pal[2] : pal[3];
        const edge = smooth(0, 0.02, Math.min(Math.abs(y - cut1), Math.abs(y - cut2)));
        return mix(pal[0], mix(pal[0], field, edge), inside).map((v) => v * (1 + n));
      };
    }
    case 1: {
      // circles
      const circles = Array.from({ length: 14 }, () => [
        random(),
        random(),
        rand(0.04, 0.22),
        pick(pal.slice(1)),
      ]);
      return (x, y) => {
        let c = pal[0];
        for (const [cx, cy, r, col] of circles) {
          const d = Math.hypot(x - cx, y - cy);
          c = mix(c, col, 1 - smooth(r - 0.006, r, d));
        }
        return c;
      };
    }
    case 2: {
      // landscape
      const sky0 = hsl(rand(0.5, 0.65), 0.5, 0.75);
      const sky1 = hsl(rand(0.0, 0.12), 0.6, 0.7);
      const sun = [random(), rand(0.15, 0.35)];
      const hills = [0, 1, 2].map((i) => [
        rand(0.45, 0.6) + i * 0.12,
        rand(4, 12),
        random() * 6,
        hsl(rand(0.2, 0.4), 0.4, 0.45 - i * 0.1),
      ]);
      return (x, y) => {
        let c = mix(sky0, sky1, y);
        c = mix(c, [255, 240, 200], 1 - smooth(0.06, 0.07, Math.hypot(x - sun[0], y - sun[1])));
        for (const [base, freq, ph, col] of hills) {
          const h = base + Math.sin(x * freq + ph) * 0.04 + Math.sin(x * freq * 2.7 + ph) * 0.015;
          if (y > h) c = col.map((v) => v * (1 - (y - h) * 0.6));
        }
        return c;
      };
    }
    case 3: {
      // rectangles with black lines
      const rects = [[0, 0, 1, 1]];
      for (let k = 0; k < 9; k++) {
        const i = Math.floor(random() * rects.length);
        const [x0, y0, x1, y1] = rects[i];
        if (random() < 0.5 && x1 - x0 > 0.15) {
          const s = rand(x0 + 0.07, x1 - 0.07);
          rects.splice(i, 1, [x0, y0, s, y1], [s, y0, x1, y1]);
        } else if (y1 - y0 > 0.15) {
          const s = rand(y0 + 0.07, y1 - 0.07);
          rects.splice(i, 1, [x0, y0, x1, s], [x0, s, x1, y1]);
        }
      }
      const fills = rects.map(() =>
        random() < 0.6
          ? [240, 236, 225]
          : pick([
              [200, 30, 30],
              [30, 60, 160],
              [235, 200, 40],
            ]),
      );
      return (x, y) => {
        for (let i = 0; i < rects.length; i++) {
          const [x0, y0, x1, y1] = rects[i];
          if (x >= x0 && x < x1 && y >= y0 && y < y1) {
            const e = Math.min(x - x0, x1 - x, y - y0, y1 - y);
            return e < 0.012 ? [20, 20, 20] : fills[i];
          }
        }
        return [20, 20, 20];
      };
    }
    default: {
      // swirls
      const a = rand(6, 18);
      const b = rand(3, 9);
      const c2 = rand(1, 4);
      return (x, y) => {
        const v = 0.5 + 0.5 * Math.sin(x * a + Math.sin(y * b + x * 2) * c2 + y * 4);
        const w = 0.5 + 0.5 * Math.sin(y * a * 0.7 - x * b);
        return mix(mix(pal[1], pal[2], v), pal[3], w * 0.5);
      };
    }
  }
}

const paintingTextures = Array.from({ length: 15 }, (_, i) =>
  makeTexture(`painting_${i}`, 256, paintingShader(i % 5)),
);
const marbleTexture = makeTexture('marble_tiles', 256, (x, y) => {
  const checker = (Math.floor(x * 2) + Math.floor(y * 2)) % 2;
  const base = checker ? [236, 230, 218] : [168, 160, 152];
  const vein = Math.abs(
    Math.sin((x * 3 + y * 5) * 6 + Math.sin(x * 23) * 1.5 + Math.sin(y * 17) * 1.2),
  );
  const grout = Math.min(x % 0.5, y % 0.5) < 0.006 ? 0.75 : 1;
  return base.map((v) => v * (0.88 + 0.12 * smooth(0, 0.15, vein)) * grout);
});
const woodTexture = makeTexture('wood_parquet', 256, (x, y) => {
  const row = Math.floor(y * 8);
  const shift = (row * 0.37) % 1;
  const plank = Math.floor((x + shift) * 2);
  const tone = 0.8 + 0.2 * Math.sin(row * 12.9898 + plank * 78.233) ** 2;
  const grain = 0.92 + 0.08 * Math.sin((x + shift) * 140 + Math.sin(y * 40 + row) * 3);
  const seam = (y * 8) % 1 < 0.04 || ((x + shift) * 2) % 1 < 0.01 ? 0.6 : 1;
  return [150, 100, 60].map((v) => v * tone * grain * seam);
});

// ---------------------------------------------------------------- materials

function mat(name, color, params = {}) {
  const m = new MeshStandardMaterial({
    color: new Color(color),
    roughness: 0.8,
    metalness: 0,
    ...params,
  });
  m.name = name;
  return m;
}
const M = {
  plaster: ['#e8e2d6', '#c9d3d6', '#d9c7b8', '#b9c4b0', '#8a3b3b', '#2f4b5e', '#c7b28a'].map(
    (c, i) => mat(`plaster_${i}`, c, { roughness: 0.95 }),
  ),
  marbleFloor: mat('marble_floor', '#ffffff', { map: marbleTexture, roughness: 0.25 }),
  woodFloor: mat('wood_floor', '#ffffff', { map: woodTexture, roughness: 0.55 }),
  roof: mat('roof', '#5d6166', { roughness: 0.9 }),
  stone: mat('stone', '#d8d0c0', { roughness: 0.85 }),
  grass: mat('grass', '#5d7f3e', { roughness: 1 }),
  gold: mat('gilded_frame', '#c9a24a', { metalness: 1, roughness: 0.35 }),
  darkWood: mat('dark_wood_frame', '#3b2618', { roughness: 0.6 }),
  blackFrame: mat('black_frame', '#151515', { roughness: 0.5 }),
  bronze: mat('bronze', '#8c6a3e', { metalness: 1, roughness: 0.4 }),
  whiteMarble: mat('white_marble', '#eeeae2', { roughness: 0.3 }),
  porcelain: mat('porcelain', '#f4f6f8', { roughness: 0.15 }),
  terracotta: mat('terracotta', '#b5643c', { roughness: 0.8 }),
  granite: mat('granite', '#2a2a2c', { roughness: 0.4 }),
  leather: mat('leather', '#5a3a2a', { roughness: 0.7 }),
  steel: mat('steel', '#9aa0a6', { metalness: 1, roughness: 0.3 }),
  velvet: mat('velvet_rope', '#7a1020', { roughness: 0.9 }),
  lampCan: mat('lamp_can', '#202224', { metalness: 0.6, roughness: 0.5 }),
  lampGlobe: mat('lamp_globe', '#fff4d6', {
    emissive: new Color('#ffe9b0'),
    emissiveIntensity: 1,
    roughness: 0.4,
  }),
  glass: mat('glass', '#cfe8f0', {
    transparent: true,
    opacity: 0.25,
    roughness: 0.05,
    side: THREE.DoubleSide,
  }),
};
M.dome = mat('dome', '#e4dccb', { roughness: 0.8, side: THREE.DoubleSide });
const canvasMaterials = paintingTextures.map((t, i) =>
  mat(`canvas_${i}`, '#ffffff', { map: t, roughness: 0.9 }),
);
const frameMaterials = [M.gold, M.gold, M.darkWood, M.blackFrame];

// ---------------------------------------------------------------- geometry helpers

const memo = new Map();
const cached = (key, make) => {
  if (!memo.has(key)) memo.set(key, make());
  return memo.get(key);
};
function tf(geo, { x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1 } = {}) {
  const m = new Matrix4().compose(
    new Vector3(x, y, z),
    new Quaternion().setFromEuler(new Euler(rx, ry, rz)),
    new Vector3(sx, sy, sz),
  );
  return geo.applyMatrix4(m);
}
/** Indexed, position/normal/uv only, no groups. */
function clean(geo) {
  for (const name of Object.keys(geo.attributes)) {
    if (!['position', 'normal', 'uv'].includes(name)) geo.deleteAttribute(name);
  }
  geo.clearGroups();
  return geo.index ? geo : mergeVertices(geo);
}
const merge = (geos) => clean(mergeGeometries(geos.map(clean), false));
function scaleUv(geo, s) {
  const uv = geo.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * s, uv.getY(i) * s);
  return geo;
}
function mesh(name, geo, material, t = {}) {
  const m = new Mesh(geo, material);
  m.name = name;
  m.position.set(t.x ?? 0, t.y ?? 0, t.z ?? 0);
  m.rotation.set(t.rx ?? 0, t.ry ?? 0, t.rz ?? 0);
  if (t.s) m.scale.setScalar(t.s);
  return m;
}
function group(name, t = {}) {
  const g = new Group();
  g.name = name;
  g.position.set(t.x ?? 0, t.y ?? 0, t.z ?? 0);
  g.rotation.set(0, t.ry ?? 0, 0);
  return g;
}

// ---------------------------------------------------------------- museum parts

const S = 12; // room size
const H = 6; // floor height
const T = 0.3; // wall thickness

const slabGeo = (uvScale) =>
  cached(`slab${uvScale}`, () =>
    clean(scaleUv(tf(new BoxGeometry(S, 0.2, S), { y: -0.1 }), uvScale)),
  );

/** Wall along x, centered at origin, from y=0 to H, with an optional centered opening. */
const wallGeo = (opening, openingHeight) =>
  cached(`wall${opening}x${openingHeight}`, () => {
    if (!opening) return clean(tf(new BoxGeometry(S + T, H, T, 6, 3, 1), { y: H / 2 }));
    const side = (S + T - opening) / 2;
    return merge([
      tf(new BoxGeometry(side, H, T, 3, 3, 1), { x: -(opening / 2 + side / 2), y: H / 2 }),
      tf(new BoxGeometry(side, H, T, 3, 3, 1), { x: opening / 2 + side / 2, y: H / 2 }),
      tf(new BoxGeometry(opening, H - openingHeight, T), {
        y: openingHeight + (H - openingHeight) / 2,
      }),
    ]);
  });

const frameGeo = (w, h, style) =>
  cached(`frame${w}x${h}s${style}`, () => {
    const b = style === 0 ? 0.14 : 0.07;
    const outer = new Shape();
    outer.moveTo(-w / 2 - b, -h / 2 - b);
    outer.lineTo(w / 2 + b, -h / 2 - b);
    outer.lineTo(w / 2 + b, h / 2 + b);
    outer.lineTo(-w / 2 - b, h / 2 + b);
    outer.closePath();
    const hole = new Path();
    hole.moveTo(-w / 2, -h / 2);
    hole.lineTo(-w / 2, h / 2);
    hole.lineTo(w / 2, h / 2);
    hole.lineTo(w / 2, -h / 2);
    hole.closePath();
    outer.holes.push(hole);
    return clean(
      new ExtrudeGeometry(outer, {
        depth: 0.05,
        bevelEnabled: true,
        bevelThickness: style === 0 ? 0.03 : 0.01,
        bevelSize: style === 0 ? 0.03 : 0.01,
        bevelSegments: style === 0 ? 4 : 1,
      }),
    );
  });
const canvasGeo = (w, h) => cached(`canvas${w}x${h}`, () => clean(new PlaneGeometry(w, h)));

const PAINTING_SIZES = [
  [2.0, 1.4],
  [1.4, 1.8],
  [2.4, 1.6],
  [1.0, 1.2],
  [1.6, 1.0],
];
function painting(name) {
  const [w, h] = pick(PAINTING_SIZES);
  const style = Math.floor(random() * frameMaterials.length);
  const g = group(name);
  g.add(
    mesh('Frame', frameGeo(w, h, style === 0 || style === 1 ? 0 : 1), frameMaterials[style], {
      y: 2.2,
    }),
  );
  g.add(mesh('Canvas', canvasGeo(w, h), pick(canvasMaterials), { y: 2.2, z: 0.03 }));
  return g;
}

/** Displaced blob ("bust"): unique per call, so each one is a separate mesh with its own geometry. */
function bustGeo() {
  const geo = new SphereGeometry(0.45, 96, 64);
  const waves = Array.from({ length: 6 }, (_, i) => ({
    dir: new Vector3(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize().multiplyScalar(2 + i * 2.5),
    ph: rand(0, 6.28),
    amp: 0.18 / (i + 1),
  }));
  const p = geo.attributes.position;
  const v = new Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const n = v.clone().normalize();
    let d = 0;
    for (const w of waves) d += Math.sin(n.dot(w.dir) + w.ph) * w.amp;
    v.multiplyScalar(1 + d);
    v.y = v.y * 1.6 + 0.75;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  geo.computeVertexNormals();
  return clean(geo);
}
const vaseGeo = (k) =>
  cached(`vase${k}`, () => {
    const a = [0.2, 0.12, 0.25][k];
    const b = [0.22, 0.3, 0.12][k];
    const c = [0.05, -0.06, 0.08][k];
    const pts = [new Vector2(0, 0)];
    for (let i = 0; i <= 48; i++) {
      const t = i / 48;
      pts.push(
        new Vector2(a + b * Math.sin(Math.PI * t * 1.1) + c * Math.sin(3 * Math.PI * t), t * 1.3),
      );
    }
    return clean(new LatheGeometry(pts, 128));
  });
const knotGeo = (k) =>
  cached(`knot${k}`, () =>
    clean(tf(new TorusKnotGeometry(0.4, 0.12, 400, 40, [2, 3][k], [3, 5][k]), { y: 0.65 })),
  );
const ringsGeo = () =>
  cached('rings', () =>
    merge(
      [0, 1, 2].map((i) =>
        tf(new TorusGeometry(0.45 - i * 0.1, 0.06, 32, 128), { y: 0.6, rx: i * 0.9, ry: i * 1.1 }),
      ),
    ),
  );

const pedestalGeo = () => cached('pedestal', () => clean(tf(new BoxGeometry(1, 1, 1), { y: 0.5 })));
const postGeo = () =>
  cached('post', () =>
    merge([
      tf(new CylinderGeometry(0.035, 0.05, 0.9, 16), { y: 0.45 }),
      tf(new SphereGeometry(0.06, 16, 12), { y: 0.92 }),
      tf(new CylinderGeometry(0.15, 0.17, 0.04, 24), { y: 0.02 }),
    ]),
  );
const ropeGeo = () =>
  cached('rope', () =>
    clean(tf(new CylinderGeometry(0.02, 0.02, 2.8, 8, 6), { y: 0.82, rz: Math.PI / 2 })),
  );
const benchSeatGeo = () =>
  cached('benchSeat', () => clean(tf(new BoxGeometry(2.2, 0.14, 0.6, 4, 1, 2), { y: 0.45 })));
const benchLegsGeo = () =>
  cached('benchLegs', () =>
    merge([-0.9, 0.9].map((x) => tf(new BoxGeometry(0.08, 0.38, 0.5), { x, y: 0.19 }))),
  );
const spotGeo = () =>
  cached('spot', () =>
    merge([
      tf(new CylinderGeometry(0.01, 0.01, 0.3, 6), { y: 0.15 }),
      tf(new CylinderGeometry(0.1, 0.13, 0.25, 24, 1, false), { rx: 0.5 }),
    ]),
  );

const columnGeo = (height, radius) =>
  cached(`column${height}x${radius}`, () => {
    const shaft = new CylinderGeometry(radius * 0.9, radius, height - 0.8, 96, 24, true);
    const p = shaft.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const z = p.getZ(i);
      const k = 1 - 0.06 * Math.max(0, Math.cos(24 * Math.atan2(z, x)));
      p.setXYZ(i, x * k, p.getY(i), z * k);
    }
    shaft.computeVertexNormals();
    return merge([
      tf(new BoxGeometry(radius * 2.6, 0.25, radius * 2.6), { y: 0.125 }),
      tf(new TorusGeometry(radius * 1.05, radius * 0.15, 16, 64), { y: 0.3, rx: Math.PI / 2 }),
      tf(shaft, { y: 0.4 + (height - 0.8) / 2 }),
      tf(new CylinderGeometry(radius * 1.3, radius * 0.9, 0.25, 64), { y: height - 0.4 + 0.125 }),
      tf(new BoxGeometry(radius * 2.8, 0.15, radius * 2.8), { y: height - 0.075 }),
    ]);
  });

// ---------------------------------------------------------------- layout

const NX = opt['rooms-x'];
const NZ = opt['rooms-z'];
const FLOORS = opt.floors;
const AX0 = Math.floor(NX / 2) - 1; // 2x2-cell atrium in the middle
const AZ0 = Math.floor(NZ / 2) - 1;
const isAtrium = (i, j) => i >= AX0 && i < AX0 + 2 && j >= AZ0 && j < AZ0 + 2;
const isRoom = (i, j) => i >= 0 && i < NX && j >= 0 && j < NZ && !isAtrium(i, j);
const W = NX * S;
const D = NZ * S;
const cellCenter = (i, j) => [-W / 2 + (i + 0.5) * S, -D / 2 + (j + 0.5) * S];

const museum = group('Museum');
const stats = { rooms: 0, paintings: 0, sculptures: 0 };

// sides: [name, di, dj, wall position, wall rotation, painting rotation]
const SIDES = [
  ['N', 0, -1, [0, -S / 2], 0, 0],
  ['S', 0, 1, [0, S / 2], 0, Math.PI],
  ['W', -1, 0, [-S / 2, 0], Math.PI / 2, Math.PI / 2],
  ['E', 1, 0, [S / 2, 0], Math.PI / 2, -Math.PI / 2],
];

function buildRoom(f, i, j) {
  const [cx, cz] = cellCenter(i, j);
  const label = `F${f + 1}-${String(i).padStart(2, '0')}-${String(j).padStart(2, '0')}`;
  const room = group(`Room ${label}`, { x: cx, y: f * H, z: cz });
  const wing = (i < NX / 2 ? 0 : 1) + (j < NZ / 2 ? 0 : 2);
  const wallMat = M.plaster[(wing * 2 + f + ((i + j) % 2)) % M.plaster.length];
  const floorMat = (wing + f) % 2 ? M.woodFloor : M.marbleFloor;
  room.add(mesh('Floor', slabGeo(floorMat === M.woodFloor ? 3 : 6), floorMat));
  if (f === FLOORS - 1) room.add(mesh('Roof', slabGeo(1), M.roof, { y: H + 0.2 }));

  const walls = group('Walls');
  const art = group('Paintings');
  room.add(walls, art);
  for (const [side, di, dj, [wx, wz], wallRot, artRot] of SIDES) {
    const ni = i + di;
    const nj = j + dj;
    const outside = ni < 0 || ni >= NX || nj < 0 || nj >= NZ;
    const atrium = !outside && isAtrium(ni, nj);
    const entrance = f === 0 && side === 'N' && j === 0 && (i === AX0 || i === AX0 + 1);
    const type = entrance ? 'entrance' : outside ? 'exterior' : atrium ? 'atrium' : 'interior';
    // Each wall is owned by one room: always N and W, plus S / E when facing outside or the atrium.
    const owns = side === 'N' || side === 'W' || outside || atrium;
    if (owns) {
      const geo =
        type === 'exterior' ? wallGeo(0, 0) : type === 'atrium' ? wallGeo(6, 4.2) : wallGeo(3, 3.4);
      const material = type === 'exterior' || type === 'entrance' ? M.stone : wallMat;
      walls.add(mesh(`Wall ${side}`, geo, material, { x: wx, z: wz, ry: wallRot }));
      if (type === 'atrium' && f > 0) {
        // glass balustrade in the opening over the atrium
        const bal = group(`Balustrade ${side}`, { x: wx, z: wz, ry: wallRot });
        bal.add(
          mesh(
            'Glass',
            cached('balGlass', () => clean(tf(new BoxGeometry(6, 1, 0.04), { y: 0.55 }))),
            M.glass,
          ),
        );
        bal.add(
          mesh(
            'Rail',
            cached('balRail', () =>
              clean(tf(new CylinderGeometry(0.04, 0.04, 6, 12), { y: 1.08, rz: Math.PI / 2 })),
            ),
            M.steel,
          ),
        );
        room.add(bal);
      }
    }
    const offsets =
      type === 'exterior' ? [-3.5, 0, 3.5] : type === 'atrium' ? [-4.5, 4.5] : [-3.5, 3.5];
    const d = S / 2 - T / 2 - 0.01;
    for (const along of offsets) {
      const p = painting(`Painting ${side}${along}`);
      if (side === 'N') p.position.set(along, 0, -d);
      else if (side === 'S') p.position.set(along, 0, d);
      else if (side === 'W') p.position.set(-d, 0, along);
      else p.position.set(d, 0, along);
      p.rotation.y = artRot;
      art.add(p);
      stats.paintings++;
    }
  }

  // center piece on a pedestal, with a rope barrier
  const center = group('Exhibit');
  center.add(mesh('Pedestal', pedestalGeo(), M.granite));
  const kind = Math.floor(random() * 4);
  const top = { y: 1, ry: rand(0, 6.28) };
  if (kind === 0) center.add(mesh('Sculpture', bustGeo(), M.whiteMarble, top));
  else if (kind === 1)
    center.add(
      mesh(
        'Vase',
        vaseGeo(Math.floor(random() * 3)),
        pick([M.porcelain, M.terracotta, M.bronze]),
        top,
      ),
    );
  else if (kind === 2)
    center.add(mesh('Sculpture', knotGeo(Math.floor(random() * 2)), M.bronze, top));
  else center.add(mesh('Sculpture', ringsGeo(), pick([M.bronze, M.steel]), top));
  stats.sculptures++;
  for (const [x, z] of [
    [-1.4, -1.4],
    [1.4, -1.4],
    [1.4, 1.4],
    [-1.4, 1.4],
  ]) {
    center.add(mesh('Post', postGeo(), M.steel, { x, z }));
  }
  center.add(mesh('Rope', ropeGeo(), M.velvet, { z: -1.4 }));
  center.add(mesh('Rope', ropeGeo(), M.velvet, { z: 1.4 }));
  center.add(mesh('Rope', ropeGeo(), M.velvet, { x: -1.4, ry: Math.PI / 2 }));
  center.add(mesh('Rope', ropeGeo(), M.velvet, { x: 1.4, ry: Math.PI / 2 }));
  room.add(center);

  for (const x of [-3.8, 3.8]) {
    const bench = group('Bench', { x, ry: Math.PI / 2 });
    bench.add(mesh('Seat', benchSeatGeo(), M.leather));
    bench.add(mesh('Legs', benchLegsGeo(), M.steel));
    room.add(bench);
  }
  const lights = group('Lights');
  for (const [x, z] of [
    [-3, -3],
    [3, -3],
    [3, 3],
    [-3, 3],
  ]) {
    lights.add(mesh('Spot', spotGeo(), M.lampCan, { x, y: H - 0.4, z, ry: Math.atan2(-x, -z) }));
  }
  room.add(lights);
  stats.rooms++;
  return room;
}

for (let f = 0; f < FLOORS; f++) {
  const floor = group(`Floor ${f + 1}`);
  for (let j = 0; j < NZ; j++)
    for (let i = 0; i < NX; i++) if (isRoom(i, j)) floor.add(buildRoom(f, i, j));
  museum.add(floor);
}

// ---------------------------------------------------------------- atrium

const [acx, acz] = [-W / 2 + (AX0 + 1) * S, -D / 2 + (AZ0 + 1) * S];
const atrium = group('Atrium', { x: acx, z: acz });
atrium.add(
  mesh(
    'Floor',
    cached('atriumFloor', () =>
      clean(scaleUv(tf(new BoxGeometry(2 * S, 0.2, 2 * S), { y: -0.1 }), 12)),
    ),
    M.marbleFloor,
  ),
);
const cols = group('Columns');
for (let f = 0; f < FLOORS; f++) {
  for (let k = -2; k <= 2; k++) {
    for (const [x, z] of [
      [k * 5, -S + 1],
      [k * 5, S - 1],
      [-S + 1, k * 5],
      [S - 1, k * 5],
    ]) {
      if (Math.abs(k) === 2 && (x === -S + 1 || x === S - 1)) continue; // corners only once
      cols.add(mesh('Column', columnGeo(H, 0.35), M.stone, { x, y: f * H, z }));
    }
  }
}
atrium.add(cols);
// grand staircase to the first floor, ending at the north edge of the atrium
const STEPS = 20;
const stair = cached('stair', () =>
  merge([
    ...Array.from({ length: STEPS }, (_, k) =>
      tf(new BoxGeometry(4, (k + 1) * (H / STEPS), S / STEPS), {
        y: ((k + 1) * (H / STEPS)) / 2,
        z: -k * (S / STEPS) - S / STEPS / 2,
      }),
    ),
  ]),
);
atrium.add(mesh('Grand Staircase', stair, M.whiteMarble, { z: 0 }));
for (const x of [-2.05, 2.05]) {
  atrium.add(
    mesh(
      'Stair Rail',
      cached('stairRail', () =>
        clean(
          tf(new CylinderGeometry(0.04, 0.04, Math.hypot(S, H), 12), { rx: -Math.atan2(S, H) }),
        ),
      ),
      M.bronze,
      {
        x,
        y: H / 2 + 1,
        z: -S / 2,
      },
    ),
  );
}
const centerpiece = group('Centerpiece', { x: 6.5, z: 6.5 });
centerpiece.add(
  mesh(
    'Plinth',
    cached('plinth', () => clean(tf(new CylinderGeometry(2.2, 2.4, 0.8, 96), { y: 0.4 }))),
    M.granite,
  ),
);
centerpiece.add(
  mesh('Knot', clean(tf(new TorusKnotGeometry(1.4, 0.4, 1000, 64, 3, 7), { y: 2.6 })), M.bronze, {
    y: 0.8,
  }),
);
atrium.add(centerpiece);
// roof plate with a round opening, dome and skylight
const roofY = FLOORS * H + 0.2;
atrium.add(
  mesh(
    'Roof Ring',
    (() => {
      const sq = new Shape();
      sq.moveTo(-S, -S);
      sq.lineTo(S, -S);
      sq.lineTo(S, S);
      sq.lineTo(-S, S);
      sq.closePath();
      const hole = new Path();
      hole.absarc(0, 0, S - 0.3, 0, Math.PI * 2, true);
      sq.holes.push(hole);
      return clean(
        tf(new ExtrudeGeometry(sq, { depth: 0.4, bevelEnabled: false, curveSegments: 96 }), {
          rx: -Math.PI / 2,
        }),
      );
    })(),
    M.roof,
    { y: roofY - 0.4 },
  ),
);
atrium.add(
  mesh('Drum', clean(new CylinderGeometry(S - 0.3, S - 0.3, 2.5, 128, 4, true)), M.dome, {
    y: roofY + 1.25,
  }),
);
atrium.add(
  mesh(
    'Dome',
    clean(new SphereGeometry(S - 0.3, 160, 48, 0, Math.PI * 2, 0.14, Math.PI / 2 - 0.14)),
    M.dome,
    { y: roofY + 2.5 },
  ),
);
atrium.add(
  mesh(
    'Skylight',
    clean(tf(new CircleGeometry(Math.sin(0.14) * (S - 0.3) + 0.05, 64), { rx: -Math.PI / 2 })),
    M.glass,
    { y: roofY + 2.5 + Math.cos(0.14) * (S - 0.3) },
  ),
);
museum.add(atrium);

// ---------------------------------------------------------------- exterior

const ext = group('Exterior');
ext.add(mesh('Plinth', clean(tf(new BoxGeometry(W + 1, 1, D + 1), { y: -0.5 })), M.stone));
ext.add(
  mesh('Lawn', clean(tf(new BoxGeometry(W + 120, 0.1, D + 120, 8, 1, 8), { y: -1.05 })), M.grass),
);
ext.add(
  mesh(
    'Plaza',
    clean(scaleUv(tf(new BoxGeometry(W + 20, 0.1, 40), { y: -0.95 }), 20)),
    M.marbleFloor,
    { z: -D / 2 - 20 },
  ),
);
const portico = group('Portico', { x: acx, z: -D / 2 });
for (let k = 0; k < 8; k++)
  portico.add(mesh('Column', columnGeo(2 * H, 0.8), M.stone, { x: -14 + k * 4, z: -6 }));
portico.add(mesh('Floor', clean(tf(new BoxGeometry(34, 1, 9), { y: -0.5 })), M.stone, { z: -4.5 }));
for (let k = 0; k < 4; k++) {
  // step k: top at -(k + 1) * 0.2, the plaza top is at -0.9
  portico.add(
    mesh(
      'Step',
      cached('step', () => clean(new BoxGeometry(34, 0.2, 1))),
      M.stone,
      { y: -(k + 1) * 0.2 - 0.1, z: -9.5 - k },
    ),
  );
}
portico.add(
  mesh('Entablature', clean(tf(new BoxGeometry(34, 1.6, 9), { y: 0.8 })), M.stone, {
    y: 2 * H,
    z: -4.5,
  }),
);
const ped = new Shape();
ped.moveTo(-17, 0);
ped.lineTo(17, 0);
ped.lineTo(0, 4.5);
ped.closePath();
portico.add(
  mesh(
    'Pediment',
    clean(
      new ExtrudeGeometry(ped, {
        depth: 9,
        bevelEnabled: true,
        bevelThickness: 0.1,
        bevelSize: 0.15,
        bevelSegments: 2,
      }),
    ),
    M.stone,
    { y: 2 * H + 1.6, z: -9 },
  ),
);
ext.add(portico);
const lampPost = cached('lampPost', () =>
  merge([
    tf(new CylinderGeometry(0.08, 0.12, 4, 16), { y: 2 }),
    tf(new CylinderGeometry(0.25, 0.3, 0.3, 24), { y: 0.15 }),
  ]),
);
const lampGlobe = cached('lampGlobe', () =>
  clean(tf(new SphereGeometry(0.3, 32, 16), { y: 4.25 })),
);
for (let k = 0; k < 12; k++) {
  const lamp = group('Lamp', { x: -W / 2 + 4 + k * ((W - 8) / 11), z: -D / 2 - 34 });
  lamp.position.y = -0.9;
  lamp.add(mesh('Post', lampPost, M.lampCan));
  lamp.add(mesh('Globe', lampGlobe, M.lampGlobe));
  ext.add(lamp);
}
museum.add(ext);

// ---------------------------------------------------------------- GLB writer

function writeGlb(root, path) {
  const json = {
    asset: { version: '2.0', generator: 'three-auto-lod museum test generator' },
    scene: 0,
    scenes: [{ name: 'Museum', nodes: [] }],
    nodes: [],
    meshes: [],
    materials: [],
    textures: [],
    images: [],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    accessors: [],
    bufferViews: [],
    buffers: [],
  };
  const chunks = [];
  let byteLength = 0;
  const addView = (bytes, target) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) {
      chunks.push(Buffer.alloc(pad));
      byteLength += pad;
    }
    const view = { buffer: 0, byteOffset: byteLength, byteLength: bytes.byteLength };
    if (target) view.target = target;
    chunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    byteLength += bytes.byteLength;
    json.bufferViews.push(view);
    return json.bufferViews.length - 1;
  };
  const TYPES = { 1: 'SCALAR', 2: 'VEC2', 3: 'VEC3' };

  const geoCache = new Map();
  let triangles = 0;
  const geometry = (geo) => {
    if (geoCache.has(geo)) return geoCache.get(geo);
    const attributes = {};
    for (const [name, gl] of [
      ['position', 'POSITION'],
      ['normal', 'NORMAL'],
      ['uv', 'TEXCOORD_0'],
    ]) {
      const attr = geo.attributes[name];
      if (!attr) continue;
      const array = Float32Array.from(attr.array);
      const acc = {
        bufferView: addView(array, 34962),
        componentType: 5126,
        count: attr.count,
        type: TYPES[attr.itemSize],
      };
      if (name === 'position') {
        geo.computeBoundingBox();
        acc.min = geo.boundingBox.min.toArray();
        acc.max = geo.boundingBox.max.toArray();
      }
      json.accessors.push(acc);
      attributes[gl] = json.accessors.length - 1;
    }
    const count = geo.attributes.position.count;
    const index =
      count < 65536 ? Uint16Array.from(geo.index.array) : Uint32Array.from(geo.index.array);
    json.accessors.push({
      bufferView: addView(index, 34963),
      componentType: count < 65536 ? 5123 : 5125,
      count: index.length,
      type: 'SCALAR',
    });
    const result = { attributes, indices: json.accessors.length - 1, triangles: index.length / 3 };
    geoCache.set(geo, result);
    return result;
  };

  const texCache = new Map();
  const texture = (tex) => {
    if (!texCache.has(tex)) {
      json.images.push({
        name: tex.name,
        mimeType: 'image/png',
        bufferView: addView(tex.userData.png),
      });
      json.textures.push({ sampler: 0, source: json.images.length - 1 });
      texCache.set(tex, json.textures.length - 1);
    }
    return texCache.get(tex);
  };
  const matCache = new Map();
  const material = (m) => {
    if (!matCache.has(m)) {
      const c = m.color;
      const out = {
        name: m.name,
        pbrMetallicRoughness: {
          baseColorFactor: [c.r, c.g, c.b, m.transparent ? m.opacity : 1],
          metallicFactor: m.metalness,
          roughnessFactor: m.roughness,
        },
      };
      if (m.map) out.pbrMetallicRoughness.baseColorTexture = { index: texture(m.map) };
      if (m.emissive && m.emissive.getHex() !== 0) out.emissiveFactor = m.emissive.toArray();
      if (m.transparent) out.alphaMode = 'BLEND';
      if (m.side === THREE.DoubleSide) out.doubleSided = true;
      json.materials.push(out);
      matCache.set(m, json.materials.length - 1);
    }
    return matCache.get(m);
  };
  const meshCache = new Map();
  const meshIndex = (obj) => {
    const key = `${obj.geometry.uuid}/${obj.material.uuid}`;
    if (!meshCache.has(key)) {
      const g = geometry(obj.geometry);
      json.meshes.push({
        name: obj.name,
        primitives: [
          { attributes: g.attributes, indices: g.indices, material: material(obj.material) },
        ],
      });
      meshCache.set(key, { index: json.meshes.length - 1, triangles: g.triangles });
    }
    return meshCache.get(key);
  };

  let meshNodes = 0;
  const addNode = (obj) => {
    const node = { name: obj.name };
    if (obj.position.lengthSq() > 0) node.translation = obj.position.toArray();
    if (obj.quaternion.w < 1 - 1e-9) node.rotation = obj.quaternion.toArray();
    if (obj.scale.x !== 1 || obj.scale.y !== 1 || obj.scale.z !== 1)
      node.scale = obj.scale.toArray();
    json.nodes.push(node);
    const index = json.nodes.length - 1;
    if (obj.isMesh) {
      const m = meshIndex(obj);
      node.mesh = m.index;
      triangles += m.triangles;
      meshNodes++;
    }
    if (obj.children.length) node.children = obj.children.map(addNode);
    return index;
  };
  root.updateMatrixWorld(true);
  json.scenes[0].nodes.push(addNode(root));

  const pad4 = (b, fill) =>
    b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4), fill)]) : b;
  const bin = pad4(Buffer.concat(chunks), 0);
  json.buffers.push({ byteLength: bin.length });
  const jsonBuf = pad4(Buffer.from(JSON.stringify(json), 'utf8'), 0x20);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 8);
  const chunkHeader = (len, type) => {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(len, 0);
    b.writeUInt32LE(type, 4);
    return b;
  };
  const glb = Buffer.concat([
    header,
    chunkHeader(jsonBuf.length, 0x4e4f534a),
    jsonBuf,
    chunkHeader(bin.length, 0x004e4942),
    bin,
  ]);
  writeFileSync(path, glb);
  return {
    bytes: glb.length,
    nodes: json.nodes.length,
    meshNodes,
    gltfMeshes: json.meshes.length,
    materials: json.materials.length,
    textures: json.textures.length,
    triangles,
  };
}

const result = writeGlb(museum, outPath);
console.log(
  JSON.stringify(
    {
      ...stats,
      size: `${W} x ${D} m, ${FLOORS} floors`,
      ...result,
      megabytes: +(result.bytes / 1048576).toFixed(1),
    },
    null,
    2,
  ),
);
