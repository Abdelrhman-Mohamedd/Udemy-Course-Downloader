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

const QUALITY_OPTIONS = [
    { value: 'highest', label: 'Highest Available' },
    { value: '1080', label: '1080p (Full HD)' },
    { value: '720', label: '720p (HD)' },
    { value: '480', label: '480p (SD)' },
    { value: '360', label: '360p (Low)' },
    { value: 'lowest', label: 'Lowest Available' }
];

const QUIZ_FORMAT_OPTIONS = [
    { value: 'html', label: 'Interactive HTML (.html)' },
    { value: 'txt', label: 'Plain Text (.txt)' }
];

// Shared extension state within this tab
const state = {
    preferredQuality: 'highest',
    quizFormat: 'html',
    organizeFolders: true,
    courseInfo: null,
    curriculum: null, // Array of sections: { index, title, lectures: [...] }
    selectedIds: new Set(),
    isBulkRunning: false,
    cancelRequested: false,
    lastUrl: window.location.href,
    rowRefs: new Map(), // uid -> { row, checkbox, statusEl }
    sectionRefs: new Map(), // sectionIndex -> { checkbox, container, lectures }
    modalEl: null,
    progressPillEl: null
};

// Load persisted preferences
async function loadPreferences() {
    try {
        const prefs = await storageGet(['preferredQuality', 'quizFormat', 'organizeFolders']);
        if (prefs.preferredQuality) {
            state.preferredQuality = prefs.preferredQuality;
        }
        if (prefs.quizFormat === 'html' || prefs.quizFormat === 'txt') {
            state.quizFormat = prefs.quizFormat;
        }
        if (typeof prefs.organizeFolders === 'boolean') {
            state.organizeFolders = prefs.organizeFolders;
        }
    } catch (error) {
        console.warn('Could not load preferences:', error);
    }
}

// Keep preferences synced if changed in popup
if (browserAPI.storage && browserAPI.storage.onChanged) {
    browserAPI.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.preferredQuality && changes.preferredQuality.newValue) {
            state.preferredQuality = changes.preferredQuality.newValue;
            const select = document.getElementById('udemy-dl-quality-select');
            if (select) select.value = state.preferredQuality;
            updateInlineQualityBadge();
        }
        if (changes.quizFormat && (changes.quizFormat.newValue === 'html' || changes.quizFormat.newValue === 'txt')) {
            state.quizFormat = changes.quizFormat.newValue;
            const qSelect = document.getElementById('udemy-dl-quiz-format-select');
            if (qSelect) qSelect.value = state.quizFormat;
        }
        if (changes.organizeFolders && typeof changes.organizeFolders.newValue === 'boolean') {
            state.organizeFolders = changes.organizeFolders.newValue;
            const cb = document.getElementById('udemy-dl-organize-folders');
            if (cb) cb.checked = state.organizeFolders;
        }
    });
}

