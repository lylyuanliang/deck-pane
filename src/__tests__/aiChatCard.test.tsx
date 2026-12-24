// AI 对话卡片单测：空态引导、流式 Markdown 安全渲染、人工确认栏与上下文水位压缩
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiChatCard } from "../components/AiChatCard";
import type {
  AiActiveTurnSnapshot,
  AiConfirmRequest,
  AiMessage,
  AiOpenSessionPayload,
  AiProviderSummary,
  AiSession,
  AiSettings,
  AiStreamEvent,
} from "../shared/aiIpc";

/* 记录事件监听器，方便在用例中模拟后端推送 */
const eventHandlers = vi.hoisted(() => ({
  stream: null as ((event: AiStreamEvent) => void) | null,
  confirm: null as ((req: AiConfirmRequest) => void) | null,
  openSession: null as ((payload: AiOpenSessionPayload) => void) | null,
}));

const aiIpcMocks = vi.hoisted(() => ({
  aiGetSettings: vi.fn<() => Promise<AiSettings>>(),
  aiListProviders: vi.fn<() => Promise<AiProviderSummary[]>>(),
  aiListSessions: vi.fn<(includeEphemeral?: boolean) => Promise<AiSession[]>>(),
  aiGetSessionMessages: vi.fn<(sessionId: string) => Promise<AiMessage[]>>(),
  aiGetActiveTurn: vi.fn<(sessionId: string) => Promise<AiActiveTurnSnapshot | null>>(),
  aiCreateSession: vi.fn<(title?: string) => Promise<AiSession>>(),
  aiDeleteSession: vi.fn<(sessionId: string) => Promise<void>>(),
  aiCompactSession: vi.fn<(sessionId: string) => Promise<AiSession>>(),
  aiHandoffNewSession: vi.fn<(sessionId: string) => Promise<AiSession>>(),
  aiChatStream: vi.fn(),
  aiCancelStream: vi.fn<(requestId: string) => Promise<boolean>>(),
  aiResolveConfirm: vi.fn<
    (confirmId: string, approved: boolean) => Promise<boolean>
  >(),
  listenAiStream: vi.fn(async (handler: (event: AiStreamEvent) => void) => {
    eventHandlers.stream = handler;
    return () => {
      if (eventHandlers.stream === handler) {
        eventHandlers.stream = null;
      }
    };
  }),
  listenAiConfirmRequired: vi.fn(
    async (handler: (req: AiConfirmRequest) => void) => {
      eventHandlers.confirm = handler;
      return () => {
        if (eventHandlers.confirm === handler) {
          eventHandlers.confirm = null;
        }
      };
    },
  ),
  listenAiOpenSession: vi.fn(
    async (handler: (payload: AiOpenSessionPayload) => void) => {
      eventHandlers.openSession = handler;
      return () => {
        if (eventHandlers.openSession === handler) {
          eventHandlers.openSession = null;
        }
      };
    },
  ),
}));

const previewState = vi.hoisted(() => ({
  embedded: false,
  interactive: false,
  isReadOnlyPreview: false,
  canInteract: true,
  canFreePosition: true,
}));

vi.mock("../shared/aiIpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/aiIpc")>();
  return { ...actual, ...aiIpcMocks };
});

vi.mock("../shared/cardPreview", () => ({
  useCardPreview: () => previewState,
}));

/** 构造默认设置夹具 */
function makeSettings(overrides: Partial<AiSettings> = {}): AiSettings {
  return {
    defaultProviderId: "prov-1",
    summaryProviderId: null,
    confirmWrite: true,
    autoCompactThresholdPct: 75,
    idleNewSessionMinutes: 120,
    sensitiveAccessPolicies: {},
    ...overrides,
  };
}

