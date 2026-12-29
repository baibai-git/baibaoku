import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { ProxyAgent } from 'proxy-agent';
import { installEarlyBridge } from './early-bridge-installer.js';
import { installOpenAITokenizerBridge } from './openai-tokenizer-bridge-installer.js';
import { installRegexBridge } from './regex-bridge-installer.js';
import { installThemeBridge } from './theme-bridge-installer.js';
import { installWorldInfoTokenizerBridge } from './world-info-tokenizer-bridge-installer.js';
import { invalidateStaticAssetsCache } from './static-assets.js';
import { DEFAULT_DOMAIN_MIRRORS, loadConfig } from './extension-manager/config.js';
import { ExtensionOpError } from './extension-manager/errors.js';
import { resolveGitBackend, runGit } from './extension-manager/git-runner.js';
import { loadIsomorphicGit } from './extension-manager/git-module.js';
import { getJob, runJob } from './extension-manager/jobs.js';
import { getUserHandle, isAdmin, makeLockKey } from './extension-manager/paths.js';
import { detectProxies } from './extension-manager/proxy.js';
import { parseRemoteUrl } from './extension-manager/remote-url.js';
import { builtinRepo } from './extension-manager/repo-builtin.js';
import { cleanupLockFiles, clearInProgressState, getGitDir, getInProgressState } from './extension-manager/repo-fs.js';
import { isSafeBranchName, systemRepo } from './extension-manager/repo-system.js';
import { checkRemote, orderFetchRoutes, recordRouteResult } from './extension-manager/sources.js';
import { anySignal, delay, lastMeaningfulLine, shortSha } from './extension-manager/util.js';

const FILE_LOCK_RETRIES = 3;
const MIN_STEP_MS = 10_000;
const ST_UPDATE_TIMEOUT_MS = 6 * 60_000;
const NPM_INSTALL_TIMEOUT_MS = 5 * 60_000;
const REMOTE_PKG_TIMEOUT_MS = 6000;
const REMOTE_PKG_MAX_BYTES = 256 * 1024;
const REMOTE_PKG_MAX_REDIRECTS = 3;
const REMOTE_PKG_USER_AGENT = 'baibaoku-st-updater';
const NPM_MIRROR_REGISTRY = 'https://registry.npmmirror.com';
const PROXY_ENV_KEYS = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'npm_config_proxy', 'npm_config_https_proxy'];
const NETWORK_HINT = '请检查服务器网络连接后稍后重试；如果开着代理，柏宝库会自动尝试使用。';
const OTHER_MODIFIED_CONFIRM_MESSAGE = '其他插件也修改过酒馆文件，更新酒馆需要恢复这些文件为酒馆原版，是否确认';

const remotePackageVersionCache = new Map();

const BAIBAOKU_PATCH_SPECS = [
    { id: 'early-bridge', relPath: 'public/index.html', install: installEarlyBridge },
    { id: 'openai-tokenizer-bridge', relPath: 'public/scripts/openai.js', install: installOpenAITokenizerBridge },
    { id: 'world-info-tokenizer-bridge', relPath: 'public/scripts/world-info.js', install: installWorldInfoTokenizerBridge },
    { id: 'theme-bridge', relPath: 'public/scripts/power-user.js', install: installThemeBridge },
    { id: 'regex-bridge', relPath: 'public/scripts/extensions/regex/engine.js', install: installRegexBridge },
];

const BAIBAOKU_PATCHED_PATHS = new Set(BAIBAOKU_PATCH_SPECS.map(spec => spec.relPath));

export function getSillyTavernRoot(overrideRoot = null) {
    if (overrideRoot) {
        return path.resolve(overrideRoot);
    }
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(srcDir, '..', '..', '..');
}

export function installAllCorePatches(root = getSillyTavernRoot()) {
    const results = [];
    for (const spec of BAIBAOKU_PATCH_SPECS) {
        const result = spec.install({ root });
        results.push({
            id: spec.id,
            file: spec.relPath,
            changed: Boolean(result?.changed),
            ok: !result?.error,
            error: result?.error ? String(result.error.message || result.error) : null,
        });
    }
    return results;
}

export async function restoreFilesToHead(root, relPaths, { backend = 'system' } = {}) {
    const files = [...new Set((relPaths || []).map(normalizeGitRelPath).filter(Boolean))];
    if (files.length === 0) {
        return { ok: true };
    }
    if (backend === 'system') {
        const restoreRes = await runGit(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...files], {
            repoDir: root,
            cwd: root,
            timeoutMs: 30_000,
        });
        if (restoreRes.code === 0) {
            return { ok: true };
        }
        // 兼容老版本 git（< 2.23 无 git restore）
        const checkoutRes = await runGit(['checkout', 'HEAD', '--', ...files], {
            repoDir: root,
            cwd: root,
            timeoutMs: 30_000,
        });
        if (checkoutRes.code === 0) {
            return { ok: true };
        }
        return { ok: false, detail: lastMeaningfulLine(checkoutRes.stderr || restoreRes.stderr) };
    }
    try {
        const isoGit = await loadIsomorphicGit();
        const oid = await isoGit.resolveRef({ fs, dir: root, ref: 'HEAD' });
        await isoGit.checkout({ fs, dir: root, ref: oid, filepaths: files, force: true });
        return { ok: true };
    } catch (error) {
        return { ok: false, detail: String(error?.message || error) };
    }
}

