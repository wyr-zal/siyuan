import * as assert from "node:assert/strict";
import {test} from "node:test";
import {loadModule} from "../testSupport/loadModule";

const origin = "https://notes.example";
const file = {id: "doc", path: "/doc.sy", effectiveSortMode: 0, name: "Document.sy"};
const doc = {blocks: ["paragraph"], file, data: {box: "notes", rootID: "doc", path: file.path, content: "cached正文"}};
const fixture = (cold = false) => {
    const state = {offline: cold, networkStatus: 200, requests: 0, invalidations: 0};
    const redirects: string[] = [];
    const reloaded: string[] = [];
    const window = {siyuan: {isReady: false, config: {readonly: false}}};
    const api = loadModule<typeof import("./offlineRead")>("src/util/offlineRead.ts", {
        window, URL, Request, Response, caches: {},
        navigator: {serviceWorker: {}},
        location: {origin, href: origin + "/stage/build/desktop/", replace: (url: string) => redirects.push(url)},
        document: {baseURI: origin, documentElement: {
            hasAttribute: () => state.offline,
            setAttribute: () => { state.offline = true; },
            removeAttribute: () => { state.offline = false; },
        }},
        fetch: async () => {
            state.requests++;
            return Response.json({code: 0, data: {conf: {readonly: false}}}, {status: state.networkStatus});
        },
        require: (name: string) => ({
            "./functions": {isBrowser: () => true},
            "./fetchTimeout": {withFetchTimeout: (request: () => unknown) => request()},
            "./offlineWorkspace": {
                invalidateOfflineWorkspace: async () => { state.invalidations++; },
                readOfflineWorkspace: async () => ({startedAt: 42, boxes: {notes: {
                    lists: {"/": {files: [file], effectiveSortMode: 0}}, docs: {doc},
                }}}),
            },
            "../layout/getAll": {getAllEditor: () => [{protyle: {block: {rootID: "doc"}, wysiwyg: {},
                element: {getClientRects: () => [1]}}}]},
            "../protyle/util/reload": {reloadProtyle: (protyle: {block: {rootID: string}}) => { reloaded.push(protyle.block.rootID); }},
            "../protyle/util/onGet": {setReadonlyByConfig: () => {}},
            "./kernelFault": {clearBrowserOfflineNotice: () => {}, showBrowserOfflineNotice: () => {}},
            "../config/setting/sync": {refreshSettingConfig: () => Promise.resolve()},
        })[name],
    });
    const request = (path: string, input = {}) => api.fetchOfflineAware(path, {method: "POST", body: JSON.stringify(input)});
    return {api, window, state, request, redirects, reloaded};
};

test("a normal web boot can request configuration before the application has populated it", async () => {
    const {request, state} = fixture();
    const response = await request("/api/system/getConf");
    assert.equal(response.status, 200);
    assert.equal(state.requests, 1);
    assert.equal(state.offline, false);
});

test("offline tree ranges use the cached revision and complete document reads do not signal an empty page", async () => {
    const {request, state} = fixture(true);
    const args = {notebook: "notes", parentID: "", offset: 0, limit: 32};
    const stale = await (await request("/api/filetree/listDocTreeRange", {...args, revision: "online"})).json();
    assert.equal(stale.data.stale, true);
    assert.deepEqual(stale.data.files, []);
    const range = await (await request("/api/filetree/listDocTreeRange", {...args, revision: stale.data.revision})).json();
    assert.equal(range.data.files[0].id, "doc");
    const full = await (await request("/api/filetree/getDoc", {id: "paragraph", mode: 3})).json();
    assert.equal(full.data.id, "paragraph");
    assert.equal(full.data.rootID, "doc");
    assert.equal(full.data.eof, false);
    assert.equal((await (await request("/api/transactions")).json()).code, -1);
    assert.equal(state.requests, 0);
});

test("recovery reloads only documents read from cache and keeps other open editors", async () => {
    const {api, window, request, redirects, reloaded, state} = fixture();
    window.siyuan.isReady = true;
    state.networkStatus = 503;
    await request("/api/filetree/getDoc", {id: "doc"});
    assert.equal(state.offline, true);
    state.networkStatus = 200;
    await api.resumeOnlineReading();
    assert.deepEqual(reloaded, ["doc"]);
    assert.deepEqual(redirects, []);
});

test("recovery after a cold offline start reloads the application around the visible document", async () => {
    const {api, window, request, redirects} = fixture(true);
    await request("/api/filetree/getDoc", {id: "doc"});
    window.siyuan.isReady = true;
    await api.resumeOnlineReading();
    assert.deepEqual(redirects, [origin + "/stage/build/desktop/?id=doc"]);
});

test("a real authentication denial prevents future cache fallback in the same page", async () => {
    const {api, request, state} = fixture();
    state.networkStatus = 401;
    assert.equal((await request("/api/system/getConf")).status, 401);
    assert.equal(state.invalidations, 1);
    assert.equal(await api.enterOfflineReading(), false);
    assert.equal(state.offline, false);
});
