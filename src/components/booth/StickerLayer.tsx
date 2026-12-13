import { useRef, useState } from 'react';
import { Scaling, X } from 'lucide-react';
import type { PlacedSticker } from '../../types';
import {
  clampStickerCenter,
  clampStickerWidth,
  normalizeRotation,
} from '../../utils/stickers';

interface StickerLayerProps {
  stickers: PlacedSticker[];
  selectedUid: string | null;
  onSelect: (uid: string | null) => void;
  /** Called once per gesture (on release) so dragging stays smooth on the iPad. */
  onCommit: (uid: string, patch: Partial<PlacedSticker>, bringToFront: boolean) => void;
  onRemove: (uid: string) => void;
}

type Gesture = {
  mode: 'move' | 'transform';
  uid: string;
  pointerId: number;
  startX: number;
  startY: number;
  orig: PlacedSticker;
  rect: DOMRect;
  startDist: number;
  startAngle: number;
  moved: boolean;
};

const ROTATION_SNAP_DEG = 4;

function snapRotation(deg: number): number {
  const norm = normalizeRotation(deg);
  for (const target of [-180, -90, 0, 90, 180]) {
    if (Math.abs(norm - target) <= ROTATION_SNAP_DEG) return target === -180 ? 180 : target;
  }
  return norm;
}

/**
 * Sticker overlay drawn on top of the 4R frame preview. Positions are fractions of the paper,
 * so the same values are used to draw the stickers into the final 1205x1795 composite.
 */
export function StickerLayer({
  stickers,
  selectedUid,
  onSelect,
  onCommit,
  onRemove,
}: StickerLayerProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const [live, setLive] = useState<{ uid: string; patch: Partial<PlacedSticker> } | null>(null);

  const beginGesture = (
    e: React.PointerEvent<HTMLElement>,
    sticker: PlacedSticker,
    mode: Gesture['mode']
  ) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const layer = layerRef.current;
    if (!layer) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = layer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    onSelect(sticker.uid);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Older Safari: window-level events still reach us through the layer.
    }

    const cx = rect.left + sticker.x * rect.width;
    const cy = rect.top + sticker.y * rect.height;
    gestureRef.current = {
      mode,
      uid: sticker.uid,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      orig: sticker,
      rect,
      startDist: Math.max(8, Math.hypot(e.clientX - cx, e.clientY - cy)),
      startAngle: Math.atan2(e.clientY - cy, e.clientX - cx),
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    e.preventDefault();

    const { rect, orig } = g;
    if (!g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 3) return;
    g.moved = true;

    if (g.mode === 'move') {
      const dx = (e.clientX - g.startX) / rect.width;
      const dy = (e.clientY - g.startY) / rect.height;
      setLive({
        uid: g.uid,
        patch: {
          x: clampStickerCenter(orig.x + dx),
          y: clampStickerCenter(orig.y + dy),
        },
      });
      return;
    }

    const cx = rect.left + orig.x * rect.width;
    const cy = rect.top + orig.y * rect.height;
    const dist = Math.max(8, Math.hypot(e.clientX - cx, e.clientY - cy));
    const angle = Math.atan2(e.clientY - cy, e.clientX - cx);
    setLive({
      uid: g.uid,
      patch: {
        width: clampStickerWidth(orig.width * (dist / g.startDist)),
        rotation: snapRotation(orig.rotation + ((angle - g.startAngle) * 180) / Math.PI),
      },
    });
  };

  const endGesture = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    gestureRef.current = null;
    const patch = live && live.uid === g.uid ? live.patch : {};
    setLive(null);
    const isTop = stickers[stickers.length - 1]?.uid === g.uid;
    if (g.moved || !isTop) {
      onCommit(g.uid, g.moved ? patch : {}, !isTop);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, s: PlacedSticker) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    let patch: Partial<PlacedSticker> | null = null;
    if (e.key === 'ArrowLeft') patch = { x: clampStickerCenter(s.x - step) };
    else if (e.key === 'ArrowRight') patch = { x: clampStickerCenter(s.x + step) };
    else if (e.key === 'ArrowUp') patch = { y: clampStickerCenter(s.y - step) };
    else if (e.key === 'ArrowDown') patch = { y: clampStickerCenter(s.y + step) };
    else if (e.key === '+' || e.key === '=') patch = { width: clampStickerWidth(s.width * 1.08) };
    else if (e.key === '-') patch = { width: clampStickerWidth(s.width / 1.08) };
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      onRemove(s.uid);
      return;
    }
    if (patch) {
      e.preventDefault();
      onSelect(s.uid);
      onCommit(s.uid, patch, false);
    }
  };

  return (
    <div
      ref={layerRef}
      className="absolute inset-0 z-30 pointer-events-none"
      onPointerMove={handlePointerMove}
      onPointerUp={endGesture}
      onPointerCancel={endGesture}
    >
      {stickers.map((base, idx) => {
        const s = live && live.uid === base.uid ? { ...base, ...live.patch } : base;
        const isSelected = selectedUid === s.uid;
        return (
          <div
            key={s.uid}
            data-sticker-keep
            role="button"
            tabIndex={0}
            aria-label={`Stiker ${idx + 1}. Seret untuk memindahkan.`}
            aria-pressed={isSelected}
            onPointerDown={(e) => beginGesture(e, base, 'move')}
            onKeyDown={(e) => handleKeyDown(e, base)}
            onFocus={() => onSelect(s.uid)}
            className="absolute pointer-events-auto cursor-grab active:cursor-grabbing select-none outline-none"
            style={{
              left: `${s.x * 100}%`,
              top: `${s.y * 100}%`,
              width: `${s.width * 100}%`,
              transform: `translate(-50%, -50%) rotate(${s.rotation}deg)`,
              zIndex: idx + 1,
              touchAction: 'none',
              WebkitTouchCallout: 'none',
              WebkitUserSelect: 'none',
            }}
          >
            <img
              src={s.src}
              alt=""
              draggable={false}
              className="block w-full h-auto pointer-events-none select-none"
              style={{ WebkitUserDrag: 'none' } as React.CSSProperties}
            />

            {isSelected && (
              <>
                <span
                  aria-hidden="true"
                  className="absolute -inset-1 rounded-md border-2 border-dashed border-[#6D1D3A] pointer-events-none"
                  style={{ boxShadow: '0 0 0 1.5px #FDF7EE' }}
                />
                <button
                  type="button"
                  aria-label="Hapus stiker ini"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemove(s.uid);
                  }}
                  className="absolute -top-3.5 -left-3.5 w-7 h-7 rounded-full bg-[#6D1D3A] text-[#FDF7EE] border-2 border-[#FDF7EE] shadow-[1px_1px_0_#3A231E] flex items-center justify-center cursor-pointer"
                  style={{ touchAction: 'none' }}
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
                <span
                  role="presentation"
                  title="Tarik untuk ubah ukuran & putar"
                  onPointerDown={(e) => beginGesture(e, base, 'transform')}
                  className="absolute -bottom-3.5 -right-3.5 w-7 h-7 rounded-full bg-[#FDF7EE] text-[#6D1D3A] border-2 border-[#6D1D3A] shadow-[1px_1px_0_#3A231E] flex items-center justify-center cursor-nwse-resize"
                  style={{ touchAction: 'none' }}
                >
                  <Scaling className="w-3.5 h-3.5" aria-hidden="true" />
                </span>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
