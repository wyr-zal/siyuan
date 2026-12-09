import * as assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {ModuleKind, ScriptTarget, transpileModule} from "typescript";

test("destroying a main Model cancels reconnects, queued messages and late socket callbacks", () => {
    const sockets: Socket[] = [];
    const timers = new Map<number, () => void>();
    const calls: string[] = [];
    class Socket {
        onopen: () => void;
        onclose: (event: {reason: string}) => void;
        onmessage: (event: {data: string}) => void;
        onerror: () => void;
        readyState = 1;
        constructor() { sockets.push(this); }
        close() { calls.push("close"); }
        send() { calls.push("send"); }
    }
    const exports = {} as {Model: new (options: unknown) => {
        connect: (options: unknown) => void; destroy: () => void; flushMainMessages: () => void; send: (cmd: string, data: unknown) => void;
    }};
    const window = {location: {protocol: "https:", host: "siyuan"}, siyuan: {isReady: false, config: {}}};
    runInNewContext(transpileModule(readFileSync("src/layout/Model.ts", "utf8"), {
        compilerOptions: {module: ModuleKind.CommonJS, target: ScriptTarget.ES2021},
    }).outputText, {exports, window, WebSocket: Socket, document: {getElementById: (): HTMLElement | null => null}, console,
        setTimeout: (callback: () => void) => { timers.set(1, callback); return 1; },
        clearTimeout: (id: number) => timers.delete(id),
        require: () => ({Constants: {SIYUAN_APPID: "test"}, processMessage: (value: unknown) => value,
            cancelTemplateHTTPExecutions: () => calls.push("cancel-template-http"),
            refreshSettingConfig: () => calls.push("refresh")})});
    const model = new exports.Model({app: {}});
    const options = {id: "test", type: "main", callback: () => calls.push("open"), msgCallback: () => calls.push("message")};
    model.connect(options);
    const socket = sockets[0];
    const lateOpen = socket.onopen;
    const lateMessage = socket.onmessage;
    const lateClose = socket.onclose;
    socket.onmessage({data: '{"cmd":"test"}'});
    socket.onclose({reason: "network interrupted"});
    const reconnect = timers.get(1);
    assert.equal(timers.size, 1);
    model.destroy();
    model.destroy();
    assert.equal(timers.size, 0);
    reconnect();
    lateOpen();
    lateMessage({data: '{"cmd":"test"}'});
    lateClose({reason: "network interrupted"});
    window.siyuan.isReady = true;
    model.flushMainMessages();
    model.send("test", {});
    model.connect(options);
    assert.equal(sockets.length, 1);
    assert.deepEqual(calls, ["cancel-template-http", "cancel-template-http", "close"]);
    assert.equal(socket.onopen, null);
    assert.equal(socket.onmessage, null);
    assert.equal(socket.onerror, null);
});

test("main socket recovery is recorded and obsolete sockets cannot finish a fault diagnosis", () => {
    const sockets: Socket[] = [];
    const diagnoses: (() => boolean)[] = [];
    let recovered = 0;
    class Socket {
        static CLOSED = 3;
        onopen: () => void;
        onerror: (event: unknown) => void;
        onclose: unknown;
        readyState = 3;
        constructor() { sockets.push(this); }
        close() {}
    }
    const api = {} as {Model: new (options: unknown) => {
        connect: (options: unknown) => void, destroy: () => void,
    }};
    runInNewContext(transpileModule(readFileSync("src/layout/Model.ts", "utf8"), {
        compilerOptions: {module: ModuleKind.CommonJS, target: ScriptTarget.ES2021},
    }).outputText, {exports: api, WebSocket: Socket, clearTimeout: () => {},
        window: {location: {protocol: "https:", host: "local"}, siyuan: {isReady: false}},
        document: {getElementById: (): null => null},
        require: (name: string) => {
            if (name === "../constants") return {Constants: {SIYUAN_APPID: "test"}};
            if (name === "../template/http") return {cancelTemplateHTTPExecutions: () => {}};
            if (name === "../util/kernelFault") return {
                kernelError: (obsolete: () => boolean) => diagnoses.push(obsolete),
                clearBrowserOfflineNotice: () => {},
            };
            if (name === "../util/kernelConnection") return {markKernelConnectionAlive: () => recovered++};
            throw new Error(name);
        },
    });
    const model = new api.Model({app: {}});
    const options = {id: "test", type: "main"};
    model.connect(options);
    sockets[0].onerror({target: {url: "wss://local/ws?app=test&id=test&type=main", readyState: 3}});
    assert.equal(diagnoses.length, 1);
    assert.equal(diagnoses[0](), false);
    model.connect(options);
    sockets[1].onopen();
    assert.equal(recovered, 1);
    assert.equal(diagnoses[0](), true);
    sockets[1].onerror({target: {url: "wss://local/ws?app=test&id=test&type=main", readyState: 3}});
    model.destroy();
    assert.equal(diagnoses[1](), true);
});