function readPackageJson(root) {
    try {
        return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    } catch {
        return null;
    }
}

function normalizeGitRelPath(filePath) {
    return String(filePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 区分当前工作区的改动：哪些是柏宝库改的 5 个文件，哪些是其他插件或用户改的文件。
 */
export async function classifyWorkingTreeChanges(root, { adapter }) {
    const dirtyEntries = await adapter.listDirty(root);
    const baibaokuOnlyFiles = [];
    const otherModifiedFiles = [];

    for (const entry of dirtyEntries) {
        const relPath = normalizeGitRelPath(entry?.file);
        if (!relPath) continue;
        if (BAIBAOKU_PATCHED_PATHS.has(relPath)) {
            baibaokuOnlyFiles.push(relPath);
        } else {
            otherModifiedFiles.push(relPath);
        }
    }

    return {
        baibaokuOnlyFiles,
        otherModifiedFiles,
        hasOtherModifications: otherModifiedFiles.length > 0,
    };
}

async function getStUpdaterEnvironment({ forceProxyDetect = false } = {}) {
    const config = loadConfig();
    const git = await resolveGitBackend();
    const proxyInfo = await detectProxies(config, { force: forceProxyDetect });
    return {
        config,
        backend: git.backend,
        gitVersion: git.systemGitVersion,
        adapter: git.backend === 'system' ? systemRepo : builtinRepo,
        proxyInfo,
    };
}

function domainMirrorsOf(config) {
    return [...new Set([...DEFAULT_DOMAIN_MIRRORS, ...(config.domainMirrors ?? [])])];
}

function requireAdmin(req) {
    if (!isAdmin(req)) {
        throw new ExtensionOpError('FORBIDDEN', '只有管理员可以更新酒馆。', { status: 403, stage: 'validate' });
    }
}

function dependenciesChanged(beforePkg, afterPkg) {
    if (!beforePkg || !afterPkg) {
        return false;
    }
    return JSON.stringify([beforePkg.dependencies ?? null, beforePkg.optionalDependencies ?? null])
        !== JSON.stringify([afterPkg.dependencies ?? null, afterPkg.optionalDependencies ?? null]);
}

function remainingMs(job) {
    return Math.max(MIN_STEP_MS, job.deadline - Date.now());
}

function throwIfAborted(job) {
    if (!job.signal.aborted) {
        return;
    }
    if (job.timedOut) {
        throw new ExtensionOpError('TIMEOUT', '更新酒馆耗时太长，已超时停止。', {
            status: 504,
            stage: job.stage,
            hint: NETWORK_HINT,
        });
    }
    throw new ExtensionOpError('ABORTED', '更新已取消。', { status: 499, stage: job.stage });
}

function httpGetJson({ url, proxy = '' }, signal) {
    const agent = proxy ? new ProxyAgent({ getProxyForUrl: () => proxy }) : null;
    const timeout = AbortSignal.timeout(REMOTE_PKG_TIMEOUT_MS);
    const combined = anySignal([signal, timeout]);
    return (async () => {
        try {
            let target = new URL(url);
            for (let hop = 0; hop <= REMOTE_PKG_MAX_REDIRECTS; hop++) {
                const res = await new Promise((resolve, reject) => {
                    if (combined?.aborted) {
                        reject(new Error('aborted'));
                        return;
                    }
                    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
                        reject(new Error(`unsupported protocol ${target.protocol}`));
                        return;
                    }
                    const transport = target.protocol === 'http:' ? http : https;
                    const req = transport.request(target, {
                        method: 'GET',
                        headers: { 'user-agent': REMOTE_PKG_USER_AGENT, accept: 'application/json, text/plain, */*' },
                        agent: agent ?? new transport.Agent({ keepAlive: false }),
                        signal: combined,
                    });
                    req.once('error', reject);
                    req.once('response', response => {
                        if (response.statusCode >= 300 && response.statusCode < 400) {
                            response.resume();
                            resolve({ status: response.statusCode, location: response.headers.location, body: '' });
                            return;
                        }
                        let size = 0;
                        const chunks = [];
                        response.on('data', chunk => {
                            size += chunk.length;
                            if (size > REMOTE_PKG_MAX_BYTES) {
                                req.destroy(new Error('response too large'));
                                return;
                            }
                            chunks.push(chunk);
                        });
                        response.once('error', reject);
                        response.once('end', () => resolve({
                            status: response.statusCode,
                            location: null,
                            body: Buffer.concat(chunks).toString('utf8'),
                        }));
                    });
                    req.end();
                });

                if (res.status >= 300 && res.status < 400 && res.location) {
                    target = new URL(res.location, target);
                    continue;
                }
                if (res.status !== 200) {
                    throw new Error(`HTTP ${res.status}`);
                }
                return JSON.parse(res.body.replace(/^\uFEFF/, ''));
            }
            throw new Error('too many redirects');
        } finally {
            agent?.destroy?.();
        }
    })();
}

/**
 * 读取远端目标提交里的 package.json 版本号（例如 "1.19.0"），用于给用户展示清晰的版本号。
 * 依次尝试：本地已有提交 → 本次测通的线路（直连/代理/镜像）→ jsDelivr。失败返回 ""，不阻塞检查更新。
 */
export async function fetchRemotePackageVersion({ root, backend = 'system', remote, sha, routes = [], signal = null }) {
    const cleanSha = String(sha ?? '').trim();
    if (!/^[0-9a-f]{40,64}$/i.test(cleanSha)) {
        return '';
    }
    const cacheKey = `${remote?.canonical || root || ''}@${cleanSha}`.toLowerCase();
    if (remotePackageVersionCache.has(cacheKey)) {
        return remotePackageVersionCache.get(cacheKey);
    }

    // 如果目标提交已经在本地 git 对象库里（例如本地测试仓或已 fetch 过），直接读出来最快
    if (root) {
        try {
            let pkgText = null;
            if (backend === 'system') {
                const res = await runGit(['show', `${cleanSha}:package.json`], { repoDir: root, cwd: root, timeoutMs: 8000, signal });
                if (res.code === 0) pkgText = res.stdout;
            } else {
                const isoGit = await loadIsomorphicGit();
                const { blob } = await isoGit.readBlob({ fs, dir: root, oid: cleanSha, filepath: 'package.json' });
                pkgText = Buffer.from(blob).toString('utf8');
            }
            if (pkgText) {
                const ver = String(JSON.parse(pkgText.replace(/^\uFEFF/, ''))?.version || '').trim();
                if (ver) {
                    remotePackageVersionCache.set(cacheKey, ver);
                    return ver;
                }
            }
        } catch {
            // 本地还没有该提交，继续走远端读取
        }
    }

    if (!remote?.github) {
        return '';
    }
    const { owner, repo } = remote.github;
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${cleanSha}/package.json`;
    const candidates = [];
    for (const route of routes) {
        if (route?.kind === 'direct' && !route.sshLike) {
            candidates.push({ url: rawUrl, proxy: '' });
        } else if (route?.kind === 'proxy' && route.proxy) {
            candidates.push({ url: rawUrl, proxy: route.proxy });
        } else if (route?.prefix) {
            candidates.push({ url: `${route.prefix}${rawUrl}`, proxy: '' });
        }
    }
    candidates.push({ url: `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${cleanSha}/package.json`, proxy: '' });

    const seen = new Set();
    for (const candidate of candidates) {
        const id = `${candidate.proxy}|${candidate.url}`;
        if (seen.has(id)) continue;
        seen.add(id);
        if (seen.size > 4 || signal?.aborted) break;
        try {
            const pkg = await httpGetJson(candidate, signal);
            const ver = String(pkg?.version || '').trim();
            if (ver) {
                if (remotePackageVersionCache.size > 100) {
                    remotePackageVersionCache.delete(remotePackageVersionCache.keys().next().value);
                }
                remotePackageVersionCache.set(cacheKey, ver);
                return ver;
            }
        } catch {
            // 换下一条候选线路
        }
    }
    return '';
}

export function buildNpmAttempts(proxyInfo) {
    const attempts = [];
    const seenProxy = new Set();
    const aliveProxies = Array.isArray(proxyInfo?.alive) ? proxyInfo.alive : [];
    for (const candidate of aliveProxies) {
        const proxyUrl = String(candidate?.url || '').trim();
        // npm / node-fetch 原生支持 http:// 与 https:// 代理，socks5 交给环境或回退国内镜像
        if (!/^https?:\/\//i.test(proxyUrl) || seenProxy.has(proxyUrl)) {
            continue;
        }
        seenProxy.add(proxyUrl);
        attempts.push({
            label: `代理 ${proxyUrl.replace(/^https?:\/\//i, '')}`,
            proxy: proxyUrl,
            registry: '',
        });
    }
    // 直连官方源
    attempts.push({ label: '直连', proxy: '', registry: '' });
    // 国内兜底：淘宝 npmmirror 镜像（不走代理，避免死代理干扰）
    attempts.push({ label: '国内镜像 npmmirror', proxy: '', registry: NPM_MIRROR_REGISTRY });
    return attempts;
}

