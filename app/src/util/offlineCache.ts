import {Constants} from "../constants";
import {fetchSyncPost} from "./fetch";
import {setInlineStyle} from "./assets";
import {isBrowser} from "./functions";
import {isInMobileApp} from "../protyle/util/compatibility";
import {isEncryptedBox} from "./pathName";

const DB_NAME = "siyuan-offline";
const DB_VERSION = 1;
const STORE_NOTEBOOKS = "notebooks";
const STORE_DOCS = "docs";
const STORE_ASSETS = "assets";
const STORE_META = "meta";
const DOC_INDEX_NOTEBOOK = "notebook";
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_LENGTH = 200000;

export interface IOfflineDoc {
    id: string;
    notebook: string;
    generation: string;
    title: string;
    order: number;
    html: string;
    text: string;
    updatedAt: number;
    sourceUpdated?: string;
}

export interface IOfflineNotebook {
    id: string;
    name: string;
    icon: string;
    generation: string;
    cachedAt: number;
    docCount: number;
    bytes: number;
}

interface IOfflineLabels {
    [key: string]: string | number;
}

let databasePromise: Promise<IDBDatabase>;

const transactionDone = (transaction: IDBTransaction) => new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
});

const openDatabase = () => {
    if (databasePromise) {
        return databasePromise;
    }
    databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NOTEBOOKS)) {
                db.createObjectStore(STORE_NOTEBOOKS, {keyPath: "id"});
            }
            if (!db.objectStoreNames.contains(STORE_DOCS)) {
                const docs = db.createObjectStore(STORE_DOCS, {keyPath: "id"});
                docs.createIndex(DOC_INDEX_NOTEBOOK, "notebook", {unique: false});
            }
            if (!db.objectStoreNames.contains(STORE_ASSETS)) {
                db.createObjectStore(STORE_ASSETS, {keyPath: "key"});
            }
            if (!db.objectStoreNames.contains(STORE_META)) {
                db.createObjectStore(STORE_META, {keyPath: "key"});
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    return databasePromise;
};

export const isOfflineCacheSupported = () => {
    if (!isBrowser() || isInMobileApp()) {
        return false;
    }
    return typeof indexedDB !== "undefined" && "serviceWorker" in navigator && "caches" in window;
};

export const openOfflineReader = () => {
    const url = `${location.origin}${Constants.OFFLINE_READER_PATH}`;
    const opened = window.open(url, "_blank");
    if (!opened) {
        location.href = url;
    }
};

const sanitizeExportedContent = (content: string, docId: string) => {
    const template = document.createElement("template");
    template.innerHTML = content;
    template.content.querySelectorAll("script, iframe, object, embed, video, audio, source, link, meta").forEach((element) => {
        element.remove();
    });
    // 导出结果以文档标题作为第一个标题块，阅读页左栏已经显示标题，正文中去掉这份重复内容。
    template.content.querySelectorAll("[data-node-id]").forEach((element) => {
        if (element.getAttribute("data-node-id") === docId && element.getAttribute("data-type") === "NodeHeading") {
            element.remove();
        }
    });
    template.content.querySelectorAll('a[href^="pdf-outline://"]').forEach((element) => element.remove());
    template.content.querySelectorAll("*").forEach((element) => {
        Array.from(element.attributes).forEach((attribute) => {
            if (attribute.name.toLowerCase().startsWith("on")) {
                element.removeAttribute(attribute.name);
            }
        });
    });
    return template;
};

const blobToDataURL = (blob: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
});

