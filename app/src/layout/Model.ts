import {Constants} from "../constants";
/// #if !MOBILE
import type {Tab} from "./Tab";
/// #endif
import type {App} from "../index";

interface IConnectOptions {
    id: string,
    type?: TWS,
    callback?: () => void,
    msgCallback?: (data: IWebSocketData) => void
}

const RECONNECT_DELAY = 3000;
const BROWSER_HANDSHAKE_GRACE = 3000;
const BROWSER_RECONNECT_STABLE = 1000;

export class Model {
    public ws: WebSocket;
    public reqId: number;
    private socketDisposed = false;
    private socketType: TWS;
    private reconnectTimer: ReturnType<typeof setTimeout>;
    private mainSocketOpened = false;
    private browserReconnect: {
        deadline?: number;
        warningTimer?: ReturnType<typeof setTimeout>;
        recoveryTimer?: ReturnType<typeof setTimeout>;
    };
    private mainMessageQueue: {
        data: string,
        callback: (data: IWebSocketData) => void
    }[] = [];

    public parent:

        /// #if !MOBILE
        Tab;
    /// #else
    // @ts-ignore
    null;
    /// #endif
    public app: App;

    constructor(options: {
        app: App,
    }) {
        this.app = options.app;
    }

    private processWebSocketMessage(data: string, callback: (data: IWebSocketData) => void) {
        // 消息处理依赖面板子类，调用时加载以避免基类初始化期间形成循环依赖。
        const {processMessage}: typeof import("../util/processMessage") = require("../util/processMessage");
        const message = processMessage(JSON.parse(data));
        if (message && message.cmd === "bazaarChanged") {
            const {refreshMountedBazaar}: typeof import("../config/bazaarTab") = require("../config/bazaarTab");
            void refreshMountedBazaar(message.data);
        }
        callback.call(this, message);
    }

    public flushMainMessages() {
        if (this.socketDisposed) return;
        const messages = this.mainMessageQueue.splice(0);
        messages.forEach((message) => {
            if (this.socketDisposed) return;
            try {
                this.processWebSocketMessage(message.data, message.callback);
            } catch (error) {
                console.error("Failed to process queued WebSocket message:", error);
            }
        });
        if (!this.socketDisposed && window.siyuan.isReady) {
            this.send("ready", {});
            if (document.documentElement?.hasAttribute("data-offline-reading")) return;
            const {refreshSettingConfig}: typeof import("../config/setting/sync") = require("../config/setting/sync");
            void refreshSettingConfig();
            const {reconcileSyncCheckout}: typeof import("../sync/checkoutProgress") = require("../sync/checkoutProgress");
            void reconcileSyncCheckout(new URL(this.ws.url).searchParams.get("id"));
        }
    }

    private isReadyBrowser() {
        if (!window.siyuan.isReady) return false;
        const {isBrowser}: typeof import("../util/functions") = require("../util/functions");
        if (!isBrowser()) return false;
        const {isInMobileApp}: typeof import("../protyle/util/compatibility") = require("../protyle/util/compatibility");
        return !isInMobileApp();
    }

    private clearBrowserReconnect() {
        if (!this.browserReconnect) return;
        clearTimeout(this.browserReconnect.warningTimer);
        clearTimeout(this.browserReconnect.recoveryTimer);
        this.browserReconnect = undefined;
    }

    private warnBrowserReconnect() {
        const reconnect = this.browserReconnect;
        const isObsolete = () => this.browserReconnect !== reconnect || this.ws.readyState === WebSocket.OPEN;
        if (!reconnect || isObsolete()) return;
        const {kernelError}: typeof import("../util/kernelFault") = require("../util/kernelFault");
        void kernelError(isObsolete);
    }

    private waitForBrowserReconnect() {
        if (!this.browserReconnect) {
            this.browserReconnect = {};
            return;
        }
        clearTimeout(this.browserReconnect.recoveryTimer);
        if (this.browserReconnect.deadline && Date.now() >= this.browserReconnect.deadline) this.warnBrowserReconnect();
    }

