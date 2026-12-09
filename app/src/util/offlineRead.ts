import {isBrowser} from "./functions";
import {invalidateOfflineWorkspace, readOfflineWorkspace, type CachedDocument, type OfflineWorkspace} from "./offlineWorkspace";
import {withFetchTimeout} from "./fetchTimeout";

const OFFLINE_ATTR = "data-offline-reading";
const readPaths = new Set([
    "/api/system/getConf", "/api/storage/getLocalStorage", "/api/system/getEmojiConf", "/api/setting/getCloudUser",
    "/api/petal/loadPetals", "/api/snippet/getSnippet", "/api/notebook/lsNotebooks", "/api/filetree/listDocsByPath",
    "/api/filetree/getDoc", "/api/block/getBlockInfo", "/api/block/getDocInfo", "/api/filetree/getHPathByID",
    "/api/filetree/getPathByID", "/api/filetree/listDocTreeRange", "/api/filetree/locateDocTreeItem",
    "/api/block/checkBlockFold", "/api/block/checkBlockExist", "/api/block/checkBlocksExist",
]);
const unavailableStatuses = [502, 503, 504];

let snapshot: OfflineWorkspace;
let loadSnapshot: Promise<OfflineWorkspace | undefined>;
const documents = new Map<string, CachedDocument>();
const cachedRoots = new Set<string>();
let reloadOnResume = false;
let resuming: Promise<void>;
let offlineAccessRevoked = false;
let invalidation: Promise<void>;
let redirecting = false;

export const isOfflineCacheSupported = () => isBrowser() && !window.JSAndroid && !window.JSHarmony &&
    !window.webkit?.messageHandlers && !window.siyuan?.isPublish && typeof caches !== "undefined" && !!navigator.serviceWorker;

export const isOfflineReading = () => document.documentElement?.hasAttribute(OFFLINE_ATTR) ?? false;

const updateEditors = () => {
    const {getAllEditor}: typeof import("../layout/getAll") = require("../layout/getAll");
    const {setReadonlyByConfig}: typeof import("../protyle/util/onGet") = require("../protyle/util/onGet");
    getAllEditor().forEach(editor => {
        if (editor?.protyle?.wysiwyg) setReadonlyByConfig(editor.protyle, true);
    });
};

export const enterOfflineReading = async () => {
    if (!isOfflineCacheSupported() || offlineAccessRevoked) return false;
    if (snapshot) return true;
    loadSnapshot ??= readOfflineWorkspace().finally(() => { loadSnapshot = undefined; });
    const workspace = await loadSnapshot;
    if (!workspace || offlineAccessRevoked) return false;
    if (snapshot) return true;
    snapshot = workspace;
    for (const box of Object.values(workspace.boxes)) {
        for (const doc of Object.values(box.docs)) {
            documents.set(doc.data.rootID, doc);
            doc.blocks.forEach(id => documents.set(id, doc));
        }
    }
    reloadOnResume = !window.siyuan?.isReady;
    document.documentElement.setAttribute(OFFLINE_ATTR, "true");
    if (window.siyuan?.config) {
        window.siyuan.config.readonly = true;
        if (window.siyuan.isReady) {
            updateEditors();
            const {showBrowserOfflineNotice}: typeof import("./kernelFault") = require("./kernelFault");
            showBrowserOfflineNotice(true);
        }
    }
    return true;
};

export const removeOfflineNotebookFromMemory = (id: string) => {
    if (!snapshot) return;
    delete snapshot.boxes[id];
    snapshot.notebooks.notebooks = snapshot.notebooks.notebooks.filter(box => box?.id !== id);
    for (const [block, doc] of documents) {
        if (doc.data.box === id) documents.delete(block);
    }
};

const revokeOfflineAccess = () => {
    offlineAccessRevoked = true;
    snapshot = undefined;
    documents.clear();
    cachedRoots.clear();
};

const reloadCachedEditors = () => {
    const {getAllEditor}: typeof import("../layout/getAll") = require("../layout/getAll");
    const {reloadProtyle}: typeof import("../protyle/util/reload") = require("../protyle/util/reload");
    // 只重读断网时从缓存打开的正文，其他页签的未保存编辑保持不变。
    getAllEditor().forEach(editor => {
        if (editor?.protyle?.wysiwyg && cachedRoots.has(editor.protyle.block.rootID)) {
            reloadProtyle(editor.protyle, false, true);
        }
    });
    cachedRoots.clear();
};

export const clearOfflineSession = () => {
    revokeOfflineAccess();
    return invalidation ??= invalidateOfflineWorkspace().catch(error => console.warn("Could not clear the offline workspace", error));
};

