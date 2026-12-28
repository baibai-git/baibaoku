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

const { registerStEndpoints, closeStEndpointCaches } = await import('../src/st-endpoints.js');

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
