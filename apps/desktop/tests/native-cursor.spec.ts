import { expect, test } from "@playwright/test";

test.use({ locale: "zh-CN" });

test("macOS session cursor transitions do not steal terminal focus or flood IPC", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    const session = { id: "fixture-remote", hostId: "host", name: "Cursor fixture", local: false, status: "connected", connectedAt: 1 };
    const context = { session, active: true, visible: true, terminalOnly: false, split: "none", secondaryId: null, monitorDetached: false, windowId: "main", settings: { theme: "gray", fontSize: 13, fontFamily: "monospace", scrollback: 10000 }, workspace: { monitorVisible: false, filesVisible: true } };
    const requests: Array<Record<string, unknown>> = [];
    let callbacks = 0;
    Object.defineProperty(window, "isTauri", { value: true });
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "workspace-view-fixture-remote", windowLabel: "main" } },
      transformCallback: () => ++callbacks, unregisterCallback: () => {},
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        switch (command) {
          case "workspace_native_context": return context;
          case "workspace_native_cursor": requests.push(args); return true;
          case "sftp_realpath": return args.path === "." ? "/app" : args.path;
          case "sftp_list": return args.path === "/" ? [{ name: "app", path: "/app", isDir: true, isSymlink: false, size: 0, modified: 0, permissions: 493 }] : [];
          case "plugin:event|listen": return ++callbacks;
          case "transfers_list": case "snippets_list": case "tunnels_list": return [];
          default: return null;
        }
      },
    }});
    Object.defineProperty(window, "__cursorReports", { value: () => requests });
  });
  await page.goto("/");
  await expect(page.locator(".file-panel")).toHaveAttribute("data-loaded-path", "/app");
  const terminalInput = page.locator(".xterm-helper-textarea");
  await terminalInput.focus();
  await expect(terminalInput).toBeFocused();
  const button = page.getByRole("button", { name: "刷新文件列表", exact: true });
  const reports = () => page.evaluate(() => (window as any).__cursorReports());
  await button.hover();
  await expect.poll(async () => (await reports()).at(-1)?.cursor).toBe("pointer");
  expect((await reports()).at(-1)?.windowId).toBe("main");
  await expect(terminalInput).toBeFocused();
  const count = (await reports()).length;
  const bounds = (await button.boundingBox())!;
  await page.mouse.move(bounds.x + 5, bounds.y + 5);
  await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + bounds.height - 5, { steps: 10 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect((await reports()).length).toBe(count);
  await page.getByRole("textbox", { name: "远程目录", exact: true }).hover();
  await expect.poll(async () => (await reports()).at(-1)?.cursor).toBe("text");
  await expect(terminalInput).toBeFocused();
  await page.getByRole("separator", { name: "调整目录树宽度", exact: true }).hover();
  await expect.poll(async () => (await reports()).at(-1)?.cursor).toBe("col-resize");
  await expect(terminalInput).toBeFocused();
});

test("macOS shell mirrors only the visible session cursor in the covered viewport", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    const sessions = ["a", "b"].map(id => ({ id, hostId: null, name: "Fixture " + id, local: true, status: "connected", connectedAt: 1 }));
    let snapshot = { revision: 1, sessions, activeId: "a", windows: [{ id: "main", title: "EX Shell" }], totalSessions: 2, globalHostIds: [], split: "none" };
    const handlers = new Map<number, (event: unknown) => void>();
    const cursorHandlers = new Set<number>();
    let callbacks = 0;
    Object.defineProperty(window, "isTauri", { value: true });
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback: (handler: (event: unknown) => void) => { const id = ++callbacks; handlers.set(id, handler); return id; },
      unregisterCallback: (id: number) => { handlers.delete(id); },
      invoke: async (command: string, args: any = {}) => {
        switch (command) {
          case "workspace_enabled": return true;
          case "workspace_native_snapshot": return snapshot;
          case "workspace_native_activate": snapshot = { ...snapshot, activeId: args.sessionId, revision: snapshot.revision + 1 }; return snapshot;
          case "hosts_list": case "host_groups_list": return [];
          case "workspace_get": case "settings_get": return {};
          case "plugin:event|listen":
            if (args.event === "workspace-native-cursor") cursorHandlers.add(args.handler);
            return ++callbacks;
          default: return null;
        }
      },
    }});
    Object.defineProperty(window, "__cursorMirrorFixture", { value: {
      ready: () => cursorHandlers.size > 0,
      emit: (sourceId: string, cursor: string) => {
        for (const id of cursorHandlers) handlers.get(id)?.({ event: "workspace-native-cursor", id, payload: { sourceId, cursor } });
      },
    }});
  });
  await page.goto("/");
  const viewport = page.locator(".native-workspace-viewport");
  await expect(viewport).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__cursorMirrorFixture.ready())).toBe(true);
  const emit = (sourceId: string, cursor: string) => page.evaluate(([id, c]) => (window as any).__cursorMirrorFixture.emit(id, c), [sourceId, cursor]);
  await emit("a", "pointer");
  await expect(viewport).toHaveCSS("cursor", "pointer");
  await emit("b", "text");
  await expect(viewport).toHaveCSS("cursor", "pointer");
  await emit("a", "text");
  await expect(viewport).toHaveCSS("cursor", "text");
  await expect(page.getByRole("button", { name: "新建会话", exact: true })).toHaveCSS("cursor", "pointer");
  await emit("a", "url(https://example.test/a), auto");
  await expect(viewport).toHaveCSS("cursor", "text");
  await page.locator('[data-session-tab-id="b"]').click();
  await expect(viewport).toHaveCSS("cursor", "auto");
  await emit("a", "pointer");
  await expect(viewport).toHaveCSS("cursor", "auto");
});
