import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { PLUGIN_ID } from './constants.js';
import { setSafeHeader } from './header-utils.js';
import {
    buildTemplatesBundle,
    bundleClassicScripts,
    bundleCssFiles,
    collectCoreModulePreloadOrder,
    computeExtensionAssetVersions,
    computeFilesSignatureSync,
    findClassicLibScriptGroups,
    findHeadCssGroups,
    findHtmlModuleEntries,
    formatStatToken,
    getExtensionDirectory,
    hashTextShort,
    isImportMapSupportedUserAgent,
    safeStatSync,
    scanCoreAssetsSync,
    scanStaticTemplatesSync,
    scanThirdPartyExtensionEntriesSync,
    transformIndexHtml,
} from './static-assets-bundler.js';

const SEND_FILE_PATCH_SYMBOL = Symbol.for('baibaoku.staticAssets.sendFilePatched');
const SET_HEADER_PATCH_SYMBOL = Symbol.for('baibaoku.staticAssets.setHeaderPatched');

const IMMUTABLE_CACHE_CONTROL = 'private, max-age=31536000, immutable';
const THUMBNAIL_CACHE_CONTROL = 'private, max-age=300, stale-while-revalidate=86400';
const NO_CACHE_CONTROL = 'private, no-cache, must-revalidate';
const ETAG_STAT_PATTERN = /^W\/"([0-9a-f]+-[0-9a-f]+)"$/i;
const STAT_TOKEN_PATTERN = /^[0-9a-f]+-[0-9a-f]+$/i;
const SNAPSHOT_COALESCE_MS = 300;
const MAX_HTML_CACHE_ENTRIES = 16;

let restoreSendFile = null;
let restoreSetHeader = null;
let runtimeOptions = null;

// Cached bundles & scans (revalidated on demand against disk mtime+size).
const cssBundlesByGroupKey = new Map(); // groupKey -> { signature, bundle }
const cssBundlesByHash = new Map(); // hash -> bundle
let latestCssBundle = null;

const libsBundlesByGroupKey = new Map(); // groupKey -> { signature, bundle }
const libsBundlesByHash = new Map(); // hash -> bundle
let latestLibsBundle = null;

let templatesBundleEntry = null; // { signature, bundle }
let corePreloadOrderCache = null; // { htmlToken, coreSignature, preloads }
const htmlSnapshotCache = new Map(); // cacheKey -> { checkedAt, etag, htmlBuffer }

// Per-user fast-config override cache so toggles take effect immediately on next GET /.
const userEnabledCache = new Map();

export function getDefaultStRoot() {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(srcDir, '..', '..', '..');
}

export function getDefaultPublicDir(stRoot = getDefaultStRoot()) {
    return path.join(stRoot, 'public');
}

function getAssetsBasePath() {
    return `/api/plugins/${PLUGIN_ID}/v1/assets`;
}

function getEarlyBridgeBasePath() {
    return `/api/plugins/${PLUGIN_ID}/v1/early/bridge.js`;
}

function getClientScriptBasePath() {
    return `/api/plugins/${PLUGIN_ID}/v1/client.js`;
}

function acceptsGzipEncoding(req) {
    return /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
}

