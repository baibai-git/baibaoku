// 主代码,由根目录 index.js 在自更新之后加载;插件信息 info 在 index.js 里。
import { getClientScriptVersionHash, registerApi } from './api.js';
import { DatabaseManager } from './database.js';
import { VectorStore } from './vector-store.js';
import { installEarlyBridge } from './early-bridge-installer.js';
import { closeExtensionManager, initExtensionManager } from './extension-manager/index.js';
import { installOpenAITokenizerBridge } from './openai-tokenizer-bridge-installer.js';
import { installPngTextPatch, uninstallPngTextPatch } from './png-text-patch.js';
import { installRegexBridge } from './regex-bridge-installer.js';
import { installThemeBridge } from './theme-bridge-installer.js';
import { installWorldInfoTokenizerBridge } from './world-info-tokenizer-bridge-installer.js';
import {
    closeStEndpointCaches,
    getEarlyBridgeVersionHash,
    getSettingsFastConfigSafe,
} from './st-endpoints.js';
import {
    installStaticAssetsHooks,
    uninstallStaticAssetsHooks,
} from './static-assets.js';

const manager = new DatabaseManager();
const vectorStore = new VectorStore(manager);

export async function init(router) {
    installPngTextPatch();
    registerApi(router, manager, vectorStore);
    await initExtensionManager(router);
    installEarlyBridge();
    installOpenAITokenizerBridge();
    installWorldInfoTokenizerBridge();
    installThemeBridge();
    installRegexBridge();
    installStaticAssetsHooks({
        getUserConfig: (req) => getSettingsFastConfigSafe(req, manager),
        getEarlyBridgeVersionHash,
        getClientScriptVersionHash,
    });
}

export async function exit() {
    try {
        await closeExtensionManager();
    } catch (error) {
        console.warn('[BaiBaoKu] 关闭扩展管理失败:', error?.message ?? error);
    }
    uninstallStaticAssetsHooks();
    closeStEndpointCaches();
    uninstallPngTextPatch();
    manager.closeAll();
}
