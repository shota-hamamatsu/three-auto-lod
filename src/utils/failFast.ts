// Cancelling the other jobs of a build when one fails.

/** The signal for the jobs of one build, and how to cancel them all. @internal */
export interface FailFast {
  /** Aborted when the caller's signal is, or when a job fails (with that job's error). */
  readonly signal: AbortSignal;
  /** Cancels the other jobs (the first failure wins). Can be passed as a callback. */
  readonly fail: (error: unknown) => void;
  /** Stops following the caller's signal. */
  readonly done: () => void;
}

/**
 * Jobs submitted with `signal` are cancelled when `parent` aborts, or when one of them fails
 * (so the pool does not keep simplifying for a build that has already failed).
 * @internal
 */
export function failFast(parent: AbortSignal | undefined): FailFast {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(parent?.reason);
  if (parent?.aborted) onAbort();
  else parent?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    fail: (error) => {
      if (!controller.signal.aborted) controller.abort(error);
    },
    done: () => parent?.removeEventListener('abort', onAbort),
  };
}