test("browser main socket tolerates a short outage and reports a flapping connection", t => {
    t.mock.timers.enable({apis: ["setTimeout", "Date"]});
    const sockets: Socket[] = [];
    const reloads: boolean[] = [];
    const dialog = {id: "errorLog"};
    let faultVisible = false;
    let offlineNoticeVisible = false;
    let faultCount = 0;
    class Socket {
        static OPEN = 1;
        static CLOSED = 3;
        onopen: () => void;
        onclose: (event: {reason: string; wasClean: boolean}) => void;
        onerror: (event: unknown) => void;
        readyState = 0;
        constructor(public url: string) { sockets.push(this); }
        close() {}
        send() {}
        open() {
            this.readyState = Socket.OPEN;
            this.onopen();
        }
        fail(wasClean = false) {
            this.readyState = Socket.CLOSED;
            if (!wasClean) this.onerror({target: this});
            this.onclose({reason: "", wasClean});
        }
    }
    const api = {} as {Model: new (options: unknown) => {connect: (options: unknown) => void; destroy: () => void}};
    const dependencies: Record<string, unknown> = {
        "../constants": {Constants: {SIYUAN_APPID: "test"}},
        "../util/functions": {isBrowser: () => true},
        "../protyle/util/compatibility": {isInMobileApp: () => false},
        "../template/http": {cancelTemplateHTTPExecutions: () => {}},
        "../util/kernelConnection": {markKernelConnectionAlive: () => {}},
        "../sync/checkoutProgress": {reconcileSyncCheckout: () => {}},
        "../config/setting/reset": {reloadSettingsResetOnReconnect: () => false},
        "../config/setting/taskBlocker": {resetSettingTaskRevision: () => {}},
        "../config/setting/sync": {refreshSettingConfig: () => {}},
        "../util/kernelFault": {
            kernelError: (obsolete: () => boolean) => {
                if (faultVisible || obsolete()) return;
                faultVisible = true;
                offlineNoticeVisible = true;
                faultCount++;
            },
            clearBrowserOfflineNotice: () => { offlineNoticeVisible = false; },
        },
        "../util/reloadSync": {reloadSync: (_app: unknown, _data: unknown, hideMsg: boolean) => reloads.push(hideMsg)},
        "../util/offlineRead": {clearOfflineSession: async () => {}, leaveOfflineOnAuthLoss: () => {}},
    };
    const window = {location: {protocol: "https:", host: "local"}, siyuan: {isReady: true,
        ws: undefined as InstanceType<typeof api.Model>, dialogs: [{element: dialog, destroy: () => faultVisible = false}]}};
    runInNewContext(transpileModule(readFileSync("src/layout/Model.ts", "utf8"), {
        compilerOptions: {module: ModuleKind.CommonJS, target: ScriptTarget.ES2021},
    }).outputText, {exports: api, WebSocket: Socket, Date, setTimeout, clearTimeout, console: {warn: () => {}}, window,
        document: {getElementById: () => faultVisible ? dialog : null},
        require: (name: string) => dependencies[name],
    });
    const model = new api.Model({app: {}});
    window.siyuan.ws = model;
    model.connect({id: "test", type: "main"});
    sockets[0].open();
    sockets[0].fail();
    t.mock.timers.tick(9000);
    assert.equal(faultCount, 0, "a backgrounded tab still gets a handshake opportunity");
    sockets[1].open();
    t.mock.timers.tick(3000);
    assert.equal(faultCount, 0);
    assert.deepEqual(reloads, []);

    sockets[1].fail(true);
    t.mock.timers.tick(3000);
    sockets[2].open();
    t.mock.timers.tick(100);
    sockets[2].fail();
    t.mock.timers.tick(2900);
    assert.equal(faultVisible, true);
    assert.equal(offlineNoticeVisible, true);
    assert.equal(faultCount, 1);
    const secondary = new api.Model({app: {}});
    secondary.connect({id: "secondary"});
    sockets[3].open();
    assert.equal(faultVisible, true);
    t.mock.timers.tick(100);
    sockets[4].open();
    t.mock.timers.tick(1000);
    assert.equal(faultVisible, false);
    assert.equal(offlineNoticeVisible, false);
    assert.deepEqual(reloads, []);
    faultVisible = true;
    secondary.connect({id: "secondary"});
    sockets[5].open();
    assert.equal(faultVisible, false);
    assert.deepEqual(reloads, []);

    sockets[4].fail();
    t.mock.timers.tick(3000);
    t.mock.timers.tick(3000);
    assert.equal(faultVisible, true);
    sockets[6].open();
    sockets[6].onclose({reason: "unauthenticated", wasClean: true});
    assert.equal(faultVisible, false);
    assert.equal(offlineNoticeVisible, false);
    t.mock.timers.tick(6000);
    assert.equal(sockets.length, 7);

    model.connect({id: "test", type: "main"});
    sockets[7].open();
    sockets[7].fail();
    t.mock.timers.tick(3000);
    model.destroy();
    secondary.destroy();
    t.mock.timers.tick(6000);
    assert.equal(faultCount, 2);
    assert.equal(sockets.length, 9);
});

