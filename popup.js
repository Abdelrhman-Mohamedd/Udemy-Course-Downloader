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

document.addEventListener('DOMContentLoaded', async () => {
    const settingsButton = document.getElementById('settingsButton');
    const settingsPanel = document.getElementById('settingsPanel');
    const statusBadge = document.getElementById('statusBadge');
    const statusContent = document.getElementById('statusContent');
    const qualitySelect = document.getElementById('qualitySelect');
    const quizFormatSelect = document.getElementById('quizFormatSelect');
    const organizeFolders = document.getElementById('organizeFolders');
    const openDownloaderBtn = document.getElementById('openDownloaderBtn');
    const downloadCurrentBtn = document.getElementById('downloadCurrentBtn');
    const actionNote = document.getElementById('actionNote');
    const downloadCount = document.getElementById('downloadCount');
    const downloadSize = document.getElementById('downloadSize');

    let activeTabId = null;

    // Load saved preferences and statistics
    async function loadState() {
        try {
            const data = await storageGet([
                'preferredQuality',
                'quizFormat',
                'organizeFolders',
                'downloadCount',
                'downloadSize'
            ]);

            if (data.preferredQuality) {
                qualitySelect.value = data.preferredQuality;
            }
            if (data.quizFormat === 'html' || data.quizFormat === 'txt') {
                quizFormatSelect.value = data.quizFormat;
            }
            if (typeof data.organizeFolders === 'boolean') {
                organizeFolders.checked = data.organizeFolders;
            }

            downloadCount.textContent = data.downloadCount || 0;
            const sizeInMB = ((data.downloadSize || 0) / (1024 * 1024)).toFixed(2);
            downloadSize.textContent = `${sizeInMB} MB`;
        } catch (error) {
            console.error('Error loading popup state:', error);
        }
    }

    // Check whether active tab is on a Udemy course page
    try {
        const tabs = await callAPI('tabs', 'query', { active: true, currentWindow: true });
        const tab = tabs && tabs[0];
        const currentUrl = (tab && tab.url) || '';

        if (currentUrl.includes('udemy.com/course/')) {
            activeTabId = tab.id;
            statusBadge.textContent = 'Ready';
            statusBadge.classList.add('success');
            statusContent.textContent = 'Open the Course Downloader to select videos, download all, and choose quality.';
            openDownloaderBtn.disabled = false;
            downloadCurrentBtn.disabled = !/\/learn\b|\/lecture\/|\/quiz\/|\/practice\//.test(currentUrl);
        } else {
            statusBadge.textContent = 'Not Ready';
            statusBadge.classList.add('error');
            statusContent.textContent = 'Navigate to a Udemy course page to download videos.';
            openDownloaderBtn.disabled = true;
            downloadCurrentBtn.disabled = true;
        }
    } catch (error) {
        statusBadge.textContent = 'Error';
        statusBadge.classList.add('error');
        statusContent.textContent = 'Unable to inspect current tab.';
    }

    // Save quality preference on change
    qualitySelect.addEventListener('change', async () => {
        try {
            await storageSet({ preferredQuality: qualitySelect.value });
        } catch (error) {
            console.error('Error saving quality preference:', error);
        }
    });

    // Save quiz format preference on change
    quizFormatSelect.addEventListener('change', async () => {
        try {
            await storageSet({ quizFormat: quizFormatSelect.value });
        } catch (error) {
            console.error('Error saving quiz format preference:', error);
        }
    });

    // Save folder organization preference on change
    organizeFolders.addEventListener('change', async () => {
        try {
            await storageSet({ organizeFolders: organizeFolders.checked });
        } catch (error) {
            console.error('Error saving folder preference:', error);
        }
    });

    // Launch in-page Course Downloader modal
    openDownloaderBtn.addEventListener('click', async () => {
        if (!activeTabId) return;
        actionNote.classList.remove('visible');
        try {
            await callAPI('tabs', 'sendMessage', activeTabId, { action: 'openCourseModal' });
            window.close();
        } catch (error) {
            actionNote.textContent = 'Please refresh the Udemy page once so the extension script loads, then try again.';
            actionNote.classList.add('visible');
        }
    });

    // Trigger single current lecture download from toolbar popup
    downloadCurrentBtn.addEventListener('click', async () => {
        if (!activeTabId) return;
        actionNote.classList.remove('visible');
        try {
            await callAPI('tabs', 'sendMessage', activeTabId, { action: 'downloadCurrentLecture' });
            window.close();
        } catch (error) {
            actionNote.textContent = 'Please refresh the Udemy page once so the extension script loads, then try again.';
            actionNote.classList.add('visible');
        }
    });

    // Toggle statistics panel
    settingsButton.addEventListener('click', () => {
        settingsPanel.classList.toggle('show');
        if (settingsPanel.classList.contains('show')) {
            loadState();
        }
    });

    // Listen for live stats updates from background script
    browserAPI.runtime.onMessage.addListener((message) => {
        if (message && message.action === 'updateStats') {
            loadState();
        }
    });

    await loadState();
});
