import type { RawPhotoPayload, ServicePackage } from '../types';
import {
  CloudOrderSyncError,
  createPhotoboothOrder,
  generateOrderCode,
  OrderIdConflictError,
  saveOrderGDriveMeta,
} from './firestoreService';

/**
 * Booth-side safety net: every cloud order is backed up to this iPad (IndexedDB) BEFORE it is
 * sent to Firestore, and only removed once Firestore confirms. If Wi-Fi drops, the page is
 * reset, or the guest walks away, the photos stay here and are re-sent automatically.
 */
export interface PendingOrderRecord {
  orderId: string;
  orderCode: string;
  pkg: ServicePackage;
  frameId: string;
  wantsPrint: boolean;
  doodleNotes: string;
  totalAmount: number;
  fullPngDataUrl: string;
  previewThumbUrl: string;
  rawPhotos: RawPhotoPayload[];
  capturedAt: string;
  attempts: number;
  lastAttemptAt?: string;
  lastError?: string;
  /** Set when the server refused the order (rules/permission): auto-retry stops, staff must check. */
  needsAttention?: boolean;
  gdriveFolderId?: string;
  gdriveFolderUrl?: string;
  gdriveFileCount?: number;
}

export type PendingOrderSummary = Omit<
  PendingOrderRecord,
  'fullPngDataUrl' | 'rawPhotos' | 'pkg'
> & { packageName: string; rawPhotoCount: number };

const DB_NAME = 'whoops_pending_orders_db';
const STORE = 'pendingOrders';
const CHANGE_EVENT = 'whoops-pending-orders-changed';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB tidak tersedia di browser ini.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'orderId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function runTx<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> {
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      let result: T | undefined;
      if (req) req.onsuccess = () => (result = req.result);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function notifyChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

let persistRequested = false;
function requestPersistentStorage() {
  if (persistRequested) return;
  persistRequested = true;
  try {
    void navigator.storage?.persist?.();
  } catch {
    // Best effort only
  }
}

export async function savePendingOrder(record: PendingOrderRecord): Promise<void> {
  requestPersistentStorage();
  await runTx('readwrite', (store) => store.put(record));
  notifyChanged();
}

export async function getPendingOrder(orderId: string): Promise<PendingOrderRecord | null> {
  const rec = await runTx<PendingOrderRecord>('readonly', (store) => store.get(orderId));
  return rec || null;
}

export async function listPendingOrders(): Promise<PendingOrderRecord[]> {
  const all = await runTx<PendingOrderRecord[]>('readonly', (store) => store.getAll());
  return (all || []).sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
}

export async function listPendingOrderSummaries(): Promise<PendingOrderSummary[]> {
  const all = await listPendingOrders();
  return all.map(({ fullPngDataUrl: _full, rawPhotos, pkg, ...rest }) => ({
    ...rest,
    packageName: pkg?.name || '-',
    rawPhotoCount: rawPhotos?.length || 0,
  }));
}

