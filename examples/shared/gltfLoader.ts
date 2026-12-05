import { REVISION, type WebGLRenderer } from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

/**
 * A GLTFLoader with Draco, meshopt and KTX2 (Basis Universal) support. The Draco and Basis
 * decoders are loaded from CDNs on first use (the Basis transcoder of the installed three).
 */
export function createGltfLoader(renderer: WebGLRenderer | WebGPURenderer): GLTFLoader {
  const draco = new DRACOLoader().setDecoderPath(
    'https://www.gstatic.com/draco/versioned/decoders/1.5.7/',
  );
  const ktx2 = new KTX2Loader()
    .setTranscoderPath(
      `https://cdn.jsdelivr.net/npm/three@0.${REVISION}.0/examples/jsm/libs/basis/`,
    )
    .detectSupport(renderer);
  return new GLTFLoader()
    .setDRACOLoader(draco)
    .setKTX2Loader(ktx2)
    .setMeshoptDecoder(MeshoptDecoder);
}
