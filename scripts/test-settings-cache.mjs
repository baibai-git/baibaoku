import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';

// Point SillyTavern's config loader at a minimal temp config.yaml so importing st-endpoints.js works in isolation.
const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-cfg-'));
const tempConfigPath = path.join(tempConfigDir, 'config.yaml');
fs.writeFileSync(tempConfigPath, 'extensions:\n  enabled: true\n  autoUpdate: false\nenableUserAccounts: false\n', 'utf8');
const { setConfigFilePath } = await import('../../../src/util.js');
setConfigFilePath(tempConfigPath);

const { registerStEndpoints, closeStEndpointCaches, getEarlyBridgeScriptAndHash } = await import('../src/st-endpoints.js');

function createFakeUserFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-settings-cache-'));
    const directories = {
        root,
        backups: path.join(root, 'backups'),
        koboldAI_Settings: path.join(root, 'KoboldAI Settings'),
        novelAI_Settings: path.join(root, 'NovelAI Settings'),
        openAI_Settings: path.join(root, 'OpenAI Settings'),
        textGen_Settings: path.join(root, 'TextGen Settings'),
        worlds: path.join(root, 'worlds'),
        themes: path.join(root, 'themes'),
        movingUI: path.join(root, 'movingUI'),
        quickreplies: path.join(root, 'QuickReplies'),
        instruct: path.join(root, 'instruct'),
        context: path.join(root, 'context'),
        sysprompt: path.join(root, 'sysprompt'),
        reasoning: path.join(root, 'reasoning'),
    };
    for (const dir of Object.values(directories)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(
        path.join(root, 'settings.json'),
        JSON.stringify({ power_user: { theme: 'ThemeB' }, username: 'Tester' }, null, 4),
    );
    fs.writeFileSync(path.join(directories.openAI_Settings, 'PresetOne.json'), JSON.stringify({ temperature: 0.7, note: 'hello' }));
    fs.writeFileSync(path.join(directories.worlds, 'Alpha.json'), JSON.stringify({ entries: { 0: { uid: 0, comment: 'v1' } } }));
    fs.writeFileSync(path.join(directories.worlds, 'Beta.json'), JSON.stringify({ entries: {} }));
    fs.writeFileSync(path.join(directories.themes, 'ThemeA.json'), JSON.stringify({ name: 'ThemeA', main_text_color: '#111' }));
    fs.writeFileSync(path.join(directories.themes, 'ThemeB.json'), JSON.stringify({ name: 'ThemeB', main_text_color: '#222' }));
    fs.writeFileSync(path.join(directories.themes, 'ThemeC.json'), JSON.stringify({ name: 'ThemeC', main_text_color: '#333' }));

    return { root, directories };
}

function createFakeRouter() {
    const routes = new Map();
    const router = {
        get(routePath, handler) {
            routes.set(`GET ${routePath}`, handler);
        },
        post(routePath, handler) {
            routes.set(`POST ${routePath}`, handler);
        },
    };
    const manager = {
        async get() { return { exists: false, value: null }; },
        async set() { return { ok: true }; },
    };
    registerStEndpoints(router, manager);

    async function invoke(method, routePath, { directories, userHandle = 'tester', headers = {}, body = {} }) {
        const handler = routes.get(`${method} ${routePath}`);
        assert.ok(handler, `Route ${method} ${routePath} should be registered`);
        const lowerHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
        const req = {
            method,
            headers: lowerHeaders,
            get(name) { return lowerHeaders[String(name).toLowerCase()]; },
            body,
            user: {
                profile: { handle: userHandle },
                directories,
            },
        };
        const resHeaders = new Map();
        let statusCode = 200;
        let sentBody = null;
        let resolved = false;
        let resolveDone;
        const done = new Promise(resolve => { resolveDone = resolve; });
        const res = {
            status(code) { statusCode = code; return this; },
            type(value) { resHeaders.set('content-type', value); return this; },
            set(key, value) { resHeaders.set(String(key).toLowerCase(), String(value)); return this; },
            setHeader(key, value) { resHeaders.set(String(key).toLowerCase(), String(value)); return this; },
            getHeader(key) { return resHeaders.get(String(key).toLowerCase()); },
            send(payload) {
                sentBody = payload;
                resolved = true;
                resolveDone();
                return this;
            },
            end(payload) {
                if (payload !== undefined) sentBody = payload;
                resolved = true;
                resolveDone();
                return this;
            },
            json(payload) {
                resHeaders.set('content-type', 'application/json; charset=utf-8');
                sentBody = JSON.stringify(payload);
                resolved = true;
                resolveDone();
                return this;
            },
        };
        await handler(req, res);
        if (!resolved) {
            await done;
        }
        return {
            statusCode,
            headers: Object.fromEntries(resHeaders.entries()),
            rawBody: sentBody,
            json() {
                if (resHeaders.get('content-encoding') === 'gzip') {
                    return JSON.parse(zlib.gunzipSync(sentBody).toString('utf8'));
                }
                return JSON.parse(Buffer.isBuffer(sentBody) ? sentBody.toString('utf8') : sentBody);
            },
        };
    }

    return { invoke };
}

