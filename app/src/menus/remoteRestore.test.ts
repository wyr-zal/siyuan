import * as assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {ModuleKind, ScriptTarget, transpileModule} from "typescript";

const compiled = transpileModule(readFileSync("src/menus/remoteRestore.ts", "utf8"), {
    compilerOptions: {module: ModuleKind.CommonJS, target: ScriptTarget.ES2021},
}).outputText;

class Control {
    value = "";
    disabled = false;
    textContent = "";
    hidden = false;
    classList = {
        add: (name: string) => {
            if (name === "fn__none") this.hidden = true;
        },
        remove: (name: string) => {
            if (name === "fn__none") this.hidden = false;
        },
    };
    listeners = new Map<string, () => void>();
    addEventListener(event: string, handler: () => void) {
        this.listeners.set(event, handler);
    }
    dispatch(event: string) {
        this.listeners.get(event)?.();
    }
}

const setup = (options: {
    encrypted?: string[], conflicts?: string[], prepareCode?: number, commitCode?: number,
    prepareWait?: Promise<void>, commitWait?: Promise<void>, skip?: string[],
} = {}) => {
    const encrypted = options.encrypted || [];
    const conflicts = options.conflicts || [];
    const requests: Array<{url: string, data: {id?: string, url?: string, token?: string, mode?: string, password?: string}}> = [];
    const dialogs: MockDialog[] = [];
    const messages: unknown[] = [];
    const intervals: Array<() => void> = [];
    class MockDialog {
        controls = new Map<string, Control>();
        destroyed = false;
        element = {
            querySelector: (selector: string) => this.controls.get(selector),
        };
        constructor(public dialogOptions: {content: string, width: string,
            destroyCallback?: () => void, beforeClose?: () => boolean}) {
            for (const name of ["url", "token", "status", "prepare", "cancel", "password", "password-label", "restore", "confirm"]) {
                this.controls.set(`[data-type="${name}"]`, new Control());
            }
            dialogs.push(this);
        }
        destroy() {
            if (!this.destroyed && this.dialogOptions.beforeClose?.() !== false) {
                this.destroyed = true;
                this.dialogOptions.destroyCallback?.();
            }
        }
        bindInput() {}
        focusWhenReady() {}
        control(name: string) {
            return this.controls.get(`[data-type="${name}"]`);
        }
    }
    const exports = {} as {openRemoteRestore: () => void};
    const dependencies = {
        AdaptiveDialog: MockDialog,
        escapeHtml: (value: string) => value.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
        isMobile: () => true,
        showMessage: (...args: unknown[]) => messages.push(args),
        fetchSyncPost: async (url: string, data: {id?: string, url?: string, token?: string, mode?: string, password?: string}) => {
            requests.push({url, data});
            if (url.endsWith("prepareDataRestore")) {
                await options.prepareWait;
                return {code: options.prepareCode || 0, data: {id: "plan-id", encrypted, conflicts}};
            }
            if (url.endsWith("commitDataImport")) {
                await options.commitWait;
                return {code: options.commitCode || 0, data: {skipped: options.skip || []}};
            }
            if (url.endsWith("getDataRestoreStatus")) {
                return {code: 0, data: {phase: "downloading", current: 5, total: 10, skipped: [] as string[]}};
            }
            return {code: 0};
        },
    };
    runInNewContext(compiled, {
        exports, require: () => dependencies,
        window: {
            setInterval: (handler: () => void) => intervals.push(handler),
            clearInterval: () => {},
            siyuan: {languages: {
                remoteRestore: "Restore from server", remoteRestoreTip: "Overwrite local data",
                remoteRestoreServer: "Server address", remoteRestoreToken: "Access token",
                remoteRestoreStart: "Restore", remoteRestorePreparing: "Preparing",
                remoteRestoreDownloading: "Downloading", remoteRestoreConfirm: "Confirm overwrite",
                remoteRestoreDone: "Restored", remoteRestoreKept: "Kept notebooks",
                dataImportConflicts: "Conflicts", dataImportMasterPassword: "Master password",
                dataImportPasswordTip: "Verify encrypted notebooks", cancel: "Cancel", confirm: "Confirm",
            }},
        },
    });
    return {exports, requests, dialogs, messages, intervals};
};

const fill = (dialog: {control: (name: string) => Control}, url: string, token = "") => {
    dialog.control("url").value = url;
    dialog.control("token").value = token;
    dialog.control("url").dispatch("input");
};

// 点击处理函数返回 void，等一个宏任务让预检与提交链路跑完。
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("server restore requires an address before preparing", async () => {
    const state = setup();
    state.exports.openRemoteRestore();
    const dialog = state.dialogs[0];
    assert.equal(dialog.dialogOptions.width, "92vw");
    assert.equal(dialog.control("prepare").disabled, true);
    fill(dialog, "  ");
    assert.equal(dialog.control("prepare").disabled, true);
    dialog.control("prepare").dispatch("click");
    await flush();
    assert.equal(state.requests.length, 0);
});

