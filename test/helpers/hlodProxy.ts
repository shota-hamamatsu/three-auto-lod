import type { Mesh } from 'three';
import type { HlodNode, HlodProxyKind } from '../../src/hlod/Hlod.js';

/** The proxy variant `kind` of `node`, or `null`. */
export function proxyOf(node: HlodNode, kind: HlodProxyKind = 'textured'): Mesh | null {
  return node.proxies.find((p) => p.kind === kind)?.mesh ?? null;
}

/** The error of the proxy variant `kind` of `node` (`node.error` when it has none). */
export function errorOf(node: HlodNode, kind: HlodProxyKind): number {
  return node.proxies.find((p) => p.kind === kind)?.error ?? node.error;
}
