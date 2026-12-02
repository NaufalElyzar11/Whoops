import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CloudUpload, Download, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import {
  deletePendingOrder,
  deliverPendingOrder,
  getPendingOrder,
  listPendingOrderSummaries,
  subscribePendingOrders,
  sweepPendingOrders,
  type PendingOrderSummary,
} from '../../services/pendingOrderQueue';
import { buildZipBlob, triggerBlobDownload } from '../../utils/zipDownload';

const SWEEP_INTERVAL_MS = 45_000;

interface PendingOrderSyncOptions {
  enabled: boolean;
  /** Order the guest is still looking at on checkout; background sync leaves it alone. */
  getSkipOrderId: () => string | null;
  /** Called after each sweep so the booth can refresh a checkout screen whose order got delivered. */
  onAfterSweep?: () => void;
}

export function usePendingOrderSync({ enabled, getSkipOrderId, onAfterSweep }: PendingOrderSyncOptions) {
  const [pendingOrders, setPendingOrders] = useState<PendingOrderSummary[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const runningRef = useRef(false);
  const optsRef = useRef({ getSkipOrderId, onAfterSweep });
  optsRef.current = { getSkipOrderId, onAfterSweep };

  const refresh = useCallback(async () => {
    try {
      setPendingOrders(await listPendingOrderSummaries());
    } catch {
      setPendingOrders([]);
    }
  }, []);

  const sweep = useCallback(
    async (ignoreBackoff: boolean) => {
      if (!enabled || runningRef.current) return;
      runningRef.current = true;
      setSyncing(true);
      try {
        await sweepPendingOrders({
          skipOrderId: optsRef.current.getSkipOrderId(),
          ignoreBackoff,
        });
      } catch (err) {
        console.warn('Pending order sweep failed:', err);
      } finally {
        runningRef.current = false;
        setSyncing(false);
        await refresh();
        optsRef.current.onAfterSweep?.();
      }
    },
    [enabled, refresh]
  );

  useEffect(() => {
    void refresh();
    return subscribePendingOrders(() => void refresh());
  }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    const first = window.setTimeout(() => void sweep(false), 4000);
    const interval = window.setInterval(() => void sweep(false), SWEEP_INTERVAL_MS);
    const onOnline = () => void sweep(true);
    window.addEventListener('online', onOnline);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(interval);
      window.removeEventListener('online', onOnline);
    };
  }, [enabled, sweep]);

  const retryOne = useCallback(
    async (orderId: string) => {
      setBusyOrderId(orderId);
      try {
        await deliverPendingOrder(orderId);
      } catch (err) {
        console.warn('Manual re-send failed:', err);
      } finally {
        setBusyOrderId(null);
        await refresh();
      }
    },
    [refresh]
  );

  const downloadBackup = useCallback(async (orderId: string) => {
    const rec = await getPendingOrder(orderId);
    if (!rec) return;
    const ext = rec.fullPngDataUrl.startsWith('data:image/png') ? 'png' : 'jpg';
    const entries = [
      { filename: `WHOOPS-${rec.orderCode}-4R-300DPI.${ext}`, dataUrl: rec.fullPngDataUrl },
      ...rec.rawPhotos.map((r) => ({ filename: r.filename, dataUrl: r.dataUrl })),
    ];
    triggerBlobDownload(buildZipBlob(entries), `WHOOPS-${rec.orderCode}-CADANGAN.zip`);
  }, []);

  const removeOne = useCallback(
    async (orderId: string) => {
      await deletePendingOrder(orderId);
      await refresh();
    },
    [refresh]
  );

  return {
    pendingOrders,
    syncing,
    busyOrderId,
    retryAll: () => sweep(true),
    retryOne,
    downloadBackup,
    removeOne,
  };
}

interface PendingOrdersPanelProps {
  pendingOrders: PendingOrderSummary[];
  syncing: boolean;
  busyOrderId: string | null;
  isOnline: boolean;
  onRetryAll: () => void;
  onRetryOne: (orderId: string) => void;
  onDownloadBackup: (orderId: string) => void;
  onRemove: (orderId: string) => void;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Staff-facing notice on the booth welcome screen listing orders that are still only on this iPad. */
export function PendingOrdersPanel({
  pendingOrders,
  syncing,
  busyOrderId,
  isOnline,
  onRetryAll,
  onRetryOne,
  onDownloadBackup,
  onRemove,
}: PendingOrdersPanelProps) {
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  if (pendingOrders.length === 0) return null;

  return (
    <section
      role="status"
      className="max-w-5xl mx-auto mt-4 p-4 rounded-2xl bg-amber-50 border-2 border-[#3A231E] shadow-[3px_3px_0_#3A231E] text-left text-[#3A231E]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <CloudUpload className="w-5 h-5 text-[#6D1D3A] shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <div className="font-display font-bold text-sm">
              {pendingOrders.length} pesanan belum masuk ke kasir (tersimpan aman di iPad ini)
            </div>
            <p className="text-xs leading-snug mt-0.5">
              {isOnline
                ? 'Dikirim ulang otomatis di latar belakang. Untuk petugas: jangan hapus data browser iPad ini.'
                : 'Wi-Fi terputus. Akan dikirim otomatis begitu Wi-Fi kembali.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRetryAll}
          disabled={syncing || !isOnline}
          className="whoops-btn whoops-btn-secondary whoops-btn-compact px-3 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
        >
          {syncing ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          )}
          Kirim ulang sekarang
        </button>
      </div>

      <ul className="mt-3 space-y-2">
        {pendingOrders.map((o) => {
          const busy = busyOrderId === o.orderId;
          return (
            <li
              key={o.orderId}
              className="p-2.5 rounded-xl bg-white border border-[#3A231E]/40 text-xs flex flex-wrap items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="font-mono-tabular font-bold">
                  {o.orderCode} · {o.packageName}
                </div>
                <div className="text-[#61433B]">
                  Foto {formatTime(o.capturedAt)} · Rp {Number(o.totalAmount).toLocaleString('id-ID')} ·{' '}
                  {o.attempts}x dicoba
                </div>
                {o.lastError && (
                  <div className="mt-0.5 flex items-start gap-1 text-[#6D1D3A]">
                    {o.needsAttention && (
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" aria-hidden="true" />
                    )}
                    <span className="leading-snug">
                      {o.needsAttention
                        ? 'Ditolak server, tidak dicoba otomatis lagi. Cek paket/frame di admin, lalu tekan Kirim. '
                        : ''}
                      {o.lastError}
                    </span>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onRetryOne(o.orderId)}
                  disabled={busy || syncing || !isOnline}
                  className="whoops-btn whoops-btn-primary whoops-btn-compact px-2.5 py-1 text-xs inline-flex items-center gap-1 cursor-pointer"
                >
                  {busy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  Kirim
                </button>
                <button
                  type="button"
                  onClick={() => onDownloadBackup(o.orderId)}
                  className="whoops-btn whoops-btn-secondary whoops-btn-compact px-2.5 py-1 text-xs inline-flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  Unduh
                </button>
                {confirmRemoveId === o.orderId ? (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmRemoveId(null);
                      onRemove(o.orderId);
                    }}
                    className="whoops-btn whoops-btn-compact px-2.5 py-1 text-xs inline-flex items-center gap-1 cursor-pointer bg-rose-100"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Yakin hapus?
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmRemoveId(o.orderId)}
                    aria-label={`Hapus cadangan ${o.orderCode}`}
                    className="whoops-btn whoops-btn-ghost whoops-btn-compact px-2 py-1 text-xs inline-flex items-center cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