function debounce(func, waitMs) {
    let timeout;
    return function executedFunction(...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func(...args), waitMs);
    };
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(seconds) {
    if (!seconds || seconds <= 0) return '';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    if (mins >= 60) {
        const hrs = Math.floor(mins / 60);
        const remMins = mins % 60;
        return `${hrs}:${String(remMins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function padNumber(num, width = 2) {
    return String(num).padStart(width, '0');
}

// Inject extension styles once
function injectStyles() {
    if (document.getElementById('udemy-dl-styles')) return;

    const style = document.createElement('style');
    style.id = 'udemy-dl-styles';
    style.textContent = `
        @keyframes udemyDlSlideIn {
            from { transform: translateX(400px); opacity: 0; }
            to { transform: translateX(0); opacity: 1; }
        }
        @keyframes udemyDlSlideOut {
            from { transform: translateX(0); opacity: 1; }
            to { transform: translateX(400px); opacity: 0; }
        }
        @keyframes udemyDlFadeIn {
            from { opacity: 0; }
            to { opacity: 1; }
        }

        .udemy-dl-backdrop {
            position: fixed;
            inset: 0;
            background: rgba(16, 17, 20, 0.65);
            backdrop-filter: blur(3px);
            z-index: 999999;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
            animation: udemyDlFadeIn 0.15s ease-out;
        }
        .udemy-dl-backdrop.udemy-dl-hidden {
            display: none !important;
        }

        .udemy-dl-modal {
            width: 100%;
            max-width: 820px;
            max-height: 86vh;
            background: #ffffff;
            color: #2d2f31;
            border-radius: 12px;
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.35);
            display: flex;
            flex-direction: column;
            overflow: hidden;
            font-size: 14px;
            line-height: 1.4;
        }

        .udemy-dl-header {
            padding: 16px 20px;
            background: #1c1d1f;
            color: #ffffff;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
        }
        .udemy-dl-header-text {
            min-width: 0;
            flex: 1;
        }
        .udemy-dl-title {
            margin: 0;
            font-size: 17px;
            font-weight: 700;
            color: #ffffff;
        }
        .udemy-dl-subtitle {
            margin: 3px 0 0;
            font-size: 13px;
            color: #d1d7dc;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .udemy-dl-header-actions {
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .udemy-dl-icon-btn {
            background: rgba(255, 255, 255, 0.12);
            color: #ffffff;
            border: none;
            border-radius: 6px;
            padding: 6px 10px;
            font-size: 13px;
            font-weight: 600;
            cursor: pointer;
            transition: background 0.15s;
        }
        .udemy-dl-icon-btn:hover {
            background: rgba(255, 255, 255, 0.24);
        }

        .udemy-dl-toolbar {
            padding: 12px 20px;
            background: #f7f9fa;
            border-bottom: 1px solid #d1d7dc;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 10px;
        }
        .udemy-dl-control-group {
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .udemy-dl-label {
            font-weight: 600;
            font-size: 13px;
            color: #2d2f31;
            white-space: nowrap;
        }
        .udemy-dl-select,
        .udemy-dl-search {
            height: 34px;
            padding: 0 10px;
            border: 1px solid #9da3a8;
            border-radius: 6px;
            background: #ffffff;
            color: #2d2f31;
            font-size: 13px;
            outline: none;
        }
        .udemy-dl-select:focus,
        .udemy-dl-search:focus {
            border-color: #a435f0;
            box-shadow: 0 0 0 2px rgba(164, 53, 240, 0.15);
        }
        .udemy-dl-search {
            flex: 1;
            min-width: 170px;
        }
        .udemy-dl-toolbar-btns {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
            width: 100%;
            justify-content: space-between;
            padding-top: 4px;
        }
        .udemy-dl-toolbar-left {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
        }
        .udemy-dl-btn-small {
            background: #ffffff;
            color: #2d2f31;
            border: 1px solid #9da3a8;
            border-radius: 6px;
            padding: 5px 10px;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            transition: background 0.15s, border-color 0.15s;
        }
        .udemy-dl-btn-small:hover:not(:disabled) {
            background: #edeff0;
            border-color: #2d2f31;
        }
        .udemy-dl-btn-small:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        .udemy-dl-count-badge {
            font-size: 12px;
            font-weight: 700;
            color: #5624d0;
            background: #f0e6ff;
            padding: 4px 10px;
            border-radius: 999px;
        }

        .udemy-dl-body {
            flex: 1;
            overflow-y: auto;
            padding: 14px 20px;
            background: #ffffff;
        }
        .udemy-dl-state-msg {
            text-align: center;
            padding: 40px 20px;
            color: #6a6f73;
            font-size: 14px;
        }
        .udemy-dl-state-msg.udemy-dl-error {
            color: #b32d0f;
        }

        .udemy-dl-section {
            border: 1px solid #d1d7dc;
            border-radius: 8px;
            margin-bottom: 10px;
            overflow: hidden;
        }
        .udemy-dl-section-header {
            background: #f7f9fa;
            padding: 10px 12px;
            display: flex;
            align-items: center;
            gap: 10px;
            cursor: pointer;
            user-select: none;
            border-bottom: 1px solid #e4e8eb;
        }
        .udemy-dl-section-header:hover {
            background: #eef2f5;
        }
        .udemy-dl-section-title {
            flex: 1;
            font-weight: 700;
            font-size: 13px;
            color: #1c1d1f;
        }
        .udemy-dl-section-meta {
            font-size: 12px;
            color: #6a6f73;
            white-space: nowrap;
        }
        .udemy-dl-section-chevron {
            font-size: 12px;
            color: #6a6f73;
            transition: transform 0.15s;
        }
        .udemy-dl-section.collapsed .udemy-dl-section-chevron {
            transform: rotate(-90deg);
        }
        .udemy-dl-section.collapsed .udemy-dl-section-header {
            border-bottom: none;
        }
        .udemy-dl-section.collapsed .udemy-dl-lecture-list {
            display: none;
        }

        .udemy-dl-lecture-row {
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 8px 12px 8px 28px;
            border-bottom: 1px solid #f0f2f4;
            transition: background 0.1s;
        }
        .udemy-dl-lecture-row:last-child {
            border-bottom: none;
        }
        .udemy-dl-lecture-row:hover {
            background: #fafbfc;
        }
        .udemy-dl-lecture-row.udemy-dl-hidden {
            display: none;
        }
        .udemy-dl-lecture-label {
            flex: 1;
            min-width: 0;
            display: flex;
            align-items: center;
            gap: 8px;
            cursor: pointer;
        }
        .udemy-dl-lecture-title {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: 13px;
            color: #2d2f31;
        }
        .udemy-dl-type-pill {
            font-size: 11px;
            font-weight: 600;
            padding: 2px 6px;
            border-radius: 4px;
            white-space: nowrap;
        }
        .udemy-dl-type-video {
            background: #ede9fe;
            color: #5b21b6;
        }
        .udemy-dl-type-article {
            background: #e0f2fe;
            color: #0369a1;
        }
        .udemy-dl-type-quiz {
            background: #fef3c7;
            color: #b45309;
        }
        .udemy-dl-type-other {
            background: #f3f4f6;
            color: #6b7280;
        }
        .udemy-dl-duration {
            font-size: 12px;
            color: #6a6f73;
            white-space: nowrap;
        }
        .udemy-dl-status {
            font-size: 11px;
            font-weight: 600;
            padding: 2px 8px;
            border-radius: 999px;
            white-space: nowrap;
            display: none;
        }
        .udemy-dl-status.visible {
            display: inline-block;
        }
        .udemy-dl-status.queued { background: #f3f4f6; color: #4b5563; }
        .udemy-dl-status.active { background: #dbeafe; color: #1d4ed8; }
        .udemy-dl-status.done { background: #dcfce7; color: #15803d; }
        .udemy-dl-status.skipped { background: #fef3c7; color: #b45309; }
        .udemy-dl-status.error { background: #fee2e2; color: #b91c1c; }

        .udemy-dl-checkbox {
            width: 16px;
            height: 16px;
            accent-color: #a435f0;
            cursor: pointer;
            margin: 0;
            flex-shrink: 0;
        }

        .udemy-dl-footer {
            padding: 12px 20px;
            background: #f7f9fa;
            border-top: 1px solid #d1d7dc;
            display: flex;
            flex-direction: column;
            gap: 10px;
        }
        .udemy-dl-progress-wrap {
            display: none;
            flex-direction: column;
            gap: 5px;
        }
        .udemy-dl-progress-wrap.visible {
            display: flex;
        }
        .udemy-dl-progress-bar-bg {
            width: 100%;
            height: 8px;
            background: #e4e8eb;
            border-radius: 999px;
            overflow: hidden;
        }
        .udemy-dl-progress-bar-fill {
            height: 100%;
            width: 0%;
            background: linear-gradient(90deg, #a435f0, #5624d0);
            transition: width 0.25s ease;
        }
        .udemy-dl-progress-text {
            font-size: 12px;
            color: #2d2f31;
            font-weight: 600;
            display: flex;
            justify-content: space-between;
        }

        .udemy-dl-footer-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 10px;
        }
        .udemy-dl-folder-opt {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: 13px;
            color: #2d2f31;
            cursor: pointer;
            user-select: none;
        }
        .udemy-dl-footer-actions {
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .udemy-dl-btn-primary {
            background: #a435f0;
            color: #ffffff;
            border: none;
            border-radius: 6px;
            padding: 9px 16px;
            font-size: 13px;
            font-weight: 700;
            cursor: pointer;
            transition: background 0.15s;
        }
        .udemy-dl-btn-primary:hover:not(:disabled) {
            background: #8710d8;
        }
        .udemy-dl-btn-primary:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        .udemy-dl-btn-secondary {
            background: #1c1d1f;
            color: #ffffff;
            border: none;
            border-radius: 6px;
            padding: 9px 14px;
            font-size: 13px;
            font-weight: 700;
            cursor: pointer;
            transition: background 0.15s;
        }
        .udemy-dl-btn-secondary:hover:not(:disabled) {
            background: #3e4143;
        }
        .udemy-dl-btn-secondary:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        .udemy-dl-btn-danger {
            background: #dc2626;
            color: #ffffff;
            border: none;
            border-radius: 6px;
            padding: 9px 14px;
            font-size: 13px;
            font-weight: 700;
            cursor: pointer;
            display: none;
        }
        .udemy-dl-btn-danger.visible {
            display: inline-block;
        }
        .udemy-dl-btn-danger:hover {
            background: #b91c1c;
        }

        .udemy-dl-pill {
            position: fixed;
            bottom: 18px;
            left: 18px;
            z-index: 999998;
            background: #1c1d1f;
            color: #ffffff;
            border: 2px solid #a435f0;
            border-radius: 999px;
            padding: 9px 15px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
            font-size: 13px;
            font-weight: 600;
            cursor: pointer;
            box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
            display: none;
            align-items: center;
            gap: 8px;
        }
        .udemy-dl-pill.visible {
            display: flex;
        }
        .udemy-dl-pill:hover {
            background: #2d2f31;
        }

        /* Native-styled Download split button inside Udemy's dark top lecture header bar */
        .udemy-dl-header-wrap {
            position: relative;
            display: inline-flex;
            align-items: center;
            flex-shrink: 0;
            margin-left: 8px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
            z-index: 1000;
        }
        .udemy-dl-header-split {
            display: inline-flex;
            align-items: stretch;
            height: 36px;
            border-radius: 6px;
            border: 1px solid rgba(255, 255, 255, 0.42);
            background: rgba(255, 255, 255, 0.06);
            overflow: hidden;
            transition: border-color 0.15s ease, background 0.15s ease;
        }
        .udemy-dl-header-split:hover {
            border-color: #c084fc;
            background: rgba(164, 53, 240, 0.22);
        }
        .udemy-dl-header-main,
        .udemy-dl-header-caret {
            background: transparent;
            color: #ffffff;
            border: none;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-family: inherit;
            font-size: 13px;
            font-weight: 700;
            line-height: 1;
            transition: background 0.15s ease;
        }
        .udemy-dl-header-main {
            gap: 6px;
            padding: 0 12px;
            white-space: nowrap;
        }
        .udemy-dl-header-caret {
            padding: 0 8px;
            border-left: 1px solid rgba(255, 255, 255, 0.24);
            font-size: 11px;
        }
        .udemy-dl-header-main:hover,
        .udemy-dl-header-caret:hover {
            background: rgba(255, 255, 255, 0.12);
        }
        .udemy-dl-header-menu {
            position: absolute;
            top: 42px;
            right: 0;
            min-width: 225px;
            background: #1c1d1f;
            color: #ffffff;
            border: 1px solid #3e4143;
            border-radius: 8px;
            box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
            padding: 6px;
            display: none;
            flex-direction: column;
            gap: 4px;
            z-index: 100000;
        }
        .udemy-dl-header-menu.open {
            display: flex;
        }
        .udemy-dl-header-menu-item {
            width: 100%;
            text-align: left;
            background: transparent;
            color: #ffffff;
            border: none;
            border-radius: 6px;
            padding: 8px 10px;
            font-family: inherit;
            font-size: 13px;
            font-weight: 600;
            cursor: pointer;
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .udemy-dl-header-menu-item:hover {
            background: #a435f0;
            color: #ffffff;
        }
        .udemy-dl-header-menu-meta {
            padding: 6px 10px 4px;
            margin-top: 2px;
            border-top: 1px solid #333539;
            font-size: 11px;
            color: #b4b9be;
            display: flex;
            justify-content: space-between;
        }

        /* Non-intrusive inline bar placed in-flow below the video player (above lecture tabs) */
        .udemy-dl-inline-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 10px;
            margin: 12px 24px 4px;
            padding: 8px 14px;
            background: #f7f9fa;
            border: 1px solid #d1d7dc;
            border-radius: 8px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
        }
        .udemy-dl-inline-brand {
            display: flex;
            align-items: center;
            gap: 8px;
            font-size: 13px;
            font-weight: 700;
            color: #2d2f31;
        }
        .udemy-dl-inline-badge {
            font-size: 11px;
            font-weight: 700;
            color: #5624d0;
            background: #ede9fe;
            padding: 2px 7px;
            border-radius: 999px;
        }
        .udemy-dl-inline-actions {
            display: flex;
            align-items: center;
            gap: 8px;
            flex-wrap: wrap;
        }
        .udemy-dl-inline-btn {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 6px 12px;
            border-radius: 6px;
            font-size: 13px;
            font-weight: 700;
            cursor: pointer;
            transition: background 0.15s, border-color 0.15s;
            line-height: 1.2;
        }
        .udemy-dl-inline-btn-outline {
            background: #ffffff;
            color: #2d2f31;
            border: 1px solid #9da3a8;
        }
        .udemy-dl-inline-btn-outline:hover {
            background: #edeff0;
            border-color: #2d2f31;
        }
        .udemy-dl-inline-btn-primary {
            background: #a435f0;
            color: #ffffff;
            border: 1px solid #a435f0;
        }
        .udemy-dl-inline-btn-primary:hover {
            background: #8710d8;
            border-color: #8710d8;
        }

        /* Inline trigger for course overview page (sits cleanly under course title) */
        .udemy-dl-overview-bar {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            margin-top: 12px;
            margin-bottom: 4px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
        }

        /* Discreet bottom-left compact launcher (fallback only when no inline slot exists) */
        .udemy-dl-dock {
            position: fixed;
            bottom: 18px;
            left: 18px;
            z-index: 9999;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
        }
        .udemy-dl-dock-fab {
            width: 42px;
            height: 42px;
            border-radius: 12px;
            border: 1px solid rgba(255, 255, 255, 0.25);
            background: linear-gradient(135deg, #a435f0 0%, #4c1d95 100%);
            color: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            opacity: 0.85;
            box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
            transition: opacity 0.15s, transform 0.15s, box-shadow 0.15s;
        }
        .udemy-dl-dock-fab:hover {
            opacity: 1;
            transform: translateY(-2px);
            box-shadow: 0 6px 18px rgba(86, 36, 208, 0.4);
        }
        .udemy-dl-dock-menu {
            position: absolute;
            bottom: 50px;
            left: 0;
            min-width: 210px;
            background: #ffffff;
            border: 1px solid #d1d7dc;
            border-radius: 10px;
            box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
            padding: 6px;
            display: none;
            flex-direction: column;
            gap: 4px;
        }
        .udemy-dl-dock-menu.open {
            display: flex;
        }
        .udemy-dl-dock-item {
            width: 100%;
            text-align: left;
            background: transparent;
            color: #2d2f31;
            border: none;
            border-radius: 6px;
            padding: 8px 10px;
            font-size: 13px;
            font-weight: 600;
            cursor: pointer;
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .udemy-dl-dock-item:hover {
            background: #f0e6ff;
            color: #5624d0;
        }
        .udemy-dl-dock-item.muted {
            color: #6a6f73;
            font-weight: 500;
            border-top: 1px solid #eceff1;
            border-radius: 0 0 6px 6px;
            margin-top: 2px;
            padding-top: 8px;
        }
        .udemy-dl-dock-item.muted:hover {
            background: #f7f9fa;
            color: #2d2f31;
        }
    `;
    document.head.appendChild(style);
}

// Show toast notification
function showNotification(message, type = 'info') {
    const notification = document.createElement('div');
    const bg = type === 'success' ? '#1e7e34' : type === 'error' ? '#c82333' : '#5624d0';
    notification.style.cssText = `
        position: fixed;
        top: 20px;
        right: 20px;
        background-color: ${bg};
        color: white;
        padding: 13px 18px;
        border-radius: 6px;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
        z-index: 1000000;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
        font-size: 13px;
        font-weight: 600;
        max-width: 340px;
        animation: udemyDlSlideIn 0.25s ease-out;
    `;
    notification.textContent = message;
    document.body.appendChild(notification);

    setTimeout(() => {
        notification.style.animation = 'udemyDlSlideOut 0.25s ease-out';
        setTimeout(() => {
            if (notification.parentNode) notification.parentNode.removeChild(notification);
        }, 250);
    }, 3200);
}

// Extract lecture ID from URL or page
function getLectureId() {
    const patterns = [
        /\/lecture\/(\d+)/,
        /\/learn\/lecture\/(\d+)/,
        /\/learn\/v4\/t\/lecture\/(\d+)/,
        /[?&]lectureId=(\d+)/
    ];

    for (const pattern of patterns) {
        const match = window.location.href.match(pattern);
        if (match) return match[1];
    }

    try {
        const scripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (const script of scripts) {
            try {
                const data = JSON.parse(script.textContent);
                if (data && data.url) {
                    const urlMatch = data.url.match(/\/lecture\/(\d+)/);
                    if (urlMatch) return urlMatch[1];
                }
            } catch (_) {}
        }
    } catch (_) {}

    return null;
}

// Extract quiz ID from URL (when viewing a quiz / practice test page)
function getQuizId() {
    const patterns = [
        /\/learn\/quiz\/(\d+)/,
        /\/quiz\/(\d+)/,
        /\/learn\/practice\/(\d+)/,
        /\/practice\/(\d+)/,
        /[?&]quizId=(\d+)/
    ];

    for (const pattern of patterns) {
        const match = window.location.href.match(pattern);
        if (match) return match[1];
    }
    return null;
}
function getCourseSlugFromUrl() {
    const url = window.location.href;
    const draftMatch = url.match(/\/course\/draft\/(\d+)/);
    if (draftMatch) return draftMatch[1];

    const patterns = [
        /\/course\/([^/?#]+)/,
        /\/learn\/([^/?#]+)/,
        /[?&]courseId=(\d+)/
    ];
    for (const pattern of patterns) {
        const match = url.match(pattern);
        if (match) return match[1];
    }
    return null;
}

// Fetch course numeric ID and title
async function getCourseInfo(forceRefresh = false) {
    const slug = getCourseSlugFromUrl();
    if (!forceRefresh && state.courseInfo && state.courseInfo.slug === slug) {
        return state.courseInfo;
    }

    let courseId = null;
    let courseTitle = '';

    if (slug) {
        try {
            const response = await fetch(
                `https://www.udemy.com/api-2.0/courses/${encodeURIComponent(slug)}/?fields[course]=id,title`,
                {
                    headers: { Accept: 'application/json, text/plain, */*' },
                    credentials: 'include'
                }
            );
            if (response.ok) {
                const data = await response.json();
                if (data && data.id) courseId = String(data.id);
                if (data && data.title) courseTitle = data.title;
            }
        } catch (error) {
            console.warn('Error fetching course info from API v2:', error);
        }
    }

    if (!courseId) {
        try {
            if (window.__INITIAL_STATE__ && window.__INITIAL_STATE__.courseId) {
                courseId = String(window.__INITIAL_STATE__.courseId);
            } else {
                const match = document.documentElement.innerHTML.match(/"courseId"\s*:\s*(\d+)/);
                if (match) courseId = match[1];
            }
        } catch (_) {}
    }

    if (!courseId && slug && /^\d+$/.test(slug)) {
        courseId = slug;
    }

    if (!courseTitle) {
        const headerEl = document.querySelector('h1[data-purpose="course-header-title"]');
        if (headerEl) {
            const clone = headerEl.cloneNode(true);
            clone.querySelectorAll('[id^="udemy-downloader-"]').forEach((el) => el.remove());
            courseTitle = clone.textContent.trim();
        }
    }
    if (!courseTitle) {
        courseTitle = document.title.replace(/\s*\|\s*Udemy\s*$/i, '').trim() || slug || 'Udemy Course';
    }

    if (!courseId) return null;

    state.courseInfo = { id: courseId, title: courseTitle, slug };
    return state.courseInfo;
}

// Fetch complete course curriculum (sections + lectures + quizzes) via Udemy subscriber API
async function fetchCourseCurriculum(courseId) {
    const origin = window.location.origin || 'https://www.udemy.com';
    const baseUrl =
        `${origin}/api-2.0/courses/${encodeURIComponent(courseId)}/subscriber-curriculum-items/` +
        `?page_size=200` +
        `&fields[lecture]=title,object_index,is_published,sort_order,asset` +
        `&fields[chapter]=title,object_index,is_published,sort_order` +
        `&fields[quiz]=title,object_index,is_published,sort_order,type,description,duration,pass_percent` +
        `&fields[asset]=title,asset_type,time_estimation` +
        `&caching_intent=True`;

    const allItems = [];
    let nextUrl = baseUrl;
    let pageCount = 0;
    const maxPages = 25;

    while (nextUrl && pageCount < maxPages) {
        const response = await fetch(nextUrl, {
            headers: { Accept: 'application/json, text/plain, */*' },
            credentials: 'include'
        });

        if (response.status === 401 || response.status === 403) {
            throw new Error('Access denied. Make sure you are signed in and enrolled in this course.');
        }
        if (!response.ok) {
            throw new Error(`Failed to load curriculum (HTTP ${response.status}).`);
        }

        const data = await response.json();
        if (Array.isArray(data.results)) {
            allItems.push(...data.results);
        }

        nextUrl = data.next || null;
        pageCount++;
    }

    // Group items into sections
    const sections = [];
    let currentSection = null;
    let lectureCounter = 0;
    let quizCounter = 0;

    for (const item of allItems) {
        if (item._class === 'chapter') {
            currentSection = {
                index: item.object_index || sections.length + 1,
                title: item.title || `Section ${sections.length + 1}`,
                lectures: []
            };
            sections.push(currentSection);
        } else if (item._class === 'lecture') {
            if (!currentSection) {
                currentSection = {
                    index: 1,
                    title: 'Course Content',
                    lectures: []
                };
                sections.push(currentSection);
            }

            lectureCounter++;
            const assetType = (item.asset && item.asset.asset_type) || 'Unknown';
            const isVideo = assetType === 'Video' || assetType === 'VideoMashup';
            const isArticle = assetType === 'Article';

            currentSection.lectures.push({
                uid: `lecture:${item.id}`,
                id: String(item.id),
                itemClass: 'lecture',
                objectIndex: item.object_index || lectureCounter,
                title: item.title || `Lecture ${lectureCounter}`,
                assetType,
                isVideo,
                isArticle,
                isQuiz: false,
                downloadableType: isVideo || isArticle,
                durationSec: (item.asset && item.asset.time_estimation) || 0,
                sectionIndex: currentSection.index,
                sectionTitle: currentSection.title
            });
        } else if (item._class === 'quiz') {
            if (!currentSection) {
                currentSection = {
                    index: 1,
                    title: 'Course Content',
                    lectures: []
                };
                sections.push(currentSection);
            }

            quizCounter++;
            const rawQuizType = item.type || 'simple-quiz';
            const quizLabel =
                rawQuizType === 'practice-test'
                    ? 'Practice Test'
                    : rawQuizType === 'coding-exercise'
                      ? 'Coding Exercise'
                      : 'Quiz';

            currentSection.lectures.push({
                uid: `quiz:${item.id}`,
                id: String(item.id),
                itemClass: 'quiz',
                objectIndex: item.object_index || quizCounter,
                title: item.title || `${quizLabel} ${quizCounter}`,
                description: item.description || '',
                quizType: rawQuizType,
                durationSec: item.duration || 0,
                passPercent: typeof item.pass_percent === 'number' ? item.pass_percent : null,
                assetType: quizLabel,
                isVideo: false,
                isArticle: false,
                isQuiz: true,
                downloadableType: true,
                sectionIndex: currentSection.index,
                sectionTitle: currentSection.title
            });
        }
    }

    return sections.filter((s) => s.lectures.length > 0);
}

// Normalize MP4 quality label to integer resolution (e.g. "720p" -> 720, "Auto" -> 0)
function parseQualityNumber(label) {
    if (!label) return 0;
    const match = String(label).match(/(\d{3,4})/);
    return match ? parseInt(match[1], 10) : 0;
}

function isMp4Source(url, type) {
    if (!url) return false;
    const lowerUrl = url.toLowerCase();
    if (lowerUrl.includes('.m3u8') || lowerUrl.includes('.mpd')) return false;
    if (type && type.toLowerCase() === 'video/mp4') return true;
    return lowerUrl.includes('.mp4') || lowerUrl.includes('video/mp4');
}

// Fetch available MP4 sources (and article body if Article) for a specific lecture
async function fetchLectureMedia(courseId, lectureId) {
    const apiUrl =
        `https://www.udemy.com/api-2.0/users/me/subscribed-courses/${encodeURIComponent(courseId)}` +
        `/lectures/${encodeURIComponent(lectureId)}` +
        `?fields[asset]=asset_type,media_sources,stream_urls,download_urls,body`;

    const response = await fetch(apiUrl, {
        headers: {
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/json'
        },
        credentials: 'include'
    });

    if (!response.ok) {
        throw new Error(`Lecture API returned HTTP ${response.status}`);
    }

    const data = await response.json();
    const asset = data.asset || {};
    const assetType = asset.asset_type || 'Unknown';

    const byQuality = new Map();
    const addSource = (url, label, type, priority) => {
        if (!isMp4Source(url, type)) return;
        const quality = parseQualityNumber(label);
        const normalizedLabel = quality > 0 ? `${quality}p` : (label || 'MP4');
        const existing = byQuality.get(quality);
        if (!existing || priority < existing.priority) {
            byQuality.set(quality, { url, quality, label: normalizedLabel, priority });
        }
    };

    // Priority 1: download_urls.Video
    if (asset.download_urls && Array.isArray(asset.download_urls.Video)) {
        for (const v of asset.download_urls.Video) {
            addSource(v.file, v.label, v.type, 1);
        }
    }

    // Priority 2: media_sources
    if (Array.isArray(asset.media_sources)) {
        for (const s of asset.media_sources) {
            addSource(s.src, s.label, s.type, 2);
        }
    }

    // Priority 3: stream_urls.Video
    if (asset.stream_urls && Array.isArray(asset.stream_urls.Video)) {
        for (const s of asset.stream_urls.Video) {
            addSource(s.file, s.label, s.type, 3);
        }
    }

    const sources = Array.from(byQuality.values()).sort((a, b) => b.quality - a.quality);

    // Check whether video has streaming-only / DRM sources when no MP4 is found
    const hasNonMp4Streams =
        (Array.isArray(asset.media_sources) && asset.media_sources.length > 0) ||
        (asset.stream_urls && Array.isArray(asset.stream_urls.Video) && asset.stream_urls.Video.length > 0);

    return {
        assetType,
        sources,
        articleBody: asset.body || '',
        hasOnlyStreaming: sources.length === 0 && hasNonMp4Streams
    };
}

// Select the best MP4 source according to the user's preferred quality
function selectSourceByQuality(sources, preferredQuality) {
    if (!sources || sources.length === 0) return null;

    // sources is already sorted descending by quality
    const ranked = sources.filter((s) => s.quality > 0);
    const pool = ranked.length > 0 ? ranked : sources;

    if (!preferredQuality || preferredQuality === 'highest') {
        return pool[0];
    }

    if (preferredQuality === 'lowest') {
        return pool[pool.length - 1];
    }

    const target = parseInt(preferredQuality, 10);
    if (!isNaN(target) && ranked.length > 0) {
        // 1. Exact match
        const exact = ranked.find((s) => s.quality === target);
        if (exact) return exact;

        // 2. Closest quality at or below target
        const atOrBelow = ranked.find((s) => s.quality <= target);
        if (atOrBelow) return atOrBelow;

        // 3. Otherwise lowest quality above target
        return ranked[ranked.length - 1];
    }

    return pool[0];
}

// Convert Article/Quiz HTML body into clean readable text using an inert DOMParser document
function htmlToPlainText(html) {
    if (!html) return '';
    try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        const parts = [];
        const nodes = doc.body.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, pre, blockquote');

        if (nodes.length > 0) {
            nodes.forEach((el) => {
                const text = el.textContent.trim();
                if (!text) return;
                if (/^H[1-6]$/.test(el.tagName)) {
                    parts.push(`\n${text}\n`);
                } else if (el.tagName === 'PRE') {
                    parts.push(`\n\`\`\`\n${text}\n\`\`\`\n`);
                } else if (el.tagName === 'BLOCKQUOTE') {
                    parts.push(`> ${text}`);
                } else if (el.tagName === 'LI') {
                    parts.push(`- ${text}`);
                } else {
                    parts.push(text);
                }
            });
            return parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
        }

        return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    } catch (_) {
        return '';
    }
}

// Fetch quiz assessments (questions, choices, correct answers, explanations) from Udemy API
async function fetchQuizData(quizId, courseId) {
    const origin = window.location.origin || 'https://www.udemy.com';
    const assessments = [];
    let nextUrl =
        `${origin}/api-2.0/quizzes/${encodeURIComponent(quizId)}/assessments/` +
        `?version=1&page_size=250` +
        `&fields[assessment]=id,assessment_type,prompt,correct_response,section,question_plain,related_lectures`;

    let pageCount = 0;
    const maxPages = 20;

    while (nextUrl && pageCount < maxPages) {
        const response = await fetch(nextUrl, {
            headers: { Accept: 'application/json, text/plain, */*' },
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error(`Quiz assessments API returned HTTP ${response.status}`);
        }

        const data = await response.json();
        if (Array.isArray(data.results)) {
            assessments.push(...data.results);
        }

        nextUrl = data.next || null;
        pageCount++;
    }

    let quizMeta = null;
    if (courseId) {
        try {
            const metaRes = await fetch(
                `${origin}/api-2.0/users/me/subscribed-courses/${encodeURIComponent(courseId)}/quizzes/${encodeURIComponent(quizId)}/?fields[quiz]=id,title,description,type,object_index,duration,pass_percent`,
                {
                    headers: { Accept: 'application/json, text/plain, */*' },
                    credentials: 'include'
                }
            );
            if (metaRes.ok) {
                quizMeta = await metaRes.json();
            }
        } catch (_) {}
    }

    return { assessments, quizMeta };
}

// Format fetched Udemy quiz assessments into a clean, study-friendly plain-text document
function formatQuizAsText({ title, description, courseName, sectionName, quizType, assessments }) {
    const lines = [];
    const divider = '='.repeat(80);
    const subDivider = '-'.repeat(80);

    const typeLabel =
        quizType === 'practice-test'
            ? 'Practice Test'
            : quizType === 'coding-exercise'
              ? 'Coding Exercise'
              : 'Quiz';

    lines.push(divider);
    lines.push(`${typeLabel.toUpperCase()}: ${title || 'Udemy Quiz'}`);
    if (courseName) lines.push(`Course: ${courseName}`);
    if (sectionName) lines.push(`Section: ${sectionName}`);
    lines.push(`Total Questions: ${assessments.length}`);
    lines.push(divider);

    const cleanDesc = htmlToPlainText(description);
    if (cleanDesc) {
        lines.push('');
        lines.push(cleanDesc);
    }

    assessments.forEach((assessment, idx) => {
        const prompt = assessment.prompt || {};
        const rawType = assessment.assessment_type || '';
        const qTypeLabel =
            rawType === 'multi-select'
                ? 'Multiple Select'
                : rawType === 'multiple-choice'
                  ? 'Multiple Choice'
                  : rawType === 'fill-in-the-blank'
                    ? 'Fill in the Blank'
                    : rawType === 'coding-problem'
                      ? 'Coding Problem'
                      : rawType || 'Question';

        lines.push('');
        lines.push(`Question ${idx + 1} (${qTypeLabel})`);
        lines.push('-'.repeat(40));

        const questionText =
            htmlToPlainText(prompt.question) ||
            (assessment.question_plain || '').trim() ||
            htmlToPlainText(prompt.instructions) ||
            htmlToPlainText(prompt.title) ||
            '(No question text)';

        lines.push(questionText);

        const answers = Array.isArray(prompt.answers) ? prompt.answers : [];
        const feedbacks = Array.isArray(prompt.feedbacks) ? prompt.feedbacks : [];
        const correctRaw = Array.isArray(assessment.correct_response)
            ? assessment.correct_response
            : assessment.correct_response !== undefined && assessment.correct_response !== null
              ? [assessment.correct_response]
              : [];

        // Map correct responses (typically ["a"], ["b", "d"], or 0-based indices) to option indices
        const correctIndices = new Set();
        const correctTextFallback = [];

        for (const item of correctRaw) {
            const str = String(item).trim();
            if (/^[a-z]$/i.test(str) && answers.length > 0) {
                const charIdx = str.toLowerCase().charCodeAt(0) - 97;
                if (charIdx >= 0 && charIdx < answers.length) {
                    correctIndices.add(charIdx);
                    continue;
                }
            }
            if (/^\d+$/.test(str) && answers.length > 0) {
                const numIdx = parseInt(str, 10);
                if (numIdx >= 0 && numIdx < answers.length) {
                    correctIndices.add(numIdx);
                    continue;
                }
            }
            if (str) correctTextFallback.push(str);
        }

        if (answers.length > 0) {
            lines.push('');
            answers.forEach((ansHtml, aIdx) => {
                const letter = String.fromCharCode(65 + aIdx);
                const ansText = (htmlToPlainText(ansHtml) || String(ansHtml || '').trim()).replace(/\n+/g, '\n     ');
                const marker = correctIndices.has(aIdx) ? '   [CORRECT]' : '';
                lines.push(`  ${letter}) ${ansText}${marker}`);
            });
        }

        // Correct answer summary line
        lines.push('');
        if (correctIndices.size > 0) {
            const letters = Array.from(correctIndices)
                .sort((a, b) => a - b)
                .map((i) => String.fromCharCode(65 + i))
                .join(', ');
            lines.push(`Correct Answer: ${letters}`);
        } else if (correctTextFallback.length > 0) {
            lines.push(`Correct Answer: ${correctTextFallback.join(', ')}`);
        }

        // Explanations / per-option feedback
        const explanationLines = [];
        const overallExplanation = htmlToPlainText(prompt.explanation);
        if (overallExplanation) {
            explanationLines.push(overallExplanation);
        }

        feedbacks.forEach((fbHtml, fIdx) => {
            const fbText = htmlToPlainText(fbHtml);
            if (fbText) {
                const letter = String.fromCharCode(65 + fIdx);
                explanationLines.push(`Option ${letter}: ${fbText}`);
            }
        });

        if (explanationLines.length > 0) {
            lines.push('Explanation:');
            explanationLines.forEach((ex) => {
                lines.push(`  - ${ex.replace(/\n+/g, '\n    ')}`);
            });
        }

        // Coding exercise starter / solution files if present
        const appendCodeFiles = (heading, fileList) => {
            if (!Array.isArray(fileList) || fileList.length === 0) return;
            lines.push('');
            lines.push(`${heading}:`);
            fileList.forEach((f) => {
                const fname = f.file_name || f.name || 'file';
                lines.push(`  --- ${fname} ---`);
                lines.push(String(f.content || '').trim());
            });
        };
        appendCodeFiles('Initial Files', prompt.initial_files);
        appendCodeFiles('Solution Files', prompt.solution_files);

        if (idx < assessments.length - 1) {
            lines.push('');
            lines.push(subDivider);
        }
    });

    return lines.join('\n').trim() + '\n';
}

function escapeHtmlText(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Normalize Udemy quiz assessments into structured JSON for the interactive HTML player
function normalizeQuizForHtml(assessments) {
    return assessments.map((assessment, idx) => {
        const prompt = assessment.prompt || {};
        const rawType = assessment.assessment_type || '';
        const typeLabel =
            rawType === 'multi-select'
                ? 'Multiple Select'
                : rawType === 'multiple-choice'
                  ? 'Multiple Choice'
                  : rawType === 'fill-in-the-blank'
                    ? 'Fill in the Blank'
                    : rawType === 'coding-problem'
                      ? 'Coding Problem'
                      : rawType || 'Question';

        const question =
            htmlToPlainText(prompt.question) ||
            (assessment.question_plain || '').trim() ||
            htmlToPlainText(prompt.instructions) ||
            htmlToPlainText(prompt.title) ||
            '(No question text)';

        const rawAnswers = Array.isArray(prompt.answers) ? prompt.answers : [];
        const options = rawAnswers.map((a) => htmlToPlainText(a) || String(a || '').trim());

        const rawFeedbacks = Array.isArray(prompt.feedbacks) ? prompt.feedbacks : [];
        const correctRaw = Array.isArray(assessment.correct_response)
            ? assessment.correct_response
            : assessment.correct_response !== undefined && assessment.correct_response !== null
              ? [assessment.correct_response]
              : [];

        const correctIndices = [];
        const correctText = [];
        for (const item of correctRaw) {
            const str = String(item).trim();
            if (/^[a-z]$/i.test(str) && options.length > 0) {
                const charIdx = str.toLowerCase().charCodeAt(0) - 97;
                if (charIdx >= 0 && charIdx < options.length && !correctIndices.includes(charIdx)) {
                    correctIndices.push(charIdx);
                    continue;
                }
            }
            if (/^\d+$/.test(str) && options.length > 0) {
                const numIdx = parseInt(str, 10);
                if (numIdx >= 0 && numIdx < options.length && !correctIndices.includes(numIdx)) {
                    correctIndices.push(numIdx);
                    continue;
                }
            }
            if (str) correctText.push(str);
        }
        correctIndices.sort((a, b) => a - b);

        const explanations = [];
        const overallExp = htmlToPlainText(prompt.explanation);
        if (overallExp) explanations.push({ label: '', text: overallExp });
        rawFeedbacks.forEach((fbHtml, fIdx) => {
            const fbText = htmlToPlainText(fbHtml);
            if (fbText) {
                explanations.push({ label: `Option ${String.fromCharCode(65 + fIdx)}`, text: fbText });
            }
        });

        const mapFiles = (list) =>
            Array.isArray(list)
                ? list.map((f) => ({ name: f.file_name || f.name || 'file', content: String(f.content || '').trim() }))
                : [];

        return {
            index: idx + 1,
            rawType,
            typeLabel,
            section: (assessment.section || '').trim(),
            isMulti: rawType === 'multi-select' || correctIndices.length > 1,
            question,
            options,
            correctIndices,
            correctText,
            explanations,
            initialFiles: mapFiles(prompt.initial_files),
            solutionFiles: mapFiles(prompt.solution_files)
        };
    });
}

// Build a self-contained, offline interactive HTML quiz/practice-test player (Practice Mode + Timed Exam Mode + Study Sheet)
function formatQuizAsHtml({ title, description, courseName, sectionName, quizType, durationSec, passPercent, assessments }) {
    const typeLabel =
        quizType === 'practice-test'
            ? 'Practice Test'
            : quizType === 'coding-exercise'
              ? 'Coding Exercise'
              : 'Quiz';

    const questions = normalizeQuizForHtml(assessments);
    const defaultDurationSec = durationSec && durationSec > 0 ? durationSec : Math.max(300, questions.length * 60);
    const effectivePassPercent = typeof passPercent === 'number' && passPercent > 0 ? passPercent : 75;

    const quizPayload = {
        title: title || 'Udemy Quiz',
        typeLabel,
        quizType: quizType || 'simple-quiz',
        courseName: courseName || '',
        sectionName: sectionName || '',
        description: htmlToPlainText(description) || '',
        durationSec: defaultDurationSec,
        hasOfficialDuration: Boolean(durationSec && durationSec > 0),
        passPercent: effectivePassPercent,
        hasOfficialPassPercent: typeof passPercent === 'number' && passPercent > 0,
        questions
    };

    const safeJson = JSON.stringify(quizPayload)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');

    const safePageTitle = escapeHtmlText(`${quizPayload.title}${quizPayload.courseName ? ' — ' + quizPayload.courseName : ''}`);

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${safePageTitle}</title>
<style>
  :root {
    --bg: #f5f7fa;
    --surface: #ffffff;
    --surface-2: #f8f9fb;
    --text: #1c1d1f;
    --muted: #6a6f73;
    --border: #d1d7dc;
    --accent: #a435f0;
    --accent-hover: #8710d8;
    --accent-soft: #f3e8ff;
    --green-bg: #dcfce7;
    --green-border: #16a34a;
    --green-text: #166534;
    --red-bg: #fee2e2;
    --red-border: #dc2626;
    --red-text: #991b1b;
    --amber-bg: #fef3c7;
    --amber-border: #d97706;
    --amber-text: #92400e;
    --code-bg: #1e1e2e;
    --code-text: #e2e8f0;
  }
  [data-theme="dark"] {
    --bg: #121316;
    --surface: #1c1d22;
    --surface-2: #24262d;
    --text: #f3f4f6;
    --muted: #9ca3af;
    --border: #333640;
    --accent: #c084fc;
    --accent-hover: #a855f7;
    --accent-soft: rgba(168, 85, 247, 0.18);
    --green-bg: rgba(22, 163, 74, 0.18);
    --green-border: #22c55e;
    --green-text: #86efac;
    --red-bg: rgba(220, 38, 38, 0.18);
    --red-border: #ef4444;
    --red-text: #fca5a5;
    --amber-bg: rgba(217, 119, 6, 0.2);
    --amber-border: #f59e0b;
    --amber-text: #fcd34d;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
    line-height: 1.55;
  }
  .container {
    max-width: 960px;
    margin: 0 auto;
    padding: 24px 18px 64px;
  }
  .hidden { display: none !important; }

  /* Start Screen */
  .start-header {
    margin-bottom: 24px;
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
  }
  .start-kicker {
    font-size: 13px;
    font-weight: 700;
    color: var(--accent);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: 6px;
  }
  .start-title {
    margin: 0 0 8px;
    font-size: 28px;
    line-height: 1.25;
  }
  .start-meta {
    font-size: 14px;
    color: var(--muted);
  }
  .start-desc {
    margin-top: 12px;
    font-size: 14px;
    color: var(--text);
    white-space: pre-wrap;
    max-width: 760px;
  }
  .mode-heading {
    font-size: 20px;
    font-weight: 700;
    margin: 24px 0 14px;
  }
  .mode-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
    gap: 16px;
    margin-bottom: 18px;
  }
  .mode-card {
    background: var(--surface);
    border: 1.5px solid var(--border);
    border-radius: 14px;
    padding: 22px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    transition: border-color 0.15s, transform 0.15s, box-shadow 0.15s;
  }
  .mode-card:hover {
    border-color: var(--accent);
    transform: translateY(-2px);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.1);
  }
  .mode-card-top {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 10px;
  }
  .mode-icon {
    width: 44px;
    height: 44px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 22px;
    flex-shrink: 0;
  }
  .mode-name {
    font-size: 18px;
    font-weight: 700;
    margin: 0;
  }
  .mode-desc {
    font-size: 13.5px;
    color: var(--muted);
    margin: 0 0 18px;
  }
  .mode-stats {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
    font-size: 12.5px;
  }
  .mode-stat-label {
    color: var(--muted);
    font-weight: 600;
    display: block;
    margin-bottom: 2px;
  }
  .mode-stat-val {
    font-weight: 700;
    color: var(--text);
  }
  .start-options {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 18px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
  }
  .checkbox-opt {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
    user-select: none;
  }
  .checkbox-opt input {
    width: 16px;
    height: 16px;
    accent-color: var(--accent);
  }

  /* Toolbar */
  .toolbar {
    position: sticky;
    top: 10px;
    z-index: 60;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 10px 14px;
    margin-bottom: 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08);
  }
  .btn-group {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .btn {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: 7px;
    padding: 7px 12px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s;
  }
  .btn:hover:not(:disabled) { border-color: var(--accent); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn.active,
  .btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
  }
  .btn.primary:hover:not(:disabled) { background: var(--accent-hover); }
  .btn.flagged {
    background: var(--amber-bg);
    border-color: var(--amber-border);
    color: var(--amber-text);
  }
  .timer-pill {
    font-variant-numeric: tabular-nums;
    font-size: 14px;
    font-weight: 700;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
  }
  .timer-pill.warning {
    background: var(--red-bg);
    color: var(--red-text);
  }
  .progress-bar-bg {
    width: 100%;
    height: 6px;
    background: var(--border);
    border-radius: 999px;
    overflow: hidden;
    margin-bottom: 16px;
  }
  .progress-bar-fill {
    height: 100%;
    width: 0%;
    background: var(--accent);
    transition: width 0.2s ease;
  }

  /* Question Navigator Grid */
  .nav-panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    margin-bottom: 16px;
  }
  .nav-legend {
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    font-size: 12px;
    color: var(--muted);
    margin-bottom: 10px;
  }
  .nav-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(38px, 1fr));
    gap: 6px;
  }
  .nav-cell {
    height: 34px;
    border-radius: 6px;
    border: 1.5px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    position: relative;
  }
  .nav-cell.answered {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
  }
  .nav-cell.current {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
  }
  .nav-cell.flagged::after {
    content: "";
    position: absolute;
    top: 3px;
    right: 3px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--amber-border);
  }

  /* Question Card */
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 22px;
    margin-bottom: 16px;
  }
  .card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .q-num {
    font-weight: 700;
    font-size: 14px;
    color: var(--accent);
  }
  .q-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .q-type {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .q-text {
    font-size: 15.5px;
    font-weight: 600;
    white-space: pre-wrap;
    margin-bottom: 16px;
  }
  .options {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .option {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    border: 1.5px solid var(--border);
    border-radius: 9px;
    background: var(--surface-2);
    cursor: pointer;
    transition: border-color 0.15s, background 0.15s;
    user-select: none;
  }
  .option:hover { border-color: var(--accent); }
  .option.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .option.correct {
    border-color: var(--green-border);
    background: var(--green-bg);
    color: var(--green-text);
  }
  .option.wrong {
    border-color: var(--red-border);
    background: var(--red-bg);
    color: var(--red-text);
  }
  .option-letter {
    font-weight: 700;
    min-width: 22px;
    flex-shrink: 0;
  }
  .option-body {
    flex: 1;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 14px;
  }
  .option-tag {
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
    margin-left: 6px;
  }
  .blank-input {
    width: 100%;
    padding: 10px 12px;
    border: 1.5px solid var(--border);
    border-radius: 8px;
    background: var(--surface-2);
    color: var(--text);
    font-size: 14px;
  }
  .card-actions {
    margin-top: 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .feedback-status {
    font-size: 13.5px;
    font-weight: 700;
  }
  .feedback-status.ok { color: var(--green-border); }
  .feedback-status.bad { color: var(--red-border); }
  .explanation {
    margin-top: 16px;
    padding: 14px 16px;
    border-radius: 9px;
    border-left: 4px solid var(--accent);
    background: var(--surface-2);
    font-size: 13.5px;
    display: none;
  }
  .explanation.visible { display: block; }
  .explanation-title {
    font-weight: 700;
    margin-bottom: 6px;
    color: var(--accent);
  }
  .explanation-item {
    margin: 5px 0;
    white-space: pre-wrap;
  }
  .code-block {
    margin-top: 10px;
    background: var(--code-bg);
    color: var(--code-text);
    border-radius: 8px;
    padding: 12px;
    overflow-x: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    white-space: pre;
  }

  /* Compact Hero Header for standard Quizzes */
  .quiz-hero {
    background: linear-gradient(135deg, #2d1457 0%, #5624d0 60%, #a435f0 100%);
    color: #ffffff;
    border-radius: 14px;
    padding: 20px 24px;
    margin-bottom: 16px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
  }
  .quiz-hero-kicker {
    display: inline-block;
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 3px 10px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.2);
    margin-bottom: 8px;
  }
  .quiz-hero h1 {
    margin: 0 0 6px;
    font-size: 22px;
    line-height: 1.3;
  }
  .quiz-hero-meta {
    font-size: 13px;
    opacity: 0.92;
  }
  .quiz-hero-desc {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid rgba(255, 255, 255, 0.22);
    font-size: 13px;
    white-space: pre-wrap;
    opacity: 0.95;
  }

  /* Results Banner & Domain Breakdown */
  .result-banner {
    border-radius: 14px;
    padding: 24px;
    margin-bottom: 18px;
    border: 2px solid var(--border);
    background: var(--surface);
  }
  .result-banner.pass {
    border-color: var(--green-border);
    background: var(--green-bg);
    color: var(--green-text);
  }
  .result-banner.fail {
    border-color: var(--red-border);
    background: var(--red-bg);
    color: var(--red-text);
  }
  .result-verdict {
    font-size: 24px;
    font-weight: 800;
    margin: 0 0 6px;
  }
  .result-metrics {
    display: flex;
    gap: 18px;
    flex-wrap: wrap;
    font-size: 14px;
    font-weight: 600;
    margin-top: 10px;
  }
  .domain-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px 20px;
    margin-bottom: 18px;
  }
  .domain-row {
    margin: 10px 0;
  }
  .domain-label-row {
    display: flex;
    justify-content: space-between;
    font-size: 13px;
    font-weight: 600;
    margin-bottom: 4px;
  }
  .domain-bar-bg {
    height: 8px;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    overflow: hidden;
  }
  .domain-bar-fill {
    height: 100%;
    background: var(--accent);
  }
  .credit {
    text-align: center;
    margin-top: 28px;
    font-size: 12px;
    color: var(--muted);
  }
  @media print {
    body { background: #ffffff; color: #000000; }
    .toolbar, .nav-panel, .card-actions, #themeBtn, #startScreen { display: none !important; }
    .card { break-inside: avoid; border-color: #cccccc; }
    .explanation { display: block !important; }
  }
</style>
</head>
<body>
<div class="container">
  <!-- Start / Mode Chooser Screen -->
  <div id="startScreen">
    <div class="start-header">
      <div>
        <div class="start-kicker" id="startKicker"></div>
        <h1 class="start-title" id="startTitle"></h1>
        <div class="start-meta" id="startMeta"></div>
        <div class="start-desc hidden" id="startDesc"></div>
      </div>
      <button type="button" class="btn" id="themeBtn">Dark Mode</button>
    </div>

    <div class="mode-heading">Choose test mode to begin</div>
    <div class="mode-grid">
      <div class="mode-card" id="startPracticeCard" role="button" tabindex="0">
        <div>
          <div class="mode-card-top">
            <div class="mode-icon">✎</div>
            <h2 class="mode-name">Practice mode</h2>
          </div>
          <p class="mode-desc">Practice answering questions in a low-stakes environment and review each answer and explanation before moving on.</p>
        </div>
        <div class="mode-stats">
          <div><span class="mode-stat-label">Questions</span><span class="mode-stat-val" id="pmCount"></span></div>
          <div><span class="mode-stat-label">Duration</span><span class="mode-stat-val">None</span></div>
          <div><span class="mode-stat-label">Passing score</span><span class="mode-stat-val">None</span></div>
        </div>
      </div>

      <div class="mode-card" id="startExamCard" role="button" tabindex="0">
        <div>
          <div class="mode-card-top">
            <div class="mode-icon">⚑</div>
            <h2 class="mode-name">Exam mode</h2>
          </div>
          <p class="mode-desc">Simulate a real timed exam. Answers and explanations stay hidden until you finish the test or time runs out.</p>
        </div>
        <div class="mode-stats">
          <div><span class="mode-stat-label">Questions</span><span class="mode-stat-val" id="emCount"></span></div>
          <div><span class="mode-stat-label">Duration</span><span class="mode-stat-val" id="emDuration"></span></div>
          <div><span class="mode-stat-label">Passing score</span><span class="mode-stat-val" id="emPass"></span></div>
        </div>
      </div>
    </div>

    <div class="start-options">
      <label class="checkbox-opt">
        <input type="checkbox" id="shuffleStartCheckbox">
        <span>Shuffle question order before starting</span>
      </label>
      <div class="btn-group">
        <button type="button" class="btn" id="openStudyBtn">Study Sheet (All Answers / Print PDF)</button>
      </div>
    </div>
  </div>

  <!-- Active Test / Practice / Results / Study Screen -->
  <div id="activeScreen" class="hidden">
    <div class="quiz-hero hidden" id="quizHero">
      <span class="quiz-hero-kicker" id="quizHeroKicker"></span>
      <h1 id="quizHeroTitle"></h1>
      <div class="quiz-hero-meta" id="quizHeroMeta"></div>
      <div class="quiz-hero-desc hidden" id="quizHeroDesc"></div>
    </div>
    <div class="toolbar" id="activeToolbar"></div>
    <div class="progress-bar-bg" id="progressBarWrap"><div class="progress-bar-fill" id="progressBarFill"></div></div>
    <div class="nav-panel hidden" id="navPanel"></div>
    <div id="resultsSummary"></div>
    <div id="quizRoot"></div>
  </div>

  <div class="credit">Exported by Udemy Course Downloader · by Mister A</div>
</div>

<script id="quiz-data" type="application/json">${safeJson}</script>
<script>
(function () {
  const data = JSON.parse(document.getElementById('quiz-data').textContent);
  const isPracticeTest = data.quizType === 'practice-test';
  let screen = isPracticeTest ? 'start' : 'practice'; // 'start' | 'practice' | 'exam' | 'results' | 'study'
  let questions = data.questions.slice();
  let currentIdx = 0;
  let showAllInPractice = !isPracticeTest;
  let showNav = false;
  let reviewFilter = 'all'; // 'all' | 'wrong' | 'correct' | 'flagged' | 'skipped'

  const selections = new Map(); // q.index -> Set(optionIdx)
  const textInputs = new Map(); // q.index -> string
  const revealed = new Set(); // q.index
  const flagged = new Set(); // q.index

  let timerHandle = null;
  let remainingSec = data.durationSec || 0;
  let elapsedSec = 0;
  let timerPaused = false;
  let examFinishedFromMode = 'exam';

  function formatFriendlyDuration(sec) {
    if (!sec || sec <= 0) return 'None';
    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    if (hrs > 0 && mins > 0) return hrs + 'h ' + mins + 'min';
    if (hrs > 0) return hrs + 'h';
    return Math.max(1, mins) + 'min';
  }

  function formatClock(sec) {
    const s = Math.max(0, Math.floor(sec));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? pad(hrs) + ':' + pad(mins) + ':' + pad(rem) : pad(mins) + ':' + pad(rem);
  }

  // Populate start screen (Practice Tests) and compact hero (standard Quizzes)
  document.getElementById('startKicker').textContent = data.typeLabel + (data.courseName ? ' · ' + data.courseName : '');
  document.getElementById('startTitle').textContent = data.title || 'Udemy Quiz';
  document.getElementById('startMeta').textContent = [data.sectionName, data.questions.length + ' questions'].filter(Boolean).join(' · ');
  if (data.description) {
    const d = document.getElementById('startDesc');
    d.textContent = data.description;
    d.classList.remove('hidden');
  }
  document.getElementById('pmCount').textContent = String(data.questions.length);
  document.getElementById('emCount').textContent = String(data.questions.length);
  document.getElementById('emDuration').textContent = formatFriendlyDuration(data.durationSec);
  document.getElementById('emPass').textContent = data.passPercent + '% correct';

  if (!isPracticeTest) {
    const hero = document.getElementById('quizHero');
    hero.classList.remove('hidden');
    document.getElementById('quizHeroKicker').textContent = data.typeLabel || 'Quiz';
    document.getElementById('quizHeroTitle').textContent = data.title || 'Udemy Quiz';
    document.getElementById('quizHeroMeta').textContent = [data.courseName, data.sectionName, data.questions.length + ' question' + (data.questions.length === 1 ? '' : 's')].filter(Boolean).join(' · ');
    if (data.description) {
      const hd = document.getElementById('quizHeroDesc');
      hd.textContent = data.description;
      hd.classList.remove('hidden');
    }
  }

  function stopTimer() {
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  function startTimer() {
    stopTimer();
    timerPaused = false;
    remainingSec = data.durationSec;
    elapsedSec = 0;
    timerHandle = setInterval(() => {
      if (timerPaused || screen !== 'exam') return;
      elapsedSec++;
      remainingSec = Math.max(0, remainingSec - 1);
      const pill = document.getElementById('examTimerPill');
      if (pill) {
        pill.textContent = '⏱ ' + formatClock(remainingSec);
        pill.classList.toggle('warning', remainingSec <= 300);
      }
      if (remainingSec <= 0) {
        finishAndScore('exam', true);
      }
    }, 1000);
  }

  function isQuestionAnswered(q) {
    const s = selections.get(q.index);
    const t = (textInputs.get(q.index) || '').trim();
    return Boolean((s && s.size > 0) || t);
  }

  function isQuestionCorrect(q) {
    if (q.options.length > 0 && q.correctIndices.length > 0) {
      const picked = selections.get(q.index) || new Set();
      if (picked.size !== q.correctIndices.length) return false;
      return q.correctIndices.every((ci) => picked.has(ci));
    }
    if (q.correctText.length > 0) {
      const val = (textInputs.get(q.index) || '').trim().toLowerCase();
      return q.correctText.some((ans) => ans.trim().toLowerCase() === val);
    }
    return false;
  }

  function countAnswered() {
    return questions.filter(isQuestionAnswered).length;
  }

  function resetAttempt(shouldShuffle) {
    stopTimer();
    selections.clear();
    textInputs.clear();
    revealed.clear();
    flagged.clear();
    currentIdx = 0;
    reviewFilter = 'all';
    questions = data.questions.slice();
    if (shouldShuffle) {
      for (let i = questions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = questions[i];
        questions[i] = questions[j];
        questions[j] = tmp;
      }
    }
  }

  function launchMode(targetMode) {
    const shouldShuffle = document.getElementById('shuffleStartCheckbox').checked;
    resetAttempt(shouldShuffle);
    screen = targetMode;
    showNav = false;
    showAllInPractice = false;
    if (targetMode === 'exam') {
      startTimer();
    }
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function finishAndScore(fromMode, autoTimeout) {
    if (!autoTimeout && fromMode === 'exam') {
      const unanswered = questions.length - countAnswered();
      if (unanswered > 0) {
        const ok = window.confirm('You still have ' + unanswered + ' unanswered question(s). Submit exam now?');
        if (!ok) return;
      }
    }
    stopTimer();
    examFinishedFromMode = fromMode;
    questions.forEach((q) => revealed.add(q.index));
    screen = 'results';
    reviewFilter = 'all';
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function makeBtn(text, onClick, className) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn' + (className ? ' ' + className : '');
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }

  function toggleTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    if (isDark) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', 'dark');
    const label = isDark ? 'Dark Mode' : 'Light Mode';
    const startTheme = document.getElementById('themeBtn');
    if (startTheme) startTheme.textContent = label;
    const activeTheme = document.getElementById('activeThemeBtn');
    if (activeTheme) activeTheme.textContent = label;
  }

  function renderToolbar() {
    const bar = document.getElementById('activeToolbar');
    bar.replaceChildren();

    const left = document.createElement('div');
    left.className = 'btn-group';
    const right = document.createElement('div');
    right.className = 'btn-group';

    if (!isPracticeTest) {
      // Standard Quiz toolbar (no Exam mode / no timer)
      left.appendChild(makeBtn('Practice Mode', () => {
        screen = 'practice';
        showAllInPractice = true;
        render();
      }, screen === 'practice' ? 'active' : ''));
      left.appendChild(makeBtn('Study Mode', () => {
        screen = 'study';
        render();
      }, screen === 'study' ? 'active' : ''));
      left.appendChild(makeBtn('Shuffle', () => {
        resetAttempt(true);
        screen = 'practice';
        showAllInPractice = true;
        render();
      }));
      left.appendChild(makeBtn('Reset', () => {
        resetAttempt(false);
        screen = 'practice';
        showAllInPractice = true;
        render();
      }));
      left.appendChild(makeBtn('Print / PDF', () => window.print()));

      if (screen === 'practice') {
        const pill = document.createElement('span');
        pill.className = 'timer-pill';
        const checked = questions.filter((q) => revealed.has(q.index) && (q.correctIndices.length > 0 || q.correctText.length > 0));
        if (checked.length > 0) {
          const ok = checked.filter(isQuestionCorrect).length;
          pill.textContent = 'Score: ' + ok + '/' + checked.length + ' (' + Math.round((ok / checked.length) * 100) + '%)';
        } else {
          pill.textContent = 'Answered: ' + countAnswered() + '/' + questions.length;
        }
        right.appendChild(pill);
        right.appendChild(makeBtn('Submit All', () => finishAndScore('practice', false), 'primary'));
      } else if (screen === 'results') {
        right.appendChild(makeBtn('Try Again', () => {
          resetAttempt(false);
          screen = 'practice';
          showAllInPractice = true;
          render();
        }, 'primary'));
      }

      const themeToggle = makeBtn(
        document.documentElement.getAttribute('data-theme') === 'dark' ? 'Light Mode' : 'Dark Mode',
        toggleTheme
      );
      themeToggle.id = 'activeThemeBtn';
      right.appendChild(themeToggle);

      bar.appendChild(left);
      bar.appendChild(right);
      return;
    }

    // Practice Test toolbar (Practice Mode + Timed Exam Mode)
    left.appendChild(makeBtn('← Modes', () => {
      if (screen === 'exam' && !window.confirm('Exit Exam Mode? Current progress will be lost.')) return;
      stopTimer();
      screen = 'start';
      render();
    }));

    if (screen === 'practice') {
      left.appendChild(makeBtn(showAllInPractice ? 'One by One' : 'All Questions', () => {
        showAllInPractice = !showAllInPractice;
        render();
      }));
      left.appendChild(makeBtn(showNav ? 'Hide Navigator' : 'Navigator (' + countAnswered() + '/' + questions.length + ')', () => {
        showNav = !showNav;
        render();
      }));
      right.appendChild(makeBtn('Finish & Review', () => finishAndScore('practice', false), 'primary'));
    } else if (screen === 'exam') {
      const timerPill = document.createElement('span');
      timerPill.id = 'examTimerPill';
      timerPill.className = 'timer-pill' + (remainingSec <= 300 ? ' warning' : '');
      timerPill.textContent = '⏱ ' + formatClock(remainingSec);
      left.appendChild(timerPill);

      left.appendChild(makeBtn(timerPaused ? 'Resume' : 'Pause', () => {
        timerPaused = !timerPaused;
        renderToolbar();
      }));

      left.appendChild(makeBtn(showNav ? 'Hide Navigator' : 'Navigator (' + countAnswered() + '/' + questions.length + ')', () => {
        showNav = !showNav;
        render();
      }));

      right.appendChild(makeBtn('Finish Exam', () => finishAndScore('exam', false), 'primary'));
    } else if (screen === 'results') {
      left.appendChild(makeBtn('Retake Exam', () => launchMode('exam')));
      left.appendChild(makeBtn('Practice Mode', () => launchMode('practice')));
      right.appendChild(makeBtn('Print / PDF', () => window.print()));
    } else if (screen === 'study') {
      left.appendChild(makeBtn('Practice Mode', () => launchMode('practice')));
      left.appendChild(makeBtn('Exam Mode', () => launchMode('exam')));
      right.appendChild(makeBtn('Print / PDF', () => window.print(), 'primary'));
    }

    const themeToggle = makeBtn(
      document.documentElement.getAttribute('data-theme') === 'dark' ? 'Light Mode' : 'Dark Mode',
      toggleTheme
    );
    themeToggle.id = 'activeThemeBtn';
    right.appendChild(themeToggle);

    bar.appendChild(left);
    bar.appendChild(right);
  }

  function renderNavigator() {
    const panel = document.getElementById('navPanel');
    panel.replaceChildren();
    if (!showNav || (screen !== 'practice' && screen !== 'exam')) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');

    const legend = document.createElement('div');
    legend.className = 'nav-legend';
    legend.textContent = 'Answered: ' + countAnswered() + ' · Unanswered: ' + (questions.length - countAnswered()) + ' · Flagged: ' + flagged.size;
    panel.appendChild(legend);

    const grid = document.createElement('div');
    grid.className = 'nav-grid';

    questions.forEach((q, idx) => {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'nav-cell';
      if (idx === currentIdx) cell.classList.add('current');
      else if (isQuestionAnswered(q)) cell.classList.add('answered');
      if (flagged.has(q.index)) cell.classList.add('flagged');
      cell.textContent = String(idx + 1);
      cell.addEventListener('click', () => {
        currentIdx = idx;
        showAllInPractice = false;
        render();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
      grid.appendChild(cell);
    });

    panel.appendChild(grid);
  }

  function renderResultsSummary() {
    const container = document.getElementById('resultsSummary');
    container.replaceChildren();
    if (screen !== 'results') return;

    const gradable = questions.filter((q) => q.correctIndices.length > 0 || q.correctText.length > 0);
    const total = gradable.length || questions.length;
    const correctCount = gradable.filter(isQuestionCorrect).length;
    const skippedCount = gradable.filter((q) => !isQuestionAnswered(q)).length;
    const wrongCount = total - correctCount - skippedCount;
    const pct = total > 0 ? Math.round((correctCount / total) * 100) : 0;
    const passed = pct >= data.passPercent;

    const banner = document.createElement('div');
    banner.className = 'result-banner ' + (examFinishedFromMode === 'exam' ? (passed ? 'pass' : 'fail') : '');

    const verdict = document.createElement('div');
    verdict.className = 'result-verdict';
    if (examFinishedFromMode === 'exam') {
      verdict.textContent = (passed ? '✓ PASSED — ' : '✗ DID NOT PASS — ') + pct + '% (' + correctCount + ' / ' + total + ')';
    } else {
      verdict.textContent = 'Practice Summary — ' + pct + '% (' + correctCount + ' / ' + total + ')';
    }
    banner.appendChild(verdict);

    const metrics = document.createElement('div');
    metrics.className = 'result-metrics';
    const items = [
      'Correct: ' + correctCount,
      'Incorrect: ' + wrongCount,
      'Skipped: ' + skippedCount,
      'Flagged: ' + flagged.size
    ];
    if (examFinishedFromMode === 'exam') {
      items.push('Required: ' + data.passPercent + '%');
      items.push('Time taken: ' + formatClock(elapsedSec));
    }
    items.forEach((m) => {
      const span = document.createElement('span');
      span.textContent = m;
      metrics.appendChild(span);
    });
    banner.appendChild(metrics);
    container.appendChild(banner);

    // Domain / section breakdown when section metadata is available
    const domainMap = new Map();
    gradable.forEach((q) => {
      if (!q.section) return;
      if (!domainMap.has(q.section)) domainMap.set(q.section, { total: 0, correct: 0 });
      const entry = domainMap.get(q.section);
      entry.total++;
      if (isQuestionCorrect(q)) entry.correct++;
    });

    if (domainMap.size > 0) {
      const dCard = document.createElement('div');
      dCard.className = 'domain-card';
      const dTitle = document.createElement('div');
      dTitle.style.fontWeight = '700';
      dTitle.style.marginBottom = '8px';
      dTitle.textContent = 'Domain Breakdown';
      dCard.appendChild(dTitle);

      for (const [secName, stats] of domainMap.entries()) {
        const dPct = Math.round((stats.correct / stats.total) * 100);
        const row = document.createElement('div');
        row.className = 'domain-row';
        const lRow = document.createElement('div');
        lRow.className = 'domain-label-row';
        const nSpan = document.createElement('span');
        nSpan.textContent = secName;
        const pSpan = document.createElement('span');
        pSpan.textContent = stats.correct + ' / ' + stats.total + ' (' + dPct + '%)';
        lRow.appendChild(nSpan);
        lRow.appendChild(pSpan);
        const barBg = document.createElement('div');
        barBg.className = 'domain-bar-bg';
        const barFill = document.createElement('div');
        barFill.className = 'domain-bar-fill';
        barFill.style.width = dPct + '%';
        barBg.appendChild(barFill);
        row.appendChild(lRow);
        row.appendChild(barBg);
        dCard.appendChild(row);
      }
      container.appendChild(dCard);
    }

    // Filter pills for review
    const filterBar = document.createElement('div');
    filterBar.className = 'btn-group';
    filterBar.style.marginBottom = '16px';
    const filters = [
      ['all', 'All (' + questions.length + ')'],
      ['wrong', 'Incorrect (' + wrongCount + ')'],
      ['correct', 'Correct (' + correctCount + ')'],
      ['skipped', 'Skipped (' + skippedCount + ')'],
      ['flagged', 'Flagged (' + flagged.size + ')']
    ];
    filters.forEach(([key, label]) => {
      filterBar.appendChild(makeBtn(label, () => {
        reviewFilter = key;
        render();
      }, reviewFilter === key ? 'active' : ''));
    });
    container.appendChild(filterBar);
  }

  function buildQuestionCard(q, displayIdx, showSingleNav) {
    const card = document.createElement('div');
    card.className = 'card';

    const head = document.createElement('div');
    head.className = 'card-header';
    const num = document.createElement('span');
    num.className = 'q-num';
    num.textContent = 'Question ' + (displayIdx + 1) + ' of ' + questions.length;

    const badges = document.createElement('div');
    badges.className = 'q-badges';
    if (q.section) {
      const secPill = document.createElement('span');
      secPill.className = 'q-type';
      secPill.textContent = q.section;
      badges.appendChild(secPill);
    }
    const type = document.createElement('span');
    type.className = 'q-type';
    type.textContent = q.typeLabel + (q.isMulti ? ' · Select all that apply' : '');
    badges.appendChild(type);

    head.appendChild(num);
    head.appendChild(badges);
    card.appendChild(head);

    const qText = document.createElement('div');
    qText.className = 'q-text';
    qText.textContent = q.question;
    card.appendChild(qText);

    const showResult = screen === 'study' || screen === 'results' || (screen === 'practice' && revealed.has(q.index));
    const interactive = screen === 'practice' || screen === 'exam';
    const picked = selections.get(q.index) || new Set();

    if (q.options.length > 0) {
      const optWrap = document.createElement('div');
      optWrap.className = 'options';

      q.options.forEach((optText, oIdx) => {
        const optEl = document.createElement('div');
        optEl.className = 'option';
        const isPicked = picked.has(oIdx);
        const isCorrect = q.correctIndices.includes(oIdx);

        if (showResult) {
          if (isCorrect) optEl.classList.add('correct');
          else if (isPicked) optEl.classList.add('wrong');
        } else if (isPicked) {
          optEl.classList.add('selected');
        }

        const letter = document.createElement('span');
        letter.className = 'option-letter';
        letter.textContent = String.fromCharCode(65 + oIdx) + ')';

        const body = document.createElement('span');
        body.className = 'option-body';
        body.textContent = optText;

        optEl.appendChild(letter);
        optEl.appendChild(body);

        if (showResult && (isCorrect || isPicked)) {
          const tag = document.createElement('span');
          tag.className = 'option-tag';
          tag.textContent = isCorrect ? '✓ Correct' : '✗ Your pick';
          optEl.appendChild(tag);
        }

        if (interactive) {
          optEl.addEventListener('click', () => {
            const cur = new Set(selections.get(q.index) || []);
            if (q.isMulti) {
              if (cur.has(oIdx)) cur.delete(oIdx);
              else cur.add(oIdx);
            } else {
              cur.clear();
              cur.add(oIdx);
            }
            selections.set(q.index, cur);
            if (screen === 'practice') revealed.delete(q.index);
            render();
          });
        }

        optWrap.appendChild(optEl);
      });

      card.appendChild(optWrap);
    } else if (q.correctText.length > 0) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'blank-input';
      input.placeholder = 'Type your answer...';
      input.value = textInputs.get(q.index) || '';
      input.disabled = !interactive;
      input.addEventListener('input', () => {
        textInputs.set(q.index, input.value);
      });
      card.appendChild(input);
    }

    if (interactive) {
      const actions = document.createElement('div');
      actions.className = 'card-actions';

      const leftActs = document.createElement('div');
      leftActs.className = 'btn-group';
      const rightActs = document.createElement('div');
      rightActs.className = 'btn-group';

      const isFlagged = flagged.has(q.index);
      leftActs.appendChild(makeBtn(isFlagged ? '⚑ Flagged' : '⚐ Flag', () => {
        if (flagged.has(q.index)) flagged.delete(q.index);
        else flagged.add(q.index);
        render();
      }, isFlagged ? 'flagged' : ''));

      if (screen === 'practice') {
        leftActs.appendChild(makeBtn(showResult ? 'Hide Answer' : 'Check Answer', () => {
          if (revealed.has(q.index)) revealed.delete(q.index);
          else revealed.add(q.index);
          render();
        }, showResult ? '' : 'primary'));

        if (showResult && isQuestionAnswered(q) && (q.correctIndices.length > 0 || q.correctText.length > 0)) {
          const st = document.createElement('span');
          const ok = isQuestionCorrect(q);
          st.className = 'feedback-status ' + (ok ? 'ok' : 'bad');
          st.textContent = ok ? '✓ Correct!' : '✗ Incorrect';
          leftActs.appendChild(st);
        }
      }

      if (showSingleNav) {
        const prevBtn = makeBtn('← Previous', () => {
          if (currentIdx > 0) {
            currentIdx--;
            render();
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }
        });
        prevBtn.disabled = currentIdx === 0;
        rightActs.appendChild(prevBtn);

        if (currentIdx < questions.length - 1) {
          rightActs.appendChild(makeBtn('Next →', () => {
            currentIdx++;
            render();
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }, screen === 'exam' ? 'primary' : ''));
        } else {
          rightActs.appendChild(makeBtn(screen === 'exam' ? 'Finish Exam' : 'Finish & Review', () => {
            finishAndScore(screen, false);
          }, 'primary'));
        }
      }

      actions.appendChild(leftActs);
      actions.appendChild(rightActs);
      card.appendChild(actions);
    }

    // Explanation panel (visible in Study, Results, or Practice once checked)
    const expBox = document.createElement('div');
    expBox.className = 'explanation' + (showResult ? ' visible' : '');

    const expTitle = document.createElement('div');
    expTitle.className = 'explanation-title';
    if (q.correctIndices.length > 0) {
      const letters = q.correctIndices.map((i) => String.fromCharCode(65 + i)).join(', ');
      expTitle.textContent = 'Correct Answer: ' + letters;
    } else if (q.correctText.length > 0) {
      expTitle.textContent = 'Correct Answer: ' + q.correctText.join(', ');
    } else {
      expTitle.textContent = 'Notes & Solution';
    }
    expBox.appendChild(expTitle);

    q.explanations.forEach((ex) => {
      const line = document.createElement('div');
      line.className = 'explanation-item';
      line.textContent = (ex.label ? ex.label + ': ' : '') + ex.text;
      expBox.appendChild(line);
    });

    const appendFiles = (label, files) => {
      if (!files || files.length === 0) return;
      files.forEach((f) => {
        const heading = document.createElement('div');
        heading.className = 'explanation-item';
        heading.style.fontWeight = '700';
        heading.textContent = label + ' — ' + f.name;
        expBox.appendChild(heading);

        const pre = document.createElement('pre');
        pre.className = 'code-block';
        pre.textContent = f.content;
        expBox.appendChild(pre);
      });
    };
    appendFiles('Starter File', q.initialFiles);
    appendFiles('Solution', q.solutionFiles);

    card.appendChild(expBox);
    return card;
  }

  function render() {
    const startEl = document.getElementById('startScreen');
    const activeEl = document.getElementById('activeScreen');

    if (screen === 'start') {
      startEl.classList.remove('hidden');
      activeEl.classList.add('hidden');
      return;
    }

    startEl.classList.add('hidden');
    activeEl.classList.remove('hidden');

    renderToolbar();
    renderNavigator();
    renderResultsSummary();

    const progWrap = document.getElementById('progressBarWrap');
    const progFill = document.getElementById('progressBarFill');
    if (screen === 'exam' || screen === 'practice') {
      progWrap.classList.remove('hidden');
      const pct = questions.length > 0 ? Math.round((countAnswered() / questions.length) * 100) : 0;
      progFill.style.width = pct + '%';
    } else {
      progWrap.classList.add('hidden');
    }

    const root = document.getElementById('quizRoot');
    root.replaceChildren();

    if (screen === 'exam' || (screen === 'practice' && !showAllInPractice)) {
      if (questions[currentIdx]) {
        root.appendChild(buildQuestionCard(questions[currentIdx], currentIdx, true));
      }
    } else if (screen === 'practice' || screen === 'study') {
      questions.forEach((q, idx) => root.appendChild(buildQuestionCard(q, idx, false)));
    } else if (screen === 'results') {
      const filtered = questions
        .map((q, idx) => ({ q, idx }))
        .filter(({ q }) => {
          if (reviewFilter === 'all') return true;
          if (reviewFilter === 'flagged') return flagged.has(q.index);
          if (reviewFilter === 'skipped') return !isQuestionAnswered(q);
          if (reviewFilter === 'correct') return isQuestionAnswered(q) && isQuestionCorrect(q);
          if (reviewFilter === 'wrong') return isQuestionAnswered(q) && !isQuestionCorrect(q);
          return true;
        });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'card';
        empty.style.textAlign = 'center';
        empty.style.color = 'var(--muted)';
        empty.textContent = 'No questions match this filter.';
        root.appendChild(empty);
      } else {
        filtered.forEach(({ q, idx }) => root.appendChild(buildQuestionCard(q, idx, false)));
      }
    }
  }

  // Start screen bindings
  document.getElementById('startPracticeCard').addEventListener('click', () => launchMode('practice'));
  document.getElementById('startExamCard').addEventListener('click', () => launchMode('exam'));
  document.getElementById('openStudyBtn').addEventListener('click', () => launchMode('study'));
  document.getElementById('themeBtn').addEventListener('click', toggleTheme);

  // Keyboard navigation for single-question mode
  document.addEventListener('keydown', (e) => {
    if (screen !== 'exam' && !(screen === 'practice' && !showAllInPractice)) return;
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.key === 'ArrowRight' && currentIdx < questions.length - 1) {
      currentIdx++;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (e.key === 'ArrowLeft' && currentIdx > 0) {
      currentIdx--;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  render();
})();
</script>
</body>
</html>
`;
}

// Build quiz export payload according to user's selected quizFormat ('html' | 'txt')
function buildQuizExport(params) {
    const format = params.format || state.quizFormat || 'html';
    if (format === 'txt') {
        return {
            content: formatQuizAsText(params),
            ext: '.txt',
            mimeType: 'text/plain;charset=utf-8',
            label: 'TXT'
        };
    }
    return {
        content: formatQuizAsHtml(params),
        ext: '.html',
        mimeType: 'text/html;charset=utf-8',
        label: 'HTML'
    };
}

// Extract current lecture video source (for single-lecture Download button)
async function extractCurrentLectureMedia() {
    const lectureId = getLectureId();
    const courseInfo = await getCourseInfo();

    // Try API first so quality selection works accurately
    if (lectureId && courseInfo && courseInfo.id) {
        try {
            const media = await fetchLectureMedia(courseInfo.id, lectureId);
            if (media.sources.length > 0) {
                const chosen = selectSourceByQuality(media.sources, state.preferredQuality);
                return {
                    type: 'video',
                    url: chosen.url,
                    qualityLabel: chosen.label,
                    courseName: courseInfo.title
                };
            }
            if (media.assetType === 'Article' && media.articleBody) {
                return {
                    type: 'text',
                    content: htmlToPlainText(media.articleBody),
                    courseName: courseInfo.title
                };
            }
            if (media.hasOnlyStreaming) {
                return {
                    type: 'drm_or_streaming',
                    courseName: courseInfo.title
                };
            }
        } catch (error) {
            console.warn('API lecture media fetch failed, trying DOM fallback:', error);
        }
    }

    // Fallback: inspect <video> element directly
    const videoElement = document.querySelector('video');
    if (videoElement) {
        if (isMp4Source(videoElement.src, 'video/mp4')) {
            return {
                type: 'video',
                url: videoElement.src,
                qualityLabel: 'Direct',
                courseName: courseInfo ? courseInfo.title : ''
            };
        }
        const sourceElements = videoElement.querySelectorAll('source');
        for (const source of sourceElements) {
            if (isMp4Source(source.src, source.type)) {
                return {
                    type: 'video',
                    url: source.src,
                    qualityLabel: 'Direct',
                    courseName: courseInfo ? courseInfo.title : ''
                };
            }
        }
    }

    // Fallback: extract text from page DOM
    const textContent = extractPageTextContent();
    if (textContent) {
        return {
            type: 'text',
            content: textContent,
            courseName: courseInfo ? courseInfo.title : ''
        };
    }

    return null;
}

// Extract lecture title from page DOM
function extractCurrentLectureTitle() {
    const selectors = [
        '[data-purpose="lecture-title"]',
        'button[data-purpose="go-to-next"] + div span',
        '.ud-app-loader.ud-component--course-taking--lecture-view h1',
        '.curriculum-item-link--active [data-purpose="item-title"]',
        '.curriculum-item-link--active span',
        '.curriculum-item-link--active',
        '.video-viewer--title-overlay--3Rj55',
        '.ud-heading-serif-xl',
        '.heading-secondary',
        '.udlite-heading-xl',
        '.udlite-heading-lg',
        '.ud-breadcrumb-item--current',
        'h1[data-purpose="title"]',
        '[data-purpose="curriculum-item-title"]',
        'main h1:not([data-purpose="course-header-title"])',
        '.app--content-column h1:not([data-purpose="course-header-title"])'
    ];

    for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (element) {
            const clone = element.cloneNode(true);
            clone.querySelectorAll('[id^="udemy-downloader-"]').forEach((el) => el.remove());

            let rawTitle = clone.textContent.trim()
                .replace(/^Course:\s*/i, '')
                .replace(/^Lecture:\s*/i, '')
                .replace(/^Video:\s*/i, '');

            if (!rawTitle) continue;

            let lectureNumber = '';
            const numberElement = document.querySelector('[data-purpose="lecture-number"]');
            if (numberElement) {
                lectureNumber = numberElement.textContent.trim().replace(/\.$/, '') + ' - ';
            }

            return (lectureNumber + rawTitle).replace(/\s+/g, ' ').trim();
        }
    }

    const pageTitle = document.title.replace(/\s*\|\s*Udemy\s*$/i, '').replace(/\s+/g, ' ').trim();
    return pageTitle && pageTitle !== 'Udemy' ? pageTitle : 'Udemy_Video';
}

// Fallback text extraction from current page DOM
function extractPageTextContent() {
    const selectors = [
        '.text-viewer--container--TFOCA',
        '.lecture-text-container',
        '.lecture-content',
        '[data-purpose="lecture-text-container"]',
        '.article-asset__body',
        '.show-more--content--3H5pT'
    ];

    for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (el) {
            const text = htmlToPlainText(el.innerHTML) || el.textContent.trim();
            if (text) return text;
        }
    }
    return '';
}

// Single-lecture / single-quiz download button handler
async function handleSingleDownloadClick() {
    try {
        await loadPreferences();

        // Check if current page is a Udemy quiz page
        const quizId = getQuizId();
        if (quizId) {
            showNotification('Extracting current quiz...', 'info');
            const courseInfo = await getCourseInfo();
            const { assessments, quizMeta } = await fetchQuizData(quizId, courseInfo ? courseInfo.id : null);

            if (!assessments || assessments.length === 0) {
                showNotification('No quiz questions found to download.', 'error');
                return;
            }

            const quizTitle = (quizMeta && quizMeta.title) || extractCurrentLectureTitle() || `Quiz_${quizId}`;
            const exported = buildQuizExport({
                title: quizTitle,
                description: (quizMeta && quizMeta.description) || '',
                courseName: courseInfo ? courseInfo.title : '',
                sectionName: '',
                quizType: (quizMeta && quizMeta.type) || 'simple-quiz',
                durationSec: (quizMeta && quizMeta.duration) || 0,
                passPercent: quizMeta && typeof quizMeta.pass_percent === 'number' ? quizMeta.pass_percent : null,
                assessments,
                format: state.quizFormat
            });

            const response = await callAPI('runtime', 'sendMessage', {
                action: 'downloadText',
                content: exported.content,
                mimeType: exported.mimeType,
                filename: `Quiz - ${quizTitle}${exported.ext}`,
                courseName: courseInfo ? courseInfo.title : '',
                organizeFolders: state.organizeFolders
            });

            if (response && response.canceled) return;
            if (response && response.success) {
                showNotification(`Quiz downloaded as ${exported.label} (${assessments.length} questions)!`, 'success');
            } else {
                showNotification('Error: ' + ((response && response.error) || 'Quiz download failed'), 'error');
            }
            return;
        }

        showNotification('Extracting current lecture...', 'info');

        const media = await extractCurrentLectureMedia();
        if (!media) {
            showNotification('No downloadable video or text content found.', 'error');
            return;
        }

        if (media.type === 'drm_or_streaming') {
            showNotification('This video is DRM-protected or streaming-only (no MP4 available).', 'error');
            return;
        }

        const title = extractCurrentLectureTitle();

        if (media.type === 'text') {
            const response = await callAPI('runtime', 'sendMessage', {
                action: 'downloadText',
                content: media.content,
                filename: `${title}.txt`,
                courseName: media.courseName,
                organizeFolders: state.organizeFolders
            });

            if (response && response.canceled) return;
            if (response && response.success) {
                showNotification('Text lecture downloaded successfully.', 'success');
            } else {
                showNotification('Error: ' + ((response && response.error) || 'Text download failed'), 'error');
            }
            return;
        }

        showNotification(`Downloading (${media.qualityLabel})...`, 'info');
        const response = await callAPI('runtime', 'sendMessage', {
            action: 'downloadVideo',
            url: media.url,
            filename: `${title}.mp4`,
            courseName: media.courseName,
            organizeFolders: state.organizeFolders
        });

        if (response && response.canceled) return;
        if (response && response.success) {
            showNotification(`Downloaded (${media.qualityLabel})!`, 'success');
        } else {
            showNotification('Download error: ' + ((response && response.error) || 'Unknown error'), 'error');
        }
    } catch (error) {
        console.error('Error in handleSingleDownloadClick:', error);
        showNotification('Error downloading content: ' + error.message, 'error');
    }
}

// ============================================================================
// COURSE DOWNLOADER MODAL (Bulk / Selective Download + Quality Picker)
// ============================================================================

function getAllLectures() {
    if (!state.curriculum) return [];
    return state.curriculum.flatMap((section) => section.lectures);
}

function getAllVideoLectures() {
    return getAllLectures().filter((lec) => lec.isVideo);
}

function getAllQuizzes() {
    return getAllLectures().filter((lec) => lec.isQuiz);
}

function updateSelectionCounters() {
    const allLectures = getAllLectures();
    const totalVideos = allLectures.filter((l) => l.isVideo).length;
    const totalQuizzes = allLectures.filter((l) => l.isQuiz).length;
    const selectedCount = state.selectedIds.size;

    const badge = document.getElementById('udemy-dl-count-badge');
    if (badge) {
        const quizPart = totalQuizzes > 0 ? ` · ${totalQuizzes} quiz${totalQuizzes === 1 ? '' : 'zes'}` : '';
        badge.textContent = `${selectedCount} selected (${totalVideos} videos${quizPart})`;
    }

    const dlSelectedBtn = document.getElementById('udemy-dl-start-selected');
    if (dlSelectedBtn) {
        dlSelectedBtn.textContent = `Download Selected (${selectedCount})`;
        dlSelectedBtn.disabled = state.isBulkRunning || selectedCount === 0;
    }

    const dlAllBtn = document.getElementById('udemy-dl-start-all');
    if (dlAllBtn) {
        dlAllBtn.disabled = state.isBulkRunning || totalVideos === 0;
    }

    const selQuizzesBtn = document.getElementById('udemy-dl-select-all-quizzes');
    if (selQuizzesBtn) {
        selQuizzesBtn.disabled = state.isBulkRunning || totalQuizzes === 0;
    }

    // Update each section's tri-state checkbox
    for (const [, secRef] of state.sectionRefs.entries()) {
        const selectable = secRef.lectures.filter((l) => l.downloadableType);
        if (selectable.length === 0) {
            secRef.checkbox.checked = false;
            secRef.checkbox.indeterminate = false;
            continue;
        }
        const checkedCount = selectable.filter((l) => state.selectedIds.has(l.uid)).length;
        secRef.checkbox.checked = checkedCount === selectable.length;
        secRef.checkbox.indeterminate = checkedCount > 0 && checkedCount < selectable.length;
    }
}

function setRowStatus(lectureId, text, statusClass) {
    const ref = state.rowRefs.get(lectureId);
    if (!ref) return;
    ref.statusEl.className = 'udemy-dl-status';
    if (text) {
        ref.statusEl.textContent = text;
        ref.statusEl.classList.add('visible', statusClass || 'queued');
    } else {
        ref.statusEl.textContent = '';
    }
}

function updateBulkProgressUI({ completed, total, skipped, errors, currentLabel }) {
    const wrap = document.getElementById('udemy-dl-progress-wrap');
    const bar = document.getElementById('udemy-dl-progress-fill');
    const labelEl = document.getElementById('udemy-dl-progress-label');
    const statsEl = document.getElementById('udemy-dl-progress-stats');

    const pct = total > 0 ? Math.round(((completed + skipped + errors) / total) * 100) : 0;

    if (wrap) wrap.classList.add('visible');
    if (bar) bar.style.width = `${pct}%`;
    if (labelEl) labelEl.textContent = currentLabel || '';
    if (statsEl) {
        statsEl.textContent = `Done: ${completed}/${total} · Skipped: ${skipped} · Errors: ${errors}`;
    }

    // Update minimized floating pill too
    if (state.progressPillEl) {
        if (state.isBulkRunning) {
            state.progressPillEl.textContent = `⬇ Downloading ${completed + skipped + errors}/${total} (${pct}%) — View`;
            if (state.modalEl && state.modalEl.classList.contains('udemy-dl-hidden')) {
                state.progressPillEl.classList.add('visible');
            }
        } else {
            state.progressPillEl.classList.remove('visible');
        }
    }
}

function setControlsLocked(locked) {
    const ids = [
        'udemy-dl-quality-select',
        'udemy-dl-quiz-format-select',
        'udemy-dl-select-all-videos',
        'udemy-dl-select-all-quizzes',
        'udemy-dl-select-all-items',
        'udemy-dl-clear-selection',
        'udemy-dl-refresh-btn',
        'udemy-dl-organize-folders'
    ];
    ids.forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.disabled = locked;
    });

    for (const [, ref] of state.rowRefs.entries()) {
        if (ref.selectable) ref.checkbox.disabled = locked;
    }
    for (const [, secRef] of state.sectionRefs.entries()) {
        secRef.checkbox.disabled = locked;
    }

    const cancelBtn = document.getElementById('udemy-dl-cancel-btn');
    if (cancelBtn) {
        cancelBtn.classList.toggle('visible', locked);
        cancelBtn.disabled = false;
        cancelBtn.textContent = 'Cancel';
    }

    updateSelectionCounters();
}

function applySearchFilter(query) {
    const q = (query || '').trim().toLowerCase();
    for (const [, secRef] of state.sectionRefs.entries()) {
        const sectionMatches = secRef.title.toLowerCase().includes(q);
        let anyVisible = false;

        for (const lec of secRef.lectures) {
            const ref = state.rowRefs.get(lec.uid);
            if (!ref) continue;
            const visible = !q || sectionMatches || lec.title.toLowerCase().includes(q) || lec.assetType.toLowerCase().includes(q);
            ref.row.classList.toggle('udemy-dl-hidden', !visible);
            if (visible) anyVisible = true;
        }

        secRef.container.style.display = anyVisible ? '' : 'none';
        if (q && anyVisible) {
            secRef.container.classList.remove('collapsed');
        }
    }
}

function renderCurriculumList(sections) {
    const body = document.getElementById('udemy-dl-body');
    if (!body) return;

    body.textContent = '';
    state.rowRefs.clear();
    state.sectionRefs.clear();

    if (!sections || sections.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'udemy-dl-state-msg';
        empty.textContent = 'No lectures found in this course.';
        body.appendChild(empty);
        updateSelectionCounters();
        return;
    }

    for (const section of sections) {
        const secEl = document.createElement('div');
        secEl.className = 'udemy-dl-section';

        const headerEl = document.createElement('div');
        headerEl.className = 'udemy-dl-section-header';

        const secCheckbox = document.createElement('input');
        secCheckbox.type = 'checkbox';
        secCheckbox.className = 'udemy-dl-checkbox';
        secCheckbox.title = 'Select/deselect all downloadable lectures in this section';

        secCheckbox.addEventListener('click', (e) => e.stopPropagation());
        secCheckbox.addEventListener('change', () => {
            const checked = secCheckbox.checked;
            for (const lec of section.lectures) {
                if (!lec.downloadableType) continue;
                const ref = state.rowRefs.get(lec.uid);
                if (checked) {
                    state.selectedIds.add(lec.uid);
                } else {
                    state.selectedIds.delete(lec.uid);
                }
                if (ref) ref.checkbox.checked = checked;
            }
            updateSelectionCounters();
        });

        const secTitle = document.createElement('span');
        secTitle.className = 'udemy-dl-section-title';
        secTitle.textContent = `Section ${section.index}: ${section.title}`;

        const videoCount = section.lectures.filter((l) => l.isVideo).length;
        const quizCount = section.lectures.filter((l) => l.isQuiz).length;
        const secMeta = document.createElement('span');
        secMeta.className = 'udemy-dl-section-meta';
        const metaParts = [`${videoCount} video${videoCount === 1 ? '' : 's'}`];
        if (quizCount > 0) metaParts.push(`${quizCount} quiz${quizCount === 1 ? '' : 'zes'}`);
        metaParts.push(`${section.lectures.length} total`);
        secMeta.textContent = metaParts.join(' · ');

        const chevron = document.createElement('span');
        chevron.className = 'udemy-dl-section-chevron';
        chevron.textContent = '▼';

        headerEl.appendChild(secCheckbox);
        headerEl.appendChild(secTitle);
        headerEl.appendChild(secMeta);
        headerEl.appendChild(chevron);

        headerEl.addEventListener('click', () => {
            secEl.classList.toggle('collapsed');
        });

        const listEl = document.createElement('div');
        listEl.className = 'udemy-dl-lecture-list';

        for (const lec of section.lectures) {
            const row = document.createElement('div');
            row.className = 'udemy-dl-lecture-row';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.className = 'udemy-dl-checkbox';
            cb.id = `udemy-dl-item-${lec.uid.replace(':', '-')}`;
            cb.disabled = !lec.downloadableType;
            cb.checked = state.selectedIds.has(lec.uid);

            cb.addEventListener('change', () => {
                if (cb.checked) {
                    state.selectedIds.add(lec.uid);
                } else {
                    state.selectedIds.delete(lec.uid);
                }
                updateSelectionCounters();
            });

            const label = document.createElement('label');
            label.className = 'udemy-dl-lecture-label';
            label.htmlFor = cb.id;

            const titleSpan = document.createElement('span');
            titleSpan.className = 'udemy-dl-lecture-title';
            const displayPrefix = lec.isQuiz ? `Quiz ${lec.objectIndex}: ` : `${lec.objectIndex}. `;
            titleSpan.textContent = `${displayPrefix}${lec.title}`;
            titleSpan.title = `${displayPrefix}${lec.title}`;

            const pill = document.createElement('span');
            pill.className = `udemy-dl-type-pill ${
                lec.isVideo
                    ? 'udemy-dl-type-video'
                    : lec.isQuiz
                      ? 'udemy-dl-type-quiz'
                      : lec.isArticle
                        ? 'udemy-dl-type-article'
                        : 'udemy-dl-type-other'
            }`;
            pill.textContent = lec.isVideo ? 'Video' : lec.isArticle ? 'Article' : lec.assetType;

            label.appendChild(titleSpan);
            label.appendChild(pill);

            const durSpan = document.createElement('span');
            durSpan.className = 'udemy-dl-duration';
            durSpan.textContent = formatDuration(lec.durationSec);

            const statusEl = document.createElement('span');
            statusEl.className = 'udemy-dl-status';

            row.appendChild(cb);
            row.appendChild(label);
            if (durSpan.textContent) row.appendChild(durSpan);
            row.appendChild(statusEl);
            listEl.appendChild(row);

            state.rowRefs.set(lec.uid, {
                row,
                checkbox: cb,
                statusEl,
                selectable: lec.downloadableType
            });
        }

        secEl.appendChild(headerEl);
        secEl.appendChild(listEl);
        body.appendChild(secEl);

        state.sectionRefs.set(section.index, {
            checkbox: secCheckbox,
            container: secEl,
            title: section.title,
            lectures: section.lectures
        });
    }

    updateSelectionCounters();
}

// Start sequential bulk download of selected lectures
async function startBulkDownload(lecturesToDownload) {
    if (state.isBulkRunning) return;
    if (!lecturesToDownload || lecturesToDownload.length === 0) {
        showNotification('Please select at least one lecture to download.', 'error');
        return;
    }

    const courseInfo = state.courseInfo || (await getCourseInfo());
    if (!courseInfo || !courseInfo.id) {
        showNotification('Could not determine course ID.', 'error');
        return;
    }

    state.isBulkRunning = true;
    state.cancelRequested = false;
    setControlsLocked(true);

    // Clear previous statuses and mark selected items as Queued
    for (const [uid] of state.rowRefs.entries()) {
        setRowStatus(uid, '', '');
    }
    for (const lec of lecturesToDownload) {
        setRowStatus(lec.uid, 'Queued', 'queued');
    }

    const total = lecturesToDownload.length;
    let completed = 0;
    let skipped = 0;
    let errors = 0;
    const chosenQuality = state.preferredQuality;
    const organizeFolders = state.organizeFolders;

    updateBulkProgressUI({
        completed,
        total,
        skipped,
        errors,
        currentLabel: `Starting download (${chosenQuality === 'highest' ? 'Highest' : chosenQuality === 'lowest' ? 'Lowest' : chosenQuality + 'p'})...`
    });

    for (let i = 0; i < lecturesToDownload.length; i++) {
        if (state.cancelRequested) break;

        const lec = lecturesToDownload[i];
        const ref = state.rowRefs.get(lec.uid);
        if (ref && ref.row) {
            ref.row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }

        const sectionFolder = `${padNumber(lec.sectionIndex, 2)} - ${lec.sectionTitle}`;
        const lecturePrefix = padNumber(lec.objectIndex, 3);

        setRowStatus(lec.uid, lec.isQuiz ? 'Fetching quiz...' : 'Fetching URL...', 'active');
        updateBulkProgressUI({
            completed,
            total,
            skipped,
            errors,
            currentLabel: `[${i + 1}/${total}] Fetching: ${lec.title}`
        });

        try {
            if (lec.isQuiz) {
                const { assessments, quizMeta } = await fetchQuizData(lec.id, courseInfo.id);
                if (state.cancelRequested) break;

                if (!assessments || assessments.length === 0) {
                    skipped++;
                    setRowStatus(lec.uid, 'No questions found', 'skipped');
                    continue;
                }

                const exported = buildQuizExport({
                    title: lec.title,
                    description: lec.description || (quizMeta && quizMeta.description) || '',
                    courseName: courseInfo.title,
                    sectionName: sectionFolder,
                    quizType: lec.quizType || (quizMeta && quizMeta.type) || 'simple-quiz',
                    durationSec: lec.durationSec || (quizMeta && quizMeta.duration) || 0,
                    passPercent:
                        typeof lec.passPercent === 'number'
                            ? lec.passPercent
                            : quizMeta && typeof quizMeta.pass_percent === 'number'
                              ? quizMeta.pass_percent
                              : null,
                    assessments,
                    format: state.quizFormat
                });

                setRowStatus(lec.uid, `Saving ${exported.label} (${assessments.length} Qs)...`, 'active');
                const quizPrefix = padNumber(lec.objectIndex, 2);
                const response = await callAPI('runtime', 'sendMessage', {
                    action: 'downloadText',
                    content: exported.content,
                    mimeType: exported.mimeType,
                    filename: `Quiz ${quizPrefix} - ${lec.title}${exported.ext}`,
                    courseName: courseInfo.title,
                    sectionName: sectionFolder,
                    organizeFolders
                });

                if (state.cancelRequested || (response && response.canceled)) {
                    setRowStatus(lec.uid, 'Canceled', 'skipped');
                    state.cancelRequested = true;
                    break;
                }

                if (response && response.success) {
                    completed++;
                    setRowStatus(lec.uid, `Done (${exported.label} · ${assessments.length} Qs) ✓`, 'done');
                } else {
                    errors++;
                    setRowStatus(lec.uid, 'Save failed', 'error');
                }
            } else {
                const media = await fetchLectureMedia(courseInfo.id, lec.id);
                if (state.cancelRequested) break;

                if (lec.isVideo) {
                    const selectedSource = selectSourceByQuality(media.sources, chosenQuality);
                    if (!selectedSource) {
                        skipped++;
                        setRowStatus(
                            lec.uid,
                            media.hasOnlyStreaming ? 'Skipped (DRM / No MP4)' : 'No MP4 found',
                            'skipped'
                        );
                        continue;
                    }

                    setRowStatus(lec.uid, `Downloading (${selectedSource.label})...`, 'active');
                    updateBulkProgressUI({
                        completed,
                        total,
                        skipped,
                        errors,
                        currentLabel: `[${i + 1}/${total}] Downloading (${selectedSource.label}): ${lec.title}`
                    });

                    const response = await callAPI('runtime', 'sendMessage', {
                        action: 'downloadVideo',
                        url: selectedSource.url,
                        filename: `${lecturePrefix} - ${lec.title}.mp4`,
                        courseName: courseInfo.title,
                        sectionName: sectionFolder,
                        organizeFolders
                    });

                    if (state.cancelRequested || (response && response.canceled)) {
                        setRowStatus(lec.uid, 'Canceled', 'skipped');
                        state.cancelRequested = true;
                        break;
                    }

                    if (response && response.success) {
                        completed++;
                        setRowStatus(lec.uid, `Done (${selectedSource.label}) ✓`, 'done');
                    } else {
                        errors++;
                        setRowStatus(lec.uid, 'Download failed', 'error');
                    }
                } else if (lec.isArticle) {
                    const text = htmlToPlainText(media.articleBody);
                    if (!text) {
                        skipped++;
                        setRowStatus(lec.uid, 'No text content', 'skipped');
                        continue;
                    }

                    setRowStatus(lec.uid, 'Saving text...', 'active');
                    const response = await callAPI('runtime', 'sendMessage', {
                        action: 'downloadText',
                        content: text,
                        filename: `${lecturePrefix} - ${lec.title}.txt`,
                        courseName: courseInfo.title,
                        sectionName: sectionFolder,
                        organizeFolders
                    });

                    if (state.cancelRequested || (response && response.canceled)) {
                        setRowStatus(lec.uid, 'Canceled', 'skipped');
                        state.cancelRequested = true;
                        break;
                    }

                    if (response && response.success) {
                        completed++;
                        setRowStatus(lec.uid, 'Done (TXT) ✓', 'done');
                    } else {
                        errors++;
                        setRowStatus(lec.uid, 'Save failed', 'error');
                    }
                } else {
                    skipped++;
                    setRowStatus(lec.uid, 'Unsupported type', 'skipped');
                }
            }
        } catch (error) {
            console.error(`Error downloading item ${lec.uid} (${lec.title}):`, error);
            errors++;
            setRowStatus(lec.uid, 'Error', 'error');
        }

        updateBulkProgressUI({
            completed,
            total,
            skipped,
            errors,
            currentLabel: `[${i + 1}/${total}] Finished: ${lec.title}`
        });

        // Brief polite pause between lectures
        if (i < lecturesToDownload.length - 1 && !state.cancelRequested) {
            await wait(1200);
        }
    }

    const wasCanceled = state.cancelRequested;
    state.isBulkRunning = false;
    state.cancelRequested = false;
    setControlsLocked(false);

    const summaryLabel = wasCanceled
        ? `Canceled — Downloaded ${completed} of ${total}`
        : `Completed! Downloaded ${completed} of ${total}`;

    updateBulkProgressUI({
        completed,
        total,
        skipped,
        errors,
        currentLabel: summaryLabel
    });

    showNotification(
        wasCanceled
            ? `Bulk download canceled (${completed}/${total} downloaded).`
            : `Bulk download finished: ${completed} downloaded${skipped ? `, ${skipped} skipped` : ''}${errors ? `, ${errors} errors` : ''}.`,
        errors > 0 || wasCanceled ? 'info' : 'success'
    );
}

// Build the modal DOM once and reuse it
function ensureModalCreated() {
    if (state.modalEl) return state.modalEl;
    injectStyles();

    const backdrop = document.createElement('div');
    backdrop.id = 'udemy-dl-modal-backdrop';
    backdrop.className = 'udemy-dl-backdrop udemy-dl-hidden';

    const modal = document.createElement('div');
    modal.className = 'udemy-dl-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Udemy Course Downloader');

    // Header
    const header = document.createElement('div');
    header.className = 'udemy-dl-header';

    const headerText = document.createElement('div');
    headerText.className = 'udemy-dl-header-text';

    const title = document.createElement('h2');
    title.className = 'udemy-dl-title';
    title.textContent = 'Course Video Downloader';

    const subtitle = document.createElement('div');
    subtitle.id = 'udemy-dl-course-subtitle';
    subtitle.className = 'udemy-dl-subtitle';
    subtitle.textContent = 'Loading course...';

    headerText.appendChild(title);
    headerText.appendChild(subtitle);

    const headerActions = document.createElement('div');
    headerActions.className = 'udemy-dl-header-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.id = 'udemy-dl-refresh-btn';
    refreshBtn.type = 'button';
    refreshBtn.className = 'udemy-dl-icon-btn';
    refreshBtn.textContent = '↻ Refresh';
    refreshBtn.addEventListener('click', () => loadCurriculumIntoModal(true));

    const closeBtn = document.createElement('button');
    closeBtn.id = 'udemy-dl-close-btn';
    closeBtn.type = 'button';
    closeBtn.className = 'udemy-dl-icon-btn';
    closeBtn.textContent = '✕';
    closeBtn.title = 'Close (downloads continue in background)';
    closeBtn.addEventListener('click', closeModal);

    headerActions.appendChild(refreshBtn);
    headerActions.appendChild(closeBtn);
    header.appendChild(headerText);
    header.appendChild(headerActions);

    // Toolbar
    const toolbar = document.createElement('div');
    toolbar.className = 'udemy-dl-toolbar';

    // Quality picker
    const qualityGroup = document.createElement('div');
    qualityGroup.className = 'udemy-dl-control-group';

    const qualityLabel = document.createElement('label');
    qualityLabel.className = 'udemy-dl-label';
    qualityLabel.htmlFor = 'udemy-dl-quality-select';
    qualityLabel.textContent = 'Video Quality:';

    const qualitySelect = document.createElement('select');
    qualitySelect.id = 'udemy-dl-quality-select';
    qualitySelect.className = 'udemy-dl-select';
    for (const opt of QUALITY_OPTIONS) {
        const optionEl = document.createElement('option');
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        qualitySelect.appendChild(optionEl);
    }
    qualitySelect.value = state.preferredQuality;
    qualitySelect.addEventListener('change', async () => {
        state.preferredQuality = qualitySelect.value;
        updateInlineQualityBadge();
        await storageSet({ preferredQuality: state.preferredQuality });
    });

    qualityGroup.appendChild(qualityLabel);
    qualityGroup.appendChild(qualitySelect);

    // Quiz format picker
    const quizFormatGroup = document.createElement('div');
    quizFormatGroup.className = 'udemy-dl-control-group';

    const quizFormatLabel = document.createElement('label');
    quizFormatLabel.className = 'udemy-dl-label';
    quizFormatLabel.htmlFor = 'udemy-dl-quiz-format-select';
    quizFormatLabel.textContent = 'Quiz Format:';

    const quizFormatSelect = document.createElement('select');
    quizFormatSelect.id = 'udemy-dl-quiz-format-select';
    quizFormatSelect.className = 'udemy-dl-select';
    for (const opt of QUIZ_FORMAT_OPTIONS) {
        const optionEl = document.createElement('option');
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        quizFormatSelect.appendChild(optionEl);
    }
    quizFormatSelect.value = state.quizFormat;
    quizFormatSelect.addEventListener('change', async () => {
        state.quizFormat = quizFormatSelect.value;
        await storageSet({ quizFormat: state.quizFormat });
    });

    quizFormatGroup.appendChild(quizFormatLabel);
    quizFormatGroup.appendChild(quizFormatSelect);

    // Search input
    const searchInput = document.createElement('input');
    searchInput.id = 'udemy-dl-search-input';
    searchInput.type = 'search';
    searchInput.className = 'udemy-dl-search';
    searchInput.placeholder = 'Search lectures, quizzes, or sections...';
    searchInput.addEventListener('input', () => applySearchFilter(searchInput.value));

    toolbar.appendChild(qualityGroup);
    toolbar.appendChild(quizFormatGroup);
    toolbar.appendChild(searchInput);

    // Selection buttons row
    const btnRow = document.createElement('div');
    btnRow.className = 'udemy-dl-toolbar-btns';

    const leftBtns = document.createElement('div');
    leftBtns.className = 'udemy-dl-toolbar-left';

    const selectAllVideosBtn = document.createElement('button');
    selectAllVideosBtn.id = 'udemy-dl-select-all-videos';
    selectAllVideosBtn.type = 'button';
    selectAllVideosBtn.className = 'udemy-dl-btn-small';
    selectAllVideosBtn.textContent = 'Videos Only';
    selectAllVideosBtn.addEventListener('click', () => {
        state.selectedIds.clear();
        for (const lec of getAllLectures()) {
            const ref = state.rowRefs.get(lec.uid);
            if (lec.isVideo) {
                state.selectedIds.add(lec.uid);
                if (ref) ref.checkbox.checked = true;
            } else if (ref) {
                ref.checkbox.checked = false;
            }
        }
        updateSelectionCounters();
    });

    const selectAllQuizzesBtn = document.createElement('button');
    selectAllQuizzesBtn.id = 'udemy-dl-select-all-quizzes';
    selectAllQuizzesBtn.type = 'button';
    selectAllQuizzesBtn.className = 'udemy-dl-btn-small';
    selectAllQuizzesBtn.textContent = 'Quizzes Only';
    selectAllQuizzesBtn.addEventListener('click', () => {
        state.selectedIds.clear();
        for (const lec of getAllLectures()) {
            const ref = state.rowRefs.get(lec.uid);
            if (lec.isQuiz) {
                state.selectedIds.add(lec.uid);
                if (ref) ref.checkbox.checked = true;
            } else if (ref) {
                ref.checkbox.checked = false;
            }
        }
        updateSelectionCounters();
    });

    const selectAllItemsBtn = document.createElement('button');
    selectAllItemsBtn.id = 'udemy-dl-select-all-items';
    selectAllItemsBtn.type = 'button';
    selectAllItemsBtn.className = 'udemy-dl-btn-small';
    selectAllItemsBtn.textContent = 'Select All';
    selectAllItemsBtn.title = 'Select all videos, articles, and quizzes';
    selectAllItemsBtn.addEventListener('click', () => {
        state.selectedIds.clear();
        for (const lec of getAllLectures()) {
            if (!lec.downloadableType) continue;
            state.selectedIds.add(lec.uid);
            const ref = state.rowRefs.get(lec.uid);
            if (ref) ref.checkbox.checked = true;
        }
        updateSelectionCounters();
    });

    const clearBtn = document.createElement('button');
    clearBtn.id = 'udemy-dl-clear-selection';
    clearBtn.type = 'button';
    clearBtn.className = 'udemy-dl-btn-small';
    clearBtn.textContent = 'Clear';
    clearBtn.addEventListener('click', () => {
        state.selectedIds.clear();
        for (const [, ref] of state.rowRefs.entries()) {
            ref.checkbox.checked = false;
        }
        updateSelectionCounters();
    });

    leftBtns.appendChild(selectAllVideosBtn);
    leftBtns.appendChild(selectAllQuizzesBtn);
    leftBtns.appendChild(selectAllItemsBtn);
    leftBtns.appendChild(clearBtn);

    const countBadge = document.createElement('span');
    countBadge.id = 'udemy-dl-count-badge';
    countBadge.className = 'udemy-dl-count-badge';
    countBadge.textContent = '0 selected';

    btnRow.appendChild(leftBtns);
    btnRow.appendChild(countBadge);
    toolbar.appendChild(btnRow);

    // Body
    const body = document.createElement('div');
    body.id = 'udemy-dl-body';
    body.className = 'udemy-dl-body';

    // Footer
    const footer = document.createElement('div');
    footer.className = 'udemy-dl-footer';

    const progressWrap = document.createElement('div');
    progressWrap.id = 'udemy-dl-progress-wrap';
    progressWrap.className = 'udemy-dl-progress-wrap';

    const progressText = document.createElement('div');
    progressText.className = 'udemy-dl-progress-text';

    const progressLabel = document.createElement('span');
    progressLabel.id = 'udemy-dl-progress-label';
    const progressStats = document.createElement('span');
    progressStats.id = 'udemy-dl-progress-stats';
    progressText.appendChild(progressLabel);
    progressText.appendChild(progressStats);

    const progressBg = document.createElement('div');
    progressBg.className = 'udemy-dl-progress-bar-bg';
    const progressFill = document.createElement('div');
    progressFill.id = 'udemy-dl-progress-fill';
    progressFill.className = 'udemy-dl-progress-bar-fill';
    progressBg.appendChild(progressFill);

    progressWrap.appendChild(progressText);
    progressWrap.appendChild(progressBg);

    const footerRow = document.createElement('div');
    footerRow.className = 'udemy-dl-footer-row';

    const folderOptLabel = document.createElement('label');
    folderOptLabel.className = 'udemy-dl-folder-opt';
    const folderCheckbox = document.createElement('input');
    folderCheckbox.id = 'udemy-dl-organize-folders';
    folderCheckbox.type = 'checkbox';
    folderCheckbox.className = 'udemy-dl-checkbox';
    folderCheckbox.checked = state.organizeFolders;
    folderCheckbox.addEventListener('change', async () => {
        state.organizeFolders = folderCheckbox.checked;
        await storageSet({ organizeFolders: state.organizeFolders });
    });
    const folderText = document.createElement('span');
    folderText.textContent = 'Organize into Course / Section folders';
    folderOptLabel.appendChild(folderCheckbox);
    folderOptLabel.appendChild(folderText);

    const footerActions = document.createElement('div');
    footerActions.className = 'udemy-dl-footer-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.id = 'udemy-dl-cancel-btn';
    cancelBtn.type = 'button';
    cancelBtn.className = 'udemy-dl-btn-danger';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', async () => {
        state.cancelRequested = true;
        cancelBtn.disabled = true;
        cancelBtn.textContent = 'Canceling...';
        try {
            await callAPI('runtime', 'sendMessage', { action: 'cancelCurrentDownload' });
        } catch (_) {}
    });

    const downloadAllBtn = document.createElement('button');
    downloadAllBtn.id = 'udemy-dl-start-all';
    downloadAllBtn.type = 'button';
    downloadAllBtn.className = 'udemy-dl-btn-secondary';
    downloadAllBtn.textContent = 'Download All Videos';
    downloadAllBtn.disabled = true;
    downloadAllBtn.addEventListener('click', () => {
        const allVideos = getAllVideoLectures();
        state.selectedIds.clear();
        for (const lec of getAllLectures()) {
            const ref = state.rowRefs.get(lec.uid);
            if (lec.isVideo) {
                state.selectedIds.add(lec.uid);
                if (ref) ref.checkbox.checked = true;
            } else if (ref) {
                ref.checkbox.checked = false;
            }
        }
        updateSelectionCounters();
        startBulkDownload(allVideos);
    });

    const downloadSelectedBtn = document.createElement('button');
    downloadSelectedBtn.id = 'udemy-dl-start-selected';
    downloadSelectedBtn.type = 'button';
    downloadSelectedBtn.className = 'udemy-dl-btn-primary';
    downloadSelectedBtn.textContent = 'Download Selected (0)';
    downloadSelectedBtn.disabled = true;
    downloadSelectedBtn.addEventListener('click', () => {
        const selected = getAllLectures().filter((l) => state.selectedIds.has(l.uid));
        startBulkDownload(selected);
    });

    footerActions.appendChild(cancelBtn);
    footerActions.appendChild(downloadAllBtn);
    footerActions.appendChild(downloadSelectedBtn);

    footerRow.appendChild(folderOptLabel);
    footerRow.appendChild(footerActions);

    footer.appendChild(progressWrap);
    footer.appendChild(footerRow);

    modal.appendChild(header);
    modal.appendChild(toolbar);
    modal.appendChild(body);
    modal.appendChild(footer);
    backdrop.appendChild(modal);

    // Close on backdrop click or Escape
    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !backdrop.classList.contains('udemy-dl-hidden')) {
            closeModal();
        }
    });

    document.body.appendChild(backdrop);
    state.modalEl = backdrop;

    // Minimized progress pill (when modal closed mid-download)
    const pill = document.createElement('button');
    pill.id = 'udemy-dl-progress-pill';
    pill.type = 'button';
    pill.className = 'udemy-dl-pill';
    pill.addEventListener('click', openCourseModal);
    document.body.appendChild(pill);
    state.progressPillEl = pill;

    return backdrop;
}

async function loadCurriculumIntoModal(forceRefresh = false) {
    const body = document.getElementById('udemy-dl-body');
    const subtitle = document.getElementById('udemy-dl-course-subtitle');
    if (!body) return;

    const currentSlug = getCourseSlugFromUrl();
    if (!forceRefresh && state.curriculum && state.courseInfo && state.courseInfo.slug === currentSlug) {
        if (subtitle) subtitle.textContent = state.courseInfo.title;
        return;
    }

    body.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'udemy-dl-state-msg';
    loading.textContent = 'Loading course curriculum...';
    body.appendChild(loading);

    try {
        const courseInfo = await getCourseInfo(forceRefresh);
        if (!courseInfo || !courseInfo.id) {
            throw new Error('Could not detect course ID on this page.');
        }

        if (subtitle) subtitle.textContent = courseInfo.title;

        const sections = await fetchCourseCurriculum(courseInfo.id);
        state.curriculum = sections;
        state.selectedIds.clear();

        // Pre-select all video lectures by default for quick one-click or selective tweaking
        for (const section of sections) {
            for (const lec of section.lectures) {
                if (lec.isVideo) state.selectedIds.add(lec.uid);
            }
        }

        renderCurriculumList(sections);
    } catch (error) {
        console.error('Error loading curriculum:', error);
        body.textContent = '';
        const errDiv = document.createElement('div');
        errDiv.className = 'udemy-dl-state-msg udemy-dl-error';
        errDiv.textContent = error.message || 'Failed to load course lectures.';
        body.appendChild(errDiv);
        updateSelectionCounters();
    }
}

async function openCourseModal() {
    await loadPreferences();
    const backdrop = ensureModalCreated();

    const qualitySelect = document.getElementById('udemy-dl-quality-select');
    if (qualitySelect) qualitySelect.value = state.preferredQuality;
    const quizFormatSelect = document.getElementById('udemy-dl-quiz-format-select');
    if (quizFormatSelect) quizFormatSelect.value = state.quizFormat;
    const folderCheckbox = document.getElementById('udemy-dl-organize-folders');
    if (folderCheckbox) folderCheckbox.checked = state.organizeFolders;

    backdrop.classList.remove('udemy-dl-hidden');
    if (state.progressPillEl) state.progressPillEl.classList.remove('visible');

    if (!state.isBulkRunning) {
        await loadCurriculumIntoModal(false);
    }
}

function closeModal() {
    if (state.modalEl) {
        state.modalEl.classList.add('udemy-dl-hidden');
    }
    if (state.isBulkRunning && state.progressPillEl) {
        state.progressPillEl.classList.add('visible');
    }
}

// ============================================================================
// PAGE BUTTON INJECTION (Single + Bulk / Course Downloader buttons)
// ============================================================================

function isUdemyCoursePage() {
    return /udemy\.com\/course\//.test(window.location.href);
}

function isUdemyLecturePage() {
    const url = window.location.href;
    return (
        /udemy\.com\/course\/.*\/learn/.test(url) ||
        /udemy\.com\/course\/draft\/.*\/learn/.test(url) ||
        /udemy\.com\/.*\/lecture\//.test(url) ||
        /udemy\.com\/.*\/quiz\//.test(url) ||
        /udemy\.com\/.*\/practice\//.test(url)
    );
}

function createDownloadSvg(size = 16, extraMarginRight = 0) {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('width', String(size));
    icon.setAttribute('height', String(size));
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'currentColor');
    icon.setAttribute('aria-hidden', 'true');
    if (extraMarginRight) icon.style.marginRight = `${extraMarginRight}px`;

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z');
    icon.appendChild(path);
    return icon;
}

function createListSvg(size = 16, extraMarginRight = 0) {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('width', String(size));
    icon.setAttribute('height', String(size));
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'currentColor');
    icon.setAttribute('aria-hidden', 'true');
    if (extraMarginRight) icon.style.marginRight = `${extraMarginRight}px`;

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M4 6h16v2H4V6zm0 5h16v2H4v-2zm0 5h10v2H4v-2zm14-1v4h2v-4h3l-4-4-4 4h3z');
    icon.appendChild(path);
    return icon;
}

function formatQualityBadge(q) {
    if (!q || q === 'highest') return 'Best quality';
    if (q === 'lowest') return 'Lowest quality';
    return `${q}p`;
}

function updateInlineQualityBadge() {
    const label = formatQualityBadge(state.preferredQuality);
    const badge = document.getElementById('udemy-dl-inline-quality-badge');
    if (badge) badge.textContent = label;
    const headerQuality = document.getElementById('udemy-dl-header-quality-value');
    if (headerQuality) headerQuality.textContent = label;
}

// Track whether user dismissed the fallback dock on this page
let dockDismissed = false;

// Clean native-styled Download split button for Udemy's top dark lecture header bar
function createHeaderDownloadControl() {
    const wrap = document.createElement('div');
    wrap.id = 'udemy-downloader-header-control';
    wrap.className = 'udemy-dl-header-wrap';

    const split = document.createElement('div');
    split.className = 'udemy-dl-header-split';

    const mainBtn = document.createElement('button');
    mainBtn.id = 'udemy-downloader-header-main';
    mainBtn.type = 'button';
    mainBtn.className = 'udemy-dl-header-main';
    mainBtn.title = 'Open Course Downloader (Select Videos / Quizzes & Quality)';
    mainBtn.appendChild(createDownloadSvg(15));
    const mainLabel = document.createElement('span');
    mainLabel.textContent = 'Download';
    mainBtn.appendChild(mainLabel);
    mainBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        menu.classList.remove('open');
        openCourseModal();
    });

    const caretBtn = document.createElement('button');
    caretBtn.id = 'udemy-downloader-header-caret';
    caretBtn.type = 'button';
    caretBtn.className = 'udemy-dl-header-caret';
    caretBtn.title = 'More download options';
    caretBtn.setAttribute('aria-label', 'More download options');
    caretBtn.textContent = '▾';

    split.appendChild(mainBtn);
    split.appendChild(caretBtn);

    const menu = document.createElement('div');
    menu.className = 'udemy-dl-header-menu';

    const bulkItem = document.createElement('button');
    bulkItem.type = 'button';
    bulkItem.className = 'udemy-dl-header-menu-item';
    bulkItem.appendChild(createListSvg(15));
    const bulkSpan = document.createElement('span');
    bulkSpan.textContent = 'Download All / Select...';
    bulkItem.appendChild(bulkSpan);
    bulkItem.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        menu.classList.remove('open');
        openCourseModal();
    });

    const singleItem = document.createElement('button');
    singleItem.type = 'button';
    singleItem.className = 'udemy-dl-header-menu-item';
    singleItem.appendChild(createDownloadSvg(15));
    const singleSpan = document.createElement('span');
    singleSpan.textContent = 'Download Current Lecture / Quiz';
    singleItem.appendChild(singleSpan);
    singleItem.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        menu.classList.remove('open');
        handleSingleDownloadClick();
    });

    const metaRow = document.createElement('div');
    metaRow.className = 'udemy-dl-header-menu-meta';
    const metaLabel = document.createElement('span');
    metaLabel.textContent = 'Quality';
    const metaVal = document.createElement('span');
    metaVal.id = 'udemy-dl-header-quality-value';
    metaVal.textContent = formatQualityBadge(state.preferredQuality);
    metaRow.appendChild(metaLabel);
    metaRow.appendChild(metaVal);

    menu.appendChild(bulkItem);
    menu.appendChild(singleItem);
    menu.appendChild(metaRow);

    caretBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        menu.classList.toggle('open');
    });

    document.addEventListener('click', (e) => {
        if (!wrap.contains(e.target)) {
            menu.classList.remove('open');
        }
    });

    wrap.appendChild(split);
    wrap.appendChild(menu);
    return wrap;
}

// Locate Udemy's top lecture header bar next to "Save" / "Your progress" / "Share"
function findLectureHeaderAnchor() {
    const isTopBarElement = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.top >= -5 && rect.top < 85;
    };

    const headerRoot =
        document.querySelector('header[class*="header"], [data-purpose="header"], header') ||
        (document.querySelector('h1[data-purpose="course-header-title"]') &&
            document.querySelector('h1[data-purpose="course-header-title"]').closest('header, [class*="header"]'));

    const searchScope = headerRoot || document;
    const buttons = Array.from(searchScope.querySelectorAll('button, [role="button"]')).filter(
        (el) => !el.closest('#udemy-downloader-header-control') && isTopBarElement(el)
    );

    const findByText = (regex) => buttons.find((b) => regex.test((b.textContent || '').trim()));

    const anchorBtn =
        searchScope.querySelector('[data-purpose="save-button"]') ||
        findByText(/^save(\s*\+)?$/i) ||
        searchScope.querySelector('[data-purpose="share-button"]') ||
        findByText(/^share$/i) ||
        searchScope.querySelector('[data-purpose="progress-popover-button"], [data-purpose*="progress"]') ||
        findByText(/your progress/i) ||
        searchScope.querySelector('[data-purpose="leave-rating-button"]') ||
        findByText(/leave a rating/i);

    if (anchorBtn && isTopBarElement(anchorBtn)) {
        // Walk up from anchorBtn to the direct child of the horizontal flex bar
        let node = anchorBtn;
        while (node.parentElement && node.parentElement !== document.body) {
            const parent = node.parentElement;
            const style = window.getComputedStyle(parent);
            const pRect = parent.getBoundingClientRect();
            const isFlexRow =
                (style.display === 'flex' || style.display === 'inline-flex') &&
                style.flexDirection !== 'column' &&
                pRect.height > 0 &&
                pRect.height <= 96;

            if (isFlexRow && parent.children.length >= 2) {
                return { target: node, position: 'afterend' };
            }
            if (parent === headerRoot) {
                return { target: node, position: 'afterend' };
            }
            node = parent;
        }
        return { target: anchorBtn, position: 'afterend' };
    }

    // Fallback: append to the right side of the header bar if we found the header container
    if (headerRoot && isTopBarElement(headerRoot)) {
        return { target: headerRoot, position: 'beforeend' };
    }

    return null;
}

function createInlineLectureBar() {
    const bar = document.createElement('div');
    bar.id = 'udemy-downloader-inline-bar';
    bar.className = 'udemy-dl-inline-bar';

    const brand = document.createElement('div');
    brand.className = 'udemy-dl-inline-brand';
    brand.appendChild(createDownloadSvg(15));

    const label = document.createElement('span');
    label.textContent = 'Course Downloader';
    brand.appendChild(label);

    const qBadge = document.createElement('span');
    qBadge.id = 'udemy-dl-inline-quality-badge';
    qBadge.className = 'udemy-dl-inline-badge';
    qBadge.textContent = formatQualityBadge(state.preferredQuality);
    brand.appendChild(qBadge);

    const actions = document.createElement('div');
    actions.className = 'udemy-dl-inline-actions';

    const singleBtn = document.createElement('button');
    singleBtn.id = 'udemy-downloader-inline-single';
    singleBtn.type = 'button';
    singleBtn.className = 'udemy-dl-inline-btn udemy-dl-inline-btn-outline';
    singleBtn.title = 'Download current lecture using your chosen quality';
    singleBtn.appendChild(createDownloadSvg(14));
    const singleSpan = document.createElement('span');
    singleSpan.textContent = 'Download Current';
    singleBtn.appendChild(singleSpan);
    singleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleSingleDownloadClick();
    });

    const bulkBtn = document.createElement('button');
    bulkBtn.id = 'udemy-downloader-inline-bulk';
    bulkBtn.type = 'button';
    bulkBtn.className = 'udemy-dl-inline-btn udemy-dl-inline-btn-primary';
    bulkBtn.title = 'Select lectures, download all videos, and choose video quality';
    bulkBtn.appendChild(createListSvg(14));
    const bulkSpan = document.createElement('span');
    bulkSpan.textContent = 'Download All / Select';
    bulkBtn.appendChild(bulkSpan);
    bulkBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openCourseModal();
    });

    actions.appendChild(singleBtn);
    actions.appendChild(bulkBtn);

    bar.appendChild(brand);
    bar.appendChild(actions);
    return bar;
}

function createOverviewInlineBar() {
    const bar = document.createElement('div');
    bar.id = 'udemy-downloader-overview-bar';
    bar.className = 'udemy-dl-overview-bar';

    const bulkBtn = document.createElement('button');
    bulkBtn.id = 'udemy-downloader-overview-bulk';
    bulkBtn.type = 'button';
    bulkBtn.className = 'udemy-dl-inline-btn udemy-dl-inline-btn-primary';
    bulkBtn.title = 'Select lectures, download all videos, and choose video quality';
    bulkBtn.appendChild(createListSvg(15));
    const bulkSpan = document.createElement('span');
    bulkSpan.textContent = 'Download All / Select Videos';
    bulkBtn.appendChild(bulkSpan);
    bulkBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openCourseModal();
    });

    bar.appendChild(bulkBtn);
    return bar;
}

// Discreet bottom-left compact icon launcher (fallback only when no inline slot is available)
function createCompactDock(onLecturePage) {
    const dock = document.createElement('div');
    dock.id = 'udemy-downloader-dock';
    dock.className = 'udemy-dl-dock';

    const menu = document.createElement('div');
    menu.className = 'udemy-dl-dock-menu';

    if (onLecturePage) {
        const singleItem = document.createElement('button');
        singleItem.type = 'button';
        singleItem.className = 'udemy-dl-dock-item';
        singleItem.appendChild(createDownloadSvg(15));
        const sText = document.createElement('span');
        sText.textContent = 'Download Current Lecture';
        singleItem.appendChild(sText);
        singleItem.addEventListener('click', () => {
            menu.classList.remove('open');
            handleSingleDownloadClick();
        });
        menu.appendChild(singleItem);
    }

    const bulkItem = document.createElement('button');
    bulkItem.type = 'button';
    bulkItem.className = 'udemy-dl-dock-item';
    bulkItem.appendChild(createListSvg(15));
    const bText = document.createElement('span');
    bText.textContent = 'Download All / Select...';
    bulkItem.appendChild(bText);
    bulkItem.addEventListener('click', () => {
        menu.classList.remove('open');
        openCourseModal();
    });
    menu.appendChild(bulkItem);

    const hideItem = document.createElement('button');
    hideItem.type = 'button';
    hideItem.className = 'udemy-dl-dock-item muted';
    hideItem.textContent = 'Hide button (use toolbar icon)';
    hideItem.addEventListener('click', () => {
        dockDismissed = true;
        removeCompactDock();
    });
    menu.appendChild(hideItem);

    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'udemy-dl-dock-fab';
    fab.title = 'Udemy Course Downloader';
    fab.appendChild(createDownloadSvg(20));
    fab.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.classList.toggle('open');
    });

    document.addEventListener('click', (e) => {
        if (!dock.contains(e.target)) {
            menu.classList.remove('open');
        }
    });

    dock.appendChild(menu);
    dock.appendChild(fab);
    return dock;
}

function removeCompactDock() {
    const existing = document.getElementById('udemy-downloader-dock');
    if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
    }
}

function removeAllInjectedButtons() {
    removeCompactDock();
    const headerCtrl = document.getElementById('udemy-downloader-header-control');
    if (headerCtrl && headerCtrl.parentNode) headerCtrl.parentNode.removeChild(headerCtrl);
    const inlineBar = document.getElementById('udemy-downloader-inline-bar');
    if (inlineBar && inlineBar.parentNode) inlineBar.parentNode.removeChild(inlineBar);
    const overviewBar = document.getElementById('udemy-downloader-overview-bar');
    if (overviewBar && overviewBar.parentNode) overviewBar.parentNode.removeChild(overviewBar);
}

// Find Udemy's horizontal lecture tabs container (below the video player, outside the sidebar)
function findLectureTabsAnchor() {
    const tablists = Array.from(document.querySelectorAll('[role="tablist"]'));
    for (const tablist of tablists) {
        if (tablist.closest('[data-purpose="sidebar"], [class*="sidebar"]')) continue;
        const text = (tablist.textContent || '').toLowerCase();
        const tabCount = tablist.querySelectorAll('[role="tab"]').length;
        if (
            tabCount >= 2 &&
            (text.includes('overview') ||
                text.includes('q&a') ||
                text.includes('notes') ||
                text.includes('announcements') ||
                text.includes('reviews'))
        ) {
            // Walk up to the tabs nav wrapper if present so the bar sits cleanly above the entire tab strip
            return tablist.closest('[class*="tabs-module--tabs-container"]') || tablist;
        }
    }

    // Secondary structural selector for Udemy's dashboard content area
    const dashboardTabs = document.querySelector(
        '[data-purpose="dashboard-tabs"], [class*="tabs-module--tabs-nav-buttons"]'
    );
    if (dashboardTabs && !dashboardTabs.closest('[data-purpose="sidebar"]')) {
        return dashboardTabs.closest('[class*="tabs-module--tabs-container"]') || dashboardTabs;
    }

    return null;
}

function addDownloadButtons() {
    if (!isUdemyCoursePage()) return;

    const onLecturePage = isUdemyLecturePage();

    try {
        if (onLecturePage) {
            // Remove overview bar if navigating from course landing to lecture
            const oldOverview = document.getElementById('udemy-downloader-overview-bar');
            if (oldOverview && oldOverview.parentNode) oldOverview.parentNode.removeChild(oldOverview);

            // Primary: Native button inside Udemy's dark top header bar alongside "Your progress" & "Save +"
            if (document.getElementById('udemy-downloader-header-control')) {
                const oldInline = document.getElementById('udemy-downloader-inline-bar');
                if (oldInline && oldInline.parentNode) oldInline.parentNode.removeChild(oldInline);
                removeCompactDock();
                return;
            }

            const headerAnchor = findLectureHeaderAnchor();
            if (headerAnchor && headerAnchor.target) {
                headerAnchor.target.insertAdjacentElement(headerAnchor.position, createHeaderDownloadControl());
                const oldInline = document.getElementById('udemy-downloader-inline-bar');
                if (oldInline && oldInline.parentNode) oldInline.parentNode.removeChild(oldInline);
                removeCompactDock();
                return;
            }

            // Secondary fallback: In-flow bar right below the video player (above Overview / Q&A / Notes tabs)
            if (document.getElementById('udemy-downloader-inline-bar')) {
                removeCompactDock();
                return;
            }

            const tabsAnchor = findLectureTabsAnchor();
            if (tabsAnchor && tabsAnchor.parentNode) {
                tabsAnchor.insertAdjacentElement('beforebegin', createInlineLectureBar());
                removeCompactDock();
                return;
            }

            // Last-resort fallback: discreet bottom-left icon dock
            if (!dockDismissed && !document.getElementById('udemy-downloader-dock')) {
                document.body.appendChild(createCompactDock(true));
            }
        } else {
            // On course overview page (/course/<slug>/): place cleanly inline under the course title
            const oldHeader = document.getElementById('udemy-downloader-header-control');
            if (oldHeader && oldHeader.parentNode) oldHeader.parentNode.removeChild(oldHeader);
            const oldInline = document.getElementById('udemy-downloader-inline-bar');
            if (oldInline && oldInline.parentNode) oldInline.parentNode.removeChild(oldInline);

            if (document.getElementById('udemy-downloader-overview-bar')) {
                removeCompactDock();
                return;
            }

            const leadTitle = document.querySelector('h1[data-purpose="lead-title"]');
            if (leadTitle && leadTitle.parentNode) {
                leadTitle.insertAdjacentElement('afterend', createOverviewInlineBar());
                removeCompactDock();
                return;
            }

            if (!dockDismissed && !document.getElementById('udemy-downloader-dock')) {
                document.body.appendChild(createCompactDock(false));
            }
        }
    } catch (error) {
        console.error('Error injecting download buttons:', error);
    }
}

const debouncedAddButtons = debounce(addDownloadButtons, 400);

function handleUrlChange() {
    const newUrl = window.location.href;
    if (newUrl === state.lastUrl) return;
    state.lastUrl = newUrl;

    const newSlug = getCourseSlugFromUrl();
    if (state.courseInfo && state.courseInfo.slug !== newSlug && !state.isBulkRunning) {
        state.courseInfo = null;
        state.curriculum = null;
        state.selectedIds.clear();
        dockDismissed = false;
    }

    removeAllInjectedButtons();
    debouncedAddButtons();
}

function observePageChanges() {
    const observer = new MutationObserver(() => {
        if (window.location.href !== state.lastUrl) {
            handleUrlChange();
            return;
        }

        if (!isUdemyCoursePage()) return;

        const hasPrimaryButton = isUdemyLecturePage()
            ? Boolean(document.getElementById('udemy-downloader-header-control'))
            : Boolean(document.getElementById('udemy-downloader-overview-bar'));

        if (!hasPrimaryButton) {
            debouncedAddButtons();
        }
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });

    window.addEventListener('popstate', handleUrlChange);
    window.addEventListener('hashchange', handleUrlChange);
}

// Listen for messages from popup
browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.action) return false;

    if (message.action === 'openCourseModal') {
        openCourseModal()
            .then(() => sendResponse({ success: true }))
            .catch((error) => sendResponse({ success: false, error: error.message }));
        return true;
    }

    if (message.action === 'downloadCurrentLecture') {
        handleSingleDownloadClick()
            .then(() => sendResponse({ success: true }))
            .catch((error) => sendResponse({ success: false, error: error.message }));
        return true;
    }

    if (message.action === 'ping') {
        sendResponse({ ready: true });
        return false;
    }

    return false;
});

// Initialize
async function init() {
    injectStyles();
    await loadPreferences();

    if (isUdemyCoursePage()) {
        addDownloadButtons();
        setTimeout(addDownloadButtons, 1000);
        setTimeout(addDownloadButtons, 2500);
    }

    observePageChanges();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
