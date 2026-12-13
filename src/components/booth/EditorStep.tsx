import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Camera,
  Check,
  CopyPlus,
  FlipHorizontal,
  Layers,
  Plus,
  RotateCcw,
  Sticker as StickerIcon,
  Trash2,
} from 'lucide-react';
import {
  CANVAS_4R_HEIGHT,
  CANVAS_4R_WIDTH,
  FILTER_NAMES,
  type CapturedPhoto,
  type FilterType,
  type PhotoFrame,
  type PlacedSticker,
  type SlotAssignment,
  type Sticker,
} from '../../types';
import { getCssFilter } from '../../utils/canvasEngine';
import {
  clampStickerCenter,
  clampStickerWidth,
  createPlacedSticker,
  getStickerAspect,
  getStickerCategories,
  newPlacedStickerUid,
  normalizeRotation,
  normalizeStickerCategory,
  STICKER_MAX_WIDTH,
  STICKER_MIN_WIDTH,
} from '../../utils/stickers';
import { FramePreviewCanvas } from '../FramePreviewCanvas';
import { StickerLayer } from './StickerLayer';

interface EditorStepProps {
  selectedFrame: PhotoFrame;
  slotAspectRatio: number;
  photos: CapturedPhoto[];
  assignments: SlotAssignment[];
  selectedTrayPhotoId: string | null;
  setSelectedTrayPhotoId: (updater: (prev: string | null) => string | null) => void;
  selectedSlotIndex: number;
  setSelectedSlotIndex: (idx: number) => void;
  onClickSlot: (slotIndex: number) => void;
  onDropSlot: (slotIndex: number, e: React.DragEvent<HTMLDivElement>) => void;
  onPlaceTrayPhotoInSlot: (photoId: string, targetSlot: number) => void;
  onSwapSlots: (fromSlot: number, toSlot: number) => void;
  onUpdateSlot: (patch: Partial<SlotAssignment>) => void;
  onApplyStyleToAllSlots: () => void;
  onResetCurrentSlot: () => void;
  onClearCurrentSlot: () => void;
  onAddMorePhotos: () => void;
  onRetakeSlotPhoto: (photoId: string, slotIndex: number) => void;
  onGoFinalPreview: () => void;
  /** Active stickers from the admin catalog. */
  stickers: Sticker[];
  placedStickers: PlacedSticker[];
  setPlacedStickers: React.Dispatch<React.SetStateAction<PlacedSticker[]>>;
}

const ALL_STICKER_CATEGORIES = '__all__';

type DragState =
  | { kind: 'tray'; photoId: string; previewUrl: string; x: number; y: number }
  | { kind: 'slot'; fromSlot: number; previewUrl: string; x: number; y: number };

