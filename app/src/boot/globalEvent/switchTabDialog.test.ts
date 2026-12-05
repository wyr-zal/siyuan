import * as assert from "node:assert/strict";
import {test} from "node:test";

(globalThis as any).SIYUAN_VERSION = "test";
(globalThis as any).NODE_ENV = "test";

const load = async () => {
    const {Constants} = await import("../../constants");
    const {closeSwitchTabDialog, getSwitchTabDialog, initSwitchTabDialogCancel} = await import("./switchTabDialog");
    return {Constants, closeSwitchTabDialog, getSwitchTabDialog, initSwitchTabDialogCancel};
};

const setupEvents = (dialogs: FakeDialog[]) => {
    const listeners: Record<string, () => void> = {};
    const fakeWindow = {
        siyuan: {dialogs},
        addEventListener: (type: string, listener: () => void) => {
            listeners[`window:${type}`] = listener;
        },
    };
    const fakeDocument = {
        visibilityState: "visible",
        addEventListener: (type: string, listener: () => void) => {
            listeners[`document:${type}`] = listener;
        },
    };
    (globalThis as any).window = fakeWindow;
    (globalThis as any).document = fakeDocument;
    return {listeners, fakeDocument};
};

const clearWindow = () => {
    delete (globalThis as any).window;
    delete (globalThis as any).document;
};

type FakeDialog = {
    destroyed: number;
    element: {getAttribute: (name: string) => string | null};
    destroy: () => void;
};

const fakeDialog = (key: string): FakeDialog => {
    const dialog: FakeDialog = {
        destroyed: 0,
        element: {getAttribute: (name) => name === "data-key" ? key : null},
        destroy: () => {
            dialog.destroyed++;
        },
    };
    return dialog;
};

test("closing the switch tab dialog leaves other dialogs open", async () => {
    const {Constants, closeSwitchTabDialog, getSwitchTabDialog} = await load();
    const switchDialog = fakeDialog(Constants.DIALOG_SWITCHTAB);
    const otherDialog = fakeDialog("dialog-other");
    (globalThis as any).window = {siyuan: {dialogs: [otherDialog, switchDialog]}};
    try {
        assert.equal(getSwitchTabDialog(), switchDialog);
        closeSwitchTabDialog();
        assert.equal(switchDialog.destroyed, 1);
        assert.equal(otherDialog.destroyed, 0);
    } finally {
        delete (globalThis as any).window;
    }
});

test("closing without an open switch tab dialog is a no-op", async () => {
    const {closeSwitchTabDialog, getSwitchTabDialog} = await load();
    (globalThis as any).window = {siyuan: {dialogs: [fakeDialog("dialog-other")]}};
    try {
        assert.equal(getSwitchTabDialog(), undefined);
        assert.doesNotThrow(() => closeSwitchTabDialog());
    } finally {
        delete (globalThis as any).window;
    }
});

test("blurring the window or hiding the page closes the switch tab dialog", async () => {
    const {Constants, initSwitchTabDialogCancel} = await load();
    const switchDialog = fakeDialog(Constants.DIALOG_SWITCHTAB);
    const {listeners, fakeDocument} = setupEvents([switchDialog]);
    try {
        initSwitchTabDialogCancel();
        listeners["window:blur"]?.();
        assert.equal(switchDialog.destroyed, 1);
        listeners["document:visibilitychange"]?.();
        assert.equal(switchDialog.destroyed, 1);
        fakeDocument.visibilityState = "hidden";
        listeners["document:visibilitychange"]?.();
        assert.equal(switchDialog.destroyed, 2);
    } finally {
        clearWindow();
    }
});