# Udemy Download

<p align="center">
  <img src="images/icon128.png" alt="Udemy Download Icon" width="96" height="96">
</p>

<p align="center">
  <strong>Download single, selected, or all videos, articles, quizzes, and practice tests from your enrolled Udemy courses — with selectable video quality and offline interactive HTML quizzes.</strong>
</p>

<p align="center">
  Built for <strong>Firefox</strong>, <strong>Microsoft Edge</strong>, <strong>Chrome</strong>, and <strong>Brave</strong> · by <strong>Mister A</strong>
</p>

---

## Screenshots

![Course Downloader Modal](dist/screenshots/screenshot-1-course-downloader.png)

![Offline Interactive Quizzes & Practice Tests](dist/screenshots/screenshot-2-interactive-practice-test.png)

![Native Header Integration & Toolbar Popup](dist/screenshots/screenshot-3-popup-and-features.png)

---

## Features

- **Native Course Header Integration:** Adds a clean `Download` split button directly inside Udemy's top course header bar alongside **Your progress** and **Save +** (never floating over videos or sidebars).
- **Bulk or Selective Downloads:** Browse every section, video, article, quiz, and practice test in one searchable modal — select individual items, entire sections, **Videos Only**, **Quizzes Only**, or **Download All Videos**.
- **Selectable Video Quality:** Choose **Highest Available**, **1080p**, **720p**, **480p**, **360p**, or **Lowest Available** with automatic fallback to the closest available resolution.
- **Offline Interactive Quizzes & Practice Tests (`.html` or `.txt`):**
  - **Regular Quizzes:** Self-contained offline `.html` quiz player with Practice Mode, Study Mode, Shuffle, Reset, Dark/Light Mode, and Print/PDF support.
  - **Practice Tests:** Dual-mode experience mirroring Udemy's **Practice mode** (instant answer & explanation checks) and timed **Exam mode** (countdown timer, Question Navigator grid, Flag for Review, Pass/Fail scoring, and Domain Breakdown).
- **Smart Folder Organization:** Saves downloads neatly into `Downloads/Udemy/<Course>/<Section>/` with numbered filenames.
- **100% Local & Private:** Zero ads, zero analytics, zero tracking, and zero external servers.

---

## Installation

Download the latest packages from the [**Releases**](https://github.com/Abdelrhman-Mohamedd/Udemy-Course-Downloader-/releases) page:

### Chrome / Brave / Edge (Unpacked `.zip`)
1. Download `udemy-download-edge.zip` from [**Releases**](https://github.com/Abdelrhman-Mohamedd/Udemy-Course-Downloader-/releases) and unzip it.
2. Open your browser's extensions page:
   - **Chrome:** `chrome://extensions`
   - **Brave:** `brave://extensions`
   - **Edge:** `edge://extensions`
3. Enable **Developer mode**, click **Load unpacked**, and select the unzipped folder.

### Firefox (`.xpi` / Temporary Load)
- **Temporary load:** Open `about:debugging#/runtime/this-firefox` → click **Load Temporary Add-on…** → select `udemy-course-downloader.xpi` (or `manifest.json` from this repo).
- **Firefox Developer Edition / Nightly / ESR / LibreWolf / Zen:** Set `xpinstall.signatures.required` to `false` in `about:config`, then install `udemy-course-downloader.xpi` via `about:addons`.

---

## Project Structure

```text
├── manifest.json         # Firefox Manifest V2
├── manifest.edge.json    # Edge / Chrome / Brave Manifest V3
├── background.js         # Download manager, folder sanitization & stats (MV2 + MV3)
├── content.js            # Header button, bulk modal, quality picker & HTML quiz builder
├── popup.html            # Toolbar popup UI
├── popup.js              # Toolbar popup logic
└── images/               # Extension icons (16, 32, 48, 128 px)
```

---

## Notes

- Works only on Udemy courses you are signed in and enrolled in.
- DRM-protected or streaming-only videos without an MP4 source are automatically skipped and labeled (`Skipped (DRM / No MP4)`).
