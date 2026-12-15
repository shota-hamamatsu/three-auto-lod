import { handleSimplifyRequest } from '../../src/worker/handleSimplifyRequest.js';
import { UNREADABLE_REQUEST_ID, type SimplifyRequest } from '../../src/worker/protocol.js';
import type { WorkerLike } from '../../src/worker/SimplifyWorkerPool.js';

/**
 * In-process stand-in for the simplification worker (Node has no Web Worker).
 * Messages go through `structuredClone` with transfer, so transferred buffers are
 * detached (and MessagePorts moved) exactly like with a real worker.
 */
export class FakeWorker implements WorkerLike {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  terminated = false;
  received = 0;
  /** Kinds of the requests received, in order. */
  kinds: SimplifyRequest['kind'][] = [];
  /** When set, the next message triggers `onerror` instead of a response. */
  crashNext = false;
  /** When set, the next request cannot be read in the worker (like its `messageerror`). */
  unreadableRequestNext = false;
  /** When set, the next response cannot be read on the main thread (`messageerror` there). */
  unreadableResponseNext = false;
  /** Ports this worker owns; closed on terminate like a real worker would. */
  private readonly ports: MessagePort[] = [];

  constructor() {
    FakeWorker.instances.push(this);
  }

  static reset(): void {
    FakeWorker.instances = [];
  }

  postMessage(message: unknown, transfer: Transferable[]): void {
    const request = structuredClone(message, { transfer }) as SimplifyRequest;
    this.received++;
    this.kinds.push(request.kind);
    if (request.kind === 'simplifyFromPort') this.ports.push(request.port);
    if (request.kind === 'prepareAndSimplify') this.ports.push(...request.shareWith);
    setTimeout(() => {
      if (this.terminated) return;
      if (this.crashNext) {
        this.crashNext = false;
        this.onerror?.({ message: 'boom' } as ErrorEvent);
        return;
      }
      if (this.unreadableRequestNext) {
        this.unreadableRequestNext = false;
        const data = { id: UNREADABLE_REQUEST_ID, ok: false, error: 'unreadable request' };
        this.onmessage?.({ data } as MessageEvent);
        return;
      }
      if (this.unreadableResponseNext) {
        this.unreadableResponseNext = false;
        this.onmessageerror?.({} as MessageEvent);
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
    for (const port of this.ports) port.close();
  }
}
