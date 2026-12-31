// Cross-browser API helpers (supports Firefox Promises and Chrome callbacks)
const isFirefox = typeof browser !== 'undefined';
const browserAPI = isFirefox ? browser : chrome;

function callAPI(namespace, method, ...args) {
    if (isFirefox && browser[namespace] && typeof browser[namespace][method] === 'function') {
        return browser[namespace][method](...args);
    }
    return new Promise((resolve, reject) => {
        chrome[namespace][method](...args, (result) => {
            if (chrome.runtime && chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            } else {
                resolve(result);
            }
        });
    });
}

function storageGet(keys) {
    if (isFirefox && browser.storage && browser.storage.local) {
        return browser.storage.local.get(keys);
    }
    return new Promise((resolve, reject) => {
        chrome.storage.local.get(keys, (result) => {
            if (chrome.runtime && chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            } else {
                resolve(result || {});
            }
        });
    });
}

function storageSet(items) {
    if (isFirefox && browser.storage && browser.storage.local) {
        return browser.storage.local.set(items);
    }
    return new Promise((resolve, reject) => {
        chrome.storage.local.set(items, () => {
            if (chrome.runtime && chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            } else {
                resolve();
            }
        });
    });
}

// Active download tracking (for cancellation)
let activeDownloadId = null;

console.log('Udemy Course Downloader background script loaded');

// Sanitize an individual folder or file name segment (no path separators or traversal)
function sanitizeSegment(name, maxLength = 120, fallback = 'Untitled') {
    if (!name || typeof name !== 'string') return fallback;

    let clean = name
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^[\s.]+|[\s.]+$/g, '');

    if (clean.length > maxLength) {
        clean = clean.substring(0, maxLength).trim().replace(/[\s.]+$/g, '');
    }

    // Avoid Windows reserved filenames
    if (!clean || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(clean)) {
        clean = fallback;
    }

    return clean;
}

// Build a safe relative download path inside the user's Downloads folder
function buildDownloadPath({ filename, courseName, sectionName, organizeFolders = true, defaultExt = '.mp4' }) {
    const rawName = filename || `Udemy_Video${defaultExt}`;
    const extMatch = rawName.match(/\.(mp4|txt|html|md|pdf|srt|vtt)$/i);
    const ext = extMatch ? extMatch[0].toLowerCase() : defaultExt;
    const baseName = rawName.replace(/\.(mp4|txt|html|md|pdf|srt|vtt)$/i, '');

    const cleanFile = sanitizeSegment(baseName, 140, 'Udemy_Video') + ext;
    const parts = ['Udemy'];

    if (organizeFolders && courseName) {
        parts.push(sanitizeSegment(courseName, 80, 'Course'));
        if (sectionName) {
            parts.push(sanitizeSegment(sectionName, 80, 'Section'));
        }
    }

    parts.push(cleanFile);
    return parts.join('/');
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Update persisted download statistics and notify popup if open
async function updateStats(fileSize) {
    try {
        const stats = await storageGet(['downloadCount', 'downloadSize']);
        const newStats = {
            downloadCount: (stats.downloadCount || 0) + 1,
            downloadSize: (stats.downloadSize || 0) + (typeof fileSize === 'number' && fileSize > 0 ? fileSize : 0)
        };
        await storageSet(newStats);

        try {
            await callAPI('runtime', 'sendMessage', { action: 'updateStats', stats: newStats });
        } catch (_) {
            // Popup is not open; safe to ignore
        }
    } catch (error) {
        console.error('Error updating download statistics:', error);
    }
}

// Execute a single browser download attempt and wait until completion/error
function runSingleDownload(url, filepath) {
    return new Promise(async (resolve, reject) => {
        let keepAliveTimer = null;
        const stopKeepAlive = () => {
            if (keepAliveTimer !== null) {
                clearInterval(keepAliveTimer);
                keepAliveTimer = null;
            }
        };

        try {
            const downloadId = await callAPI('downloads', 'download', {
                url,
                filename: filepath,
                conflictAction: 'uniquify',
                saveAs: false
            });

            if (downloadId === undefined || downloadId === null) {
                reject(new Error('Invalid download ID'));
                return;
            }

            activeDownloadId = downloadId;

            // Keep MV3 service worker alive while a large video download is in progress
            if (typeof setInterval === 'function' && browserAPI.runtime && typeof browserAPI.runtime.getPlatformInfo === 'function') {
                keepAliveTimer = setInterval(() => {
                    try {
                        callAPI('runtime', 'getPlatformInfo').catch(() => {});
                    } catch (_) {}
                }, 20000);
            }

            function onChanged(delta) {
                if (delta.id !== downloadId) return;

                if (delta.state && delta.state.current === 'complete') {
                    stopKeepAlive();
                    browserAPI.downloads.onChanged.removeListener(onChanged);
                    if (activeDownloadId === downloadId) activeDownloadId = null;

                    callAPI('downloads', 'search', { id: downloadId })
                        .then((items) => {
                            const item = items && items[0];
                            const size = item ? (item.fileSize > 0 ? item.fileSize : item.totalBytes || 0) : 0;
                            resolve({ completed: true, fileSize: size, filename: filepath });
                        })
                        .catch(() => {
                            resolve({ completed: true, fileSize: 0, filename: filepath });
                        });
                } else if (delta.error) {
                    stopKeepAlive();
                    browserAPI.downloads.onChanged.removeListener(onChanged);
                    if (activeDownloadId === downloadId) activeDownloadId = null;

                    const errorMessage =
                        typeof delta.error === 'object' && delta.error !== null
                            ? delta.error.current || JSON.stringify(delta.error)
                            : String(delta.error);

                    if (errorMessage === 'USER_CANCELED') {
                        resolve({ canceled: true });
                    } else {
                        reject(new Error(`Download failed: ${errorMessage}`));
                    }
                }
            }

            browserAPI.downloads.onChanged.addListener(onChanged);
        } catch (error) {
            stopKeepAlive();
            reject(error);
        }
    });
}

// Download a URL with retries for transient failures
async function downloadWithRetry(url, filepath, maxRetries = 2) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const result = await runSingleDownload(url, filepath);
            if (result.canceled) {
                return result;
            }
            await updateStats(result.fileSize);
            return result;
        } catch (error) {
            lastError = error;
            console.error(`Download attempt ${attempt + 1}/${maxRetries + 1} failed for ${filepath}:`, error);
            if (attempt < maxRetries) {
                await wait(2000 * (attempt + 1));
            }
        }
    }
    throw lastError;
}

