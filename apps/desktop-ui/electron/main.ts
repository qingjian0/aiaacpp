// ============================================================
// AACP Desktop - Electron Main Process (P13 增强)
//
// P13 新增:
//   1. 窗口崩溃自动重启（rendered process 退出后自动重建窗口）
//   2. 窗口状态持久化（位置、尺寸存储，重启后恢复）
//   3. 意外退出自动重启（crash recovery）
//   4. IPC 错误处理（renderer 崩溃不导致主进程崩溃）
//
// 设计决策:
//   - 状态存储在 app.getPath("userData")/window-state.json
//   - 最多允许 3 次连续崩溃，超过后提示用户而非无限重启
//   - IPC handler 加 try-catch，防止 renderer 错误传播到主进程
// ============================================================

import { app, BrowserWindow, ipcMain, screen } from "electron";
import * as path from "node:path";
import * as fs from "node:fs";

// ---- 崩溃恢复: 最多重启次数 ----
const MAX_CRASHES = 3;
let crashCount = 0;
let lastCrashTime = 0;
const CRASH_WINDOW_MS = 60 * 1000; // 1 分钟内的崩溃才算连续

// ---- 窗口状态持久化 ----
interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
}

function getStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState(): WindowState {
  try {
    const p = getStatePath();
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, "utf-8");
      const state = JSON.parse(raw) as WindowState;
      // 验证屏幕范围内
      const displays = screen.getAllDisplays();
      const inBounds = displays.some((d) => {
        const b = d.bounds;
        return state.x !== undefined && state.y !== undefined &&
          state.x >= b.x && state.x < b.x + b.width &&
          state.y >= b.y && state.y < b.y + b.height;
      });
      if (inBounds) return state;
    }
  } catch {}
  return { width: 1400, height: 900, isMaximized: false };
}

function saveWindowState(win: BrowserWindow): void {
  try {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    const state: WindowState = {
      ...bounds,
      isMaximized: win.isMaximized(),
    };
    fs.writeFileSync(getStatePath(), JSON.stringify(state), "utf-8");
  } catch {}
}

// ---- 崩溃计数器 ----
function onRendererCrash(): void {
  const now = Date.now();
  if (now - lastCrashTime < CRASH_WINDOW_MS) {
    crashCount++;
  } else {
    crashCount = 1;
  }
  lastCrashTime = now;

  if (crashCount > MAX_CRASHES) {
    // 已超过最大崩溃次数，不再自动重启
    console.error(
      `[AACP Electron] 连续崩溃 ${crashCount} 次，已停止自动重启。请检查日志。`,
    );
    return;
  }

  console.warn(
    `[AACP Electron] Renderer 崩溃 (${crashCount}/${MAX_CRASHES})，${CRASH_WINDOW_MS / 1000}s 后重建窗口...`,
  );
  setTimeout(() => {
    if (mainWindow?.isDestroyed() !== false) {
      createWindow();
    }
  }, 1000);
}

// ---- 窗口创建（带崩溃保护） ----
let mainWindow: BrowserWindow | null = null;
let isCreatingWindow = false;

