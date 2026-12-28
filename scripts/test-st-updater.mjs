import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-st-updater-cfg-'));
const tempConfigPath = path.join(tempConfigDir, 'config.yaml');
fs.writeFileSync(tempConfigPath, 'extensions:\n  enabled: true\n  autoUpdate: false\nenableUserAccounts: false\n', 'utf8');
const { setConfigFilePath } = await import('../../../src/util.js');
setConfigFilePath(tempConfigPath);
globalThis.DATA_ROOT = path.join(tempConfigDir, 'data');
fs.mkdirSync(globalThis.DATA_ROOT, { recursive: true });

const {
    buildNpmAttempts,
    checkSillyTavernUpdate,
    classifyWorkingTreeChanges,
    fetchRemotePackageVersion,
    installAllCorePatches,
    registerStUpdaterRoutes,
    restoreFilesToHead,
    updateSillyTavern,
} = await import('../src/st-updater.js');
const { resolveGitBackend } = await import('../src/extension-manager/git-runner.js');
const { systemRepo } = await import('../src/extension-manager/repo-system.js');

function git(cwd, args) {
    return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd,
        encoding: 'utf8',
    }).trim();
}

function writeMinimalStFiles(dir, { version = '1.18.0', extraComment = '' } = {}) {
    fs.mkdirSync(path.join(dir, 'public', 'scripts', 'extensions', 'regex'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sillytavern', version, dependencies: { express: '^4.18.0' } }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'public', 'index.html'), `<!doctype html>\n<html>\n<head>\n    <title>ST ${version}</title>\n</head>\n<body>${extraComment}</body>\n</html>\n`);
    fs.writeFileSync(path.join(dir, 'public', 'scripts', 'openai.js'), [
        'export async function prepareOpenAIMessages() {',
        '    const prompts = await preparePromptsForChatCompletion({',
        '    });',
        '    if (true) {',
        '        // Fill the chat completion with as much context as the budget allows',
        `        return '${version}';`,
        '    }',
        '}',
        '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'public', 'scripts', 'world-info.js'), [
        'export async function getWorldInfoPrompt() {}',
        'async function checkWorldInfo() {',
        '    if (true) {',
        '        let newContent = \'\';',
        '        const textToScanTokens = await getTokenCountAsync(allActivatedText);',
        '',
        '        filterByInclusionGroups(newEntries, allActivatedEntries, buffer, scanState, timedEffects);',
        '        for (const entry of newEntries) {',
        '            entry.content = substituteParams(entry.content);',
        '        }',
        `        return '${version}';`,
        '    }',
        '}',
        '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'public', 'scripts', 'power-user.js'), [
        'function applyTheme(name) {',
        `    // version ${version}`,
        "    console.log('theme applied: ' + name);",
        '}',
        '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'public', 'scripts', 'extensions', 'regex', 'engine.js'), [
        'function getRegexedString(rawString) {',
        '    let finalString = rawString;',
        '    scripts.forEach((script) => {',
        '        finalString = runRegexScript(script, finalString, { characterOverride });',
        '    });',
        `    return finalString + '${version}';`,
        '}',
        '',
    ].join('\n'));
}

function createRemoteAndClone() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'baibaoku-st-updater-'));
    const bare = path.join(base, 'remote.git');
    const seed = path.join(base, 'seed');
    const work = path.join(base, 'work');

    fs.mkdirSync(bare, { recursive: true });
    git(bare, ['init', '--bare']);

    fs.mkdirSync(seed, { recursive: true });
    git(seed, ['init', '-b', 'release']);
    writeMinimalStFiles(seed, { version: '1.18.0' });
    git(seed, ['add', '.']);
    git(seed, ['commit', '-m', 'v1.18.0']);
    git(seed, ['remote', 'add', 'origin', bare]);
    git(seed, ['push', '-u', 'origin', 'release']);
    git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/release']);

    git(base, ['clone', '-b', 'release', bare, work]);

    // Push a newer commit v1.19.0 to remote
    writeMinimalStFiles(seed, { version: '1.19.0', extraComment: '<!-- new -->' });
    git(seed, ['add', '.']);
    git(seed, ['commit', '-m', 'v1.19.0']);
    git(seed, ['push', 'origin', 'release']);

    return { base, bare, seed, work };
}

const adminReq = { user: { profile: { handle: 'default-user', admin: true } } };
const nonAdminReq = { user: { profile: { handle: 'guest', admin: false } } };

