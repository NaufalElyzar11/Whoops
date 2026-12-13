import { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  EyeOff,
  ImagePlus,
  Loader2,
  Pencil,
  Save,
  Sparkles,
  Sticker as StickerIcon,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { Sticker } from '../../types';
import {
  DEFAULT_STICKER_CATEGORY,
  fileNameToStickerName,
  getStickerCategories,
  newStickerId,
  normalizeStickerCategory,
  normalizeStickerName,
  prepareStickerImage,
  sortStickers,
  STARTER_STICKERS,
  starterStickerSvgToBlob,
} from '../../utils/stickers';

interface StickerPanelProps {
  stickers: Sticker[];
  adminUsingCloud: boolean;
  onSaveSticker: (sticker: Sticker) => Promise<void>;
  onDeleteSticker: (stickerId: string) => Promise<void>;
  onToast: (msg: string) => void;
}

interface QueuedUpload {
  key: string;
  name: string;
  dataUrl: string;
  width: number;
  height: number;
}

interface EditDraft {
  name: string;
  category: string;
  sortOrder: number;
  imageData: string;
}

const ALL = '__all__';
const ACCEPTED_TYPES = 'image/png,image/webp,image/jpeg,image/svg+xml';

function starterId(name: string): string {
  return `stk-starter-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}

export function StickerPanel({
  stickers,
  adminUsingCloud,
  onSaveSticker,
  onDeleteSticker,
  onToast,
}: StickerPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  const [uploadCategory, setUploadCategory] = useState(DEFAULT_STICKER_CATEGORY);
  const [queue, setQueue] = useState<QueuedUpload[]>([]);
  const [isPreparing, setIsPreparing] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [filterCategory, setFilterCategory] = useState<string>(ALL);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);

  const sorted = useMemo(() => sortStickers(stickers), [stickers]);
  const categories = useMemo(() => getStickerCategories(stickers), [stickers]);
  const visible =
    filterCategory === ALL
      ? sorted
      : sorted.filter(
          (s) => normalizeStickerCategory(s.category).toLowerCase() === filterCategory.toLowerCase()
        );
  const activeCount = stickers.filter((s) => s.active).length;
  const nextSortOrder = () =>
    Math.min(1000, stickers.reduce((m, s) => Math.max(m, Number(s.sortOrder) || 0), 0) + 1);
  const isBusy = Boolean(busyLabel) || isPreparing;

  const handleFiles = async (fileList: FileList | File[] | null) => {
    const files = Array.from(fileList || []).filter((f) =>
      /^image\/(png|webp|jpeg|svg\+xml)$/.test(f.type) || /\.(png|webp|jpe?g|svg)$/i.test(f.name)
    );
    if (files.length === 0) {
      setErrorMsg('Pilih file gambar PNG, WebP, JPG, atau SVG.');
      return;
    }
    setErrorMsg(null);
    setIsPreparing(true);
    const prepared: QueuedUpload[] = [];
    const failed: string[] = [];
    for (const file of files.slice(0, 40)) {
      try {
        const img = await prepareStickerImage(file);
        prepared.push({
          key: `${file.name}-${Math.random().toString(36).slice(2, 7)}`,
          name: fileNameToStickerName(file.name),
          dataUrl: img.dataUrl,
          width: img.width,
          height: img.height,
        });
      } catch (err) {
        failed.push(`${file.name}: ${err instanceof Error ? err.message : 'gagal diproses'}`);
      }
    }
    setQueue((prev) => [...prev, ...prepared]);
    setIsPreparing(false);
    if (failed.length > 0) setErrorMsg(failed.join(' | '));
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleSaveQueue = async () => {
    if (queue.length === 0 || isBusy) return;
    const category = normalizeStickerCategory(uploadCategory);
    let order = nextSortOrder();
    let saved = 0;
    const failedKeys = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      setBusyLabel(`Menyimpan stiker ${i + 1}/${queue.length}...`);
      try {
        await onSaveSticker({
          id: newStickerId(),
          name: normalizeStickerName(item.name),
          category,
          imageData: item.dataUrl,
          active: true,
          sortOrder: order,
        });
        order = Math.min(1000, order + 1);
        saved += 1;
      } catch (err) {
        console.error('Sticker save failed:', err);
        failedKeys.add(item.key);
      }
    }
    setBusyLabel(null);
    setQueue((prev) => prev.filter((q) => failedKeys.has(q.key)));
    if (saved > 0) onToast(`${saved} stiker ditambahkan ke kategori "${category}".`);
    if (failedKeys.size > 0) {
      setErrorMsg(
        `${failedKeys.size} stiker gagal disimpan. Periksa koneksi / login admin lalu coba lagi.`
      );
    }
  };

  const handleAddStarterPack = async () => {
    if (isBusy) return;
    setErrorMsg(null);
    const existingIds = new Set(stickers.map((s) => s.id));
    const todo = STARTER_STICKERS.filter((d) => !existingIds.has(starterId(d.name)));
    if (todo.length === 0) {
      onToast('Paket stiker bawaan sudah lengkap.');
      return;
    }
    let order = nextSortOrder();
    let saved = 0;
    for (let i = 0; i < todo.length; i++) {
      const def = todo[i];
      setBusyLabel(`Menyiapkan stiker bawaan ${i + 1}/${todo.length}...`);
      try {
        const img = await prepareStickerImage(starterStickerSvgToBlob(def), 520);
        await onSaveSticker({
          id: starterId(def.name),
          name: def.name,
          category: def.category,
          imageData: img.dataUrl,
          active: true,
          sortOrder: order,
        });
        order = Math.min(1000, order + 1);
        saved += 1;
      } catch (err) {
        console.error('Starter sticker failed:', err);
      }
    }
    setBusyLabel(null);
    if (saved > 0) onToast(`${saved} stiker bawaan ditambahkan.`);
    if (saved < todo.length) {
      setErrorMsg(`${todo.length - saved} stiker bawaan gagal ditambahkan.`);
    }
  };

  const startEdit = (s: Sticker) => {
    setEditingId(s.id);
    setEditDraft({
      name: s.name,
      category: s.category,
      sortOrder: s.sortOrder,
      imageData: s.imageData,
    });
    setConfirmDeleteId(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft(null);
  };

  const handleReplaceImage = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file || !editDraft) return;
    try {
      const img = await prepareStickerImage(file);
      setEditDraft((d) => (d ? { ...d, imageData: img.dataUrl } : d));
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gambar pengganti gagal diproses.');
    } finally {
      if (replaceInputRef.current) replaceInputRef.current.value = '';
    }
  };

  const handleSaveEdit = async (s: Sticker) => {
    if (!editDraft) return;
    setRowBusyId(s.id);
    try {
      await onSaveSticker({
        ...s,
        name: normalizeStickerName(editDraft.name),
        category: normalizeStickerCategory(editDraft.category),
        sortOrder: Math.max(0, Math.min(1000, Math.round(Number(editDraft.sortOrder) || 0))),
        imageData: editDraft.imageData || s.imageData,
      });
      onToast(`Stiker "${normalizeStickerName(editDraft.name)}" disimpan.`);
      cancelEdit();
    } catch {
      onToast('Gagal menyimpan perubahan stiker.');
    } finally {
      setRowBusyId(null);
    }
  };

  const handleToggleActive = async (s: Sticker) => {
    setRowBusyId(s.id);
    try {
      await onSaveSticker({ ...s, active: !s.active });
      onToast(`Stiker "${s.name}" ${!s.active ? 'ditampilkan di booth' : 'disembunyikan dari booth'}.`);
    } catch {
      onToast('Gagal mengubah status stiker.');
    } finally {
      setRowBusyId(null);
    }
  };

  const handleDelete = async (s: Sticker) => {
    setRowBusyId(s.id);
    try {
      await onDeleteSticker(s.id);
      setConfirmDeleteId(null);
      if (editingId === s.id) cancelEdit();
      onToast(`Stiker "${s.name}" dihapus.`);
    } catch {
      onToast(`Gagal menghapus stiker "${s.name}".`);
    } finally {
      setRowBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <datalist id="whoops-sticker-categories">
        {categories.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>

      {/* Upload card */}
      <div className="whoops-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="font-display font-bold text-lg text-[#3A231E] inline-flex items-center gap-2">
              <StickerIcon className="w-5 h-5" aria-hidden="true" />
              Kelola Stiker Booth
            </h3>
            <p className="text-xs text-[#61433B] mt-0.5 max-w-xl">
              Stiker aktif muncul di langkah <b>Edit &amp; Susun Foto</b> pada booth. Pelanggan bisa
              menempel stiker sebanyak apa pun lalu menyeret posisinya di frame. Paling bagus pakai
              PNG/WebP berlatar transparan.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-1 rounded-lg border border-[#3A231E] bg-[#EFE2CE] text-[11px] font-display font-bold tabular-nums">
              {activeCount} aktif / {stickers.length} total
            </span>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleAddStarterPack()}
              className="whoops-btn whoops-btn-ghost whoops-btn-compact px-3 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
              title="Tambahkan 10 stiker contoh bergaya WHOOPS! (bisa diedit/dihapus)"
            >
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Tambah Stiker Bawaan</span>
            </button>
          </div>
        </div>

        {!adminUsingCloud && (
          <div className="rounded-xl border-2 border-[#3A231E] bg-amber-50 px-3.5 py-2.5 text-xs text-[#3A231E] flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
            <span>
              <b>Mode Demo:</b> stiker hanya tersimpan di perangkat ini. Tekan{' '}
              <b>Hubungkan Google (Sync)</b> dengan akun admin agar stiker tersimpan ke cloud dan
              muncul di semua iPad booth.
            </span>
          </div>
        )}

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragOver(false);
            void handleFiles(e.dataTransfer.files);
          }}
          className={`rounded-2xl border-2 border-dashed px-4 py-5 text-center transition-colors ${
            isDragOver ? 'border-[#6D1D3A] bg-[#F3D2DB]/60' : 'border-[#3A231E]/50 bg-[#EFE2CE]/60'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPTED_TYPES}
            multiple
            className="sr-only"
            id="sticker-file-input"
            onChange={(e) => void handleFiles(e.target.files)}
          />
          <ImagePlus className="w-7 h-7 mx-auto text-[#6D1D3A]" aria-hidden="true" />
          <p className="text-sm font-display font-semibold text-[#3A231E] mt-1.5">
            Seret file stiker ke sini atau
          </p>
          <label
            htmlFor="sticker-file-input"
            className="whoops-btn whoops-btn-secondary whoops-btn-compact inline-flex items-center gap-1.5 px-4 py-1.5 text-xs mt-2 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Pilih File (bisa banyak)</span>
          </label>
          <p className="text-[11px] text-[#61433B] mt-2">
            PNG / WebP / JPG / SVG. Gambar otomatis dirapikan (pinggiran transparan dipotong) dan
            diperkecil maks. 600 px.
          </p>
          {isPreparing && (
            <p className="text-xs text-[#6D1D3A] font-semibold mt-2 inline-flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              Memproses gambar...
            </p>
          )}
        </div>

        {queue.length > 0 && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <label className="text-xs font-display font-semibold text-[#3A231E] space-y-1">
                <span className="block">Kategori untuk {queue.length} stiker baru</span>
                <input
                  type="text"
                  list="whoops-sticker-categories"
                  value={uploadCategory}
                  maxLength={40}
                  onChange={(e) => setUploadCategory(e.target.value)}
                  className="w-56 px-3 py-2 rounded-xl border-2 border-[#3A231E] bg-white text-sm font-sans font-normal"
                  placeholder="mis. Lucu, Teks, Natal"
                />
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setQueue([])}
                  className="whoops-btn whoops-btn-ghost whoops-btn-compact px-3 py-1.5 text-xs cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleSaveQueue()}
                  className="whoops-btn whoops-btn-primary px-4 py-2 text-sm inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Save className="w-4 h-4" aria-hidden="true" />
                  <span>Simpan {queue.length} Stiker</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
              {queue.map((q) => (
                <div key={q.key} className="relative rounded-xl border-2 border-[#3A231E]/60 bg-[#FDF7EE] p-2 space-y-1.5">
                  <button
                    type="button"
                    onClick={() => setQueue((prev) => prev.filter((x) => x.key !== q.key))}
                    className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-[#6D1D3A] text-[#FDF7EE] border-2 border-[#FDF7EE] flex items-center justify-center cursor-pointer"
                    aria-label={`Batalkan ${q.name}`}
                  >
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                  <div className="aspect-square rounded-lg whoops-sticker-bg p-1.5 border border-[#3A231E]/30">
                    <img src={q.dataUrl} alt={q.name} className="w-full h-full object-contain" />
                  </div>
                  <input
                    type="text"
                    value={q.name}
                    maxLength={100}
                    aria-label="Nama stiker"
                    onChange={(e) =>
                      setQueue((prev) =>
                        prev.map((x) => (x.key === q.key ? { ...x, name: e.target.value } : x))
                      )
                    }
                    className="w-full px-2 py-1 rounded-lg border border-[#3A231E]/60 bg-white text-xs"
                  />
                  <p className="text-[10px] text-[#61433B] tabular-nums">
                    {q.width}×{q.height}px · {Math.round((q.dataUrl.length * 0.75) / 1024)} KB
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {busyLabel && (
          <p className="text-xs text-[#6D1D3A] font-semibold inline-flex items-center gap-1.5">
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            {busyLabel}
          </p>
        )}
        {errorMsg && (
          <p className="text-xs text-[#6D1D3A] bg-[#F3D2DB] border border-[#6D1D3A]/40 rounded-lg px-3 py-2">
            {errorMsg}
          </p>
        )}
      </div>

      {/* Category filter */}
      {categories.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {[ALL, ...categories].map((c) => {
            const active = filterCategory.toLowerCase() === c.toLowerCase();
            const count =
              c === ALL
                ? stickers.length
                : stickers.filter(
                    (s) => normalizeStickerCategory(s.category).toLowerCase() === c.toLowerCase()
                  ).length;
            return (
              <button
                key={c}
                type="button"
                onClick={() => setFilterCategory(c)}
                className={`px-3 py-1.5 rounded-full border-2 text-xs font-display font-semibold cursor-pointer ${
                  active
                    ? 'bg-[#6D1D3A] text-[#FDF7EE] border-[#3A231E]'
                    : 'bg-[#FDF7EE] text-[#3A231E] border-[#3A231E]/40 hover:bg-[#EFE2CE]'
                }`}
              >
                {c === ALL ? 'Semua' : c} ({count})
              </button>
            );
          })}
        </div>
      )}

      {stickers.length === 0 ? (
        <div className="whoops-card p-8 text-center text-sm text-[#61433B]">
          Belum ada stiker. Unggah file stiker di atas atau tekan <b>Tambah Stiker Bawaan</b>.
          Selama belum ada stiker aktif, bagian stiker tidak tampil di booth.
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
          {visible.map((s) => {
            const isEditing = editingId === s.id && editDraft;
            const confirmDel = confirmDeleteId === s.id;
            const rowBusy = rowBusyId === s.id;
            return (
              <div
                key={s.id}
                className={`whoops-card-sm p-3 flex flex-col gap-2 ${s.active ? '' : 'opacity-70'}`}
              >
                <div className="relative aspect-square rounded-xl whoops-sticker-bg border border-[#3A231E]/30 p-2">
                  <img
                    src={isEditing ? editDraft.imageData : s.imageData}
                    alt={s.name}
                    className="w-full h-full object-contain"
                  />
                  {!s.active && (
                    <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-[#3A231E] text-[#FDF7EE] text-[10px] font-display font-bold">
                      NONAKTIF
                    </span>
                  )}
                </div>

                {isEditing ? (
                  <div className="space-y-1.5">
                    <input
                      type="text"
                      value={editDraft.name}
                      maxLength={100}
                      aria-label="Nama stiker"
                      onChange={(e) => setEditDraft((d) => (d ? { ...d, name: e.target.value } : d))}
                      className="w-full px-2 py-1 rounded-lg border border-[#3A231E]/60 bg-white text-xs"
                    />
                    <input
                      type="text"
                      list="whoops-sticker-categories"
                      value={editDraft.category}
                      maxLength={40}
                      aria-label="Kategori stiker"
                      onChange={(e) =>
                        setEditDraft((d) => (d ? { ...d, category: e.target.value } : d))
                      }
                      className="w-full px-2 py-1 rounded-lg border border-[#3A231E]/60 bg-white text-xs"
                    />
                    <label className="flex items-center justify-between gap-2 text-[11px] text-[#61433B]">
                      <span>Urutan</span>
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        value={editDraft.sortOrder}
                        onChange={(e) =>
                          setEditDraft((d) =>
                            d ? { ...d, sortOrder: Number(e.target.value) || 0 } : d
                          )
                        }
                        className="w-20 px-2 py-1 rounded-lg border border-[#3A231E]/60 bg-white text-xs tabular-nums"
                      />
                    </label>
                    <input
                      ref={replaceInputRef}
                      type="file"
                      accept={ACCEPTED_TYPES}
                      className="sr-only"
                      id={`sticker-replace-${s.id}`}
                      onChange={(e) => void handleReplaceImage(e.target.files)}
                    />
                    <label
                      htmlFor={`sticker-replace-${s.id}`}
                      className="whoops-btn whoops-btn-ghost whoops-btn-compact w-full px-2 py-1 text-[11px] inline-flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <ImagePlus className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Ganti Gambar</span>
                    </label>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={cancelEdit}
                        className="whoops-btn whoops-btn-ghost whoops-btn-compact flex-1 px-2 py-1 text-[11px] cursor-pointer"
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => void handleSaveEdit(s)}
                        className="whoops-btn whoops-btn-primary whoops-btn-compact flex-1 px-2 py-1 text-[11px] inline-flex items-center justify-center gap-1 cursor-pointer"
                      >
                        {rowBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Save className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>Simpan</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="min-w-0">
                      <h4 className="font-display font-bold text-sm text-[#3A231E] truncate" title={s.name}>
                        {s.name}
                      </h4>
                      <p className="text-[11px] text-[#61433B] truncate">
                        {s.category} · urutan {s.sortOrder}
                      </p>
                    </div>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => void handleToggleActive(s)}
                        className={`whoops-btn whoops-btn-compact flex-1 px-2 py-1 text-[11px] inline-flex items-center justify-center gap-1 cursor-pointer ${
                          s.active ? 'whoops-btn-secondary' : 'whoops-btn-ghost'
                        }`}
                        title={s.active ? 'Sembunyikan dari booth' : 'Tampilkan di booth'}
                      >
                        {s.active ? (
                          <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>{s.active ? 'Aktif' : 'Nonaktif'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => startEdit(s)}
                        className="whoops-btn whoops-btn-ghost whoops-btn-compact px-2 py-1 text-[11px] inline-flex items-center cursor-pointer"
                        aria-label={`Edit stiker ${s.name}`}
                      >
                        <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => {
                          if (!confirmDel) {
                            setConfirmDeleteId(s.id);
                            window.setTimeout(
                              () => setConfirmDeleteId((cur) => (cur === s.id ? null : cur)),
                              3200
                            );
                          } else {
                            void handleDelete(s);
                          }
                        }}
                        className={`whoops-btn whoops-btn-compact px-2 py-1 text-[11px] inline-flex items-center gap-1 cursor-pointer ${
                          confirmDel ? 'whoops-btn-primary' : 'whoops-btn-ghost text-[#6D1D3A]'
                        }`}
                        aria-label={`Hapus stiker ${s.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        {confirmDel && <span>Yakin?</span>}
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
