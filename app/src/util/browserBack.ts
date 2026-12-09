const BACK_GUARD_KEY = "siyuanBrowserBackGuard";

const isBackGuard = (state: unknown) => {
    return !!state && typeof state === "object" && (state as Record<string, unknown>)[BACK_GUARD_KEY] === true;
};

// 浏览器返回键接管：保留一条哨兵历史记录，系统返回时先交给应用处理，避免直接离开页面。
export const registerBrowserBack = (onBack: () => void) => {
    if (!window.history?.pushState) {
        return;
    }
    const pushGuard = () => {
        const current = window.history.state;
        if (isBackGuard(current)) {
            return;
        }
        const state = current && typeof current === "object" ? {...current} : {};
        state[BACK_GUARD_KEY] = true;
        try {
            // 使用当前地址压入记录，只增加历史层级，不触发页面重新加载。
            window.history.pushState(state, "", window.location.href);
        } catch (error) {
            console.warn("Push browser back guard failed", error);
        }
    };
    pushGuard();
    window.addEventListener("popstate", (event: PopStateEvent) => {
        if (isBackGuard(event.state)) {
            // 浏览器前进回到哨兵记录时保持当前文档，不执行后退。
            return;
        }
        pushGuard();
        onBack();
    });
};