function runSingleNpmInstall(root, { proxy = '', registry = '', timeoutMs = NPM_INSTALL_TIMEOUT_MS, signal = null } = {}) {
    const isWin = process.platform === 'win32';
    const npmBin = isWin ? 'npm.cmd' : 'npm';
    const args = ['install', '--no-save', '--no-audit', '--no-fund', '--loglevel=error', '--no-progress', '--omit=dev', '--ignore-scripts'];
    if (registry) {
        args.push(`--registry=${registry}`);
    }

    const env = { ...process.env, NODE_ENV: 'production' };
    // 清理可能残留的失效环境变量代理，再按本次尝试显式注入
    for (const key of PROXY_ENV_KEYS) {
        delete env[key];
    }
    if (proxy) {
        env.HTTP_PROXY = proxy;
        env.HTTPS_PROXY = proxy;
        env.http_proxy = proxy;
        env.https_proxy = proxy;
        env.npm_config_proxy = proxy;
        env.npm_config_https_proxy = proxy;
    }

    return new Promise(resolve => {
        let settled = false;
        let child = null;
        const finish = result => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve(result);
        };
        const onAbort = () => {
            try {
                child?.kill('SIGKILL');
            } catch {
                // ignore
            }
            finish({ ok: false, aborted: true, detail: '依赖安装已取消' });
        };

        if (signal?.aborted) {
            finish({ ok: false, aborted: true, detail: '依赖安装已取消' });
            return;
        }

        try {
            child = execFile(npmBin, args, {
                cwd: root,
                env,
                timeout: timeoutMs,
                windowsHide: true,
                shell: isWin,
                maxBuffer: 4 * 1024 * 1024,
            }, (error, _stdout, stderr) => {
                if (!error) {
                    finish({ ok: true, detail: '' });
                    return;
                }
                const detail = lastMeaningfulLine(stderr) || String(error.message || error);
                finish({ ok: false, timedOut: Boolean(error.killed), detail });
            });
            signal?.addEventListener('abort', onAbort, { once: true });
        } catch (error) {
            finish({ ok: false, detail: String(error?.message || error) });
        }
    });
}

