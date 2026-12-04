import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import { addHistoryItem, getHistory, getSettings } from './storage';
import { resolveTeraboxLink } from './api';
import { SegmentedDownloader, probeRangeSupport, computeConnections } from './segmentedDownload';
import {
  setupNotificationChannel,
  showDownloadNotification,
  updateDownloadNotification,
  showDownloadCompleteNotification,
  showDownloadFailedNotification,
  dismissDownloadNotification,
} from './notificationManager';

async function getFreshDownloadUrl(item) {
  if (!item || !item.url) return null;
  try {
    const settings = await getSettings();
    const baseUrl = settings.apiBaseUrl || 'https://teraapi-six.vercel.app';
    console.log('[DownloadManager] Auto-refreshing expired CDN link for TeraBox URL:', item.url);
    const res = await resolveTeraboxLink(baseUrl, item.url);
    if (res && res.downloadUrl) {
      console.log('[DownloadManager] Fresh downloadUrl obtained:', res.downloadUrl.substring(0, 80));
      return {
        url: res.downloadUrl,
        headers: res.downloadHeaders || {},
      };
    }
  } catch (err) {
    console.warn('[DownloadManager] URL refresh failed:', err.message);
  }
  return null;
}

// In-memory mapping of active download instances and listeners
const activeInstances = {};
const listeners = {};
const lastProgressTime = {};