function matchesIfNoneMatch(req, etag) {
    const header = String(req?.headers?.['if-none-match'] || '').trim();
    if (!header || !etag) {
        return false;
    }
    if (header === '*') {
        return true;
    }
    const normalizeTag = (tag) => tag.trim().replace(/^W\//i, '');
    const target = normalizeTag(etag);
    return header.split(',').some((part) => normalizeTag(part) === target);
}

function getUserHandle(req) {
    return String(req?.user?.profile?.handle || 'default').trim() || 'default';
}

function getUserExtensionsDir(req) {
    const dir = req?.user?.directories?.extensions;
    return typeof dir === 'string' && dir.trim() ? dir : null;
}

export function invalidateUserStaticAssetsHtmlCache(userHandle) {
    const handle = String(userHandle || 'default').trim() || 'default';
    for (const key of htmlSnapshotCache.keys()) {
        if (key.startsWith(`${handle}:`)) {
            htmlSnapshotCache.delete(key);
        }
    }
}

export function setUserStaticAssetsEnabled(userHandle, enabled) {
    const handle = String(userHandle || 'default').trim() || 'default';
    userEnabledCache.set(handle, enabled !== false);
    invalidateUserStaticAssetsHtmlCache(handle);
}

export function invalidateStaticAssetsCache() {
    cssBundlesByGroupKey.clear();
    cssBundlesByHash.clear();
    latestCssBundle = null;
    libsBundlesByGroupKey.clear();
    libsBundlesByHash.clear();
    latestLibsBundle = null;
    templatesBundleEntry = null;
    corePreloadOrderCache = null;
    htmlSnapshotCache.clear();
}

async function resolveUserFastConfig(req) {
    const getUserConfig = runtimeOptions?.getUserConfig;
    if (typeof getUserConfig === 'function') {
        try {
            const config = await getUserConfig(req);
            if (config && typeof config === 'object') {
                const handle = getUserHandle(req);
                userEnabledCache.set(handle, config.staticAssetsAccelerationEnabled !== false);
                return config;
            }
        } catch {
            // Fall through to cached or default config.
        }
    }

    const handle = getUserHandle(req);
    const cachedEnabled = userEnabledCache.has(handle) ? userEnabledCache.get(handle) : true;
    return {
        staticAssetsAccelerationEnabled: cachedEnabled,
        extensionManifestBundleEnabled: true,
    };
}

async function getOrBuildCssBundle(relPaths, publicDir) {
    const groupKey = relPaths.join('|');
    const cached = cssBundlesByGroupKey.get(groupKey);
    if (cached) {
        const currentSig = computeFilesSignatureSync(cached.bundle.files, publicDir);
        if (currentSig === cached.filesSignature) {
            return cached.bundle;
        }
    }

    const bundle = await bundleCssFiles(relPaths, publicDir);
    const filesSignature = computeFilesSignatureSync(bundle.files, publicDir);
    cssBundlesByGroupKey.set(groupKey, { filesSignature, bundle });
    cssBundlesByHash.set(bundle.hash, bundle);
    if (cssBundlesByHash.size > 6) {
        const firstKey = cssBundlesByHash.keys().next().value;
        cssBundlesByHash.delete(firstKey);
    }
    latestCssBundle = bundle;
    return bundle;
}

async function getOrBuildLibsBundle(relPaths, publicDir) {
    const groupKey = relPaths.join('|');
    const cached = libsBundlesByGroupKey.get(groupKey);
    if (cached) {
        const currentSig = computeFilesSignatureSync(cached.bundle.files, publicDir);
        if (currentSig === cached.filesSignature) {
            return cached.bundle;
        }
    }

    const bundle = await bundleClassicScripts(relPaths, publicDir);
    const filesSignature = computeFilesSignatureSync(bundle.files, publicDir);
    libsBundlesByGroupKey.set(groupKey, { filesSignature, bundle });
    libsBundlesByHash.set(bundle.hash, bundle);
    if (libsBundlesByHash.size > 6) {
        const firstKey = libsBundlesByHash.keys().next().value;
        libsBundlesByHash.delete(firstKey);
    }
    latestLibsBundle = bundle;
    return bundle;
}

async function getOrBuildTemplatesBundle(publicDir) {
    const scan = scanStaticTemplatesSync(publicDir);
    if (templatesBundleEntry && templatesBundleEntry.signature === scan.signature) {
        return templatesBundleEntry.bundle;
    }

    const bundle = await buildTemplatesBundle(scan.entries);
    templatesBundleEntry = { signature: scan.signature, bundle };
    return bundle;
}

async function ensureBundlesFromIndexHtml(publicDir) {
    const indexPath = path.join(publicDir, 'index.html');
    const stat = safeStatSync(indexPath);
    if (!stat) {
        return;
    }
    const rawHtml = fs.readFileSync(indexPath, 'utf8');
    const { groups: cssGroups } = findHeadCssGroups(rawHtml, publicDir);
    for (const group of cssGroups) {
        await getOrBuildCssBundle(group.tags.map((item) => item.relPath), publicDir);
    }
    const libGroups = findClassicLibScriptGroups(rawHtml, publicDir);
    for (const group of libGroups) {
        await getOrBuildLibsBundle(group.tags.map((item) => item.relPath), publicDir);
    }
}

async function buildEnhancedIndexSnapshot(req, { publicDir, stRoot, userConfig }) {
    const indexPath = path.join(publicDir, 'index.html');
    const indexStat = safeStatSync(indexPath);
    if (!indexStat) {
        return null;
    }

    const htmlToken = formatStatToken(indexStat);
    const rawHtml = fs.readFileSync(indexPath, 'utf8');
    const assetsBase = getAssetsBasePath();
    const manifestBundleEnabled = userConfig?.extensionManifestBundleEnabled !== false;
    const importMapSupported = isImportMapSupportedUserAgent(req?.headers?.['user-agent']);

    // 1. Head CSS groups (37 CSS files -> 1 bundle)
    const { groups: cssGroups, bundledPaths: bundledCssPaths } = findHeadCssGroups(rawHtml, publicDir);
    const cssReplacements = [];
    for (let i = 0; i < cssGroups.length; i++) {
        const group = cssGroups[i];
        const bundle = await getOrBuildCssBundle(group.tags.map((item) => item.relPath), publicDir);
        const suffix = i === 0 ? '' : `&g=${i}`;
        cssReplacements.push({
            tags: group.tags,
            bundleUrl: `${assetsBase}/head.css?v=${bundle.hash}${suffix}`,
            hash: bundle.hash,
        });
    }

    // 2. Classic lib/*.js groups (14 scripts -> 1 bundle)
    const libGroups = findClassicLibScriptGroups(rawHtml, publicDir);
    const libReplacements = [];
    for (let i = 0; i < libGroups.length; i++) {
        const group = libGroups[i];
        const bundle = await getOrBuildLibsBundle(group.tags.map((item) => item.relPath), publicDir);
        const suffix = i === 0 ? '' : `&g=${i}`;
        libReplacements.push({
            tags: group.tags,
            bundleUrl: `${assetsBase}/libs.js?v=${bundle.hash}${suffix}`,
            hash: bundle.hash,
        });
    }

    // 3. Static HTML templates bundle (core + built-in extensions)
    const templatesBundle = await getOrBuildTemplatesBundle(publicDir);

    // 4. Core ESM + built-in extensions + third-party extension entries importmap & modulepreload
    const coreScan = scanCoreAssetsSync(publicDir, stRoot, {
        includeBuiltInExtensionEntries: manifestBundleEnabled,
    });

    let importMap = null;
    let modulePreloadUrls = [];
    let thirdPartySignature = '';

    if (importMapSupported) {
        importMap = { ...coreScan.coreModules };
        if (manifestBundleEnabled) {
            const tpScan = scanThirdPartyExtensionEntriesSync({
                globalDir: path.join(publicDir, 'scripts', 'extensions', 'third-party'),
                userDir: getUserExtensionsDir(req),
            });
            Object.assign(importMap, tpScan.imports);
            thirdPartySignature = tpScan.signature;
        }

        // Preload the full BFS core module graph AFTER head.css, libs.js preload, and early/bridge.js
        // so critical assets keep top queue priority while transitive ESM modules load in parallel
        // instead of 6-7 sequential discovery hops.
        if (
            !corePreloadOrderCache
            || corePreloadOrderCache.htmlToken !== htmlToken
            || corePreloadOrderCache.coreSignature !== coreScan.signature
        ) {
            const entryModules = findHtmlModuleEntries(rawHtml);
            const preloads = collectCoreModulePreloadOrder(entryModules, publicDir);
            corePreloadOrderCache = {
                htmlToken,
                coreSignature: coreScan.signature,
                preloads,
            };
        }

        modulePreloadUrls = corePreloadOrderCache.preloads
            .map((rel) => importMap[`/${rel}`])
            .filter(Boolean);
    }

    // 5. Versioned early/bridge.js URL if runtimeOptions provides config hash helper
    let earlyBridgeUrl = null;
    let earlyBridgeHash = '';
    if (typeof runtimeOptions?.getEarlyBridgeVersionHash === 'function') {
        try {
            earlyBridgeHash = String(runtimeOptions.getEarlyBridgeVersionHash(userConfig) || '').trim();
            if (earlyBridgeHash) {
                earlyBridgeUrl = `${getEarlyBridgeBasePath()}?v=${encodeURIComponent(earlyBridgeHash)}`;
            }
        } catch {
            earlyBridgeUrl = null;
        }
    }

    // 5b. Versioned client.js URL if runtimeOptions provides hash helper
    let clientJsUrl = null;
    let clientJsHash = '';
    if (typeof runtimeOptions?.getClientScriptVersionHash === 'function') {
        try {
            clientJsHash = String(runtimeOptions.getClientScriptVersionHash() || '').trim();
            if (clientJsHash) {
                clientJsUrl = `${getClientScriptBasePath()}?v=${encodeURIComponent(clientJsHash)}`;
            }
        } catch {
            clientJsUrl = null;
        }
    }

    // 6. Client bootstrap config consumed by early/bridge.js
    const clientBootstrapData = {
        enabled: true,
        templateBundleUrl: `${assetsBase}/templates.json?v=${templatesBundle.hash}`,
        templatePaths: templatesBundle.paths,
        locales: coreScan.locales,
        ...(clientJsUrl ? { clientJsUrl } : {}),
    };

    const signature = hashTextShort(
        [
            htmlToken,
            cssReplacements.map((item) => item.hash).join(','),
            libReplacements.map((item) => item.hash).join(','),
            templatesBundle.hash,
            coreScan.signature,
            thirdPartySignature,
            earlyBridgeHash,
            clientJsHash,
            importMapSupported ? 'im1' : 'im0',
            manifestBundleEnabled ? 'mb1' : 'mb0',
        ].join('|'),
        16,
    );

    const handle = getUserHandle(req);
    const cacheKey = `${handle}:${importMapSupported ? 'im1' : 'im0'}:${manifestBundleEnabled ? 'mb1' : 'mb0'}`;
    const existing = htmlSnapshotCache.get(cacheKey);
    if (existing && existing.signature === signature) {
        existing.checkedAt = Date.now();
        return existing;
    }

    const enhancedHtml = transformIndexHtml(rawHtml, {
        cssReplacements,
        bundledCssPaths,
        libReplacements,
        importMap,
        modulePreloadUrls,
        clientBootstrapData,
        earlyBridgeUrl,
    });

    const snapshot = {
        checkedAt: Date.now(),
        signature,
        etag: `W/"bbk-${signature}"`,
        htmlBuffer: Buffer.from(enhancedHtml, 'utf8'),
    };

    htmlSnapshotCache.set(cacheKey, snapshot);
    if (htmlSnapshotCache.size > MAX_HTML_CACHE_ENTRIES) {
        const oldestKey = htmlSnapshotCache.keys().next().value;
        htmlSnapshotCache.delete(oldestKey);
    }

    return snapshot;
}

/**
 * Appends `_bbk_v=<sizeHex>-<mtimeHex>` to `manifest.js` and `manifest.css` inside a built
 * extension manifest bundle when static assets acceleration is enabled.
 * Mutates a shallow clone of each manifest so cached raw manifests stay clean.
 * @param {import('express').Request} req
 * @param {{ extensions: Array<{ type: string, name: string }>, manifests: Record<string, object> }} bundle
 * @param {boolean} enabled
 * @returns {object}
 */
export function applyExtensionManifestVersionTokens(req, bundle, enabled, options = {}) {
    if (!enabled || !bundle || !Array.isArray(bundle.extensions) || !bundle.manifests) {
        return bundle;
    }

    const publicDir = path.resolve(options.publicDir || runtimeOptions?.publicDir || getDefaultPublicDir());
    const dirs = {
        systemDir: path.join(publicDir, 'scripts', 'extensions'),
        globalDir: path.join(publicDir, 'scripts', 'extensions', 'third-party'),
        userDir: getUserExtensionsDir(req),
    };

    const nextManifests = { ...bundle.manifests };
    for (const extension of bundle.extensions) {
        const manifest = nextManifests[extension.name];
        if (!manifest || typeof manifest !== 'object') {
            continue;
        }
        const extDir = getExtensionDirectory(extension, dirs);
        if (!extDir) {
            continue;
        }
        const folder = String(extension.name || '').replace(/^third-party[\\/]/, '');
        const primaryStaticDir = (extension.type === 'local' && folder)
            ? path.join(dirs.globalDir, folder)
            : null;
        const info = computeExtensionAssetVersions(extension.name, manifest, extDir, { primaryStaticDir });
        if (info.js !== manifest.js || info.css !== manifest.css) {
            const cloned = { ...manifest };
            if (info.js !== undefined) {
                cloned.js = info.js;
            }
            if (info.css !== undefined) {
                cloned.css = info.css;
            }
            nextManifests[extension.name] = cloned;
        }
    }

    return {
        ...bundle,
        manifests: nextManifests,
    };
}

function sendBundleResponse(req, res, bundle, contentType, requestedHash) {
    if (!bundle) {
        return res.status(404).type('text/plain; charset=utf-8').send('Asset bundle not found.');
    }

    const etag = `W/"bbk-${bundle.hash}"`;
    const hashMatched = Boolean(requestedHash && requestedHash === bundle.hash);
    const cacheControl = hashMatched ? IMMUTABLE_CACHE_CONTROL : NO_CACHE_CONTROL;

    setSafeHeader(res, 'Content-Type', contentType);
    setSafeHeader(res, 'ETag', etag);
    setSafeHeader(res, 'Cache-Control', cacheControl);
    setSafeHeader(res, 'Vary', 'Accept-Encoding');
    setSafeHeader(res, 'X-Baibaoku-Static-Asset', hashMatched ? 'immutable' : 'revalidate');

    if (matchesIfNoneMatch(req, etag)) {
        return res.status(304).end();
    }

    if (acceptsGzipEncoding(req) && bundle.gzipBuffer) {
        setSafeHeader(res, 'Content-Encoding', 'gzip');
        setSafeHeader(res, 'Content-Length', String(bundle.gzipBuffer.length));
        if (req.method === 'HEAD') {
            return res.status(200).end();
        }
        return res.status(200).send(bundle.gzipBuffer);
    }

    setSafeHeader(res, 'Content-Length', String(bundle.rawBuffer.length));
    if (req.method === 'HEAD') {
        return res.status(200).end();
    }
    return res.status(200).send(bundle.rawBuffer);
}

/**
 * Registers static-asset bundle endpoints under `/v1/assets/*`.
 * @param {import('express').Router} router
 * @param {object} [options]
 * @param {string} [options.stRoot]
 * @param {string} [options.publicDir]
 */
export function registerStaticAssetsEndpoints(router, options = {}) {
    const stRoot = path.resolve(options.stRoot || getDefaultStRoot());
    const publicDir = path.resolve(options.publicDir || getDefaultPublicDir(stRoot));

    router.get('/v1/assets/head.css', async (req, res) => {
        try {
            const requestedHash = String(req.query?.v || '').trim();
            let bundle = requestedHash ? cssBundlesByHash.get(requestedHash) : null;
            if (!bundle) {
                await ensureBundlesFromIndexHtml(publicDir);
                bundle = (requestedHash && cssBundlesByHash.get(requestedHash)) || latestCssBundle;
            }
            return sendBundleResponse(req, res, bundle, 'text/css; charset=utf-8', requestedHash);
        } catch (error) {
            return res.status(500).type('text/plain; charset=utf-8').send(`Failed to build head.css: ${error?.message || error}`);
        }
    });

    router.get('/v1/assets/libs.js', async (req, res) => {
        try {
            const requestedHash = String(req.query?.v || '').trim();
            let bundle = requestedHash ? libsBundlesByHash.get(requestedHash) : null;
            if (!bundle) {
                await ensureBundlesFromIndexHtml(publicDir);
                bundle = (requestedHash && libsBundlesByHash.get(requestedHash)) || latestLibsBundle;
            }
            return sendBundleResponse(req, res, bundle, 'application/javascript; charset=utf-8', requestedHash);
        } catch (error) {
            return res.status(500).type('text/plain; charset=utf-8').send(`Failed to build libs.js: ${error?.message || error}`);
        }
    });

    router.get('/v1/assets/templates.json', async (req, res) => {
        try {
            const requestedHash = String(req.query?.v || '').trim();
            const bundle = await getOrBuildTemplatesBundle(publicDir);
            return sendBundleResponse(req, res, bundle, 'application/json; charset=utf-8', requestedHash);
        } catch (error) {
            return res.status(500).type('text/plain; charset=utf-8').send(`Failed to build templates.json: ${error?.message || error}`);
        }
    });
}

/**
 * Installs in-memory Express response hooks for:
 * 1. Upgrading `Cache-Control` to `private, max-age=31536000, immutable` on static files whose
 *    `_bbk_v` query token matches the live disk `ETag` computed by Express `send`.
 * 2. Intercepting `GET /` `res.sendFile('index.html', { root: publicDir })` to serve the
 *    accelerated HTML without modifying `public/index.html` on disk.
 *
 * Idempotent and cleanly reversible via `uninstallStaticAssetsHooks()`.
 * @param {object} [options]
 * @param {string} [options.stRoot]
 * @param {string} [options.publicDir]
 * @param {(req: import('express').Request) => Promise<object>} [options.getUserConfig]
 * @param {(config: object) => string} [options.getEarlyBridgeVersionHash]
 */
export function installStaticAssetsHooks(options = {}) {
    const stRoot = path.resolve(options.stRoot || getDefaultStRoot());
    const publicDir = path.resolve(options.publicDir || getDefaultPublicDir(stRoot));
    runtimeOptions = {
        stRoot,
        publicDir,
        getUserConfig: options.getUserConfig || null,
        getEarlyBridgeVersionHash: options.getEarlyBridgeVersionHash || null,
        getClientScriptVersionHash: options.getClientScriptVersionHash || null,
    };

    const responseProto = express.response;

    if (!responseProto[SET_HEADER_PATCH_SYMBOL]) {
        const origSetHeader = responseProto.setHeader;
        const patchedSetHeader = function patchedBaibaokuSetHeader(name, value) {
            if (typeof name === 'string' && name.toLowerCase() === 'etag') {
                const req = this.req;
                if (req && (req.method === 'GET' || req.method === 'HEAD')) {
                    const reqToken = req.query?._bbk_v;
                    if (typeof reqToken === 'string' && STAT_TOKEN_PATTERN.test(reqToken)) {
                        const match = ETAG_STAT_PATTERN.exec(String(value || ''));
                        if (match && match[1].toLowerCase() === reqToken.toLowerCase()) {
                            origSetHeader.call(this, 'Cache-Control', IMMUTABLE_CACHE_CONTROL);
                        }
                    } else if (
                        runtimeOptions
                        && String(req.originalUrl || '').startsWith('/thumbnail?')
                        && String(req.query?.baibaoku_raw || '') !== '1'
                        && this.statusCode < 400
                        && userEnabledCache.get(getUserHandle(req)) !== false
                    ) {
                        const currentCc = String(this.getHeader('cache-control') || '').toLowerCase();
                        if (!currentCc || (currentCc.includes('max-age=0') && !currentCc.includes('no-cache') && !currentCc.includes('no-store'))) {
                            origSetHeader.call(this, 'Cache-Control', THUMBNAIL_CACHE_CONTROL);
                        }
                    }
                }
            }
            return origSetHeader.apply(this, arguments);
        };
        patchedSetHeader[SET_HEADER_PATCH_SYMBOL] = true;
        responseProto.setHeader = patchedSetHeader;
        restoreSetHeader = () => {
            if (responseProto.setHeader === patchedSetHeader) {
                responseProto.setHeader = origSetHeader;
            }
        };
    }

    if (!responseProto[SEND_FILE_PATCH_SYMBOL]) {
        const origSendFile = responseProto.sendFile;
        const patchedSendFile = function patchedBaibaokuSendFile(filePath, opts, callback) {
            const req = this.req;
            const activeOpts = runtimeOptions;
            const isTargetIndex = Boolean(
                activeOpts
                && req
                && (req.method === 'GET' || req.method === 'HEAD')
                && typeof filePath === 'string'
                && filePath === 'index.html'
                && opts
                && typeof opts === 'object'
                && typeof opts.root === 'string'
                && path.resolve(opts.root) === activeOpts.publicDir
                && String(req.query?.baibaoku_raw || '') !== '1',
            );

            if (!isTargetIndex) {
                return origSendFile.apply(this, arguments);
            }

            const res = this;
            const fallback = () => {
                if (!res.headersSent) {
                    origSendFile.call(res, filePath, opts, callback);
                }
            };

            (async () => {
                const userConfig = await resolveUserFastConfig(req);
                if (userConfig?.staticAssetsAccelerationEnabled === false) {
                    fallback();
                    return;
                }

                const handle = getUserHandle(req);
                const importMapSupported = isImportMapSupportedUserAgent(req?.headers?.['user-agent']);
                const manifestBundleEnabled = userConfig?.extensionManifestBundleEnabled !== false;
                const cacheKey = `${handle}:${importMapSupported ? 'im1' : 'im0'}:${manifestBundleEnabled ? 'mb1' : 'mb0'}`;
                const cached = htmlSnapshotCache.get(cacheKey);
                const snapshot = cached && (Date.now() - cached.checkedAt) < SNAPSHOT_COALESCE_MS
                    ? cached
                    : await buildEnhancedIndexSnapshot(req, {
                        publicDir: activeOpts.publicDir,
                        stRoot: activeOpts.stRoot,
                        userConfig,
                    });

                if (!snapshot || res.headersSent) {
                    fallback();
                    return;
                }

                setSafeHeader(res, 'Content-Type', 'text/html; charset=utf-8');
                setSafeHeader(res, 'Cache-Control', NO_CACHE_CONTROL);
                setSafeHeader(res, 'ETag', snapshot.etag);
                setSafeHeader(res, 'X-Baibaoku-Static-Assets', 'enabled');

                if (matchesIfNoneMatch(req, snapshot.etag)) {
                    res.status(304).end();
                    if (typeof callback === 'function') {
                        callback();
                    }
                    return;
                }

                res.send(snapshot.htmlBuffer);
                if (typeof callback === 'function') {
                    callback();
                }
            })().catch(() => {
                fallback();
            });

            return undefined;
        };
        patchedSendFile[SEND_FILE_PATCH_SYMBOL] = true;
        responseProto.sendFile = patchedSendFile;
        restoreSendFile = () => {
            if (responseProto.sendFile === patchedSendFile) {
                responseProto.sendFile = origSendFile;
            }
        };
    }
}

export function uninstallStaticAssetsHooks() {
    if (typeof restoreSendFile === 'function') {
        restoreSendFile();
        restoreSendFile = null;
    }
    if (typeof restoreSetHeader === 'function') {
        restoreSetHeader();
        restoreSetHeader = null;
    }
    runtimeOptions = null;
    invalidateStaticAssetsCache();
    userEnabledCache.clear();
}
