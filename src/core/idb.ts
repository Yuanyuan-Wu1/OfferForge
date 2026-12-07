const memory = new Map<string, unknown>();
let database: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("offerforge", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("kv");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => {
    database = undefined;
    throw error;
  });
}

async function operate<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("kv", mode);
    const request = action(transaction.objectStore("kv"));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? request.error);
  });
}

export async function idbGet<T = unknown>(key: string): Promise<T | undefined> {
  if (typeof indexedDB === "undefined") return structuredClone(memory.get(key)) as T | undefined;
  return operate("readonly", store => store.get(key));
}

export async function idbSet<T>(key: string, value: T): Promise<void> {
  if (typeof indexedDB === "undefined") memory.set(key, structuredClone(value));
  else await operate("readwrite", store => store.put(value, key));
}

export async function idbDel(key: string): Promise<void> {
  if (typeof indexedDB === "undefined") memory.delete(key);
  else await operate("readwrite", store => store.delete(key));
}

export async function idbClear(): Promise<void> {
  if (typeof indexedDB === "undefined") memory.clear();
  else await operate("readwrite", store => store.clear());
}

/** Read and update a key within the same transaction, including across browser tabs. */
export async function idbUpdate<T>(key: string, update: (current: T | undefined) => T): Promise<void> {
  if (typeof indexedDB === "undefined") {
    memory.set(key, structuredClone(update(structuredClone(memory.get(key)) as T | undefined)));
    return;
  }
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("kv", "readwrite");
    const store = transaction.objectStore("kv");
    const request = store.get(key);
    request.onsuccess = () => {
      try { store.put(update(request.result as T | undefined), key); }
      catch (error) { reject(error); transaction.abort(); }
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? request.error);
  });
}
