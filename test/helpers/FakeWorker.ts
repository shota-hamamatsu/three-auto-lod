import { handleSimplifyRequest } from '../../src/worker/handleSimplifyRequest.js';
import type { SimplifyRequest } from '../../src/worker/protocol.js';
import type { WorkerLike } from '../../src/worker/SimplifyWorkerPool.js';

/**
 * In-process stand-in for the simplification worker (Node has no Web Worker).
 * Messages go through `structuredClone` with transfer, so transferred buffers are
 * detached exactly like with a real worker.
 */
export class FakeWorker implements WorkerLike {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;
  received = 0;
  /** When set, the next message triggers `onerror` instead of a response. */
  crashNext = false;

  constructor() {
    FakeWorker.instances.push(this);
  }

  static reset(): void {
    FakeWorker.instances = [];
  }

  postMessage(message: unknown, transfer: Transferable[]): void {
    const request = structuredClone(message, { transfer }) as SimplifyRequest;
    this.received++;
    setTimeout(() => {
      if (this.terminated) return;
      if (this.crashNext) {
        this.crashNext = false;
        this.onerror?.({ message: 'boom' } as ErrorEvent);
        return;
      }
      void handleSimplifyRequest(request).then(({ response, transfer: out }) => {
        if (this.terminated) return;
        const data: unknown = structuredClone(response, { transfer: out });
        this.onmessage?.({ data } as MessageEvent);
      });
    }, 0);
  }

  terminate(): void {
    this.terminated = true;
  }
}
