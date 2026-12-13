import type { PhotoFrame, PlacedSticker, Sticker } from '../types';

/**
 * Stickers are stored as specially marked documents inside the existing `frames` Firestore
 * collection (same trick as vouchers inside `packages`), so the live security rules already allow
 * admin CRUD and booth reads without redeploying `firestore.rules`.
 *
 *  - `bg`        = 'STICKER'            (marker)
 *  - `category`  = 'STIKER:<kategori>'  (marker + the sticker's own category)
 *  - `overlayImageData` = the sticker image (PNG/WebP data URL, <= 750 KB by rule)
 */
export const STICKER_DOC_MARKER = 'STICKER';
export const STICKER_CATEGORY_PREFIX = 'STIKER:';
export const STICKER_ID_PREFIX = 'stk-';
export const DEFAULT_STICKER_CATEGORY = 'Umum';
/** Firestore rule caps overlayImageData at 750000 chars; keep a safety margin. */
export const MAX_STICKER_DATAURL_CHARS = 700_000;
/** Longest side of a stored sticker image (px). Enough for a sharp 4R print at typical sizes. */
export const STICKER_MAX_DIM = 600;

export const STICKER_MIN_WIDTH = 0.05;
export const STICKER_MAX_WIDTH = 0.95;
export const STICKER_DEFAULT_WIDTH = 0.26;

export function isStickerFrameDoc(frame: Pick<PhotoFrame, 'bg' | 'category'>): boolean {
  return (
    frame.bg === STICKER_DOC_MARKER ||
    (typeof frame.category === 'string' && frame.category.startsWith(STICKER_CATEGORY_PREFIX))
  );
}

export function normalizeStickerCategory(raw: string | null | undefined): string {
  const clean = (raw || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return clean || DEFAULT_STICKER_CATEGORY;
}

export function normalizeStickerName(raw: string | null | undefined): string {
  return (raw || '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Stiker';
}

export function frameDocToSticker(frame: PhotoFrame): Sticker {
  const rawCategory = frame.category?.startsWith(STICKER_CATEGORY_PREFIX)
    ? frame.category.slice(STICKER_CATEGORY_PREFIX.length)
    : frame.category;
  return {
    id: frame.id,
    name: normalizeStickerName(frame.name),
    category: normalizeStickerCategory(rawCategory),
    imageData: frame.overlayImageData || '',
    active: Boolean(frame.active),
    sortOrder: Number(frame.sortOrder) || 0,
    updatedAt: frame.updatedAt,
  };
}

/** Exactly the fields `isValidFrame` in firestore.rules accepts (updatedAt is added by the caller). */
export function stickerToFrameFields(sticker: Sticker) {
  return {
    name: normalizeStickerName(sticker.name),
    category: `${STICKER_CATEGORY_PREFIX}${normalizeStickerCategory(sticker.category)}`.slice(0, 50),
    type: 'image' as const,
    bg: STICKER_DOC_MARKER,
    trim: '#000000',
    labelColor: '#000000',
    overlayImageData: sticker.imageData.slice(0, 750000),
    active: Boolean(sticker.active),
    sortOrder: Math.max(0, Math.min(1000, Math.round(Number(sticker.sortOrder) || 0))),
  };
}

export function sortStickers(list: Sticker[]): Sticker[] {
  return [...list].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'id')
  );
}

export function newStickerId(): string {
  return `${STICKER_ID_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function newPlacedStickerUid(): string {
  return `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function clampStickerWidth(w: number): number {
  return Math.max(STICKER_MIN_WIDTH, Math.min(STICKER_MAX_WIDTH, Number(w) || STICKER_DEFAULT_WIDTH));
}

/** Keeps at least the sticker's center on the paper so it can always be grabbed again. */
export function clampStickerCenter(v: number): number {
  return Math.max(0, Math.min(1, Number(v) || 0.5));
}

export function normalizeRotation(deg: number): number {
  let d = Number(deg) || 0;
  while (d > 180) d -= 360;
  while (d <= -180) d += 360;
  return Math.round(d * 10) / 10;
}

export function getStickerCategories(list: Sticker[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of sortStickers(list)) {
    const c = normalizeStickerCategory(s.category);
    if (!seen.has(c.toLowerCase())) {
      seen.add(c.toLowerCase());
      out.push(c);
    }
  }
  return out;
}

export function createPlacedSticker(
  sticker: Pick<Sticker, 'id' | 'imageData'>,
  aspect: number,
  existingCount: number,
  canvasAspect: number
): PlacedSticker {
  // Fan new stickers out a little so several taps do not stack exactly on top of each other.
  const offsets = [
    [0, 0],
    [0.12, -0.08],
    [-0.12, 0.08],
    [0.12, 0.08],
    [-0.12, -0.08],
    [0, 0.14],
    [0, -0.14],
  ];
  const [ox, oy] = offsets[existingCount % offsets.length];
  const safeAspect = Math.max(0.1, Math.min(10, Number(aspect) || 1));
  // Very tall stickers start narrower so they still fit nicely on the 4R paper.
  const width = clampStickerWidth(
    Math.min(STICKER_DEFAULT_WIDTH, 0.4 / (safeAspect * canvasAspect))
  );
  return {
    uid: newPlacedStickerUid(),
    stickerId: sticker.id,
    src: sticker.imageData,
    x: clampStickerCenter(0.5 + ox),
    y: clampStickerCenter(0.45 + oy),
    width,
    aspect: safeAspect,
    rotation: 0,
  };
}

// ---------------- Image preparation (admin upload) ----------------

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Gambar stiker tidak bisa dibaca.'));
    img.src = src;
  });
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('File stiker gagal dibaca.'));
    reader.readAsDataURL(file);
  });
}

