import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const gzipAsync = promisify(zlib.gzip);

export const VERSION_QUERY_PARAM = '_bbk_v';
export const BUNDLE_GZIP_LEVEL = 6;

const CSS_SKIP_PATHS = new Set([
    'css/user.css',
]);

const ENTRY_LIB_MODULES = [
    'lib/structured-clone/monkey-patch.js',
    'lib/swiped-events.js',
    'lib/eventemitter.js',
    'lib/dialog-polyfill.esm.js',
];

/**
 * Computes the exact `<sizeHex>-<mtimeHex>` token matching Express `send` / `etag(stat)` weak ETag.
 * @param {fs.Stats} stat
 * @returns {string}
 */
export function formatStatToken(stat) {
    if (!stat || typeof stat.size !== 'number' || !stat.mtime) {
        return '';
    }
    return `${stat.size.toString(16)}-${stat.mtime.getTime().toString(16)}`;
}

export function safeStatSync(filePath) {
    try {
        const stat = fs.statSync(filePath);
        return stat.isFile() ? stat : null;
    } catch {
        return null;
    }
}

export function normalizePublicRelPath(rawPath) {
    const cleaned = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('\0') || cleaned.includes('?') || cleaned.includes('#')) {
        return null;
    }
    const normalized = path.posix.normalize(cleaned);
    if (!normalized || normalized === '.' || normalized.startsWith('..') || path.posix.isAbsolute(normalized)) {
        return null;
    }
    return normalized;
}

export function resolveInsideDir(rootDir, relPath) {
    const normalized = normalizePublicRelPath(relPath);
    if (!normalized) {
        return null;
    }
    const resolvedRoot = path.resolve(rootDir);
    const fullPath = path.resolve(resolvedRoot, normalized);
    if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + path.sep)) {
        return null;
    }
    return { relPath: normalized, fullPath };
}

export function hashTextShort(input, length = 12) {
    return crypto.createHash('sha256').update(input).digest('hex').slice(0, length);
}

