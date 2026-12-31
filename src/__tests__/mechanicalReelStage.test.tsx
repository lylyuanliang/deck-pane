import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MechanicalReelStage } from "../components/MechanicalReelStage";
import type { LoadedPlugin } from "../shared/ipc";
import type { CardInstance } from "../shared/types";

function makeCard(
  id: string,
  title: string,
  pluginTypeId: string,
  lines: string[],
): CardInstance {
  const builtinKind =
    pluginTypeId === "container"
      ? "container"
      : pluginTypeId === "vault"
        ? "vault"
        : pluginTypeId === "notes"
          ? "notes"
          : null;
  return {
    id,
    kind: builtinKind ?? "plugin",
    title,
    pluginTypeId: builtinKind ? undefined : pluginTypeId,
    items: lines.map((line, index) => ({
      id: `${id}-${index}`,
      type: "note",
      title: line,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    })),
    hidden: false,
    pinnedInDrawer: false,
    desktopLayout: { xPct: 0, yPct: 0, width: 160, height: 120 },
    drawerOrder: 0,
  };
}

const CARDS: CardInstance[] = [
  makeCard("organizer", "桌面整理", "desktop-organizer", []),
  makeCard("todo", "待办清单", "todo-list", ["完成设计稿", "准备会议资料"]),
  makeCard("commands", "快捷命令", "quick-commands", ["一键截图"]),
  makeCard("mail", "邮箱", "mail", ["产品评审反馈"]),
  makeCard("notes", "便签", "notes", ["下午三点与产品组"]),
];

const QUEUE7: CardInstance[] = [
  ...CARDS,
  makeCard("c1", "日历", "calendar", ["周会"]),
  makeCard("c2", "监控", "system-monitor", ["CPU 32%"]),
  makeCard("c3", "剪贴板", "clipboard", ["最新复制"]),
  makeCard("c4", "密码保险箱", "vault", []),
  makeCard("c5", "提醒", "reminder-board", ["喝水"]),
];

function dataTransferStub() {
  return {
    effectAllowed: "",
    dropEffect: "",
    setData: () => undefined,
    getData: () => "",
  };
}

function makePlugin(id: string, typeId: string, title: string): LoadedPlugin {
  return {
    manifest: {
      apiVersion: "1.0",
      id,
      name: title,
      version: "1.0.0",
      permissions: [],
      contributes: {
        cardTypes: [{ typeId, title, entry: "", defaultSize: { width: 420, height: 320 } }],
      },
    },
    pluginDir: "",
    themes: [],
    source: id.startsWith("builtin.") ? "builtin" : "user",
  };
}

const PLUGINS: LoadedPlugin[] = [
  makePlugin("builtin.desktop-organizer", "desktop-organizer", "桌面快捷整理"),
  makePlugin("builtin.todo", "todo-list", "Todo 待办"),
  makePlugin("builtin.commands", "quick-commands", "快捷命令台"),
  makePlugin("builtin.mail", "mail", "邮箱聚合"),
];

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.useRealTimers();
});

