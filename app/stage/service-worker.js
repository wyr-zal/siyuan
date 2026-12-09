// REF https://github.com/MicrosoftEdge/Demos/blob/main/pwamp/sw.js

const CACHE_NAME = `siyuan-${new URL(location.href).searchParams.get("v")}`;
const SHELL_CACHE_NAME = "siyuan-offline-app-v1";
const DATA_CACHE_NAME = "siyuan-offline-data-v1";
const WORKSPACE_KEY = "/.siyuan-offline/workspace";
const LEASE_KEY = "/.siyuan-offline/lease";
const LEASE_HEADER = "X-SiYuan-Offline-Lease";
const INITIAL_CACHED_RESOURCES = [
    "/favicon.ico",
    "/stage/icon-large.png",
    "/stage/icon.png",
    "/appearance/fonts/JetBrainsMono-2.304/JetBrainsMono-Regular.woff2",
    "/stage/protyle/js/lute/lute.min.js",
    "/stage/protyle/js/protyle-html.js"
];
const STATIC_PREFIXES = ["/stage/", "/appearance/boot/", "/appearance/fonts/", "/appearance/emojis/",
    "/appearance/langs/", "/appearance/themes/", "/appearance/icons/"];
const KERNEL_UNAVAILABLE = [502, 503, 504];

const fetchWithTimeout = async (request, timeout) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
        return await fetch(request, {signal: controller.signal});
    } finally {
        clearTimeout(timer);
    }
};

self.addEventListener("install", event => {
    self.skipWaiting();
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        await Promise.all(INITIAL_CACHED_RESOURCES.map(async resource => {
            try {
                await cache.add(resource);
            } catch (error) {
                console.warn("预缓存资源失败：", resource, error);
            }
        }));
    })());
});

self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.filter(name => name === "siyuan-offline-shell-v1" ||
            (/^siyuan-\d/.test(name) && name !== CACHE_NAME)).map(name => caches.delete(name)));
        await clients.claim();
    })());
});

const notifyInvalidation = async () => {
    const windows = await clients.matchAll({type: "window", includeUncontrolled: true});
    windows.forEach(client => client.postMessage({type: "offlineWorkspaceInvalidated"}));
};

self.addEventListener("message", event => {
    if (event.data?.type === "offlineWorkspaceInvalidated") event.waitUntil(notifyInvalidation());
});

const clearOfflineAccess = async () => {
    const clear = async () => {
        const cache = await caches.open(DATA_CACHE_NAME);
        await cache.put(LEASE_KEY, new Response(crypto.randomUUID()));
        await Promise.all([cache.delete(WORKSPACE_KEY), caches.delete(SHELL_CACHE_NAME)]);
    };
    if (self.navigator.locks) await self.navigator.locks.request("siyuan-offline-workspace", clear);
    else await clear();
    indexedDB.deleteDatabase("siyuan-offline");
    await notifyInvalidation();
};

const respondWithOfflineApp = async (request, url) => {
    try {
        const response = await fetchWithTimeout(request, 5000);
        if (!KERNEL_UNAVAILABLE.includes(response.status)) {
            if ([401, 403].includes(response.status) ||
                (response.redirected && new URL(response.url).pathname === "/check-auth")) {
                await clearOfflineAccess().catch(() => {});
            }
            return response;
        }
    } catch {
        // 内核不可达时使用已经准备完成的原版网页入口。
    }
    const root = url.pathname === "/";
    const agent = request.headers.get("User-Agent") || "";
    const remembered = await caches.match("/.siyuan-offline/layout", {cacheName: SHELL_CACHE_NAME});
    // 手机版切换桌面模式后，重开时应沿用上次使用的入口。
    const preferred = remembered ? await remembered.text() :
        (/Android|iPhone|iPod|iPad|Pad|Mobile|HarmonyOS/i.test(agent) &&
        !(agent.includes("Android") && !agent.includes("Mobile")) ? "mobile" : "desktop");
    const entry = path => root ? `/stage/build/${path}/` : url.pathname.replace(/index\.html$/, "");
    let path = entry(preferred);
    let cached = await caches.match(new URL(path, url.origin).href, {cacheName: SHELL_CACHE_NAME});
    if (root && !cached && preferred === "desktop") {
        path = entry("mobile");
        cached = await caches.match(new URL(path, url.origin).href, {cacheName: SHELL_CACHE_NAME});
    } else if (root && !cached && preferred === "mobile") {
        path = entry("desktop");
        cached = await caches.match(new URL(path, url.origin).href, {cacheName: SHELL_CACHE_NAME});
    }
    const [workspace, lease] = await Promise.all([
        caches.match(WORKSPACE_KEY, {cacheName: DATA_CACHE_NAME}),
        caches.match(LEASE_KEY, {cacheName: DATA_CACHE_NAME}),
    ]);
    if (!cached || !workspace || workspace.headers.get(LEASE_HEADER) !== (lease ? await lease.text() : "")) {
        return new Response("Offline", {status: 503, headers: {"Content-Type": "text/plain; charset=utf-8"}});
    }
    if (root) return Response.redirect(new URL(path + url.search, url.origin).href);
    const headers = new Headers(cached.headers);
    headers.delete("Content-Length");
    headers.delete("Content-Encoding");
    headers.set("Cache-Control", "no-store");
    return new Response((await cached.text()).replace(/<html(?=[\s>])/i, '<html data-offline-reading="true"'), {headers});
};

self.addEventListener("fetch", event => {
    const request = event.request;
    if (request.method !== "GET") return;
    const url = new URL(request.url);
    const local = url.origin === location.origin;
    if (!local && url.origin !== "https://assets.b3logfile.com") return;

    const appEntry = local && (url.pathname === "/" || /^\/stage\/build\/(desktop|mobile)\/(?:index\.html)?$/.test(url.pathname));
    if (request.mode === "navigate" || request.destination === "document") {
        if (appEntry) {
            event.respondWith(respondWithOfflineApp(request, url));
        } else if (local && url.pathname === "/stage/offline.html") {
            event.respondWith(Response.redirect(new URL("/", url.origin).href));
        } else if (local && url.pathname === "/check-auth") {
            event.respondWith((async () => {
                const response = await fetch(request);
                if (response.ok || response.status === 401) await clearOfflineAccess().catch(() => {});
                return response;
            })());
        }
        return;
    }

    if (appEntry) return;
    if (local && (url.pathname === "/api/system/getBootAppearance" || url.pathname.startsWith("/boot-appearance-assets/"))) {
        event.respondWith(fetch(request, {cache: "no-store"}));
        return;
    }
    if (local && url.pathname !== "/favicon.ico" && !STATIC_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) return;

    event.respondWith((async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(request);
        const networkFirst = local && url.pathname.startsWith("/appearance/langs/");
        if (cached && cached.type !== "opaque" && !networkFirst) return cached;
        try {
            const response = await fetch(request, networkFirst ? {cache: "no-store"} : undefined);
            if (cached && networkFirst && KERNEL_UNAVAILABLE.includes(response.status)) return cached;
            if (response.ok && !response.redirected && response.status !== 206) {
                await cache.put(request, response.clone()).catch(() => {});
            }
            return response;
        } catch (error) {
            if (cached && cached.type !== "opaque") return cached;
            throw error;
        }
    })());
});
