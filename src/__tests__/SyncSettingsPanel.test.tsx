// SyncSettingsPanel 与画廊暂存提示单元测试：配置加载/保存、动态卡片清单、剪贴板隐私提示与删除确认弹窗
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncSettingsPanel } from "../components/SyncSettingsPanel";
import { CardGalleryModal } from "../components/CardGalleryModal";
import type {
  SyncChecklistItem,
  SyncConfig,
  SyncStatus,
  StagedCard,
} from "../shared/syncIpc";

const {
  mockGetConfig,
  mockSaveConfig,
  mockClearCredentials,
  mockTestConnection,
  mockGetStatus,
  mockRunNow,
  mockGetChecklist,
  mockDeleteRemoteCard,
  mockListenSyncUpdated,
  mockOpenSettingsWindow,
} = vi.hoisted(() => ({
  mockGetConfig: vi.fn(),
  mockSaveConfig: vi.fn(),
  mockClearCredentials: vi.fn(),
  mockTestConnection: vi.fn(),
  mockGetStatus: vi.fn(),
  mockRunNow: vi.fn(),
  mockGetChecklist: vi.fn(),
  mockDeleteRemoteCard: vi.fn(),
  mockListenSyncUpdated: vi.fn(),
  mockOpenSettingsWindow: vi.fn(),
}));

vi.mock("../shared/syncIpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/syncIpc")>();
  return {
    ...actual,
    syncGetConfig: mockGetConfig,
    syncSaveConfig: mockSaveConfig,
    syncClearCredentials: mockClearCredentials,
    syncTestConnection: mockTestConnection,
    syncGetStatus: mockGetStatus,
    syncRunNow: mockRunNow,
    syncGetChecklist: mockGetChecklist,
    syncDeleteRemoteCard: mockDeleteRemoteCard,
    listenSyncUpdated: mockListenSyncUpdated,
  };
});

vi.mock("../shared/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/ipc")>();
  return {
    ...actual,
    openSettingsWindow: mockOpenSettingsWindow,
  };
});

function makeConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    enabled: true,
    endpointUrl: "https://dav.example.com/dav/",
    remoteBasePath: "/deck-pane-sync/v1",
    username: "alice",
    pollIntervalMinutes: 0,
    syncNotes: true,
    syncReminders: true,
    syncClipboardText: false,
    syncSharedSettings: true,
    cardOverrides: {},
    ...overrides,
  };
}

function makeStatus(overrides: Partial<SyncStatus> = {}): SyncStatus {
  return {
    state: "ok",
    lastSyncAt: "2026-12-24T06:20:00Z",
    lastError: null,
    pulledCount: 3,
    pushedCount: 2,
    conflictCount: 1,
    skippedOversizeCount: 0,
    stagedCardCount: 0,
    nextRetryAt: null,
    passwordConfigured: true,
    stagedCards: [],
    ...overrides,
  };
}

function makeChecklist(): SyncChecklistItem[] {
  return [
    {
      typeId: "container",
      title: "收纳盒",
      origin: "core",
      installed: true,
      unique: false,
      syncable: true,
      defaultEnabled: true,
      effectiveEnabled: true,
      overridden: false,
      reason: null,
    },
    {
      typeId: "vault",
      title: "保险箱",
      origin: "core",
      installed: true,
      unique: false,
      syncable: false,
      defaultEnabled: false,
      effectiveEnabled: false,
      overridden: false,
      reason: "高敏凭据，不参与云同步",
    },
    {
      typeId: "todo-list",
      title: "待办清单",
      origin: "builtin",
      installed: true,
      unique: true,
      syncable: true,
      defaultEnabled: true,
      effectiveEnabled: true,
      overridden: false,
      reason: null,
    },
    {
      typeId: "desktop-clock",
      title: "桌面时钟",
      origin: "plugin",
      installed: true,
      unique: true,
      syncable: false,
      defaultEnabled: false,
      effectiveEnabled: false,
      overridden: false,
      reason: "纯展示卡片，不参与同步",
    },
    {
      typeId: "remote-widget",
      title: "云端小工具",
      origin: "remote",
      installed: false,
      unique: false,
      syncable: true,
      defaultEnabled: false,
      effectiveEnabled: false,
      overridden: false,
      reason: null,
    },
  ];
}

