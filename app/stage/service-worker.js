// REF https://github.com/MicrosoftEdge/Demos/blob/main/pwamp/sw.js

const CACHE_NAME = `siyuan-${new URL(location.href).searchParams.get("v")}`;
const SHELL_CACHE_NAME = "siyuan-offline-shell-v1";
const OFFLINE_PAGE = "/stage/offline.html";
const NAVIGATION_TIMEOUT = 5000;
const INITIAL_CACHED_RESOURCES = [
    "/favicon.ico",
    "/stage/icon-large.png",
    "/stage/icon.png",
    "/appearance/fonts/JetBrainsMono-2.304/JetBrainsMono-Regular.woff2",
    "/stage/protyle/js/lute/lute.min.js",
    "/stage/protyle/js/protyle-html.js"
];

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
        // 分别缓存启动资源，单个请求失败时保留其他资源，并记录失败地址。
        await Promise.all(INITIAL_CACHED_RESOURCES.map(async resource => {
            try {
                await cache.add(resource);
            } catch (error) {
                console.warn("预缓存资源失败：", resource, error);
            }
        }));
        try {
            const shell = await caches.open(SHELL_CACHE_NAME);
            await shell.add(OFFLINE_PAGE);
        } catch (error) {
            console.warn("预缓存离线阅读页失败：", OFFLINE_PAGE, error);
        }
    })());
});

self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.map(async name => {
            if (name !== CACHE_NAME && name !== SHELL_CACHE_NAME) {
                await caches.delete(name);
            }
        }));
        await clients.claim();
    })());
});

self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);

    // Don't care about other-origin URLs.
    if (url.origin !== location.origin &&
        url.origin !== "https://assets.b3logfile.com"
    ) {
        return;
    }

    // Don't care about anything else than GET.
    if (event.request.method !== "GET") {
        return;
    }

    // 顶层页面导航优先请求内核；网络不可用时回退到已缓存的离线阅读页。
    if (event.request.destination === "document") {
        event.respondWith((async () => {
            if (url.origin === location.origin && url.pathname === OFFLINE_PAGE) {
                const shell = await caches.open(SHELL_CACHE_NAME);
                const cached = await shell.match(OFFLINE_PAGE);
                if (cached) {
                    return cached;
                }
            }
            try {
                return await fetchWithTimeout(event.request, NAVIGATION_TIMEOUT);
            } catch {
                const shell = await caches.open(SHELL_CACHE_NAME);
                const cached = await shell.match(OFFLINE_PAGE);
                if (cached) {
                    return cached;
                }
                return new Response("Offline", {
                    status: 503,
                    headers: {"Content-Type": "text/plain; charset=utf-8"},
                });
            }
        })());
        return;
    }

    // 启动页外观的选择和资源由内核校验，始终请求当前版本，避免切换或更新后命中旧缓存。
    if (url.origin === location.origin &&
        (url.pathname === "/api/system/getBootAppearance" ||
            url.pathname.startsWith("/boot-appearance-assets/"))) {
        event.respondWith(fetch(event.request, {cache: "no-store"}));
        return;
    }

    // Don't care about other requests.
    if (!url.pathname.startsWith("/stage/") &&
        !url.pathname.startsWith("/appearance/boot/") &&
        !url.pathname.startsWith("/appearance/fonts/") &&
        !url.pathname.startsWith("/appearance/emojis/") &&
        !url.pathname.startsWith("/appearance/langs/") &&
        !url.href.startsWith("https://assets.b3logfile.com/") &&
        url.pathname !== "/favicon.ico"
    ) {
        return;
    }

    if (url.origin === location.origin && url.pathname.startsWith("/appearance/langs/")) {
        event.respondWith(fetch(event.request, {cache: "no-store"}));
        return;
    }

    // On fetch, go to the cache first, and then network.
    event.respondWith((async () => {
        const cache = await caches.open(CACHE_NAME);
        const cachedResponse = await cache.match(event.request);
        if (cachedResponse && cachedResponse.type !== "opaque") {
            return cachedResponse;
        } else {
            const fetchResponse = await fetch(event.request);
            cache.put(event.request, fetchResponse.clone());
            return fetchResponse;
        }
    })());
});