export const leaveOfflineOnAuthLoss = () => {
    revokeOfflineAccess();
    if (!isOfflineReading() || redirecting) return;
    redirecting = true;
    const url = new URL("/check-auth", location.origin);
    url.searchParams.set("to", location.href);
    location.replace(url.href);
};

const isAuthRejected = (response: Response, path: string) => response.status === 401 ||
    (path === "/api/system/getConf" && response.status === 403) ||
    (response.redirected && new URL(response.url).pathname === "/check-auth");

export const resumeOnlineReading = () => {
    if (!isOfflineReading() || !window.siyuan?.isReady || offlineAccessRevoked) return Promise.resolve();
    resuming ??= (async () => {
        const response = await withFetchTimeout(signal => fetch("/api/system/getConf", {
            method: "POST", body: "{}", cache: "no-store", signal,
        }), undefined, 3000);
        if (isAuthRejected(response, "/api/system/getConf")) {
            await clearOfflineSession();
            leaveOfflineOnAuthLoss();
            return;
        }
        if (!response.ok) return;
        const result = await response.json();
        if (result.code !== 0 || !result.data?.conf || offlineAccessRevoked) return;
        if (reloadOnResume) {
            // 从服务器重读正文，避免将缓存里的旧区块作为可编辑内容。
            const {getAllEditor}: typeof import("../layout/getAll") = require("../layout/getAll");
            const visible = getAllEditor().find(editor => editor?.protyle?.block?.rootID &&
                editor.protyle.element.getClientRects().length > 0);
            const url = new URL(location.href);
            if (visible) {
                url.searchParams.set("id", visible.protyle.block.rootID);
                url.searchParams.delete("focus");
            }
            location.replace(url.href);
            return;
        }
        snapshot = undefined;
        documents.clear();
        document.documentElement.removeAttribute(OFFLINE_ATTR);
        window.siyuan.config.readonly = Boolean(result.data.conf.readonly);
        updateEditors();
        reloadCachedEditors();
        const {clearBrowserOfflineNotice}: typeof import("./kernelFault") = require("./kernelFault");
        clearBrowserOfflineNotice();
        const {refreshSettingConfig}: typeof import("../config/setting/sync") = require("../config/setting/sync");
        void refreshSettingConfig();
    })().catch(() => {
        // 探测失败时继续保留只读界面。
    }).finally(() => { resuming = undefined; });
    return resuming;
};

const offlineResponse = (data: unknown) => Response.json({code: 0, msg: "", data});

const unavailable = (path: string) => Response.json({
    code: -1,
    msg: readPaths.has(path) || path === "/api/transactions" ? window.siyuan?.languages?.offlineReaderOnlineRequired || "Offline" : "",
    data: null,
});

const requestData = async (input: RequestInfo | URL, init?: RequestInit): Promise<Record<string, unknown>> => {
    try {
        if (typeof init?.body === "string") return JSON.parse(init.body) || {};
        if (input instanceof Request) return await input.clone().json() || {};
    } catch {
        // 无请求体的读取使用默认参数。
    }
    return {};
};