async function runNpmInstall(root, { proxyInfo = null, timeoutMs = NPM_INSTALL_TIMEOUT_MS, signal = null, onAttempt = null } = {}) {
    const attempts = buildNpmAttempts(proxyInfo);
    const deadline = Date.now() + timeoutMs;
    let lastResult = { ok: false, detail: '' };

    for (let i = 0; i < attempts.length; i++) {
        if (signal?.aborted) {
            return { ok: false, aborted: true, detail: '依赖安装已取消' };
        }
        const remaining = deadline - Date.now();
        if (remaining < 10_000) {
            break;
        }
        const attempt = attempts[i];
        onAttempt?.(attempt);
        const perAttemptTimeout = i < attempts.length - 1
            ? Math.min(remaining, 90_000)
            : remaining;
        const result = await runSingleNpmInstall(root, {
            proxy: attempt.proxy,
            registry: attempt.registry,
            timeoutMs: perAttemptTimeout,
            signal,
        });
        if (result.ok) {
            return { ...result, route: attempt.label };
        }
        lastResult = result;
        if (result.aborted) {
            return result;
        }
    }
    return lastResult;
}

async function fetchStWithRoutes({ env, job, check, dir, fetchBranch, shallow, expectedSha }) {
    const failures = [];
    const mismatched = [];
    for (const route of orderFetchRoutes(check)) {
        throwIfAborted(job);
        job.update({ stage: 'download', message: `正在下载酒馆更新（${route.label}）`, progress: null });
        const result = await env.adapter.fetch(dir, route, {
            remoteBranch: fetchBranch,
            shallow,
            signal: job.signal,
            onProgress: progress => job.update({ progress }),
            timeoutMs: remainingMs(job),
            gitProxyKeys: env.proxyInfo.gitProxyKeys,
            expectedSha,
        });
        if (!result.ok) {
            failures.push({ route, failure: result.failure });
            recordRouteResult(check.cacheHost, { route, ok: false, latencyMs: result.durationMs, failure: result.failure });
            continue;
        }
        recordRouteResult(check.cacheHost, { route, ok: true, latencyMs: result.durationMs });
        if (result.sha === expectedSha || route.authoritative) {
            return { route, sha: result.sha };
        }
        mismatched.push(route.label);
    }
    throwIfAborted(job);
    if (mismatched.length) {
        await env.adapter.dropTempRef(dir, fetchBranch);
        throw new ExtensionOpError('REMOTE_CHANGED', '镜像版本还在同步中，请稍后再试。', {
            status: 409,
            stage: 'download',
            hint: NETWORK_HINT,
        });
    }
    const last = failures[failures.length - 1]?.failure;
    throw new ExtensionOpError('DOWNLOAD_FAILED', `下载酒馆更新失败${last?.summary ? `：${last.summary}` : ''}。`, {
        status: 502,
        stage: 'download',
        hint: NETWORK_HINT,
    });
}

