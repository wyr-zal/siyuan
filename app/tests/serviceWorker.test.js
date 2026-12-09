const assert = require("node:assert/strict");
const {readFileSync, existsSync} = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");

const source = readFileSync(path.join(__dirname, "../stage/service-worker.js"), "utf8");
const CACHE_NAME = "siyuan-test";
const SHELL_CACHE_NAME = "siyuan-offline-shell-v1";
const OFFLINE_PAGE = "/stage/offline.html";

const loadWorker = (overrides = {}) => {
    const listeners = {};
    const cached = [];
    const shellCached = [];
    const warnings = [];
    const deleted = [];
    let finishPending;
    const pending = new Promise(resolve => {
        finishPending = resolve;
    });
    const context = {
        URL,
        location: {href: "https://example.com/service-worker.js?v=test", origin: "https://example.com"},
        self: {
            skipWaiting() {},
            addEventListener(type, listener) {
                listeners[type] = listener;
            }
        },
        clients: {claim: async () => {}},
        caches: {
            async open(name) {
                if (name === SHELL_CACHE_NAME) {
                    return {
                        async add(resource) {
                            shellCached.push(resource);
                        },
                        async match() {
                            return new Response("offline-reader");
                        }
                    };
                }
                return {
                    async add(resource) {
                        if (resource === "/favicon.ico") {
                            throw new Error("HTTP 404");
                        }
                        await pending;
                        cached.push(resource);
                    },
                    async match() {
                        return undefined;
                    },
                    async put() {}
                };
            },
            async keys() {
                return [CACHE_NAME, SHELL_CACHE_NAME, "old-cache"];
            },
            async delete(name) {
                deleted.push(name);
                return true;
            }
        },
        Response,
        AbortController,
        setTimeout,
        clearTimeout,
        console: {warn: (...args) => warnings.push(args)},
        ...overrides
    };
    vm.runInNewContext(source, context);
    return {listeners, cached, shellCached, warnings, deleted, finishPending};
};

test("precache waits for every resource and preserves successes when one request fails", async () => {
    const {listeners, cached, shellCached, warnings, finishPending} = loadWorker();
    let installation;
    listeners.install({waitUntil: promise => { installation = promise; }});
    let completed = false;
    installation.then(() => { completed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false);
    finishPending();
    await installation;
    assert.equal(cached.length, 5);
    assert.ok(!cached.some(resource => resource.endsWith("loading-pure.svg")), "CSS loading indicators need no image precache");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][1], "/favicon.ico");
    const font = cached.find(resource => resource.endsWith(".woff2"));
    assert.ok(font);
    assert.ok(existsSync(path.join(__dirname, "..", font)));
    assert.deepEqual(shellCached, [OFFLINE_PAGE]);
});

test("activate removes stale caches but keeps the offline shell", async () => {
    const {listeners, deleted} = loadWorker();
    let activation;
    listeners.activate({waitUntil: promise => { activation = promise; }});
    await activation;
    assert.deepEqual(deleted, ["old-cache"]);
});

test("document navigation falls back to the cached offline reader when the kernel is unreachable", async () => {
    const {listeners, shellCached} = loadWorker({
        fetch: async () => {
            throw new Error("offline");
        }
    });
    let responsePromise;
    listeners.fetch({
        request: {method: "GET", destination: "document", url: "https://example.com/"},
        respondWith(promise) {
            responsePromise = promise;
        }
    });
    const response = await responsePromise;
    assert.equal(await response.text(), "offline-reader");
    assert.deepEqual(shellCached, []);

    let cachedPromise;
    listeners.fetch({
        request: {method: "GET", destination: "document", url: `https://example.com${OFFLINE_PAGE}`},
        respondWith(promise) {
            cachedPromise = promise;
        }
    });
    assert.equal(await (await cachedPromise).text(), "offline-reader");
});
