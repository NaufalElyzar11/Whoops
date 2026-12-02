import type { GoogleDriveConfig, PhotoboothOrder, RawPhotoPayload } from '../types';
import {
  getDataUrlImageSize,
  MIN_HD_4R_HEIGHT,
  MIN_HD_4R_WIDTH,
} from '../utils/canvasEngine';

export interface GDriveUploadFile {
  filename: string;
  mimeType: string;
  base64: string;
}

export interface GDriveUploadResult {
  folderId: string;
  folderUrl: string;
  fileCount: number;
  sharingWarning?: string;
}

export interface GDriveUploadProgress {
  uploadedFiles: number;
  totalFiles: number;
}

const MAX_BATCH_BASE64_CHARS = 1_800_000;
const MAX_BATCH_FILES = 2;

export function extractGoogleDriveFolderId(raw: string): string {
  const val = raw.trim();
  if (!val) return '';
  const folderMatch = val.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (folderMatch?.[1]) return folderMatch[1];
  const idMatch = val.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idMatch?.[1]) return idMatch[1];
  return val;
}

export function validateAppsScriptWebAppUrl(raw: string): string {
  const cleanUrl = raw.trim();
  if (!cleanUrl) {
    throw new Error('URL Web App Google Apps Script belum diisi.');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cleanUrl);
  } catch {
    throw new Error('Format URL Web App tidak valid. Harus diawali https://script.google.com/...');
  }

  if (parsedUrl.hostname !== 'script.google.com') {
    throw new Error('URL Web App harus berasal dari domain script.google.com.');
  }

  if (parsedUrl.pathname.includes('/home/projects/') || parsedUrl.pathname.endsWith('/edit')) {
    throw new Error(
      'Ini URL editor Apps Script, bukan URL Web App. Klik Deploy -> Manage deployments lalu salin URL yang berakhiran /exec.'
    );
  }

  if (parsedUrl.pathname.endsWith('/dev')) {
    throw new Error(
      'URL berakhiran /dev hanya untuk uji internal Google. Gunakan URL Web App resmi yang berakhiran /exec.'
    );
  }

  if (!parsedUrl.pathname.endsWith('/exec')) {
    throw new Error('URL Web App Google Apps Script harus berakhiran /exec.');
  }

  return cleanUrl;
}

function parseDataUrlParts(dataUrl: string): { mimeType: string; base64: string } | null {
  const idx = dataUrl.indexOf(',');
  if (idx === -1) return null;
  const header = dataUrl.slice(0, idx);
  const base64 = dataUrl.slice(idx + 1);
  if (!base64) return null;
  const match = header.match(/^data:([^;]+);base64$/i);
  return {
    mimeType: match?.[1] || 'image/png',
    base64,
  };
}

interface AppsScriptResponse {
  ok?: boolean;
  error?: string;
  message?: string;
  folderId?: string;
  folderUrl?: string;
  fileCount?: number;
  totalFiles?: number;
  sharingWarning?: string;
  version?: string;
}

/** Errors that are worth retrying automatically (network hiccups, Google rate limits, timeouts). */
class TransientAppsScriptError extends Error {}

const REQUEST_TIMEOUT_MS = 120_000;
const RETRY_DELAYS_MS = [2500, 7000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

const TRANSIENT_SCRIPT_ERROR =
  /timed out|timeout|too many|rate limit|service (error|unavailable)|try again|internal error|lock|server error|backend error/i;

async function postAppsScriptOnce(
  cleanUrl: string,
  body: Record<string, unknown>
): Promise<AppsScriptResponse> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    : null;

  let response: Response;
  try {
    // Send as text/plain JSON so Google Apps Script accepts cross-origin POST without CORS preflight errors
    response = await fetch(cleanUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(body),
      signal: controller?.signal,
    });
  } catch (err) {
    const aborted = err instanceof DOMException && err.name === 'AbortError';
    throw new TransientAppsScriptError(
      aborted
        ? 'Upload ke Google Drive terlalu lama (lebih dari 2 menit). Periksa Wi-Fi.'
        : 'Koneksi ke Google Apps Script terputus. Periksa Wi-Fi.'
    );
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }

  if (!response.ok) {
    const msg = `HTTP ${response.status} dari Google Apps Script.`;
    if (response.status >= 500 || response.status === 429) {
      throw new TransientAppsScriptError(msg);
    }
    throw new Error(msg);
  }

  const rawText = await response.text();
  if (rawText.trimStart().startsWith('<')) {
    throw new Error(
      'Apps Script membalas halaman HTML, bukan JSON. Pastikan Deploy diset "Execute as: Me", "Who has access: Anyone", dan izin Drive sudah di-Authorize.'
    );
  }

  let parsed: AppsScriptResponse;
  try {
    parsed = JSON.parse(rawText) as AppsScriptResponse;
  } catch {
    throw new TransientAppsScriptError('Respons Google Apps Script tidak dapat dibaca sebagai JSON.');
  }

  if (!parsed.ok) {
    const msg = parsed.error || 'Google Apps Script mengembalikan gagal.';
    if (TRANSIENT_SCRIPT_ERROR.test(msg)) throw new TransientAppsScriptError(msg);
    throw new Error(msg);
  }

  return parsed;
}

