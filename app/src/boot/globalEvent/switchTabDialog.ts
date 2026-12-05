import {Constants} from "../../constants";

export const getSwitchTabDialog = () => {
    return window.siyuan.dialogs.find(item => {
        if (item.element.getAttribute("data-key") === Constants.DIALOG_SWITCHTAB) {
            return true;
        }
    });
};

// 窗口失焦或页面隐藏时取消切换弹窗，避免切回后把残留的按键抬起当成确认操作
export const closeSwitchTabDialog = () => {
    getSwitchTabDialog()?.destroy();
};

export const initSwitchTabDialogCancel = () => {
    window.addEventListener("blur", closeSwitchTabDialog);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
            closeSwitchTabDialog();
        }
    });
};