const cachedResponse = (path: string, body: Record<string, unknown>) => {
    if (!snapshot) return unavailable(path);
    const id = typeof body.id === "string" ? body.id : "";
    const doc = documents.get(id);
    const boxID = typeof body.notebook === "string" ? body.notebook : "";
    const box = Object.hasOwn(snapshot.boxes, boxID) ? snapshot.boxes[boxID] : undefined;
    const revision = `offline-${snapshot.startedAt}`;
    switch (path) {
        case "/api/system/getConf":
            return offlineResponse({conf: snapshot.conf, start: false, isPublish: false, revision: 0});
        case "/api/storage/getLocalStorage":
            return offlineResponse(snapshot.storage);
        case "/api/system/getEmojiConf":
            return offlineResponse(snapshot.emojis);
        case "/api/setting/getCloudUser":
            return offlineResponse(null);
        case "/api/petal/loadPetals":
            return offlineResponse([]);
        case "/api/snippet/getSnippet":
            return offlineResponse({snippets: [], revision: 0});
        case "/api/notebook/lsNotebooks":
            return offlineResponse(snapshot.notebooks);
        case "/api/filetree/listDocsByPath": {
            const path = typeof body.path === "string" ? body.path : "/";
            const list = box && Object.hasOwn(box.lists, path) ? box.lists[path] : undefined;
            return offlineResponse(list || {box: boxID, path, files: [], effectiveSortMode: 0});
        }
        case "/api/filetree/listDocTreeRange": {
            const parentID = typeof body.parentID === "string" ? body.parentID : "";
            const path = parentID ? Object.keys(box?.lists || {}).find(path => path.endsWith(`/${parentID}.sy`)) ||
                box?.docs[parentID]?.file.path : "/";
            const list = box && path && Object.hasOwn(box.lists, path) ? box.lists[path] : undefined;
            const files = list?.files || [];
            const offset = typeof body.offset === "number" ? Math.min(files.length, Math.max(0, Math.floor(body.offset))) : 0;
            const limit = typeof body.limit === "number" ? Math.max(1, Math.floor(body.limit)) : 512;
            const stale = !!body.revision && body.revision !== revision;
            return offlineResponse({box: boxID, path: path || "/", parentID, offset, limit, total: files.length,
                files: stale ? [] : files.slice(offset, offset + limit), revision, stale,
                effectiveSortMode: list?.effectiveSortMode || 0});
        }
        case "/api/filetree/locateDocTreeItem": {
            if (!box || !doc || doc.data.box !== boxID || doc.data.rootID !== id) break;
            const steps = [];
            let path = "/";
            let parentID = "";
            for (const childID of doc.file.path.slice(1).split("/").map(segment => segment.replace(/\.sy$/, ""))) {
                const list = box.lists[path];
                const index = list?.files.findIndex(file => file.id === childID) ?? -1;
                if (index < 0) return unavailable("/api/filetree/locateDocTreeItem");
                steps.push({parentID, path, id: childID, index, total: list.files.length,
                    effectiveSortMode: list.effectiveSortMode, revision});
                path = list.files[index].path;
                parentID = childID;
            }
            return offlineResponse({box: boxID, id, steps});
        }
        case "/api/block/checkBlockFold":
            if (doc) return offlineResponse({isRoot: doc.data.rootID === id, isFolded: false, isHidden: false});
            break;
        case "/api/block/checkBlockExist":
            return offlineResponse(!!doc);
        case "/api/block/checkBlocksExist":
            return offlineResponse(Object.fromEntries((Array.isArray(body.ids) ? body.ids : [])
                .filter(id => typeof id === "string").map(id => [id, documents.has(id)])));
        case "/api/block/getBlockInfo":
            if (!doc || (boxID && boxID !== doc.data.box)) break;
            return offlineResponse({
                box: doc.data.box, path: doc.data.path, rootID: doc.data.rootID,
                rootChildID: id === doc.data.rootID ? "" : id, rootTitle: doc.data.docInfo?.name || doc.file.name,
                rootIcon: doc.file.icon, rootTitleEmpty: !!doc.file.titleEmpty,
            });
        case "/api/block/getDocInfo":
            if (doc && (!boxID || boxID === doc.data.box)) return offlineResponse(doc.data.docInfo);
            break;
        case "/api/filetree/getHPathByID":
            if (doc) return offlineResponse(doc.hPath);
            break;
        case "/api/filetree/getPathByID":
            if (doc) return offlineResponse({path: doc.data.path, notebook: doc.data.box});
            break;
        case "/api/filetree/getDoc": {
            if (!doc || (boxID && boxID !== doc.data.box)) break;
            const mode = typeof body.mode === "number" ? body.mode : 0;
            if (mode === 1 || mode === 2) return Response.json({code: 3, msg: "", data: null});
            // 重连后只重读这份正文；冷启动需要整页重载的情况由进入离线时决定。
            cachedRoots.add(doc.data.rootID);
            return offlineResponse({...doc.data, id, mode, eof: false, scroll: false, isSyncing: false});
        }
    }
    return unavailable(path);
};

export const fetchOfflineAware: typeof fetch = async (input, init) => {
    if (!isOfflineCacheSupported()) return fetch(input, init);
    const source = input instanceof Request ? input.url : input;
    const url = new URL(source, document.baseURI);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return fetch(input, init);
    const path = url.pathname;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (path === "/api/system/logoutAuth") {
        await clearOfflineSession();
        return fetch(input, init);
    }
    if (isOfflineReading() && path !== "/api/system/version") {
        signal?.throwIfAborted();
        return await enterOfflineReading() ? cachedResponse(path, await requestData(input, init)) : unavailable(path);
    }
    let response: Response;
    try {
        response = await fetch(input, init);
    } catch (error) {
        if (signal?.aborted || !readPaths.has(path) || !await enterOfflineReading()) throw error;
        signal?.throwIfAborted();
        return cachedResponse(path, await requestData(input, init));
    }
    if (isAuthRejected(response, path)) {
        await clearOfflineSession();
        leaveOfflineOnAuthLoss();
    } else if (readPaths.has(path) && unavailableStatuses.includes(response.status) && !signal?.aborted && await enterOfflineReading()) {
        signal?.throwIfAborted();
        return cachedResponse(path, await requestData(input, init));
    }
    return response;
};
