// Names of morph attributes among the plain attributes of a `RawGeometry`. Must not import three.js.

const PREFIX = 'morph:';

/** Name of a morph attribute among the plain attributes of a `RawGeometry`. */
export function morphKey(name: string, target: number): string {
  return `${PREFIX}${name}:${target}`;
}

/** The attribute name and target index of a {@link morphKey}; null for other names. */
export function parseMorphKey(key: string): { name: string; target: number } | null {
  if (!key.startsWith(PREFIX)) return null;
  const end = key.lastIndexOf(':');
  return { name: key.slice(PREFIX.length, end), target: Number(key.slice(end + 1)) };
}