test('updates SillyTavern cleanly when only baibaoku core patches exist and reapplies all patches', async () => {
    const { base, work } = createRemoteAndClone();
    try {
        // Install all 5 baibaoku patches on v1.18.0
        const installed = installAllCorePatches(work);
        assert.equal(installed.every(item => item.ok && item.changed), true);

        const gitInfo = await resolveGitBackend();
        assert.equal(gitInfo.backend, 'system');

        // Classification sees ONLY baibaoku patches, NO other modifications
        const changes = await classifyWorkingTreeChanges(work, { adapter: systemRepo, backend: 'system' });
        assert.equal(changes.hasOtherModifications, false);
        assert.equal(changes.otherModifiedFiles.length, 0);
        assert.equal(changes.baibaokuOnlyFiles.length, 5);

        // Status detects available update cleanly
        const status = await checkSillyTavernUpdate(adminReq, { root: work });
        assert.equal(status.supported, true);
        assert.equal(status.currentVersion, '1.18.0');
        assert.equal(status.hasUpdate, true);
        assert.equal(status.isUpToDate, false);
        assert.equal(status.hasOtherModifications, false);

        // Perform update without needing reset confirmation
        const result = await updateSillyTavern(adminReq, {}, { root: work, skipNpmInstall: true });
        assert.equal(result.updated, true);
        assert.equal(result.fromVersion, '1.18.0');
        assert.equal(result.toVersion, '1.19.0');
        assert.equal(result.needsRestart, true);

        // Verify new v1.19.0 content is present AND baibaoku patches were automatically reapplied!
        const indexHtml = fs.readFileSync(path.join(work, 'public', 'index.html'), 'utf8');
        assert.ok(indexHtml.includes('ST 1.19.0'));
        assert.ok(indexHtml.includes('<!-- new -->'));
        assert.ok(indexHtml.includes('baibaoku early bridge:start'));

        const wiJs = fs.readFileSync(path.join(work, 'public', 'scripts', 'world-info.js'), 'utf8');
        assert.ok(wiJs.includes("return '1.19.0'"));
        assert.ok(wiJs.includes('baibaoku world info tokenizer bridge:start'));

        // Restoring the 5 baibaoku-managed files via git restore leaves a 100% clean working tree on v1.19.0
        const postChanges = await classifyWorkingTreeChanges(work, { adapter: systemRepo });
        assert.equal(postChanges.hasOtherModifications, false);
        assert.equal(postChanges.baibaokuOnlyFiles.length, 5);

        const restoreRes = await restoreFilesToHead(work, postChanges.baibaokuOnlyFiles, { backend: 'system' });
        assert.equal(restoreRes.ok, true);
        assert.equal(git(work, ['status', '--porcelain']), '');

        // Subsequent check reports up-to-date
        const afterStatus = await checkSillyTavernUpdate(adminReq, { root: work });
        assert.equal(afterStatus.isUpToDate, true);
        assert.equal(afterStatus.hasUpdate, false);
        assert.equal(afterStatus.currentVersion, '1.19.0');
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('detects other plugin modifications, asks simple confirmation, and resets to update when confirmed', async () => {
    const { base, work } = createRemoteAndClone();
    try {
        installAllCorePatches(work);
        // Simulate another plugin modifying another tracked ST file (outside baibaoku's 5 files)
        const pkgPath = path.join(work, 'package.json');
        fs.writeFileSync(pkgPath, fs.readFileSync(pkgPath, 'utf8') + '\n');

        const status = await checkSillyTavernUpdate(adminReq, { root: work });
        assert.equal(status.hasOtherModifications, true);
        assert.deepEqual(status.otherModifiedFiles, ['package.json']);
        assert.equal(status.confirmMessage, '其他插件也修改过酒馆文件，更新酒馆需要恢复这些文件为酒馆原版，是否确认');

        // Without confirmation -> refuses to overwrite and returns needsConfirm with simple message
        const firstTry = await updateSillyTavern(adminReq, { confirmResetOthers: false }, { root: work, skipNpmInstall: true });
        assert.equal(firstTry.needsConfirm, true);
        assert.equal(firstTry.code, 'OTHER_MODIFIED');
        assert.equal(firstTry.message, '其他插件也修改过酒馆文件，更新酒馆需要恢复这些文件为酒馆原版，是否确认');
        // Version unchanged & other modification untouched
        assert.equal(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version, '1.18.0');

        // With confirmation -> resets other modifications, updates to v1.19.0, and reapplies baibaoku patches
        const confirmedTry = await updateSillyTavern(adminReq, { confirmResetOthers: true }, { root: work, skipNpmInstall: true });
        assert.equal(confirmedTry.updated, true);
        assert.equal(confirmedTry.toVersion, '1.19.0');
        const updatedIndex = fs.readFileSync(path.join(work, 'public', 'index.html'), 'utf8');
        assert.ok(updatedIndex.includes('ST 1.19.0'));
        assert.ok(updatedIndex.includes('baibaoku early bridge:start'));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('non-admin cannot trigger SillyTavern update, npm attempts select alive proxies + mirror fallback, and routes register cleanly', async () => {
    const routes = new Map();
    const fakeRouter = {
        get(p, h) { routes.set(`GET ${p}`, h); },
        post(p, h) { routes.set(`POST ${p}`, h); },
    };
    registerStUpdaterRoutes(fakeRouter);
    assert.ok(routes.has('GET /v1/st-updater/status'));
    assert.ok(routes.has('POST /v1/st-updater/update'));
    assert.ok(routes.has('GET /v1/st-updater/jobs/:id'));

    // Verify npm proxy + fallback ordering
    const attempts = buildNpmAttempts({
        alive: [
            { url: 'http://127.0.0.1:7890' },
            { url: 'socks5h://127.0.0.1:1080' }, // skipped for npm HTTP proxy
            { url: 'http://127.0.0.1:7890' }, // deduplicated
            { url: 'http://127.0.0.1:10809' },
        ],
    });
    assert.equal(attempts.length, 4);
    assert.equal(attempts[0].proxy, 'http://127.0.0.1:7890');
    assert.equal(attempts[1].proxy, 'http://127.0.0.1:10809');
    assert.equal(attempts[2].proxy, '');
    assert.equal(attempts[2].registry, '');
    assert.equal(attempts[3].registry, 'https://registry.npmmirror.com');

    // Verify fetchRemotePackageVersion resolves version from local git object
    const { base, work } = createRemoteAndClone();
    try {
        const headSha = git(work, ['rev-parse', 'HEAD']);
        const ver = await fetchRemotePackageVersion({ root: work, backend: 'system', remote: {}, sha: headSha });
        assert.equal(ver, '1.18.0');
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }

    await assert.rejects(
        () => updateSillyTavern(nonAdminReq, {}, { root: tempConfigDir }),
        err => err?.code === 'FORBIDDEN' && err?.status === 403,
    );

    fs.rmSync(tempConfigDir, { recursive: true, force: true });
});
