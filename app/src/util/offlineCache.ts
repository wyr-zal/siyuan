import {Constants} from "../constants";
import {showMessage} from "../dialog/message";
import {showBrowserOfflineNotice} from "./kernelFault";
import type {FileTreeFile, FileTreeGetDocData, FileTreeListData, ListNotebooksData, SystemConfData} from "../types/api";
import {fetchSyncPost} from "./fetch";
import {enterOfflineReading, isOfflineCacheSupported, isOfflineReading, leaveOfflineOnAuthLoss,
    removeOfflineNotebookFromMemory, resumeOnlineReading} from "./offlineRead";
import {invalidateOfflineCacheWrites, offlineCacheLease, OFFLINE_SHELL_CACHE, readOfflineWorkspace,
    rememberOfflineLayout, withOfflineCacheLock, writeOfflineWorkspace,
    type CachedDocument, type CachedNotebook, type OfflineWorkspace} from "./offlineWorkspace";

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_NOTEBOOK_IMAGE_BYTES = 20 * 1024 * 1024;
const staticPaths = ["/stage/", "/appearance/boot/", "/appearance/langs/", "/appearance/themes/",
    "/appearance/icons/", "/appearance/emojis/", "/appearance/fonts/"];

export const projectOfflineConfig = (conf: NonNullable<SystemConfData["conf"]>): OfflineWorkspace["conf"] => {
    const {appearance, langs, lang, fileTree, tag, editor, export: exportConfig, graph, uiLayout, keymap, search,
        flashcard, stat, system, cloudRegion} = conf;
    return {appearance: appearance && {...appearance, themeJS: false}, langs, lang, fileTree, tag, editor,
        export: exportConfig, graph, uiLayout, keymap, search, flashcard, stat, cloudRegion,
        system: system && {...system, networkProxy: null, homeDir: "", workspaceDir: "", appDir: "", confDir: "", dataDir: ""},
        readonly: true, accessAuthCode: "", api: {token: ""},
        repo: {key: "", indexRetentionDays: 0, retentionIndexesDaily: 0, syncIndexTiming: 0},
        sync: conf.sync && {...conf.sync, enabled: false, perception: false, s3: null, webdav: null, local: null, lan: null},
        snippet: {enabledCSS: false, enabledJS: false}, showChangelog: false};
};

const inlineImages = async (root: DocumentFragment, budget: {bytes: number}) => {
    for (const img of root.querySelectorAll("img")) {
        const src = img.getAttribute("data-src") || img.getAttribute("src");
        if (!src || src.startsWith("data:") || budget.bytes <= 0) continue;
        try {
            const url = new URL(src, location.origin + "/");
            if (url.origin !== location.origin || url.searchParams.has("box") ||
                (!url.pathname.startsWith("/assets/") && !url.pathname.startsWith("/emojis/"))) continue;
            const response = await fetch(url.href, {credentials: "same-origin", cache: "no-store"});
            if (!response.ok || !response.headers.get("Content-Type")?.startsWith("image/")) continue;
            const length = Number(response.headers.get("Content-Length"));
            if (length > Math.min(MAX_IMAGE_BYTES, budget.bytes)) continue;
            const blob = await response.blob();
            if (blob.size > Math.min(MAX_IMAGE_BYTES, budget.bytes)) continue;
            const data = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result));
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(blob);
            });
            img.setAttribute("data-src", data);
            img.setAttribute("src", data);
            img.removeAttribute("srcset");
            budget.bytes -= blob.size;
        } catch {
            // 附件没有缓存时保留原地址，正文仍然可读。
        }
    }
};

const cacheDocument = async (notebook: string, file: FileTreeFile, hPath: string, budget: {bytes: number}) => {
    if (file.specTooNew) return;
    const response = await fetchSyncPost("/api/filetree/getDoc", {id: file.id, size: Constants.SIZE_GET_MAX,
        mode: 0, includeDocInfo: true}, undefined, false);
    if (response.code !== 0) return;
    const data: FileTreeGetDocData = response.data;
    if (data?.box !== notebook || data.rootID !== file.id || !data.docInfo ||
        data.publishAccessRequired || typeof data.content !== "string") return;
    const template = document.createElement("template");
    template.innerHTML = data.content;
    const blocks = Array.from(template.content.querySelectorAll("[data-node-id]"), node => node.getAttribute("data-node-id"));
    const remaining = budget.bytes;
    await inlineImages(template.content, budget);
    return {file, data: {...data, content: template.innerHTML}, hPath, blocks, imageBytes: remaining - budget.bytes} satisfies CachedDocument;
};

