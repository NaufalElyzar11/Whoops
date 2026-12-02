// Google Apps Script Web App untuk WHOOPS! Photobooth (v3.0.0)
// Pasang di https://script.google.com menggunakan akun Google Drive studio.
//
// Perubahan v3 (dibanding v2):
// - 'ensure_folder': folder pesanan dibuat SEKALI per pesanan (dicatat per orderId), jadi upload ulang /
//   retry tidak lagi membuat folder ganda.
// - Kunci (LockService) saat membuat folder & mengganti file, mencegah file dobel bila ada 2 upload bersamaan.
// - 'trash_folder': memindahkan folder pesanan yang DITOLAK ke Sampah (hanya folder yang dibuat script ini).
// - File dengan nama sama tidak pernah dobel: versi lama dipindah ke Sampah sebelum versi baru disimpan.

var SCRIPT_SECRET = ''; // Opsional: isi kunci rahasia jika ingin membatasi akses (samakan dengan Admin Dashboard)
var DEFAULT_ROOT_FOLDER_ID = ''; // Opsional: ID atau URL folder induk Google Drive untuk menampung semua folder pesanan

var SCRIPT_VERSION = '3.0.0';
var ORDER_PROP_PREFIX = 'ord_';

function jsonOutput(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

function extractFolderId(rawValue) {
  var val = (rawValue || '').toString().trim();
  if (!val) return '';
  var folderMatch = val.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (folderMatch && folderMatch[1]) return folderMatch[1];
  var idMatch = val.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idMatch && idMatch[1]) return idMatch[1];
  return val;
}

function cleanOrderId(raw) {
  return (raw || '').toString().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
}

function getOrResolveTargetParent(rootFolderId) {
  var id = extractFolderId(rootFolderId) || extractFolderId(DEFAULT_ROOT_FOLDER_ID);
  if (!id) return DriveApp.getRootFolder();

  try {
    var folder = DriveApp.getFolderById(id);
    if (folder.isTrashed()) {
      throw new Error('Folder induk Google Drive berada di Sampah (Trash).');
    }
    return folder;
  } catch (err) {
    throw new Error(
      'Folder induk Google Drive (ID: ' +
        id +
        ') tidak ditemukan atau belum dapat diakses oleh akun Google Apps Script ini.'
    );
  }
}

function countActiveFiles(folder) {
  var count = 0;
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    if (!f.isTrashed()) count++;
  }
  return count;
}

function getActiveFolder(folderId) {
  if (!folderId) return null;
  try {
    var candidate = DriveApp.getFolderById(folderId);
    if (candidate && !candidate.isTrashed()) return candidate;
  } catch (err) {
    // Not found / no access
  }
  return null;
}

function rememberOrderFolder(orderId, folderId) {
  if (!orderId) return;
  try {
    PropertiesService.getScriptProperties().setProperty(ORDER_PROP_PREFIX + orderId, folderId);
  } catch (err) {
    // Property store full: folder still works, it just won't be de-duplicated on retry
  }
}

function lookupOrderFolder(orderId) {
  if (!orderId) return null;
  try {
    var id = PropertiesService.getScriptProperties().getProperty(ORDER_PROP_PREFIX + orderId);
    return id ? getActiveFolder(id) : null;
  } catch (err) {
    return null;
  }
}

function isFolderOwnedByScript(orderId, folderId) {
  if (!orderId || !folderId) return false;
  try {
    return PropertiesService.getScriptProperties().getProperty(ORDER_PROP_PREFIX + orderId) === folderId;
  } catch (err) {
    return false;
  }
}

