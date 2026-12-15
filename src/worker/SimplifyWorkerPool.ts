import type { PrepareOptions, RawGeometry } from '../simplify/prepareCore.js';
import type { CoreSimplifyOptions, RawLevel } from '../simplify/simplifyCore.js';
import type { MergeInput } from '../simplify/mergeCore.js';
import type { EncodedArray } from '../io/decodeCore.js';
import type { TypedArray } from '../simplify/prepareCore.js';
import type {
  BorderPositionsRequest,
  DecodeArraysRequest,
  MergeAndSimplifyRequest,
  MergedProxy,
  PrepareAndSimplifyRequest,
  PreparedLevels,
  SimplifyFromPortRequest,
  SimplifyResponse,
} from './protocol.js';
import { UNREADABLE_REQUEST_ID } from './protocol.js';

type RequestBody =
  | Omit<PrepareAndSimplifyRequest, 'id'>
  | Omit<SimplifyFromPortRequest, 'id'>
  | Omit<MergeAndSimplifyRequest, 'id'>
  | Omit<BorderPositionsRequest, 'id'>
  | Omit<DecodeArraysRequest, 'id'>;

/** The subset of the `Worker` API used by the pool (allows fakes in tests). */
export interface WorkerLike {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  /** Set when present: a response that cannot be deserialized fails its job. */
  onmessageerror?: ((event: MessageEvent) => void) | null;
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
  /**
   * Geometries with at least this many triangles have their levels simplified by several
   * workers in parallel (as many as are idle when the geometry is dispatched, up to one
   * per level). Smaller geometries use a single worker, leaving the others to other
   * geometries. `Infinity` disables level parallelism.
   * @default 100000
   */
  parallelLevelsMinTriangles?: number;
}

/** What one worker does for a job. */
interface PartSpec {
  body: RequestBody;
  transfer: Transferable[];
}

/** A unit of work submitted by the caller; split into parts when dispatched. */
interface Job {
  /** Number of workers the job would like to use. */
  desiredWorkers: number;
  /** Splits the job for `workers` workers (1 <= workers <= desiredWorkers). */
  split(workers: number): PartSpec[];
  /** Combines the results of all parts (same order as `split`). */
  assemble(results: unknown[]): unknown;
  /** Called when the job is given to workers (it leaves the queue). */
  onStart?: () => void;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  parts: Part[];
  remaining: number;
  settled: boolean;
}

interface Part {
  id: number;
  job: Job;
  slot: Slot | null;
  result: unknown;
}

interface Slot {
  worker: WorkerLike;
  part: Part | null;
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
 * Create one and pass it as `pool` to the builders and importers to share the workers; the
 * methods that submit jobs are internal.
 *
 * Jobs are queued in FIFO order. When a job is dispatched it takes as many idle workers as it
 * can use (it never waits for busy ones, so jobs cannot deadlock each other). A large
 * geometry is prepared by one worker, which then hands the prepared arrays directly to the
 * other workers of the job through `MessageChannel`s; each worker simplifies some levels.
 */
export class SimplifyWorkerPool {
  readonly size: number;
  readonly parallelLevelsMinTriangles: number;
  private readonly createWorker: () => WorkerLike;
  private readonly slots: Slot[] = [];
  private readonly queue: Job[] = [];
  private nextId = 1;
  private disposed = false;

  constructor(options: SimplifyWorkerPoolOptions = {}) {
    this.size = Math.max(1, options.size ?? defaultPoolSize());
    this.createWorker = options.createWorker ?? createSimplifyWorker;
    this.parallelLevelsMinTriangles = options.parallelLevelsMinTriangles ?? 100_000;
  }