const cacheNotebook = async (id: string, old?: CachedNotebook): Promise<CachedNotebook> => {
    const lists: CachedNotebook["lists"] = {};
    const docs: CachedNotebook["docs"] = {};
    const pending = [{path: "/", hPath: ""}];
    const budget = {bytes: MAX_NOTEBOOK_IMAGE_BYTES};
    while (pending.length > 0) {
        const {path, hPath} = pending.pop();
        if (Object.hasOwn(lists, path)) continue;
        const response = await fetchSyncPost("/api/filetree/listDocsByPath", {
            notebook: id, path, maxListCount: 0, ignoreMaxListHint: true,
        }, undefined, false);
        if (response.code !== 0 || response.data?.box !== id) throw new Error("Could not cache document tree");
        const list: FileTreeListData = response.data;
        const files = (list.files || []).filter(file => file && /^\d{14}-[a-z0-9]{7}$/.test(file.id));
        lists[path] = {...list, files};
        for (const file of files) {
            const docPath = `${hPath}/${file.name.replace(/\.sy$/, "")}`;
            if (file.subFileCount > 0) pending.push({path: file.path, hPath: docPath});
            const cached = old?.docs[file.id];
            if (cached && cached.imageBytes <= budget.bytes && cached.file.mtime === file.mtime &&
                cached.file.path === file.path && cached.file.size === file.size) {
                docs[file.id] = {...cached, file, hPath: docPath};
                budget.bytes -= cached.imageBytes;
                continue;
            }
            try {
                const doc = await cacheDocument(id, file, docPath, budget);
                if (doc) docs[file.id] = doc;
            } catch {
                // 可独立读取的文档仍然会加入缓存。
            }
        }
    }
    return {lists, docs};
};