const inlineExportedImages = async (root: DocumentFragment, signal: AbortSignal, budget: {bytes: number}) => {
    const images = Array.from(root.querySelectorAll("img[src]"));
    for (const image of images) {
        if (signal.aborted || budget.bytes <= 0) {
            return;
        }
        const src = image.getAttribute("src");
        if (!src || src.startsWith("data:")) {
            continue;
        }
        let url: URL;
        try {
            url = new URL(src, location.origin + "/");
        } catch {
            continue;
        }
        if (url.origin !== location.origin ||
            (!url.pathname.startsWith("/assets/") && !url.pathname.startsWith("/emojis/"))) {
            continue;
        }
        try {
            const response = await fetch(url.href, {cache: "no-store", credentials: "same-origin", signal});
            if (!response.ok) {
                continue;
            }
            const blob = await response.blob();
            if (blob.size > MAX_IMAGE_BYTES || blob.size > budget.bytes) {
                continue;
            }
            const dataURL = await blobToDataURL(blob);
            image.setAttribute("src", dataURL);
            image.removeAttribute("srcset");
            budget.bytes -= blob.size;
        } catch {
            // 单张图片读取失败时保留原地址，不阻断整篇缓存。
        }
    }
};

const extractPlainText = (root: DocumentFragment) => {
    root.querySelectorAll("style, script").forEach((element) => element.remove());
    return (root.textContent || "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_LENGTH);
};

const fetchText = async (url: string, signal: AbortSignal) => {
    const response = await fetch(url, {cache: "no-store", credentials: "same-origin", signal});
    if (!response.ok) {
        throw new Error(`${response.status} ${url}`);
    }
    return response.text();
};

const getOfflineLabels = (): IOfflineLabels => ({
    title: window.siyuan.languages.offlineReader,
    search: window.siyuan.languages.search,
    empty: window.siyuan.languages.offlineReaderEmpty,
    emptyTip: window.siyuan.languages.offlineReaderEmptyTip,
    cachedAt: window.siyuan.languages.offlineReaderCachedAt,
    docs: window.siyuan.languages.offlineReaderDocs,
    back: window.siyuan.languages.offlineReaderBack,
    onlineRequired: window.siyuan.languages.offlineReaderOnlineRequired,
    clearAll: window.siyuan.languages.offlineReaderClearAll,
    clearNotebook: window.siyuan.languages.offlineReaderClear,
    clearAllConfirm: window.siyuan.languages.offlineReaderClearAllConfirm,
    clearNotebookConfirm: window.siyuan.languages.offlineReaderClearConfirm,
    cancel: window.siyuan.languages.cancel,
    confirm: window.siyuan.languages.confirm,
    loading: window.siyuan.languages.loading,
    selectDoc: window.siyuan.languages.offlineReaderSelectDoc,
    failed: window.siyuan.languages.offlineReaderFailed,
});

const collectNotebookAssets = async (signal: AbortSignal) => {
    const assets: {key: string, content: string}[] = [];
    try {
        assets.push({key: "baseCss", content: await fetchText("/stage/build/export/base.css", signal)});
    } catch {
        assets.push({key: "baseCss", content: ""});
    }
    const themes = new Set([window.siyuan.config.appearance.themeLight, window.siyuan.config.appearance.themeDark]);
    for (const theme of themes) {
        if (!theme) {
            continue;
        }
        try {
            assets.push({key: `themeCss:${theme}`, content: await fetchText(`/appearance/themes/${encodeURIComponent(theme)}/theme.css`, signal)});
        } catch {
            // 主题样式缺失时阅读页仍可使用基础样式。
        }
    }
    try {
        assets.push({key: "inlineCss", content: await setInlineStyle(false, "/", "")});
    } catch {
        assets.push({key: "inlineCss", content: ""});
    }
    assets.push({key: "appearance", content: JSON.stringify({
        mode: window.siyuan.config.appearance.mode,
        themeLight: window.siyuan.config.appearance.themeLight,
        themeDark: window.siyuan.config.appearance.themeDark,
        lang: window.siyuan.config.appearance.lang,
    })});
    return assets;
};

const writeNotebookCache = async (notebook: IOfflineNotebook, docs: IOfflineDoc[],
                                 assets: {key: string, content: string}[], labels: IOfflineLabels) => {
    const db = await openDatabase();
    const transaction = db.transaction([STORE_NOTEBOOKS, STORE_DOCS, STORE_ASSETS, STORE_META], "readwrite");
    const docsStore = transaction.objectStore(STORE_DOCS);
    docs.forEach((doc) => docsStore.put(doc));
    transaction.objectStore(STORE_NOTEBOOKS).put(notebook);
    const assetsStore = transaction.objectStore(STORE_ASSETS);
    assets.forEach((asset) => assetsStore.put(asset));
    transaction.objectStore(STORE_META).put({key: "labels", value: labels});
    await transactionDone(transaction);

    // 旧代数据不再被阅读页查询，写入成功后再清理，避免更新中断丢失上一份缓存。
    const cleanup = db.transaction(STORE_DOCS, "readwrite");
    const index = cleanup.objectStore(STORE_DOCS).index(DOC_INDEX_NOTEBOOK);
    const cursorRequest = index.openCursor(IDBKeyRange.only(notebook.id));
    cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
            return;
        }
        if ((cursor.value as IOfflineDoc).generation !== notebook.generation) {
            cursor.delete();
        }
        cursor.continue();
    };
    await transactionDone(cleanup);
};