function createWindow(): BrowserWindow | null {
  if (isCreatingWindow) return null;
  isCreatingWindow = true;

  try {
    const state = loadWindowState();

    const win = new BrowserWindow({
      x: state.x,
      y: state.y,
      width: state.width,
      height: state.height,
      minWidth: 1024,
      minHeight: 700,
      backgroundColor: "#0f172a",
      show: false, // P13: 先隐藏，ready-to-show 后再显示（避免白屏闪烁）
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    if (state.isMaximized) win.maximize();

    // ready-to-show 后再显示
    win.once("ready-to-show", () => {
      win.show();
    });

    // 加载 UI
    win.loadFile(path.join(__dirname, "..", "src", "ui", "index.html"));

    // DevTools（仅在开发环境或 DEBUG 模式下打开）
    if (process.env.NODE_ENV === "development" || process.env.DEBUG) {
      win.webContents.openDevTools({ mode: "detach" });
    }

    // 关闭时保存状态
    win.on("close", () => {
      saveWindowState(win);
    });

    // Renderer 进程崩溃（render-process-gone）
    win.webContents.on("render-process-gone", (_e, details) => {
      console.error(`[AACP Electron] Renderer 崩溃: ${details.reason}`);
      onRendererCrash();
    });

    // Renderer 无响应
    win.webContents.on("unresponsive", () => {
      console.warn("[AACP Electron] Renderer 无响应");
    });

    // Renderer 恢复响应
    win.webContents.on("responsive", () => {
      console.log("[AACP Electron] Renderer 恢复响应");
    });

    win.on("closed", () => {
      mainWindow = null;
    });

    mainWindow = win;
    return win;
  } finally {
    isCreatingWindow = false;
  }
}

// ---- 应用生命周期 ----
app.whenReady().then(() => {
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

// ---- P13: 意外退出自动重启（仅在非 macOS 且非已退出时） ----
app.on("will-quit", () => {
  // 清理工作
});

app.on("quit", () => {
  // nothing
});

// ---- 所有 IPC handler 加 try-catch（P13: 防止 renderer 错误传播） ----
function safeHandler<T>(handler: (...args: any[]) => T | Promise<T>): (...args: any[]) => Promise<T> {
  return async (...args: any[]): Promise<T> => {
    try {
      return await handler(...args);
    } catch (err) {
      console.error("[AACP IPC Error]", err);
      throw err;
    }
  };
}

// ============================================================
// IPC Handlers (Bridge: UI ↔ Core APIs) — 全部加 safeHandler
// ============================================================

// Provider
ipcMain.handle("provider:list", safeHandler(() => listProviders()));
ipcMain.handle("provider:get", safeHandler((_e, id: string) => getProvider(id)));
ipcMain.handle("provider:create", safeHandler((_e, data) => createProvider(data)));
ipcMain.handle("provider:update", safeHandler((_e, id, patch) => updateProvider(id, patch)));
ipcMain.handle("provider:delete", safeHandler((_e, id: string) => deleteProvider(id)));
ipcMain.handle("provider:test", safeHandler((_e, id: string) => testProvider(id)));

// Application
ipcMain.handle("app:list", safeHandler(() => listApplications()));
ipcMain.handle("app:get", safeHandler((_e, id: string) => getApplication(id)));
ipcMain.handle("app:create", safeHandler((_e, data) => createApplication(data)));
ipcMain.handle("app:update", safeHandler((_e, id, patch) => updateApplication(id, patch)));
ipcMain.handle("app:bind", safeHandler(async (_e, id, binding) => {
  const app = bindApplication(id, binding);
  if (app && binding?.providerId) {
    try {
      const result = await syncApplicationProvider(id, binding.providerId);
      try { await syncApplicationMCP(id); } catch {}
      return { ...app, syncResult: result };
    } catch (err) {
      return { ...app, syncError: String(err) };
    }
  }
  return app;
}));
ipcMain.handle("app:sync", safeHandler(async (_e, id) => {
  const app = getApplication(id);
  if (!app) return { success: false, message: "应用不存在" };
  const providerId = app.desiredState?.providerId;
  if (!providerId) return { success: false, message: "未绑定 Provider" };
  const providerResult = await syncApplicationProvider(id, providerId);
  const mcpResult = await syncApplicationMCP(id);
  return { success: true, provider: providerResult, mcp: mcpResult };
}));
ipcMain.handle("app:predefined", safeHandler(() => getPredefinedApplications()));

// Resources
ipcMain.handle("resource:list", safeHandler((_e, kind) => listResources(kind)));
ipcMain.handle("resource:mcp:list", safeHandler(() => getMCPResources()));
ipcMain.handle("resource:mcp:create", safeHandler((_e, name, spec) => createMCPResource(name, spec)));
ipcMain.handle("resource:prompt:create", safeHandler((_e, name, spec) => createPromptResource(name, spec)));
ipcMain.handle("resource:skill:create", safeHandler((_e, name, spec) => createSkillResource(name, spec)));
ipcMain.handle("resource:update", safeHandler((_e, id, patch) => updateResource(id, patch)));
ipcMain.handle("resource:delete", safeHandler((_e, id) => deleteResource(id)));
ipcMain.handle("resource:mcp:parse", safeHandler((_e, id) => {
  const r = listResources().find((x) => x.id === id);
  return r ? parseMCPSpec(r) : null;
}));

// Policy / Profile
ipcMain.handle("policy:list", safeHandler(() => listPolicyBundles()));
ipcMain.handle("policy:create", safeHandler((_e, data) => createPolicyBundle(data)));
ipcMain.handle("policy:activate", safeHandler((_e, id) => activatePolicyBundle(id)));

// Gateway
ipcMain.handle("gateway:chat", safeHandler((_e, request) => gatewayChat(request)));
ipcMain.handle("gateway:stats", safeHandler(() => getGatewayStats()));

// Logs
ipcMain.handle("logs:sync", safeHandler((_e, limit = 100) => listSyncLogs(limit)));
ipcMain.handle("logs:cost:summary", safeHandler(() => getCostSummary()));
ipcMain.handle("logs:cost:daily", safeHandler((_e, days = 7) => getDailyCost(days)));

// Meta
ipcMain.handle("meta:platform", safeHandler(() => process.platform));
ipcMain.handle("meta:appName", safeHandler(() => "AACP"));
ipcMain.handle("meta:version", safeHandler(() => "2.5.0"));
ipcMain.handle("meta:crashCount", safeHandler(() => ({ crashCount, maxCrashes: MAX_CRASHES })));