export function escapeJsonForScriptTag(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/**
 * Checks whether the client User-Agent supports `<script type="importmap">`.
 * @param {string} userAgent
 * @returns {boolean}
 */
export function isImportMapSupportedUserAgent(userAgent) {
    const ua = String(userAgent || '');
    if (!ua) {
        return true;
    }

    const chromeMatch = ua.match(/(?:Chrome|CriOS|Edg|EdgA|EdgiOS)\/(\d+)/i);
    if (chromeMatch) {
        return Number(chromeMatch[1]) >= 89;
    }

    const firefoxMatch = ua.match(/(?:Firefox|FxiOS)\/(\d+)/i);
    if (firefoxMatch) {
        return Number(firefoxMatch[1]) >= 108;
    }

    const safariVersionMatch = ua.match(/Version\/(\d+)(?:\.(\d+))?.*Safari\//i);
    if (safariVersionMatch) {
        const major = Number(safariVersionMatch[1]);
        const minor = Number(safariVersionMatch[2] || 0);
        return major > 16 || (major === 16 && minor >= 4);
    }

    const iosOsMatch = ua.match(/OS (\d+)_(\d+)(?:_\d+)? like Mac OS X/i);
    if (iosOsMatch) {
        const major = Number(iosOsMatch[1]);
        const minor = Number(iosOsMatch[2] || 0);
        return major > 16 || (major === 16 && minor >= 4);
    }

    return true;
}

/**
 * Appends `_bbk_v` query param if absent.
 * @param {string} rawUrl
 * @param {string} token
 * @returns {string}
 */
export function appendVersionQueryParam(rawUrl, token) {
    const url = String(rawUrl || '').trim();
    const ver = String(token || '').trim();
    if (!url || !ver) {
        return url;
    }
    if (/[?&]_bbk_v=/i.test(url)) {
        return url;
    }

    const hashIdx = url.indexOf('#');
    const baseAndQuery = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    const hashPart = hashIdx >= 0 ? url.slice(hashIdx) : '';
    const sep = baseAndQuery.includes('?') ? '&' : '?';
    return `${baseAndQuery}${sep}${VERSION_QUERY_PARAM}=${encodeURIComponent(ver)}${hashPart}`;
}

/**
 * Rewrites relative `url(...)` references inside a CSS file so they remain valid when served
 * from a bundled stylesheet URL, and appends `_bbk_v` to local static assets (such as fonts).
 * @param {string} cssText
 * @param {string} cssRelPath
 * @param {string} publicDir
 * @param {Map<string, string>} [tokenCache]
 * @returns {string}
 */
export function rewriteCssUrls(cssText, cssRelPath, publicDir, tokenCache = new Map()) {
    const cssDir = path.posix.dirname(cssRelPath);

    return String(cssText || '').replace(
        /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi,
        (fullMatch, doubleQuoted, singleQuoted, bare) => {
            const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? '\'' : '';
            const rawTarget = (doubleQuoted ?? singleQuoted ?? bare ?? '').trim();
            if (!rawTarget) {
                return fullMatch;
            }
            if (/^(?:data:|https?:|\/\/|#|blob:|about:|var\(|%22|%27)/i.test(rawTarget)) {
                return fullMatch;
            }

            const splitMatch = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(rawTarget);
            if (!splitMatch) {
                return fullMatch;
            }
            const pathPart = splitMatch[1] || '';
            const queryPart = splitMatch[2] || '';
            const hashPart = splitMatch[3] || '';
            if (!pathPart) {
                return fullMatch;
            }

            const candidateRel = pathPart.startsWith('/')
                ? path.posix.normalize(pathPart.slice(1))
                : path.posix.normalize(path.posix.join(cssDir === '.' ? '' : cssDir, pathPart));

            if (!candidateRel || candidateRel.startsWith('..')) {
                return fullMatch;
            }

            const resolved = resolveInsideDir(publicDir, candidateRel);
            if (!resolved) {
                return fullMatch;
            }

            let token = tokenCache.get(resolved.relPath);
            if (token === undefined) {
                const stat = safeStatSync(resolved.fullPath);
                token = stat ? formatStatToken(stat) : '';
                tokenCache.set(resolved.relPath, token);
            }

            let rewritten = `/${resolved.relPath}${queryPart}${hashPart}`;
            if (token) {
                rewritten = appendVersionQueryParam(rewritten, token);
            }

            const outQuote = quote || '\'';
            return `url(${outQuote}${rewritten}${outQuote})`;
        },
    );
}

function flattenCssFileSync(cssRelPath, publicDir, visited, collectedStats, assetTokenCache) {
    const resolved = resolveInsideDir(publicDir, cssRelPath);
    if (!resolved) {
        return null;
    }
    if (visited.has(resolved.relPath)) {
        return '';
    }

    const stat = safeStatSync(resolved.fullPath);
    if (!stat) {
        return null;
    }

    visited.add(resolved.relPath);
    collectedStats.push(`${resolved.relPath}:${formatStatToken(stat)}`);

    let source = fs.readFileSync(resolved.fullPath, 'utf8');
    // Strip UTF-8 BOM and inner @charset rules; a single @charset is placed at the top of the bundle.
    source = source.replace(/^\uFEFF/, '').replace(/@charset\s+["'][^"']+["']\s*;/gi, '');

    const cssDir = path.posix.dirname(resolved.relPath);
    const inlined = source.replace(
        /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi,
        (fullMatch, u1, u2, u3, s1, s2, trailing) => {
            // Preserve conditional @import (media queries, layer(), supports()) untouched.
            if (String(trailing || '').trim()) {
                return fullMatch;
            }
            const target = (u1 ?? u2 ?? u3 ?? s1 ?? s2 ?? '').trim();
            if (!target || /^(?:https?:|\/\/|data:)/i.test(target) || target.includes('?') || target.includes('#')) {
                return fullMatch;
            }
            const nextRel = target.startsWith('/')
                ? path.posix.normalize(target.slice(1))
                : path.posix.normalize(path.posix.join(cssDir === '.' ? '' : cssDir, target));
            if (!nextRel || nextRel.startsWith('..')) {
                return fullMatch;
            }
            const childCss = flattenCssFileSync(nextRel, publicDir, visited, collectedStats, assetTokenCache);
            if (childCss === null) {
                return fullMatch;
            }
            return childCss;
        },
    );

    const rewritten = rewriteCssUrls(inlined, resolved.relPath, publicDir, assetTokenCache);
    return `/* baibaoku:css ${resolved.relPath} */\n${rewritten}\n`;
}

/**
 * Bundles an ordered list of local CSS files under `publicDir`, flattening `@import` chains
 * and rewriting relative URLs.
 * @param {string[]} relPaths
 * @param {string} publicDir
 * @returns {Promise<{ hash: string, signature: string, rawBuffer: Buffer, gzipBuffer: Buffer, files: string[] }>}
 */
export async function bundleCssFiles(relPaths, publicDir) {
    const visited = new Set();
    const collectedStats = [];
    const assetTokenCache = new Map();
    const chunks = ['@charset "UTF-8";\n'];

    for (const relPath of relPaths) {
        const chunk = flattenCssFileSync(relPath, publicDir, visited, collectedStats, assetTokenCache);
        if (chunk !== null) {
            chunks.push(chunk);
        }
    }

    for (const [assetRel, token] of assetTokenCache.entries()) {
        if (token) {
            collectedStats.push(`asset:${assetRel}:${token}`);
        }
    }

    const cssText = chunks.join('\n');
    const rawBuffer = Buffer.from(cssText, 'utf8');
    const hash = hashTextShort(rawBuffer, 12);
    const gzipBuffer = await gzipAsync(rawBuffer, { level: BUNDLE_GZIP_LEVEL });

    return {
        hash,
        signature: collectedStats.join('|'),
        rawBuffer,
        gzipBuffer,
        files: [...visited],
    };
}

/**
 * Computes a fast stat signature for a list of CSS files (including statically known @imports).
 * @param {string[]} files
 * @param {string} publicDir
 * @returns {string}
 */
export function computeFilesSignatureSync(files, publicDir) {
    const parts = [];
    for (const rel of files) {
        const resolved = resolveInsideDir(publicDir, rel);
        if (!resolved) {
            parts.push(`${rel}:missing`);
            continue;
        }
        const stat = safeStatSync(resolved.fullPath);
        parts.push(`${resolved.relPath}:${stat ? formatStatToken(stat) : 'missing'}`);
    }
    return parts.join('|');
}

/**
 * Bundles consecutive classic `<script src="lib/...">` files into a single JS bundle.
 * @param {string[]} relPaths
 * @param {string} publicDir
 * @returns {Promise<{ hash: string, signature: string, rawBuffer: Buffer, gzipBuffer: Buffer, files: string[] }>}
 */
export async function bundleClassicScripts(relPaths, publicDir) {
    const chunks = [];
    const collectedStats = [];
    const includedFiles = [];

    for (const relPath of relPaths) {
        const resolved = resolveInsideDir(publicDir, relPath);
        if (!resolved) {
            continue;
        }
        const stat = safeStatSync(resolved.fullPath);
        if (!stat) {
            continue;
        }

        collectedStats.push(`${resolved.relPath}:${formatStatToken(stat)}`);
        includedFiles.push(resolved.relPath);

        let source = fs.readFileSync(resolved.fullPath, 'utf8').replace(/^\uFEFF/, '');
        // Remove dangling sourceMappingURL comments so DevTools does not fire 404 map fetches from the bundle path.
        source = source.replace(/^\s*\/\/[#@]\s*sourceMappingURL=.*$/gm, '');
        chunks.push(`/* baibaoku:js ${resolved.relPath} */\n${source}\n;\n`);
    }

    const jsText = chunks.join('\n');
    const rawBuffer = Buffer.from(jsText, 'utf8');
    const hash = hashTextShort(rawBuffer, 12);
    const gzipBuffer = await gzipAsync(rawBuffer, { level: BUNDLE_GZIP_LEVEL });

    return {
        hash,
        signature: collectedStats.join('|'),
        rawBuffer,
        gzipBuffer,
        files: includedFiles,
    };
}

function parseHtmlAttributes(attrText) {
    const attrs = new Map();
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let match;
    while ((match = re.exec(attrText))) {
        const name = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        attrs.set(name, value);
    }
    return attrs;
}

/**
 * Finds the webpack-compiled `lib.js` output file to compute its matching `_bbk_v` token.
 * @param {string} stRoot
 * @returns {{ fullPath: string, token: string } | null}
 */
export function resolveWebpackLibJs(stRoot) {
    const candidates = [];
    const dataRoot = globalThis.DATA_ROOT ? path.resolve(globalThis.DATA_ROOT) : path.join(stRoot, 'data');
    const roots = [
        path.join(dataRoot, '_webpack'),
        path.join(stRoot, 'dist', '_webpack'),
    ];

    for (const root of roots) {
        if (!fs.existsSync(root)) {
            continue;
        }
        let entries;
        try {
            entries = fs.readdirSync(root, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            const fullPath = path.join(root, entry.name, 'output', 'lib.js');
            const stat = safeStatSync(fullPath);
            if (stat) {
                candidates.push({ fullPath, mtimeMs: stat.mtimeMs, token: formatStatToken(stat) });
            }
        }
    }

    if (candidates.length === 0) {
        return null;
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { fullPath: candidates[0].fullPath, token: candidates[0].token };
}

/**
 * Walks static ESM imports starting from the module entries in `index.html` in BFS order,
 * returning ordered relative paths for `<link rel="modulepreload">`.
 * @param {string[]} entryRelPaths
 * @param {string} publicDir
 * @returns {string[]}
 */
export function collectCoreModulePreloadOrder(entryRelPaths, publicDir) {
    const visited = new Set();
    const ordered = [];
    const queue = [];

    for (const entry of entryRelPaths) {
        const norm = normalizePublicRelPath(entry);
        if (norm && !visited.has(norm)) {
            visited.add(norm);
            queue.push(norm);
        }
    }

    const importRe = /(?:^|[\s;])(?:import|export)\s+(?:[^'"\n;]*?\s+from\s+)?['"]([^'"\n]+)['"]/gm;

    while (queue.length > 0) {
        const rel = queue.shift();
        ordered.push(rel);
        // `lib.js` is webpack-compiled (not parsed for browser ESM imports).
        if (rel === 'lib.js') {
            continue;
        }
        const resolved = resolveInsideDir(publicDir, rel);
        if (!resolved || !safeStatSync(resolved.fullPath)) {
            continue;
        }

        let source;
        try {
            source = fs.readFileSync(resolved.fullPath, 'utf8');
        } catch {
            continue;
        }

        const dir = path.posix.dirname(rel);
        let match;
        importRe.lastIndex = 0;
        while ((match = importRe.exec(source))) {
            const spec = match[1];
            if (!spec || (!spec.startsWith('.') && !spec.startsWith('/'))) {
                continue;
            }
            const nextRel = spec.startsWith('/')
                ? normalizePublicRelPath(spec.slice(1))
                : normalizePublicRelPath(path.posix.join(dir === '.' ? '' : dir, spec));
            if (!nextRel || visited.has(nextRel)) {
                continue;
            }
            if (nextRel === 'lib.js' || safeStatSync(path.join(publicDir, nextRel))) {
                visited.add(nextRel);
                queue.push(nextRel);
            }
        }
    }

    return ordered;
}

/**
 * Scans `public/` for core JS modules, built-in extension JS modules, and `locales/*.json` files,
 * producing exact `<sizeHex>-<mtimeHex>` version tokens.
 * @param {string} publicDir
 * @param {string} stRoot
 * @param {object} [options]
 * @param {boolean} [options.includeBuiltInExtensionEntries]
 * @returns {{ coreModules: Record<string, string>, builtInExtEntries: Set<string>, locales: Record<string, string>, signature: string }}
 */
export function scanCoreAssetsSync(publicDir, stRoot, { includeBuiltInExtensionEntries = true } = {}) {
    const coreModules = {};
    const builtInExtEntries = new Set();
    const locales = {};
    const sigParts = [];

    const addModule = (rel, fullPath) => {
        const stat = safeStatSync(fullPath);
        if (!stat) {
            return;
        }
        const token = formatStatToken(stat);
        coreModules[`/${rel}`] = `/${rel}?${VERSION_QUERY_PARAM}=${token}`;
        sigParts.push(`m:${rel}:${token}`);
    };

    // Core root module + lib entry modules (plus structured-clone ESM directory)
    addModule('script.js', path.join(publicDir, 'script.js'));
    for (const rel of ENTRY_LIB_MODULES) {
        addModule(rel, path.join(publicDir, rel));
    }
    const structuredCloneDir = path.join(publicDir, 'lib', 'structured-clone');
    if (fs.existsSync(structuredCloneDir)) {
        for (const file of fs.readdirSync(structuredCloneDir).sort()) {
            if (file.endsWith('.js') || file.endsWith('.mjs')) {
                addModule(`lib/structured-clone/${file}`, path.join(structuredCloneDir, file));
            }
        }
    }

    // Webpack-compiled /lib.js
    const webpackLib = resolveWebpackLibJs(stRoot);
    if (webpackLib && webpackLib.token) {
        coreModules['/lib.js'] = `/lib.js?${VERSION_QUERY_PARAM}=${webpackLib.token}`;
        sigParts.push(`m:lib.js:${webpackLib.token}`);
    }

    // Detect built-in extension entry scripts (manifest.js) so we can exclude them if manifest-bundle is disabled.
    const extRoot = path.join(publicDir, 'scripts', 'extensions');
    if (fs.existsSync(extRoot)) {
        for (const entry of fs.readdirSync(extRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name === 'third-party' || entry.name === 'node_modules') {
                continue;
            }
            const manifestPath = path.join(extRoot, entry.name, 'manifest.json');
            if (!safeStatSync(manifestPath)) {
                continue;
            }
            try {
                const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                if (manifest && typeof manifest.js === 'string' && manifest.js.trim()) {
                    const cleanJs = manifest.js.split(/[?#]/)[0].trim();
                    const rel = normalizePublicRelPath(`scripts/extensions/${entry.name}/${cleanJs}`);
                    if (rel) {
                        builtInExtEntries.add(rel);
                    }
                }
            } catch {
                // Ignore invalid manifest; ST handles reporting.
            }
        }
    }

    // Walk public/scripts/** excluding third-party and node_modules.
    const scriptsDir = path.join(publicDir, 'scripts');
    const walkScripts = (dir, relBase) => {
        if (!fs.existsSync(dir)) {
            return;
        }
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            const rel = `${relBase}/${entry.name}`;
            if (entry.isDirectory()) {
                if (entry.name === 'third-party' || entry.name === 'node_modules' || entry.name.startsWith('.')) {
                    continue;
                }
                walkScripts(fullPath, rel);
            } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
                if (!includeBuiltInExtensionEntries && builtInExtEntries.has(rel)) {
                    continue;
                }
                addModule(rel, fullPath);
            }
        }
    };
    walkScripts(scriptsDir, 'scripts');

    // Scan public/locales/*.json
    const localesDir = path.join(publicDir, 'locales');
    if (fs.existsSync(localesDir)) {
        const entries = fs.readdirSync(localesDir).sort();
        for (const file of entries) {
            if (!file.endsWith('.json')) {
                continue;
            }
            const fullPath = path.join(localesDir, file);
            const stat = safeStatSync(fullPath);
            if (!stat) {
                continue;
            }
            const token = formatStatToken(stat);
            locales[`/locales/${file}`] = token;
            sigParts.push(`l:${file}:${token}`);
        }
    }

    return {
        coreModules,
        builtInExtEntries,
        locales,
        signature: hashTextShort(sigParts.join('|'), 16),
    };
}

/**
 * Resolves the on-disk directory for a discovered extension (`system` | `local` | `global`).
 * @param {object} extension
 * @param {object} dirs
 * @param {string} dirs.systemDir
 * @param {string} dirs.globalDir
 * @param {string|null} [dirs.userDir]
 * @returns {string|null}
 */
export function getExtensionDirectory(extension, { systemDir, globalDir, userDir }) {
    const folder = String(extension?.name || '').replace(/^third-party[\\/]/, '');
    if (!folder) {
        return null;
    }
    switch (extension?.type) {
        case 'system':
            return path.join(systemDir, extension.name);
        case 'local':
            return userDir ? path.join(userDir, folder) : null;
        case 'global':
            return path.join(globalDir, folder);
        default:
            return null;
    }
}

/**
 * Computes versioned `manifest.js` / `manifest.css` values for a single extension directory.
 * Returns `{ js, css, bareJsUrl, versionedJsUrl, resolvedJsDir, resolvedJsRel }` without mutating input.
 * When `primaryStaticDir` is provided (e.g. global `public/scripts/extensions/third-party/<name>`),
 * it is checked first because ST mounts `express.static('public')` ahead of user extension routes.
 * @param {string} extName
 * @param {object} manifest
 * @param {string} extDir
 * @param {object} [options]
 * @param {string|null} [options.primaryStaticDir]
 */
export function computeExtensionAssetVersions(extName, manifest, extDir, { primaryStaticDir = null } = {}) {
    const result = {
        js: manifest?.js,
        css: manifest?.css,
        bareJsUrl: null,
        versionedJsUrl: null,
        jsToken: '',
        cssToken: '',
        resolvedJsDir: null,
        resolvedJsRel: null,
    };

    if (!manifest || typeof manifest !== 'object' || (!extDir && !primaryStaticDir)) {
        return result;
    }

    const candidateDirs = [];
    if (primaryStaticDir) {
        candidateDirs.push(primaryStaticDir);
    }
    if (extDir && extDir !== primaryStaticDir) {
        candidateDirs.push(extDir);
    }

    const versionField = (rawValue) => {
        if (typeof rawValue !== 'string') {
            return null;
        }
        const trimmed = rawValue.trim();
        if (!trimmed || /^(?:https?:|\/\/|data:)/i.test(trimmed) || trimmed.includes('#') || /[?&]_bbk_v=/i.test(trimmed)) {
            return null;
        }
        const qIdx = trimmed.indexOf('?');
        const cleanRel = (qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed).replace(/^\/+/, '');
        for (const baseDir of candidateDirs) {
            const resolved = resolveInsideDir(baseDir, cleanRel);
            if (!resolved) {
                continue;
            }
            const stat = safeStatSync(resolved.fullPath);
            if (!stat) {
                continue;
            }
            const token = formatStatToken(stat);
            return {
                cleanRel: resolved.relPath,
                baseDir,
                token,
                versionedField: appendVersionQueryParam(trimmed, token),
            };
        }
        return null;
    };

    const jsInfo = versionField(manifest.js);
    if (jsInfo) {
        result.js = jsInfo.versionedField;
        result.jsToken = jsInfo.token;
        result.bareJsUrl = `/scripts/extensions/${extName}/${jsInfo.cleanRel}`;
        result.versionedJsUrl = `/scripts/extensions/${extName}/${jsInfo.versionedField}`;
        result.resolvedJsDir = jsInfo.baseDir;
        result.resolvedJsRel = jsInfo.cleanRel;
    }

    const cssInfo = versionField(manifest.css);
    if (cssInfo) {
        result.css = cssInfo.versionedField;
        result.cssToken = cssInfo.token;
    }

    return result;
}

/**
 * Collects direct relative static ESM imports (depth <= 2) from a third-party extension entry
 * so heavy local vendor chunks (e.g. `libs/faker.mjs`, `libs/buffer.mjs`) also receive `_bbk_v`
 * immutable caching through the importmap.
 * @param {string} extName
 * @param {string} entryRel
 * @param {string[]} candidateDirs - Static serving directories in Express mount precedence order
 * @returns {Array<{ bareUrl: string, versionedUrl: string, token: string }>}
 */
function collectThirdPartyStaticSubmodules(extName, entryRel, candidateDirs) {
    const MAX_DEPTH = 2;
    const MAX_MODULES = 32;
    const results = [];
    const visited = new Set([entryRel]);
    const queue = [{ rel: entryRel, depth: 0 }];
    // Matches both spaced (`from './x.js'`) and minified (`from"../libs/faker.mjs"`) ESM syntax.
    const relImportRe = /(?:(?:^|[\s;{},)])(?:import|export)\b[^'"\n;]*?\bfrom|(?<![.\w$])import)\s*['"](\.\.?\/[^'"\n?#]+\.(?:mjs|js))['"]/g;

    const resolveStaticFile = (rel) => {
        for (const baseDir of candidateDirs) {
            const resolved = resolveInsideDir(baseDir, rel);
            if (!resolved) {
                continue;
            }
            const stat = safeStatSync(resolved.fullPath);
            if (stat) {
                return { fullPath: resolved.fullPath, relPath: resolved.relPath, stat };
            }
        }
        return null;
    };

    while (queue.length > 0 && results.length < MAX_MODULES) {
        const current = queue.shift();
        if (current.depth >= MAX_DEPTH) {
            continue;
        }
        const fileInfo = resolveStaticFile(current.rel);
        if (!fileInfo) {
            continue;
        }
        let source;
        try {
            source = fs.readFileSync(fileInfo.fullPath, 'utf8');
        } catch {
            continue;
        }
        const dir = path.posix.dirname(fileInfo.relPath);
        relImportRe.lastIndex = 0;
        let match;
        while ((match = relImportRe.exec(source))) {
            const spec = match[1];
            const nextRel = normalizePublicRelPath(path.posix.join(dir === '.' ? '' : dir, spec));
            if (!nextRel || visited.has(nextRel)) {
                continue;
            }
            const subInfo = resolveStaticFile(nextRel);
            if (!subInfo) {
                continue;
            }
            visited.add(nextRel);
            const token = formatStatToken(subInfo.stat);
            results.push({
                bareUrl: `/scripts/extensions/${extName}/${subInfo.relPath}`,
                versionedUrl: `/scripts/extensions/${extName}/${subInfo.relPath}?${VERSION_QUERY_PARAM}=${token}`,
                token,
            });
            if (results.length >= MAX_MODULES) {
                break;
            }
            if (current.depth + 1 < MAX_DEPTH) {
                queue.push({ rel: subInfo.relPath, depth: current.depth + 1 });
            }
        }
    }

    return results;
}

/**
 * Scans third-party extension entry modules (user local + global) so their bare entry paths
 * and direct relative ESM submodules can be included in `<script type="importmap">` matching `manifest-bundle`.
 * @param {object} dirs
 * @param {string} dirs.globalDir
 * @param {string|null} [dirs.userDir]
 * @returns {{ imports: Record<string, string>, signature: string }}
 */
export function scanThirdPartyExtensionEntriesSync({ globalDir, userDir }) {
    const imports = {};
    const sigParts = [];
    const seenNames = new Set();

    const scanDir = (baseDir, isUserDir) => {
        if (!baseDir || !fs.existsSync(baseDir)) {
            return;
        }
        let entries;
        try {
            entries = fs.readdirSync(baseDir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.baibaoku-')) {
                continue;
            }
            const extName = `third-party/${entry.name}`;
            if (seenNames.has(extName)) {
                continue;
            }
            const extDir = path.join(baseDir, entry.name);
            const manifestPath = path.join(extDir, 'manifest.json');
            const manifestStat = safeStatSync(manifestPath);
            if (!manifestStat) {
                continue;
            }
            seenNames.add(extName);
            // Express mounts public/ (globalDir) ahead of userDir when serving static files.
            const primaryStaticDir = (isUserDir && globalDir) ? path.join(globalDir, entry.name) : null;
            const candidateDirs = primaryStaticDir ? [primaryStaticDir, extDir] : [extDir];
            try {
                const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                const info = computeExtensionAssetVersions(extName, manifest, extDir, { primaryStaticDir });
                if (info.bareJsUrl && info.versionedJsUrl) {
                    imports[info.bareJsUrl] = info.versionedJsUrl;
                    sigParts.push(`${extName}:${info.jsToken}`);
                    if (info.resolvedJsRel) {
                        const submodules = collectThirdPartyStaticSubmodules(extName, info.resolvedJsRel, candidateDirs);
                        for (const sub of submodules) {
                            if (!imports[sub.bareUrl]) {
                                imports[sub.bareUrl] = sub.versionedUrl;
                                sigParts.push(`${sub.bareUrl}:${sub.token}`);
                            }
                        }
                    }
                }
            } catch {
                // Ignore invalid manifest.
            }
        }
    };

    // Manifest discovery follows ST's local-first order while asset stat resolution respects Express public-first serving.
    scanDir(userDir, true);
    scanDir(globalDir, false);

    return {
        imports,
        signature: hashTextShort(sigParts.join('|'), 12),
    };
}

/**
 * Scans all static HTML templates under `public/scripts/templates/` and built-in `public/scripts/extensions/`
 * (excluding `third-party/`) and computes a fast signature without reading file bodies.
 * @param {string} publicDir
 * @returns {{ entries: Array<{ urlPath: string, fullPath: string, token: string }>, signature: string }}
 */
export function scanStaticTemplatesSync(publicDir) {
    const entries = [];
    const sigParts = [];

    const templatesDir = path.join(publicDir, 'scripts', 'templates');
    if (fs.existsSync(templatesDir)) {
        const files = fs.readdirSync(templatesDir).sort();
        for (const file of files) {
            if (!file.endsWith('.html')) {
                continue;
            }
            const fullPath = path.join(templatesDir, file);
            const stat = safeStatSync(fullPath);
            if (!stat) {
                continue;
            }
            const token = formatStatToken(stat);
            const urlPath = `/scripts/templates/${file}`;
            entries.push({ urlPath, fullPath, token });
            sigParts.push(`${urlPath}:${token}`);
        }
    }

    const extDir = path.join(publicDir, 'scripts', 'extensions');
    const walkExtHtml = (dir, relBase) => {
        if (!fs.existsSync(dir)) {
            return;
        }
        const items = fs.readdirSync(dir, { withFileTypes: true });
        items.sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
            const fullPath = path.join(dir, item.name);
            const rel = `${relBase}/${item.name}`;
            if (item.isDirectory()) {
                if (item.name === 'third-party' || item.name === 'node_modules' || item.name.startsWith('.')) {
                    continue;
                }
                walkExtHtml(fullPath, rel);
            } else if (item.name.endsWith('.html')) {
                const stat = safeStatSync(fullPath);
                if (!stat) {
                    continue;
                }
                const token = formatStatToken(stat);
                const urlPath = `/${rel}`;
                entries.push({ urlPath, fullPath, token });
                sigParts.push(`${urlPath}:${token}`);
            }
        }
    };
    walkExtHtml(extDir, 'scripts/extensions');

    return {
        entries,
        signature: hashTextShort(sigParts.join('|'), 16),
    };
}

/**
 * Builds a pre-compressed JSON bundle of all scanned static HTML templates.
 * @param {Array<{ urlPath: string, fullPath: string }>} entries
 * @returns {Promise<{ hash: string, rawBuffer: Buffer, gzipBuffer: Buffer, paths: string[] }>}
 */
export async function buildTemplatesBundle(entries) {
    const templates = {};
    const paths = [];
    for (const item of entries) {
        try {
            templates[item.urlPath] = fs.readFileSync(item.fullPath, 'utf8');
            paths.push(item.urlPath);
        } catch {
            // Skip unreadable template; frontend transparently falls back to native XHR.
        }
    }

    const payload = JSON.stringify({ templates });
    const rawBuffer = Buffer.from(payload, 'utf8');
    const hash = hashTextShort(rawBuffer, 12);
    const gzipBuffer = await gzipAsync(rawBuffer, { level: BUNDLE_GZIP_LEVEL });

    return {
        hash,
        rawBuffer,
        gzipBuffer,
        paths,
    };
}

/**
 * Parses `<head>` of `index.html` to identify cascade-safe groups of bundleable `<link rel="stylesheet">` tags.
 * @param {string} html
 * @param {string} publicDir
 * @returns {{ groups: Array<{ tags: Array<{ fullMatch: string, relPath: string }> }>, bundledPaths: Set<string> }}
 */
export function findHeadCssGroups(html, publicDir) {
    const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
    if (!headMatch) {
        return { groups: [], bundledPaths: new Set() };
    }

    const headInner = headMatch[1];
    const tokenRe = /<style\b[^>]*>[\s\S]*?<\/style>|<link\b[^>]*>/gi;
    const groups = [];
    const bundledPaths = new Set();
    let currentGroup = [];

    const flushGroup = () => {
        if (currentGroup.length >= 2) {
            groups.push({ tags: currentGroup });
            for (const item of currentGroup) {
                bundledPaths.add(item.relPath);
            }
        }
        currentGroup = [];
    };

    let match;
    while ((match = tokenRe.exec(headInner))) {
        const tag = match[0];
        if (/^<style\b/i.test(tag)) {
            flushGroup();
            continue;
        }

        const attrs = parseHtmlAttributes(tag.slice(5, -1));
        const rel = String(attrs.get('rel') || '').toLowerCase().trim();
        if (rel !== 'stylesheet') {
            // Non-stylesheet links (manifest, preload, apple-touch-icon, icon) do not affect CSS cascade.
            continue;
        }

        const href = String(attrs.get('href') || '').trim();
        const isUnsafeAttr = attrs.has('media')
            || attrs.has('id')
            || attrs.has('disabled')
            || attrs.has('crossorigin')
            || attrs.has('integrity');
        const normalizedRel = !isUnsafeAttr && href && !/^(?:https?:|\/\/|data:)/i.test(href)
            ? normalizePublicRelPath(href)
            : null;

        if (
            normalizedRel
            && normalizedRel.endsWith('.css')
            && !CSS_SKIP_PATHS.has(normalizedRel)
            && safeStatSync(path.join(publicDir, normalizedRel))
        ) {
            currentGroup.push({ fullMatch: tag, relPath: normalizedRel });
        } else {
            // An unbundled stylesheet (e.g. css/user.css or external CSS) is a cascade barrier.
            flushGroup();
        }
    }

    flushGroup();
    return { groups, bundledPaths };
}

/**
 * Parses `index.html` to find consecutive groups of bundleable classic `<script src="lib/..."></script>` tags.
 * @param {string} html
 * @param {string} publicDir
 * @returns {Array<{ tags: Array<{ fullMatch: string, relPath: string }> }>}
 */
export function findClassicLibScriptGroups(html, publicDir) {
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    const groups = [];
    let currentGroup = [];
    let lastTagEnd = -1;

    const flushGroup = () => {
        if (currentGroup.length >= 2) {
            groups.push({ tags: currentGroup });
        }
        currentGroup = [];
    };

    let match;
    while ((match = scriptRe.exec(html))) {
        const fullMatch = match[0];
        const attrText = match[1] || '';
        const bodyText = match[2] || '';
        const attrs = parseHtmlAttributes(attrText);

        // If non-whitespace/non-comment content exists between two <script> tags, treat as a barrier.
        if (currentGroup.length > 0 && lastTagEnd >= 0) {
            const between = html.slice(lastTagEnd, match.index).replace(/<!--[\s\S]*?-->/g, '').trim();
            if (between) {
                flushGroup();
            }
        }

        const src = String(attrs.get('src') || '').trim();
        const isPlainClassic = !attrs.has('type')
            && !attrs.has('async')
            && !attrs.has('defer')
            && !attrs.has('nomodule')
            && !attrs.has('id')
            && !attrs.has('crossorigin')
            && !attrs.has('integrity')
            && !bodyText.trim();

        const normalizedRel = isPlainClassic && src && !/^(?:https?:|\/\/|data:)/i.test(src)
            ? normalizePublicRelPath(src)
            : null;

        if (
            normalizedRel
            && normalizedRel.startsWith('lib/')
            && normalizedRel.endsWith('.js')
            && safeStatSync(path.join(publicDir, normalizedRel))
        ) {
            currentGroup.push({ fullMatch, relPath: normalizedRel });
            lastTagEnd = match.index + fullMatch.length;
        } else {
            flushGroup();
            lastTagEnd = -1;
        }
    }

    flushGroup();
    return groups;
}

/**
 * Extracts `<script type="module" src="...">` entry paths from `index.html`.
 * @param {string} html
 * @returns {string[]}
 */
export function findHtmlModuleEntries(html) {
    const entries = [];
    const re = /<script\b([^>]*)>\s*<\/script>/gi;
    let match;
    while ((match = re.exec(html))) {
        const attrs = parseHtmlAttributes(match[1] || '');
        if (String(attrs.get('type') || '').toLowerCase().trim() !== 'module') {
            continue;
        }
        const src = String(attrs.get('src') || '').trim();
        const rel = normalizePublicRelPath(src);
        if (rel) {
            entries.push(rel);
        }
    }
    return entries;
}

/**
 * Transforms raw `index.html` text into the accelerated HTML response in memory.
 * @param {string} rawHtml
 * @param {object} plan
 * @param {Array<{ tags: Array<{ fullMatch: string, relPath: string }>, bundleUrl: string }>} plan.cssReplacements
 * @param {Set<string>} plan.bundledCssPaths
 * @param {Array<{ tags: Array<{ fullMatch: string, relPath: string }>, bundleUrl: string }>} plan.libReplacements
 * @param {Record<string, string>|null} plan.importMap
 * @param {string[]} plan.modulePreloadUrls
 * @param {object|null} plan.clientBootstrapData
 * @param {string|null} plan.earlyBridgeUrl
 * @returns {string}
 */
export function transformIndexHtml(rawHtml, plan) {
    let html = String(rawHtml || '');

    // 1. Replace bundled <link rel="stylesheet"> groups (preserving exact cascade position).
    for (const group of plan.cssReplacements || []) {
        if (!group.tags.length) {
            continue;
        }
        const firstTag = group.tags[0].fullMatch;
        const replacementTag = `<link rel="stylesheet" type="text/css" href="${group.bundleUrl}">`;
        html = html.replace(firstTag, replacementTag);
        for (let i = 1; i < group.tags.length; i++) {
            html = html.replace(group.tags[i].fullMatch, '');
        }
    }

    // Remove redundant <link rel="preload" as="style" href="..."> for stylesheets already merged into head.css.
    if (plan.bundledCssPaths && plan.bundledCssPaths.size > 0) {
        html = html.replace(/<link\b[^>]*>/gi, (tag) => {
            const attrs = parseHtmlAttributes(tag.slice(5, -1));
            if (String(attrs.get('rel') || '').toLowerCase() === 'preload'
                && String(attrs.get('as') || '').toLowerCase() === 'style') {
                const rel = normalizePublicRelPath(attrs.get('href'));
                if (rel && plan.bundledCssPaths.has(rel)) {
                    return '';
                }
            }
            return tag;
        });
    }

    // 2. Replace consecutive classic lib/*.js <script> groups.
    for (const group of plan.libReplacements || []) {
        if (!group.tags.length) {
            continue;
        }
        const firstTag = group.tags[0].fullMatch;
        const replacementTag = `<script src="${group.bundleUrl}"></script>`;
        html = html.replace(firstTag, replacementTag);
        for (let i = 1; i < group.tags.length; i++) {
            html = html.replace(group.tags[i].fullMatch, '');
        }
    }

    // 3. Rewrite <script type="module" src="..."> tags in index.html to match importmap URLs exactly.
    if (plan.importMap && Object.keys(plan.importMap).length > 0) {
        html = html.replace(/<script\b([^>]*)>(\s*)<\/script>/gi, (fullMatch, attrText, inner) => {
            const attrs = parseHtmlAttributes(attrText);
            if (String(attrs.get('type') || '').toLowerCase().trim() !== 'module') {
                return fullMatch;
            }
            const src = String(attrs.get('src') || '').trim();
            const rel = normalizePublicRelPath(src);
            if (!rel) {
                return fullMatch;
            }
            const mapped = plan.importMap[`/${rel}`];
            if (!mapped) {
                return fullMatch;
            }
            const updatedAttrs = attrText.replace(
                /(\bsrc\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i,
                `$1"${mapped}"`,
            );
            return `<script${updatedAttrs}>${inner}</script>`;
        });
    }

    // 4. Version the early/bridge.js script URL when a versioned URL is provided.
    if (plan.earlyBridgeUrl) {
        html = html.replace(
            /(<script\s+src=["'])\/api\/plugins\/baibaoku\/v1\/early\/bridge\.js(["']\s*><\/script>)/i,
            `$1${plan.earlyBridgeUrl}$2`,
        );
    }

    // 5. Inject importmap + static-asset bootstrap config into <head> before early bridge / </head>.
    // Emit `<link rel="modulepreload">` AFTER early/bridge.js and AFTER a classic-lib preload so
    // bridge.js & libs.js win top priority on the browser disk-cache queue.
    const headInjections = [];
    if (plan.importMap && Object.keys(plan.importMap).length > 0) {
        headInjections.push(
            `    <script type="importmap">${escapeJsonForScriptTag({ imports: plan.importMap })}</script>`,
        );
    }
    if (plan.clientBootstrapData) {
        headInjections.push(
            `    <script>window.__baibaokuStaticAssets=${escapeJsonForScriptTag(plan.clientBootstrapData)};</script>`,
        );
    }
    for (const group of plan.libReplacements || []) {
        if (group.bundleUrl) {
            headInjections.push(`    <link rel="preload" as="script" href="${group.bundleUrl}">`);
        }
    }

    if (headInjections.length > 0) {
        const injectionBlock = `\n    <!-- baibaoku static assets:start -->\n${headInjections.join('\n')}\n    <!-- baibaoku static assets:end -->\n`;
        const earlyBridgeMarker = '<!-- baibaoku early bridge:start -->';
        const markerIdx = html.indexOf(earlyBridgeMarker);
        if (markerIdx >= 0) {
            html = `${html.slice(0, markerIdx)}${injectionBlock}    ${html.slice(markerIdx)}`;
        } else {
            html = html.replace(/<\/head>/i, `${injectionBlock}</head>`);
        }
    }

    if (Array.isArray(plan.modulePreloadUrls) && plan.modulePreloadUrls.length > 0) {
        const preloadLines = plan.modulePreloadUrls.map((preloadUrl) => `    <link rel="modulepreload" href="${preloadUrl}">`);
        const preloadBlock = `\n    <!-- baibaoku modulepreload:start -->\n${preloadLines.join('\n')}\n    <!-- baibaoku modulepreload:end -->\n`;
        html = html.replace(/<\/head>/i, `${preloadBlock}</head>`);
    }

    return html;
}