/** POST to the Apps Script Web App with a timeout and automatic retries for transient failures. */
async function postAppsScript(
  webAppUrl: string,
  body: Record<string, unknown>
): Promise<AppsScriptResponse> {
  const cleanUrl = validateAppsScriptWebAppUrl(webAppUrl);
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await postAppsScriptOnce(cleanUrl, body);
    } catch (err) {
      lastError = err;
      if (!(err instanceof TransientAppsScriptError) || attempt === RETRY_DELAYS_MS.length) {
        break;
      }
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function buildUploadBatches(files: GDriveUploadFile[]): GDriveUploadFile[][] {
  const batches: GDriveUploadFile[][] = [];
  let current: GDriveUploadFile[] = [];
  let currentBytes = 0;

  for (const file of files) {
    const fileChars = file.base64.length;
    const exceedsBatch =
      current.length >= MAX_BATCH_FILES ||
      (current.length > 0 && currentBytes + fileChars > MAX_BATCH_BASE64_CHARS);

    if (exceedsBatch) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }

    current.push(file);
    currentBytes += fileChars;
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

export async function testGoogleAppsScriptConnection(
  config: GoogleDriveConfig
): Promise<string> {
  const res = await postAppsScript(config.webAppUrl, {
    action: 'ping',
    secret: config.secretKey.trim(),
    rootFolderId: extractGoogleDriveFolderId(config.rootFolderId),
  });
  return res.message || 'Koneksi ke Google Apps Script berhasil.';
}

async function assertHd4R(dataUrl: string, label: string): Promise<void> {
  const size = await getDataUrlImageSize(dataUrl);
  if (!size) {
    throw new Error(`File ${label} rusak atau tidak bisa dibaca. Upload dibatalkan.`);
  }
  if (size.width < MIN_HD_4R_WIDTH || size.height < MIN_HD_4R_HEIGHT) {
    throw new Error(
      `File ${label} hanya ${size.width}x${size.height}px (bukan HD 4R). Upload dibatalkan supaya versi preview tidak masuk ke Google Drive.`
    );
  }
}

/**
 * Creates (or, with Code.gs v3, finds again) the order's Drive folder without sending any photo.
 * Doing this as its own small request means a retry can never spawn a second folder mid-upload.
 */
export async function ensureOrderDriveFolder(
  config: GoogleDriveConfig,
  order: Pick<PhotoboothOrder, 'id' | 'orderCode'>,
  existingFolderId?: string
): Promise<{ folderId: string; folderUrl: string; sharingWarning?: string }> {
  const res = await postAppsScript(config.webAppUrl, {
    action: 'ensure_folder',
    secret: config.secretKey.trim(),
    rootFolderId: extractGoogleDriveFolderId(config.rootFolderId),
    orderCode: order.orderCode,
    orderId: order.id,
    folderId: extractGoogleDriveFolderId(existingFolderId || ''),
    replaceExisting: true,
    files: [],
  });
  if (!res.folderUrl || !res.folderId) {
    throw new Error('Google Apps Script tidak mengembalikan link folder.');
  }
  return {
    folderId: res.folderId,
    folderUrl: res.folderUrl,
    sharingWarning: res.sharingWarning || undefined,
  };
}

export async function uploadOrderToGoogleDrive(
  config: GoogleDriveConfig,
  order: PhotoboothOrder,
  composite4RPng: string | null,
  rawPhotos: RawPhotoPayload[],
  existingFolderId?: string,
  onProgress?: (progress: GDriveUploadProgress) => void,
  onFolderReady?: (folder: { folderId: string; folderUrl: string }) => void,
  options?: { compositeLabel?: '4R' | 'DOODLE-4R'; isCancelled?: () => boolean }
): Promise<GDriveUploadResult> {
  if (!composite4RPng) {
    throw new Error('File 4R HD tidak tersedia. Upload ke Google Drive dibatalkan.');
  }
  await assertHd4R(composite4RPng, '4R');

  const files: GDriveUploadFile[] = [];
  const parsedComposite = parseDataUrlParts(composite4RPng);
  if (!parsedComposite) {
    throw new Error('File 4R HD rusak. Upload ke Google Drive dibatalkan.');
  }
  const compositeExt = parsedComposite.mimeType.includes('png') ? 'png' : 'jpg';
  const compositeLabel = options?.compositeLabel || '4R';
  files.push({
    filename: `WHOOPS-${order.orderCode}-${compositeLabel}-300DPI.${compositeExt}`,
    mimeType: parsedComposite.mimeType,
    base64: parsedComposite.base64,
  });

  rawPhotos.forEach((raw, idx) => {
    const parsed = parseDataUrlParts(raw.dataUrl);
    if (!parsed) return;
    const ext = parsed.mimeType.includes('png') ? 'png' : 'jpg';
    const baseName = (raw.filename?.trim() || `Pose-${String(idx + 1).padStart(2, '0')}`).replace(
      /\.(png|jpe?g)$/i,
      ''
    );
    files.push({
      filename: `${baseName}.${ext}`,
      mimeType: parsed.mimeType,
      base64: parsed.base64,
    });
  });

  const folder = await ensureOrderDriveFolder(
    config,
    order,
    existingFolderId || order.gdriveFolderId || ''
  );
  let sharingWarning = folder.sharingWarning || '';
  onFolderReady?.({ folderId: folder.folderId, folderUrl: folder.folderUrl });

  const cleanRootId = extractGoogleDriveFolderId(config.rootFolderId);
  let targetFolderId = folder.folderId;
  let targetFolderUrl = folder.folderUrl;
  let lastTotalFiles = 0;
  let uploadedSoFar = 0;

  const batches = buildUploadBatches(files);
  onProgress?.({ uploadedFiles: 0, totalFiles: files.length });

  for (const batch of batches) {
    if (options?.isCancelled?.()) {
      throw new Error('Upload Google Drive dibatalkan.');
    }
    const res = await postAppsScript(config.webAppUrl, {
      action: 'upload_order',
      secret: config.secretKey.trim(),
      rootFolderId: cleanRootId,
      orderCode: order.orderCode,
      orderId: order.id,
      folderId: targetFolderId,
      replaceExisting: true,
      files: batch,
    });

    if (!res.folderUrl || !res.folderId) {
      throw new Error('Google Apps Script tidak mengembalikan link folder.');
    }
    if (res.folderId !== targetFolderId) {
      // The folder vanished (trashed by someone) and the script made a new one: restart cleanly.
      throw new Error(
        'Folder Google Drive pesanan ini berubah saat upload (mungkin terhapus). Tekan Upload Ulang.'
      );
    }

    targetFolderId = res.folderId;
    targetFolderUrl = res.folderUrl;
    lastTotalFiles = res.totalFiles ?? uploadedSoFar + (res.fileCount ?? batch.length);
    if (res.sharingWarning) sharingWarning = res.sharingWarning;

    uploadedSoFar += batch.length;
    onProgress?.({ uploadedFiles: uploadedSoFar, totalFiles: files.length });
  }

  return {
    folderId: targetFolderId,
    folderUrl: targetFolderUrl,
    fileCount: lastTotalFiles || files.length,
    sharingWarning: sharingWarning || undefined,
  };
}

export async function uploadDoodleToGoogleDrive(
  config: GoogleDriveConfig,
  order: PhotoboothOrder,
  folderId: string | undefined,
  doodleFinalPng: string
): Promise<GDriveUploadResult> {
  await assertHd4R(doodleFinalPng, 'DOODLE-4R');
  const parsed = parseDataUrlParts(doodleFinalPng);
  if (!parsed) {
    throw new Error('Gambar hasil doodle tidak valid.');
  }

  const folder = await ensureOrderDriveFolder(config, order, folderId || order.gdriveFolderId || '');
  const ext = parsed.mimeType.includes('png') ? 'png' : 'jpg';
  const res = await postAppsScript(config.webAppUrl, {
    action: 'add_doodle',
    secret: config.secretKey.trim(),
    rootFolderId: extractGoogleDriveFolderId(config.rootFolderId),
    orderCode: order.orderCode,
    orderId: order.id,
    folderId: folder.folderId,
    replaceExisting: true,
    files: [
      {
        filename: `WHOOPS-${order.orderCode}-DOODLE-4R-300DPI.${ext}`,
        mimeType: parsed.mimeType,
        base64: parsed.base64,
      },
    ],
  });

  if (!res.folderUrl || !res.folderId) {
    throw new Error('Google Apps Script tidak mengembalikan link folder.');
  }

  return {
    folderId: res.folderId,
    folderUrl: res.folderUrl,
    fileCount: res.totalFiles ?? res.fileCount ?? 1,
    sharingWarning: res.sharingWarning || folder.sharingWarning || undefined,
  };
}

/**
 * Best-effort: moves a rejected order's folder to the Drive trash so unpaid photos are not left
 * behind a public link. Needs Code.gs v3 (older scripts simply ignore it).
 */
export async function trashOrderDriveFolder(
  config: GoogleDriveConfig,
  order: Pick<PhotoboothOrder, 'id' | 'orderCode'>,
  folderId: string
): Promise<boolean> {
  const cleanId = extractGoogleDriveFolderId(folderId);
  if (!config.webAppUrl.trim() || !cleanId) return false;
  try {
    const res = await postAppsScript(config.webAppUrl, {
      action: 'trash_folder',
      secret: config.secretKey.trim(),
      orderId: order.id,
      orderCode: order.orderCode,
      folderId: cleanId,
    });
    return Boolean(res.ok && (res as { trashed?: boolean }).trashed);
  } catch {
    return false;
  }
}