async function inspectSillyTavernRepo(root, env) {
    const pkg = readPackageJson(root);
    const currentVersion = String(pkg?.version || '').trim();
    const gitDir = getGitDir(root);
    if (!gitDir) {
        return {
            isRepo: false,
            currentVersion,
            reason: '当前酒馆不是通过 Git 安装的，无法自动更新。',
        };
    }

    const info = await env.adapter.inspect(root);
    if (!info.isRepo || !info.head) {
        return {
            isRepo: false,
            currentVersion,
            reason: '当前酒馆目录不是有效的 Git 仓库，无法自动更新。',
        };
    }

    if (!info.remoteUrl) {
        return {
            isRepo: true,
            canUpdate: false,
            currentVersion,
            info,
            reason: '当前酒馆没有配置远端更新地址（origin）。',
        };
    }

    const remote = parseRemoteUrl(info.remoteUrl, { domainMirrors: domainMirrorsOf(env.config) });
    if (env.backend === 'builtin' && !remote.isHttp) {
        return {
            isRepo: true,
            canUpdate: false,
            currentVersion,
            info,
            remote,
            reason: '当前环境未安装系统 Git，不支持此远端地址。',
        };
    }

    return {
        isRepo: true,
        canUpdate: true,
        currentVersion,
        gitDir,
        info,
        remote,
    };
}

/**
 * 检查酒馆当前版本、是否有可用更新、以及是否存在除柏宝库以外的其他文件修改。
 */
export async function checkSillyTavernUpdate(req, { root = getSillyTavernRoot(), signal = null, skipRemote = false } = {}) {
    const admin = isAdmin(req);
    const env = await getStUpdaterEnvironment();
    const repo = await inspectSillyTavernRepo(root, env);

    if (!repo.isRepo || !repo.canUpdate) {
        return {
            supported: false,
            isAdmin: admin,
            isRepo: Boolean(repo.isRepo),
            currentVersion: repo.currentVersion,
            branch: repo.info?.branch ?? '',
            currentCommit: shortSha(repo.info?.head),
            isUpToDate: true,
            hasUpdate: false,
            hasOtherModifications: false,
            otherModifiedFiles: [],
            baibaokuPatchedFiles: [],
            reason: repo.reason || '当前环境不支持自动更新。',
        };
    }

    const { info, remote, currentVersion } = repo;
    const changes = await classifyWorkingTreeChanges(root, env);
    const trackedBranch = info.branch && info.upstream && isSafeBranchName(info.upstream) ? info.upstream : null;

    if (skipRemote) {
        return {
            supported: true,
            isAdmin: admin,
            isRepo: true,
            currentVersion,
            branch: info.branch || '',
            currentCommit: shortSha(info.head),
            latestCommit: '',
            isUpToDate: null,
            hasUpdate: null,
            hasOtherModifications: changes.hasOtherModifications,
            otherModifiedFiles: changes.otherModifiedFiles,
            baibaokuPatchedFiles: changes.baibaokuOnlyFiles,
            confirmMessage: changes.hasOtherModifications ? OTHER_MODIFIED_CONFIRM_MESSAGE : '',
        };
    }

    const check = await checkRemote({
        remote,
        branch: trackedBranch,
        purpose: 'version',
        backend: env.backend,
        config: env.config,
        proxyInfo: env.proxyInfo,
        localHead: info.head,
        signal,
    });

    const decision = check.decision;
    if (!decision) {
        throw new ExtensionOpError('NETWORK', '检查酒馆更新失败，暂时连不上更新源。', {
            status: 502,
            stage: 'probe',
            hint: NETWORK_HINT,
        });
    }

    const targetBranch = trackedBranch && decision.branchFound ? trackedBranch : (decision.defaultBranch || info.branch || '');
    const targetSha = trackedBranch && decision.branchFound ? decision.sha : (decision.defaultSha || decision.sha);
    let isUpToDate = Boolean(targetSha && targetSha === info.head);
    if (!isUpToDate && targetSha && await env.adapter.hasCommit(root, targetSha)) {
        isUpToDate = (await env.adapter.isAncestor(root, targetSha, info.head)) === true;
    }

    let latestVersion = currentVersion;
    if (!isUpToDate && targetSha) {
        const agreeingRoutes = Array.isArray(decision.agreeing) ? decision.agreeing.map(item => item?.route).filter(Boolean) : [];
        latestVersion = await fetchRemotePackageVersion({
            root,
            backend: env.backend,
            remote,
            sha: targetSha,
            routes: agreeingRoutes,
            signal,
        });
    }

    return {
        supported: true,
        isAdmin: admin,
        isRepo: true,
        currentVersion,
        latestVersion,
        branch: info.branch || targetBranch,
        targetBranch,
        currentCommit: shortSha(info.head),
        latestCommit: shortSha(targetSha),
        isUpToDate,
        hasUpdate: !isUpToDate,
        route: decision.agreeing[0]?.route.label ?? null,
        hasOtherModifications: changes.hasOtherModifications,
        otherModifiedFiles: changes.otherModifiedFiles,
        baibaokuPatchedFiles: changes.baibaokuOnlyFiles,
        confirmMessage: changes.hasOtherModifications ? OTHER_MODIFIED_CONFIRM_MESSAGE : '',
    };
}

