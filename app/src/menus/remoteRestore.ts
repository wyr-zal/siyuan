import {AdaptiveDialog as Dialog} from "../dialog/adaptiveDialog";
import {showMessage} from "../dialog/message";
import {escapeHtml} from "../util/escape";
import {fetchSyncPost} from "../util/fetch";
import {isMobile} from "../util/functions";
import type {
    CommitDataImportRequestInput,
    DataImportPlan,
    DataRestoreStatus,
    RemoteDataRestoreRequestInput,
} from "../types/api";

const phaseText = (status: DataRestoreStatus) => {
    const lang = window.siyuan.languages;
    if (status.phase === "downloading") {
        const percent = status.total > 0 ? Math.min(Math.floor(status.current / status.total * 100), 100) : 0;
        return `${lang.remoteRestoreDownloading}${percent > 0 ? ` ${percent}%` : ""}`;
    }
    return lang.remoteRestorePreparing;
};

// 从另一套思源服务下载快照并镜像覆盖本机数据；加密笔记本沿用主密码校验，失败时整份本地数据保持原样。
export const openRemoteRestore = () => {
    const lang = window.siyuan.languages;
    let busy = false;
    let closed = false;
    let poll: number;
    const dialog = new Dialog({
        title: lang.remoteRestore,
        hideCloseIcon: true,
        width: isMobile() ? "92vw" : "560px",
        containerClassName: "data-import",
        content: `<div class="b3-dialog__content">
    <div class="data-import__section ft__breakword">${lang.remoteRestoreTip}</div>
    <label class="data-import__section">${lang.remoteRestoreServer}
        <input class="b3-text-field fn__block" data-type="url" autocomplete="off" spellcheck="false" placeholder="https://">
    </label>
    <label class="data-import__section">${lang.remoteRestoreToken}
        <input class="b3-text-field fn__block" type="password" data-type="token" autocomplete="off">
    </label>
    <div class="data-import__section fn__none" data-type="status"></div>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" data-type="cancel">${lang.cancel}</button>
    <div class="fn__space"></div><button class="b3-button b3-button--text" data-type="prepare">${lang.remoteRestoreStart}</button>
</div>`,
        destroyCallback: () => {
            closed = true;
            window.clearInterval(poll);
        },
    });
    const urlInput = dialog.element.querySelector<HTMLInputElement>('[data-type="url"]');
    const tokenInput = dialog.element.querySelector<HTMLInputElement>('[data-type="token"]');
    const statusElement = dialog.element.querySelector<HTMLElement>('[data-type="status"]');
    const prepareButton = dialog.element.querySelector<HTMLButtonElement>('[data-type="prepare"]');
    const cancelButton = dialog.element.querySelector<HTMLButtonElement>('[data-type="cancel"]');
    const update = () => {
        urlInput.disabled = busy;
        tokenInput.disabled = busy;
        prepareButton.disabled = busy || !urlInput.value.trim();
    };
    const prepare = async () => {
        if (busy || prepareButton.disabled) {
            return;
        }
        busy = true;
        statusElement.classList.remove("fn__none");
        statusElement.textContent = lang.remoteRestorePreparing;
        update();
        // 预检在服务端下载并校验快照，期间轮询进度接口显示当前阶段。
        poll = window.setInterval(() => {
            void fetchSyncPost("/api/import/getDataRestoreStatus", {}).then((response) => {
                if (response.code === 0 && response.data.phase !== "error") {
                    statusElement.textContent = phaseText(response.data);
                }
            }).catch(() => {});
        }, 1000);
        try {
            const payload: RemoteDataRestoreRequestInput = {url: urlInput.value.trim()};
            if (tokenInput.value.trim()) {
                payload.token = tokenInput.value.trim();
            }
            const response = await fetchSyncPost("/api/import/prepareDataRestore", payload);
            // 下载期间关闭面板视为放弃恢复，立即释放服务端已生成的安装计划。
            if (closed) {
                if (response.code === 0) {
                    void fetchSyncPost("/api/import/cancelDataImport", {id: response.data.id}, undefined, false).catch(() => {});
                }
                return;
            }
            if (response.code !== 0) {
                statusElement.classList.add("fn__none");
                showMessage(response.msg, 0, "error");
                return;
            }
            tokenInput.value = "";
            dialog.destroy();
            openConfirm(response.data);
        } catch (error) {
            statusElement.classList.add("fn__none");
            showMessage(error instanceof Error ? error.message : String(error), 0, "error");
        } finally {
            window.clearInterval(poll);
            busy = false;
            update();
        }
    };
    const openConfirm = (plan: DataImportPlan) => {
        const conflicts = plan.conflicts || [];
        const passwordRequired = (plan.encrypted || []).length > 0;
        let restoring = false;
        let done = false;
        const cancelPlan = () => {
            if (!restoring && !done) {
                void fetchSyncPost("/api/import/cancelDataImport", {id: plan.id}, undefined, false).catch(() => {});
            }
        };
        const confirmDialog = new Dialog({
            title: lang.remoteRestore,
            hideCloseIcon: true,
            beforeClose: () => !restoring || done,
            width: isMobile() ? "92vw" : "560px",
            containerClassName: "data-import",
            content: `<div class="b3-dialog__content">
    <div class="data-import__section ft__breakword">${lang.remoteRestoreConfirm}</div>
    ${conflicts.length ? `<div class="data-import__section">
        <div>${lang.dataImportConflicts}</div>
        <div class="data-import__list ft__breakword" tabindex="0">${conflicts.map(escapeHtml).join("<br>")}</div>
    </div>` : ""}
    <label class="data-import__section data-import__password${passwordRequired ? "" : " fn__none"}" data-type="password-label">${lang.dataImportMasterPassword}
        <input class="b3-text-field fn__block" type="password" data-type="password" autocomplete="off">
        <span class="b3-label__text fn__block">${lang.dataImportPasswordTip}</span>
    </label>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" data-type="cancel">${lang.cancel}</button>
    <div class="fn__space"></div><button class="b3-button b3-button--text" data-type="restore">${lang.remoteRestoreStart}</button>
</div>`,
            destroyCallback: cancelPlan,
        });
        const password = confirmDialog.element.querySelector<HTMLInputElement>('[data-type="password"]');
        const restoreButton = confirmDialog.element.querySelector<HTMLButtonElement>('[data-type="restore"]');
        const confirmCancel = confirmDialog.element.querySelector<HTMLButtonElement>('[data-type="cancel"]');
        const updateConfirm = () => {
            password.disabled = restoring;
            confirmCancel.disabled = restoring;
            restoreButton.disabled = restoring || passwordRequired && !password.value.trim();
        };
        password.addEventListener("input", updateConfirm);
        confirmCancel.addEventListener("click", () => {
            if (!restoring) {
                confirmDialog.destroy();
            }
        });
        restoreButton.addEventListener("click", async () => {
            if (restoring || restoreButton.disabled) {
                return;
            }
            restoring = true;
            updateConfirm();
            try {
                const payload: CommitDataImportRequestInput = {id: plan.id, mode: "mirror"};
                if (passwordRequired) {
                    payload.password = password.value.trim();
                }
                const result = await fetchSyncPost("/api/import/commitDataImport", payload);
                password.value = "";
                if (result.code !== 0) {
                    return;
                }
                const skipped = result.data.skipped || [];
                done = true;
                confirmDialog.destroy();
                // 先展示保留下来的本地笔记本，关闭结果后再刷新界面。
                const completed = new Dialog({
                    title: lang.remoteRestoreDone,
                    width: isMobile() ? "92vw" : "560px",
                    containerClassName: "data-import",
                    content: `<div class="b3-dialog__content ft__breakword">${skipped.length ?
                        `${lang.remoteRestoreKept}<div class="fn__hr"></div>${skipped.map(escapeHtml).join("<br>")}` : lang.remoteRestoreDone}</div>
<div class="b3-dialog__action"><button class="b3-button b3-button--text" data-type="confirm">${lang.confirm}</button></div>`,
                    destroyCallback: () => {
                        void fetchSyncPost("/api/ui/reloadUI", {});
                    },
                });
                completed.element.querySelector('[data-type="confirm"]').addEventListener("click", () => completed.destroy());
            } catch (error) {
                showMessage(error instanceof Error ? error.message : String(error), 0, "error");
            } finally {
                restoring = false;
                password.value = "";
                updateConfirm();
            }
        });
        updateConfirm();
        confirmDialog.focusWhenReady(() => passwordRequired ? password : restoreButton);
    };
    urlInput.addEventListener("input", update);
    prepareButton.addEventListener("click", () => void prepare());
    cancelButton.addEventListener("click", () => dialog.destroy());
    dialog.bindInput(urlInput, () => void prepare());
    update();
    dialog.focusWhenReady(() => urlInput, {showKeyboard: true});
};
