// @vitest-environment jsdom
// B131 · 拖一个**已经打开过**的文件进窗口：落点和原位置不同 ⇒ 不要动原来那个标签，
// 在落点另开一个同源实例；落点就是原位置 ⇒ 仍是「复用」（不新建、不搬走）。
//
// 为什么用真事件驱动：这条链路的入口是 Rust 的 `tauri://drag-drop`（路径桥回传），
// 光对着源码做文本断言分不清「判据写对了」和「判据压根没跑到」。这里把 webview 的
// `onDragDropEvent` 回调**截获**下来，再按真实载荷喂它，走的是线上那条路。
import { describe, it, expect, vi, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { EditorView } from "@codemirror/view";

beforeAll(() => {
  const html = readFileSync("index.html", "utf-8");
  const body = (html.match(/<body>([\s\S]*)<\/body>/)?.[1] ?? "").replace(
    /<script[\s\S]*?<\/script>/g,
    "",
  );
  document.body.innerHTML = body;
});

/** 截获拖放回调：喂给它的是 `{ type, paths, position }`（物理像素，jsdom 下 dpr=1）。 */
const dropHandler = vi.hoisted(() => ({
  cb: null as
    | ((ev: {
        payload: { type: string; paths: string[]; position: { x: number; y: number } };
      }) => void)
    | null,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: () => Promise.resolve(),
    isMaximized: () => Promise.resolve(false),
    onResized: () => Promise.resolve(() => {}),
    isAlwaysOnTop: () => Promise.resolve(false),
    setAlwaysOnTop: () => Promise.resolve(),
    onCloseRequested: () => Promise.resolve({ catch: () => {} }),
    close: () => Promise.resolve(),
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (p: string) => `asset://${p}`,
  invoke: () => Promise.resolve(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve({ unlisten: () => {} }),
  emit: () => Promise.resolve(),
  emitTo: () => Promise.resolve(),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    // 关键：把回调留下来，测试里直接调
    onDragDropEvent: (cb: (ev: unknown) => void) => {
      dropHandler.cb = cb as typeof dropHandler.cb;
      return Promise.resolve({ unlisten: () => {} });
    },
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: () => Promise.resolve(true),
  open: () => Promise.resolve(null),
  save: () => Promise.resolve(null),
}));

/**
 * 按路径认「这份开过没有」—— 与 Rust 的 `open_file` 同口径：同一个路径第二次打开才 `reused`，
 * 每条路径各有各的文档号。
 *
 * ⚠️ 早先这里是「第 N 次调用之后一律 reused」，那只对**反复拖同一份文件**成立（B131 那几条
 *   就是那种）。B309 要拖的是几份不同的文件，按调用次数就会把「新开一份」误判成「复用另一份」，
 *   测出来的全是假象。
 */
const docIdByPath = new Map<string, number>();

vi.mock("../src/ipc/api", () => ({
  assocList: () => Promise.resolve([]),
  assocSet: (ext: string, on: boolean) =>
    Promise.resolve({ ext, registered: on, isDefault: false }),
  assocSetMany: (exts: string[], on: boolean) =>
    Promise.resolve(exts.map((ext) => ({ ext, registered: on, isDefault: false }))),
  assocOpenSystemSettings: () => Promise.resolve(),
  emitCrossWindow: vi.fn(async () => {}),
  convertFileSrc: (p: string) => `asset://${p}`,
  checkEncodable: () => Promise.resolve([]),
  closeTab: () => Promise.resolve(),
  exportFile: () => Promise.resolve(),
  isUnicodeEncoding: () => true,
  listEncodings: () => Promise.resolve([{ label: "UTF-8", group: "Unicode（统一码）" }]),
  listEols: () => Promise.resolve(["CRLF", "LF"]),
  // 左右两块面板：a.txt 开在**左**边，右边空着 —— 这样「落点=原位置」和
  // 「落点≠原位置」才有区别（单面板下拖到哪儿都落在同一块，测不出判据）。
  // 会话里的 layout 是**索引**（0 基），恢复时经 idMap 换成真实面板 id。
  loadSession: () =>
    Promise.resolve({
      activePanel: 0,
      panels: [
        {
          active: 0,
          tabs: [
            {
              path: "a.txt",
              encoding: "UTF-8",
              eol: "LF",
              cursorLine: 1,
              cursorCol: 1,
            },
          ],
        },
        { active: -1, tabs: [] },
      ],
      layout: {
        kind: "split",
        dir: "h",
        ratio: 0.5,
        a: { kind: "leaf", panelId: 0 },
        b: { kind: "leaf", panelId: 1 },
      },
    }),
  loadSettings: () =>
    Promise.resolve({
      theme: "system",
      word_wrap: true,
      font_size: 14,
      default_encoding: "UTF-8",
      default_eol: "CRLF",
      autosave: false,
      hot_exit: false,
    }),
  logEvent: () => {},
  newTab: () =>
    Promise.resolve({ tabId: 1, name: "未命名", readonly: false, encoding: "UTF-8", eol: "CRLF" }),
  openFile: (path: string) => {
    const known = docIdByPath.get(path);
    if (known === undefined) docIdByPath.set(path, docIdByPath.size);
    return Promise.resolve({
      tabId: known ?? docIdByPath.get(path) ?? 0,
      // 与 Rust 一致：同一个路径第二次打开时复用文档（`reused` 为真）
      reused: known !== undefined,
      text: `alpha\nbeta\ngamma\n`,
      name: path,
      path,
      encoding: "UTF-8",
      eol: "LF",
      readonly: false,
      mixedEol: false,
      sizeClass: "normal",
      sizeHint: "",
    });
  },
  reloadFile: () =>
    Promise.resolve({
      tabId: 1,
      text: "",
      name: "x",
      path: "x",
      encoding: "UTF-8",
      eol: "LF",
      readonly: false,
      mixedEol: false,
    }),
  saveFile: () => Promise.resolve({ lossy: [], path: "" }),
  savePasteImage: () => Promise.resolve(""),
  saveSession: () => Promise.resolve(),
  saveSettings: () => Promise.resolve(),
  writeBackup: () => Promise.resolve(),
  restoreBackup: () => Promise.resolve(null),
  discardBackup: () => Promise.resolve(),
  discardOrphanBackups: () => Promise.resolve(0),
}));

/** 面板横向排布（每个 200x200，间隔 10）：落点判定与命中测试都靠它。 */
function installRectStubs(): () => void {
  const origRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const mk = (left: number, top: number, w: number, h: number) =>
      ({
        left,
        top,
        right: left + w,
        bottom: top + h,
        width: w,
        height: h,
        x: left,
        y: top,
        toJSON() {},
      }) as DOMRect;
    if (this.classList.contains("layout-panel")) {
      const idx = Array.from(document.querySelectorAll(".layout-panel")).indexOf(this);
      return mk(Math.max(0, idx) * 210, 0, 200, 200);
    }
    if (this.classList.contains("panel-tabstrip")) {
      const panel = this.closest(".layout-panel");
      const idx = panel ? Array.from(document.querySelectorAll(".layout-panel")).indexOf(panel) : 0;
      return mk(Math.max(0, idx) * 210, 0, 200, 24);
    }
    if (this.classList.contains("tab")) return mk(0, 0, 20, 24);
    return mk(0, 0, 200, 200);
  };
  return () => {
    Element.prototype.getBoundingClientRect = origRect;
  };
}
installRectStubs();

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 落下 n 个文件到坐标（物理像素，与 Rust 载荷同口径）。 */
function dropFiles(paths: string[], x: number, y: number): void {
  expect(dropHandler.cb, "应已装上拖放收接").toBeTruthy();
  dropHandler.cb!({ payload: { type: "drop", paths, position: { x, y } } });
}

function panelEls(): HTMLElement[] {
  return Array.from(document.querySelectorAll(".layout-panel")) as HTMLElement[];
}
/** 某面板标签条上，从左到右的标签名（插入位置对不对，看这个最直观）。 */
function tabNames(panelIdx: number): string[] {
  return Array.from(panelEls()[panelIdx].querySelectorAll(".tab .tab-name")).map(
    (e) => e.textContent?.trim() ?? "",
  );
}
/** 每个面板里各显示着哪份文档的首行（jsdom 里靠视图内容反推）。 */
function shownFirstLineOf(panelIdx: number): string {
  const v = EditorView.findFromDOM(panelEls()[panelIdx].querySelector(".cm-editor") as HTMLElement);
  return v ? (v.state.doc.toString().split("\n")[0] ?? "") : "";
}
function allTabCount(): number {
  const strips = Array.from(document.querySelectorAll(".panel-tabstrip"));
  return strips.reduce((n, s) => n + s.querySelectorAll(".tab").length, 0);
}

describe("B131 拖入已打开的文件：落点不同就别动原标签", () => {
  beforeAll(async () => {
    await import("../src/main");
    await wait(300);
  });

  it("前置：会话已打开一份 a.txt（面板0）", () => {
    expect(panelEls().length, "应有两个面板").toBe(2);
    expect(allTabCount(), "恢复后应只有一个标签").toBe(1);
    expect(shownFirstLineOf(0)).toContain("alpha");
  });

  it("落点就是原位置（面板0 中央）⇒ 复用：不新建、不搬走", async () => {
    dropFiles(["a.txt"], 100, 100); // 面板0 中央
    await wait(120);
    expect(allTabCount(), "同一位置应复用，不该多出标签").toBe(1);
    expect(shownFirstLineOf(0), "面板0 仍显示 a.txt").toContain("alpha");
  });

  it("落点不同（面板1 中央）⇒ 在落点另开一个实例，原来的标签照旧在原地", async () => {
    dropFiles(["a.txt"], 310, 100); // 面板1 中央
    await wait(120);
    expect(allTabCount(), "落点不同应多出一个同源实例").toBe(2);
    expect(shownFirstLineOf(0), "面板0 原来的标签必须还在").toContain("alpha");
    expect(shownFirstLineOf(1), "面板1 也应显示同一份文件").toContain("alpha");
  });

  it("再落回原位置：复用那一个，总数不变（不会越拖越多）", async () => {
    dropFiles(["a.txt"], 100, 100);
    await wait(120);
    expect(allTabCount(), "复用不应新增标签").toBe(2);
    expect(shownFirstLineOf(0), "面板0 仍是原来那个标签").toContain("alpha");
  });

  it("反向验证：这个判据不是恒真的（退化实现会把它做成「永远跳回原面板」）", () => {
    const src =
      readFileSync("src/main.ts", "utf-8") +
      "\n" +
      readFileSync("src/io/files.ts", "utf-8") +
      "\n" +
      readFileSync("src/io/files.ts", "utf-8");
    // 退化：不看落点，一律取第一个实例（修复前的写法）
    const degraded = src.replaceAll(
      "const inTarget =\n        targetPanelId !== undefined ? all.find((t) => t.panelId === targetPanelId) : undefined;",
      "const inTarget = undefined;",
    );
    expect(degraded, "退化后应不再有按落点挑实例的判据").not.toMatch(
      /const inTarget =[\s\S]{0,120}?targetPanelId/,
    );
    expect(src, "正向实现必须真的按落点挑实例").toMatch(
      /all\.find\(\(t\) => t\.panelId === targetPanelId\)/,
    );
  });
});

describe("B309 文件落到标签条：插进竖线那一格，别分屏", () => {
  beforeAll(async () => {
    // 上面那组已经把 main 装配起来了；这里再取一次只是幂等地拿到同一份模块图。
    await import("../src/main");
    await wait(30);
  });

  it("落到面板0 标签条最左 ⇒ 新标签插到最前，面板数不变", async () => {
    const before = tabNames(0);
    dropFiles(["c.md"], 5, 10); // 面板0 的标签条，x=5 = 第一个标签之前
    await wait(120);
    expect(panelEls().length, "落在标签条上不该分出第三块面板").toBe(2);
    expect(tabNames(0), "竖线画在最左 ⇒ 就插在最前").toEqual(["c.md", ...before]);
    expect(document.querySelector(".tab-insert"), "落地后要收掉指示线").toBeNull();
    expect(document.querySelector(".split-preview.show"), "不许留分屏预览的残影").toBeNull();
  });

  it("落下来的是已经开着的文件 ⇒ 只激活，不按竖线把它搬走", async () => {
    const order = tabNames(0);
    const count = allTabCount();
    dropFiles(["a.txt"], 5, 10);
    await wait(120);
    expect(allTabCount(), "复用不该新增标签").toBe(count);
    expect(tabNames(0), "复用也不该按落点搬动那个标签：用户拖的是文件，不是标签").toEqual(order);
  });

  it("落到面板1 的标签条 ⇒ 标签开在面板1，面板0 一枚不动", async () => {
    const keep = tabNames(0);
    dropFiles(["d.md"], 215, 10); // 面板1 的标签条（strip 桩：left 210、宽 200）
    await wait(120);
    expect(tabNames(0), "别的面板上的落点不许搬动这一块").toEqual(keep);
    expect(tabNames(1).at(-1), "落点面板追加到末尾").toBe("d.md");
    expect(panelEls().length).toBe(2);
  });
});

describe("B131 · 脏文档拖到另一面板：未保存状态与正文都得跟着走", () => {
  beforeAll(async () => {
    await import("../src/main");
    await wait(30);
  });

  it("先改后拖 ⇒ 两面板都显示带修改的正文，文档仍然标脏", async () => {
    // 新开一份 e.md（此前没开过），改一行制造未保存修改
    dropFiles(["e.md"], 100, 100); // 面板0 中央
    await wait(120);
    const { docs } = await import("../src/core/app-state");
    const doc = [...docs.values()].find((d) => d.name === "e.md");
    expect(doc, "e.md 应已注册为文档").toBeTruthy();

    const view = EditorView.findFromDOM(panelEls()[0].querySelector(".cm-editor") as HTMLElement);
    expect(view, "面板0 应显示 e.md 的编辑器").toBeTruthy();
    view!.dispatch({ changes: { from: 0, insert: "EDIT-" } });
    await wait(60);
    expect(docs.get(doc!.tabId)?.dirty, "编辑后应标脏").toBe(true);

    // 面板1 此刻的活动文档是 d.md（Markdown）—— 落到 .md 上会弹「打开 / 插入路径」菜单，
    // 先点回非 Markdown 的 a.txt 标签，让这发落点直接走打开路径。
    const aTab = Array.from(panelEls()[1].querySelectorAll(".tab")).find((el) =>
      el.textContent?.includes("a.txt"),
    ) as HTMLElement | undefined;
    expect(aTab, "面板1 应有 a.txt 标签").toBeTruthy();
    aTab!.click();
    await wait(60);
    const before = allTabCount();
    dropFiles(["e.md"], 310, 100); // 面板1 中央
    await wait(150);

    expect(allTabCount(), "落点不同应复制同源实例").toBe(before + 1);
    expect(docs.get(doc!.tabId)?.dirty, "拖放不能把脏标记抹掉").toBe(true);
    expect(shownFirstLineOf(0), "原实例保留未保存修改").toContain("EDIT-");
    expect(shownFirstLineOf(1), "新实例必须来自当前正文而不是磁盘").toContain("EDIT-");
  });
});
