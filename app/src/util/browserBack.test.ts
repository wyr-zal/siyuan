import * as assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {ModuleKind, ScriptTarget, transpileModule} from "typescript";

const code = transpileModule(readFileSync("src/util/browserBack.ts", "utf8"), {
    compilerOptions: {module: ModuleKind.CommonJS, target: ScriptTarget.ES2021},
}).outputText;

type PopState = {state: any};

const setup = (initialState: any = null) => {
    const pushes: Array<{state: any, url: string}> = [];
    const listeners: Array<(event: PopState) => void> = [];
    const warnings: unknown[] = [];
    const window = {
        history: {
            state: initialState as any,
            pushState(state: any, _title: string, url: string) {
                this.state = state;
                pushes.push({state, url});
            },
        },
        location: {href: "https://example.com/stage/build/mobile/"},
        addEventListener(type: string, listener: (event: PopState) => void) {
            assert.equal(type, "popstate");
            listeners.push(listener);
        },
    };
    const api = {} as typeof import("./browserBack");
    runInNewContext(code, {exports: api, window, console: {warn: (error: unknown) => warnings.push(error)}});
    const fire = (state: any) => {
        // 浏览器完成历史导航后，history.state 与 popstate 的 state 一致。
        window.history.state = state;
        listeners.forEach(listener => listener({state}));
    };
    return {api, window, pushes, listeners, warnings, fire};
};

test("registered browser back keeps a guard entry and forwards back to the application", () => {
    const state = setup();
    let backs = 0;
    state.api.registerBrowserBack(() => backs++);
    assert.equal(state.pushes.length, 1);
    assert.equal(state.pushes[0].url, state.window.location.href);
    assert.equal(state.pushes[0].state.siyuanBrowserBackGuard, true);

    state.fire(null);
    assert.equal(backs, 1);
    assert.equal(state.pushes.length, 2);
    assert.equal(state.pushes[1].state.siyuanBrowserBackGuard, true);
});

test("forward navigation into the guard does not trigger application back", () => {
    const state = setup();
    let backs = 0;
    state.api.registerBrowserBack(() => backs++);
    state.fire(null);
    state.fire(state.pushes.at(-1).state);
    assert.equal(backs, 1);
    assert.equal(state.pushes.length, 2);
});

test("reloading on the guard entry reuses it instead of stacking another entry", () => {
    const state = setup({siyuanBrowserBackGuard: true, other: 1});
    let backs = 0;
    state.api.registerBrowserBack(() => backs++);
    assert.equal(state.pushes.length, 0);
    state.fire({siyuanBrowserBackGuard: true, other: 1});
    assert.equal(backs, 0);
    assert.equal(state.pushes.length, 0);
});