// Helper to format bytes
function formatBytes(bytes, decimals = 2) {
  if (bytes === 0 || !bytes || isNaN(bytes)) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  if (isNaN(i) || i < 0) return '0 B';
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

// Helper to parse size string (e.g. "480.22 MB") back to bytes
function parseSizeToBytes(sizeStr) {
  if (!sizeStr || typeof sizeStr !== 'string') return 0;
  const match = sizeStr.trim().match(/^([0-9.]+)\s*([A-Za-z]+)$/);
  if (!match) return 0;
  const value = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  const multipliers = {
    'B': 1,
    'KB': 1024,
    'MB': 1024 * 1024,
    'GB': 1024 * 1024 * 1024,
    'TB': 1024 * 1024 * 1024 * 1024
  };
  return value * (multipliers[unit] || 1);
}

// Helper to format remaining seconds into human-readable duration
function formatTimeRemaining(seconds) {
  if (!seconds || seconds <= 0 || isNaN(seconds)) return '--';
  const secs = Math.round(seconds);
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;

  if (d > 0) {
    return `${d}d ${h}h`;
  }
  if (h > 0) {
    return `${h}h ${m}m`;
  }
  if (m > 0) {
    return `${m}m ${s}s`;
  }
  return `${s}s`;
}

const PUBLIC_DIR_URI_KEY = '@teraapp/public_download_dir_uri';

function getMimeType(fileName) {
  const ext = (fileName || '').split('.').pop().toLowerCase();
  const mimeMap = {
    mp4: 'video/mp4',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    pdf: 'application/pdf',
    zip: 'application/zip',
    rar: 'application/x-rar-compressed',
    apk: 'application/vnd.android.package-archive',
  };
  return mimeMap[ext] || 'application/octet-stream';
}

function isMediaFile(fileName) {
  return /\.(mp4|mkv|avi|mov|webm|flv|mp3|wav|jpg|jpeg|png|webp)$/i.test(fileName || '');
}

// Save completed download to user-visible Media / Gallery ("Tera Downloader" album) or SAF
export async function saveToPublicDownloads(fileUri, fileName) {
  if (Platform.OS !== 'android') return null;

  // 1. For videos, photos, and audio: save directly to "Tera Downloader" Media album (zero folder-picking!)
  if (isMediaFile(fileName)) {
    try {
      const { status } = await MediaLibrary.requestPermissionsAsync(false);
      if (status !== 'granted') {
        console.log('[DownloadManager] MediaLibrary permission denied.');
        return null;
      }
      const asset = await MediaLibrary.createAssetAsync(fileUri);
      const album = await MediaLibrary.getAlbumAsync('Tera Downloader');
      if (album == null) {
        await MediaLibrary.createAlbumAsync('Tera Downloader', asset, false);
      } else {
        await MediaLibrary.addAssetsToAlbumAsync([asset], album, false);
      }
      console.log('[DownloadManager] Saved media to "Tera Downloader" album:', asset.uri);
      return asset.uri;
    } catch (mediaErr) {
      console.warn('[DownloadManager] MediaLibrary save failed:', mediaErr.message);
      return null;
    }
  }

  // 2. Fallback for non-media files (PDF, ZIP, APK, etc.) via SAF
  if (!FileSystem.StorageAccessFramework) return null;
  try {
    let dirUri = await AsyncStorage.getItem(PUBLIC_DIR_URI_KEY);
    if (!dirUri) {
      const initialUri = FileSystem.StorageAccessFramework.getUriForDirectoryInRoot('Download');
      const permissions = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync(initialUri);
      if (!permissions.granted) {
        console.log('[DownloadManager] SAF directory permission denied by user.');
        return null;
      }
      dirUri = permissions.directoryUri;
      await AsyncStorage.setItem(PUBLIC_DIR_URI_KEY, dirUri);
    }

    const mimeType = getMimeType(fileName);
    const destUri = await FileSystem.StorageAccessFramework.createFileAsync(dirUri, fileName, mimeType);
    const base64Data = await FileSystem.readAsStringAsync(fileUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    await FileSystem.StorageAccessFramework.writeAsStringAsync(destUri, base64Data, {
      encoding: FileSystem.EncodingType.Base64,
    });
    console.log('[DownloadManager] Saved file to public File Manager:', destUri);
    return destUri;
  } catch (err) {
    console.warn('[DownloadManager] Could not copy to public File Manager:', err.message);
    if (err.message && (err.message.includes('permission') || err.message.includes('ENOENT'))) {
      await AsyncStorage.removeItem(PUBLIC_DIR_URI_KEY).catch(() => {});
    }
    return null;
  }
}

// Notify all listeners of changes to an active download
function notifyListeners(id, data) {
  const inst = activeInstances[id];
  const fileName = inst?.name || data?.name || data?.fileName;
  const keys = [id, fileName].filter(Boolean);
  const notified = new Set();
  keys.forEach((key) => {
    if (listeners[key]) {
      listeners[key].forEach((cb) => {
        if (!notified.has(cb)) {
          notified.add(cb);
          try {
            cb({ ...data, id, fileName });
          } catch (e) {
            // ignore
          }
        }
      });
    }
  });
}

// Main progress callback used by the legacy single-connection downloader
function createProgressCallback(id, fileName, totalSizeStr, startTime) {
  let lastNotifUpdate = 0;
  return (progressEvent) => {
    lastProgressTime[id] = Date.now();
    const written = progressEvent.totalBytesWritten;
    let total = progressEvent.totalBytesExpectedToWrite;
    
    // Fallback if total bytes expected to write is missing or invalid from CDN
    if (!total || isNaN(total) || total <= 0) {
      total = parseSizeToBytes(totalSizeStr);
    }
    
    const now = Date.now();
    const elapsed = (now - startTime) / 1000;
    
    let speed = '0 KB/s';
    let timeRemaining = '--';
    if (elapsed > 0) {
      const bytesPerSec = written / elapsed;
      speed = formatBytes(bytesPerSec) + '/s';
      const remainingBytes = total - written;
      const remSeconds = bytesPerSec > 0 && remainingBytes > 0 ? remainingBytes / bytesPerSec : 0;
      timeRemaining = formatTimeRemaining(remSeconds);
    }

    const progress = total > 0 ? written / total : 0;
    const bytesWrittenStr = formatBytes(written);
    let totalBytesStr = formatBytes(total);
    if (!total || isNaN(total) || total <= 0 || totalBytesStr === '0 B' || totalBytesStr.includes('NaN')) {
      totalBytesStr = totalSizeStr || 'Unknown';
    }

    const update = {
      fileName,
      progress,
      downloadSpeed: speed,
      timeRemaining,
      bytesWritten: bytesWrittenStr,
      totalBytes: totalBytesStr,
      status: 'downloading',
    };

    notifyListeners(id, update);

    // Update notification every 2 seconds to avoid spam
    if (now - lastNotifUpdate > 2000) {
      lastNotifUpdate = now;
      updateDownloadNotification(id, fileName, progress, bytesWrittenStr, totalBytesStr, speed, timeRemaining);
    }
  };
}

// Legacy single-connection downloader (fallback / small files)
function runLegacy(id, name, fileUri, downloadUrl, downloadHeaders, size) {
  const startTime = Date.now();
  const download = FileSystem.createDownloadResumable(
    downloadUrl,
    fileUri,
    { headers: downloadHeaders },
    createProgressCallback(id, name, size, startTime)
  );

  activeInstances[id] = download;
  activeInstances[id].name = name;

  (async () => {
    try {
      const result = await download.downloadAsync();
      if (result) {
        if (result.status < 200 || result.status >= 300) {
          throw new Error(`Server returned HTTP status ${result.status}`);
        }
        await saveToPublicDownloads(fileUri, name);
        await updateHistoryStatus(id, 'downloaded', 1);
        notifyListeners(id, { status: 'downloaded', progress: 1, fileName: name });
        await showDownloadCompleteNotification(id, name);
        delete activeInstances[id];
        delete lastProgressTime[id];
      }
    } catch (e) {
      if (e.message && e.message.includes('paused')) {
        return;
      }
      await updateHistoryStatus(id, 'failed', 0);
      notifyListeners(id, { status: 'failed', progress: 0, error: e.message, fileName: name });
      await showDownloadFailedNotification(id, name);
      delete activeInstances[id];
      delete lastProgressTime[id];
    }
  })();
}

// Fast multi-connection (segmented) downloader for servers that support Range requests
function runSegmented(id, name, fileUri, downloadUrl, downloadHeaders, totalBytes, connections, size) {
  const startTime = Date.now();
  const progressCallback = createProgressCallback(id, name, size, startTime);

  const seg = new SegmentedDownloader({
    url: downloadUrl,
    fileUri,
    headers: downloadHeaders,
    totalBytes,
    connections,
    onProgress: (downloaded) => {
      progressCallback({
        totalBytesWritten: downloaded,
        totalBytesExpectedToWrite: totalBytes,
      });
    },
  });

  activeInstances[id] = {
    name,
    type: 'segmented',
    seg,
    pause: async () => {
      seg.pause();
      const resumeData = JSON.stringify({
        type: 'segmented',
        url: downloadUrl,
        fileUri,
        headers: downloadHeaders,
        totalBytes,
        connections,
      });
      await updateHistoryStatus(id, 'paused', null, resumeData);
      notifyListeners(id, { status: 'paused' });
      await dismissDownloadNotification(id);
    },
    cancel: async () => {
      seg.cancel();
      await seg.cleanupParts();
    },
  };

  (async () => {
    try {
      const result = await seg.start();
      if (result.status === 'completed') {
        await saveToPublicDownloads(fileUri, name);
        await updateHistoryStatus(id, 'downloaded', 1);
        notifyListeners(id, { status: 'downloaded', progress: 1 });
        await showDownloadCompleteNotification(id, name);
      }
      delete activeInstances[id];
    } catch (e) {
      if (seg.cancelled || seg.paused) {
        delete activeInstances[id];
        delete lastProgressTime[id];
        return;
      }
      // Segmented download failed — clean up parts and fall back to a single connection
      await seg.cleanupParts();
      try {
        await FileSystem.deleteAsync(fileUri, { idempotent: true });
      } catch (err) {
        // ignore
      }
      delete activeInstances[id];
      delete lastProgressTime[id];
      runLegacy(id, name, fileUri, downloadUrl, downloadHeaders, size);
    }
  })();
}

const DOWNLOAD_META_KEY = '@teraapp/download_metadata';

export async function saveDownloadMetadata(item) {
  try {
    const raw = await AsyncStorage.getItem(DOWNLOAD_META_KEY);
    const map = raw ? JSON.parse(raw) : {};
    if (item && item.name) {
      map[item.name] = {
        name: item.name,
        size: item.size || 'Unknown',
        thumbnail: item.thumbnail || '',
        folderName: item.folderName || '',
        url: item.url || '',
        downloadedAt: item.downloadedAt || new Date().toISOString(),
      };
      await AsyncStorage.setItem(DOWNLOAD_META_KEY, JSON.stringify(map));
    }
  } catch (e) {}
}

export async function getDownloadMetadata() {
  try {
    const raw = await AsyncStorage.getItem(DOWNLOAD_META_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

export async function startDownload(name, downloadUrl, size = 'Unknown', thumbnail = '', downloadHeaders = {}, folderName = '', shareUrl = '') {
  const safeName = name.replace(/[^\w\-. ]/g, '_');
  const fileUri = FileSystem.documentDirectory + safeName;
  const id = String(Date.now());

  // Add a new entry to the history table as downloading and sync with Cloud
  const historyItem = {
    id,
    name,
    size,
    url: shareUrl || downloadUrl,
    dlink: downloadUrl,
    thumbnail,
    status: 'downloading',
    progress: 0,
    downloadedAt: new Date().toISOString(),
    downloadHeaders: JSON.stringify(downloadHeaders),
    folderName: folderName || '',
  };

  await saveDownloadMetadata(historyItem);
  await addHistoryItem(historyItem);

  // Ensure Android Notification Channel is created and initialized
  await setupNotificationChannel();

  // Show initial notification
  await showDownloadNotification(id, name, 0);

  // Try a fast segmented (multi-connection) download when the server supports Range requests
  // Disable segmented downloading for proxy URLs to prevent Hostinger LiteSpeed 403 concurrent connection blocks
  const isProxied = downloadUrl.includes('download.php');
  const probe = !isProxied ? await probeRangeSupport(downloadUrl, downloadHeaders) : { supported: false };
  if (probe.supported && probe.total > 0) {
    const connections = computeConnections(probe.total);
    if (connections > 1) {
      runSegmented(id, name, fileUri, probe.url || downloadUrl, downloadHeaders, probe.total, connections, size);
      return id;
    }
  }

  runLegacy(id, name, fileUri, downloadUrl, downloadHeaders, size);
  return id;
}

export async function pauseDownload(id) {
  const inst = activeInstances[id];
  if (!inst) return;

  if (inst.type === 'segmented') {
    try {
      await inst.pause();
    } catch (e) {
      console.error('Failed to pause download:', e);
    }
    return;
  }

  try {
    const pauseResult = await inst.pauseAsync();
    // Save resumeData to the history item so we can resume later
    await updateHistoryStatus(id, 'paused', null, JSON.stringify(pauseResult));
    notifyListeners(id, { status: 'paused' });
    await dismissDownloadNotification(id);
  } catch (e) {
    console.error('Failed to pause download:', e);
  }
}

export async function resumeDownload(id) {
  // Read history item to get resumeData
  const history = await getHistory();
  const item = history.find((h) => h.id === id);
  if (!item || !item.resumeData) return;

  let resumeData = null;
  try {
    resumeData = JSON.parse(item.resumeData);
  } catch (e) {
    resumeData = null;
  }

  const resumeDataObj = (typeof resumeData === 'object' && resumeData !== null) ? resumeData : {};
  let targetUrl = resumeDataObj.url || item.dlink || item.download_url || item.url;
  let targetHeaders = resumeDataObj.headers || (item.downloadHeaders ? JSON.parse(item.downloadHeaders) : {});

  // Probe whether the saved CDN URL is still active or expired (HTTP 403 / 400)
  const probe = targetUrl ? await probeRangeSupport(targetUrl, targetHeaders) : { supported: false };
  if ((!probe.supported || probe.total <= 0) && item.url) {
    console.log('[DownloadManager] Saved CDN URL is expired or inaccessible. Auto-refreshing link from TeraBox API...');
    const fresh = await getFreshDownloadUrl(item);
    if (fresh && fresh.url) {
      targetUrl = fresh.url;
      targetHeaders = fresh.headers;
      if (resumeDataObj) {
        resumeDataObj.url = targetUrl;
        resumeDataObj.headers = targetHeaders;
        await updateHistoryStatus(id, 'paused', null, JSON.stringify(resumeDataObj));
      }
    }
  }

  // Resume a segmented download from its saved part files
  if (resumeDataObj && resumeDataObj.type === 'segmented' && resumeDataObj.totalBytes > 0) {
    const startTime = Date.now();
    const progressCallback = createProgressCallback(id, item.name, item.size, startTime);

    const seg = new SegmentedDownloader({
      url: targetUrl,
      fileUri: resumeDataObj.fileUri,
      headers: targetHeaders,
      totalBytes: resumeDataObj.totalBytes,
      connections: resumeDataObj.connections || computeConnections(resumeDataObj.totalBytes),
      onProgress: (downloaded) => {
        progressCallback({
          totalBytesWritten: downloaded,
          totalBytesExpectedToWrite: resumeDataObj.totalBytes,
        });
      },
    });

    activeInstances[id] = {
      type: 'segmented',
      seg,
      pause: async () => {
        seg.pause();
        await updateHistoryStatus(id, 'paused', null, JSON.stringify({
          ...resumeDataObj,
          url: targetUrl,
          headers: targetHeaders,
        }));
        notifyListeners(id, { status: 'paused' });
        await dismissDownloadNotification(id);
      },
      cancel: async () => {
        seg.cancel();
        await seg.cleanupParts();
      },
    };

    await updateHistoryStatus(id, 'downloading');
    notifyListeners(id, { status: 'downloading' });

    (async () => {
      try {
        const result = await seg.start();
        if (result.status === 'completed') {
          await saveToPublicDownloads(fileUri, item.name);
          await updateHistoryStatus(id, 'downloaded', 1);
          notifyListeners(id, { status: 'downloaded', progress: 1 });
          await showDownloadCompleteNotification(id, item.name);
        }
        delete activeInstances[id];
      } catch (e) {
        if (seg.cancelled || seg.paused) {
          delete activeInstances[id];
          return;
        }
        console.warn('[DownloadManager] Segmented download error during resume:', e.message);
        // Attempt URL refresh and retry before falling back
        const fresh = await getFreshDownloadUrl(item);
        if (fresh && fresh.url) {
          console.log('[DownloadManager] Retrying segmented resume with fresh URL...');
          runSegmented(id, item.name, resumeDataObj.fileUri, fresh.url, fresh.headers, resumeDataObj.totalBytes, resumeDataObj.connections || 4, item.size);
          return;
        }

        await seg.cleanupParts();
        try {
          await FileSystem.deleteAsync(resumeDataObj.fileUri, { idempotent: true });
        } catch (err) {}
        delete activeInstances[id];
        runLegacy(id, item.name, resumeDataObj.fileUri, targetUrl, targetHeaders, item.size);
      }
    })();
    return;
  }

  // Legacy single-connection resume
  try {
    const startTime = Date.now();
    const nativeResumeStr = typeof resumeDataObj.resumeData === 'string'
      ? resumeDataObj.resumeData
      : (typeof item.resumeData === 'string' ? item.resumeData : null);

    const downloadUrl = targetUrl;
    const fileUri = resumeDataObj.fileUri || (FileSystem.documentDirectory + item.name.replace(/[^\w\-. ]/g, '_'));
    const options = resumeDataObj.options || { headers: targetHeaders };

    const download = FileSystem.createDownloadResumable(
      downloadUrl,
      fileUri,
      options,
      createProgressCallback(id, item.name, item.size, startTime),
      nativeResumeStr
    );

    activeInstances[id] = download;
    await updateHistoryStatus(id, 'downloading');
    notifyListeners(id, { status: 'downloading' });

    (async () => {
      try {
        const result = await download.resumeAsync();
        if (result) {
          if (result.status < 200 || result.status >= 300) {
            throw new Error(`Server returned HTTP status ${result.status}`);
          }
          await updateHistoryStatus(id, 'downloaded', 1);
          notifyListeners(id, { status: 'downloaded', progress: 1 });
          await showDownloadCompleteNotification(id, item ? item.name : 'File');
          delete activeInstances[id];
        }
      } catch (e) {
        if (e.message && e.message.includes('paused')) {
          return;
        }
        await updateHistoryStatus(id, 'failed', 0);
        notifyListeners(id, { status: 'failed', progress: 0, error: e.message });
        await showDownloadFailedNotification(id, item ? item.name : 'File');
        delete activeInstances[id];
      }
    })();
  } catch (e) {
    console.error('Failed to resume download:', e);
  }
}

export async function cancelDownload(id) {
  const inst = activeInstances[id];
  if (inst) {
    try {
      if (inst.type === 'segmented') {
        inst.seg.cancel();
        await inst.seg.cleanupParts();
      } else {
        await inst.pauseAsync();
      }
    } catch (e) {
      // ignore
    }
  }

  // Remove the history item and local file
  const history = await getHistory();
  const item = history.find((h) => h.id === id);
  if (item) {
    const safeName = item.name.replace(/[^\w\-. ]/g, '_');
    const fileUri = FileSystem.documentDirectory + safeName;
    try {
      await FileSystem.deleteAsync(fileUri, { idempotent: true });
    } catch (e) {
      // ignore
    }
  }

  const next = history.filter((h) => h.id !== id);
  await AsyncStorage.setItem('@teraapp/history', JSON.stringify(next));

  notifyListeners(id, { status: 'cancelled' });
  await dismissDownloadNotification(id);
  delete activeInstances[id];
}

// Utility to update history database entry status
async function updateHistoryStatus(id, status, progress = null, resumeDataJson = null) {
  const history = await getHistory();
  const next = history.map((item) => {
    if (item.id === id) {
      const updated = { ...item, status };
      if (progress !== null) updated.progress = progress;
      if (resumeDataJson !== null) updated.resumeData = resumeDataJson;
      return updated;
    }
    return item;
  });
  await AsyncStorage.setItem('@teraapp/history', JSON.stringify(next));
}

// Register real-time progress callbacks
export function addDownloadListener(id, cb) {
  if (!id) return () => {};
  if (!listeners[id]) {
    listeners[id] = [];
  }
  listeners[id].push(cb);
  return () => removeDownloadListener(id, cb);
}

export function removeDownloadListener(id, cb) {
  if (id && listeners[id]) {
    listeners[id] = listeners[id].filter((x) => x !== cb);
  }
}

export function isDownloading(id) {
  return !!activeInstances[id];
}

// Stalled download auto-recovery mechanism (recovers background freezes)
export async function forcePauseDownload(id) {
  const inst = activeInstances[id];
  if (!inst) return;

  try {
    if (inst.type === 'segmented') {
      await inst.pause();
    } else {
      await inst.pauseAsync();
    }
  } catch (e) {
    console.log('[Manager] Direct native pause failed, applying manual cleanup:', e.message);
    // Manual recovery: Update state to paused
    await updateHistoryStatus(id, 'paused');
    notifyListeners(id, { status: 'paused' });
    await dismissDownloadNotification(id);
  } finally {
    delete activeInstances[id];
    delete lastProgressTime[id];
  }
}

export async function verifyActiveDownloads() {
  const now = Date.now();
  for (const id of Object.keys(activeInstances)) {
    const lastUpdate = lastProgressTime[id] || 0;
    // If no progress updates for more than 10 seconds, the download has stalled/frozen
    if (lastUpdate > 0 && now - lastUpdate > 10000) {
      console.log(`[Manager] Stalled background download detected: ${id}. Pausing/resetting.`);
      await forcePauseDownload(id);
    }
  }
}