    private closeKernelFaultDialog(dialog = document.getElementById("errorLog")) {
        if (dialog) window.siyuan.dialogs.find(item => item.element === dialog)?.destroy();
    }

    private restoreKernelUI() {
        if (!document.documentElement?.hasAttribute("data-offline-reading")) {
            const {clearBrowserOfflineNotice}: typeof import("../util/kernelFault") = require("../util/kernelFault");
            clearBrowserOfflineNotice();
        }
        const dialog = document.getElementById("errorLog");
        if (!dialog) return;
        // 网页在等待重连时可继续输入，恢复时保留编辑器和保存提示。
        if (!this.isReadyBrowser()) {
            const {reloadSync}: typeof import("../util/reloadSync") = require("../util/reloadSync");
            reloadSync(this.app, {upsertRootIDs: [], removeRootIDs: []});
        }
        this.closeKernelFaultDialog(dialog);
    }

    public connect(options: IConnectOptions) {
        if (this.socketDisposed) return;
        if (this.ws && this.socketType === "main") {
            const {cancelTemplateHTTPExecutions}: typeof import("../template/http") = require("../template/http");
            cancelTemplateHTTPExecutions();
        }
        this.socketType = options.type;
        clearTimeout(this.reconnectTimer);
        const websocketURL = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws`;
        const ws = new WebSocket(`${websocketURL}?app=${Constants.SIYUAN_APPID}&id=${options.id}${options.type === "main" ? "&ready=false" : ""}${options.type ? "&type=" + options.type : ""}`);
        ws.onopen = () => {
            if (this.socketDisposed || this.ws !== ws) return;
            if (options.type === "main") {
                this.mainSocketOpened = true;
                const {markKernelConnectionAlive}: typeof import("../util/kernelConnection") = require("../util/kernelConnection");
                markKernelConnectionAlive();
            }
            if (options.type === "main" && window.siyuan.isReady) {
                this.send("ready", {});
                if (document.documentElement?.hasAttribute("data-offline-reading")) {
                    const {resumeOnlineReading}: typeof import("../util/offlineRead") = require("../util/offlineRead");
                    void resumeOnlineReading();
                    this.clearBrowserReconnect();
                    return;
                }
                const {reconcileSyncCheckout}: typeof import("../sync/checkoutProgress") = require("../sync/checkoutProgress");
                void reconcileSyncCheckout(options.id, true);
                const {reloadSettingsResetOnReconnect}: typeof import("../config/setting/reset") = require("../config/setting/reset");
                if (reloadSettingsResetOnReconnect()) return;
                const {resetSettingTaskRevision}: typeof import("../config/setting/taskBlocker") = require("../config/setting/taskBlocker");
                resetSettingTaskRevision();
                const {refreshSettingConfig}: typeof import("../config/setting/sync") = require("../config/setting/sync");
                void refreshSettingConfig();
            }
            if (options.callback) {
                options.callback.call(this);
            }
            // 主连接尚在恢复时，子连接不能关闭主连接的提示。
            if (options.type !== "main" && window.siyuan.ws?.browserReconnect) return;
            const reconnect = this.browserReconnect;
            if (!reconnect) {
                this.restoreKernelUI();
                return;
            }
            // 短暂握手成功又掉线时，继续使用本轮断线的提示期限。
            reconnect.recoveryTimer = setTimeout(() => {
                if (this.browserReconnect !== reconnect || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
                this.clearBrowserReconnect();
                this.restoreKernelUI();
            }, BROWSER_RECONNECT_STABLE);
        };
        ws.onmessage = (event) => {
            if (this.socketDisposed || this.ws !== ws || !options.msgCallback) {
                return;
            }
            if (options.type === "main" && !window.siyuan.isReady) {
                this.mainMessageQueue.push({
                    data: event.data,
                    callback: options.msgCallback,
                });
                return;
            }
            // 非主 WebSocket 在界面初始化后创建，保留配置保护以避免异常连接提前处理消息。
            if (window.siyuan.config) {
                this.processWebSocketMessage(event.data, options.msgCallback);
            }
        };
        ws.onclose = (ev) => {
            if (this.socketDisposed || this.ws !== ws) return;
            if (options.type === "main") {
                const {cancelTemplateHTTPExecutions}: typeof import("../template/http") = require("../template/http");
                cancelTemplateHTTPExecutions();
            }
            const unauthenticated = ev.reason.includes("unauthenticated");
            if (unauthenticated || ev.reason.includes("close websocket")) {
                if (unauthenticated && options.type === "main" && this.isReadyBrowser()) {
                    const {clearOfflineSession, leaveOfflineOnAuthLoss}: typeof import("../util/offlineRead") = require("../util/offlineRead");
                    void clearOfflineSession().then(leaveOfflineOnAuthLoss);
                }
                if (this.browserReconnect) {
                    this.closeKernelFaultDialog();
                    const {clearBrowserOfflineNotice}: typeof import("../util/kernelFault") = require("../util/kernelFault");
                    clearBrowserOfflineNotice();
                }
                this.clearBrowserReconnect();
                return;
            }
            if (options.type === "main" && this.mainSocketOpened && this.isReadyBrowser()) {
                this.waitForBrowserReconnect();
            }
            console.warn("WebSocket is closed. Reconnect will be attempted in 3 seconds.", ev);
            this.reconnectTimer = setTimeout(() => {
                const reconnect = this.browserReconnect;
                // 页面从后台恢复后，首次重连有独立的握手时间。
                if (reconnect && !reconnect.deadline) {
                    reconnect.deadline = Date.now() + BROWSER_HANDSHAKE_GRACE;
                    reconnect.warningTimer = setTimeout(() => this.warnBrowserReconnect(), BROWSER_HANDSHAKE_GRACE);
                }
                this.connect(options);
            }, RECONNECT_DELAY);
        };
        ws.onerror = (err: Event & { target: { url: string, readyState: number } }) => {
            if (this.socketDisposed || this.ws !== ws) return;
            if (err.target.url.endsWith("&type=main") && err.target.readyState === WebSocket.CLOSED) {
                if (this.mainSocketOpened && this.isReadyBrowser()) {
                    this.waitForBrowserReconnect();
                    return;
                }
                const {kernelError}: typeof import("../util/kernelFault") = require("../util/kernelFault");
                void kernelError(() => this.socketDisposed || this.ws !== ws);
            }
        };
        if (this.ws) {
            this.ws.onclose = null;
            this.ws.close();
        }
        this.ws = ws;
    }

    public send(cmd: string, param: Record<string, unknown>, process = false) {
        if (this.socketDisposed || !this.ws ||
            this.ws.readyState === WebSocket.CONNECTING ||
            this.ws.readyState === WebSocket.CLOSING ||
            this.ws.readyState === WebSocket.CLOSED) { // Inbox 无 WebSocket，关闭中的连接不能继续发送
            return;
        }
        this.reqId = process ? 0 : Date.now();
        this.ws.send(JSON.stringify({
            cmd,
            reqId: this.reqId,
            param,
            // pushMode
            // 0: 所有应用所有会话广播
            // 1：自我应用会话单播
            // 2：非自我会话广播
            // 4：非自我应用所有会话广播
            // 5：单个应用内所有会话广播
            // 6：非自我应用主会话广播
        }));
    }

    public destroy() {
        if (this.socketDisposed) return;
        this.socketDisposed = true;
        clearTimeout(this.reconnectTimer);
        this.clearBrowserReconnect();
        this.mainMessageQueue.length = 0;
        if (this.ws) {
            if (this.socketType === "main") {
                const {cancelTemplateHTTPExecutions}: typeof import("../template/http") = require("../template/http");
                cancelTemplateHTTPExecutions();
            }
            this.ws.onopen = null;
            this.ws.onmessage = null;
            this.ws.onclose = null;
            this.ws.onerror = null;
            this.ws.close();
        }
    }
}