describe("MechanicalReelStage", () => {
  it("用真实卡片数据渲染左踏板与轮缘槽位，并支持点击/方向键/滚轮/样式切换", () => {
    const { container } = render(
      <MechanicalReelStage
        cards={CARDS}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
      />,
    );

    const trayTitles = Array.from(container.querySelectorAll(".mr-tray-text-card h2")).map(
      (node) => node.textContent,
    );
    expect(trayTitles).toEqual(["桌面整理", "待办清单", "快捷命令"]);

    const slots = Array.from(container.querySelectorAll<HTMLElement>(".mr-slot-card"));
    expect(slots.length).toBe(2);
    const focus = container.querySelector(".mr-slot-card.focus");
    expect(focus?.getAttribute("data-card-id")).toBe("mail");
    expect(focus?.textContent).toContain("邮箱");
    // 使用宿主真实卡片组件（内嵌只读预览模式）而不是摘要 DOM
    expect(focus?.querySelector('[data-td-card="mail"]')).toBeTruthy();
    expect(focus?.querySelector('[data-td-preview="true"]')).toBeTruthy();
    expect(focus?.querySelector(".mr-slot-title")).toBeNull();

    // 点击邻卡 → 焦点切换
    const notes = slots.find((node) => node.textContent?.includes("便签"));
    expect(notes).toBeTruthy();
    fireEvent.click(notes!);
    expect(container.querySelector(".mr-slot-card.focus")?.textContent).toContain("便签");
    expect(window.localStorage.getItem("td_mechanical_reel_focus")).toBe("notes");

    // 方向键轮转焦点（首尾循环）
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(container.querySelector(".mr-slot-card.focus")?.textContent).toContain("邮箱");
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(container.querySelector(".mr-slot-card.focus")?.textContent).toContain("便签");

    // 右侧滚轮轮转焦点（卡片队列首尾循环）
    fireEvent.wheel(window, { deltaY: 120, clientX: 1000 });
    expect(container.querySelector(".mr-slot-card.focus")?.textContent).toContain("邮箱");

    // 水车/摩天轮/胶片卷已封存隐藏，样式切换按钮整体不显示
    expect(container.querySelector(".mr-style-switch")).toBeNull();
    expect(container.querySelector(".mechanical-reel")?.getAttribute("data-mechanical-reel")).toBe(
      "cardstack",
    );
  });

  it("实时窗口只渲染焦点 ±2（最多 5 张）并保持首尾循环", () => {
    const { container } = render(
      <MechanicalReelStage cards={QUEUE7} viewportWidth={1376} viewportHeight={768} />,
    );
    // 3 张踏板 + 7 张队列，但轮缘只渲染 ±2 共 5 张
    expect(container.querySelectorAll(".mr-tray-text-card").length).toBe(3);
    expect(container.querySelectorAll(".mr-slot-card").length).toBe(5);
    expect(container.querySelectorAll(".mr-slot-card.focus").length).toBe(1);
    const rels = Array.from(container.querySelectorAll<HTMLElement>(".mr-slot-card")).map((n) =>
      Number(n.dataset.rel),
    );
    expect(rels.sort((a, b) => a - b)).toEqual([-2, -1, 0, 1, 2]);

    // 焦点在队首（邮箱）时向上翻 → 队尾（提醒），向下翻回队首
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(container.querySelector(".mr-slot-card.focus")?.textContent).toContain("提醒");
    expect(container.querySelectorAll(".mr-slot-card").length).toBe(5);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(container.querySelector(".mr-slot-card.focus")?.textContent).toContain("邮箱");
  });

  it("卡栈滚轮直接轮转卡片，不先滚动卡内文字，缩略层只读且不接收指针事件", () => {
    const cards = [
      ...CARDS.slice(0, 3),
      makeCard("tools", "开发工具 & 入口", "container", [
        "ClashCheckup.exe",
        "unriddle.exe",
        "workspace",
      ]),
      makeCard("notes", "便签", "notes", ["下午三点与产品组"]),
    ];
    const { container } = render(
      <MechanicalReelStage
        cards={cards}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
      />,
    );
    const focus = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focus.dataset.cardId).toBe("tools");
    expect(focus.querySelector(".mr-slot-body")).toBeNull();
    const scope = focus.querySelector<HTMLElement>(".mr-real-card-scope")!;
    expect(scope).toBeTruthy();
    expect(scope.inert).toBe(true);
    expect(focus.textContent).toContain("ClashCheckup.exe");

    // 卡栈当前优先让滚轮驱动卡片轮转；缩略层 pointer-events:none，事件目标仍是槽位卡
    const prevented = fireEvent.wheel(focus, { deltaY: 120, clientX: 1200 });
    expect(prevented).toBe(false);
    expect(container.querySelector(".mr-slot-card.focus")?.getAttribute("data-card-id")).toBe(
      "notes",
    );
  });

  it("搜索下拉展示标题/摘要，回车聚焦队列卡并高亮", () => {
    const { container } = render(
      <MechanicalReelStage cards={CARDS} viewportWidth={1376} viewportHeight={768} />,
    );
    fireEvent.keyDown(window, { key: "/" });
    const input = container.querySelector<HTMLInputElement>(".mr-search input")!;
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "便签" } });
    const results = Array.from(container.querySelectorAll(".mr-search-result-title")).map(
      (node) => node.textContent,
    );
    expect(results).toEqual(["便签"]);
    expect(container.querySelector(".mr-search-result-summary")?.textContent).toContain(
      "下午三点与产品组",
    );

    fireEvent.keyDown(input, { key: "Enter" });
    expect(container.querySelector(".mr-slot-card.focus")?.textContent).toContain("便签");
    expect(container.querySelector(".mr-slot-card.focus.is-highlight")).toBeTruthy();
    // 选中结果后搜索框收起、恢复横杆机械按钮
    expect(
      container.querySelector(".mr-search-wrap")?.classList.contains("is-open"),
    ).toBe(false);
    expect(
      container.querySelector(".mr-beam-controls")?.classList.contains("is-hidden"),
    ).toBe(false);
    expect(container.querySelectorAll(".mr-beam-controls button")).toHaveLength(3);

    // 再次按 / 展开搜索，输入框为空；Esc 收起搜索
    fireEvent.keyDown(window, { key: "/" });
    const input2 = container.querySelector<HTMLInputElement>(".mr-search input")!;
    expect(input2.value).toBe("");
    fireEvent.change(input2, { target: { value: "邮箱" } });
    expect(container.querySelectorAll(".mr-search-result").length).toBe(1);
    fireEvent.keyDown(input2, { key: "Escape" });
    expect(
      container.querySelector(".mr-search-wrap")?.classList.contains("is-open"),
    ).toBe(false);
  });

  it("左区卡槽拖拽重排、跨区拖入轮盘并持久化 zone/order", () => {
    const { container } = render(
      <MechanicalReelStage cards={CARDS} viewportWidth={1376} viewportHeight={768} />,
    );
    const slot2Card = container.querySelector<HTMLElement>(
      '.mr-free-slot[data-slot="2"] .mr-tray-text-card',
    )!;
    const slot0 = container.querySelector<HTMLElement>('.mr-free-slot[data-slot="0"]')!;

    fireEvent.dragStart(slot2Card, { dataTransfer: dataTransferStub() });
    fireEvent.dragOver(slot0, { dataTransfer: dataTransferStub() });
    fireEvent.drop(slot0, { dataTransfer: dataTransferStub() });
    const reordered = Array.from(container.querySelectorAll(".mr-tray-text-card h2")).map(
      (node) => node.textContent,
    );
    expect(reordered).toEqual(["快捷命令", "桌面整理", "待办清单"]);
    const storedAfterReorder = JSON.parse(
      window.localStorage.getItem("td_mechanical_reel_layout_v1")!,
    );
    expect(storedAfterReorder.tray).toEqual(["commands", "organizer", "todo"]);
    expect(storedAfterReorder.queue).toEqual(["mail", "notes"]);

    // 把第一张踏板卡拖到轮盘区域：zone 从 tray 迁到 queue 队尾
    const firstTrayCard = container.querySelector<HTMLElement>(
      '.mr-free-slot[data-slot="0"] .mr-tray-text-card',
    )!;
    const wheelZone = container.querySelector<HTMLElement>(".mr-wheel-zone")!;
    fireEvent.dragStart(firstTrayCard, { dataTransfer: dataTransferStub() });
    fireEvent.dragOver(wheelZone, { dataTransfer: dataTransferStub() });
    fireEvent.drop(wheelZone, { dataTransfer: dataTransferStub() });
    const trayAfter = Array.from(container.querySelectorAll(".mr-tray-text-card h2")).map(
      (node) => node.textContent,
    );
    expect(trayAfter).toEqual(["桌面整理", "待办清单"]);
    const storedAfterZone = JSON.parse(
      window.localStorage.getItem("td_mechanical_reel_layout_v1")!,
    );
    expect(storedAfterZone.queue).toEqual(["mail", "notes", "commands"]);
    // 跨区后踏板只保留 2 张，剩余槽位为空槽
    expect(container.querySelectorAll(".mr-free-slot--empty").length).toBe(1);
  });

  it("踏板悬停/聚焦/拖拽时立起，移出后回落", () => {
    const { container } = render(
      <MechanicalReelStage cards={CARDS} viewportWidth={1376} viewportHeight={768} />,
    );
    const pedal = container.querySelector<HTMLElement>(".mr-pedal")!;
    expect(pedal.className).not.toContain("is-raised");
    fireEvent.pointerEnter(pedal);
    expect(pedal.className).toContain("is-raised");
    fireEvent.pointerLeave(pedal);
    expect(pedal.className).not.toContain("is-raised");

    // 拖拽左区卡片时保持立起
    const card = container.querySelector<HTMLElement>('.mr-free-slot .mr-tray-text-card')!;
    fireEvent.dragStart(card, { dataTransfer: dataTransferStub() });
    expect(container.querySelector(".mr-pedal")?.className).toContain("is-raised");
    fireEvent.dragEnd(card, { dataTransfer: dataTransferStub() });
    expect(container.querySelector(".mr-pedal")?.className).not.toContain("is-raised");
  });

  it("切焦点时不重排槽位卡片 DOM，卡片本体保持同一节点并沿槽位 transform 切换", () => {
    const cards = [
      ...CARDS.slice(0, 3),
      makeCard("tools", "开发工具 & 入口", "container", [
        "ClashCheckup.exe",
        "unriddle.exe",
        "workspace",
      ]),
      makeCard("notes", "随笔速记", "notes", []),
      makeCard("buddy", "像素小搭子", "pixel-buddy", []),
      makeCard("mail", "邮箱聚合", "mail", []),
      makeCard("vault", "密钥保险箱", "vault", []),
    ];
    const { container } = render(
      <MechanicalReelStage cards={cards} viewportWidth={1376} viewportHeight={768} />,
    );
    const slotNodes = () =>
      Array.from(container.querySelectorAll<HTMLElement>(".mr-slot-card"));
    const before = slotNodes();
    const beforeIds = before.map((node) => node.dataset.cardId);
    const beforeMap = new Map(before.map((node) => [node.dataset.cardId!, node]));
    const beforeTransform = new Map(
      before.map((node) => [node.dataset.cardId!, node.style.transform]),
    );

    fireEvent.keyDown(window, { key: "ArrowDown" });

    const after = slotNodes();
    // 队列顺序稳定（不按 |rel| 重排 DOM），避免 React insertBefore 打断新焦点卡的过渡
    expect(after.map((node) => node.dataset.cardId)).toEqual(beforeIds);
    for (const node of after) {
      expect(beforeMap.get(node.dataset.cardId!)).toBe(node);
    }
    // 卡片本体的槽位 transform 真实变化（不是只换文字）
    const focusAfter = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focusAfter.dataset.cardId).toBe("notes");
    expect(focusAfter.style.transform).not.toBe(beforeTransform.get("notes"));
    expect(focusAfter.style.transform).toContain("scale(1.000)");
    const previousFocus = container.querySelector<HTMLElement>('[data-card-id="tools"]')!;
    expect(previousFocus.style.transform).not.toBe(beforeTransform.get("tools"));
    expect(previousFocus.style.transform).toContain("scale(0.840)");
  });

  it("缩略层用宿主真实卡片组件渲染，hover 显示卡栈金边瓷卡完整卡片浮层", () => {
    const organizer = makeCard("organizer", "桌面整理", "desktop-organizer", []);
    const todoTray = makeCard("todo", "待办清单", "todo-list", []);
    const commandsTray = makeCard("commands", "快捷命令", "quick-commands", []);
    const tools = makeCard("tools", "开发工具 & 入口", "container", [
      "ClashCheckup.exe",
      "unriddle.exe",
      "workspace",
    ]);
    const todoCard = makeCard("todo2", "待办", "todo-list", []);
    todoCard.pluginConfig = {
      defaultFilter: "all",
      todos: [
        { id: "t1", text: "完成设计稿", priority: "high", done: false },
        { id: "t2", text: "准备会议资料", priority: "medium", done: true },
      ],
    };
    const commandsCard = makeCard("commands2", "快捷命令", "quick-commands", []);
    commandsCard.pluginConfig = {
      commands: [
        { id: "c1", label: "工具坞插件发布", command: "echo 1" },
        { id: "c2", label: "npm登录", command: "echo 2" },
      ],
    };
    const notes = makeCard("notes", "随笔速记", "notes", []);

    const { container } = render(
      <MechanicalReelStage
        cards={[organizer, todoTray, commandsTray, tools, todoCard, commandsCard, notes]}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
      />,
    );

    // 左托架 3 卡 + 右卡栈 4 卡全部渲染宿主真实 CardShell（内嵌只读模式），不再有摘要 DOM
    expect(container.querySelectorAll(".mr-real-card-scope").length).toBe(7);
    expect(container.querySelectorAll('[data-td-preview="true"]').length).toBe(7);
    expect(container.querySelectorAll(".mr-slot-title").length).toBe(0);
    expect(container.querySelectorAll(".mr-slot-body").length).toBe(0);

    // 焦点容器卡：真实 TileGrid 渲染 3 个条目块
    const focus = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focus.getAttribute("data-card-id")).toBe("tools");
    expect(focus.querySelector('[data-td-card="container"]')).toBeTruthy();
    expect(focus.textContent).toContain("ClashCheckup.exe");
    expect(focus.textContent).toContain("unriddle.exe");
    expect(focus.textContent).toContain("workspace");

    // 待办卡：真实 Todo 组件读取 pluginConfig.todos（含已完成项）
    fireEvent.click(container.querySelector('.mr-slot-card[data-card-id="todo2"]')!);
    let focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focusCard.getAttribute("data-card-id")).toBe("todo2");
    expect(focusCard.querySelector('[data-td-card="todo-list"]')).toBeTruthy();
    expect(focusCard.querySelector('[data-testid="todo-tab-once"]')).toBeTruthy();
    expect(focusCard.textContent).toContain("完成设计稿");
    expect(focusCard.textContent).toContain("准备会议资料");

    // 快捷命令卡：真实命令组件读取 pluginConfig.commands 的 label
    fireEvent.click(container.querySelector('.mr-slot-card[data-card-id="commands2"]')!);
    focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focusCard.getAttribute("data-card-id")).toBe("commands2");
    expect(focusCard.querySelector('[data-td-card="quick-commands"]')).toBeTruthy();
    expect(focusCard.textContent).toContain("工具坞插件发布");
    expect(focusCard.textContent).toContain("npm登录");

    vi.useFakeTimers();
    const advance = (ms: number) => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    };
    const getPreview = () => container.querySelector<HTMLElement>(".mr-hover-preview:not(.is-closing)");
    const previewId = () => getPreview()?.getAttribute("data-preview-card-id") ?? null;
    const previewCenter = () => {
      const node = getPreview()!;
      return [
        parseFloat(node.style.left) + parseFloat(node.style.width) / 2,
        parseFloat(node.style.top) + parseFloat(node.style.height) / 2,
      ];
    };
    const trayCard = container.querySelector<HTMLElement>(
      '.mr-free-slot[data-slot="0"] .mr-tray-text-card',
    )!;

    // 1) hover 右卡栈焦点卡：金边瓷卡完整卡片浮层，且统一居中于舞台 (688, 384)
    fireEvent.pointerEnter(focusCard);
    let preview = getPreview()!;
    expect(preview).toBeTruthy();
    expect(preview.getAttribute("data-preview-card-id")).toBe("commands2");
    expect(preview.getAttribute("data-hit-region")).toBe("card");
    expect(preview.querySelector('[data-td-card="quick-commands"]')).toBeTruthy();
    expect(preview.querySelector('[data-td-preview="true"]')).toBeTruthy();
    expect(preview.textContent).toContain("工具坞插件发布");
    expect(previewCenter()).toEqual([688, 384]);

    // 右卡栈只有焦点（中间）卡能触发预览；相邻模糊卡悬停不切换预览
    const toolsCard = container.querySelector<HTMLElement>('.mr-slot-card[data-card-id="tools"]')!;
    fireEvent.pointerEnter(toolsCard);
    expect(container.querySelectorAll(".mr-hover-preview:not(.is-closing)")).toHaveLength(1);
    expect(previewId()).toBe("commands2");
    expect(previewCenter()).toEqual([688, 384]);

    // 离开卡片不立即关闭（hover-intent 宽限），无进入则延迟后关闭
    fireEvent.pointerLeave(focusCard);
    expect(previewId()).toBe("commands2");
    advance(360);
    expect(getPreview()).toBeNull();

    // 2) 左托架卡 hover：预览靠近左侧；离开源卡后跨间隙移入预览保持不消失
    fireEvent.pointerEnter(trayCard);
    expect(previewId()).toBe("organizer");
    preview = getPreview()!;
    expect(preview.querySelector('[data-td-card="desktop-organizer"]')).toBeTruthy();
    expect(preview.textContent).toContain("桌面整理");
    expect(parseFloat(preview.style.left)).toBe(520);
    fireEvent.pointerLeave(trayCard);
    advance(100); // 跨间隙途中，宽限期内预览仍在
    expect(previewId()).toBe("organizer");
    fireEvent.pointerEnter(getPreview()!);
    advance(500); // 进入预览后保持打开
    expect(previewId()).toBe("organizer");
    fireEvent.pointerLeave(getPreview()!);
    expect(previewId()).toBe("organizer");
    advance(220); // 离开预览后延迟关闭
    expect(getPreview()).toBeNull();

    // 3) Esc 立即关闭
    fireEvent.pointerEnter(trayCard);
    fireEvent.pointerEnter(getPreview()!);
    expect(previewId()).toBe("organizer");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(getPreview()).toBeNull();

    // 2b) 路径宽限：从源卡慢速移向（居中）放大预览，只要指针在源卡↔预览包围盒内就不提前关闭
    fireEvent.pointerEnter(trayCard);
    const sourceRectStub = {
      left: 100, top: 100, right: 300, bottom: 200, width: 200, height: 100, x: 100, y: 100,
    } as DOMRect;
    const previewRectStub = {
      left: 500, top: 50, right: 900, bottom: 450, width: 400, height: 400, x: 500, y: 50,
    } as DOMRect;
    Object.defineProperty(trayCard, "getBoundingClientRect", {
      configurable: true,
      value: () => sourceRectStub,
    });
    Object.defineProperty(getPreview()!, "getBoundingClientRect", {
      configurable: true,
      value: () => previewRectStub,
    });
    const moveAt = (clientX: number, clientY: number) => {
      act(() => {
        container
          .querySelector(".mr-stage")!
          .dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX, clientY }));
      });
    };
    fireEvent.pointerLeave(trayCard);
    moveAt(400, 150);
    advance(1000);
    expect(previewId()).toBe("organizer");
    moveAt(50, 700);
    advance(400);
    expect(getPreview()).toBeNull();

    // 4) 单浮层保证：卡栈卡→托架卡（含旧卡迟到 pointerleave）始终只有一个浮层且不误清
    fireEvent.pointerEnter(focusCard);
    expect(container.querySelectorAll(".mr-hover-preview:not(.is-closing)")).toHaveLength(1);
    fireEvent.pointerEnter(trayCard);
    expect(container.querySelectorAll(".mr-hover-preview:not(.is-closing)")).toHaveLength(1);
    expect(previewId()).toBe("organizer");
    fireEvent.pointerLeave(focusCard);
    advance(400); // 旧卡迟到 leave 因当前浮层已切换而被忽略
    expect(previewId()).toBe("organizer");
    // 反向：托架卡→卡栈卡
    fireEvent.pointerEnter(focusCard);
    expect(container.querySelectorAll(".mr-hover-preview:not(.is-closing)")).toHaveLength(1);
    expect(previewId()).toBe("commands2");
    fireEvent.pointerLeave(trayCard);
    advance(400);
    expect(previewId()).toBe("commands2");

    // 5) 空白区不触发 hover；已有浮层移入舞台空白后在宽限期结束关闭；离开舞台立即清除
    fireEvent.pointerMove(container.querySelector(".mr-stage")!);
    expect(previewId()).toBe("commands2");
    advance(360);
    expect(getPreview()).toBeNull();
    expect(container.querySelector(".mr-stage")?.getAttribute("data-hover-preview")).toBe("false");
    fireEvent.pointerMove(container.querySelector(".mr-stage")!);
    expect(getPreview()).toBeNull();
    fireEvent.pointerEnter(trayCard);
    expect(previewId()).toBe("organizer");
    fireEvent.pointerMove(document.body);
    expect(getPreview()).toBeNull();

    // 6) 窗口失焦 / 指针移出窗口 → 立即清除
    fireEvent.pointerEnter(trayCard);
    expect(previewId()).toBe("organizer");
    fireEvent.blur(window);
    expect(getPreview()).toBeNull();
    fireEvent.pointerEnter(trayCard);
    expect(previewId()).toBe("organizer");
    fireEvent.mouseOut(document.body);
    expect(getPreview()).toBeNull();

    // 7) 浮层不阻挡滚轮：hover 时滚轮仍切换焦点并立即清除浮层
    fireEvent.pointerEnter(focusCard);
    expect(previewId()).toBe("commands2");
    const beforeWheelFocus = container.querySelector(".mr-slot-card.focus")?.getAttribute("data-card-id");
    fireEvent.wheel(focusCard, { deltaY: 120, clientX: 1200 });
    expect(container.querySelector(".mr-slot-card.focus")?.getAttribute("data-card-id")).not.toBe(
      beforeWheelFocus,
    );
    expect(getPreview()).toBeNull();

    // 8) 指针位于放大预览上时滚轮只留给预览内部内容，不轮转卡栈、不关闭预览
    const focusNow = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    const focusBeforePreviewWheel = focusNow.getAttribute("data-card-id");
    fireEvent.pointerMove(focusNow);
    fireEvent.pointerEnter(focusNow);
    expect(getPreview()).not.toBeNull();
    fireEvent.wheel(getPreview()!, { deltaY: 120, clientX: 600 });
    expect(getPreview()).not.toBeNull();
    expect(container.querySelector(".mr-slot-card.focus")?.getAttribute("data-card-id")).toBe(
      focusBeforePreviewWheel,
    );

    // 9) 开始拖拽 → 浮层立即清除
    const trayDragCard = container.querySelector<HTMLElement>(
      '.mr-free-slot[data-slot="1"] .mr-tray-text-card',
    )!;
    fireEvent.pointerMove(trayDragCard);
    fireEvent.pointerEnter(trayDragCard);
    expect(getPreview()).not.toBeNull();
    fireEvent.dragStart(trayDragCard, { dataTransfer: dataTransferStub() });
    expect(getPreview()).toBeNull();
    fireEvent.dragEnd(trayDragCard, { dataTransfer: dataTransferStub() });
  });

  it("空白区域不注册宿主命中区，仅真实卡片与搜索控件可命中/触发 hover", () => {
    const { container } = render(
      <MechanicalReelStage
        cards={CARDS}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
      />,
    );
    // 大范围空白容器不得带 data-hit-region（否则 Tauri 窗口在空白区不穿透、右键无法回桌面）
    expect(container.querySelector(".mr-wheel-catcher")?.hasAttribute("data-hit-region")).toBe(false);
    expect(container.querySelector(".mr-wheel-zone")?.hasAttribute("data-hit-region")).toBe(false);
    expect(container.querySelector(".mr-pedal")?.hasAttribute("data-hit-region")).toBe(false);
    expect(container.querySelector(".mr-slot-layer")?.hasAttribute("data-hit-region")).toBe(false);
    // 真实卡片与机械按钮/搜索控件保留命中区；搜索默认收起为横杆机械按钮
    expect(container.querySelectorAll('.mr-slot-card[data-hit-region="card"]').length).toBe(2);
    expect(container.querySelectorAll('.mr-tray-text-card[data-hit-region="card"]').length).toBe(3);
    expect(
      container.querySelector(".mr-search-wrap")?.classList.contains("is-open"),
    ).toBe(false);
    const beamButtons = [...container.querySelectorAll<HTMLButtonElement>(".mr-beam-controls button")];
    expect(beamButtons).toHaveLength(3);
    expect(beamButtons.every((btn) => btn.getAttribute("data-hit-region") === "orb")).toBe(true);

    // 空白处指针移动不产生任何 hover 浮层
    fireEvent.pointerMove(container.querySelector(".mr-wheel-catcher")!);
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeNull();
    expect(container.querySelector(".mr-stage")?.getAttribute("data-hover-preview")).toBe("false");
  });

  it("hover 预览期间注册源卡↔预览命中走廊", () => {
    vi.useFakeTimers();
    const { container } = render(
      <MechanicalReelStage
        cards={CARDS}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
      />,
    );

    // 真实布局几何：舞台 1376×768；焦点卡在右卡栈 (1034,274,252,222)，放大预览居中 (688,384)
    const fakeRect = (left: number, top: number, width: number, height: number) =>
      ({
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    const stage = container.querySelector<HTMLElement>(".mr-stage")!;
    Object.defineProperty(stage, "getBoundingClientRect", {
      configurable: true,
      value: () => fakeRect(0, 0, 1376, 768),
    });
    const focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    const focusId = focusCard.getAttribute("data-card-id");
    Object.defineProperty(focusCard, "getBoundingClientRect", {
      configurable: true,
      value: () => fakeRect(1034, 274, 252, 222),
    });

    // 未 hover 时不存在走廊命中区
    expect(container.querySelector(".mr-hover-corridor")).toBeNull();
    fireEvent.pointerEnter(focusCard);
    const preview = container.querySelector<HTMLElement>(".mr-hover-preview:not(.is-closing)")!;
    expect(preview.getAttribute("data-preview-card-id")).toBe(focusId);
    const corridor = container.querySelector<HTMLElement>(".mr-hover-corridor")!;
    expect(corridor).toBeTruthy();
    expect(corridor.getAttribute("data-hit-region")).toBe("card");
    const cLeft = parseFloat(corridor.style.left);
    const cTop = parseFloat(corridor.style.top);
    const cRight = cLeft + parseFloat(corridor.style.width);
    const cBottom = cTop + parseFloat(corridor.style.height);
    // 走廊覆盖源卡↔预览之间的空白间隙 (x≈965,y=384)，但不会铺满整个舞台
    expect(cLeft).toBeLessThan(965);
    expect(cRight).toBeGreaterThan(965);
    expect(cTop).toBeLessThanOrEqual(384);
    expect(cBottom).toBeGreaterThanOrEqual(384);
    expect(parseFloat(corridor.style.width)).toBeLessThan(1376);
    expect(parseFloat(corridor.style.height)).toBeLessThan(768);

    // 穿透切换产生的合成 mouseout（relatedTarget=null）：走廊内不误清，走廊外才清
    Object.defineProperty(preview, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        fakeRect(
          parseFloat(preview.style.left),
          parseFloat(preview.style.top),
          parseFloat(preview.style.width),
          parseFloat(preview.style.height),
        ),
    });
    act(() => {
      document.body.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, clientX: 965, clientY: 384 }),
      );
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeTruthy();
    act(() => {
      document.body.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, clientX: 20, clientY: 20 }),
      );
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeNull();
    expect(container.querySelector(".mr-hover-corridor")).toBeNull();

    // 预览关闭后走廊命中区立即移除，不长期占用空白区
    fireEvent.pointerEnter(focusCard);
    expect(container.querySelector(".mr-hover-corridor")).toBeTruthy();
    fireEvent.pointerLeave(focusCard);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeNull();
    expect(container.querySelector(".mr-hover-corridor")).toBeNull();
  });

  it("hover 放大预览可交互：解除 inert/指针拦截，点击内容触发真实回调，滚轮不轮转卡栈", () => {
    const onUpdateCard = vi.fn();
    const onUpdateLayout = vi.fn();
    const onDeleteCard = vi.fn();
    const organizer = makeCard("organizer", "桌面整理", "desktop-organizer", []);
    const todoTray = makeCard("todo", "待办清单", "todo-list", []);
    const commandsTray = makeCard("commands", "快捷命令", "quick-commands", []);
    const editable = makeCard("todo-live", "待办", "todo-list", []);
    editable.pluginConfig = {
      defaultFilter: "all",
      todos: [{ id: "t1", text: "完成设计稿", priority: "medium", done: false }],
    };
    const { container } = render(
      <MechanicalReelStage
        cards={[organizer, todoTray, commandsTray, editable]}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
        onUpdateCard={onUpdateCard}
        onUpdateLayout={onUpdateLayout}
        onDeleteCard={onDeleteCard}
      />,
    );
    const focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focusCard.getAttribute("data-card-id")).toBe("todo-live");
    fireEvent.pointerEnter(focusCard);

    // 缩小层仍为只读 inert
    const thumbScope = container.querySelector<HTMLElement>(
      ".mr-real-card-scope:not(.is-interactive)",
    )!;
    expect(thumbScope.classList.contains("is-interactive")).toBe(false);
    expect(thumbScope.inert).toBe(true);

    // 放大预览为可交互实例：非 inert、可点击按钮/输入
    const preview = container.querySelector<HTMLElement>(".mr-hover-preview:not(.is-closing)")!;
    const interactiveScope = preview.querySelector<HTMLElement>(
      ".mr-real-card-scope.is-interactive",
    )!;
    expect(interactiveScope).toBeTruthy();
    expect(interactiveScope.inert).toBe(false);
    expect(interactiveScope.getAttribute("aria-hidden")).toBeNull();
    expect(interactiveScope.getAttribute("data-interactive")).toBe("true");

    const checkbox = preview.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).toBeTruthy();
    fireEvent.click(checkbox);
    expect(onUpdateCard).toHaveBeenCalledTimes(1);
    const updated = onUpdateCard.mock.calls[0][0] as CardInstance;
    expect(updated.id).toBe("todo-live");
    const todoConfig = updated.pluginConfig as
      | { todos?: Array<{ done?: boolean }> }
      | undefined;
    expect(todoConfig?.todos?.[0]?.done).toBe(true);

    // 滚轮在放大卡上：不轮转焦点卡、不关闭预览
    fireEvent.wheel(preview, { deltaY: 120, clientX: 688 });
    expect(container.querySelector(".mr-slot-card.focus")?.getAttribute("data-card-id")).toBe(
      "todo-live",
    );
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeTruthy();
  });

  it("hover 放大预览恢复头部操作区：额外操作/折叠/卡片选项只在可交互层渲染，缩略层仍隐藏", () => {
    const onUpdateCard = vi.fn();
    const organizer = makeCard("organizer", "桌面整理", "desktop-organizer", []);
    const todoTray = makeCard("todo", "待办清单", "todo-list", []);
    const commandsTray = makeCard("commands", "快捷命令", "quick-commands", []);
    const tools = makeCard("tools", "开发工具 & 入口", "container", ["ClashCheckup.exe"]);
    const { container } = render(
      <MechanicalReelStage
        cards={[organizer, todoTray, commandsTray, tools]}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
        onUpdateCard={onUpdateCard}
      />,
    );
    const focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focusCard.getAttribute("data-card-id")).toBe("tools");

    // 缩略层只读：不渲染头部操作区与容器卡的「卡片设置」齿轮
    const thumbScope = focusCard.querySelector<HTMLElement>(".mr-real-card-scope")!;
    expect(thumbScope.querySelector('[data-testid="card-header-actions"]')).toBeNull();
    expect(thumbScope.querySelector('button[title="卡片设置"]')).toBeNull();

    fireEvent.pointerEnter(focusCard);
    const preview = container.querySelector<HTMLElement>(".mr-hover-preview:not(.is-closing)")!;
    const interactiveScope = preview.querySelector<HTMLElement>(
      ".mr-real-card-scope.is-interactive",
    )!;
    const actions = interactiveScope.querySelector<HTMLElement>(
      '[data-testid="card-header-actions"]',
    );
    expect(actions).toBeTruthy();
    expect(actions!.className).toContain("opacity-100");
    // 容器卡 extraHeaderActions 的「卡片设置」齿轮、折叠按钮、卡片选项菜单恢复
    const settingsButton = interactiveScope.querySelector<HTMLButtonElement>(
      'button[title="卡片设置"]',
    );
    expect(settingsButton).toBeTruthy();
    const collapseButton = interactiveScope.querySelector<HTMLButtonElement>(
      '[data-testid="card-collapse-toggle-tools"]',
    );
    expect(collapseButton).toBeTruthy();
    expect(interactiveScope.querySelector('button[title="卡片选项"]')).toBeTruthy();

    // 折叠真实生效：回调收到 collapsed=true
    fireEvent.click(collapseButton!);
    expect(onUpdateCard).toHaveBeenCalledTimes(1);
    expect((onUpdateCard.mock.calls[0][0] as CardInstance).collapsed).toBe(true);

    // 头部齿轮可打开卡片设置弹窗（ModalPortal 挂载到 body）
    fireEvent.click(settingsButton!);
    expect(document.body.textContent).toContain("开发工具 & 入口 · 设置");
  });

  it("放大预览内二级弹窗打开期间，失焦/可见性变化/指针离开/方向键都不关闭预览", async () => {
    const cards = [
      makeCard("organizer", "桌面整理", "desktop-organizer", []),
      makeCard("todo", "待办清单", "todo-list", []),
      makeCard("commands", "快捷命令", "quick-commands", []),
      makeCard("notes", "便签", "notes", ["下午三点与产品组"]),
    ];
    const { container } = render(
      <MechanicalReelStage
        cards={cards}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
      />,
    );
    const focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    expect(focusCard.dataset.cardId).toBe("notes");
    fireEvent.pointerEnter(focusCard);
    const preview = container.querySelector<HTMLElement>(
      ".mr-hover-preview:not(.is-closing)",
    )!;
    expect(preview).toBeTruthy();

    const newNoteButton = await waitFor(() => {
      const btn = preview.querySelector<HTMLButtonElement>(
        'button[title="新建长篇随笔"]',
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(newNoteButton);
    const noteForm = screen
      .getByText("新建 Markdown 随笔")
      .closest('[role="dialog"]') as HTMLElement;
    expect(noteForm).toBeTruthy();

    act(() => {
      window.dispatchEvent(new Event("blur"));
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("pointerleave"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeTruthy();
    expect(screen.getByText("新建 Markdown 随笔")).toBeTruthy();

    // 用户手动关闭二级弹窗后，放大预览仍保留
    fireEvent.click(within(noteForm).getByRole("button", { name: "完成" }));
    expect(screen.queryByText("新建 Markdown 随笔")).toBeNull();
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeTruthy();
  });

  it("点击放大卡内 iframe 触发 window blur 时，指针仍在预览/走廊内不关闭预览", () => {
    vi.useFakeTimers();
    const { container } = render(
      <MechanicalReelStage
        cards={CARDS}
        viewportWidth={1376}
        viewportHeight={768}
        plugins={PLUGINS}
      />,
    );
    const fakeRect = (left: number, top: number, width: number, height: number) =>
      ({
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    const stage = container.querySelector<HTMLElement>(".mr-stage")!;
    Object.defineProperty(stage, "getBoundingClientRect", {
      configurable: true,
      value: () => fakeRect(0, 0, 1376, 768),
    });
    const focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    Object.defineProperty(focusCard, "getBoundingClientRect", {
      configurable: true,
      value: () => fakeRect(1034, 274, 252, 222),
    });
    fireEvent.pointerEnter(focusCard);
    const preview = container.querySelector<HTMLElement>(".mr-hover-preview:not(.is-closing)")!;
    Object.defineProperty(preview, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        fakeRect(
          parseFloat(preview.style.left),
          parseFloat(preview.style.top),
          parseFloat(preview.style.width),
          parseFloat(preview.style.height),
        ),
    });

    // 指针在居中放大预览上（焦点切换进 iframe 前最后一次父文档指针位置）
    act(() => {
      stage.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 688, clientY: 384 }),
      );
    });
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeTruthy();

    // 指针已不在预览/走廊内时，窗口失焦仍正常关闭预览
    act(() => {
      stage.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 20, clientY: 740 }),
      );
    });
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeNull();
  });

  it("放大预览内右键弹出菜单时保持预览，菜单关闭后再按指针离开关闭", () => {
    vi.useFakeTimers();
    const { container } = render(
      <MechanicalReelStage cards={CARDS} viewportWidth={1376} viewportHeight={768} />,
    );
    const focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    fireEvent.pointerEnter(focusCard);
    const preview = container.querySelector<HTMLElement>(".mr-hover-preview:not(.is-closing)")!;
    expect(preview).toBeTruthy();

    // 模拟放大卡内右键操作弹出 DeckContextMenuHost（fixed 遮罩会接管指针并触发预览 pointerleave）
    const menu = document.createElement("div");
    menu.setAttribute("data-testid", "deck-context-menu");
    document.body.appendChild(menu);
    fireEvent.pointerLeave(preview);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeTruthy();

    // 菜单打开时 Esc 交给菜单处理，不误清预览
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeTruthy();

    // 菜单关闭后恢复既有逻辑：指针离开预览延迟关闭
    menu.remove();
    fireEvent.pointerLeave(preview);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector(".mr-hover-preview:not(.is-closing)")).toBeNull();
  });

  it("放大预览脱离 .mr-stage 缩放层渲染，避免与桌面/全屏弹窗字号不一致", () => {
    const { container } = render(
      <MechanicalReelStage cards={CARDS} viewportWidth={1920} viewportHeight={1080} />,
    );

    const focusCard = container.querySelector<HTMLElement>(".mr-slot-card.focus")!;
    fireEvent.pointerEnter(focusCard);
    const preview = container.querySelector<HTMLElement>(".mr-hover-preview:not(.is-closing)")!;
    expect(preview).toBeTruthy();
    // 关键：不能位于带 transform: scale(...) 的 .mr-stage 内
    expect(preview.closest(".mr-stage")).toBeNull();
    expect(preview.closest(".mechanical-reel")).toBeTruthy();
    // 1920×1080 下按真实 CSS 像素等比换算尺寸（不再被 CSS transform 模糊放大）
    expect(parseFloat(preview.style.width)).toBeGreaterThan(440);
  });
});
