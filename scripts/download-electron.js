'use strict';

/**
 * Downloads patched Electron 45.4.1 builds for Windows, Linux, and macOS.
 *
 * The patched Electron fixes input starvation ("aim freeze") when --disable-frame-rate-limit
 * is active on modern Chromium. Without this, uncapped FPS causes 50-300ms input delays.
 * This build also bundles thegu5's frame-pacing patch so pending-frame limits are still
 * enforced under --disable-frame-rate-limit, plus the CustomFrameCap feature backing the
 * exact FPS cap.
 *
 * Platform behavior (electron-builder.yml packages from dist/):
 *   Windows:  patched Win   → dist/
 *   Linux:    patched Linux → dist/, plus Win → dist-win/ for cross-compiling (skipped on CI)
 *   macOS:    patched Mac   → dist/  (arm64)
 *
 * Usage:
 *   node scripts/download-electron.js            # download if needed
 *   node scripts/download-electron.js --force     # re-download even if present
 *   KCC_ELECTRON_DIR=<folder> npm install         # install from the zips in <folder>, not the release
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── Configuration ──────────────────────────────────────────────────────────
const GITHUB_BASE = 'https://github.com';
const REPO = 'bigjakk/Electron-Websocket-Fix';
const RELEASE_TAG = 'v45.4.1';

const PLATFORMS = {
    win32: { asset: 'electron-v45.4.1-kcc-patched-windows-x64.zip', exe: 'electron.exe' },
    linux: { asset: 'electron-v45.4.1-kcc-patched-linux-x64.zip', exe: 'electron' },
    darwin: { asset: 'electron-v45.4.1-kcc-patched-mac-arm64.zip', exe: 'Electron.app/Contents/MacOS/Electron' },
};

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_CI = !!process.env.CI;
const LOCAL_DIR = process.env.KCC_ELECTRON_DIR;
const ELECTRON_BASE = path.resolve(__dirname, '..', 'node_modules', 'electron');

// ── Helpers ────────────────────────────────────────────────────────────────

function get(url) {
    const lib = url.startsWith('https') ? https : http;
    return new Promise((resolve, reject) => {
        lib.get(url, { headers: { 'User-Agent': 'KCC-Build' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                get(res.headers.location).then(resolve, reject);
                res.resume();
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode} for ${url}`));
                return;
            }
            resolve(res);
        }).on('error', reject);
    });
}

function downloadToFile(url, dest) {
    return new Promise(async (resolve, reject) => {
        try {
            const res = await get(url);
            const total = parseInt(res.headers['content-length'] || '0', 10);
            let downloaded = 0;

            const file = fs.createWriteStream(dest);
            res.on('data', (chunk) => {
                downloaded += chunk.length;
                if (total > 0) {
                    const pct = ((downloaded / total) * 100).toFixed(1);
                    const mb = (downloaded / 1048576).toFixed(1);
                    const totalMb = (total / 1048576).toFixed(1);
                    process.stdout.write(`\r  Downloading: ${pct}% (${mb}/${totalMb} MB)`);
                }
            });
            res.pipe(file);
            file.on('finish', () => {
                file.close();
                process.stdout.write('\n');
                resolve();
            });
            file.on('error', (err) => {
                fs.unlinkSync(dest);
                reject(err);
            });
        } catch (err) {
            reject(err);
        }
    });
}

function extractZip(zipPath, destDir) {
    if (IS_WIN) {
        // System32's bsdtar with relative paths: GNU tar can't read zips, Expand-Archive fails under PowerShell 7.6, and bsdtar reads arguments as ANSI
        const cwd = path.dirname(zipPath);
        execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', path.basename(zipPath), '-C', path.relative(cwd, destDir)], { cwd, stdio: 'inherit' });
    } else {
        execFileSync('unzip', ['-o', zipPath, '-d', destDir], { stdio: 'inherit' });
    }
}

// ── Per-directory install ──────────────────────────────────────────────────

async function installTo(distDir, platform) {
    const force = process.argv.includes('--force');
    const patchedMarker = path.join(distDir, '.patched');
    const exePath = path.join(distDir, platform.exe);
    const tempZip = path.join(ELECTRON_BASE, `_electron-patched-${platform.asset}`);
    const label = path.relative(path.resolve(__dirname, '..'), distDir);

    // Check if this exact asset is already installed.
    // The marker stores the asset filename to handle version changes.
    if (!force && fs.existsSync(patchedMarker) && fs.existsSync(exePath)) {
        const installed = fs.readFileSync(patchedMarker, 'utf8').trim();
        if (installed === platform.asset) {
            console.log(`  [${label}] ${platform.asset} already installed, skipping`);
            return;
        }
        console.log(`  [${label}] Installed: ${installed}, need: ${platform.asset}`);
    }

    if (LOCAL_DIR) {
        const localZip = path.join(LOCAL_DIR, platform.asset);
        console.log(`  [${label}] Local asset: ${localZip}`);
        fs.copyFileSync(localZip, tempZip);
    } else {
        // Direct download from GitHub release
        const url = `${GITHUB_BASE}/${REPO}/releases/download/${RELEASE_TAG}/${platform.asset}`;
        console.log(`  [${label}] Asset URL: ${url}`);
        await downloadToFile(url, tempZip);
        const zipSize = (fs.statSync(tempZip).size / 1048576).toFixed(1);
        console.log(`  [${label}] Downloaded: ${zipSize} MB`);
    }

    // Clear existing target dir and extract
    console.log(`  [${label}] Extracting...`);
    if (fs.existsSync(distDir)) {
        fs.rmSync(distDir, { recursive: true, force: true });
    }
    fs.mkdirSync(distDir, { recursive: true });
    try {
        extractZip(tempZip, distDir);
    } finally {
        fs.unlinkSync(tempZip);
    }
    if (!fs.existsSync(exePath)) {
        throw new Error(`extracted ${platform.asset} but ${platform.exe} is missing`);
    }

    // Write marker with asset name for future skip-check
    fs.writeFileSync(patchedMarker, platform.asset);
    const versionFile = path.join(distDir, 'version');
    if (fs.existsSync(versionFile)) {
        const ver = fs.readFileSync(versionFile, 'utf8').trim();
        console.log(`  [${label}] Installed patched Electron ${ver}`);
    } else {
        console.log(`  [${label}] Installed ${platform.asset} (no version file)`);
    }
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
    const host = IS_WIN ? PLATFORMS.win32 : IS_MAC ? PLATFORMS.darwin : PLATFORMS.linux;
    await installTo(path.join(ELECTRON_BASE, 'dist'), host);

    // Write path.txt so the electron package's lazy downloader (index.js)
    // considers the binary already installed and doesn't re-download stock.
    fs.writeFileSync(path.join(ELECTRON_BASE, 'path.txt'), host.exe);

    // CI builds Windows on a Windows runner, so only local Linux needs this
    if (host === PLATFORMS.linux && !IS_CI) await installTo(path.join(ELECTRON_BASE, 'dist-win'), PLATFORMS.win32);
}

console.log('[KCC] Setting up patched Electron...');
main().then(() => {
    console.log('[KCC] Patched Electron ready.');
    if (!IS_WIN) {
        console.log('  (use --force to re-download)');
    }
}).catch((err) => {
    console.error('[KCC] Electron download failed:', err.message);
    if (!LOCAL_DIR) {
        console.error('');
        console.error('  Download the patched Electron manually from:');
        console.error(`  ${GITHUB_BASE}/${REPO}/releases/tag/${RELEASE_TAG}`);
        console.error('');
        console.error(`  Win asset:   ${PLATFORMS.win32.asset}`);
        console.error(`  Linux asset: ${PLATFORMS.linux.asset}`);
        console.error(`  macOS asset: ${PLATFORMS.darwin.asset}`);
        console.error('');
        console.error('  Or set KCC_ELECTRON_DIR to a folder holding the asset zip and re-run.');
    }
    process.exit(1);
});
