// Worker entry point. Created by `createSimplifyWorker()`; do not import from the main thread.
import { handleSimplifyRequest } from './handleSimplifyRequest.js';
import type { SimplifyRequest } from './protocol.js';

interface WorkerScope {
  onmessage: ((event: MessageEvent<SimplifyRequest>) => void) | null;
  postMessage(message: unknown, transfer: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  void handleSimplifyRequest(event.data).then(({ response, transfer }) => {
    scope.postMessage(response, transfer);
  });
};
