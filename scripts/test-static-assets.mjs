import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express from 'express';

// Point SillyTavern's config loader at a minimal temp config.yaml before importing st-endpoints.js.
const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-static-cfg-'));
const tempConfigPath = path.join(tempConfigDir, 'config.yaml');
fs.writeFileSync(tempConfigPath, 'extensions:\n  enabled: true\n  autoUpdate: false\nenableUserAccounts: false\n', 'utf8');
const { setConfigFilePath } = await import('../../../src/util.js');
setConfigFilePath(tempConfigPath);
process.on('exit', () => {
    try {
        fs.rmSync(tempConfigDir, { recursive: true, force: true });
    } catch {
        // ignore
    }
});

const {
    applyExtensionManifestVersionTokens,
    installStaticAssetsHooks,
    invalidateStaticAssetsCache,
    registerStaticAssetsEndpoints,
    uninstallStaticAssetsHooks,
} = await import('../src/static-assets.js');
const {
    bundleClassicScripts,
    bundleCssFiles,
    findClassicLibScriptGroups,
    findHeadCssGroups,
    isImportMapSupportedUserAgent,
    scanCoreAssetsSync,
    scanThirdPartyExtensionEntriesSync,
} = await import('../src/static-assets-bundler.js');
const {
    getEarlyBridgeScriptAndHash,
    getEarlyBridgeVersionHash,
    registerStEndpoints,
} = await import('../src/st-endpoints.js');
const {
    getClientScriptVersionHash,
    registerApi,
} = await import('../src/api.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ST_ROOT = path.resolve(__dirname, '..', '..', '..');
const PUBLIC_DIR = path.join(ST_ROOT, 'public');

function httpRequest(port, reqPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.get({
            host: '127.0.0.1',
            port,
            path: reqPath,
            headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const body = Buffer.concat(chunks);
                const text = res.headers['content-encoding'] === 'gzip'
                    ? zlib.gunzipSync(body).toString('utf8')
                    : body.toString('utf8');
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    rawBody: body,
                    text,
                });
            });
        });
        req.on('error', reject);
    });
}

function listenApp(app) {
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port });
        });
    });
}