export function EditorStep({
  selectedFrame,
  slotAspectRatio,
  photos,
  assignments,
  selectedTrayPhotoId,
  setSelectedTrayPhotoId,
  selectedSlotIndex,
  setSelectedSlotIndex,
  onClickSlot,
  onDropSlot,
  onPlaceTrayPhotoInSlot,
  onSwapSlots,
  onUpdateSlot,
  onApplyStyleToAllSlots,
  onResetCurrentSlot,
  onClearCurrentSlot,
  onAddMorePhotos,
  onRetakeSlotPhoto,
  onGoFinalPreview,
  stickers,
  placedStickers,
  setPlacedStickers,
}: EditorStepProps) {
  const slotCount = Math.max(1, assignments.length);
  const safeSlotIndex = Math.min(selectedSlotIndex, slotCount - 1);
  const filledCount = assignments.filter((a) => a.photoId !== null).length;
  const curAssign = assignments[safeSlotIndex] || assignments[0];
  const curPhoto = curAssign?.photoId
    ? photos.find((p) => p.id === curAssign.photoId) || null
    : null;

  const [pointerDrag, setPointerDrag] = useState<DragState | null>(null);
  const [dragOverSlot, setDragOverSlot] = useState<number | null>(null);
  const [appliedAllNotice, setAppliedAllNotice] = useState(false);

  const pendingPressRef = useRef<{
    kind: 'tray' | 'slot';
    photoId?: string;
    fromSlot?: number;
    previewUrl: string;
    startX: number;
    startY: number;
    pointerType: string;
    readyForTouchDrag: boolean;
    timerId: number | null;
  } | null>(null);

  const suppressClickRef = useRef(false);

  // ---------- Stickers ----------
  const [selectedStickerUid, setSelectedStickerUid] = useState<string | null>(null);
  const [stickerCategory, setStickerCategory] = useState<string>(ALL_STICKER_CATEGORIES);
  const [addingStickerId, setAddingStickerId] = useState<string | null>(null);
  const stickerCategories = useMemo(() => getStickerCategories(stickers), [stickers]);
  const visibleStickers =
    stickerCategory === ALL_STICKER_CATEGORIES
      ? stickers
      : stickers.filter(
          (s) =>
            normalizeStickerCategory(s.category).toLowerCase() === stickerCategory.toLowerCase()
        );
  const selectedSticker = selectedStickerUid
    ? placedStickers.find((s) => s.uid === selectedStickerUid) || null
    : null;

  useEffect(() => {
    if (
      stickerCategory !== ALL_STICKER_CATEGORIES &&
      !stickerCategories.some((c) => c.toLowerCase() === stickerCategory.toLowerCase())
    ) {
      setStickerCategory(ALL_STICKER_CATEGORIES);
    }
  }, [stickerCategories, stickerCategory]);

  useEffect(() => {
    if (selectedStickerUid && !placedStickers.some((s) => s.uid === selectedStickerUid)) {
      setSelectedStickerUid(null);
    }
  }, [placedStickers, selectedStickerUid]);

  // Tap anywhere outside a sticker (or the sticker panel) to deselect it.
  useEffect(() => {
    if (!selectedStickerUid) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('[data-sticker-keep]')) return;
      setSelectedStickerUid(null);
    };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [selectedStickerUid]);

  const handleAddSticker = async (sticker: Sticker) => {
    if (addingStickerId) return;
    setAddingStickerId(sticker.id);
    try {
      const aspect = await getStickerAspect(sticker.imageData);
      const placed = createPlacedSticker(
        sticker,
        aspect,
        placedStickers.length,
        CANVAS_4R_WIDTH / CANVAS_4R_HEIGHT
      );
      setPlacedStickers((prev) => [...prev, placed]);
      setSelectedStickerUid(placed.uid);
    } finally {
      setAddingStickerId(null);
    }
  };

  const updateSticker = (uid: string, patch: Partial<PlacedSticker>, bringToFront = false) => {
    setPlacedStickers((prev) => {
      const idx = prev.findIndex((s) => s.uid === uid);
      if (idx < 0) return prev;
      const merged = { ...prev[idx], ...patch };
      if (!bringToFront) {
        const next = [...prev];
        next[idx] = merged;
        return next;
      }
      return [...prev.slice(0, idx), ...prev.slice(idx + 1), merged];
    });
  };

  const removeSticker = (uid: string) => {
    setPlacedStickers((prev) => prev.filter((s) => s.uid !== uid));
    setSelectedStickerUid((cur) => (cur === uid ? null : cur));
  };

  const duplicateSticker = (uid: string) => {
    const src = placedStickers.find((s) => s.uid === uid);
    if (!src) return;
    const copy: PlacedSticker = {
      ...src,
      uid: newPlacedStickerUid(),
      x: clampStickerCenter(src.x + 0.06),
      y: clampStickerCenter(src.y + 0.04),
    };
    setPlacedStickers((prev) => [...prev, copy]);
    setSelectedStickerUid(copy.uid);
  };

  useEffect(() => {
    const handleWindowPointerMove = (e: PointerEvent) => {
      const pending = pendingPressRef.current;
      if (pending && !pointerDrag) {
        const dx = e.clientX - pending.startX;
        const dy = e.clientY - pending.startY;
        const dist = Math.hypot(dx, dy);

        // On touch devices, avoid hijacking vertical panel scrolling unless user paused briefly to drag.
        if (pending.pointerType === 'touch' && !pending.readyForTouchDrag) {
          if (dist > 10) {
            if (pending.timerId) window.clearTimeout(pending.timerId);
            pendingPressRef.current = null;
          }
          return;
        }

        if (dist > 8 || (pending.pointerType === 'touch' && pending.readyForTouchDrag)) {
          if (pending.timerId) window.clearTimeout(pending.timerId);
          suppressClickRef.current = true;
          setPointerDrag(
            pending.kind === 'tray'
              ? {
                  kind: 'tray',
                  photoId: pending.photoId!,
                  previewUrl: pending.previewUrl,
                  x: e.clientX,
                  y: e.clientY,
                }
              : {
                  kind: 'slot',
                  fromSlot: pending.fromSlot!,
                  previewUrl: pending.previewUrl,
                  x: e.clientX,
                  y: e.clientY,
                }
          );
          pendingPressRef.current = null;
        }
      }

      if (pointerDrag) {
        setPointerDrag((prev) => (prev ? { ...prev, x: e.clientX, y: e.clientY } : null));
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const slotEl = el?.closest('[data-slot-index]') as HTMLElement | null;
        if (slotEl) {
          const idx = Number(slotEl.dataset.slotIndex);
          setDragOverSlot(Number.isFinite(idx) ? idx : null);
        } else {
          setDragOverSlot(null);
        }
      }
    };

    const handleWindowPointerUp = (e: PointerEvent) => {
      if (pendingPressRef.current) {
        if (pendingPressRef.current.timerId) {
          window.clearTimeout(pendingPressRef.current.timerId);
        }
        pendingPressRef.current = null;
      }

      if (pointerDrag) {
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const slotEl = el?.closest('[data-slot-index]') as HTMLElement | null;
        if (slotEl) {
          const targetSlot = Number(slotEl.dataset.slotIndex);
          if (Number.isFinite(targetSlot)) {
            if (pointerDrag.kind === 'tray') {
              onPlaceTrayPhotoInSlot(pointerDrag.photoId, targetSlot);
            } else if (pointerDrag.fromSlot !== targetSlot) {
              onSwapSlots(pointerDrag.fromSlot, targetSlot);
            }
          }
        }
        setPointerDrag(null);
        setDragOverSlot(null);
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 60);
      }
    };

    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerUp);
    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerUp);
    };
  }, [pointerDrag, onPlaceTrayPhotoInSlot, onSwapSlots]);

  const startTouchOrMousePress = (
    e: React.PointerEvent,
    info: { kind: 'tray'; photoId: string; previewUrl: string } | { kind: 'slot'; fromSlot: number; previewUrl: string }
  ) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const isTouch = e.pointerType === 'touch';
    const timerId = isTouch
      ? window.setTimeout(() => {
          if (pendingPressRef.current) {
            pendingPressRef.current.readyForTouchDrag = true;
            setPointerDrag(
              info.kind === 'tray'
                ? { kind: 'tray', photoId: info.photoId, previewUrl: info.previewUrl, x: e.clientX, y: e.clientY }
                : { kind: 'slot', fromSlot: info.fromSlot, previewUrl: info.previewUrl, x: e.clientX, y: e.clientY }
            );
            suppressClickRef.current = true;
            pendingPressRef.current = null;
          }
        }, 190)
      : null;

    pendingPressRef.current = {
      ...info,
      startX: e.clientX,
      startY: e.clientY,
      pointerType: e.pointerType,
      readyForTouchDrag: !isTouch,
      timerId,
    };
  };

  return (
    <section className="h-auto md:h-full grid grid-cols-1 md:grid-cols-12 gap-4 lg:gap-5 md:overflow-hidden">
      {/* LEFT PANE: Static 6-Slot Frame Preview (NEVER scrolls in iPad landscape) */}
      <div className="md:col-span-5 lg:col-span-4 md:h-full overflow-hidden">
        <div className="whoops-card p-3.5 sm:p-4 h-full flex flex-col justify-between overflow-hidden">
          <div className="flex items-center justify-between gap-2 shrink-0 pb-2">
            <span className="font-display font-bold text-sm sm:text-base text-[#3A231E] tabular-nums">
              Kanvas {slotCount} Slot ({filledCount}/{slotCount})
            </span>
            <span className="px-2.5 py-0.5 rounded-lg bg-[#F3D2DB] border border-[#3A231E] text-xs font-display font-bold text-[#6D1D3A]">
              Slot #{safeSlotIndex + 1}
            </span>
          </div>

          <div className="flex-1 min-h-0 w-full flex items-center justify-center py-1 overflow-hidden min-h-[340px] md:min-h-0">
            <FramePreviewCanvas
              frame={selectedFrame}
              fitContainer
              selectedSlotIndex={safeSlotIndex}
              dragOverSlotIndex={dragOverSlot}
              overlay={
                placedStickers.length > 0 ? (
                  <StickerLayer
                    stickers={placedStickers}
                    selectedUid={selectedStickerUid}
                    onSelect={setSelectedStickerUid}
                    onCommit={updateSticker}
                    onRemove={removeSticker}
                  />
                ) : null
              }
              onSlotClick={(idx) => {
                if (suppressClickRef.current) return;
                onClickSlot(idx);
              }}
              onSlotDrop={onDropSlot}
              renderSlotContent={(slotIdx) => {
                const a = assignments[slotIdx];
                const ph = a?.photoId ? photos.find((p) => p.id === a.photoId) : null;
                if (!ph) {
                  return (
                    <span className="px-1 leading-tight">
                      <span className="font-bold">#{slotIdx + 1}</span>
                      <br />
                      <small className="text-[10px] font-medium">
                        {selectedTrayPhotoId ? 'Ketuk isi' : 'Kosong'}
                      </small>
                    </span>
                  );
                }
                return (
                  <div
                    draggable
                    onDragStart={(e) => {
                      pendingPressRef.current = null;
                      setPointerDrag(null);
                      e.dataTransfer.setData(
                        'text/plain',
                        JSON.stringify({ type: 'slot', fromSlot: slotIdx })
                      );
                    }}
                    onPointerDown={(e) =>
                      startTouchOrMousePress(e, {
                        kind: 'slot',
                        fromSlot: slotIdx,
                        previewUrl: ph.dataUrl,
                      })
                    }
                    className="w-full h-full"
                  >
                    <motion.img
                      key={`${ph.id}-${slotIdx}`}
                      initial={{ scale: 0.9, opacity: 0.7 }}
                      animate={{ scale: 1, opacity: 1 }}
                      transition={{ type: 'spring', stiffness: 360, damping: 24 }}
                      src={ph.dataUrl}
                      alt={`Slot ${slotIdx + 1}`}
                      className="w-full h-full object-cover select-none pointer-events-none"
                      style={{
                        filter: getCssFilter(a.filter, a.brightness),
                        transform: a.mirrored ? 'scaleX(-1)' : 'none',
                      }}
                    />
                  </div>
                );
              }}
            />
          </div>

          <p className="shrink-0 text-[11px] text-[#61433B] pt-2 text-center leading-snug">
            {placedStickers.length > 0 ? (
              <>
                <b>Seret stiker</b> untuk pindah posisi, tarik bulatan pojok kanan bawah untuk ubah
                ukuran &amp; putar.
              </>
            ) : (
              <>
                Ketuk foto di kanan lalu ketuk slot, atau <b>tahan &amp; seret</b> ke slot untuk isi/tukar.
              </>
            )}
          </p>
        </div>
      </div>

      {/* RIGHT PANE: Scrollable Photo Tray + Filters + Pinned Bottom CTA */}
      <div className="md:col-span-7 lg:col-span-8 md:h-full flex flex-col md:overflow-hidden">
        <div className="flex-1 min-h-0 md:overflow-y-auto whoops-scroll md:pr-1.5 space-y-4 pb-3">
          {/* Photo Tray */}
          <div className="whoops-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div>
                <h2 className="font-display font-bold text-base sm:text-lg text-[#3A231E]">
                  1. Galeri Foto ({photos.length})
                </h2>
                <p className="text-xs text-[#61433B]">
                  {selectedTrayPhotoId
                    ? 'Foto dipilih! Sekarang ketuk salah satu slot di preview kiri.'
                    : 'Pilih foto lalu ketuk slot di kiri, atau tahan & seret langsung ke slot.'}
                </p>
              </div>
              <button
                type="button"
                onClick={onAddMorePhotos}
                className="whoops-btn whoops-btn-ghost whoops-btn-compact px-3 py-1.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Tambah / Retake Foto</span>
              </button>
            </div>

            <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-5 gap-2.5">
              {photos.map((p, idx) => {
                const isSelected = selectedTrayPhotoId === p.id;
                const usedCount = assignments.filter((a) => a.photoId === p.id).length;
                return (
                  <div
                    key={p.id}
                    draggable
                    onDragStart={(e) => {
                      pendingPressRef.current = null;
                      setPointerDrag(null);
                      e.dataTransfer.setData(
                        'text/plain',
                        JSON.stringify({ type: 'tray', photoId: p.id })
                      );
                    }}
                  >
                    <motion.button
                      type="button"
                      whileTap={{ scale: 0.95 }}
                      onPointerDown={(e) =>
                        startTouchOrMousePress(e, {
                          kind: 'tray',
                          photoId: p.id,
                          previewUrl: p.dataUrl,
                        })
                      }
                      onClick={() => {
                        if (suppressClickRef.current) return;
                        setSelectedTrayPhotoId((prev) => (prev === p.id ? null : p.id));
                      }}
                      style={{ aspectRatio: String(slotAspectRatio) }}
                      className={`relative w-full rounded-xl overflow-hidden border-2 cursor-pointer bg-[#EFE2CE] text-left transition-all ${
                        isSelected
                          ? 'border-[#6D1D3A] ring-3 ring-[#E4A3B3] -translate-y-0.5'
                          : 'border-[#3A231E] hover:-translate-y-0.5'
                      }`}
                    >
                      <img
                        src={p.dataUrl}
                        alt={`Foto ${idx + 1}`}
                        className="w-full h-full object-cover pointer-events-none"
                      />
                      <span className="absolute top-1 left-1 bg-[#FDF7EE] border border-[#3A231E] rounded px-1.5 py-0.5 text-[10px] font-display font-bold">
                        #{idx + 1}
                      </span>
                      {usedCount > 0 && (
                        <span className="absolute bottom-1 right-1 bg-[#6D1D3A] text-[#FDF7EE] rounded px-1.5 py-0.5 text-[10px] font-display font-semibold">
                          {usedCount}x
                        </span>
                      )}
                    </motion.button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Slot Filter & Adjustments */}
          <div className="whoops-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div>
                <h2 className="font-display font-bold text-base sm:text-lg text-[#3A231E]">
                  2. Edit Filter Slot #{safeSlotIndex + 1}
                </h2>
                <p className="text-xs text-[#61433B]">
                  Filter hanya diterapkan ke hasil akhir, foto asli tetap aman.
                </p>
              </div>

              {curPhoto && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => onRetakeSlotPhoto(curPhoto.id, safeSlotIndex)}
                    className="whoops-btn whoops-btn-secondary whoops-btn-compact px-2.5 py-1.5 text-xs inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Camera className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Retake Foto Ini</span>
                  </button>
                  <button
                    type="button"
                    onClick={onResetCurrentSlot}
                    className="whoops-btn whoops-btn-ghost whoops-btn-compact px-2.5 py-1.5 text-xs inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Reset</span>
                  </button>
                  <button
                    type="button"
                    onClick={onClearCurrentSlot}
                    className="whoops-btn whoops-btn-ghost whoops-btn-compact px-2.5 py-1.5 text-xs text-[#6D1D3A] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Kosongkan</span>
                  </button>
                </div>
              )}
            </div>

            {!curPhoto ? (
              <div className="p-6 text-center text-xs text-[#61433B] bg-[#EFE2CE] rounded-xl border border-dashed border-[#3A231E]/50">
                Slot #{safeSlotIndex + 1} masih kosong. Pilih foto dari Galeri Foto di atas lalu ketuk slot di preview kiri.
              </div>
            ) : (
              <>
                {/* 8 Visual Filter Cards with Live Thumbnail Preview */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  {(Object.keys(FILTER_NAMES) as FilterType[]).map((key) => {
                    const isActiveFilter = curAssign.filter === key;
                    return (
                      <motion.button
                        key={key}
                        type="button"
                        whileTap={{ scale: 0.96 }}
                        onClick={() => onUpdateSlot({ filter: key })}
                        className={`rounded-xl border-2 p-1.5 text-left cursor-pointer transition-all ${
                          isActiveFilter
                            ? 'bg-[#6D1D3A] text-[#FDF7EE] border-[#3A231E] shadow-[2px_2px_0_#3A231E]'
                            : 'bg-[#FDF7EE] text-[#3A231E] border-[#3A231E]/80 hover:bg-[#EFE2CE]'
                        }`}
                      >
                        <div
                          style={{ aspectRatio: String(slotAspectRatio) }}
                          className="relative rounded-lg overflow-hidden border border-[#3A231E]/40 bg-[#EFE2CE] mb-1.5"
                        >
                          <img
                            src={curPhoto.dataUrl}
                            alt={FILTER_NAMES[key]}
                            className="w-full h-full object-cover"
                            style={{
                              filter: getCssFilter(key, curAssign.brightness),
                              transform: curAssign.mirrored ? 'scaleX(-1)' : 'none',
                            }}
                          />
                          {isActiveFilter && (
                            <span className="absolute top-1 right-1 w-5 h-5 rounded-full bg-[#FDF7EE] text-[#6D1D3A] border border-[#3A231E] flex items-center justify-center">
                              <Check className="w-3 h-3" aria-hidden="true" />
                            </span>
                          )}
                        </div>
                        <div className="font-display font-semibold text-xs text-center truncate px-1">
                          {FILTER_NAMES[key]}
                        </div>
                      </motion.button>
                    );
                  })}
                </div>

                {/* Brightness + Mirror + Apply to All */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3.5">
                  <div className="bg-[#EFE2CE] border-2 border-[#3A231E]/40 rounded-xl px-3.5 py-2.5">
                    <div className="flex justify-between text-xs font-display font-semibold mb-1.5 tabular-nums">
                      <label htmlFor="slot-brightness-range">Brightness</label>
                      <span>{curAssign.brightness > 0 ? `+${curAssign.brightness}` : curAssign.brightness}</span>
                    </div>
                    <input
                      id="slot-brightness-range"
                      type="range"
                      min={-40}
                      max={40}
                      step={2}
                      value={curAssign.brightness}
                      onChange={(e) =>
                        onUpdateSlot({ brightness: Number(e.target.value) })
                      }
                      className="w-full accent-[#6D1D3A] h-6 cursor-pointer"
                    />
                  </div>

                  <div className="bg-[#EFE2CE] border-2 border-[#3A231E]/40 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-display font-semibold">Mirror Foto Ini</span>
                    <button
                      type="button"
                      onClick={() => onUpdateSlot({ mirrored: !curAssign.mirrored })}
                      className={`whoops-btn whoops-btn-compact px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer ${
                        curAssign.mirrored ? 'whoops-btn-primary' : 'whoops-btn-ghost'
                      }`}
                    >
                      <FlipHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{curAssign.mirrored ? 'Mirrored' : 'Normal'}</span>
                    </button>
                  </div>
                </div>

                {filledCount > 1 && (
                  <div className="mt-3 flex items-center justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        onApplyStyleToAllSlots();
                        setAppliedAllNotice(true);
                        window.setTimeout(() => setAppliedAllNotice(false), 1800);
                      }}
                      className="whoops-btn whoops-btn-ghost whoops-btn-compact px-3 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Layers className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        {appliedAllNotice
                          ? 'Filter Diterapkan ke Semua Slot!'
                          : 'Samakan Filter Ini ke Semua Slot'}
                      </span>
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Stickers */}
          {stickers.length > 0 && (
            <div className="whoops-card p-4" data-sticker-keep>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div>
                  <h2 className="font-display font-bold text-base sm:text-lg text-[#3A231E] inline-flex items-center gap-1.5">
                    <StickerIcon className="w-4.5 h-4.5" aria-hidden="true" />
                    3. Tambah Stiker
                  </h2>
                  <p className="text-xs text-[#61433B]">
                    Ketuk stiker untuk menempel di frame (boleh sebanyak apa pun). Seret stiker di
                    preview kiri untuk atur posisinya.
                  </p>
                </div>
                {placedStickers.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="px-2 py-0.5 rounded-lg bg-[#F3D2DB] border border-[#3A231E] text-[11px] font-display font-bold text-[#6D1D3A] tabular-nums">
                      {placedStickers.length} terpasang
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setPlacedStickers([]);
                        setSelectedStickerUid(null);
                      }}
                      className="whoops-btn whoops-btn-ghost whoops-btn-compact px-2.5 py-1.5 text-xs text-[#6D1D3A] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Hapus Semua</span>
                    </button>
                  </div>
                )}
              </div>

              {stickerCategories.length > 1 && (
                <div className="flex gap-1.5 overflow-x-auto whoops-scroll pb-2 mb-1" role="tablist">
                  {[ALL_STICKER_CATEGORIES, ...stickerCategories].map((cat) => {
                    const active = stickerCategory.toLowerCase() === cat.toLowerCase();
                    return (
                      <button
                        key={cat}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setStickerCategory(cat)}
                        className={`shrink-0 px-3 py-1.5 rounded-full border-2 text-xs font-display font-semibold cursor-pointer transition-colors ${
                          active
                            ? 'bg-[#6D1D3A] text-[#FDF7EE] border-[#3A231E]'
                            : 'bg-[#FDF7EE] text-[#3A231E] border-[#3A231E]/40 hover:bg-[#EFE2CE]'
                        }`}
                      >
                        {cat === ALL_STICKER_CATEGORIES ? 'Semua' : cat}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="grid grid-cols-4 sm:grid-cols-5 lg:grid-cols-6 gap-2">
                {visibleStickers.map((st) => {
                  const usedCount = placedStickers.filter((p) => p.stickerId === st.id).length;
                  return (
                    <motion.button
                      key={st.id}
                      type="button"
                      whileTap={{ scale: 0.92 }}
                      disabled={addingStickerId !== null}
                      onClick={() => void handleAddSticker(st)}
                      aria-label={`Tambah stiker ${st.name}`}
                      title={st.name}
                      className="relative aspect-square rounded-xl border-2 border-[#3A231E]/70 whoops-sticker-bg p-1.5 cursor-pointer hover:-translate-y-0.5 transition-transform disabled:cursor-wait"
                    >
                      <img
                        src={st.imageData}
                        alt=""
                        draggable={false}
                        loading="lazy"
                        className="w-full h-full object-contain pointer-events-none select-none"
                      />
                      {usedCount > 0 && (
                        <span className="absolute -top-1.5 -right-1.5 min-w-5 h-5 px-1 rounded-full bg-[#6D1D3A] text-[#FDF7EE] border border-[#FDF7EE] text-[10px] font-display font-bold flex items-center justify-center tabular-nums">
                          {usedCount}
                        </span>
                      )}
                    </motion.button>
                  );
                })}
              </div>

              {selectedSticker && (
                <div className="mt-3.5 bg-[#EFE2CE] border-2 border-[#3A231E]/40 rounded-xl px-3.5 py-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-display font-bold text-[#3A231E]">
                      Stiker terpilih
                    </span>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => duplicateSticker(selectedSticker.uid)}
                        className="whoops-btn whoops-btn-ghost whoops-btn-compact px-2.5 py-1 text-xs inline-flex items-center gap-1 cursor-pointer"
                      >
                        <CopyPlus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Duplikat</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeSticker(selectedSticker.uid)}
                        className="whoops-btn whoops-btn-ghost whoops-btn-compact px-2.5 py-1 text-xs text-[#6D1D3A] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Hapus</span>
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <div className="flex justify-between text-xs font-display font-semibold mb-1 tabular-nums">
                        <label htmlFor="sticker-size-range">Ukuran</label>
                        <span>{Math.round(selectedSticker.width * 100)}%</span>
                      </div>
                      <input
                        id="sticker-size-range"
                        type="range"
                        min={Math.round(STICKER_MIN_WIDTH * 100)}
                        max={Math.round(STICKER_MAX_WIDTH * 100)}
                        step={1}
                        value={Math.round(selectedSticker.width * 100)}
                        onChange={(e) =>
                          updateSticker(selectedSticker.uid, {
                            width: clampStickerWidth(Number(e.target.value) / 100),
                          })
                        }
                        className="w-full accent-[#6D1D3A] h-6 cursor-pointer"
                      />
                    </div>
                    <div>
                      <div className="flex justify-between text-xs font-display font-semibold mb-1 tabular-nums">
                        <label htmlFor="sticker-rotate-range">Putar</label>
                        <span>{Math.round(selectedSticker.rotation)}°</span>
                      </div>
                      <input
                        id="sticker-rotate-range"
                        type="range"
                        min={-180}
                        max={180}
                        step={1}
                        value={Math.round(selectedSticker.rotation)}
                        onChange={(e) =>
                          updateSticker(selectedSticker.uid, {
                            rotation: normalizeRotation(Number(e.target.value)),
                          })
                        }
                        className="w-full accent-[#6D1D3A] h-6 cursor-pointer"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Pinned Bottom Action Bar inside Right Column */}
        <div className="shrink-0 pt-3 border-t-2 border-[#3A231E]/15 flex flex-wrap items-center justify-between gap-3 bg-[#FDF7EE]">
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1" aria-hidden="true">
              {assignments.map((a) => (
                <span
                  key={a.slotIndex}
                  className={`w-2.5 h-2.5 rounded-full border border-[#3A231E] transition-colors ${
                    a.photoId ? 'bg-[#6D1D3A]' : 'bg-[#EFE2CE]'
                  }`}
                />
              ))}
            </div>
            <span className="text-xs font-display font-semibold text-[#61433B] tabular-nums">
              {filledCount < slotCount
                ? `Isi ${slotCount - filledCount} slot lagi untuk lanjut`
                : `Semua ${slotCount} slot siap!`}
            </span>
          </div>

          <motion.button
            type="button"
            whileTap={{ scale: 0.97 }}
            onClick={onGoFinalPreview}
            disabled={filledCount < slotCount}
            className="whoops-btn whoops-btn-primary px-6 py-3 text-sm sm:text-base cursor-pointer ml-auto"
          >
            Lihat Final Preview ({filledCount}/{slotCount})
          </motion.button>
        </div>
      </div>

      {/* Floating Touch/Pointer Drag Ghost */}
      {pointerDrag && (
        <div
          className="fixed pointer-events-none z-50 w-24 rounded-xl overflow-hidden border-2 border-[#6D1D3A] shadow-[4px_4px_0_#3A231E] -translate-x-1/2 -translate-y-1/2 rotate-3 opacity-95"
          style={{ left: pointerDrag.x, top: pointerDrag.y, aspectRatio: String(slotAspectRatio) }}
        >
          <img src={pointerDrag.previewUrl} alt="" className="w-full h-full object-cover" />
        </div>
      )}
    </section>
  );
}