  /**
   * Prepares (decodes, welds) and simplifies a raw geometry in workers, once per ratio.
   * Large geometries (see `parallelLevelsMinTriangles`) are simplified by several workers.
   * Buffers listed in `transfer` are moved to the worker; everything else is cloned.
   * Use `toRawGeometry(geometry, { forTransfer: true })` to build both arguments.
   *
   * When `signal` is aborted, the job is removed from the queue (or its workers are
   * terminated if it is running) and the promise rejects with `signal.reason`.
   * @internal Used by `buildLodAsync`; may change without notice.
   */
  prepareAndSimplify(
    geometry: RawGeometry,
    ratios: readonly number[],
    options: CoreSimplifyOptions & PrepareOptions = {},
    transfer: readonly ArrayBuffer[] = [],
    signal?: AbortSignal,
  ): Promise<PreparedLevels> {
    const coreOptions = pickOptions(options);
    const prepareOptions = pickPrepareOptions(options);
    const parallel = estimateTriangles(geometry) >= this.parallelLevelsMinTriangles;
    // Ratio indices handled by each worker; filled in by split().
    let groups: number[][] = [];

    return this.submit<PreparedLevels>(
      {
        desiredWorkers: parallel ? Math.max(1, Math.min(ratios.length, this.size)) : 1,
        split: (workers) => {
          groups = distribute(ratios.length, workers);
          const channels = groups.slice(1).map(() => new MessageChannel());
          const preparer: PartSpec = {
            body: {
              kind: 'prepareAndSimplify',
              geometry,
              ratios: (groups[0] ?? []).map((i) => ratios[i] as number),
              options: prepareOptions,
              shareWith: channels.map((c) => c.port1),
            },
            transfer: [...transfer, ...channels.map((c) => c.port1)],
          };
          const helpers = channels.map((channel, h): PartSpec => ({
            body: {
              kind: 'simplifyFromPort',
              port: channel.port2,
              ratios: (groups[h + 1] ?? []).map((i) => ratios[i] as number),
              options: coreOptions,
            },
            transfer: [channel.port2],
          }));
          return [preparer, ...helpers];
        },
        assemble: (results) => {
          const prepared = results[0] as PreparedLevels;
          const levels = new Array<RawLevel>(ratios.length);
          groups.forEach((indices, part) => {
            const partLevels = part === 0 ? prepared.levels : (results[part] as RawLevel[]);
            indices.forEach((ratioIndex, k) => {
              levels[ratioIndex] = partLevels[k] as RawLevel;
            });
          });
          return { ...prepared, levels };
        },
      },
      signal,
    );
  }