const prepareOfflineShell = async () => {
    const path = location.pathname.match(/^\/stage\/build\/(desktop|mobile)\//)?.[0];
    if (!path) throw new Error("Unsupported web entry");
    const url = new URL(path, location.origin);
    const response = await fetch(url.href, {cache: "no-store", credentials: "same-origin"});
    if (!response.ok || new URL(response.url).pathname !== path) throw new Error("Could not cache web entry");
    const entry = new DOMParser().parseFromString(await response.clone().text(), "text/html");
    const assets = [...entry.querySelectorAll("script[src], link[rel=stylesheet], #loading img")].flatMap(element => {
        const source = element.getAttribute("src") || element.getAttribute("href");
        const asset = new URL(source, url);
        return asset.origin === url.origin && staticPaths.some(prefix => asset.pathname.startsWith(prefix)) ? [asset.href] : [];
    });
    if (!assets.some(asset => asset.startsWith(url.href) && asset.endsWith(".js"))) throw new Error("Missing web entry scripts");
    const staticCache = await caches.open(`siyuan-${Constants.SIYUAN_VERSION}`);
    const cacheAsset = async (asset: string) => {
        const resource = await fetch(asset, {cache: "no-store", credentials: "same-origin"});
        if (!resource.ok || resource.redirected) throw new Error("Could not cache web resource");
        await staticCache.put(asset, resource);
    };
    const required = new Set([...assets, ...[
        `${Constants.PROTYLE_CDN}/js/lute/lute.min.js?v=${Constants.SIYUAN_VERSION}`,
        `/appearance/langs/${window.siyuan.config.appearance.lang}.json?v=${Constants.SIYUAN_VERSION}`,
    ].map(source => new URL(source, url).href)]);
    await Promise.all([...required].map(cacheAsset));
    const seen = new Set(performance.getEntriesByType("resource").map(item => item.name));
    await Promise.allSettled([...seen].filter(source => {
        const asset = new URL(source);
        return asset.origin === url.origin && staticPaths.some(prefix => asset.pathname.startsWith(prefix)) &&
            asset.pathname !== path && asset.pathname !== "/stage/offline.html" && !required.has(source);
    }).map(cacheAsset));
    return {url: url.href, response};
};

const eligibleNotebooks = (result: ListNotebooksData) => (result.notebooks || []).filter(box => box && !box.encrypted && !box.closed);

const cacheWorkspace = async () => {
    const startedAt = Date.now();
    const lease = await offlineCacheLease();
    const previous = await readOfflineWorkspace();
    const [config, notebookResult, emojiResult] = await Promise.all([
        fetchSyncPost("/api/system/getConf", {}, undefined, false),
        fetchSyncPost("/api/notebook/lsNotebooks", {flashcard: false}, undefined, false),
        fetchSyncPost("/api/system/getEmojiConf", {}, undefined, false),
    ]);
    if (config.code !== 0 || notebookResult.code !== 0 || emojiResult.code !== 0 || isOfflineReading()) return;
    const bootstrap: SystemConfData = config.data;
    if (!bootstrap?.conf || bootstrap.isPublish) return;
    const shell = await prepareOfflineShell();
    const boxes: OfflineWorkspace["boxes"] = {};
    for (const box of eligibleNotebooks(notebookResult.data)) {
        try {
            boxes[box.id] = await cacheNotebook(box.id, previous?.boxes[box.id]);
        } catch {
            if (previous?.boxes[box.id]) boxes[box.id] = previous.boxes[box.id];
        }
    }
    const verified = await fetchSyncPost("/api/notebook/lsNotebooks", {flashcard: false}, undefined, false);
    if (verified.code !== 0 || isOfflineReading()) return;
    const notebooks = eligibleNotebooks(verified.data).filter(box => Object.hasOwn(boxes, box.id));
    const allowed = new Set(notebooks.map(box => box.id));
    Object.keys(boxes).filter(id => !allowed.has(id)).forEach(id => delete boxes[id]);
    const storage = Object.fromEntries([Constants.LOCAL_DOCINFO, Constants.LOCAL_MOBILE_TABS, Constants.LOCAL_FILEPOSITION]
        .filter(key => key in window.siyuan.storage).map(key => [key, window.siyuan.storage[key]]));
    await withOfflineCacheLock(async () => {
        if (lease !== await offlineCacheLease() || (await readOfflineWorkspace())?.startedAt > startedAt) return;
        await writeOfflineWorkspace({version: 1, startedAt, conf: projectOfflineConfig(bootstrap.conf), storage,
            emojis: emojiResult.data, notebooks: {...verified.data, notebooks}, boxes}, lease);
        const shellCache = await caches.open(OFFLINE_SHELL_CACHE);
        await shellCache.put(shell.url, shell.response);
    });
};

let autoCacheRunning = false;
let listening = false;

export const scheduleOfflineAutoCache = () => {
    if (!isOfflineCacheSupported()) return;
    void rememberOfflineLayout().catch(error => console.warn("Could not remember the offline layout", error));
    if (!listening) {
        listening = true;
        window.addEventListener("offline", () => { void enterOfflineReading(); });
        window.addEventListener("online", () => { void resumeOnlineReading(); });
        navigator.serviceWorker.addEventListener("message", event => {
            if (event.data?.type === "offlineWorkspaceInvalidated") leaveOfflineOnAuthLoss();
        });
    }
    if (isOfflineReading()) {
        showBrowserOfflineNotice(true);
        if (navigator.onLine) void resumeOnlineReading();
        return;
    }
    if (!navigator.onLine || autoCacheRunning) return;
    autoCacheRunning = true;
    setTimeout(() => {
        if (isOfflineReading() || !navigator.onLine) {
            autoCacheRunning = false;
            return;
        }
        void cacheWorkspace().catch(error => console.warn("Could not prepare the offline workspace", error))
            .finally(() => { autoCacheRunning = false; });
    }, 8000);
};

const clearLegacyNotebook = async (id: string) => {
    if (typeof indexedDB === "undefined") return;
    await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("siyuan-offline");
        request.onupgradeneeded = () => request.transaction.abort();
        request.onerror = () => request.error?.name === "AbortError" ? resolve() : reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains("docs") || !db.objectStoreNames.contains("notebooks")) {
                db.close();
                resolve();
                return;
            }
            const tx = db.transaction(["docs", "notebooks"], "readwrite");
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onabort = () => { db.close(); reject(tx.error); };
            tx.objectStore("notebooks").delete(id);
            const cursor = tx.objectStore("docs").index("notebook").openCursor(IDBKeyRange.only(id));
            cursor.onsuccess = () => {
                if (!cursor.result) return;
                cursor.result.delete();
                cursor.result.continue();
            };
        };
    });
};

export const clearNotebookOfflineCache = async (id: string) => {
    await withOfflineCacheLock(async () => {
        const workspace = await readOfflineWorkspace();
        const lease = await invalidateOfflineCacheWrites();
        if (workspace) {
            delete workspace.boxes[id];
            workspace.notebooks.notebooks = workspace.notebooks.notebooks.filter(box => box?.id !== id);
            await writeOfflineWorkspace(workspace, lease);
        }
        removeOfflineNotebookFromMemory(id);
    });
    await clearLegacyNotebook(id);
};

export const formatOfflineBytes = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

export const showOfflineCacheStatus = async (notebook?: string) => {
    const workspace = await readOfflineWorkspace();
    const boxes = notebook ? [workspace?.boxes[notebook]].filter(Boolean) : Object.values(workspace?.boxes || {});
    const docs = boxes.flatMap(box => Object.values(box.docs));
    const languages = window.siyuan.languages;
    const message = docs.length ? languages.offlineReaderFinished.replace("${count}", String(docs.length))
        .replace("${size}", formatOfflineBytes(docs.reduce((size, doc) => size + new Blob([doc.data.content]).size, 0))) :
        (autoCacheRunning ? languages.offlineReaderPreparing : languages.offlineReaderEmptyTip);
    showMessage(message);
};
