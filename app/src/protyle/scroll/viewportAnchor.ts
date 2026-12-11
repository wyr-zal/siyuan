export interface IViewportBlock {
    id: string | null;
    top: number;
    bottom: number;
}

export interface IScrollAnchor {
    id: string;
    offset: number;
}

/** 取视口顶部第一个块的文档锚点。块顶仍在视口下方时偏移为负，保证文档开头不会被恢复成内边距位置。 */
export const pickViewportAnchor = (blocks: IViewportBlock[], viewportTop: number): IScrollAnchor | undefined => {
    for (const block of blocks) {
        if (!block.id || block.bottom <= viewportTop) {
            continue;
        }
        return {id: block.id, offset: viewportTop - block.top};
    }
    return undefined;
};

/** 按当前布局把锚点换回滚动位置；块已被删除或视图已替换时返回 undefined。 */
export const resolveAnchorScrollTop = (blocks: IViewportBlock[], anchor: IScrollAnchor,
                                       currentScrollTop: number, viewportTop: number): number | undefined => {
    const block = blocks.find(item => item.id === anchor.id);
    if (!block) {
        return undefined;
    }
    return Math.max(currentScrollTop + block.top - viewportTop + anchor.offset, 0);
};

export const collectViewportBlocks = (element: Element | null | undefined): IViewportBlock[] => {
    if (!element) {
        return [];
    }
    return Array.from(element.children).map(item => {
        const rect = item.getBoundingClientRect();
        return {id: item.getAttribute("data-node-id"), top: rect.top, bottom: rect.bottom};
    });
};

export const readProtyleViewportTop = (protyle: IProtyle): {top: number; visible: boolean} => {
    const content = protyle.contentElement;
    if (typeof content.getBoundingClientRect !== "function") {
        return {top: 0, visible: false};
    }
    const rect = content.getBoundingClientRect();
    // 隐藏页签高度为 0，几何量不可用，不能覆盖上一次可见时记录的锚点。
    return {top: rect.top, visible: rect.height > 0};
};

export const restoreAnchorScrollTop = (protyle: IProtyle, anchor: IScrollAnchor): number | undefined => {
    const viewport = readProtyleViewportTop(protyle);
    if (!viewport.visible) {
        return undefined;
    }
    return resolveAnchorScrollTop(collectViewportBlocks(protyle.wysiwyg.element), anchor,
        protyle.contentElement.scrollTop, viewport.top);
};