test("main windows query their own checkout preparation on startup and reconnect", () => {
    const sockets: Socket[] = [];
    const queries: {id: string, reconnect?: boolean}[] = [];
    const messages: string[] = [];
    class Socket {
        static CONNECTING = 0;
        onopen: () => void;
        onclose: unknown;
        onmessage: unknown;
        onerror: unknown;
        readyState = 1;
        constructor(public url: string) { sockets.push(this); }
        close() {}
        send(message: string) { messages.push(message); }
    }
    const api = {} as {Model: new (options: unknown) => {
        connect: (options: unknown) => void, flushMainMessages: () => void, destroy: () => void,
    }};
    const window = {location: {protocol: "https:", host: "local"}, siyuan: {isReady: false}};
    runInNewContext(transpileModule(readFileSync("src/layout/Model.ts", "utf8"), {
        compilerOptions: {module: ModuleKind.CommonJS, target: ScriptTarget.ES2021},
    }).outputText, {exports: api, WebSocket: Socket, URL, clearTimeout: () => {}, window,
        document: {getElementById: (): null => null},
        require: (name: string) => {
            if (name === "../constants") return {Constants: {SIYUAN_APPID: "test"}};
            if (name === "../template/http") return {cancelTemplateHTTPExecutions: () => {}};
            if (name === "../sync/checkoutProgress") return {
                reconcileSyncCheckout: (id: string, reconnect?: boolean) => queries.push({id, reconnect}),
            };
            if (name === "../util/kernelConnection") return {markKernelConnectionAlive: () => {}};
            if (name === "../config/setting/reset") return {reloadSettingsResetOnReconnect: () => false};
            if (name === "../config/setting/taskBlocker") return {resetSettingTaskRevision: () => {}};
            if (name === "../config/setting/sync") return {refreshSettingConfig: async () => {}};
            if (name === "../util/kernelFault") return {clearBrowserOfflineNotice: () => {}};
            throw new Error(name);
        },
    });
    const model = new api.Model({app: {}});
    model.connect({id: "detached-window", type: "main"});
    assert.equal(new URL(sockets[0].url).searchParams.get("ready"), "false");
    sockets[0].onopen();
    assert.equal(messages.length, 0, "a connected window must not report readiness during initialization");
    window.siyuan.isReady = true;
    sockets[0].readyState = Socket.CONNECTING;
    model.flushMainMessages();
    assert.equal(messages.length, 0, "readiness must wait for the socket to open");
    sockets[0].readyState = 1;
    model.flushMainMessages();
    sockets[0].onopen();
    assert.deepEqual(messages.map(message => JSON.parse(message).cmd), ["ready", "ready"]);
    assert.deepEqual(queries, [{id: "detached-window", reconnect: undefined},
        {id: "detached-window", reconnect: undefined}, {id: "detached-window", reconnect: true}]);
    model.connect({id: "detached-window", type: "main"});
    assert.equal(new URL(sockets[1].url).searchParams.get("ready"), "false");
    sockets[1].onopen();
    assert.equal(JSON.parse(messages.at(-1)).cmd, "ready");
    model.destroy();
});