// Returns { folder, sharingWarning }. Must be called while holding the script lock.
function resolveOrderFolder(body) {
  var orderId = cleanOrderId(body.orderId);
  var orderCode = (body.orderCode || 'WHP-ORDER').toString().replace(/[^a-zA-Z0-9_-]/g, '');

  var folder = getActiveFolder(extractFolderId(body.folderId));
  if (!folder) folder = lookupOrderFolder(orderId);

  var sharingWarning = '';
  if (!folder) {
    var parent = getOrResolveTargetParent(body.rootFolderId);
    var dateStamp = Utilities.formatDate(
      new Date(),
      Session.getScriptTimeZone() || 'Asia/Jakarta',
      'yyyy-MM-dd_HHmm'
    );
    folder = parent.createFolder('WHOOPS_' + dateStamp + '_' + orderCode);
    try {
      folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (shareErr) {
      sharingWarning =
        'Folder berhasil dibuat, tetapi izin link publik dibatasi oleh kebijakan akun Google ini.';
    }
  }
  rememberOrderFolder(orderId, folder.getId());
  return { folder: folder, sharingWarning: sharingWarning };
}

function doGet() {
  return jsonOutput({
    ok: true,
    service: 'WHOOPS! Photobooth Google Drive Uploader',
    version: SCRIPT_VERSION,
    hasSecret: Boolean(SCRIPT_SECRET),
    hasDefaultRootFolder: Boolean(extractFolderId(DEFAULT_ROOT_FOLDER_ID)),
    timestamp: new Date().toISOString(),
  });
}

function doPost(e) {
  var lock = null;
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonOutput({ ok: false, error: 'Payload kosong.' });
    }

    var body = JSON.parse(e.postData.contents);
    if (SCRIPT_SECRET && body.secret !== SCRIPT_SECRET) {
      return jsonOutput({ ok: false, error: 'Secret key tidak cocok.' });
    }

    var action = body.action || 'upload_order';

    if (action === 'ping') {
      var parentCheck = getOrResolveTargetParent(body.rootFolderId);
      return jsonOutput({
        ok: true,
        version: SCRIPT_VERSION,
        message: 'Terhubung ke Google Drive folder: ' + parentCheck.getName() + ' (script v' + SCRIPT_VERSION + ')',
        folderId: parentCheck.getId(),
        folderName: parentCheck.getName(),
      });
    }

    lock = LockService.getScriptLock();
    if (!lock.tryLock(25000)) {
      return jsonOutput({ ok: false, error: 'Server Google Drive sibuk (lock timeout), try again.' });
    }

    if (action === 'trash_folder') {
      var trashId = extractFolderId(body.folderId);
      var trashOrderId = cleanOrderId(body.orderId);
      if (!isFolderOwnedByScript(trashOrderId, trashId)) {
        return jsonOutput({ ok: true, trashed: false, version: SCRIPT_VERSION });
      }
      var toTrash = getActiveFolder(trashId);
      if (toTrash) toTrash.setTrashed(true);
      return jsonOutput({ ok: true, trashed: Boolean(toTrash), version: SCRIPT_VERSION });
    }

    var resolved = resolveOrderFolder(body);
    var folder = resolved.folder;

    var replaceExisting = body.replaceExisting !== false;
    var files = Array.isArray(body.files) ? body.files : [];
    var uploadedCount = 0;

    for (var i = 0; i < files.length; i++) {
      var item = files[i];
      if (!item || !item.base64) continue;
      var filename = (item.filename || ('WHOOPS-' + (i + 1) + '.png')).toString();

      var bytes = Utilities.base64Decode(item.base64);
      var blob = Utilities.newBlob(bytes, item.mimeType || 'image/png', filename);

      if (replaceExisting) {
        var existingFiles = folder.getFilesByName(filename);
        while (existingFiles.hasNext()) {
          existingFiles.next().setTrashed(true);
        }
      }
      folder.createFile(blob);
      uploadedCount++;
    }

    return jsonOutput({
      ok: true,
      version: SCRIPT_VERSION,
      folderId: folder.getId(),
      folderUrl: folder.getUrl(),
      fileCount: uploadedCount,
      totalFiles: countActiveFiles(folder),
      sharingWarning: resolved.sharingWarning,
    });
  } catch (err) {
    return jsonOutput({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  } finally {
    if (lock) {
      try {
        lock.releaseLock();
      } catch (releaseErr) {
        // ignore
      }
    }
  }
}