test("server restore polls progress and passes a trimmed address and token", async () => {
    const state = setup({conflicts: ["notebook"]});
    state.exports.openRemoteRestore();
    const dialog = state.dialogs[0];
    fill(dialog, " https://example.com ", " token ");
    assert.equal(dialog.control("prepare").disabled, false);
    dialog.control("prepare").dispatch("click");
    await flush();
    const prepare = state.requests.find((item) => item.url.endsWith("prepareDataRestore"));
    assert.deepEqual(plain(prepare.data), {url: "https://example.com", token: "token"});
    assert.equal(state.intervals.length, 1);
    assert.equal(dialog.destroyed, true);
    assert.equal(state.dialogs.length, 2);
    assert.match(state.dialogs[1].dialogOptions.content, /data-import__password fn__none/);
    assert.match(state.dialogs[1].dialogOptions.content, /notebook/);
    state.intervals[0]();
    await flush();
    assert.equal(dialog.control("status").textContent, "Downloading 50%");
});

test("server restore omits an empty token", async () => {
    const state = setup();
    state.exports.openRemoteRestore();
    const dialog = state.dialogs[0];
    fill(dialog, "https://example.com");
    dialog.control("prepare").dispatch("click");
    await flush();
    const prepare = state.requests.find((item) => item.url.endsWith("prepareDataRestore"));
    assert.equal(Object.hasOwn(prepare.data, "token"), false);
});

test("server restore requires the master password for encrypted notebooks", async () => {
    const state = setup({encrypted: ["box"], conflicts: ["box"]});
    state.exports.openRemoteRestore();
    fill(state.dialogs[0], "https://example.com");
    state.dialogs[0].control("prepare").dispatch("click");
    await flush();
    const confirm = state.dialogs[1];
    assert.doesNotMatch(confirm.dialogOptions.content, /data-import__password fn__none/);
    assert.equal(confirm.control("restore").disabled, true);
    confirm.control("password").value = " secret ";
    confirm.control("password").dispatch("input");
    confirm.control("restore").dispatch("click");
    await flush();
    const commit = state.requests.find((item) => item.url.endsWith("commitDataImport"));
    assert.deepEqual(plain(commit.data), {id: "plan-id", mode: "mirror", password: "secret"});
});

test("server restore keeps local notebooks visible before reloading the interface", async () => {
    const state = setup({skip: ["<local>"]});
    state.exports.openRemoteRestore();
    fill(state.dialogs[0], "https://example.com");
    state.dialogs[0].control("prepare").dispatch("click");
    await flush();
    state.dialogs[1].control("restore").dispatch("click");
    await flush();
    const commit = state.requests.find((item) => item.url.endsWith("commitDataImport"));
    assert.deepEqual(plain(commit.data), {id: "plan-id", mode: "mirror"});
    assert.equal(state.dialogs.length, 3);
    assert.match(state.dialogs[2].dialogOptions.content, /Kept notebooks.*&lt;local&gt;/);
    assert.equal(state.requests.some((item) => item.url.endsWith("reloadUI")), false);
    state.dialogs[2].control("confirm").dispatch("click");
    assert.equal(state.requests.some((item) => item.url.endsWith("reloadUI")), true);
    assert.equal(state.requests.some((item) => item.url.endsWith("cancelDataImport")), false);
});

test("closing the confirmation cancels the prepared plan but a started commit is kept", async () => {
    const state = setup();
    state.exports.openRemoteRestore();
    fill(state.dialogs[0], "https://example.com");
    state.dialogs[0].control("prepare").dispatch("click");
    await flush();
    state.dialogs[1].control("cancel").dispatch("click");
    assert.equal(state.requests.filter((item) => item.url.endsWith("cancelDataImport")).length, 1);
    assert.equal(state.requests.some((item) => item.url.endsWith("commitDataImport")), false);

    let finish: () => void;
    const wait = new Promise<void>((resolve) => finish = resolve);
    const pending = setup({commitWait: wait});
    pending.exports.openRemoteRestore();
    fill(pending.dialogs[0], "https://example.com");
    pending.dialogs[0].control("prepare").dispatch("click");
    await flush();
    pending.dialogs[1].control("restore").dispatch("click");
    assert.equal(pending.dialogs[1].control("cancel").disabled, true);
    pending.dialogs[1].destroy();
    assert.equal(pending.dialogs[1].destroyed, false);
    finish();
    await flush();
    assert.equal(pending.requests.some((item) => item.url.endsWith("cancelDataImport")), false);
    assert.equal(pending.dialogs.length, 3);
});

test("closing the address panel during download cancels the prepared plan", async () => {
    let finish: () => void;
    const wait = new Promise<void>((resolve) => finish = resolve);
    const state = setup({prepareWait: wait});
    state.exports.openRemoteRestore();
    fill(state.dialogs[0], "https://example.com");
    state.dialogs[0].control("prepare").dispatch("click");
    await flush();
    state.dialogs[0].destroy();
    assert.equal(state.dialogs[0].destroyed, true);
    finish();
    await flush();
    assert.equal(state.requests.filter((item) => item.url.endsWith("cancelDataImport")).length, 1);
    assert.equal(state.dialogs.length, 1);
});

test("failed server analysis reports the error and stays open", async () => {
    const state = setup({prepareCode: -1});
    state.exports.openRemoteRestore();
    const dialog = state.dialogs[0];
    fill(dialog, "https://example.com");
    dialog.control("prepare").dispatch("click");
    await flush();
    assert.equal(dialog.destroyed, false);
    assert.equal(dialog.control("status").hidden, true);
    assert.equal(state.messages.length, 1);
    assert.equal(state.dialogs.length, 1);
});
