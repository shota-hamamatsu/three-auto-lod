// Worker entry point. Created by `createSimplifyWorker()`; do not import from the main thread.
import { handleSimplifyRequest } from './handleSimplifyRequest.js';
import { UNREADABLE_REQUEST_ID, type SimplifyRequest, type SimplifyResponse } from './protocol.js';

interface WorkerScope {
  onmessage: ((event: MessageEvent<SimplifyRequest>) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: unknown, transfer: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  void handleSimplifyRequest(event.data).then(({ response, transfer }) => {
    scope.postMessage(response, transfer);
  });
};

// A request that cannot be deserialized would otherwise never get a response.
scope.onmessageerror = () => {
  const response: SimplifyResponse = {
    id: UNREADABLE_REQUEST_ID,
    ok: false,
    error: 'The simplify worker could not read a request.',
  };
  scope.postMessage(response, []);
};