function makeStagedCard(overrides: Partial<StagedCard> = {}): StagedCard {
  return {
    shardKey: "cards/card__c_weather.json",
    cardId: "c_weather",
    cardTypeId: "demo.weather",
    title: "天气小工具",
    unique: false,
    sourceDeviceId: "dev_laptop",
    updatedAt: "2026-12-24T06:20:00Z",
    payload: {},
    ...overrides,
  };
}

async function renderPanel() {
  const view = render(<SyncSettingsPanel />);
  await screen.findByTestId("sync-endpoint-input");
  return view;
}

describe("SyncSettingsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConfig.mockResolvedValue(makeConfig());
    mockGetStatus.mockResolvedValue(makeStatus());
    mockGetChecklist.mockResolvedValue(makeChecklist());
    mockSaveConfig.mockResolvedValue(undefined);
    mockClearCredentials.mockResolvedValue(undefined);
    mockTestConnection.mockResolvedValue(undefined);
    mockRunNow.mockResolvedValue(makeStatus());
    mockDeleteRemoteCard.mockResolvedValue(makeStatus());
    mockListenSyncUpdated.mockResolvedValue(() => {});
    mockOpenSettingsWindow.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("加载配置/状态/清单，硬排除项禁用并展示已勾选状态", async () => {
    await renderPanel();

    expect(mockGetConfig).toHaveBeenCalledTimes(1);
    expect(mockGetStatus).toHaveBeenCalled();
    expect(mockGetChecklist).toHaveBeenCalled();
    expect(mockListenSyncUpdated).toHaveBeenCalled();

    expect(screen.getByTestId("sync-endpoint-input")).toHaveValue("https://dav.example.com/dav/");
    expect(screen.getByTestId("sync-username-input")).toHaveValue("alice");
    expect(screen.getByTestId("sync-password-input")).toHaveAttribute(
      "placeholder",
      "已配置，留空保持不变",
    );
    expect(screen.getByTestId("sync-status-state")).toHaveTextContent("同步成功");
    expect(screen.getByTestId("sync-stat-pulled")).toHaveTextContent("3");
    expect(screen.getByTestId("sync-stat-pushed")).toHaveTextContent("2");
    expect(screen.getByTestId("sync-stat-conflicts")).toHaveTextContent("1");

    expect(screen.getByTestId("sync-card-checkbox-container")).toBeChecked();
    expect(screen.getByTestId("sync-card-checkbox-todo-list")).toBeChecked();

    const vaultCheckbox = screen.getByTestId("sync-card-checkbox-vault");
    expect(vaultCheckbox).toBeDisabled();
    expect(vaultCheckbox).not.toBeChecked();
    expect(screen.getByTestId("sync-card-reason-vault")).toHaveTextContent("高敏凭据");

    const clockCheckbox = screen.getByTestId("sync-card-checkbox-desktop-clock");
    expect(clockCheckbox).toBeDisabled();
    expect(screen.getByTestId("sync-card-reason-desktop-clock")).toHaveTextContent("纯展示卡片");

    const remoteRow = screen.getByTestId("sync-checklist-row-remote-widget");
    expect(remoteRow).toHaveTextContent("云端");
    expect(remoteRow).toHaveTextContent("未安装插件");
    expect(screen.getByTestId("sync-checklist-row-todo-list")).toHaveTextContent("内置");
  });

  it("保存配置时密码留空不传 password，填写密码才传并清空输入框", async () => {
    await renderPanel();

    fireEvent.click(screen.getByTestId("sync-save-btn"));
    await waitFor(() => expect(mockSaveConfig).toHaveBeenCalledTimes(1));
    expect(mockSaveConfig.mock.calls[0]).toHaveLength(1);
    expect(mockSaveConfig.mock.calls[0][0]).toMatchObject({
      enabled: true,
      endpointUrl: "https://dav.example.com/dav/",
      username: "alice",
    });
    expect(mockSaveConfig.mock.calls[0][1]).toBeUndefined();
    await waitFor(() => expect(screen.getByTestId("sync-save-btn")).not.toBeDisabled());

    const passwordInput = screen.getByTestId("sync-password-input");
    fireEvent.change(passwordInput, { target: { value: "fake-app-password" } });
    fireEvent.click(screen.getByTestId("sync-save-btn"));
    await waitFor(() => expect(mockSaveConfig).toHaveBeenCalledTimes(2));
    expect(mockSaveConfig.mock.calls[1][0]).toMatchObject({
      endpointUrl: "https://dav.example.com/dav/",
    });
    expect(mockSaveConfig.mock.calls[1][1]).toBe("fake-app-password");
    await waitFor(() => expect(screen.getByTestId("sync-password-input")).toHaveValue(""));
  });

  it("切换卡片勾选时保存 cardOverrides 且不携带密码，并以返回清单为准", async () => {
    await renderPanel();

    const updatedChecklist = makeChecklist().map((item) =>
      item.typeId === "todo-list"
        ? { ...item, effectiveEnabled: false, overridden: true }
        : item,
    );
    mockGetChecklist.mockResolvedValue(updatedChecklist);

    fireEvent.click(screen.getByTestId("sync-card-checkbox-todo-list"));
    await waitFor(() => expect(mockSaveConfig).toHaveBeenCalledTimes(1));
    expect(mockSaveConfig.mock.calls[0]).toHaveLength(1);
    const savedConfig = mockSaveConfig.mock.calls[0][0] as SyncConfig;
    expect(savedConfig.cardOverrides["todo-list"]).toBe(false);
    expect(mockSaveConfig.mock.calls[0][1]).toBeUndefined();

    await waitFor(() =>
      expect(screen.getByTestId("sync-card-checkbox-todo-list")).not.toBeChecked(),
    );
    expect(screen.getByTestId("sync-checklist-row-todo-list")).toHaveTextContent("已手动设置");
  });

  it("开启剪贴板文本同步时显示隐私提示", async () => {
    await renderPanel();
    expect(screen.queryByTestId("sync-clipboard-privacy-notice")).toBeNull();

    fireEvent.click(screen.getByTestId("sync-domain-clipboard"));
    const notice = screen.getByTestId("sync-clipboard-privacy-notice");
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveTextContent("验证码");
    expect(notice).toHaveTextContent("端到端加密");
  });

  it("非本机/内网 http 地址显示明文传输警告，本机与 https 不显示", async () => {
    await renderPanel();
    const endpointInput = screen.getByTestId("sync-endpoint-input");
    expect(screen.queryByTestId("sync-http-warning")).toBeNull();

    fireEvent.change(endpointInput, { target: { value: "http://dav.example.com/dav/" } });
    expect(screen.getByTestId("sync-http-warning")).toBeInTheDocument();

    fireEvent.change(endpointInput, { target: { value: "http://192.168.1.8:8080/dav/" } });
    expect(screen.queryByTestId("sync-http-warning")).toBeNull();

    fireEvent.change(endpointInput, { target: { value: "http://127.0.0.1:8080/dav/" } });
    expect(screen.queryByTestId("sync-http-warning")).toBeNull();

    fireEvent.change(endpointInput, { target: { value: "https://dav.example.com/dav/" } });
    expect(screen.queryByTestId("sync-http-warning")).toBeNull();
  });

  it("展示暂存卡片，删除按钮弹出根节点含 data-hit-region=modal 的确认框并调用删除", async () => {
    const staged = makeStagedCard();
    mockGetStatus.mockResolvedValue(
      makeStatus({ stagedCardCount: 1, stagedCards: [staged] }),
    );
    const afterDelete = makeStatus({ stagedCardCount: 0, stagedCards: [] });
    mockDeleteRemoteCard.mockResolvedValue(afterDelete);

    await renderPanel();

    const section = await screen.findByTestId("sync-staged-section");
    expect(section).toHaveTextContent("缺少插件的云端卡片（1）");
    const row = screen.getByTestId("sync-staged-row-c_weather");
    expect(row).toHaveTextContent("天气小工具");
    expect(row).toHaveTextContent("demo.weather");
    expect(row).toHaveTextContent("dev_laptop");

    fireEvent.click(screen.getByTestId("sync-staged-market-c_weather"));
    await waitFor(() => expect(mockOpenSettingsWindow).toHaveBeenCalledWith("plugins"));

    fireEvent.click(screen.getByTestId("sync-staged-delete-c_weather"));
    const modal = screen.getByTestId("sync-delete-confirm-modal");
    expect(modal).toHaveAttribute("data-hit-region", "modal");
    expect(modal).toHaveTextContent("全部同步设备");
    expect(modal).toHaveTextContent("天气小工具");

    fireEvent.click(screen.getByTestId("sync-delete-cancel-btn"));
    expect(screen.queryByTestId("sync-delete-confirm-modal")).toBeNull();

    mockGetStatus.mockResolvedValue(afterDelete);
    fireEvent.click(screen.getByTestId("sync-staged-delete-c_weather"));
    fireEvent.click(screen.getByTestId("sync-delete-confirm-btn"));
    await waitFor(() =>
      expect(mockDeleteRemoteCard).toHaveBeenCalledWith("cards/card__c_weather.json"),
    );
    await waitFor(() => expect(screen.queryByTestId("sync-delete-confirm-modal")).toBeNull());
    await waitFor(() => expect(screen.queryByTestId("sync-staged-section")).toBeNull());
  });

  it("收到 state:sync-updated 事件后刷新状态与清单", async () => {
    let eventHandler: ((status?: SyncStatus | null) => void) | undefined;
    mockListenSyncUpdated.mockImplementation(
      async (handler: (status?: SyncStatus | null) => void) => {
        eventHandler = handler;
        return () => {};
      },
    );
    await renderPanel();
    await waitFor(() => expect(eventHandler).toBeDefined());

    const statusCallsBefore = mockGetStatus.mock.calls.length;
    const checklistCallsBefore = mockGetChecklist.mock.calls.length;
    mockGetStatus.mockResolvedValue(
      makeStatus({ state: "syncing", pulledCount: 9 }),
    );

    await act(async () => {
      eventHandler?.(makeStatus({ state: "syncing", pulledCount: 9 }));
    });
    await waitFor(() =>
      expect(mockGetStatus.mock.calls.length).toBeGreaterThan(statusCallsBefore),
    );
    expect(mockGetChecklist.mock.calls.length).toBeGreaterThan(checklistCallsBefore);
    await waitFor(() =>
      expect(screen.getByTestId("sync-stat-pulled")).toHaveTextContent("9"),
    );
  });
});

