import { describe, expect, it } from 'vitest';
import { morphKey, parseMorphKey } from '../../src/simplify/morphKey.js';

describe('morphKey', () => {
  it('is read back by parseMorphKey, which rejects other names', () => {
    expect(parseMorphKey(morphKey('position', 12))).toEqual({ name: 'position', target: 12 });
    expect(parseMorphKey('position')).toBeNull();
  });
});
