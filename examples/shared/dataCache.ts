// A tiny IndexedDB key-value store for exported LoD / HLOD data (see exportLod / exportHlod).

const DB_NAME = 'three-auto-lod-examples';
const STORE = 'data';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
  });
}

async function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest,
): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = action(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
  } finally {
    db.close();
  }
}

export function loadData(key: string): Promise<ArrayBuffer | undefined> {
  return run<ArrayBuffer | undefined>('readonly', (store) => store.get(key));
}

export async function saveData(key: string, data: ArrayBuffer): Promise<void> {
  await run('readwrite', (store) => store.put(data, key));
}

export async function clearData(): Promise<void> {
  await run('readwrite', (store) => store.clear());
}