test('real ST public/ CSS & classic lib bundling flattens @imports, rewrites font URLs, and keeps css/user.css separate', async () => {
    const rawHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    const { groups: cssGroups, bundledPaths } = findHeadCssGroups(rawHtml, PUBLIC_DIR);
    assert.equal(cssGroups.length, 1, 'all 20 static head stylesheets should collapse into 1 group');
    assert.ok(cssGroups[0].tags.length >= 18, `expected >= 18 head CSS tags, got ${cssGroups[0].tags.length}`);
    assert.ok(!bundledPaths.has('css/user.css'), 'css/user.css must stay unbundled');

    const cssBundle = await bundleCssFiles(cssGroups[0].tags.map((t) => t.relPath), PUBLIC_DIR);
    const cssText = cssBundle.rawBuffer.toString('utf8');
    assert.ok(cssText.startsWith('@charset "UTF-8";'), 'single @charset must be at line 1');
    assert.equal((cssText.match(/@charset\b/gi) || []).length, 1, 'no inner @charset directives should remain');
    assert.ok(cssBundle.files.includes('css/popup.css'), 'style.css @import css/popup.css must be inlined');
    assert.ok(cssBundle.files.includes('lib/dialog-polyfill.css'), 'nested @import /lib/dialog-polyfill.css must be inlined');
    assert.ok(cssBundle.files.includes('css/popup-safari-fix.css'), 'nested @import ./popup-safari-fix.css must be inlined');
    assert.match(cssText, /url\(['"]\/webfonts\/NotoSans\/NotoSans-Regular\.woff2\?_bbk_v=[0-9a-f]+-[0-9a-f]+['"]\)/, 'webfont URLs must be root-absolute with _bbk_v');
    assert.match(cssText, /url\(['"]\/webfonts\/fa-solid-900\.woff2\?_bbk_v=[0-9a-f]+-[0-9a-f]+['"]\)/, 'FontAwesome URLs must be root-absolute with _bbk_v');
    assert.ok(cssBundle.gzipBuffer.length < cssBundle.rawBuffer.length, 'gzipped CSS bundle should be smaller than raw');

    const libGroups = findClassicLibScriptGroups(rawHtml, PUBLIC_DIR);
    assert.equal(libGroups.length, 1, 'all classic lib/*.js scripts should collapse into 1 group');
    assert.ok(libGroups[0].tags.length >= 12, `expected >= 12 classic lib scripts, got ${libGroups[0].tags.length}`);
    const libsBundle = await bundleClassicScripts(libGroups[0].tags.map((t) => t.relPath), PUBLIC_DIR);
    const libsText = libsBundle.rawBuffer.toString('utf8');
    assert.ok(!/^\s*\/\/[#@]\s*sourceMappingURL=/m.test(libsText), 'sourceMappingURL comments should be stripped');
});

test('User-Agent importmap detection allows modern browsers and falls back on Safari < 16.4', () => {
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Chrome/124.0.0.0 Safari/537.36'), true);
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Version/16.4 Safari/605.1.15'), true);
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Version/17.0 Safari/605.1.15'), true);
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Version/16.3 Safari/605.1.15'), false);
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Version/15.6 Safari/605.1.15'), false);
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Chrome/88.0.0.0 Safari/537.36'), false);
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Firefox/107.0'), false);
    assert.equal(isImportMapSupportedUserAgent('Mozilla/5.0 Firefox/128.0'), true);
});

test('end-to-end Express server hooks enhance GET /, enforce exact ETag immutable matching, support 304, bypass, and clean uninstall', async () => {
    let userConfig = {
        staticAssetsAccelerationEnabled: true,
        extensionManifestBundleEnabled: true,
    };

    const origSendFile = express.response.sendFile;
    const origSetHeader = express.response.setHeader;

    installStaticAssetsHooks({
        stRoot: ST_ROOT,
        publicDir: PUBLIC_DIR,
        getUserConfig: async () => userConfig,
        getEarlyBridgeVersionHash,
    });

    const app = express();
    app.use(compression());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: 'test-user' },
            directories: { extensions: path.join(ST_ROOT, 'data', 'default-user', 'extensions') },
        };
        next();
    });
    const pluginRouter = express.Router();
    registerStaticAssetsEndpoints(pluginRouter, { stRoot: ST_ROOT, publicDir: PUBLIC_DIR });
    app.use('/api/plugins/baibaoku', pluginRouter);
    app.get('/', (_req, res) => {
        res.sendFile('index.html', { root: PUBLIC_DIR });
    });
    app.use(express.static(PUBLIC_DIR, {}));

    const { server, port } = await listenApp(app);

    try {
        // 1. Enhanced GET /
        const r1 = await httpRequest(port, '/', { 'Accept-Encoding': 'gzip' });
        assert.equal(r1.status, 200);
        assert.equal(r1.headers['cache-control'], 'private, no-cache, must-revalidate');
        assert.equal(r1.headers['x-baibaoku-static-assets'], 'enabled');
        assert.ok(r1.headers.etag, 'GET / must include ETag');
        assert.match(r1.text, /<link rel="stylesheet" type="text\/css" href="\/api\/plugins\/baibaoku\/v1\/assets\/head\.css\?v=([0-9a-f]+)">/);
        assert.match(r1.text, /<script src="\/api\/plugins\/baibaoku\/v1\/assets\/libs\.js\?v=([0-9a-f]+)"><\/script>/);
        assert.match(r1.text, /href="css\/user\.css"/, 'css/user.css must stay in index.html');
        assert.ok(!r1.text.includes('rel="preload" as="style" href="style.css"'), 'redundant preload for style.css must be removed');
        assert.match(r1.text, /<script type="importmap">([\s\S]*?)<\/script>/);
        assert.match(r1.text, /<link rel="preload" as="script" href="\/api\/plugins\/baibaoku\/v1\/assets\/libs\.js\?v=[0-9a-f]+">/);
        assert.match(r1.text, /<link rel="modulepreload" href="\/script\.js\?_bbk_v=/);
        const libsPreloadIdx = r1.text.indexOf('rel="preload" as="script"');
        const firstModulePreloadIdx = r1.text.indexOf('rel="modulepreload"');
        assert.ok(libsPreloadIdx >= 0 && firstModulePreloadIdx > libsPreloadIdx, 'libs.js preload must precede modulepreload hints');
        const modulePreloadCount = (r1.text.match(/<link rel="modulepreload"/g) || []).length;
        assert.ok(modulePreloadCount >= 100, `expected full BFS core modulepreload graph (>= 100), got ${modulePreloadCount}`);

        // Verify singleton alignment: every <script type="module" src="..."> matches importmap exactly
        const importMapMatch = /<script type="importmap">([\s\S]*?)<\/script>/.exec(r1.text);
        const importMap = JSON.parse(importMapMatch[1]).imports;
        const moduleTags = [...r1.text.matchAll(/<script\s+type="module"\s+src="([^"]+)"/gi)].map((m) => m[1]);
        assert.equal(moduleTags.length, 5);
        for (const src of moduleTags) {
            const barePath = src.split('?')[0];
            assert.equal(importMap[barePath], src, `module entry ${barePath} must match importmap URL verbatim`);
        }
        assert.ok(importMap['/lib/dialog-polyfill.esm.js'], 'lib/dialog-polyfill.esm.js must be mapped in importmap');
        assert.ok(importMap['/lib/structured-clone/index.js'], 'lib/structured-clone/index.js must be mapped in importmap');
        assert.ok(importMap['/lib/structured-clone/serialize.js'], 'lib/structured-clone/serialize.js must be mapped in importmap');

        // 2. Conditional GET / -> 304 Not Modified
        const r304 = await httpRequest(port, '/', { 'If-None-Match': r1.headers.etag });
        assert.equal(r304.status, 304);

        // 3. Emergency bypass /?baibaoku_raw=1
        const rRaw = await httpRequest(port, '/?baibaoku_raw=1');
        assert.equal(rRaw.status, 200);
        assert.equal(rRaw.headers['x-baibaoku-static-assets'], undefined);
        assert.ok(!rRaw.text.includes('<script type="importmap">'));

        // 4. Safari 15.6 UA fallback (no importmap, still bundles CSS + libs)
        const rOldSafari = await httpRequest(port, '/', {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/15.6 Safari/605.1.15',
        });
        assert.equal(rOldSafari.status, 200);
        assert.ok(!rOldSafari.text.includes('<script type="importmap">'), 'old Safari should not receive importmap');
        assert.match(rOldSafari.text, /head\.css\?v=/, 'old Safari still receives bundled CSS');
        assert.match(rOldSafari.text, /libs\.js\?v=/, 'old Safari still receives bundled libs');

        // 5.head.css / libs.js / templates.json immutable when hash matches, no-cache when stale
        const headCssUrl = /href="(\/api\/plugins\/baibaoku\/v1\/assets\/head\.css\?v=[0-9a-f]+)"/.exec(r1.text)[1];
        const cssOk = await httpRequest(port, headCssUrl, { 'Accept-Encoding': 'gzip' });
        assert.equal(cssOk.status, 200);
        assert.equal(cssOk.headers['content-encoding'], 'gzip');
        assert.equal(cssOk.headers['cache-control'], 'private, max-age=31536000, immutable');
        const css304 = await httpRequest(port, headCssUrl, { 'If-None-Match': cssOk.headers.etag });
        assert.equal(css304.status, 304);
        const cssStale = await httpRequest(port, '/api/plugins/baibaoku/v1/assets/head.css?v=000000000000');
        assert.equal(cssStale.status, 200);
        assert.equal(cssStale.headers['cache-control'], 'private, no-cache, must-revalidate');

        const libsUrl = /src="(\/api\/plugins\/baibaoku\/v1\/assets\/libs\.js\?v=[0-9a-f]+)"/.exec(r1.text)[1];
        const libsOk = await httpRequest(port, libsUrl, { 'Accept-Encoding': 'gzip' });
        assert.equal(libsOk.status, 200);
        assert.equal(libsOk.headers['content-encoding'], 'gzip');
        assert.equal(libsOk.headers['cache-control'], 'private, max-age=31536000, immutable');

        const bootstrapMatch = /window\.__baibaokuStaticAssets=(\{[\s\S]*?\});<\/script>/.exec(r1.text);
        assert.ok(bootstrapMatch, 'client bootstrap config must be present');
        const bootstrap = JSON.parse(bootstrapMatch[1]);
        assert.ok(bootstrap.templatePaths.includes('/scripts/templates/chatLorebook.html'));
        assert.ok(bootstrap.locales['/locales/lang.json']);

        const tplOk = await httpRequest(port, bootstrap.templateBundleUrl, { 'Accept-Encoding': 'gzip' });
        assert.equal(tplOk.status, 200);
        assert.equal(tplOk.headers['cache-control'], 'private, max-age=31536000, immutable');
        const tplJson = JSON.parse(tplOk.text);
        assert.ok(typeof tplJson.templates['/scripts/templates/chatLorebook.html'] === 'string');

        // 6. Static file ETag-verified immutable vs stale token downgrade
        const scriptMapped = importMap['/script.js'];
        const jsMatched = await httpRequest(port, scriptMapped);
        assert.equal(jsMatched.status, 200);
        assert.equal(jsMatched.headers['cache-control'], 'private, max-age=31536000, immutable');
        const js304 = await httpRequest(port, scriptMapped, { 'If-None-Match': jsMatched.headers.etag });
        assert.equal(js304.status, 304);
        assert.equal(js304.headers['cache-control'], 'private, max-age=31536000, immutable');

        const jsStale = await httpRequest(port, '/script.js?_bbk_v=dead-beef');
        assert.equal(jsStale.status, 200);
        assert.ok(!String(jsStale.headers['cache-control'] || '').includes('immutable'), 'mismatched _bbk_v must NOT receive immutable');

        const jsPlain = await httpRequest(port, '/script.js');
        assert.equal(jsPlain.status, 200);
        assert.ok(!String(jsPlain.headers['cache-control'] || '').includes('immutable'), 'untagged static request must keep native Cache-Control');

        // 7. Toggle off -> raw index.html served immediately
        userConfig = { staticAssetsAccelerationEnabled: false, extensionManifestBundleEnabled: true };
        const rDisabled = await httpRequest(port, '/');
        assert.equal(rDisabled.status, 200);
        assert.equal(rDisabled.headers['x-baibaoku-static-assets'], undefined);
        assert.ok(!rDisabled.text.includes('head.css?v='));
    } finally {
        await new Promise((resolve) => server.close(resolve));
        uninstallStaticAssetsHooks();
        assert.equal(express.response.sendFile, origSendFile, 'sendFile must be restored on uninstall');
        assert.equal(express.response.setHeader, origSetHeader, 'setHeader must be restored on uninstall');
    }
});

test('hot file edits without server restart immediately change HTML URLs and downgrade stale _bbk_v tokens', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-static-hot-'));
    const tmpPublic = path.join(tmpRoot, 'public');
    fs.mkdirSync(path.join(tmpPublic, 'css'), { recursive: true });
    fs.mkdirSync(path.join(tmpPublic, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmpPublic, 'scripts', 'templates'), { recursive: true });
    fs.mkdirSync(path.join(tmpPublic, 'locales'), { recursive: true });

    fs.writeFileSync(path.join(tmpPublic, 'css', 'a.css'), 'body { color: red; }\n');
    fs.writeFileSync(path.join(tmpPublic, 'css', 'b.css'), 'body { margin: 0; }\n');
    fs.writeFileSync(path.join(tmpPublic, 'css', 'user.css'), '/* user */\n');
    fs.writeFileSync(path.join(tmpPublic, 'lib', 'a.js'), 'window.__a = 1;\n');
    fs.writeFileSync(path.join(tmpPublic, 'lib', 'b.js'), 'window.__b = 2;\n');
    fs.writeFileSync(path.join(tmpPublic, 'script.js'), 'import "./scripts/mod.js";\n');
    fs.writeFileSync(path.join(tmpPublic, 'scripts', 'mod.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(tmpPublic, 'scripts', 'templates', 'demo.html'), '<div>v1</div>');
    fs.writeFileSync(path.join(tmpPublic, 'locales', 'lang.json'), '{"zh-cn":"中文"}');
    fs.writeFileSync(path.join(tmpPublic, 'index.html'), `<!DOCTYPE html>
<html>
<head>
    <link rel="stylesheet" href="css/a.css">
    <link rel="stylesheet" href="css/b.css">
    <link rel="stylesheet" href="css/user.css">
</head>
<body>
    <script src="lib/a.js"></script>
    <script src="lib/b.js"></script>
    <script type="module" src="script.js"></script>
</body>
</html>`);

    installStaticAssetsHooks({
        stRoot: tmpRoot,
        publicDir: tmpPublic,
        getUserConfig: async () => ({ staticAssetsAccelerationEnabled: true, extensionManifestBundleEnabled: true }),
    });

    const app = express();
    const router = express.Router();
    registerStaticAssetsEndpoints(router, { stRoot: tmpRoot, publicDir: tmpPublic });
    app.use('/api/plugins/baibaoku', router);
    app.get('/', (_req, res) => res.sendFile('index.html', { root: tmpPublic }));
    app.use(express.static(tmpPublic, {}));
    const { server, port } = await listenApp(app);

    try {
        const before = await httpRequest(port, '/');
        const beforeCssUrl = /href="(\/api\/plugins\/baibaoku\/v1\/assets\/head\.css\?v=[0-9a-f]+)"/.exec(before.text)[1];
        const beforeMap = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(before.text)[1]).imports;
        const beforeModUrl = beforeMap['/scripts/mod.js'];
        const beforeTplUrl = JSON.parse(/window\.__baibaokuStaticAssets=(\{[\s\S]*?\});<\/script>/.exec(before.text)[1]).templateBundleUrl;

        // Wait >350ms past coalesce window and edit CSS, JS, and template on disk
        await new Promise((r) => setTimeout(r, 360));
        fs.writeFileSync(path.join(tmpPublic, 'css', 'a.css'), 'body { color: blue; padding: 4px; }\n');
        fs.writeFileSync(path.join(tmpPublic, 'scripts', 'mod.js'), 'export const v = 2; // updated\n');
        fs.writeFileSync(path.join(tmpPublic, 'scripts', 'templates', 'demo.html'), '<div>v2 updated</div>');

        const after = await httpRequest(port, '/');
        const afterCssUrl = /href="(\/api\/plugins\/baibaoku\/v1\/assets\/head\.css\?v=[0-9a-f]+)"/.exec(after.text)[1];
        const afterMap = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(after.text)[1]).imports;
        const afterModUrl = afterMap['/scripts/mod.js'];
        const afterTplUrl = JSON.parse(/window\.__baibaokuStaticAssets=(\{[\s\S]*?\});<\/script>/.exec(after.text)[1]).templateBundleUrl;

        assert.notEqual(afterCssUrl, beforeCssUrl, 'head.css hash must change immediately after CSS edit');
        assert.notEqual(afterModUrl, beforeModUrl, 'importmap _bbk_v token must change immediately after JS edit');
        assert.notEqual(afterTplUrl, beforeTplUrl, 'templates.json hash must change immediately after template edit');

        // Stale JS URL must immediately downgrade to non-immutable; new JS URL gets immutable
        const staleModRes = await httpRequest(port, beforeModUrl);
        assert.equal(staleModRes.status, 200);
        assert.ok(!String(staleModRes.headers['cache-control'] || '').includes('immutable'));
        assert.match(staleModRes.text, /v = 2/);

        const freshModRes = await httpRequest(port, afterModUrl);
        assert.equal(freshModRes.status, 200);
        assert.equal(freshModRes.headers['cache-control'], 'private, max-age=31536000, immutable');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        uninstallStaticAssetsHooks();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('extension manifest version tokens align identically with importmap entries and exclude entries when manifest-bundle is disabled', () => {
    const coreWithEntries = scanCoreAssetsSync(PUBLIC_DIR, ST_ROOT, { includeBuiltInExtensionEntries: true });
    const coreWithoutEntries = scanCoreAssetsSync(PUBLIC_DIR, ST_ROOT, { includeBuiltInExtensionEntries: false });

    assert.ok(coreWithEntries.coreModules['/scripts/extensions/quick-reply/index.js'], 'entry included when manifest-bundle enabled');
    assert.equal(coreWithoutEntries.coreModules['/scripts/extensions/quick-reply/index.js'], undefined, 'entry excluded when manifest-bundle disabled');
    assert.ok(coreWithoutEntries.coreModules['/scripts/extensions/quick-reply/src/QuickReply.js'], 'submodules still mapped');

    const fakeReq = {
        user: {
            directories: { extensions: path.join(ST_ROOT, 'data', 'default-user', 'extensions') },
        },
    };
    const qrManifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'scripts/extensions/quick-reply/manifest.json'), 'utf8'));
    const guardManifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'scripts/extensions/third-party/SillyTavern-Mobile-Resize-Guard/manifest.json'), 'utf8'));

    const patched = applyExtensionManifestVersionTokens(fakeReq, {
        extensions: [
            { type: 'system', name: 'quick-reply' },
            { type: 'global', name: 'third-party/SillyTavern-Mobile-Resize-Guard' },
        ],
        manifests: {
            'quick-reply': qrManifest,
            'third-party/SillyTavern-Mobile-Resize-Guard': guardManifest,
        },
    }, true);

    assert.equal(
        `/scripts/extensions/quick-reply/${patched.manifests['quick-reply'].js}`,
        coreWithEntries.coreModules['/scripts/extensions/quick-reply/index.js'],
        'built-in manifest.js URL must match importmap URL verbatim',
    );
    assert.match(patched.manifests['quick-reply'].css, /^style\.css\?_bbk_v=[0-9a-f]+-[0-9a-f]+$/);

    const tpScan = scanThirdPartyExtensionEntriesSync({
        globalDir: path.join(PUBLIC_DIR, 'scripts', 'extensions', 'third-party'),
        userDir: fakeReq.user.directories.extensions,
    });
    assert.equal(
        `/scripts/extensions/third-party/SillyTavern-Mobile-Resize-Guard/${patched.manifests['third-party/SillyTavern-Mobile-Resize-Guard'].js}`,
        tpScan.imports['/scripts/extensions/third-party/SillyTavern-Mobile-Resize-Guard/dist/index.js'],
        'third-party manifest.js with existing ?ver=... must append &_bbk_v=... matching importmap verbatim',
    );

    // Verify globalDir (public/) static precedence over userDir + third-party relative submodule importmap scanning.
    const tmpDupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-tp-prec-'));
    try {
        const tmpGlobal = path.join(tmpDupRoot, 'public', 'scripts', 'extensions', 'third-party');
        const tmpUser = path.join(tmpDupRoot, 'data', 'extensions');
        fs.mkdirSync(path.join(tmpGlobal, 'demo-ext', 'dist'), { recursive: true });
        fs.mkdirSync(path.join(tmpGlobal, 'demo-ext', 'libs'), { recursive: true });
        fs.mkdirSync(path.join(tmpUser, 'demo-ext', 'dist'), { recursive: true });
        fs.writeFileSync(path.join(tmpGlobal, 'demo-ext', 'manifest.json'), JSON.stringify({ js: 'dist/index.js' }));
        fs.writeFileSync(path.join(tmpGlobal, 'demo-ext', 'dist', 'index.js'), 'import{x}from"../libs/vendor.mjs";export{x};\n');
        fs.writeFileSync(path.join(tmpGlobal, 'demo-ext', 'libs', 'vendor.mjs'), 'import"./helper.mjs";export const x=1;\n');
        fs.writeFileSync(path.join(tmpGlobal, 'demo-ext', 'libs', 'helper.mjs'), 'export const h=2;\n');
        // Different file size in userDir: Express still serves globalDir first!
        fs.writeFileSync(path.join(tmpUser, 'demo-ext', 'manifest.json'), JSON.stringify({ js: 'dist/index.js' }));
        fs.writeFileSync(path.join(tmpUser, 'demo-ext', 'dist', 'index.js'), 'console.log("user copy");\n');

        const dupScan = scanThirdPartyExtensionEntriesSync({ globalDir: tmpGlobal, userDir: tmpUser });
        const globalEntryStat = fs.statSync(path.join(tmpGlobal, 'demo-ext', 'dist', 'index.js'));
        const expectedToken = `${globalEntryStat.size.toString(16)}-${globalEntryStat.mtime.getTime().toString(16)}`;
        assert.equal(
            dupScan.imports['/scripts/extensions/third-party/demo-ext/dist/index.js'],
            `/scripts/extensions/third-party/demo-ext/dist/index.js?_bbk_v=${expectedToken}`,
            'importmap must match global public/ file token when extension exists in both global and user dirs',
        );
        assert.ok(dupScan.imports['/scripts/extensions/third-party/demo-ext/libs/vendor.mjs'], 'depth-1 minified submodule must be mapped');
        assert.ok(dupScan.imports['/scripts/extensions/third-party/demo-ext/libs/helper.mjs'], 'depth-2 submodule must be mapped');

        const dupPatched = applyExtensionManifestVersionTokens(
            { user: { directories: { extensions: tmpUser } } },
            {
                extensions: [{ type: 'local', name: 'third-party/demo-ext' }],
                manifests: { 'third-party/demo-ext': { js: 'dist/index.js' } },
            },
            true,
            { publicDir: path.join(tmpDupRoot, 'public') },
        );
        assert.equal(
            dupPatched.manifests['third-party/demo-ext'].js,
            `dist/index.js?_bbk_v=${expectedToken}`,
            'manifest-bundle token for local extension shadowed by globalDir must also match Express public/ ETag',
        );
    } finally {
        fs.rmSync(tmpDupRoot, { recursive: true, force: true });
    }
});

test('early/bridge.js serves bundled templates via async/sync XHR & fetch, versions /locales/*.json, and caches by ?v=<hash>', async () => {
    const { script, hash } = getEarlyBridgeScriptAndHash({ staticAssetsAccelerationEnabled: true });
    assert.equal(hash.length, 12);

    const fetchCalls = [];
    const nativeXhrCalls = [];

    class FakeXHR {
        constructor() {
            this.readyState = 0;
            this.status = 0;
            this.statusText = '';
            this.responseText = '';
            this.response = '';
            this.responseType = '';
            this._listeners = new Map();
        }
        addEventListener(type, fn) {
            const list = this._listeners.get(type) || [];
            list.push(fn);
            this._listeners.set(type, list);
        }
        dispatchEvent(ev) {
            const prop = `on${ev.type}`;
            if (typeof this[prop] === 'function') this[prop](ev);
            for (const fn of this._listeners.get(ev.type) || []) fn(ev);
            return true;
        }
        open(method, url, async = true) {
            this._opened = { method, url, async };
        }
        setRequestHeader() {}
        abort() {}
        send() {
            nativeXhrCalls.push(this._opened);
            this.readyState = 4;
            this.status = 200;
            this.responseText = `native:${this._opened.url}`;
            this.response = this.responseText;
            if (this._opened.async !== false) {
                this.dispatchEvent({ type: 'load' });
            }
        }
    }

    const fakeFetch = async (input) => {
        const urlStr = typeof input === 'string' ? input : input.url;
        fetchCalls.push(urlStr);
        if (urlStr.includes('/v1/assets/templates.json')) {
            return new Response(JSON.stringify({
                templates: {
                    '/scripts/templates/popup.html': '<div class="popup-tpl">OK</div>',
                    '/scripts/extensions/regex/settings.html': '<div class="regex-tpl">RX</div>',
                },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true, url: urlStr }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    };

    const sandbox = {
        window: null,
        location: new URL('http://127.0.0.1:8000/'),
        URL,
        Headers,
        Request,
        Response,
        Event: class FakeEvent { constructor(type) { this.type = type; } },
        ProgressEvent: class FakeProgressEvent { constructor(type) { this.type = type; } },
        XMLHttpRequest: FakeXHR,
        fetch: fakeFetch,
        console,
        setTimeout,
        clearTimeout,
        __baibaokuStaticAssets: {
            enabled: true,
            templateBundleUrl: '/api/plugins/baibaoku/v1/assets/templates.json?v=abc123',
            templatePaths: ['/scripts/templates/popup.html', '/scripts/extensions/regex/settings.html'],
            locales: { '/locales/zh-cn.json': '1234-abcd' },
        },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(script, sandbox);

    // 1. Async XHR for relative extension template hits bundle without native XHR
    const asyncResult = await new Promise((resolve) => {
        const xhr = new sandbox.XMLHttpRequest();
        xhr.open('GET', 'scripts/extensions/regex/settings.html', true);
        xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText, ct: xhr.getResponseHeader('content-type') });
        xhr.send();
    });
    assert.deepEqual(asyncResult, {
        status: 200,
        text: '<div class="regex-tpl">RX</div>',
        ct: 'text/html; charset=utf-8',
    });
    assert.equal(nativeXhrCalls.length, 0);

    // 2. Sync XHR hits already-loaded bundle synchronously with 0 native XHR
    const syncXhr = new sandbox.XMLHttpRequest();
    syncXhr.open('GET', '/scripts/templates/popup.html', false);
    syncXhr.send();
    assert.equal(syncXhr.status, 200);
    assert.equal(syncXhr.responseText, '<div class="popup-tpl">OK</div>');
    assert.equal(nativeXhrCalls.length, 0);

    // 3. Unbundled XHR falls through to native XHR
    const otherXhr = new sandbox.XMLHttpRequest();
    otherXhr.open('GET', '/scripts/extensions/third-party/foo/bar.html', false);
    otherXhr.send();
    assert.equal(nativeXhrCalls.length, 1);

    // 4. fetch('/locales/zh-cn.json') appends ?_bbk_v=<token>
    const locRes = await sandbox.fetch('./locales/zh-cn.json');
    const locData = await locRes.json();
    assert.equal(locData.url, '/locales/zh-cn.json?_bbk_v=1234-abcd');
    assert.equal(sandbox.__baibaokuEarlyBridge.requests.localeVersioned, 1);

    // 5. GET /v1/early/bridge.js returns immutable only when ?v=<hash> matches
    const app = express();
    const router = express.Router();
    const fakeManager = {
        get: async () => ({ exists: false }),
        set: async () => {},
    };
    registerStEndpoints(router, fakeManager);
    app.use('/api/plugins/baibaoku', router);
    const { server, port } = await listenApp(app);
    try {
        const matched = await httpRequest(port, `/api/plugins/baibaoku/v1/early/bridge.js?v=${hash}`);
        assert.equal(matched.status, 200);
        assert.equal(matched.headers['cache-control'], 'private, max-age=31536000, immutable');

        const unmatched = await httpRequest(port, '/api/plugins/baibaoku/v1/early/bridge.js');
        assert.equal(unmatched.status, 200);
        assert.match(unmatched.headers['cache-control'], /no-store/);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        invalidateStaticAssetsCache();
    }
});

test('thumbnail SWR cache upgrades Express max-age=0 safely and v1/client.js supports immutable ?v=<hash>', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-thumb-client-'));
    try {
        const pubDir = path.join(tmpRoot, 'public');
        const thumbDir = path.join(tmpRoot, 'thumbs');
        fs.mkdirSync(pubDir, { recursive: true });
        fs.mkdirSync(thumbDir, { recursive: true });
        fs.writeFileSync(path.join(pubDir, 'index.html'), '<!DOCTYPE html><html><head></head><body></body></html>', 'utf8');
        fs.writeFileSync(path.join(thumbDir, 'avatar.png'), Buffer.from('fake-png-bytes'));

        const app = express();
        const router = express.Router();
        const fakeManager = { get: async () => ({ exists: false }), set: async () => {} };
        registerApi(router, fakeManager, null);
        app.use('/api/plugins/baibaoku', router);
        app.get('/', (req, res) => res.sendFile('index.html', { root: pubDir }));
        app.get('/thumbnail', (req, res) => {
            if (req.query.nocache === '1') {
                res.setHeader('Cache-Control', 'no-cache');
            }
            res.sendFile('avatar.png', { root: thumbDir });
        });

        installStaticAssetsHooks({
            stRoot: tmpRoot,
            publicDir: pubDir,
            getClientScriptVersionHash,
        });

        const { server, port } = await listenApp(app);
        try {
            // 1. /thumbnail upgrades Express send default max-age=0 to private SWR cache
            const t1 = await httpRequest(port, '/thumbnail?type=avatar&file=avatar.png');
            assert.equal(t1.status, 200);
            assert.equal(t1.headers['cache-control'], 'private, max-age=300, stale-while-revalidate=86400');

            // 2. /thumbnail with baibaoku_raw=1 or explicit no-cache keeps original Cache-Control
            const tRaw = await httpRequest(port, '/thumbnail?type=avatar&file=avatar.png&baibaoku_raw=1');
            assert.equal(tRaw.headers['cache-control'], 'public, max-age=0');
            const tNoCache = await httpRequest(port, '/thumbnail?type=avatar&file=avatar.png&nocache=1');
            assert.equal(tNoCache.headers['cache-control'], 'no-cache');

            // 3. GET / injects clientJsUrl with ?v=<hash>, and /v1/client.js serves immutable on hash match
            const htmlRes = await httpRequest(port, '/');
            const clientHash = getClientScriptVersionHash();
            assert.ok(htmlRes.text.includes(`/api/plugins/baibaoku/v1/client.js?v=${clientHash}`));

            const clImm = await httpRequest(port, `/api/plugins/baibaoku/v1/client.js?v=${clientHash}`);
            assert.equal(clImm.status, 200);
            assert.equal(clImm.headers['cache-control'], 'private, max-age=31536000, immutable');
            assert.ok(clImm.headers.etag);

            const cl304 = await httpRequest(port, `/api/plugins/baibaoku/v1/client.js?v=${clientHash}`, {
                'if-none-match': clImm.headers.etag,
            });
            assert.equal(cl304.status, 304);

            const clNoVer = await httpRequest(port, '/api/plugins/baibaoku/v1/client.js');
            assert.equal(clNoVer.headers['cache-control'], 'private, no-cache');
        } finally {
            await new Promise((resolve) => server.close(resolve));
            uninstallStaticAssetsHooks();
            invalidateStaticAssetsCache();
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});
