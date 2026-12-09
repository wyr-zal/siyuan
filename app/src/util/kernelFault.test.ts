import * as assert from "node:assert/strict";
import {test} from "node:test";
import {ScriptTarget} from "typescript";
import {compileModule, evaluateModule} from "../testSupport/loadModule";

const source = compileModule("src/util/kernelFault.ts", ScriptTarget.ES2021);

interface FakeButton {
    listeners: Record<string, () => void>;
    addEventListener(type: string, callback: () => void): void;
    click(): void;
}

interface FakeNotice {
    id: string;
    innerHTML: string;
    dataset: Record<string, string>;
    button: FakeButton;
    removed: boolean;
    setAttribute(name: string, value: string): void;
    querySelector(selector: string): FakeButton;
    remove(): void;
}

const fixture = (platform = "desktop", probe: () => Promise<boolean> = async () => false) => {
    const state = {quitting: false, probes: 0, opened: 0};
    const dialogs: {options: {disableClose: boolean, content: string}, element: {id: string}}[] = [];
    const notices = new Map<string, FakeNotice>();
    class Dialog {
        element = {id: "", setAttribute: () => {}, querySelectorAll: () => [{addEventListener: () => {}}]};
        constructor(public options: {disableClose: boolean, content: string}) { dialogs.push(this); }
    }
    const createButton = (): FakeButton => {
        const button: FakeButton = {
            listeners: {},
            addEventListener(type, callback) {
                button.listeners[type] = callback;
            },
            click() {
                button.listeners.click?.();
            },
        };
        return button;
    };
    const document = {
        querySelector: (selector: string) => selector === "#errorLog" ?
            dialogs.find(dialog => dialog.element.id === "errorLog")?.element || null : null,
        getElementById: (id: string) => notices.get(id) || null,
        createElement: (tag: string) => {
            assert.equal(tag, "div");
            const notice: FakeNotice = {
                id: "",
                innerHTML: "",
                dataset: {},
                button: createButton(),
                removed: false,
                setAttribute() {},
                querySelector: () => notice.button,
                remove() {
                    notice.removed = true;
                    notices.delete(notice.id);
                },
            };
            return notice;
        },
        body: {
            appendChild(element: FakeNotice) {
                notices.set(element.id, element);
            },
        },
    };
    const dependencies: Record<string, unknown> = {
        "../constants": {Constants: {SIYUAN_VERSION: "test", DIALOG_KERNELFAULT: "dialog-kernelfault"}},
        "../dialog/adaptiveDialog": {AdaptiveDialog: Dialog},
        "../dialog/processSystem": {isHostQuitStarted: () => state.quitting},
        "./functions": {isBrowser: () => platform === "browser", isMobile: () => platform === "mobile",
            isKernelInContainer: () => false},
        "../protyle/util/compatibility": {isInIOS: () => platform === "ios",
            isInMobileApp: () => platform === "mobile" || platform === "ios"},
        "./kernelConnection": {checkKernelConnection: () => { state.probes++; return probe(); }},
        "./offlineRead": {enterOfflineReading: async () => { state.opened++; return true; }},
    };
    const api = evaluateModule<typeof import("./kernelFault")>(source, {
        require: (name: string) => dependencies[name],
        document,
        navigator: {onLine: true},
        window: {siyuan: {isReady: true, languages: new Proxy({}, {get: (_target, key) => key})}},
    });
    return {api, state, dialogs, notices};
};

test("desktop faults require failed liveness confirmation and concurrent reports create one dialog", async () => {
    const alive = fixture("desktop", async () => true);
    await alive.api.kernelError();
    assert.equal(alive.dialogs.length, 0);
    const offline = fixture();
    await Promise.all([offline.api.kernelError(), offline.api.kernelError()]);
    assert.equal(offline.dialogs.length, 1);
    assert.equal(offline.dialogs[0].options.disableClose, true);
    assert.match(offline.dialogs[0].options.content, /kernelFault1/);
});

test("shutdown and obsolete socket diagnoses cannot open late fatal dialogs", async () => {
    let finish: (alive: boolean) => void;
    const {api, state, dialogs} = fixture("desktop", () => new Promise(resolve => finish = resolve));
    const checking = api.kernelError();
    state.quitting = true;
    finish(false);
    await checking;
    assert.equal(dialogs.length, 0);
    await api.kernelError();
    assert.equal(state.probes, 1);
    state.quitting = false;
    let obsolete = false;
    const stale = api.kernelError(() => obsolete);
    obsolete = true;
    finish(false);
    await stale;
    assert.equal(dialogs.length, 0);
});

test("browser faults enter offline reading after a failed probe and keep a dismissible notice", async () => {
    const {api, state, dialogs, notices} = fixture("browser");
    await api.kernelError();
    assert.equal(state.probes, 1);
    assert.equal(state.opened, 1);
    assert.equal(dialogs.length, 0);
    const notice = notices.get("offlineNotice");
    assert.ok(notice);
    assert.match(notice.innerHTML, /offlineKernelNoticeTitle/);
    api.showBrowserOfflineNotice(true);
    const reading = notices.get("offlineNotice");
    assert.ok(reading);
    assert.match(reading.innerHTML, /offlineReadingTitle/);
    reading.button.click();
    assert.equal(notices.get("offlineNotice"), undefined);
    await api.kernelError();
    assert.equal(notices.get("offlineNotice"), undefined);

    api.clearBrowserOfflineNotice();
    await api.kernelError();
    assert.ok(notices.get("offlineNotice"));
});

test("mobile and iOS retain their existing connection and recovery dialogs", async () => {
    for (const platform of ["mobile", "ios"]) {
        const {api, state, dialogs} = fixture(platform);
        await api.kernelError();
        assert.equal(state.probes, 0);
        assert.equal(dialogs.length, 1);
        assert.match(dialogs[0].options.content, new RegExp(platform === "mobile" ? "mobileKernelReconnectPrompt" :
            "reconnectPrompt"));
    }
});