  /**
   * Merges meshes (see `mergeArrays`) and simplifies the result once towards `ratio`,
   * compacting its vertices (HLOD proxies), all in one worker. Buffers in `transfer` are
   * moved to the worker; everything else is cloned.
   * @internal Used by `buildHlod`; may change without notice.
   */
  mergeAndSimplify(
    job: { geometries: RawGeometry[]; inputs: MergeInput[]; transfer: readonly ArrayBuffer[] },
    ratio: number,
    options: CoreSimplifyOptions &
      PrepareOptions & { bake?: boolean; atlas?: boolean; quantize?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<MergedProxy> {
    const body: RequestBody = {
      kind: 'mergeAndSimplify',
      geometries: job.geometries,
      inputs: job.inputs,
      bake: options.bake ?? false,
      atlas: options.atlas ?? false,
      ratio,
      options: {
        ...pickPrepareOptions(options),
        ...(options.lockPositions && { lockPositions: options.lockPositions }),
      },
      quantize: options.quantize ?? false,
    };
    return this.submitOne<MergedProxy>(body, [...job.transfer], signal);
  }

  /**
   * Positions on the open border of a geometry (see `borderPositions`), in its local space.
   * @internal Used by `buildHlod`; may change without notice.
   */
  borderPositions(
    geometry: RawGeometry,
    transfer: readonly ArrayBuffer[] = [],
    signal?: AbortSignal,
  ): Promise<Float32Array> {
    return this.submitOne<Float32Array>({ kind: 'borders', geometry }, [...transfer], signal);
  }

  /**
   * Decodes arrays of saved data (see `decodeArrays`) in one worker. `data` is transferred
   * (it becomes unusable on the calling side). `onStart` is called when a worker takes the
   * job (until then, aborting `signal` just removes it from the queue).
   * @internal
   */
  decodeArrays(
    data: ArrayBuffer,
    arrays: EncodedArray[],
    signal?: AbortSignal,
    onStart?: () => void,
  ): Promise<TypedArray[]> {
    return this.submitOne<TypedArray[]>({ kind: 'decode', data, arrays }, [data], signal, onStart);
  }

  /** Number of jobs waiting for a worker. */
  get pending(): number {
    return this.queue.length;
  }

  /** Number of workers running a job. @internal */
  get busyWorkers(): number {
    return this.slots.filter((s) => s.part !== null).length;
  }

  /** Number of workers currently alive. */
  get workerCount(): number {
    return this.slots.length;
  }

  /** Terminates all workers and rejects queued and running jobs. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const error = new Error('SimplifyWorkerPool was disposed.');
    const jobs = new Set<Job>(this.queue.splice(0));
    for (const slot of this.slots.splice(0)) {
      if (slot.part) jobs.add(slot.part.job);
      slot.worker.terminate();
    }
    for (const job of jobs) {
      if (!job.settled) {
        job.settled = true;
        job.reject(error);
      }
    }
  }

  private submit<T>(
    spec: Pick<Job, 'desiredWorkers' | 'split' | 'assemble' | 'onStart'>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('SimplifyWorkerPool is disposed.'));
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        this.cancel(job, abortReason(signal as AbortSignal));
      };
      const done = (): void => signal?.removeEventListener('abort', onAbort);
      const job: Job = {
        ...spec,
        resolve: (result) => {
          done();
          resolve(result as T);
        },
        reject: (error) => {
          done();
          reject(error);
        },
        parts: [],
        remaining: 0,
        settled: false,
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(job);
      this.dispatch();
    });
  }

  /** Submits a job for one worker. */
  private submitOne<T>(
    body: RequestBody,
    transfer: Transferable[],
    signal: AbortSignal | undefined,
    onStart?: () => void,
  ): Promise<T> {
    return this.submit<T>(
      {
        desiredWorkers: 1,
        split: () => [{ body, transfer }],
        assemble: (results) => results[0],
        ...(onStart && { onStart }),
      },
      signal,
    );
  }

  /** Rejects a queued or running job; running parts' workers are terminated. */
  private cancel(job: Job, reason: Error): void {
    if (job.settled) return;
    const queued = this.queue.indexOf(job);
    if (queued !== -1) {
      this.queue.splice(queued, 1);
      job.settled = true;
      job.reject(reason);
      return;
    }
    this.failJob(job, reason);
    this.dispatch();
  }

  private dispatch(): void {
    while (this.queue.length > 0 && !this.disposed) {
      const available =
        this.slots.filter((s) => s.part === null).length + (this.size - this.slots.length);
      if (available === 0) return;
      const job = this.queue.shift() as Job;
      let specs: PartSpec[];
      try {
        specs = job.split(Math.max(1, Math.min(job.desiredWorkers, available)));
      } catch (error) {
        // E.g. no `MessageChannel`: the job fails instead of staying unsettled.
        job.settled = true;
        job.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      job.remaining = specs.length;
      for (const spec of specs) {
        const slot = this.idleSlot() as Slot;
        const part: Part = { id: this.nextId++, job, slot, result: undefined };
        job.parts.push(part);
        slot.part = part;
        slot.worker.postMessage({ ...spec.body, id: part.id }, spec.transfer);
      }
      job.onStart?.();
    }
  }

  private idleSlot(): Slot | null {
    const idle = this.slots.find((s) => s.part === null);
    if (idle) return idle;
    if (this.slots.length >= this.size) return null;
    const slot: Slot = { worker: this.createWorker(), part: null };
    slot.worker.onmessage = (event: MessageEvent) => {
      this.onResponse(slot, event.data as SimplifyResponse);
    };
    slot.worker.onerror = (event: ErrorEvent) => {
      this.onWorkerError(slot, event);
    };
    slot.worker.onmessageerror = () => {
      this.onResponse(slot, {
        id: slot.part?.id ?? -1,
        ok: false,
        error: 'Could not read a simplify worker response.',
      });
    };
    this.slots.push(slot);
    return slot;
  }

  private onResponse(slot: Slot, response: SimplifyResponse): void {
    const part = slot.part;
    if (!part) return;
    if (response.id !== part.id && !(response.id === UNREADABLE_REQUEST_ID && !response.ok)) return;
    slot.part = null;
    part.slot = null;
    const job = part.job;
    if (!response.ok) {
      this.failJob(job, new Error(response.error));
      this.dispatchLater();
      return;
    } else if (!job.settled) {
      part.result = response.result;
      if (--job.remaining === 0) {
        job.settled = true;
        try {
          job.resolve(job.assemble(job.parts.map((p) => p.result)));
        } catch (error) {
          job.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }
    this.dispatch();
  }

  private onWorkerError(slot: Slot, event: ErrorEvent): void {
    // A crashed worker may be in an undefined state: drop it, a new one is created on demand.
    this.removeSlot(slot);
    const part = slot.part;
    slot.part = null;
    if (part) {
      part.slot = null;
      this.failJob(
        part.job,
        new Error(`Simplify worker failed: ${event.message || 'unknown error'}`),
      );
    }
    this.dispatchLater();
  }

  /**
   * Dispatches after the current task: after a failure, so that the builder can cancel the
   * other jobs of the failed build (from its rejection handlers) before they are started.
   */
  private dispatchLater(): void {
    setTimeout(() => this.dispatch(), 0);
  }

  /**
   * Rejects a job. Workers still running other parts of it are terminated: they may be
   * waiting for input from the failed part and would never become idle otherwise.
   */
  private failJob(job: Job, error: Error): void {
    if (job.settled) return;
    job.settled = true;
    job.reject(error);
    for (const part of job.parts) {
      const slot = part.slot;
      if (!slot) continue;
      part.slot = null;
      slot.part = null;
      this.removeSlot(slot);
    }
  }

  private removeSlot(slot: Slot): void {
    slot.worker.terminate();
    const index = this.slots.indexOf(slot);
    if (index !== -1) this.slots.splice(index, 1);
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' ? reason : 'Aborted');
}

/** Copies only the core options (drops unrelated properties such as build options). */
function pickOptions(options: CoreSimplifyOptions): CoreSimplifyOptions {
  return {
    ...(options.maxError !== undefined && { maxError: options.maxError }),
    ...(options.lockBorder !== undefined && { lockBorder: options.lockBorder }),
    ...(options.prune !== undefined && { prune: options.prune }),
  };
}

/** The core options and the attribute weights used when preparing a geometry. */
function pickPrepareOptions(
  options: CoreSimplifyOptions & PrepareOptions,
): CoreSimplifyOptions & Pick<PrepareOptions, 'normalWeight' | 'colorWeight'> {
  return {
    ...pickOptions(options),
    ...(options.normalWeight !== undefined && { normalWeight: options.normalWeight }),
    ...(options.colorWeight !== undefined && { colorWeight: options.colorWeight }),
  };
}

function estimateTriangles(geometry: RawGeometry): number {
  if (geometry.index) return Math.floor(geometry.index.length / 3);
  return Math.floor((geometry.attributes.position?.count ?? 0) / 3);
}

/**
 * Splits `count` ratio indices over `workers` groups round-robin. Group 0 (the worker that
 * also prepares the geometry) receives the smallest share.
 */
export function distribute(count: number, workers: number): number[][] {
  const groups: number[][] = Array.from({ length: workers }, () => []);
  for (let i = 0; i < count; i++) {
    // Fill groups 1..workers-1 first, group 0 last.
    const g = (i + 1) % workers;
    (groups[g] as number[]).push(i);
  }
  return groups;
}