/**
 * 执行酒馆更新。
 * 流程：
 * 1. 识别工作区改动：只含柏宝库补丁 -> 自动剥离；含其他插件/用户修改 -> 未 confirmResetOthers 时返回需确认状态
 * 2. 多线路拉取远端最新提交
 * 3. 剥离柏宝库补丁（及已确认时恢复其他文件为原版）并更新工作区到最新提交
 * 4. 若 package.json 依赖有变化，运行 npm install
 * 5. 重新应用柏宝库全部核心补丁（异常回滚也会重新应用补丁，确保酒馆不残废）
 */
export async function updateSillyTavern(req, body = {}, {
    root = getSillyTavernRoot(),
    clientId = null,
    skipNpmInstall = false,
} = {}) {
    requireAdmin(req);
    const confirmResetOthers = Boolean(body?.confirmResetOthers);
    const env = await getStUpdaterEnvironment();
    const user = getUserHandle(req);

    const { promise } = runJob({
        key: `st-core-update:${makeLockKey(root)}`,
        signature: `st-update|${confirmResetOthers}`,
        clientId,
        kind: 'update',
        user,
        extension: 'SillyTavern',
        timeoutMs: ST_UPDATE_TIMEOUT_MS,
    }, job => performSillyTavernUpdate({ root, env, job, confirmResetOthers, skipNpmInstall }));
    return await promise;
}