const exportDocSnapshot = async (id: string, titleFallback: string, notebookId: string, generation: string,
                                  order: number, sourceUpdated: string, signal: AbortSignal,
                                  imageBudget: {bytes: number}): Promise<IOfflineDoc> => {
    const response = await fetchSyncPost("/api/export/exportPreviewHTML", {
        id,
        pdf: false,
        keepFold: false,
        merge: false,
        keepJSEmbed: false,
    }, undefined, undefined, signal);
    if (response.code !== 0 || typeof response.data?.content !== "string") {
        throw new Error(response.msg || window.siyuan.languages.offlineReaderFailed);
    }
    const fragment = sanitizeExportedContent(response.data.content, id);
    await inlineExportedImages(fragment.content, signal, imageBudget);
    return {
        id,
        notebook: notebookId,
        generation,
        title: response.data.name || titleFallback || id,
        order,
        html: fragment.innerHTML,
        text: extractPlainText(fragment.content),
        updatedAt: Date.now(),
        sourceUpdated,
    };
};

const queryNotebookDocs = async (notebookId: string, signal: AbortSignal) => {
    const response = await fetchSyncPost("/api/query/sql", {
        stmt: `SELECT id, content, updated FROM blocks WHERE type = 'd' AND box = '${notebookId}' ORDER BY updated DESC`,
    }, undefined, undefined, signal);
    if (response.code !== 0) {
        throw new Error(response.msg || window.siyuan.languages.offlineReaderFailed);
    }
    const rawRows = Array.isArray(response.data) ?
        response.data as Array<{id?: unknown, content?: unknown, updated?: unknown}> : [];
    return rawRows
        .filter((row) => typeof row.id === "string" && row.id.length > 0)
        .map((row) => ({
            id: row.id as string,
            content: typeof row.content === "string" ? row.content : "",
            updated: typeof row.updated === "string" ? row.updated : "",
        }));
};

const readNotebookCache = async (notebookId: string) => {
    const db = await openDatabase();
    const transaction = db.transaction([STORE_NOTEBOOKS, STORE_DOCS, STORE_ASSETS], "readonly");
    const notebookPromise = new Promise<IOfflineNotebook | undefined>((resolve, reject) => {
        const request = transaction.objectStore(STORE_NOTEBOOKS).get(notebookId);
        request.onsuccess = () => resolve(request.result as IOfflineNotebook | undefined);
        request.onerror = () => reject(request.error);
    });
    const docsPromise = new Promise<IOfflineDoc[]>((resolve, reject) => {
        const result: IOfflineDoc[] = [];
        const request = transaction.objectStore(STORE_DOCS).index(DOC_INDEX_NOTEBOOK)
            .openCursor(IDBKeyRange.only(notebookId));
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                resolve(result);
                return;
            }
            result.push(cursor.value as IOfflineDoc);
            cursor.continue();
        };
        request.onerror = () => reject(request.error);
    });
    const assetsPromise = new Promise<{key: string, content: string}[]>((resolve, reject) => {
        const result: {key: string, content: string}[] = [];
        const request = transaction.objectStore(STORE_ASSETS).openCursor();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                resolve(result);
                return;
            }
            result.push(cursor.value as {key: string, content: string});
            cursor.continue();
        };
        request.onerror = () => reject(request.error);
    });
    const [notebook, docs, assets] = await Promise.all([notebookPromise, docsPromise, assetsPromise]);
    return {notebook, docs, assets};
};