/** Finds the bounding box of non-transparent pixels so the sticker's handles hug the artwork. */
function findOpaqueBounds(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): { x: number; y: number; w: number; h: number } | null {
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch {
    return null;
  }
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (data[row + x * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0 || maxY < 0) return null;
  const pad = 2;
  const x = Math.max(0, minX - pad);
  const y = Math.max(0, minY - pad);
  return {
    x,
    y,
    w: Math.min(w, maxX + pad + 1) - x,
    h: Math.min(h, maxY + pad + 1) - y,
  };
}

export interface PreparedStickerImage {
  dataUrl: string;
  width: number;
  height: number;
}

/**
 * Turns an uploaded PNG/WebP/JPG/SVG (File/Blob or data URL) into a compact sticker image:
 * trims transparent margins, limits the longest side to STICKER_MAX_DIM px and re-encodes
 * (PNG first to keep transparency, then WebP, then smaller sizes) until it fits Firestore.
 */
export async function prepareStickerImage(
  source: Blob | string,
  maxDim = STICKER_MAX_DIM
): Promise<PreparedStickerImage> {
  const srcUrl = typeof source === 'string' ? source : await readFileAsDataUrl(source);
  if (!srcUrl) throw new Error('File stiker kosong.');
  const img = await loadImageElement(srcUrl);

  let natW = img.naturalWidth || img.width;
  let natH = img.naturalHeight || img.height;
  if (!natW || !natH) {
    // Some SVGs have no intrinsic size.
    natW = 512;
    natH = 512;
  }

  // 1) Draw at a generous working size and trim transparent margins.
  const workScale = Math.min(1, 1600 / Math.max(natW, natH));
  const workW = Math.max(1, Math.round(natW * workScale));
  const workH = Math.max(1, Math.round(natH * workScale));
  const work = document.createElement('canvas');
  work.width = workW;
  work.height = workH;
  const wctx = work.getContext('2d', { willReadFrequently: true });
  if (!wctx) throw new Error('Browser tidak mendukung canvas.');
  wctx.clearRect(0, 0, workW, workH);
  wctx.drawImage(img, 0, 0, workW, workH);
  const bounds = findOpaqueBounds(wctx, workW, workH) || { x: 0, y: 0, w: workW, h: workH };

  // 2) Encode at decreasing sizes until it fits.
  const sizes = [maxDim, 480, 384, 300, 220].filter((s) => s <= maxDim);
  for (const target of sizes) {
    const scale = Math.min(1, target / Math.max(bounds.w, bounds.h));
    const outW = Math.max(1, Math.round(bounds.w * scale));
    const outH = Math.max(1, Math.round(bounds.h * scale));
    const out = document.createElement('canvas');
    out.width = outW;
    out.height = outH;
    const octx = out.getContext('2d');
    if (!octx) break;
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.clearRect(0, 0, outW, outH);
    octx.drawImage(work, bounds.x, bounds.y, bounds.w, bounds.h, 0, 0, outW, outH);

    const png = out.toDataURL('image/png');
    if (png.length <= MAX_STICKER_DATAURL_CHARS) {
      return { dataUrl: png, width: outW, height: outH };
    }
    for (const q of [0.92, 0.85]) {
      const webp = out.toDataURL('image/webp', q);
      if (webp.startsWith('data:image/webp') && webp.length <= MAX_STICKER_DATAURL_CHARS) {
        return { dataUrl: webp, width: outW, height: outH };
      }
    }
  }
  throw new Error('Ukuran stiker terlalu besar. Coba gambar yang lebih sederhana/kecil.');
}

/** Reads a sticker's natural height/width ratio (used when a guest adds it to the frame). */
export async function getStickerAspect(src: string): Promise<number> {
  try {
    const img = await loadImageElement(src);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return 1;
    return h / w;
  } catch {
    return 1;
  }
}

export function fileNameToStickerName(fileName: string): string {
  const base = fileName.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ');
  return normalizeStickerName(base.charAt(0).toUpperCase() + base.slice(1));
}

// ---------------- Starter pack (original WHOOPS!-palette artwork) ----------------

const C = {
  burgundy: '#6D1D3A',
  pink: '#E4A3B3',
  pinkSoft: '#F3D2DB',
  rose: '#C97B90',
  cream: '#FDF7EE',
  beige: '#EFE2CE',
  brown: '#3A231E',
};

const FONT = "'Arial Rounded MT Bold','Trebuchet MS',Verdana,Arial,sans-serif";

function svgDoc(w: number, h: number, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w * 2}" height="${h * 2}" viewBox="0 0 ${w} ${h}">${body}</svg>`;
}