async function performSillyTavernUpdate({ root, env, job, confirmResetOthers, skipNpmInstall }) {
    const { adapter } = env;
    job.update({ stage: 'inspect', message: '正在检查酒馆状态' });

    const repo = await inspectSillyTavernRepo(root, env);
    if (!repo.isRepo || !repo.canUpdate) {
        throw new ExtensionOpError('NOT_REPO', repo.reason || '当前酒馆不支持自动更新。', {
            status: 409,
            stage: 'inspect',
        });
    }

    const { gitDir, info, remote } = repo;
    const beforePkg = readPackageJson(root);
    const beforeVersion = String(beforePkg?.version || '').trim();

    const locks = await cleanupLockFiles(gitDir, info.branch, { includeFresh: confirmResetOthers });
    if (locks.fresh.length) {
        throw new ExtensionOpError('LOCKED', '酒馆目录正被其他 Git 进程占用，请稍后再试。', {
            status: 409,
            stage: 'inspect',
        });
    }

    const progressState = await getInProgressState(gitDir);
    const hasInProgress = Object.values(progressState).some(Boolean);
    if (hasInProgress) {
        if (!confirmResetOthers) {
            return {
                needsConfirm: true,
                code: 'OTHER_MODIFIED',
                message: OTHER_MODIFIED_CONFIRM_MESSAGE,
                otherModifiedFiles: [],
            };
        }
        const aborted = await adapter.abortInProgress(root, progressState);
        if (!aborted.ok) {
            await clearInProgressState(gitDir);
        }
    }

    const changes = await classifyWorkingTreeChanges(root, env);
    if (changes.hasOtherModifications && !confirmResetOthers) {
        return {
            needsConfirm: true,
            code: 'OTHER_MODIFIED',
            message: OTHER_MODIFIED_CONFIRM_MESSAGE,
            otherModifiedFiles: changes.otherModifiedFiles,
        };
    }

    const trackedBranch = info.branch && info.upstream && isSafeBranchName(info.upstream) ? info.upstream : null;

    job.update({ stage: 'probe', message: '正在检查酒馆最新版本' });
    const check = await checkRemote({
        remote,
        branch: trackedBranch,
        purpose: 'update',
        backend: env.backend,
        config: env.config,
        proxyInfo: env.proxyInfo,
        localHead: info.head,
        signal: job.signal,
    });
    throwIfAborted(job);

    const decision = check.decision;
    if (!decision) {
        throw new ExtensionOpError('NETWORK', '检查酒馆更新失败，暂时连不上更新源。', {
            status: 502,
            stage: 'probe',
            hint: NETWORK_HINT,
        });
    }

    let fetchBranch = trackedBranch;
    let localBranch = info.branch;
    let switchTo = null;
    let targetSha = decision.sha;
    if (!trackedBranch || !decision.branchFound) {
        const defaultBranch = decision.defaultBranch;
        if (!defaultBranch || !isSafeBranchName(defaultBranch) || !decision.defaultSha) {
            throw new ExtensionOpError('BRANCH_UNKNOWN', '无法确定酒馆的默认更新分支。', {
                status: 502,
                stage: 'probe',
            });
        }
        fetchBranch = defaultBranch;
        localBranch = defaultBranch;
        switchTo = defaultBranch;
        targetSha = decision.defaultSha;
    }

    if (!switchTo && (targetSha === info.head || (await adapter.hasCommit(root, targetSha) && (await adapter.isAncestor(root, targetSha, info.head)) === true))) {
        return {
            updated: false,
            upToDate: true,
            branch: info.branch || fetchBranch,
            fromVersion: beforeVersion,
            toVersion: beforeVersion,
            fromCommit: shortSha(info.head),
            toCommit: shortSha(info.head),
            route: decision.agreeing[0]?.route.label ?? null,
            message: '酒馆已经是最新版本。',
        };
    }

    let usedRoute = null;
    if (!(await adapter.hasCommit(root, targetSha))) {
        const fetched = await fetchStWithRoutes({
            env,
            job,
            check,
            dir: root,
            fetchBranch,
            shallow: info.shallow,
            expectedSha: targetSha,
        });
        usedRoute = fetched.route;
        if (fetched.sha !== targetSha) {
            targetSha = fetched.sha;
            if (!switchTo && (targetSha === info.head || (await adapter.isAncestor(root, targetSha, info.head)) === true)) {
                await adapter.dropTempRef(root, fetchBranch);
                return {
                    updated: false,
                    upToDate: true,
                    branch: info.branch || fetchBranch,
                    fromVersion: beforeVersion,
                    toVersion: beforeVersion,
                    fromCommit: shortSha(info.head),
                    toCommit: shortSha(info.head),
                    route: usedRoute?.label ?? null,
                    message: '酒馆已经是最新版本。',
                };
            }
        }
    }

    // 防止镜像未同步导致拿旧版本回退
    if (!decision.authoritative && !usedRoute?.authoritative) {
        const [targetTime, headTime] = await Promise.all([
            adapter.commitTime(root, targetSha),
            adapter.commitTime(root, info.head),
        ]);
        if (targetTime && headTime && targetTime < headTime && (await adapter.isAncestor(root, info.head, targetSha)) !== true) {
            await adapter.dropTempRef(root, fetchBranch);
            return {
                updated: false,
                upToDate: true,
                staleSource: true,
                branch: info.branch || fetchBranch,
                fromVersion: beforeVersion,
                toVersion: beforeVersion,
                fromCommit: shortSha(info.head),
                toCommit: shortSha(info.head),
                message: '镜像上的版本还没有同步到最新，这次先跳过更新，请稍后再试。',
            };
        }
    }

    const fastForward = (await adapter.isAncestor(root, info.head, targetSha)) === true;
    let canFollow = fastForward;
    if (!canFollow && info.tracking) {
        canFollow = info.tracking === info.head || (await adapter.isAncestor(root, info.head, info.tracking)) === true;
    }
    if (!canFollow && !confirmResetOthers) {
        await adapter.dropTempRef(root, fetchBranch);
        return {
            needsConfirm: true,
            code: 'OTHER_MODIFIED',
            message: OTHER_MODIFIED_CONFIRM_MESSAGE,
            otherModifiedFiles: changes.otherModifiedFiles,
        };
    }

    // 开始修改工作区：直接 git restore 掉柏宝库改过的 5 个文件；无论成功还是失败，finally 里都要把柏宝库补丁装回去。
    job.update({ stage: 'apply', message: '正在还原补丁文件并应用更新' });
    let appliedOk = false;
    let patchesRestored = [];
    let npmResult = null;
    let depsChanged = false;
    let changedFiles = [];

    try {
        const restoreRes = await restoreFilesToHead(root, [...BAIBAOKU_PATCHED_PATHS], { backend: env.backend });
        if (!restoreRes.ok) {
            throw new ExtensionOpError('APPLY_FAILED', `还原柏宝库补丁文件失败${restoreRes.detail ? `：${restoreRes.detail}` : ''}。`, {
                status: 500,
                stage: 'apply',
            });
        }

        // 还原后再复查一次，避免期间被其他程序修改
        if (!confirmResetOthers) {
            const postCleanDirty = await adapter.listDirty(root);
            if (postCleanDirty.length > 0) {
                return {
                    needsConfirm: true,
                    code: 'OTHER_MODIFIED',
                    message: OTHER_MODIFIED_CONFIRM_MESSAGE,
                    otherModifiedFiles: postCleanDirty.map(item => normalizeGitRelPath(item.file)).filter(Boolean),
                };
            }
        }

        const moveMode = confirmResetOthers ? 'hard' : 'keep';
        const move = { target: targetSha, branch: localBranch, createBranch: Boolean(switchTo), mode: moveMode };
        let applied = await adapter.moveTo(root, move);
        if (!applied.ok && applied.code === 'FILE_LOCKED') {
            for (let attempt = 1; attempt <= FILE_LOCK_RETRIES && !applied.ok && applied.code === 'FILE_LOCKED'; attempt++) {
                await delay(600 * attempt);
                applied = await adapter.moveTo(root, { ...move, mode: 'hard' });
            }
        }

        if (!applied.ok) {
            if (applied.code === 'LOCAL_CHANGES' && !confirmResetOthers) {
                return {
                    needsConfirm: true,
                    code: 'OTHER_MODIFIED',
                    message: OTHER_MODIFIED_CONFIRM_MESSAGE,
                    otherModifiedFiles: (applied.files || []).map(normalizeGitRelPath).filter(Boolean),
                };
            }
            if (applied.code === 'FILE_LOCKED') {
                throw new ExtensionOpError('FILE_LOCKED', '部分酒馆文件正被占用，无法替换。', {
                    status: 409,
                    stage: 'apply',
                    hint: '请稍后重试，或关闭可能占用文件的程序后再试。',
                });
            }
            throw new ExtensionOpError('APPLY_FAILED', `应用酒馆更新失败${applied.detail ? `：${applied.detail}` : ''}。`, {
                status: 500,
                stage: 'apply',
            });
        }

        appliedOk = true;
        await adapter.finalize(root, { fetchBranch, target: targetSha, switchedTo: switchTo });
        changedFiles = (await adapter.changedFiles(root, info.head, targetSha)) ?? [];

        const afterPkg = readPackageJson(root);
        depsChanged = dependenciesChanged(beforePkg, afterPkg);
        if (depsChanged && !skipNpmInstall) {
            job.update({ stage: 'deps', message: '正在安装新增或更新的依赖（npm install）' });
            npmResult = await runNpmInstall(root, {
                proxyInfo: env.proxyInfo,
                timeoutMs: Math.min(NPM_INSTALL_TIMEOUT_MS, remainingMs(job)),
                signal: job.signal,
                onAttempt: attempt => {
                    job.update({ stage: 'deps', message: `正在安装依赖（${attempt.label}）` });
                },
            });
        }
    } finally {
        job.update({ stage: 'patch', message: '正在重新应用柏宝库补丁' });
        patchesRestored = installAllCorePatches(root);
        invalidateStaticAssetsCache();
    }

    if (!appliedOk) {
        throw new ExtensionOpError('APPLY_FAILED', '酒馆更新未完成。', { status: 500, stage: 'apply' });
    }

    const afterPkg = readPackageJson(root);
    const afterVersion = String(afterPkg?.version || '').trim();
    const failedPatches = patchesRestored.filter(p => !p.ok).map(p => p.id);
    const warnings = [];
    if (depsChanged && npmResult && !npmResult.ok) {
        warnings.push('依赖自动安装未完成，重启酒馆时使用 Start.bat / start.sh 会自动补装。');
    }
    if (failedPatches.length > 0) {
        warnings.push('部分柏宝库补丁未重新应用，请检查控制台日志或更新柏宝库。');
    }

    return {
        updated: true,
        upToDate: false,
        needsRestart: true,
        branch: localBranch || fetchBranch,
        fromVersion: beforeVersion,
        toVersion: afterVersion,
        fromCommit: shortSha(info.head),
        toCommit: shortSha(targetSha),
        route: usedRoute?.label ?? decision.agreeing[0]?.route.label ?? null,
        depsChanged,
        depsInstalled: depsChanged ? Boolean(npmResult?.ok) : null,
        depsRoute: npmResult?.route ?? null,
        changedFilesCount: changedFiles.length,
        warnings,
        message: '酒馆已更新完成，请重启酒馆服务端使更新生效。',
    };
}

