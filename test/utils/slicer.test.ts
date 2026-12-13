import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSlicer, yieldToEventLoop } from '../../src/utils/slicer.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Counts the MessageChannels created (one per yield), delegating to the real one. */
function countChannels(): { count: number } {
  const counter = { count: 0 };
  const Real = MessageChannel;
  vi.stubGlobal(
    'MessageChannel',
    class extends Real {
      constructor() {
        super();
        counter.count++;
      }
    },
  );
  return counter;
}

describe('createSlicer', () => {
  it('yields only once a slice has taken more than 8 ms, then starts a new slice', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const channels = countChannels();
    const slice = createSlicer(undefined);

    now = 8;
    await slice();
    expect(channels.count).toBe(0);
    now = 9;
    await slice();
    expect(channels.count).toBe(1);
    // The new slice started at 9.
    now = 17;
    await slice();
    expect(channels.count).toBe(1);
    now = 18;
    await slice();
    expect(channels.count).toBe(2);
  });

  it('throws the abort reason after yielding, and not within a slice', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const controller = new AbortController();
    const slice = createSlicer(controller.signal);
    controller.abort(new Error('stop'));

    await expect(slice()).resolves.toBeUndefined();
    now = 100;
    await expect(slice()).rejects.toThrow('stop');
  });
});

describe('yieldToEventLoop', () => {
  it('resolves in a new task through a MessageChannel, after pending microtasks', async () => {
    const channels = countChannels();
    const order: string[] = [];
    const done = yieldToEventLoop().then(() => order.push('yield'));
    void Promise.resolve()
      .then(() => order.push('microtask'))
      .then(() => order.push('chained microtask'));
    await done;
    expect(order).toEqual(['microtask', 'chained microtask', 'yield']);
    expect(channels.count).toBe(1);
  });

  it('falls back to setTimeout without MessageChannel', async () => {
    vi.stubGlobal('MessageChannel', undefined);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    await yieldToEventLoop();
    expect(timeout).toHaveBeenCalledTimes(1);
  });
});