const syncNotebookOffline = async (notebookId: string, notebookName: string, notebookIcon: string,
                                   signal: AbortSignal) => {
    if (!/^[0-9A-Za-z-]+$/.test(notebookId)) {
        return;
    }
    const rows = await queryNotebookDocs(notebookId, signal);
    if (rows.length === 0) {
        await clearNotebookOfflineCache(notebookId);
        return;
    }
    const cached = await readNotebookCache(notebookId);
    const cachedDocs = new Map(cached.docs.map((doc) => [doc.id, doc]));
    const generation = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const imageBudget = {bytes: MAX_INLINE_BYTES};
    const docs: IOfflineDoc[] = [];

    for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        const old = cachedDocs.get(row.id);
        if (old?.html && old.sourceUpdated === row.updated) {
            docs.push({...old, notebook: notebookId, generation, order: index});
            continue;
        }
        try {
            docs.push(await exportDocSnapshot(row.id, row.content, notebookId, generation, index,
                row.updated, signal, imageBudget));
        } catch {
            // 单篇更新失败时保留旧快照，下一次打开网页继续重试。
            if (old?.html) {
                docs.push({...old, notebook: notebookId, generation, order: index});
            }
        }
    }
    if (docs.length === 0) {
        return;
    }

    const assets = cached.assets.length > 0 ? cached.assets : await collectNotebookAssets(signal);
    const bytes = docs.reduce((total, doc) => total + (doc.html.length + doc.text.length) * 2, 0) +
        assets.reduce((total, asset) => total + asset.content.length * 2, 0);
    await writeNotebookCache({
        id: notebookId,
        name: notebookName,
        icon: notebookIcon,
        generation,
        cachedAt: Date.now(),
        docCount: docs.length,
        bytes,
    }, docs, assets, getOfflineLabels());
};

let autoCacheRunning = false;

export const scheduleOfflineAutoCache = () => {
    if (!isOfflineCacheSupported() || autoCacheRunning) {
        return;
    }
    autoCacheRunning = true;
    const run = async () => {
        try {
            if (!navigator.onLine) {
                return;
            }
            await navigator.storage?.persist?.();
            const controller = new AbortController();
            for (const notebook of window.siyuan.notebooks || []) {
                if (isEncryptedBox(notebook.id)) {
                    continue;
                }
                try {
                    await syncNotebookOffline(notebook.id, notebook.name, notebook.icon || "", controller.signal);
                } catch {
                    // 单个笔记本更新失败不影响其它笔记本，下一次打开网页继续重试。
                }
            }
        } finally {
            autoCacheRunning = false;
        }
    };
    setTimeout(() => {
        void run();
    }, 8000);
};

export const clearNotebookOfflineCache = async (notebookId: string) => {
    const db = await openDatabase();
    const transaction = db.transaction([STORE_NOTEBOOKS, STORE_DOCS], "readwrite");
    transaction.objectStore(STORE_NOTEBOOKS).delete(notebookId);
    const index = transaction.objectStore(STORE_DOCS).index(DOC_INDEX_NOTEBOOK);
    const cursorRequest = index.openCursor(IDBKeyRange.only(notebookId));
    cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
            return;
        }
        cursor.delete();
        cursor.continue();
    };
    await transactionDone(transaction);
};

export const formatOfflineBytes = (bytes: number) => {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};