export function getStUpdateJob(req, jobId) {
    const job = getJob(String(jobId ?? ''));
    if (!job || (!isAdmin(req) && job.user !== getUserHandle(req))) {
        return null;
    }
    return job.toJSON();
}

export function registerStUpdaterRoutes(router) {
    const route = handler => async (req, res) => {
        try {
            await handler(req, res);
        } catch (error) {
            if (res.headersSent) {
                res.end();
                return;
            }
            const status = Number.isInteger(error?.status) && error.status >= 400 ? error.status : 500;
            res.status(status).json({
                ok: false,
                error: {
                    code: error?.code || 'INTERNAL_ERROR',
                    message: String(error?.message || error || '更新酒馆时发生未知错误'),
                    hint: error?.hint || null,
                    stage: error?.stage || null,
                },
            });
        }
    };

    router.get('/v1/st-updater/status', route(async (req, res) => {
        const controller = new AbortController();
        const onClose = () => {
            if (!res.writableFinished) controller.abort();
        };
        res.once('close', onClose);
        try {
            const skipRemote = req.query?.skipRemote === '1' || req.query?.skipRemote === 'true';
            const data = await checkSillyTavernUpdate(req, { signal: controller.signal, skipRemote });
            res.json({ ok: true, data });
        } finally {
            res.off('close', onClose);
        }
    }));

    router.post('/v1/st-updater/update', route(async (req, res) => {
        const clientId = typeof req.get === 'function' ? req.get('x-baibaoku-job') : null;
        const data = await updateSillyTavern(req, req.body ?? {}, { clientId });
        res.json({ ok: true, data });
    }));

    router.get('/v1/st-updater/jobs/:id', route(async (req, res) => {
        const job = getStUpdateJob(req, req.params.id);
        if (!job) {
            res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: '找不到对应的更新任务。' } });
            return;
        }
        res.json({ ok: true, data: job });
    }));
}
