const assert = require("node:assert/strict");
const {readFileSync, existsSync} = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");

const source = readFileSync(path.join(__dirname, "../stage/service-worker.js"), "utf8");
const origin = "https://example.com";
const versionCache = "siyuan-test";
const appCache = "siyuan-offline-app-v1";
const dataCache = "siyuan-offline-data-v1";
const workspaceKey = "/.siyuan-offline/workspace";
const leaseKey = "/.siyuan-offline/lease";
const leaseHeader = "X-SiYuan-Offline-Lease";

const loadWorker = ({online = false, ready = true, lease = "lease", status = 200, layout = null,
                        shells = ["desktop", "mobile"]} = {}) => {
    const listeners = {};
    const cached = [];
    const warnings = [];
    const deleted = [];
    const messages = [];
    const stored = new Map();
    const key = (cache, resource) => cache + new URL(resource, origin).pathname;
    if (ready) {
        stored.set(key(dataCache, workspaceKey), Response.json({version: 1}, {headers: {[leaseHeader]: "lease"}}));
        stored.set(key(dataCache, leaseKey), new Response(lease));
        for (const name of shells) {
            stored.set(key(appCache, `/stage/build/${name}/`), new Response(`<html><body>${name}</body></html>`));
        }
        if (layout) stored.set(key(appCache, "/.siyuan-offline/layout"), new Response(layout));
    }
    let finishPending;
    const pending = new Promise(resolve => { finishPending = resolve; });
    vm.runInNewContext(source, {
        URL, Response, Headers, AbortController, setTimeout, clearTimeout,
        location: {href: `${origin}/service-worker.js?v=test`, origin},
        crypto: {randomUUID: () => "revoked"},
        indexedDB: {deleteDatabase: () => {}},
        fetch: async () => {
            if (!online) throw new TypeError("Offline");
            return new Response("Server", {status});
        },
        self: {
            navigator: {},
            skipWaiting() {},
            addEventListener(type, listener) { listeners[type] = listener; }
        },
        clients: {claim: async () => {}, matchAll: async () => [{postMessage: data => messages.push(data.type)}]},
        caches: {
            async open(name) {
                return {
                    async add(resource) {
                        if (resource === "/favicon.ico") throw new Error("HTTP 404");
                        await pending;
                        cached.push(resource);
                    },
                    async match(resource) { return stored.get(key(name, resource))?.clone(); },
                    async put(resource, response) { stored.set(key(name, resource), response); },
                    async delete(resource) { return stored.delete(key(name, resource)); },
                };
            },
            async match(resource, {cacheName}) { return stored.get(key(cacheName, resource))?.clone(); },
            async keys() { return [versionCache, appCache, dataCache, "siyuan-3.8.11", "siyuan-offline-shell-v1", "unrelated"]; },
            async delete(name) {
                deleted.push(name);
                Array.from(stored.keys()).filter(entry => entry.startsWith(name)).forEach(entry => stored.delete(entry));
                return true;
            }
        },
        console: {warn: (...args) => warnings.push(args)},
    });
    const navigate = (url, agent = "Chrome") => {
        let response;
        listeners.fetch({request: {method: "GET", destination: "document", url: origin + url,
            headers: new Headers({"User-Agent": agent})}, respondWith: promise => { response = promise; }});
        return response;
    };
    return {listeners, cached, warnings, deleted, messages, finishPending, navigate};
};

test("precache waits for every resource and preserves successes when one request fails", async () => {
    const {listeners, cached, warnings, finishPending} = loadWorker();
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
});

test("activation evicts old app resources and preserves the current offline workspace", async () => {
    const {listeners, deleted} = loadWorker();
    let activation;
    listeners.activate({waitUntil: promise => { activation = promise; }});
    await activation;
    assert.deepEqual(deleted, ["siyuan-3.8.11", "siyuan-offline-shell-v1"]);
});

test("offline root opens the matching original app and preserves URL parameters", async () => {
    const {navigate} = loadWorker();
    for (const [layout, agent] of [["desktop", "Chrome"], ["mobile", "Android Mobile"]]) {
        const response = await navigate("/?id=doc", agent);
        assert.equal(response.headers.get("Location"), `${origin}/stage/build/${layout}/?id=doc`);
        const shell = await navigate(`/stage/build/${layout}/?id=doc`, agent);
        assert.equal(shell.headers.get("Cache-Control"), "no-store");
        assert.equal(await shell.text(), `<html data-offline-reading="true"><body>${layout}</body></html>`);
    }
    assert.equal((await navigate("/stage/offline.html")).headers.get("Location"), origin + "/");
});

test("offline root keeps the last used layout after the device switches desktop mode", async () => {
    const mobileAgent = "Mozilla/5.0 (Linux; Android 15) Mobile";
    const preferred = loadWorker({layout: "desktop"});
    assert.equal((await preferred.navigate("/?id=doc", mobileAgent)).headers.get("Location"),
        `${origin}/stage/build/desktop/?id=doc`);
    const missing = loadWorker({layout: "desktop", shells: ["mobile"]});
    assert.equal((await missing.navigate("/", mobileAgent)).headers.get("Location"),
        `${origin}/stage/build/mobile/`);
    const mobile = loadWorker({layout: "mobile"});
    assert.equal((await mobile.navigate("/", "Chrome")).headers.get("Location"), `${origin}/stage/build/mobile/`);
    assert.match(await (await mobile.navigate("/stage/build/mobile/", "Chrome")).text(), /<body>mobile<\/body>/);
});

test("offline fallback requires an app shell and an active snapshot", async () => {
    for (const worker of [loadWorker({ready: false}), loadWorker({lease: "revoked"})]) {
        assert.equal((await worker.navigate("/stage/build/mobile/")).status, 503);
    }
    const proxyUnavailable = loadWorker({online: true, status: 502});
    assert.match(await (await proxyUnavailable.navigate("/stage/build/mobile/")).text(), /data-offline-reading/);
});

test("auth denial clears offline access while successful navigation uses the network", async () => {
    const online = loadWorker({online: true});
    assert.equal(await (await online.navigate("/stage/build/desktop/")).text(), "Server");
    assert.deepEqual(online.deleted, []);
    const denied = loadWorker({online: true, status: 401});
    assert.equal((await denied.navigate("/stage/build/desktop/")).status, 401);
    assert.deepEqual(denied.deleted, [appCache]);
    assert.deepEqual(denied.messages, ["offlineWorkspaceInvalidated"]);
});
