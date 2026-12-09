import type {FileTreeFile, FileTreeGetDocData, FileTreeListData, ListNotebooksData, SystemAppConf} from "../types/api";

export const OFFLINE_DATA_CACHE = "siyuan-offline-data-v1";
export const OFFLINE_SHELL_CACHE = "siyuan-offline-app-v1";
export const OFFLINE_CACHE_LOCK = "siyuan-offline-workspace";
const WORKSPACE_KEY = "/.siyuan-offline/workspace";
const LEASE_KEY = "/.siyuan-offline/lease";
const LAYOUT_KEY = "/.siyuan-offline/layout";
const LEASE_HEADER = "X-SiYuan-Offline-Lease";

export interface CachedDocument {
    file: FileTreeFile;
    data: FileTreeGetDocData;
    blocks: string[];
    hPath: string;
    imageBytes: number;
}

export interface CachedNotebook {
    lists: Record<string, FileTreeListData>;
    docs: Record<string, CachedDocument>;
}

export interface OfflineWorkspace {
    version: 1;
    startedAt: number;
    conf: Partial<SystemAppConf>;
    storage: Record<string, unknown>;
    emojis: unknown;
    notebooks: ListNotebooksData;
    boxes: Record<string, CachedNotebook>;
}

const cacheURL = (path: string) => new URL(path, location.origin).href;

export const readOfflineWorkspace = async (): Promise<OfflineWorkspace | undefined> => {
    try {
        const response = await caches.match(cacheURL(WORKSPACE_KEY), {cacheName: OFFLINE_DATA_CACHE});
        if (!response || response.headers.get(LEASE_HEADER) !== await offlineCacheLease()) return;
        const workspace = await response.json() as OfflineWorkspace;
        if (workspace?.version === 1 && workspace.conf && workspace.notebooks && workspace.boxes) {
            return workspace;
        }
    } catch {
        // 缓存损坏或被浏览器回收时由启动界面显示读取失败。
    }
};

export const offlineCacheLease = async () => {
    const response = await caches.match(cacheURL(LEASE_KEY), {cacheName: OFFLINE_DATA_CACHE});
    return response ? response.text() : "";
};

export const withOfflineCacheLock = <T>(operation: () => Promise<T>): Promise<T> => {
    return navigator.locks ? navigator.locks.request(OFFLINE_CACHE_LOCK, operation) : operation();
};

export const rememberOfflineLayout = async () => {
    const layout = location.pathname.match(/^\/stage\/build\/(desktop|mobile)\//)?.[1];
    if (!layout) return;
    const cache = await caches.open(OFFLINE_SHELL_CACHE);
    await cache.put(LAYOUT_KEY, new Response(layout));
};

export const writeOfflineWorkspace = async (workspace: OfflineWorkspace, lease: string) => {
    const cache = await caches.open(OFFLINE_DATA_CACHE);
    await cache.put(cacheURL(WORKSPACE_KEY), Response.json(workspace, {headers: {[LEASE_HEADER]: lease}}));
};

export const invalidateOfflineWorkspace = async () => {
    if (typeof caches === "undefined") return;
    try {
        await withOfflineCacheLock(async () => {
            await invalidateOfflineCacheWrites();
            const cache = await caches.open(OFFLINE_DATA_CACHE);
            await Promise.all([cache.delete(cacheURL(WORKSPACE_KEY)), caches.delete(OFFLINE_SHELL_CACHE)]);
        });
    } finally {
        if (typeof indexedDB !== "undefined") indexedDB.deleteDatabase("siyuan-offline");
        navigator.serviceWorker?.controller?.postMessage({type: "offlineWorkspaceInvalidated"});
    }
};

export const invalidateOfflineCacheWrites = async () => {
    const cache = await caches.open(OFFLINE_DATA_CACHE);
    const lease = crypto.randomUUID();
    await cache.put(cacheURL(LEASE_KEY), new Response(lease));
    return lease;
};
