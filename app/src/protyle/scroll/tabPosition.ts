import type {IScrollAnchor} from "./viewportAnchor";
import {collectViewportBlocks, pickViewportAnchor, readProtyleViewportTop, resolveAnchorScrollTop} from "./viewportAnchor";

interface ITabPosition {
    top: number;
    anchor?: IScrollAnchor;
}

const positions = new WeakMap<IProtyle, ITabPosition>();
// 页签显示后布局仍会随动态加载和图片尺寸变化，按块锚点在过渡期校准。
const RESTORE_DELAY = 350;
const RESTORE_TOLERANCE = 1;

export const saveTabPosition = (protyle: IProtyle) => {
    const viewport = readProtyleViewportTop(protyle);
    if (!viewport.visible) {
        return;
    }
    const anchor = pickViewportAnchor(collectViewportBlocks(protyle.wysiwyg.element), viewport.top);
    positions.set(protyle, {top: protyle.contentElement.scrollTop, ...(anchor ? {anchor} : {})});
};

export const restoreTabPosition = (protyle: IProtyle) => {
    const saved = positions.get(protyle);
    if (!saved) {
        return;
    }
    positions.delete(protyle);
    const rootID = protyle.block?.rootID;
    const anchor = saved.anchor;
    protyle.contentElement.scrollTop = saved.top;
    if (!anchor) {
        return;
    }
    const apply = () => {
        if (protyle.block?.rootID !== rootID ||
            protyle.element?.classList?.contains("fn__none")) {
            return;
        }
        const viewport = readProtyleViewportTop(protyle);
        if (!viewport.visible) {
            return;
        }
        const next = resolveAnchorScrollTop(collectViewportBlocks(protyle.wysiwyg.element), anchor,
            protyle.contentElement.scrollTop, viewport.top);
        if (typeof next === "number" && Math.abs(next - protyle.contentElement.scrollTop) > RESTORE_TOLERANCE) {
            protyle.contentElement.scrollTop = next;
        }
    };
    if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
            apply();
            requestAnimationFrame(apply);
        });
    }
    if (typeof setTimeout === "function") {
        setTimeout(apply, RESTORE_DELAY);
    }
};