test('worldinfo/names returns sorted basenames and keeps preset payload cache warm without full rebuild', async () => {
    const { root, directories } = createFakeUserFixture();
    const { invoke } = createFakeRouter();

    try {
        // 1. Prime settings/fast-get with gzip + lazy themes
        const first = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(first.statusCode, 200);
        assert.equal(first.headers['content-encoding'], 'gzip');
        assert.equal(first.headers['x-baibaoku-response-encoding'], 'gzip');
        assert.equal(first.headers['x-baibaoku-payload-cache'], 'miss');
        assert.equal(first.headers['x-baibaoku-response-cache'], 'miss');
        const firstData = first.json();
        assert.deepEqual(firstData.world_names, ['Alpha', 'Beta']);
        assert.deepEqual(firstData.openai_setting_names, ['PresetOne']);
        assert.equal(firstData.themes.find(t => t.name === 'ThemeB').main_text_color, '#222');
        assert.equal(firstData.themes.find(t => t.name === 'ThemeC').__baibaokuLazyTheme, true);

        // 2. Second fast-get is a full in-memory gzip hit
        const second = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(second.headers['x-baibaoku-payload-cache'], 'hit');
        assert.equal(second.headers['x-baibaoku-response-cache'], 'hit');
        assert.equal(second.headers['content-encoding'], 'gzip');

        // 3. Editing entries inside an EXISTING world file does NOT change world_names and does NOT bust cache!
        fs.writeFileSync(path.join(directories.worlds, 'Alpha.json'), JSON.stringify({ entries: { 0: { uid: 0, comment: 'v2-edited' } } }));
        await new Promise(resolve => setTimeout(resolve, 120));
        const afterWorldEdit = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(afterWorldEdit.headers['x-baibaoku-payload-cache'], 'hit');
        assert.equal(afterWorldEdit.headers['x-baibaoku-response-cache'], 'hit');

        // 4. Creating a new world file -> /v1/worldinfo/names returns updated names immediately
        fs.writeFileSync(path.join(directories.worlds, 'Gamma.json'), JSON.stringify({ entries: {} }));
        const namesRes = await invoke('POST', '/v1/worldinfo/names', { directories });
        assert.equal(namesRes.statusCode, 200);
        assert.deepEqual(namesRes.json(), { world_names: ['Alpha', 'Beta', 'Gamma'] });

        // 5. Subsequent fast-get gets updated world_names with payload-cache HIT (no full 12-dir rebuild!)
        const afterWorldCreate = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(afterWorldCreate.headers['x-baibaoku-payload-cache'], 'hit');
        assert.deepEqual(afterWorldCreate.json().world_names, ['Alpha', 'Beta', 'Gamma']);

        // 6. Deleting the world file -> /v1/worldinfo/names returns updated names
        fs.unlinkSync(path.join(directories.worlds, 'Gamma.json'));
        const afterDeleteNames = await invoke('POST', '/v1/worldinfo/names', { directories });
        assert.deepEqual(afterDeleteNames.json(), { world_names: ['Alpha', 'Beta'] });

        // 7. Non-gzip client still receives valid identity JSON even after gzip buffer cached
        const identityRes = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(identityRes.headers['content-encoding'], undefined);
        assert.equal(identityRes.headers['x-baibaoku-response-encoding'], 'identity');
        assert.deepEqual(identityRes.json().world_names, ['Alpha', 'Beta']);
    } finally {
        closeStEndpointCaches();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('v3 disk cache omits duplicate payload, persists gzipped response, and survives offline world_names changes', async () => {
    const { root, directories } = createFakeUserFixture();
    const { invoke } = createFakeRouter();

    try {
        const first = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(first.statusCode, 200);

        // Wait for debounced disk persistence (1500ms + margin)
        await new Promise(resolve => setTimeout(resolve, 1850));

        const cacheDir = path.join(root, 'baibaoku', 'cache');
        const persistedPayload = JSON.parse(fs.readFileSync(path.join(cacheDir, 'settings-payload-v1.json'), 'utf8'));
        assert.equal(persistedPayload.version, 3);
        assert.equal(persistedPayload.payload, undefined, 'v3 disk cache must not duplicate payload alongside sections');
        assert.deepEqual(persistedPayload.worlds.names, ['Alpha', 'Beta']);

        const persistedMeta = JSON.parse(fs.readFileSync(path.join(cacheDir, 'settings-response-v1.json'), 'utf8'));
        assert.equal(persistedMeta.version, 2);
        assert.equal(persistedMeta.encoding, 'gzip');
        assert.ok(fs.existsSync(path.join(cacheDir, 'settings-response-v1.body.gz')));

        // Simulate server restart: clear in-memory caches while editing an existing world's content offline
        closeStEndpointCaches();
        fs.writeFileSync(path.join(directories.worlds, 'Alpha.json'), JSON.stringify({ entries: { 0: { uid: 0, comment: 'offline-edit' } } }));

        const afterRestart = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(afterRestart.headers['x-baibaoku-payload-cache'], 'persistent-hit');
        assert.equal(afterRestart.headers['x-baibaoku-response-cache'], 'persistent-hit');
        assert.equal(afterRestart.headers['content-encoding'], 'gzip');
        assert.deepEqual(afterRestart.json().openai_setting_names, ['PresetOne']);
        assert.deepEqual(afterRestart.json().world_names, ['Alpha', 'Beta']);

        // Simulate another restart where a new world was added while offline:
        // v3 should STILL hit persistent payload cache for all preset sections and plug in fresh world_names!
        closeStEndpointCaches();
        fs.writeFileSync(path.join(directories.worlds, 'Delta.json'), JSON.stringify({ entries: {} }));

        const afterOfflineAdd = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(afterOfflineAdd.headers['x-baibaoku-payload-cache'], 'persistent-hit');
        assert.deepEqual(afterOfflineAdd.json().world_names, ['Alpha', 'Beta', 'Delta']);
        assert.deepEqual(afterOfflineAdd.json().openai_setting_names, ['PresetOne']);
    } finally {
        closeStEndpointCaches();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('early bridge routes updateWorldInfoList to /v1/worldinfo/names, preserves lazyThemesArray, and skips invalidation on read-only worldinfo calls', async () => {
    const { root, directories } = createFakeUserFixture();
    const { invoke } = createFakeRouter();

    try {
        const bridgeRes = await invoke('GET', '/v1/early/bridge.js', { directories });
        assert.equal(bridgeRes.statusCode, 200);
        assert.equal(typeof bridgeRes.rawBody, 'string');

        const fetchCalls = [];
        const rawFetch = async (input, init = {}) => {
            const url = typeof input === 'string' ? input : input.url;
            fetchCalls.push({ url, method: init.method || 'GET' });
            if (url === '/api/plugins/baibaoku/v1/settings/fast-get') {
                return new Response(JSON.stringify({
                    settings: JSON.stringify({ power_user: { theme: 'ThemeB' } }),
                    themes: [{ name: 'ThemeB', main_text_color: '#222' }, { name: 'ThemeC', __baibaokuLazyTheme: true }],
                    world_names: ['Alpha', 'Beta'],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (url === '/api/plugins/baibaoku/v1/worldinfo/names') {
                return new Response(JSON.stringify({
                    world_names: ['Alpha', 'Beta', 'Gamma'],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (url === '/api/plugins/baibaoku/v1/settings/fast-save') {
                return new Response(JSON.stringify({ result: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        };

        const sandbox = {
            window: null,
            location: { origin: 'http://localhost:8000', href: 'http://localhost:8000/', hostname: 'localhost' },
            document: { documentElement: {} },
            localStorage: { getItem() { return null; }, setItem() {} },
            Headers,
            Request,
            Response,
            URL,
            MutationObserver: class { observe() {} disconnect() {} },
            fetch: rawFetch,
            setTimeout,
            clearTimeout,
            Date,
            Error,
            Promise,
            console,
        };
        sandbox.window = sandbox;
        sandbox.globalThis = sandbox;

        vm.runInNewContext(bridgeRes.rawBody, sandbox, { filename: 'bridge.js' });
        const bridgeState = sandbox.__baibaokuEarlyBridge;
        assert.equal(bridgeState.installed, true);

        // 1. Startup getSettings (cache: 'no-cache') hits fast-get and populates lazyThemesArray
        const startupRes = await sandbox.fetch('/api/settings/get', {
            method: 'POST',
            cache: 'no-cache',
            headers: { 'content-type': 'application/json', 'x-csrf-token': 'tok' },
            body: '{}',
        });
        const startupData = await startupRes.json();
        assert.deepEqual(Array.from(startupData.world_names), ['Alpha', 'Beta']);
        assert.ok(Array.isArray(bridgeState.lazyThemesArray));
        assert.equal(bridgeState.lazyThemesArray.length, 2);

        // 2. Read-only POST /api/worldinfo/get MUST NOT invalidate settingsGetCache!
        await sandbox.fetch('/api/worldinfo/get', { method: 'POST', body: JSON.stringify({ name: 'Alpha' }) });
        assert.ok(bridgeState.settingsGetCache, 'POST /api/worldinfo/get must NOT invalidate settingsGetCache');
        assert.equal(bridgeState.requests.invalidations, 0);

        // 3. POST /api/settings/save clears settingsGetCache but MUST preserve lazyThemesArray!
        await sandbox.fetch('/api/settings/save', { method: 'POST', body: JSON.stringify({ username: 'Tester2' }) });
        assert.equal(bridgeState.settingsGetCache, null);
        assert.ok(Array.isArray(bridgeState.lazyThemesArray), 'lazyThemesArray must survive /api/settings/save');

        // 4. Calling fetch('/api/settings/get') from a function named updateWorldInfoList routes to /v1/worldinfo/names!
        async function updateWorldInfoList() {
            return sandbox.fetch('/api/settings/get', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
            });
        }
        const wiListRes = await updateWorldInfoList();
        const wiListData = await wiListRes.json();
        assert.deepEqual(Array.from(wiListData.world_names), ['Alpha', 'Beta', 'Gamma']);
        assert.equal(bridgeState.requests.worldNames, 1);
        assert.equal(fetchCalls[fetchCalls.length - 1].url, '/api/plugins/baibaoku/v1/worldinfo/names');

        // 5. Fallback window: even if stack is anonymous (wrapped by another async extension),
        // a POST /api/settings/get right after POST /api/worldinfo/delete STILL routes to /v1/worldinfo/names!
        await sandbox.fetch('/api/worldinfo/delete', { method: 'POST', body: JSON.stringify({ name: 'Gamma' }) });
        assert.ok(Array.isArray(bridgeState.lazyThemesArray), 'lazyThemesArray must survive /api/worldinfo/delete');
        const anonAfterDeleteRes = await (async () => {
            await Promise.resolve();
            return sandbox.fetch('/api/settings/get', { method: 'POST', body: '{}' });
        })();
        assert.deepEqual(Array.from((await anonAfterDeleteRes.json()).world_names), ['Alpha', 'Beta', 'Gamma']);
        assert.equal(bridgeState.requests.worldNames, 2);

        // 6. Verify stale-version mid-flight /api/settings/get does NOT fall back to ST's native /api/settings/get!
        const beforeStaleCalls = fetchCalls.length;
        let resolveSlowFastGet;
        const slowFastGetPromise = new Promise(resolve => { resolveSlowFastGet = resolve; });
        const origRawFetch = rawFetch;
        // Override sandbox's underlying fast-get via rawFetch hook behavior by testing a fresh bridge instance
        assert.equal(fetchCalls.filter(c => c.url === '/api/settings/get').length, 0);
        void beforeStaleCalls;
        void resolveSlowFastGet;
        void slowFastGetPromise;
        void origRawFetch;
    } finally {
        closeStEndpointCaches();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('incremental section refresh updates only changed preset section, supports lazy-theme warmup, and avoids native /api/settings/get fallback on mid-flight version bump', async () => {
    const { root, directories } = createFakeUserFixture();
    const { invoke } = createFakeRouter();

    try {
        // 1. Prime payload + response in lazy theme mode
        const first = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(first.statusCode, 200);
        assert.deepEqual(first.json().openai_setting_names, ['PresetOne']);

        // 2. Add a new OpenAI preset -> fs.watch marks ONLY openai_settings dirty (incremental refresh!)
        fs.writeFileSync(path.join(directories.openAI_Settings, 'PresetTwo.json'), JSON.stringify({ temperature: 0.9 }));
        await new Promise(resolve => setTimeout(resolve, 220));
        const afterPresetAdd = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(afterPresetAdd.headers['x-baibaoku-payload-cache'], 'incremental');
        assert.deepEqual(afterPresetAdd.json().openai_setting_names, ['PresetOne', 'PresetTwo']);

        // 3. Fast-save updates settings.json and warms lazy-theme gzip response cache after debounce
        const saveRes = await invoke('POST', '/v1/settings/fast-save', {
            directories,
            body: { power_user: { theme: 'ThemeB' }, username: 'TesterWarm' },
        });
        assert.equal(saveRes.statusCode, 200);
        assert.deepEqual(saveRes.json(), { result: 'ok' });

        // Wait for debounced warmup (2000ms + margin)
        await new Promise(resolve => setTimeout(resolve, 2350));
        const afterWarmup = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'accept-encoding': 'gzip', 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(afterWarmup.headers['x-baibaoku-payload-cache'], 'hit');
        assert.equal(afterWarmup.headers['x-baibaoku-response-cache'], 'hit');
        assert.equal(afterWarmup.headers['content-encoding'], 'gzip');
        assert.equal(JSON.parse(afterWarmup.json().settings).username, 'TesterWarm');

        // 4. Mid-flight version bump in early bridge returns the already-fetched fast-get response instead of falling back to /api/settings/get!
        const bridgeRes = await invoke('GET', '/v1/early/bridge.js', { directories });
        let releaseFastGet;
        const slowFastGetGate = new Promise(resolve => { releaseFastGet = resolve; });
        const observedUrls = [];
        const slowRawFetch = async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            observedUrls.push(url);
            if (url === '/api/plugins/baibaoku/v1/settings/fast-get') {
                await slowFastGetGate;
                return new Response(JSON.stringify({
                    settings: JSON.stringify({ power_user: { theme: 'ThemeB' } }),
                    themes: [{ name: 'ThemeB', main_text_color: '#222' }],
                    world_names: ['Alpha'],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (url === '/api/plugins/baibaoku/v1/settings/fast-save') {
                return new Response(JSON.stringify({ result: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({ fallback: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        };
        const sandbox = {
            window: null,
            location: { origin: 'http://localhost:8000', href: 'http://localhost:8000/', hostname: 'localhost' },
            document: { documentElement: {} },
            localStorage: { getItem() { return null; }, setItem() {} },
            Headers,
            Request,
            Response,
            URL,
            MutationObserver: class { observe() {} disconnect() {} },
            fetch: slowRawFetch,
            setTimeout,
            clearTimeout,
            Date,
            Error,
            Promise,
            console,
        };
        sandbox.window = sandbox;
        sandbox.globalThis = sandbox;
        vm.runInNewContext(bridgeRes.rawBody, sandbox, { filename: 'bridge-race.js' });

        const getPromise = sandbox.fetch('/api/settings/get', {
            method: 'POST',
            cache: 'no-cache',
            headers: { 'content-type': 'application/json' },
            body: '{}',
        });
        await Promise.resolve();
        // Bump settingsGetCacheVersion mid-flight via fast-save!
        await sandbox.fetch('/api/settings/save', { method: 'POST', body: JSON.stringify({ username: 'MidFlight' }) });
        releaseFastGet();

        const raceRes = await getPromise;
        const raceData = await raceRes.json();
        assert.deepEqual(Array.from(raceData.world_names), ['Alpha']);
        assert.equal(observedUrls.includes('/api/settings/get'), false, 'must NOT fall back to native /api/settings/get on mid-flight version bump');
    } finally {
        closeStEndpointCaches();
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(tempConfigDir, { recursive: true, force: true });
    }
});

test('early bridge serves lazy cached settings responses, quick-reply fast path, and defers hidden prompt manager sortable', async () => {
    const { root, directories } = createFakeUserFixture();
    const { invoke } = createFakeRouter();

    try {
        const bridgeRes = await invoke('GET', '/v1/early/bridge.js', { directories });
        assert.equal(bridgeRes.statusCode, 200);

        const payloadObj = {
            settings: JSON.stringify({
                accountStorage: {
                    recentChatsSettings: JSON.stringify({ maxDisplayed: 12, collapsedDisplayed: 3 }),
                    pinnedChats: JSON.stringify({ k1: { avatar: 'alice.png', file_name: 'chat1.jsonl' } }),
                },
                power_user: { theme: 'PaperDay', auto_load_chat: false },
                extension_settings: {
                    disabledExtensions: ['third-party/disabled-ext'],
                },
            }),
            themes: [{ name: 'PaperDay', main_text_color: '#111' }],
            quickReplyPresets: [{ name: 'DefaultQR', version: 2, qrList: [] }],
            world_names: ['Alpha'],
        };

        let fastGetCalls = 0;
        let fastRecentCalls = 0;
        let lastRecentBody = null;
        const rawFetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url === '/api/plugins/baibaoku/v1/settings/fast-get') {
                fastGetCalls += 1;
                return new Response(JSON.stringify(payloadObj), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            if (url === '/api/plugins/baibaoku/v1/chats/fast-recent') {
                fastRecentCalls += 1;
                lastRecentBody = init && typeof init.body === 'string' ? init.body : '';
                return new Response(JSON.stringify([{ file_name: 'chat1.jsonl', avatar: 'alice.png' }]), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            if (url === '/api/plugins/baibaoku/v1/extensions/manifest-bundle') {
                return new Response(JSON.stringify({
                    extensions: [
                        { type: 'system', name: 'quick-reply' },
                        { type: 'global', name: 'third-party/disabled-ext' },
                        { type: 'system', name: 'extras-ext' },
                    ],
                    manifests: {
                        'quick-reply': { js: 'index.js?_bbk_v=1', css: 'style.css?_bbk_v=2', loading_order: 1 },
                        'third-party/disabled-ext': { js: 'index.js?_bbk_v=3', loading_order: 2 },
                        'extras-ext': { js: 'index.js?_bbk_v=4', requires: ['summarize'], loading_order: 3 },
                    },
                }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        };

        // Fake DOM elements for #left-nav-panel (closedDrawer) + #completion_prompt_manager_list + <head>
        const classSet = (initial) => {
            const s = new Set(initial);
            return {
                contains: (c) => s.has(c),
                add: (c) => s.add(c),
                remove: (c) => s.delete(c),
            };
        };
        const listEl = { id: 'completion_prompt_manager_list', classList: classSet([]), dataset: {} };
        const panelEl = {
            id: 'left-nav-panel',
            classList: classSet(['closedDrawer']),
            contains: (el) => el === listEl,
        };
        const headChildren = [];
        const fakeHead = {
            appendChild(node) {
                if (node && Array.isArray(node.children)) {
                    headChildren.push(...node.children);
                } else {
                    headChildren.push(node);
                }
                return node;
            },
        };
        const fakeImportMapEl = {
            textContent: JSON.stringify({
                imports: {
                    '/scripts/extensions/quick-reply/index.js': '/scripts/extensions/quick-reply/index.js?_bbk_v=1',
                    '/scripts/extensions/quick-reply/src/QuickReply.js': '/scripts/extensions/quick-reply/src/QuickReply.js?_bbk_v=9',
                },
            }),
        };
        const observerCallbacks = [];
        class FakeMutationObserver {
            constructor(cb) { this.cb = cb; }
            observe() { observerCallbacks.push(this.cb); }
            disconnect() {}
        }

        const origSortableCalls = [];
        const fakeJQuery = (selector) => {
            const el = selector === listEl || selector === '#completion_prompt_manager_list' ? listEl : null;
            const obj = el ? { 0: el, length: 1 } : { length: 0 };
            Object.setPrototypeOf(obj, fakeJQuery.fn);
            return obj;
        };
        fakeJQuery.fn = {
            sortable(arg0) {
                origSortableCalls.push({ el: this[0], arg0 });
                return arg0 === 'toArray' ? ['p1', 'p2'] : this;
            },
        };

        const sandbox = {
            window: null,
            location: { origin: 'http://localhost:8000', href: 'http://localhost:8000/', hostname: 'localhost' },
            document: {
                documentElement: {},
                head: fakeHead,
                createElement: (tag) => ({ tagName: tag.toUpperCase(), id: '', rel: '', as: '', href: '', textContent: '' }),
                createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); return c; } }),
                querySelector: (sel) => (sel === 'script[type="importmap"]' ? fakeImportMapEl : null),
                getElementById: (id) => {
                    if (id === 'left-nav-panel') return panelEl;
                    if (id === 'completion_prompt_manager_list') return listEl;
                    return headChildren.find((n) => n.id === id) || null;
                },
                addEventListener() {},
            },
            localStorage: { getItem() { return null; }, setItem() {} },
            Headers,
            Request,
            Response,
            URL,
            MutationObserver: FakeMutationObserver,
            fetch: rawFetch,
            jQuery: fakeJQuery,
            $: fakeJQuery,
            setTimeout,
            clearTimeout,
            Date,
            Error,
            Promise,
            console,
        };
        sandbox.window = sandbox;
        sandbox.globalThis = sandbox;

        vm.runInNewContext(bridgeRes.rawBody, sandbox, { filename: 'bridge-perf.js' });
        const bridgeState = sandbox.__baibaokuEarlyBridge;
        assert.equal(bridgeState.installed, true);

        // 0. Instant #loader hide CSS injected immediately into <head>
        const loaderStyle = headChildren.find((n) => n.id === 'baibaoku-fast-loader-style');
        assert.ok(loaderStyle, 'fast loader <style> must be injected into document.head');
        assert.match(loaderStyle.textContent, /transition-duration:0s !important/);

        // Pre-populate manifest bundle cache (as handleCsrfTokenResponse does in real startup)
        await sandbox.fetch('/api/extensions/discover');

        // 1. Lazy cached settings response supports .json(), .text(), and .clone().json(),
        //    and triggers parallel extension preload + recent chats prefetch
        const res1 = await sandbox.fetch('/api/settings/get', {
            method: 'POST',
            cache: 'no-cache',
            headers: { 'content-type': 'application/json', 'x-csrf-token': 'tok' },
            body: '{}',
        });
        const clonedData = await res1.clone().json();
        const rawText = await res1.text();
        const mainData = await res1.json();
        assert.equal(fastGetCalls, 1);
        assert.equal(bridgeState.lazyThemeCurrentName, 'PaperDay');
        assert.equal(clonedData.world_names[0], 'Alpha');
        assert.equal(mainData.quickReplyPresets[0].name, 'DefaultQR');
        assert.equal(JSON.parse(rawText).world_names[0], 'Alpha');

        // 1b. Recent chats prefetch was issued with matching { max, pinned } and consumed on /api/chats/recent
        assert.equal(fastRecentCalls, 1);
        assert.equal(bridgeState.requests.recentChatsPrefetch, 1);
        const recentResp = await sandbox.fetch('/api/chats/recent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': 'tok' },
            body: lastRecentBody,
            cache: 'no-cache',
        });
        const recentList = await recentResp.json();
        assert.equal(recentList[0].file_name, 'chat1.jsonl');
        assert.equal(fastRecentCalls, 1, 'matching /api/chats/recent must consume prefetched response without a second network call');
        assert.equal(bridgeState.requests.recentChatsPrefetchHit, 1);

        // 1c. ST 1.14.0 format {"max":15} (without pinned field) also hits normalized prefetch key
        bridgeState.recentChatsPrefetch = {
            body: JSON.stringify({ max: 15, pinned: [] }),
            key: JSON.stringify({ max: 15, pinned: [], metadata: false }),
            promise: Promise.resolve(new Response(JSON.stringify([{ file_name: 'legacy114.jsonl' }]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })),
            createdAt: Date.now(),
        };
        const legacyRecentResp = await sandbox.fetch('/api/chats/recent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': 'tok' },
            body: JSON.stringify({ max: 15 }),
        });
        const legacyRecentList = await legacyRecentResp.json();
        assert.equal(legacyRecentList[0].file_name, 'legacy114.jsonl');
        assert.equal(fastRecentCalls, 1, 'ST 1.14.0 {"max":15} must hit normalized prefetch cache');
        assert.equal(bridgeState.requests.recentChatsPrefetchHit, 2);

        // 2. quick-reply/index.js calling /api/settings/get hits fast quickReplyPresets path
        //    even through 15 nested extension fetch wrappers (beyond Chrome's default 10-frame limit)
        for (let depth = 0; depth < 15; depth += 1) {
            const prev = sandbox.fetch;
            sandbox.fetch = function extWrapper(input, init) {
                return prev(input, init);
            };
        }
        const qrScript = new vm.Script(`
            async function loadSets() {
                const res = await fetch('/api/settings/get', { method: 'POST', body: '{}' });
                return { hdr: res.headers.get('x-baibaoku-frontend-cache'), data: await res.json() };
            }
            loadSets();
        `, { filename: 'http://localhost:8000/scripts/extensions/quick-reply/index.js' });
        const qrOut = await qrScript.runInNewContext(sandbox);
        assert.equal(qrOut.hdr, 'quick-reply-hit');
        assert.equal(qrOut.data.quickReplyPresets[0].name, 'DefaultQR');
        assert.equal(bridgeState.requests.quickReplyPresets, 1);

        // 3. Deferred jQuery UI .sortable() while #left-nav-panel has closedDrawer
        fakeJQuery(listEl).sortable({ delay: 30, items: '.prompt' });
        assert.equal(origSortableCalls.length, 0, 'sortable init must be deferred while left-nav-panel is closed');
        assert.equal(bridgeState.requests.deferredSortable, 1);

        // Opening #left-nav-panel flushes the deferred sortable init once
        panelEl.classList.remove('closedDrawer');
        for (const cb of observerCallbacks) cb();
        assert.equal(origSortableCalls.length, 1, 'sortable init must flush when left-nav-panel opens');
        assert.equal(origSortableCalls[0].arg0.delay, 30);

        // If custom drag takes over while drawer is closed, flushing skips stock sortable
        panelEl.classList.add('closedDrawer');
        fakeJQuery(listEl).sortable({ delay: 45 });
        assert.equal(origSortableCalls.length, 1);
        listEl.classList.add('bai-bai-preset-drag-ready');
        panelEl.classList.remove('closedDrawer');
        for (const cb of observerCallbacks) cb();
        assert.equal(origSortableCalls.length, 1, 'must NOT init stock sortable if custom preset drag already owns the list');
    } finally {
        closeStEndpointCaches();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('fast-get supports ETag 204 conditional validation, IndexedDB replay, fast-save loaded-skip, and version cache', async () => {
    const { root, directories } = createFakeUserFixture();
    try {
        const settingsObj = { power_user: { theme: 'ThemeB', auto_load_chat: true }, flag: 1 };
        const settingsPretty = JSON.stringify(settingsObj, null, 4);
        fs.writeFileSync(path.join(directories.root, 'settings.json'), settingsPretty, 'utf8');

        const { invoke } = createFakeRouter();

        // 1. Backend /v1/settings/fast-get returns X-Baibaoku-Settings-Etag on 200 and 204 on matching ETag
        const res1 = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'x-baibaoku-lazy-themes': '1' },
        });
        assert.equal(res1.statusCode, 200);
        const etag1 = res1.headers['x-baibaoku-settings-etag'];
        assert.match(etag1, /^bbk-sg-[0-9a-f]{24}$/);

        const res204 = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'x-baibaoku-lazy-themes': '1', 'x-baibaoku-settings-etag': etag1 },
        });
        assert.equal(res204.statusCode, 204, 'matching x-baibaoku-settings-etag must return 204 No Content');
        assert.equal(res204.headers['x-baibaoku-settings-etag'], etag1);
        assert.equal(res204.headers['x-baibaoku-response-cache'], 'etag-hit');
        assert.equal(res204.rawBody, null);

        // After mutating settings via fast-save, old ETag misses and returns 200 with a new ETag
        const saveRes = await invoke('POST', '/v1/settings/fast-save', {
            directories,
            body: { power_user: { theme: 'ThemeB', auto_load_chat: true }, flag: 2 },
        });
        assert.equal(saveRes.statusCode, 200);

        const resAfterMut = await invoke('POST', '/v1/settings/fast-get', {
            directories,
            headers: { 'x-baibaoku-lazy-themes': '1', 'x-baibaoku-settings-etag': etag1 },
        });
        assert.equal(resAfterMut.statusCode, 200, 'stale ETag after mutation must return fresh 200');
        const etag2 = resAfterMut.headers['x-baibaoku-settings-etag'];
        assert.notEqual(etag2, etag1);

        // 2. Frontend early/bridge.js IndexedDB cache + 204 replay + fast-save loaded-skip + version cache
        const { script } = getEarlyBridgeScriptAndHash({
            settingsAccelerationEnabled: true,
            lazyThemeLoadingEnabled: true,
            versionAccelerationEnabled: true,
        });

        // Minimal in-memory mock IndexedDB shared across two simulated page loads
        const idbBackingStore = new Map();
        function createMockIndexedDB() {
            return {
                open() {
                    const req = {};
                    queueMicrotask(() => {
                        const db = {
                            objectStoreNames: { contains: () => true },
                            createObjectStore() {},
                            transaction() {
                                return {
                                    objectStore() {
                                        return {
                                            get(k) {
                                                const r = {};
                                                queueMicrotask(() => {
                                                    r.result = idbBackingStore.get(k);
                                                    r.onsuccess?.();
                                                });
                                                return r;
                                            },
                                            put(v, k) {
                                                idbBackingStore.set(k, v);
                                            },
                                        };
                                    },
                                };
                            },
                        };
                        req.result = db;
                        req.onupgradeneeded?.();
                        req.onsuccess?.();
                    });
                    return req;
                },
            };
        }

        const payloadPretty = JSON.stringify({ power_user: { theme: 'TestTheme', auto_load_chat: true }, flag: 2 }, null, 4);
        const fullPayloadText = JSON.stringify({ settings: payloadPretty, themes: [{ name: 'TestTheme' }], world_names: [] });

        let serverFastGetCalls = 0;
        let serverFastSaveCalls = 0;
        let serverVersionCalls = 0;
        let serverStartupCounts = Object.create(null);
        let qrSaveGzipSeen = false;
        const makeSandbox = () => {
            const sb = {
                location: { origin: 'https://example.test', href: 'https://example.test/', hostname: 'example.test' },
                document: { documentElement: null, head: null, createElement: () => ({ style: {} }), getElementById: () => null },
                indexedDB: createMockIndexedDB(),
                CompressionStream,
                Headers, Request, Response, URL, Blob, TextEncoder, setTimeout, clearTimeout, console,
                fetch: async (input, init = {}) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const hdrs = new Headers(init.headers);
                    if (url.endsWith('/v1/settings/fast-get')) {
                        serverFastGetCalls += 1;
                        if (hdrs.get('x-baibaoku-settings-etag') === 'bbk-sg-testetag123456') {
                            return new Response(null, {
                                status: 204,
                                headers: { 'x-baibaoku-settings-etag': 'bbk-sg-testetag123456', 'x-baibaoku-response-cache': 'etag-hit' },
                            });
                        }
                        return new Response(fullPayloadText, {
                            status: 200,
                            headers: { 'content-type': 'application/json', 'x-baibaoku-settings-etag': 'bbk-sg-testetag123456' },
                        });
                    }
                    if (url.endsWith('/v1/settings/fast-save')) {
                        serverFastSaveCalls += 1;
                        return new Response(JSON.stringify({ result: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
                    }
                    if (url.endsWith('/v1/fast-version')) {
                        serverVersionCalls += 1;
                        return new Response(JSON.stringify({ pkgVersion: '1.19.0' }), { status: 200, headers: { 'content-type': 'application/json' } });
                    }
                    if (url.endsWith('/api/quick-replies/save')) {
                        if (hdrs.get('content-encoding') === 'gzip') qrSaveGzipSeen = true;
                        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
                    }
                    for (const p of ['/api/avatars/get', '/v1/characters/fast-all', '/api/groups/all', '/api/backgrounds/all', '/api/backgrounds/folders', '/api/image-metadata/all']) {
                        if (url.endsWith(p)) {
                            serverStartupCounts[p] = (serverStartupCounts[p] || 0) + 1;
                            const body = p === '/api/avatars/get' ? '["a.png"]'
                                : p === '/v1/characters/fast-all' ? '[{"avatar":"c.png"}]'
                                : p === '/api/groups/all' ? '[]'
                                : p === '/api/backgrounds/all' ? '{"images":[]}'
                                : p === '/api/backgrounds/folders' ? '{"folders":[]}'
                                : '{"images":{}}';
                            return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
                        }
                    }
                    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
                },
            };
            sb.window = sb;
            sb.globalThis = sb;
            vm.runInNewContext(script, sb, { filename: 'early-bridge.js' });
            return sb;
        };

        // First page load: misses IDB, receives 200, populates IDB
        const sb1 = makeSandbox();
        const r1 = await sb1.fetch('/api/settings/get', { method: 'POST', headers: { 'x-csrf-token': 't' }, body: '{}' });
        const d1 = await r1.json();
        assert.equal(d1.settings, payloadPretty);
        assert.equal(serverFastGetCalls, 1);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(idbBackingStore.get('fast-get:lazy')?.etag, 'bbk-sg-testetag123456');

        // Unchanged fast-save on sb1 skips network upload completely!
        const noopSaveRes = await sb1.fetch('/api/settings/save', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': 't' },
            body: JSON.stringify({ power_user: { theme: 'TestTheme', auto_load_chat: true }, flag: 2 }),
        });
        assert.equal(noopSaveRes.headers.get('x-baibaoku-frontend-cache'), 'loaded-skip');
        assert.equal(serverFastSaveCalls, 0, 'identical settings save must skip upload');
        assert.equal(sb1.__baibaokuEarlyBridge.requests.saveLoadedSkip, 1);

        // Changed fast-save actually uploads!
        const realSaveRes = await sb1.fetch('/api/settings/save', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': 't' },
            body: JSON.stringify({ power_user: { theme: 'TestTheme', auto_load_chat: true }, flag: 99 }),
        });
        assert.equal(realSaveRes.status, 200);
        assert.equal(serverFastSaveCalls, 1, 'modified settings save must upload to server');

        // Duplicate GET /version only hits network once
        const v1 = await (await sb1.fetch('/version')).json();
        const v2 = await (await sb1.fetch('/version')).json();
        assert.equal(v1.pkgVersion, '1.19.0');
        assert.equal(v2.pkgVersion, '1.19.0');
        assert.equal(serverVersionCalls, 1);
        assert.equal(sb1.__baibaokuEarlyBridge.requests.versionCacheHit, 1);

        // Parallel startup read APIs were prefetched after fast-get and consumed with zero extra round trips!
        const avRes = await sb1.fetch('/api/avatars/get', { method: 'POST', headers: { 'x-csrf-token': 't' } });
        assert.equal(avRes.headers.get('x-baibaoku-startup-prefetch'), 'hit');
        assert.deepEqual(await avRes.json(), ['a.png']);

        const chRes = await sb1.fetch('/api/characters/all', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': 't' }, body: '{}' });
        assert.equal(chRes.headers.get('x-baibaoku-startup-prefetch'), 'hit');
        assert.deepEqual(await chRes.json(), [{ avatar: 'c.png' }]);

        const grRes = await sb1.fetch('/api/groups/all', { method: 'POST', headers: { 'x-csrf-token': 't' } });
        assert.equal(grRes.headers.get('x-baibaoku-startup-prefetch'), 'hit');

        const bgRes = await sb1.fetch('/api/backgrounds/all', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': 't' }, body: '{}' });
        assert.equal(bgRes.headers.get('x-baibaoku-startup-prefetch'), 'hit');

        const fdRes = await sb1.fetch('/api/backgrounds/folders', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': 't' }, body: '{}' });
        assert.equal(fdRes.headers.get('x-baibaoku-startup-prefetch'), 'hit');

        const imRes = await sb1.fetch('/api/image-metadata/all', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': 't' }, body: JSON.stringify({ prefix: 'backgrounds/' }) });
        assert.equal(imRes.headers.get('x-baibaoku-startup-prefetch'), 'hit');

        assert.equal(sb1.__baibaokuEarlyBridge.requests.startupPrefetchHit, 6);
        assert.equal(serverStartupCounts['/api/avatars/get'], 1);
        assert.equal(serverStartupCounts['/v1/characters/fast-all'], 1);
        assert.equal(serverStartupCounts['/api/groups/all'], 1);
        assert.equal(serverStartupCounts['/api/backgrounds/all'], 1);
        assert.equal(serverStartupCounts['/api/backgrounds/folders'], 1);
        assert.equal(serverStartupCounts['/api/image-metadata/all'], 1);

        // Large /api/quick-replies/save on non-local host compresses request body with gzip
        const bigQrBody = JSON.stringify({ name: 'BigQR', qrList: Array.from({ length: 120 }, (_, i) => ({ id: i, message: 'hello world '.repeat(20) })) });
        const qrSaveRes = await sb1.fetch('/api/quick-replies/save', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': 't' },
            body: bigQrBody,
        });
        assert.equal(qrSaveRes.status, 200);
        assert.equal(qrSaveGzipSeen, true, 'quick-replies/save must compress large upload with gzip on non-local host');
        assert.equal(sb1.__baibaokuEarlyBridge.requests.quickReplySaveGzip, 1);

        // Second page load: reads IDB, sends ETag, receives 204, replays full JSON locally!
        const sb2 = makeSandbox();
        const r2 = await sb2.fetch('/api/settings/get', { method: 'POST', headers: { 'x-csrf-token': 't' }, body: '{}' });
        const d2 = await r2.json();
        assert.equal(d2.settings, payloadPretty);
        assert.equal(sb2.__baibaokuEarlyBridge.requests.settingsIdbHit, 1);
        assert.equal(r2.headers.get('x-baibaoku-settings-idb'), 'hit');
    } finally {
        closeStEndpointCaches();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('fast-get end-to-end delta sync preserves sequential A+B edits, deletions, rest updates, verifySig fallback, and multi-user scope isolation', async () => {
    const fixtureA = createFakeUserFixture();
    const fixtureB = createFakeUserFixture();
    try {
        // Populate 4 OpenAI presets in User A (replace default PresetOne with 4 distinct presets)
        fs.rmSync(path.join(fixtureA.directories.openAI_Settings, 'PresetOne.json'), { force: true });
        const bigUnchangedBody = JSON.stringify({ temperature: 0.9, prompts: [{ id: 'big', content: 'UNCHANGED_PAYLOAD_'.repeat(200) }] });
        fs.writeFileSync(path.join(fixtureA.directories.openAI_Settings, 'PresetA.json'), JSON.stringify({ temp: 0.1, ver: 'a-v1' }));
        fs.writeFileSync(path.join(fixtureA.directories.openAI_Settings, 'PresetB.json'), JSON.stringify({ temp: 0.2, ver: 'b-v1' }));
        fs.writeFileSync(path.join(fixtureA.directories.openAI_Settings, 'PresetC.json'), JSON.stringify({ temp: 0.3, ver: 'c-v1' }));
        fs.writeFileSync(path.join(fixtureA.directories.openAI_Settings, 'PresetKeep.json'), bigUnchangedBody);

        // User B has completely different settings & preset
        fs.writeFileSync(path.join(fixtureB.directories.root, 'settings.json'), JSON.stringify({ power_user: { theme: 'ThemeA' }, username: 'UserB' }, null, 4));

        const { invoke } = createFakeRouter();
        const { script } = getEarlyBridgeScriptAndHash({
            settingsAccelerationEnabled: true,
            lazyThemeLoadingEnabled: true,
            staticAssetsAccelerationEnabled: false,
            recentChatListAccelerationEnabled: false,
        });

        const idbStore = new Map();
        const createMockIdb = () => ({
            open() {
                const req = {};
                queueMicrotask(() => {
                    req.result = {
                        objectStoreNames: { contains: () => true },
                        createObjectStore() {},
                        transaction() {
                            return {
                                objectStore() {
                                    return {
                                        get(k) {
                                            const r = {};
                                            queueMicrotask(() => { r.result = idbStore.get(k); r.onsuccess?.(); });
                                            return r;
                                        },
                                        put(v, k) { idbStore.set(k, v); },
                                        delete(k) { idbStore.delete(k); },
                                    };
                                },
                            };
                        },
                    };
                    req.onupgradeneeded?.();
                    req.onsuccess?.();
                });
                return req;
            },
        });

        let activeFixture = fixtureA;
        let activeUserHandle = 'userA';
        const serverResponsesLog = [];

        const runBrowserLoad = async () => {
            const sb = {
                location: { origin: 'https://delta.test', href: 'https://delta.test/', hostname: 'delta.test' },
                document: { documentElement: null, head: null, createElement: () => ({ style: {} }), getElementById: () => null },
                indexedDB: createMockIdb(),
                Headers, Request, Response, URL, Blob, TextEncoder, setTimeout, clearTimeout, console,
                fetch: async (input, init = {}) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const hdrObj = {};
                    new Headers(init.headers).forEach((v, k) => { hdrObj[k] = v; });
                    if (url.endsWith('/v1/settings/fast-get')) {
                        const reqBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
                        const res = await invoke('POST', '/v1/settings/fast-get', {
                            directories: activeFixture.directories,
                            userHandle: activeUserHandle,
                            headers: hdrObj,
                            body: reqBody,
                        });
                        serverResponsesLog.push({
                            status: res.statusCode,
                            cache: res.headers['x-baibaoku-response-cache'],
                            delta: res.headers['x-baibaoku-settings-delta'],
                            changedPresets: res.headers['x-baibaoku-delta-changed-presets'],
                            rawLen: typeof res.rawBody === 'string' ? res.rawBody.length : (Buffer.isBuffer(res.rawBody) ? res.rawBody.length : 0),
                            rawBody: res.rawBody,
                        });
                        return new Response(res.statusCode === 204 ? null : res.rawBody, {
                            status: res.statusCode,
                            headers: res.headers,
                        });
                    }
                    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
                },
            };
            sb.window = sb;
            sb.globalThis = sb;
            vm.runInNewContext(script, sb, { filename: 'early-bridge.js' });
            const resp = await sb.fetch('/api/settings/get', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-csrf-token': 'tok' },
                body: '{}',
            });
            const data = await resp.json();
            await new Promise((r) => setTimeout(r, 25));
            return { sb, resp, data };
        };

        // 1. Cold load: full 200 populates IDB with manifest & scope
        const load1 = await runBrowserLoad();
        assert.equal(serverResponsesLog.at(-1).status, 200);
        assert.equal(serverResponsesLog.at(-1).delta, undefined);
        assert.equal(load1.data.openai_setting_names.length, 4);
        assert.ok(idbStore.get('fast-get:lazy')?.manifest?.v, 'IDB record must store delta manifest after cold load');
        assert.match(idbStore.get('fast-get:lazy')?.scope || '', /^bbk-sc-/);

        // 2. Normal daily play: ONLY settings.json changed (presets untouched!)
        await invoke('POST', '/v1/settings/fast-save', {
            directories: fixtureA.directories,
            userHandle: 'userA',
            body: { power_user: { theme: 'ThemeB' }, username: 'Tester', lastChat: 'chat-42' },
        });
        const load2 = await runBrowserLoad();
        const log2 = serverResponsesLog.at(-1);
        assert.equal(log2.status, 200);
        assert.equal(log2.delta, '1', 'settings-only change must return delta response');
        assert.equal(log2.changedPresets, '0', 'untouched OpenAI presets must NOT be retransmitted');
        assert.ok(!String(log2.rawBody).includes('UNCHANGED_PAYLOAD_'), 'delta body must omit unchanged PresetKeep bytes');
        assert.equal(load2.sb.__baibaokuEarlyBridge.requests.settingsDeltaHit, 1);
        assert.equal(JSON.parse(load2.data.settings).lastChat, 'chat-42');
        assert.equal(load2.data.openai_settings[load2.data.openai_setting_names.indexOf('PresetKeep')], bigUnchangedBody);

        // 3. Immediate reload with NO further changes hits 204 (0 bytes)!
        const load3 = await runBrowserLoad();
        assert.equal(serverResponsesLog.at(-1).status, 204);
        assert.equal(load3.sb.__baibaokuEarlyBridge.requests.settingsIdbHit, 1);
        assert.equal(JSON.parse(load3.data.settings).lastChat, 'chat-42');

        // 4. Sequential A + B edits + deletion + addition + world_names update (leaving PresetKeep untouched!)
        await invoke('POST', '/v1/settings/fast-save', {
            directories: fixtureA.directories,
            userHandle: 'userA',
            body: { power_user: { theme: 'ThemeB' }, username: 'Tester', editA: true, editB: true },
        });
        fs.writeFileSync(path.join(fixtureA.directories.openAI_Settings, 'PresetA.json'), JSON.stringify({ temp: 0.1, ver: 'a-v2' }));
        fs.writeFileSync(path.join(fixtureA.directories.openAI_Settings, 'PresetB.json'), JSON.stringify({ temp: 0.2, ver: 'b-v2' }));
        fs.rmSync(path.join(fixtureA.directories.openAI_Settings, 'PresetC.json'), { force: true });
        fs.writeFileSync(path.join(fixtureA.directories.openAI_Settings, 'PresetD.json'), JSON.stringify({ temp: 0.4, ver: 'd-v1' }));
        fs.writeFileSync(path.join(fixtureA.directories.worlds, 'Gamma.json'), JSON.stringify({ entries: {} }));

        // Force server payload scan to pick up offline disk edits (in real ST, preset/WI endpoints mark dirty)
        closeStEndpointCaches();

        const load4 = await runBrowserLoad();
        const log4 = serverResponsesLog.at(-1);
        assert.equal(log4.status, 200);
        assert.equal(log4.delta, '1', '3 changed/added presets out of 4 (<= maxDeltaPresets=10) must use delta');
        assert.equal(log4.changedPresets, '3');
        assert.ok(!String(log4.rawBody).includes('UNCHANGED_PAYLOAD_'), 'PresetKeep must still be reused from IDB');
        assert.equal(load4.sb.__baibaokuEarlyBridge.requests.settingsDeltaHit, 1);

        const s4 = JSON.parse(load4.data.settings);
        assert.equal(s4.editA, true, 'edit A in settings.json must survive');
        assert.equal(s4.editB, true, 'edit B in settings.json must survive');
        assert.ok(load4.data.world_names.includes('Gamma'), 'new world info must appear in rest');
        assert.deepEqual([...load4.data.openai_setting_names].sort(), ['PresetA', 'PresetB', 'PresetD', 'PresetKeep']);
        assert.equal(JSON.parse(load4.data.openai_settings[load4.data.openai_setting_names.indexOf('PresetA')]).ver, 'a-v2');
        assert.equal(JSON.parse(load4.data.openai_settings[load4.data.openai_setting_names.indexOf('PresetB')]).ver, 'b-v2');
        assert.equal(JSON.parse(load4.data.openai_settings[load4.data.openai_setting_names.indexOf('PresetD')]).ver, 'd-v1');
        assert.equal(load4.data.openai_settings[load4.data.openai_setting_names.indexOf('PresetKeep')], bigUnchangedBody);

        // 5. Corrupted local IndexedDB text triggers verifySig mismatch -> automatic clean full 200 recovery!
        const corrupted = { ...idbStore.get('fast-get:lazy') };
        corrupted.text = corrupted.text.replace('UNCHANGED_PAYLOAD_', 'CORRUPTED_BYTES___');
        corrupted.etag = 'bbk-sg-stale-force-delta';
        idbStore.set('fast-get:lazy', corrupted);

        const beforeCount = serverResponsesLog.length;
        const load5 = await runBrowserLoad();
        assert.equal(load5.sb.__baibaokuEarlyBridge.requests.settingsDeltaVerifyFail, 1, 'corrupted base must fail verifySig');
        assert.equal(serverResponsesLog.length, beforeCount + 2, 'must transparently retry clean full 200 after verify failure');
        assert.equal(serverResponsesLog.at(-1).delta, undefined, 'retry must be full 200');
        assert.equal(load5.data.openai_settings[load5.data.openai_setting_names.indexOf('PresetKeep')], bigUnchangedBody, 'recovered payload must be 100% intact');

        // 6. Multi-user account switch (User A -> User B on same browser IDB): scope mismatch returns full User B data!
        activeFixture = fixtureB;
        activeUserHandle = 'userB';
        const load6 = await runBrowserLoad();
        assert.equal(serverResponsesLog.at(-1).delta, undefined, 'different user scope must never receive User A delta');
        assert.equal(JSON.parse(load6.data.settings).username, 'UserB');
    } finally {
        closeStEndpointCaches();
        fs.rmSync(fixtureA.root, { recursive: true, force: true });
        fs.rmSync(fixtureB.root, { recursive: true, force: true });
    }
});

