import {
  Color,
  Group,
  IcosahedronGeometry,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  SphereGeometry,
  TorusKnotGeometry,
} from 'three';
import type { BufferGeometry } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * Builds a high-poly sample scene and exports it as GLB, so that the PoC exercises
 * the real glTF loading path without needing an external asset.
 */
export async function createSampleGlb(): Promise<ArrayBuffer> {
  const scene = new Group();
  scene.name = 'Sample';

  const knot = new Mesh(
    new TorusKnotGeometry(1, 0.35, 1024, 96),
    new MeshStandardMaterial({ color: new Color('#d9a441'), metalness: 0.6, roughness: 0.3 }),
  );
  knot.name = 'TorusKnot';
  knot.position.set(0, 1.6, 0);

  const sphere = new Mesh(
    new SphereGeometry(0.9, 384, 192),
    new MeshStandardMaterial({ color: new Color('#4f8fd9'), roughness: 0.5 }),
  );
  sphere.name = 'Sphere';
  sphere.position.set(-2.6, 0.9, 0.5);

  const blob = new Mesh(
    noisy(new IcosahedronGeometry(0.9, 96), 0.12),
    new MeshStandardMaterial({
      color: new Color('#c75b7a'),
      roughness: 0.7,
    }),
  );
  blob.name = 'Blob';
  blob.position.set(2.6, 0.9, -0.3);

  const terrain = new Mesh(
    terrainGeometry(8, 384),
    new MeshStandardMaterial({ color: new Color('#6c8f5a'), roughness: 0.9 }),
  );
  terrain.name = 'Terrain';
  terrain.position.y = -0.2;

  scene.add(knot, sphere, blob, terrain);

  const exporter = new GLTFExporter();
  const result = await exporter.parseAsync(scene, { binary: true });
  if (!(result instanceof ArrayBuffer)) throw new Error('Expected binary GLB output.');
  return result;
}

function noisy(source: IcosahedronGeometry, amplitude: number): BufferGeometry {
  // Icosahedron is non-indexed; drop normal/uv and weld so the surface is smooth and connected.
  source.deleteAttribute('normal');
  source.deleteAttribute('uv');
  const geometry = mergeVertices(source);
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const y = position.getY(i);
    const z = position.getZ(i);
    const n =
      Math.sin(x * 7.1) * Math.cos(y * 6.3) * Math.sin(z * 5.7) +
      0.5 * Math.sin(x * 17.3 + y * 13.1) * Math.cos(z * 11.9);
    const s = 1 + amplitude * n;
    position.setXYZ(i, x * s, y * s, z * s);
  }
  geometry.computeVertexNormals();
  return geometry;
}

function terrainGeometry(size: number, segments: number): PlaneGeometry {
  const geometry = new PlaneGeometry(size, size, segments, segments);
  geometry.rotateX(-Math.PI / 2);
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const z = position.getZ(i);
    const h =
      0.25 * Math.sin(x * 0.9) * Math.cos(z * 1.1) +
      0.08 * Math.sin(x * 4.3 + z * 3.7) +
      0.03 * Math.cos(x * 11.1 - z * 9.3);
    position.setY(i, h);
  }
  geometry.computeVertexNormals();
  return geometry;
}
