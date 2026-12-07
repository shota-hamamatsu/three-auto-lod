/**
 * Returns a function that yields to the event loop when the current slice of main-thread
 * work has taken more than a few milliseconds (and throws if `signal` was aborted).
 * @internal
 */
export function createSlicer(signal: AbortSignal | undefined): () => Promise<void> {
  let sliceStart = performance.now();
  return async () => {
    if (performance.now() - sliceStart <= 8) return;
    await yieldToEventLoop();
    signal?.throwIfAborted();
    sliceStart = performance.now();
  };
}

/**
 * Resolves in a new macrotask, after other tasks (input, rendering) have had a chance to run.
 * Uses MessageChannel when available (setTimeout is clamped / throttled in background tabs).
 * @internal
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}