/** 构造模型服务商摘要夹具 */
function makeProvider(
  overrides: Partial<AiProviderSummary> = {},
): AiProviderSummary {
  const now = Date.now();
  return {
    id: "prov-1",
    name: "测试模型",
    kind: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    model: "test-chat",
    contextWindow: 10000,
    proxyUrl: null,
    hasKey: true,
    modelsCache: [],
    modelsFetchedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** 构造会话夹具 */
function makeSession(overrides: Partial<AiSession> = {}): AiSession {
  const now = Date.now();
  return {
    id: "sess-1",
    title: "今日规划",
    summary: null,
    summaryUptoSeq: 0,
    ephemeral: false,
    createdAt: now - 5 * 60 * 1000,
    updatedAt: now - 60 * 1000,
    ...overrides,
  };
}

describe("AiChatCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    eventHandlers.stream = null;
    eventHandlers.confirm = null;
    eventHandlers.openSession = null;

    previewState.embedded = false;
    previewState.interactive = false;
    previewState.isReadOnlyPreview = false;
    previewState.canInteract = true;
    previewState.canFreePosition = true;

    aiIpcMocks.aiGetSettings.mockResolvedValue(makeSettings());
    aiIpcMocks.aiListProviders.mockResolvedValue([makeProvider()]);
    aiIpcMocks.aiListSessions.mockResolvedValue([makeSession()]);
    aiIpcMocks.aiGetSessionMessages.mockResolvedValue([]);
    aiIpcMocks.aiGetActiveTurn.mockResolvedValue(null);
    aiIpcMocks.aiCompactSession.mockImplementation(async (sessionId) =>
      makeSession({ id: sessionId, summary: "已压缩摘要" }),
    );
    aiIpcMocks.aiResolveConfirm.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
  });

  it("无 Provider 时渲染引导态而非报错", async () => {
    const onOpenSettings = vi.fn();
    aiIpcMocks.aiListProviders.mockResolvedValue([]);
    aiIpcMocks.aiListSessions.mockResolvedValue([]);

    render(<AiChatCard onOpenSettings={onOpenSettings} />);

    expect(await screen.findByText("尚未配置 AI 模型")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const button = screen.getByRole("button", { name: "前往 AI 设置" });
    fireEvent.click(button);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("流式消息渲染 GFM 表格与代码块，且不渲染可执行 script 标签", async () => {
    const { container } = render(<AiChatCard />);

    await waitFor(() => {
      expect(eventHandlers.stream).not.toBeNull();
    });

    const markdownChunk = [
      "| 任务 | 状态 |",
      "| --- | --- |",
      "| 写周报 | 进行中 |",
      "",
      "```ts",
      "const ok = true;",
      "```",
      "",
      "<script>window.__xss = true;</script>",
    ].join("\n");

    act(() => {
      eventHandlers.stream?.({
        type: "textDelta",
        requestId: "req-1",
        sessionId: "sess-1",
        delta: markdownChunk,
      });
    });

    // 验证表格、代码块与流式光标均正常渲染
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(screen.getByText("写周报")).toBeInTheDocument();
    expect(screen.getByText("const ok = true;")).toBeInTheDocument();
    expect(screen.getByTestId("ai-streaming-cursor")).toBeInTheDocument();

    // 验证不存在任何可执行的 script 标签
    expect(container.querySelector("script")).toBeNull();

    // 完成流式输出后光标消失且内容保留
    await act(async () => {
      eventHandlers.stream?.({
        type: "done",
        requestId: "req-1",
        sessionId: "sess-1",
        messageId: "msg-assistant-1",
      });
    });

    expect(screen.queryByTestId("ai-streaming-cursor")).not.toBeInTheDocument();
    expect(screen.getByText("写周报")).toBeInTheDocument();
  });

  it("触发 ai:confirm-required 显示 AiConfirmBar，点击允许执行调用 aiResolveConfirm", async () => {
    render(<AiChatCard />);

    await waitFor(() => {
      expect(eventHandlers.confirm).not.toBeNull();
    });

    act(() => {
      eventHandlers.confirm?.({
        confirmId: "cfm-42",
        requestId: "req-2",
        sessionId: "sess-1",
        typeId: "todo",
        action: "delete",
        risk: "destructive",
        reason: "即将永久删除已完成待办项",
        paramsPreview: '{"ids":["t-1","t-2"]}',
        providerName: "云端测试模型",
        isLocalModel: false,
      });
    });

    expect(await screen.findByTestId("ai-confirm-bar")).toBeInTheDocument();
    expect(screen.getByText("操作确认")).toBeInTheDocument();
    expect(screen.getByText("todo · delete")).toBeInTheDocument();
    expect(screen.getByText("高危操作")).toBeInTheDocument();
    expect(screen.getByText("云端测试模型")).toBeInTheDocument();
    expect(screen.getByText("云端")).toBeInTheDocument();
    expect(screen.getByText("即将永久删除已完成待办项")).toBeInTheDocument();
    expect(screen.getByText('{"ids":["t-1","t-2"]}')).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "允许执行" }));

    await waitFor(() => {
      expect(aiIpcMocks.aiResolveConfirm).toHaveBeenCalledWith("cfm-42", true);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("ai-confirm-bar")).not.toBeInTheDocument();
    });
  });

  it("水位达到或超过 75% 时显示压缩提示，点击压缩调用 aiCompactSession", async () => {
    render(<AiChatCard />);

    await waitFor(() => {
      expect(eventHandlers.stream).not.toBeNull();
    });

    act(() => {
      eventHandlers.stream?.({
        type: "usage",
        requestId: "req-3",
        sessionId: "sess-1",
        usedTokens: 7800,
        contextWindow: 10000,
        ratio: 0.78,
      });
    });

    const usagePill = await screen.findByTestId("ai-context-usage");
    expect(usagePill).toHaveTextContent("78%");
    expect(usagePill).toHaveTextContent("建议压缩");

    fireEvent.click(screen.getByRole("button", { name: "压缩" }));

    await waitFor(() => {
      expect(aiIpcMocks.aiCompactSession).toHaveBeenCalledWith("sess-1");
    });
  });

  it("长耗时工具执行时展示明确的等待阶段与完成提示", async () => {
    render(<AiChatCard />);
    await waitFor(() => {
      expect(eventHandlers.stream).not.toBeNull();
    });

    act(() => {
      eventHandlers.stream?.({
        type: "toolStart",
        requestId: "req-tool",
        sessionId: "sess-1",
        callId: "call-build",
        typeId: "quick-commands",
        action: "commands.run",
        argumentsJson: "{}",
      });
    });

    const status = await screen.findByTestId("ai-turn-status");
    expect(status).toHaveAttribute("data-phase", "running_tool");
    expect(status).toHaveTextContent("正在执行「快捷命令 · 运行命令」…");
    expect(status).toHaveTextContent("等待脚本返回结果");
    expect(status).toHaveTextContent("关闭放大预览不会中断");
    expect(screen.getByTestId("ai-turn-elapsed")).toHaveTextContent("已等待");

    act(() => {
      eventHandlers.stream?.({
        type: "toolResult",
        requestId: "req-tool",
        sessionId: "sess-1",
        callId: "call-build",
        typeId: "quick-commands",
        action: "commands.run",
        ok: true,
        summary: "构建成功",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("ai-turn-status")).toHaveAttribute(
        "data-phase",
        "waiting_after_tools",
      );
    });
    expect(screen.getByTestId("ai-turn-status")).toHaveTextContent(
      "工具已执行完成，正在等待模型继续…",
    );
    // 工具已返回、模型尚未继续输出时不应留下空白流式气泡或游标
    expect(screen.queryByTestId("ai-streaming-cursor")).not.toBeInTheDocument();
    expect(screen.getByText("quick-commands.commands.run")).toBeInTheDocument();
  });

  it("放大预览关闭重挂载后仍恢复工具执行提示与最终回复", async () => {
    const now = Date.now();
    aiIpcMocks.aiGetActiveTurn.mockResolvedValue({
      requestId: "req-restore",
      sessionId: "sess-1",
      phase: "running_tool",
      content: "",
      startedAt: now - 180_000,
      phaseStartedAt: now - 120_000,
      activeTool: {
        callId: "call-build",
        typeId: "quick-commands",
        action: "commands.run",
        startedAt: now - 120_000,
      },
      pendingConfirm: null,
      completedToolCount: 0,
    });
    const baseHistory: AiMessage[] = [
      {
        id: "u-1",
        sessionId: "sess-1",
        seq: 1,
        role: "user",
        content: "打包",
        toolCallsJson: null,
        attachmentsJson: null,
        toolCallId: null,
        tokenEst: 2,
        createdAt: now - 180_000,
      },
      {
        id: "a-1",
        sessionId: "sess-1",
        seq: 2,
        role: "assistant",
        content: "",
        toolCallsJson: JSON.stringify([
          {
            callId: "call-build",
            toolName: "quick_commands__commands_run",
            typeId: "quick-commands",
            action: "commands.run",
            argumentsJson: "{}",
          },
        ]),
        attachmentsJson: null,
        toolCallId: null,
        tokenEst: 8,
        createdAt: now - 179_000,
      },
    ];
    aiIpcMocks.aiGetSessionMessages.mockResolvedValue(baseHistory);

    const { unmount } = render(<AiChatCard />);
    await waitFor(() => {
      expect(eventHandlers.stream).not.toBeNull();
    });
    const restoredStatus = await screen.findByTestId("ai-turn-status");
    expect(restoredStatus).toHaveAttribute("data-phase", "running_tool");
    expect(restoredStatus).toHaveTextContent("正在执行「快捷命令 · 运行命令」…");
    expect(restoredStatus).toHaveTextContent("等待脚本返回结果");
    expect(screen.getByRole("button", { name: "停止生成" })).toBeInTheDocument();

    // 工具完成后，消息从数据库同步刷新，状态切到等待模型继续
    const withToolResult: AiMessage[] = [
      ...baseHistory,
      {
        id: "t-1",
        sessionId: "sess-1",
        seq: 3,
        role: "tool",
        content: JSON.stringify({ ok: true, summary: "构建成功" }),
        toolCallsJson: null,
        attachmentsJson: null,
        toolCallId: "call-build",
        tokenEst: 8,
        createdAt: now - 10_000,
      },
    ];
    aiIpcMocks.aiGetSessionMessages.mockResolvedValue(withToolResult);
    await act(async () => {
      eventHandlers.stream?.({
        type: "toolResult",
        requestId: "req-restore",
        sessionId: "sess-1",
        callId: "call-build",
        typeId: "quick-commands",
        action: "commands.run",
        ok: true,
        summary: "构建成功",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("ai-turn-status")).toHaveAttribute(
        "data-phase",
        "waiting_after_tools",
      );
    });

    // 模型最终回复已写入 DB，done 事件后直接按 DB 真值刷新
    const finalHistory: AiMessage[] = [
      ...withToolResult,
      {
        id: "a-final",
        sessionId: "sess-1",
        seq: 4,
        role: "assistant",
        content: "打包已完成，产物在 dist-dev。",
        toolCallsJson: null,
        attachmentsJson: null,
        toolCallId: null,
        tokenEst: 20,
        createdAt: now,
      },
    ];
    aiIpcMocks.aiGetSessionMessages.mockResolvedValue(finalHistory);
    await act(async () => {
      eventHandlers.stream?.({
        type: "done",
        requestId: "req-restore",
        sessionId: "sess-1",
        messageId: "a-final",
      });
    });
    await waitFor(() => {
      expect(screen.getByText("打包已完成，产物在 dist-dev。")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("ai-turn-status")).not.toBeInTheDocument();
    unmount();
  });
});