/** Shape with a white die-cut border and a dark outline (sticker look). */
function cutout(shape: (attrs: string) => string, fill: string): string {
  return (
    shape(`fill="#FFFFFF" stroke="#FFFFFF" stroke-width="22" stroke-linejoin="round"`) +
    shape(`fill="${fill}" stroke="${C.brown}" stroke-width="6" stroke-linejoin="round"`)
  );
}

function starPoints(cx: number, cy: number, outer: number, inner: number, spikes: number): string {
  const pts: string[] = [];
  for (let i = 0; i < spikes * 2; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (Math.PI / spikes) * i - Math.PI / 2;
    pts.push(`${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`);
  }
  return pts.join(' ');
}

function textSticker(text: string, size: number, x: number, y: number, fill: string): string {
  return (
    `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central" font-family="${FONT}" font-weight="700" font-size="${size}" fill="${fill}" stroke="${C.cream}" stroke-width="5" paint-order="stroke" stroke-linejoin="round">${text}</text>`
  );
}

export interface StarterStickerDef {
  name: string;
  category: string;
  svg: string;
}

export const STARTER_STICKERS: StarterStickerDef[] = [
  {
    name: 'Hati',
    category: 'Lucu',
    svg: svgDoc(
      200,
      190,
      cutout(
        (a) =>
          `<path ${a} d="M100 168 C 42 126 16 92 30 58 C 43 28 82 24 100 54 C 118 24 157 28 170 58 C 184 92 158 126 100 168 Z"/>`,
        C.burgundy
      ) +
        `<path d="M52 64 C 58 48 74 44 84 50" fill="none" stroke="${C.pinkSoft}" stroke-width="9" stroke-linecap="round"/>`
    ),
  },
  {
    name: 'Bintang',
    category: 'Lucu',
    svg: svgDoc(
      200,
      200,
      cutout((a) => `<polygon ${a} points="${starPoints(100, 106, 84, 38, 5)}"/>`, C.pink) +
        `<circle cx="84" cy="104" r="6" fill="${C.brown}"/><circle cx="116" cy="104" r="6" fill="${C.brown}"/>` +
        `<path d="M88 120 Q100 130 112 120" fill="none" stroke="${C.brown}" stroke-width="5" stroke-linecap="round"/>`
    ),
  },
  {
    name: 'Kilau',
    category: 'Lucu',
    svg: svgDoc(
      200,
      200,
      cutout(
        (a) =>
          `<path ${a} d="M92 18 C 100 70 116 86 168 94 C 116 102 100 118 92 170 C 84 118 68 102 16 94 C 68 86 84 70 92 18 Z"/>`,
        C.cream
      ) +
        cutout(
          (a) =>
            `<path ${a} d="M160 130 C 163 148 168 153 186 156 C 168 159 163 164 160 182 C 157 164 152 159 134 156 C 152 153 157 148 160 130 Z"/>`,
          C.pink
        )
    ),
  },
  {
    name: 'Mahkota',
    category: 'Lucu',
    svg: svgDoc(
      200,
      180,
      cutout(
        (a) =>
          `<path ${a} d="M30 140 L22 56 L66 92 L100 34 L134 92 L178 56 L170 140 Z"/>`,
        C.pinkSoft
      ) +
        cutout((a) => `<rect ${a} x="28" y="136" width="144" height="24" rx="8"/>`, C.burgundy) +
        `<circle cx="22" cy="54" r="9" fill="${C.burgundy}" stroke="${C.brown}" stroke-width="4"/>` +
        `<circle cx="100" cy="32" r="10" fill="${C.burgundy}" stroke="${C.brown}" stroke-width="4"/>` +
        `<circle cx="178" cy="54" r="9" fill="${C.burgundy}" stroke="${C.brown}" stroke-width="4"/>` +
        `<circle cx="100" cy="108" r="11" fill="${C.cream}" stroke="${C.brown}" stroke-width="4"/>`
    ),
  },
  {
    name: 'Bunga',
    category: 'Lucu',
    svg: svgDoc(
      200,
      200,
      (() => {
        const petals = Array.from({ length: 5 }, (_, i) => {
          const a = (Math.PI * 2 * i) / 5 - Math.PI / 2;
          return [100 + 46 * Math.cos(a), 100 + 46 * Math.sin(a)];
        });
        const under = petals
          .map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="40" fill="#FFFFFF" stroke="#FFFFFF" stroke-width="22"/>`)
          .join('');
        const top = petals
          .map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="40" fill="${C.pink}" stroke="${C.brown}" stroke-width="6"/>`)
          .join('');
        return `${under}${top}<circle cx="100" cy="100" r="30" fill="${C.burgundy}" stroke="${C.brown}" stroke-width="6"/><circle cx="91" cy="91" r="7" fill="${C.pinkSoft}"/>`;
      })()
    ),
  },
  {
    name: 'Senyum',
    category: 'Lucu',
    svg: svgDoc(
      200,
      200,
      cutout((a) => `<circle ${a} cx="100" cy="100" r="80"/>`, C.pinkSoft) +
        `<ellipse cx="72" cy="88" rx="9" ry="13" fill="${C.brown}"/><ellipse cx="128" cy="88" rx="9" ry="13" fill="${C.brown}"/>` +
        `<ellipse cx="56" cy="118" rx="13" ry="8" fill="${C.pink}"/><ellipse cx="144" cy="118" rx="13" ry="8" fill="${C.pink}"/>` +
        `<path d="M70 122 Q100 152 130 122" fill="none" stroke="${C.brown}" stroke-width="7" stroke-linecap="round"/>`
    ),
  },
  {
    name: 'Bubble whoops!',
    category: 'Teks',
    svg: svgDoc(
      320,
      200,
      cutout(
        (a) =>
          `<path ${a} d="M60 24 H260 A44 44 0 0 1 304 68 V108 A44 44 0 0 1 260 152 H128 L82 186 L92 152 H60 A44 44 0 0 1 16 108 V68 A44 44 0 0 1 60 24 Z"/>`,
        C.cream
      ) + textSticker('whoops!', 60, 160, 88, C.burgundy)
    ),
  },
  {
    name: 'Besties',
    category: 'Teks',
    svg: svgDoc(
      300,
      130,
      cutout((a) => `<rect ${a} x="16" y="16" width="268" height="98" rx="49"/>`, C.burgundy) +
        `<text x="150" y="66" text-anchor="middle" dominant-baseline="central" font-family="${FONT}" font-weight="700" font-size="54" fill="${C.cream}">besties</text>`
    ),
  },
  {
    name: 'OMG!',
    category: 'Teks',
    svg: svgDoc(
      220,
      220,
      cutout((a) => `<polygon ${a} points="${starPoints(110, 110, 98, 74, 12)}"/>`, C.pink) +
        textSticker('OMG!', 40, 110, 112, C.burgundy)
    ),
  },
  {
    name: 'Love You',
    category: 'Teks',
    svg: svgDoc(
      300,
      150,
      cutout(
        (a) =>
          `<path ${a} d="M36 30 H264 A20 20 0 0 1 284 50 V100 A20 20 0 0 1 264 120 H36 A20 20 0 0 1 16 100 V50 A20 20 0 0 1 36 30 Z"/>`,
        C.pinkSoft
      ) +
        `<text x="150" y="76" text-anchor="middle" dominant-baseline="central" font-family="${FONT}" font-weight="700" font-size="46" fill="${C.burgundy}">love you</text>` +
        `<path d="M258 14 C 248 4 232 8 236 22 C 238 30 250 36 258 44 C 266 36 278 30 280 22 C 284 8 268 4 258 14 Z" fill="${C.burgundy}" stroke="#FFFFFF" stroke-width="4"/>`
    ),
  },
];

export function starterStickerSvgToBlob(def: StarterStickerDef): Blob {
  return new Blob([def.svg], { type: 'image/svg+xml;charset=utf-8' });
}

