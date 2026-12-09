import * as assert from "node:assert/strict";
import {test} from "node:test";
import {loadModule} from "../testSupport/loadModule";

const loadCache = () => loadModule<typeof import("./offlineCache")>("src/util/offlineCache.ts", {
    require: (name: string) => ({
        "../constants": {Constants: {OFFLINE_READER_PATH: "/stage/offline.html"}},
        "./fetch": {fetchSyncPost: async () => ({})},
        "./assets": {setInlineStyle: async () => ""},
        "./functions": {isBrowser: () => true},
        "../protyle/util/compatibility": {isInMobileApp: () => false},
        "./pathName": {isEncryptedBox: () => false},
        "../dialog/message": {showMessage: () => {}},
        "../dialog/progress": {progressLoading: () => {}, updateProgressContent: () => {}},
    })[name],
});

test("offline cache formats byte counts for the completion message", () => {
    const {formatOfflineBytes} = loadCache();
    assert.equal(formatOfflineBytes(512), "512 B");
    assert.equal(formatOfflineBytes(1536), "1.5 KB");
    assert.equal(formatOfflineBytes(2 * 1024 * 1024), "2.0 MB");
});