// Encode UTF-8 text to a base64 data URL (required in Chrome MV3 service workers where URL.createObjectURL is unavailable)
function textToDataUrl(text, mimeType) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return `data:${mimeType};base64,${btoa(binary)}`;
}

// Download text/HTML content (Blob URL in Firefox MV2, data URL in Chrome MV3 service worker)
async function downloadTextFile(textContent, filepath, mimeType = 'text/plain;charset=utf-8') {
    const byteLength = new TextEncoder().encode(textContent).byteLength;

    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const blob = new Blob([textContent], { type: mimeType });
        const blobUrl = URL.createObjectURL(blob);
        try {
            const result = await runSingleDownload(blobUrl, filepath);
            if (!result.canceled) {
                await updateStats(byteLength);
            }
            return result;
        } finally {
            setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
        }
    }

    const dataUrl = textToDataUrl(textContent, mimeType);
    const result = await runSingleDownload(dataUrl, filepath);
    if (!result.canceled) {
        await updateStats(byteLength);
    }
    return result;
}

// Message handler
browserAPI.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || !request.action) return false;

    if (request.action === 'downloadVideo') {
        const { url, title, filename, courseName, sectionName, organizeFolders = true } = request;
        if (!url) {
            sendResponse({ success: false, error: 'No URL provided' });
            return false;
        }

        const filepath = buildDownloadPath({
            filename: filename || title,
            courseName,
            sectionName,
            organizeFolders,
            defaultExt: '.mp4'
        });

        downloadWithRetry(url, filepath)
            .then((result) => {
                if (result.canceled) {
                    sendResponse({ success: true, canceled: true });
                } else {
                    sendResponse({ success: true, filename: filepath, fileSize: result.fileSize });
                }
            })
            .catch((error) => {
                sendResponse({ success: false, error: error.message || 'Download failed' });
            });

        return true;
    }

    if (request.action === 'downloadText') {
        const { content, title, filename, courseName, sectionName, organizeFolders = true, mimeType } = request;
        if (typeof content !== 'string') {
            sendResponse({ success: false, error: 'No text content provided' });
            return false;
        }

        const isHtml = (mimeType && mimeType.includes('text/html')) || /\.html$/i.test(filename || title || '');
        const filepath = buildDownloadPath({
            filename: filename || title,
            courseName,
            sectionName,
            organizeFolders,
            defaultExt: isHtml ? '.html' : '.txt'
        });

        downloadTextFile(content, filepath, mimeType || (isHtml ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8'))
            .then((result) => {
                if (result.canceled) {
                    sendResponse({ success: true, canceled: true });
                } else {
                    sendResponse({ success: true, filename: filepath });
                }
            })
            .catch((error) => {
                sendResponse({ success: false, error: error.message || 'Text download failed' });
            });

        return true;
    }

    if (request.action === 'cancelCurrentDownload') {
        if (activeDownloadId !== null) {
            const idToCancel = activeDownloadId;
            callAPI('downloads', 'cancel', idToCancel)
                .then(() => sendResponse({ success: true }))
                .catch((error) => sendResponse({ success: false, error: error.message }));
            return true;
        }
        sendResponse({ success: true });
        return false;
    }

    return false;
});