/** Merges `patch` into an existing record (atomically). Returns false when the record no longer exists. */
export async function patchPendingOrder(
  orderId: string,
  patch: Partial<PendingOrderRecord>
): Promise<boolean> {
  const db = await openDb();
  let found = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const getReq = store.get(orderId);
      getReq.onsuccess = () => {
        const existing = getReq.result as PendingOrderRecord | undefined;
        if (!existing) return;
        found = true;
        store.put({ ...existing, ...patch, orderId });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  if (found) notifyChanged();
  return found;
}

export async function deletePendingOrder(orderId: string): Promise<void> {
  await runTx('readwrite', (store) => store.delete(orderId));
  notifyChanged();
}

export function subscribePendingOrders(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}

// ---------- Delivery (shared by the checkout button and the background sweeper) ----------

const locks = new Map<string, Promise<unknown>>();

/** Serializes work per orderId so the checkout retry and the background sweep never collide. */
export function withPendingOrderLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(orderId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(orderId, next);
  void next
    .catch(() => {})
    .finally(() => {
      if (locks.get(orderId) === next) locks.delete(orderId);
    });
  return next;
}

export function isPendingOrderLocked(orderId: string): boolean {
  return locks.has(orderId);
}

export function newBoothOrderId(): string {
  return `ord-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function newBoothOrderCode(): string {
  return generateOrderCode();
}

function describeError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message.slice(0, 300);
  return String(err).slice(0, 300);
}

/**
 * Sends one order to Firestore. If its id already belongs to a different order on the server,
 * re-files it under a fresh id/code (reported through `onMoved`) and sends again.
 */
async function sendOrderRecord(
  rec: PendingOrderRecord,
  onProgress: ((stage: string) => void) | undefined,
  onMoved?: (moved: PendingOrderRecord, old: PendingOrderRecord) => Promise<void>
): Promise<PendingOrderRecord> {
  const send = (r: PendingOrderRecord) =>
    createPhotoboothOrder({
      orderId: r.orderId,
      orderCode: r.orderCode,
      pkg: r.pkg,
      frameId: r.frameId,
      wantsPrint: r.wantsPrint,
      doodleNotes: r.doodleNotes,
      totalAmount: r.totalAmount,
      fullPngDataUrl: r.fullPngDataUrl,
      previewThumbUrl: r.previewThumbUrl,
      rawPhotos: r.rawPhotos,
      onProgress,
    });

  try {
    await send(rec);
    return rec;
  } catch (err) {
    if (!(err instanceof OrderIdConflictError)) throw err;
    const moved: PendingOrderRecord = {
      ...rec,
      orderId: newBoothOrderId(),
      orderCode: newBoothOrderCode(),
    };
    await onMoved?.(moved, rec);
    await send(moved);
    return moved;
  }
}

/** Fallback when the iPad backup itself could not be written (e.g. private browsing). */
export async function sendOrderWithoutBackup(
  rec: PendingOrderRecord,
  onProgress?: (stage: string) => void
): Promise<DeliveredOrderRef> {
  const sent = await sendOrderRecord(rec, onProgress);
  return { orderId: sent.orderId, orderCode: sent.orderCode };
}

/**
 * Sends one backed-up order to Firestore (resuming partial uploads), links its Google Drive
 * folder if known, then removes the backup. Returns the id/code that ended up in Firestore
 * (they change only when the old id collided with a different order), or null when the
 * backup was already delivered by someone else.
 */
export interface DeliveredOrderRef {
  orderId: string;
  orderCode: string;
}

export async function deliverPendingOrder(
  orderId: string,
  onProgress?: (stage: string) => void
): Promise<DeliveredOrderRef | null> {
  return withPendingOrderLock(orderId, async () => {
    let rec = await getPendingOrder(orderId);
    if (!rec) return null; // already delivered elsewhere

    await patchPendingOrder(rec.orderId, {
      attempts: rec.attempts + 1,
      lastAttemptAt: new Date().toISOString(),
    });

    try {
      rec = await sendOrderRecord(rec, onProgress, async (moved, old) => {
        await savePendingOrder(moved);
        await deletePendingOrder(old.orderId);
        rec = moved;
      });
    } catch (err) {
      const isPermission = err instanceof CloudOrderSyncError && err.kind === 'permission';
      await patchPendingOrder(rec.orderId, {
        lastError: describeError(err),
        needsAttention: isPermission || undefined,
      }).catch(() => false);
      throw err;
    }

    // Latest copy may carry a GDrive folder attached while we were uploading.
    const latest = (await getPendingOrder(rec.orderId)) || rec;
    if (latest.gdriveFolderId && latest.gdriveFolderUrl) {
      const hasFiles = typeof latest.gdriveFileCount === 'number' && latest.gdriveFileCount > 0;
      await saveOrderGDriveMeta(
        rec.orderId,
        {
          folderId: latest.gdriveFolderId,
          folderUrl: latest.gdriveFolderUrl,
          fileCount: latest.gdriveFileCount || 0,
        },
        { kind: 'original', docId: hasFiles ? 'gdrive_meta' : 'gdrive_pending' }
      ).catch(() => {});
    }

    await deletePendingOrder(rec.orderId);
    return { orderId: rec.orderId, orderCode: rec.orderCode };
  });
}

const BASE_RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;

function isDueForRetry(rec: PendingOrderRecord, now: number): boolean {
  if (rec.needsAttention) return false;
  if (!rec.lastAttemptAt) return true;
  const wait = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.max(0, rec.attempts - 1));
  return now - Date.parse(rec.lastAttemptAt) >= wait;
}

/**
 * Re-sends every backed-up order that is due. `skipOrderId` is the order the guest is
 * still looking at on the checkout screen (they can retry it themselves).
 */
export async function sweepPendingOrders(options: {
  skipOrderId?: string | null;
  ignoreBackoff?: boolean;
}): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const now = Date.now();
  const records = await listPendingOrders();
  for (const rec of records) {
    if (rec.orderId === options.skipOrderId) continue;
    if (isPendingOrderLocked(rec.orderId)) continue;
    if (!options.ignoreBackoff && !isDueForRetry(rec, now)) continue;
    try {
      await deliverPendingOrder(rec.orderId);
    } catch (err) {
      console.warn(`Pending order ${rec.orderCode} still not delivered:`, err);
      if (err instanceof CloudOrderSyncError && err.kind === 'offline') return;
    }
  }
}