describe("CardGalleryModal 云端暂存卡片提示条幅", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStatus.mockResolvedValue(
      makeStatus({
        stagedCardCount: 2,
        stagedCards: [
          makeStagedCard(),
          makeStagedCard({
            shardKey: "cards/card__c_note.json",
            cardId: "c_note",
            cardTypeId: "demo.note",
            title: "云端便签",
          }),
        ],
      }),
    );
    mockOpenSettingsWindow.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("stagedCards 非空时显示条幅，点击跳转设置页 sync 页签", async () => {
    render(
      <CardGalleryModal
        open={true}
        plugins={[]}
        enabledPluginIds={[]}
        onCreateCard={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const banner = await screen.findByTestId("gallery-staged-sync-banner");
    expect(banner).toHaveTextContent("云端有 2 张卡片需要安装对应插件");
    fireEvent.click(screen.getByTestId("gallery-staged-sync-link"));
    await waitFor(() => expect(mockOpenSettingsWindow).toHaveBeenCalledWith("sync"));
  });

  it("stagedCards 为空时不显示条幅", async () => {
    mockGetStatus.mockResolvedValue(makeStatus({ stagedCards: [] }));
    render(
      <CardGalleryModal
        open={true}
        plugins={[]}
        enabledPluginIds={[]}
        onCreateCard={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalled());
    expect(screen.queryByTestId("gallery-staged-sync-banner")).toBeNull();
  });
});
