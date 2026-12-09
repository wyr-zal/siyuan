import * as assert from "node:assert/strict";
import {test} from "node:test";
import {loadModule} from "../testSupport/loadModule";

const loadCache = () => loadModule<typeof import("./offlineCache")>("src/util/offlineCache.ts", {
    require: (name: string) => ({
        "../constants": {Constants: {}},
        "./fetch": {fetchSyncPost: async () => ({})},
        "./offlineRead": {},
        "./offlineWorkspace": {},
        "./kernelFault": {},
        "../dialog/message": {showMessage: () => {}},
    })[name],
});

test("offline cache formats byte counts for the completion message", () => {
    const {formatOfflineBytes} = loadCache();
    assert.equal(formatOfflineBytes(512), "512 B");
    assert.equal(formatOfflineBytes(1536), "1.5 KB");
    assert.equal(formatOfflineBytes(2 * 1024 * 1024), "2.0 MB");
});

test("offline bootstrap retains reading preferences and drops account and service credentials", () => {
    const {projectOfflineConfig} = loadCache();
    const online = {
        appearance: {lang: "zh-CN", themeJS: true}, accessAuthCode: "secret", cookieKey: "secret",
        api: {token: "secret"}, ai: {}, notebookCrypto: {}, oidc: {clientSecret: "secret"},
        repo: {key: "secret"}, system: {homeDir: "private", appDir: "private"},
        sync: {enabled: true, s3: {}, webdav: {}, local: {}, lan: {}},
        snippet: {enabledCSS: true, enabledJS: true},
    } as unknown as Parameters<typeof projectOfflineConfig>[0];
    const conf = projectOfflineConfig(online);
    assert.equal(conf.appearance.lang, "zh-CN");
    assert.equal(conf.appearance.themeJS, false);
    assert.equal(conf.readonly, true);
    assert.equal(conf.sync.enabled, false);
    assert.equal(conf.sync.webdav, null);
    assert.equal(conf.snippet.enabledJS, false);
    assert.doesNotMatch(JSON.stringify(conf), /secret|private|"ai"|notebookCrypto|cookieKey/);
});
