import {
  BoxGeometry,
  CanvasTexture,
  Color,
  ConeGeometry,
  CylinderGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  SphereGeometry,
  SRGBColorSpace,
} from 'three';

export interface CityOptions {
  /** Distance between blocks. @default 6 */
  spacing?: number;
  /** Give 3 of the 5 building materials a window facade texture. @default false */
  textured?: boolean;
}

/**
 * A procedural "city": many small meshes with a handful of shared materials, the case where
 * per-mesh LoD does not help (draw calls dominate) and HLOD does.
 */
export function createCity(blocks: number, options: CityOptions = {}): Group {
  const spacing = options.spacing ?? 6;
  const city = new Group();
  city.name = 'City';

  const buildingGeometry = new BoxGeometry(1, 1, 1, 4, 8, 4);
  buildingGeometry.translate(0, 0.5, 0);
  const roofGeometry = new ConeGeometry(0.75, 0.6, 16, 2);
  roofGeometry.translate(0, 0.3, 0);
  const crownGeometry = new SphereGeometry(1, 24, 16);
  const trunkGeometry = new CylinderGeometry(0.12, 0.15, 1, 12, 2);
  trunkGeometry.translate(0, 0.5, 0);

  // Some building materials use a window facade texture (tinted by the material color),
  // to exercise baking textured materials as their average color.
  const facade = options.textured ? createFacadeTexture() : null;
  const buildingMaterials = ['#c9c2b8', '#a7b4c2', '#d8c3a5', '#8e9aaf', '#b5b5b5'].map(
    (c, i) =>
      new MeshStandardMaterial({
        color: new Color(c), // tints the facade texture when present
        map: facade && i < 3 ? facade : null,
        roughness: 0.8,
      }),
  );
  const roofMaterial = new MeshStandardMaterial({ color: new Color('#8c4b3a'), roughness: 0.7 });
  const crownMaterial = new MeshStandardMaterial({ color: new Color('#4f7d3a'), roughness: 0.9 });
  const trunkMaterial = new MeshStandardMaterial({ color: new Color('#6b4f35'), roughness: 0.9 });

  // Deterministic pseudo-random numbers so that rebuilds produce the same city.
  let seed = 1;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const half = ((blocks - 1) * spacing) / 2;
  for (let i = 0; i < blocks; i++) {
    for (let j = 0; j < blocks; j++) {
      const x = i * spacing - half;
      const z = j * spacing - half;

      const width = 2 + random() * 1.5;
      const depth = 2 + random() * 1.5;
      const height = 2 + random() ** 2 * 14;
      const building = new Mesh(
        buildingGeometry,
        buildingMaterials[Math.floor(random() * buildingMaterials.length)],
      );
      building.position.set(x, 0, z);
      building.scale.set(width, height, depth);
      building.rotation.y = (Math.floor(random() * 4) * Math.PI) / 2;
      city.add(building);

      if (height < 6) {
        const roof = new Mesh(roofGeometry, roofMaterial);
        roof.position.set(x, height, z);
        roof.scale.set(width, 1, depth);
        roof.rotation.y = Math.PI / 4;
        city.add(roof);
      }

      const tx = x + spacing / 2 - 0.6;
      const tz = z + (random() - 0.5) * spacing * 0.6;
      const treeHeight = 1 + random() * 1.2;
      const trunk = new Mesh(trunkGeometry, trunkMaterial);
      trunk.position.set(tx, 0, tz);
      trunk.scale.set(1, treeHeight, 1);
      const crown = new Mesh(crownGeometry, crownMaterial);
      crown.position.set(tx, treeHeight + 0.4, tz);
      crown.scale.setScalar(0.5 + random() * 0.3);
      city.add(trunk, crown);
    }
  }
  return city;
}

/** A light wall with a grid of dark blue windows (shared by all textured buildings). */
function createFacadeTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const context = canvas.getContext('2d') as CanvasRenderingContext2D;
  context.fillStyle = '#f2efe9';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#2d3b55';
  for (let y = 12; y < canvas.height - 12; y += 32) {
    for (let x = 10; x < canvas.width - 10; x += 28) context.fillRect(x, y, 16, 20);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}
