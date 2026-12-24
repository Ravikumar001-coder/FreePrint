// The current PDF is kept in IndexedDB so a reload doesn't lose it. It is stored with its owner
// (a user id, or this tab's guest session) and handed back only to that owner: the browser is
// shared by whoever uses it next, and an earlier version restored the last PDF for everyone.

const DB_NAME = "pdf-imposer-db";
const STORE = "pdfs";
const KEY = "currentPdf";

interface StoredPdf {
  owner: string;
  bytes: ArrayBuffer;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDB();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction([STORE], mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const isStoredPdf = (v: unknown): v is StoredPdf =>
  !!v && typeof v === "object" && typeof (v as StoredPdf).owner === "string" && (v as StoredPdf).bytes instanceof ArrayBuffer;

/** The stored PDF if it belongs to `owner`. Anything else stored (another owner's, or an old unowned copy) is deleted. */
export async function getPDFFromDB(owner: string): Promise<ArrayBuffer | null> {
  const value = await withStore<unknown>("readonly", store => store.get(KEY));
  if (value === undefined) return null;
  if (isStoredPdf(value) && value.owner === owner) return value.bytes;
  await clearPDFFromDB();
  return null;
}

export async function savePDFToDB(bytes: ArrayBuffer, owner: string): Promise<void> {
  await withStore("readwrite", store => { store.put({ owner, bytes } satisfies StoredPdf, KEY); });
}

export async function clearPDFFromDB(): Promise<void> {
  await withStore("readwrite", store => { store.delete(KEY); });
}

/** Hands a PDF from one owner to another (a guest who logs in keeps the file they were working on). */
export async function transferPDFInDB(from: string, to: string): Promise<void> {
  const value = await withStore<unknown>("readonly", store => store.get(KEY));
  if (isStoredPdf(value) && value.owner === from) await savePDFToDB(value.bytes, to);
}
