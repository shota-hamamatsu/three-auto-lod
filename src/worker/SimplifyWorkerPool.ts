import {
  transferablesOf,
  type CoreSimplifyOptions,
  type RawLevel,
  type SimplifyInput,
} from '../simplify/simplifyCore.js';
import type { SimplifyRequest, SimplifyResponse } from './protocol.js';

/** The subset of the `Worker` API used by the pool (allows fakes in tests). */
export interface WorkerLike {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
}

export interface SimplifyWorkerPoolOptions {
  /**
   * Maximum number of workers. Workers are created lazily.
   * @default min(4, hardwareConcurrency - 1), at least 1
   */
  size?: number;
  /**
   * Creates one worker. Override when the bundler needs a custom worker setup.
   * @default createSimplifyWorker
   */
  createWorker?: () => WorkerLike;
}

interface Task {
  request: SimplifyRequest;
  resolve: (levels: RawLevel[]) => void;
  reject: (error: Error) => void;
}

interface Slot {
  worker: WorkerLike;
  task: Task | null;
}

/**
 * Creates the default simplification worker (ES module worker).
 * The `new Worker(new URL(...), ...)` form is understood by Vite, webpack 5 and Rollup plugins.
 */
export function createSimplifyWorker(): Worker {
  return new Worker(new URL('./simplify.worker.js', import.meta.url), {
    type: 'module',
    name: 'three-auto-lod-simplify',
  });
}

function defaultPoolSize(): number {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(1, Math.min(4, cores - 1));
}

/**
 * Runs mesh simplification in a pool of Web Workers so that the main thread stays responsive.
 * Requests are queued and dispatched to idle workers; input buffers are transferred, not copied.
 */
export class SimplifyWorkerPool {
  readonly size: number;
  private readonly createWorker: () => WorkerLike;
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private nextId = 1;
  private disposed = false;

  constructor(options: SimplifyWorkerPoolOptions = {}) {
    this.size = Math.max(1, options.size ?? defaultPoolSize());
    this.createWorker = options.createWorker ?? createSimplifyWorker;
  }

  /**
   * Simplifies `input` once per ratio in a worker.
   * The typed arrays of `input` are transferred and become unusable on the calling side.
   */
  simplify(
    input: SimplifyInput,
    ratios: readonly number[],
    options: CoreSimplifyOptions = {},
  ): Promise<RawLevel[]> {
    if (this.disposed) return Promise.reject(new Error('SimplifyWorkerPool is disposed.'));
    return new Promise<RawLevel[]>((resolve, reject) => {
      const request: SimplifyRequest = {
        id: this.nextId++,
        input: {
          indices: input.indices,
          positions: input.positions,
          attributes: input.attributes,
          attributeStride: input.attributeStride,
          attributeWeights: [...input.attributeWeights],
          vertexLock: input.vertexLock,
          ranges: input.ranges.map(({ start, count }) => ({ start, count })),
        },
        ratios: [...ratios],
        options: {
          ...(options.maxError !== undefined && { maxError: options.maxError }),
          ...(options.lockBorder !== undefined && { lockBorder: options.lockBorder }),
          ...(options.prune !== undefined && { prune: options.prune }),
        },
      };
      this.queue.push({ request, resolve, reject });
      this.dispatch();
    });
  }

  /** Number of requests waiting for a worker. */
  get pending(): number {
    return this.queue.length;
  }

  /** Terminates all workers and rejects queued and running requests. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const error = new Error('SimplifyWorkerPool was disposed.');
    for (const task of this.queue.splice(0)) task.reject(error);
    for (const slot of this.slots.splice(0)) {
      slot.task?.reject(error);
      slot.worker.terminate();
    }
  }

  private dispatch(): void {
    while (this.queue.length > 0) {
      const slot = this.idleSlot();
      if (!slot) return;
      const task = this.queue.shift() as Task;
      slot.task = task;
      slot.worker.postMessage(task.request, transferablesOf(task.request.input));
    }
  }

  private idleSlot(): Slot | null {
    const idle = this.slots.find((s) => s.task === null);
    if (idle) return idle;
    if (this.slots.length >= this.size) return null;
    const slot: Slot = { worker: this.createWorker(), task: null };
    slot.worker.onmessage = (event: MessageEvent) => {
      this.onResponse(slot, event.data as SimplifyResponse);
    };
    slot.worker.onerror = (event: ErrorEvent) => {
      this.onWorkerError(slot, event);
    };
    this.slots.push(slot);
    return slot;
  }

  private onResponse(slot: Slot, response: SimplifyResponse): void {
    const task = slot.task;
    slot.task = null;
    if (task && task.request.id === response.id) {
      if (response.ok) task.resolve(response.levels);
      else task.reject(new Error(response.error));
    }
    this.dispatch();
  }

  private onWorkerError(slot: Slot, event: ErrorEvent): void {
    // A crashed worker may be in an undefined state: drop it, a new one is created on demand.
    slot.task?.reject(new Error(`Simplify worker failed: ${event.message || 'unknown error'}`));
    slot.task = null;
    slot.worker.terminate();
    this.slots.splice(this.slots.indexOf(slot), 1);
    this.dispatch();
  }
}
