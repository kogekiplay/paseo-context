import type { PluginClientContext } from "@getpaseo/plugin/client";
import { act, create } from "react-test-renderer";
import { createElement, Fragment, useSyncExternalStore } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { preferenceSchema, type Preferences } from "../shared/contracts";

function createDefaultComposers(): Record<string, any> {
  return {
    "agent-a": { context: "agent", prompt: "", focus: vi.fn(async () => {}) },
    "agent-b": { context: "agent", prompt: "", focus: vi.fn(async () => {}) },
  };
}

const composerListeners = new Set<() => void>();
let focusedSnapshot: any[] = [];

const mocks = vi.hoisted(() => ({
  settings: { status: "loading" } as any,
  frame: vi.fn(() => null),
  agents: {} as Record<string, any>,
  focused: "agent-a" as string | null,
  composers: {
    "agent-a": { context: "agent", prompt: "", focus: vi.fn(async () => {}) },
    "agent-b": { context: "agent", prompt: "", focus: vi.fn(async () => {}) },
  } as Record<string, any>,
}));

function readFocusedSnapshot() {
  const id = mocks.focused;
  const current = id && id in mocks.composers ? mocks.composers[id] : undefined;
  if (focusedSnapshot[0] !== current || focusedSnapshot.length !== (current ? 1 : 0)) {
    focusedSnapshot = current ? [current] : [];
  }
  return focusedSnapshot;
}

function emitComposers() {
  readFocusedSnapshot();
  for (const listener of composerListeners) listener();
}

vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client", () => ({
  useSettings: () => mocks.settings,
  defineTranslations: () => ({ message: (key: string) => key }),
  useTranslation: () => ({ t: (key: string) => key }),
  useAgent: (id: string, select: (agent: any) => unknown) => mocks.agents[id] ? select(mocks.agents[id]) : null,
  useTabState: (tab: any, _schema: unknown, defaults: unknown) => [tab.state ?? defaults, (value: unknown) => tab.setState(value)],
  useComposers: () => useSyncExternalStore(
    (listener) => {
      composerListeners.add(listener);
      return () => { composerListeners.delete(listener); };
    },
    readFocusedSnapshot,
  ),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SidebarRow: () => null,
  Icon: () => null,
  Modal: Object.assign(() => null, { Content: () => null }),
}));
vi.mock("../client/frame", () => ({ FrameSurface: mocks.frame }));
vi.mock("../client/preferences", () => ({ PreferencesScreen: () => null }));
import contribute from "../index.client";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  composerListeners.clear();
  focusedSnapshot = [];
  mocks.settings = { status: "loading" };
  mocks.agents = {};
  mocks.focused = "agent-a";
  mocks.composers = createDefaultComposers();
  vi.clearAllMocks();
});

const theme = { colors: { surface0: "white", foregroundMuted: "gray", border: "gray" } };

function setup(input: Partial<Preferences> = {}) {
  const values = preferenceSchema.parse(input);
  let resolve!: (value: Preferences) => void;
  const pending = new Promise<Preferences>((done) => { resolve = done; });
  const screens: Record<string, any> = {};
  const panels = new Map<string, any>(), workspacePanels = new Map<string, any>();
  let observer: any, sidebarItem: any, settingsScreen: any;
  const client = {
    rpc: vi.fn(() => pending), openPanel: vi.fn(), openScreen: vi.fn(), openSettings: vi.fn(),
    composers: vi.fn((selector: { agentId?: string; focused?: boolean }) => {
      const id = selector.agentId ?? mocks.focused;
      return id && id in mocks.composers ? [mocks.composers[id]] : [];
    }),
    addAgentPanel: vi.fn((panel: any) => { panels.set(panel.id, panel); return () => { panels.delete(panel.id); }; }),
    addWorkspacePanel: vi.fn((panel: any) => { workspacePanels.set(panel.id, panel); return () => { workspacePanels.delete(panel.id); }; }),
    addScreen: (screen: any) => { screens[screen.id] = screen; },
    addSidebarHeaderItem: vi.fn((item: any) => { sidebarItem = item; }),
    addSettingsScreen: vi.fn((screen: any) => { settingsScreen = screen; }),
    addCommandCenterItem: vi.fn(),
    addSlashCommand: vi.fn(),
    addComposerPill: vi.fn(),
    paseo: { agents: { list: vi.fn(async () => ({ subscription: { subscribe: (value: any) => { observer = value; } } })) } },
  };
  const dispose = contribute(client as unknown as PluginClientContext);
  cleanups.push(dispose);
  return {
    client, screens, panels, workspacePanels, dispose,
    get sidebarItem() { return sidebarItem; },
    get settingsScreen() { return settingsScreen; },
    resolve: () => resolve(values),
    snapshot: async (entries?: Array<Record<string, any>>) => {
      await act(async () => {
        await Promise.resolve();
        const rows = entries ?? [{ id: "agent-a", workspaceId: "workspace-a", title: "Agent A" }];
        for (const agent of rows) mocks.agents[agent.id] = agent;
        observer.snapshot({ entries: rows.map((agent) => ({ agent })), pageInfo: { hasMore: false } });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    },
    focus: async (agentId: string | null) => {
      mocks.focused = agentId;
      await act(async () => {
        emitComposers();
        await Promise.resolve();
        await Promise.resolve();
      });
    },
    mountEntry: async (props: Record<string, any> = {}) => {
      let entry!: ReturnType<typeof create>;
      await act(async () => {
        entry = create(createElement(sidebarItem.Component, {
          currentScreen: null, openScreen: vi.fn(), openPopover: vi.fn(), ...props,
        }));
      });
      return entry;
    },
  };
}

describe("Cold return decoupling and stale-hint probing", () => {
  test("same-commit mount order ([Fleet, Statistics] and [Statistics, Fleet]) preserves all 3 tabs and returns accurately", async () => {
    for (const order of [["fleet", "statistics"], ["statistics", "fleet"]] as const) {
      mocks.focused = "agent-a";
      const h = setup();
      const entry = await h.mountEntry();
      h.resolve(); await h.snapshot();
      expect(h.client.openPanel.mock.calls).toEqual([
        ["workspace-context", { workspaceId: "workspace-a", location: "workspace" }],
        ["workspace-fleet", { workspaceId: "workspace-a", location: "workspace" }],
        ["workspace-statistics", { workspaceId: "workspace-a", location: "workspace" }],
      ]);
      mocks.focused = null;
      const navigation = { openAgent: vi.fn() };
      let tree!: ReturnType<typeof create>;
      await act(async () => {
        tree = create(createElement(
          Fragment,
          null,
          ...order.map((mode) => createElement(h.workspacePanels.get(`workspace-${mode}`).Component, {
            key: mode, workspaceId: "workspace-a", navigation,
            tab: { state: undefined, setState: vi.fn() }, theme,
          })),
        ));
      });
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      expect(navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
      await act(async () => { tree.unmount(); entry.unmount(); });
    }
  });

  test("same-commit cancellation wins even when WorkspaceStatistics mounts before Insights or a cross-workspace panel", async () => {
    // 1) [WorkspaceStatistics(ws-a), Insights] in the same Fragment commit.
    mocks.focused = "agent-a";
    const h1 = setup();
    const entry1 = await h1.mountEntry();
    h1.resolve(); await h1.snapshot();
    expect(h1.client.openPanel).toHaveBeenCalledTimes(3);
    mocks.focused = null;
    const nav1 = { openAgent: vi.fn() };
    let tree1!: ReturnType<typeof create>;
    await act(async () => {
      tree1 = create(createElement(
        Fragment,
        null,
        createElement(h1.workspacePanels.get("workspace-statistics").Component, {
          key: "stats", workspaceId: "workspace-a", navigation: nav1,
          tab: { state: undefined, setState: vi.fn() }, theme,
        }),
        createElement(h1.screens.insights.Component, {
          key: "insights", params: {}, navigation: nav1, theme,
        }),
      ));
    });
    expect(nav1.openAgent).not.toHaveBeenCalled();
    await act(async () => { tree1.unmount(); entry1.unmount(); });

    // 2) [WorkspaceStatistics(ws-a), WorkspaceContext(ws-b)] in the same Fragment commit.
    mocks.focused = "agent-a";
    const h2 = setup();
    const entry2 = await h2.mountEntry();
    h2.resolve(); await h2.snapshot();
    expect(h2.client.openPanel).toHaveBeenCalledTimes(3);
    mocks.focused = null;
    const nav2 = { openAgent: vi.fn() };
    let tree2!: ReturnType<typeof create>;
    await act(async () => {
      tree2 = create(createElement(
        Fragment,
        null,
        createElement(h2.workspacePanels.get("workspace-statistics").Component, {
          key: "stats-a", workspaceId: "workspace-a", navigation: nav2,
          tab: { state: undefined, setState: vi.fn() }, theme,
        }),
        createElement(h2.workspacePanels.get("workspace-context").Component, {
          key: "ctx-b", workspaceId: "workspace-b", navigation: nav2,
          tab: { state: undefined, setState: vi.fn() }, theme,
        }),
      ));
    });
    expect(nav2.openAgent).not.toHaveBeenCalled();
    await act(async () => { tree2.unmount(); entry2.unmount(); });
  });

  test("re-renders of mounted background Context, Fleet, and WorkspaceFleet panels do not cancel an in-flight return", async () => {
    mocks.focused = null;
    const h = setup();
    h.resolve(); await h.snapshot();
    // Mount background panels without navigation (so cold return path is still used).
    const ContextPanel = h.panels.get("context").Component;
    const FleetPanel = h.panels.get("fleet").Component;
    const WorkspaceFleet = h.workspacePanels.get("workspace-fleet").Component;
    const WorkspaceStats = h.workspacePanels.get("workspace-statistics").Component;
    let bg!: ReturnType<typeof create>;
    const renderBg = (tick: number) => createElement(
      Fragment,
      null,
      createElement(ContextPanel, { key: "ctx", params: { agentId: "agent-a", tick }, theme }),
      createElement(FleetPanel, { key: "flt", params: { agentId: "agent-a", tick }, theme }),
      createElement(WorkspaceFleet, {
        key: "wflt", workspaceId: "workspace-a", tab: { state: undefined, setState: vi.fn() }, theme, tick,
      }),
    );
    await act(async () => { bg = create(renderBg(1)); });
    const entry = await h.mountEntry();
    await h.focus("agent-a");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);

    // Re-render all background panels while cold return is pending.
    mocks.focused = null;
    await act(async () => { bg.update(renderBg(2)); });

    // Target WorkspaceStatistics still consumes pendingReturn and navigates back to agent-a.
    const navigation = { openAgent: vi.fn() };
    let stats!: ReturnType<typeof create>;
    await act(async () => {
      stats = create(createElement(WorkspaceStats, {
        workspaceId: "workspace-a", navigation, tab: { state: undefined, setState: vi.fn() }, theme,
      }));
    });
    expect(navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
    await act(async () => { stats.unmount(); bg.unmount(); entry.unmount(); });
  });

  test("slow mount (>500ms), host switch (last observer unmount), and full-screen routes preserve all 3 tabs without stealing focus", async () => {
    // 1) Slow mount >500ms: all 3 tabs remain created, workspace stays initialized, openAgent is skipped.
    vi.useFakeTimers();
    try {
      const h = setup();
      const entry = await h.mountEntry();
      h.resolve(); await h.snapshot();
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(501);
      mocks.focused = null;
      const navigation = { openAgent: vi.fn() };
      let stats!: ReturnType<typeof create>;
      await act(async () => {
        stats = create(createElement(h.workspacePanels.get("workspace-statistics").Component, {
          workspaceId: "workspace-a", navigation, tab: { state: undefined, setState: vi.fn() }, theme,
        }));
      });
      expect(navigation.openAgent).not.toHaveBeenCalled();
      // Focusing agent-a again never re-creates tabs because workspace-a was completed upfront.
      await h.focus("agent-a");
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      await act(async () => { stats.unmount(); entry.unmount(); });
    } finally { vi.useRealTimers(); }

    // 1b) Monotonic deadline guard: even if the 500ms timer has not fired yet, elapsed >500ms skips openAgent.
    let clock = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => clock);
    try {
      mocks.focused = "agent-a";
      const h = setup();
      const entry = await h.mountEntry();
      h.resolve(); await h.snapshot();
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      clock += 524;
      mocks.focused = null;
      const navigation = { openAgent: vi.fn() };
      let stats!: ReturnType<typeof create>;
      await act(async () => {
        stats = create(createElement(h.workspacePanels.get("workspace-statistics").Component, {
          workspaceId: "workspace-a", navigation, tab: { state: undefined, setState: vi.fn() }, theme,
        }));
      });
      expect(navigation.openAgent).not.toHaveBeenCalled();
      await act(async () => { stats.unmount(); entry.unmount(); });
    } finally { nowSpy.mockRestore(); }

    // 2) Host switch (last observer unmount) cancels pendingReturn while keeping all 3 tabs intact.
    mocks.focused = "agent-a";
    const hHost = setup();
    const entryHost = await hHost.mountEntry();
    hHost.resolve(); await hHost.snapshot();
    expect(hHost.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => entryHost.unmount());
    mocks.focused = null;
    const navHost = { openAgent: vi.fn() };
    let statsHost!: ReturnType<typeof create>;
    await act(async () => {
      statsHost = create(createElement(hHost.workspacePanels.get("workspace-statistics").Component, {
        workspaceId: "workspace-a", navigation: navHost, tab: { state: undefined, setState: vi.fn() }, theme,
      }));
    });
    expect(navHost.openAgent).not.toHaveBeenCalled();
    await act(async () => statsHost.unmount());

    // 3) Full-screen route mount (Insights / Settings) and Entry currentScreen cancel pendingReturn.
    for (const kind of ["currentScreen", "insights", "settings"] as const) {
      mocks.focused = "agent-a";
      const h = setup();
      const entry = await h.mountEntry({ currentScreen: null });
      h.resolve(); await h.snapshot();
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      let routeTree: ReturnType<typeof create> | undefined;
      if (kind === "currentScreen") {
        await act(async () => {
          entry.update(createElement(h.sidebarItem.Component, {
            currentScreen: { screenId: "insights", params: {} }, openScreen: vi.fn(), openPopover: vi.fn(),
          }));
        });
      } else {
        await act(async () => {
          routeTree = create(createElement(
            kind === "insights" ? h.screens.insights.Component : h.settingsScreen.Component,
            { params: {}, navigation: { openAgent: vi.fn() } },
          ));
        });
      }
      mocks.focused = null;
      const nav = { openAgent: vi.fn() };
      let stats!: ReturnType<typeof create>;
      await act(async () => {
        stats = create(createElement(h.workspacePanels.get("workspace-statistics").Component, {
          workspaceId: "workspace-a", navigation: nav, tab: { state: undefined, setState: vi.fn() }, theme,
        }));
      });
      expect(nav.openAgent).not.toHaveBeenCalled();
      await act(async () => { stats.unmount(); routeTree?.unmount(); entry.unmount(); });
    }
  });

  test("stale directory hints (outdated currentModeId and metadata) still match focused composer by handle identity", async () => {
    mocks.focused = null;
    mocks.composers["agent-stale"] = {
      context: "agent",
      prompt: "",
      focus: vi.fn(async () => {}),
      agent: {
        provider: "codex",
        model: null,
        mode: "auto",
        thinking: null,
        options: {},
        metadata: { rev: 2, fresh: true },
      },
    };
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve();
    await h.snapshot([
      {
        id: "agent-stale",
        workspaceId: "workspace-stale",
        title: "Stale Hint Agent",
        provider: "codex",
        currentModeId: "plan",
        metadata: { rev: 1 },
      },
    ]);
    await h.focus("agent-stale");
    expect(h.client.openPanel.mock.calls).toEqual([
      ["workspace-context", { workspaceId: "workspace-stale", location: "workspace" }],
      ["workspace-fleet", { workspaceId: "workspace-stale", location: "workspace" }],
      ["workspace-statistics", { workspaceId: "workspace-stale", location: "workspace" }],
    ]);
    await act(async () => entry.unmount());
  });

  test("homogeneous large directory keeps keystrokes O(1) after match and skips probing once all workspaces are initialized", async () => {
    const count = 40;
    const entries = Array.from({ length: count }, (_, i) => {
      const id = `agent-${i}`;
      mocks.composers[id] = {
        context: "agent",
        prompt: "",
        focus: vi.fn(async () => {}),
        agent: { provider: "codex", model: null, mode: "auto", thinking: null, options: {}, metadata: {} },
      };
      return { id, workspaceId: `workspace-${i}`, title: `Agent ${i}`, provider: "codex", currentModeId: "auto", metadata: {} };
    });

    mocks.focused = null;
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve();
    await h.snapshot(entries);

    // Focus agent-15 and complete its cold return so pendingReturn clears.
    await h.focus("agent-15");
    expect(h.client.openPanel).toHaveBeenCalledWith("workspace-statistics", { workspaceId: "workspace-15", location: "workspace" });
    mocks.focused = null;
    const nav = { openAgent: vi.fn() };
    let stats15!: ReturnType<typeof create>;
    await act(async () => {
      stats15 = create(createElement(h.workspacePanels.get("workspace-statistics").Component, {
        workspaceId: "workspace-15", navigation: nav, tab: { state: undefined, setState: vi.fn() }, theme,
      }));
    });
    expect(nav.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-15" });

    // Initialize 38 more workspaces (0..38), leaving workspace-39 uninitialized.
    for (let i = 0; i < count - 1; i++) {
      if (i === 15) continue;
      await h.focus(`agent-${i}`);
    }

    // Track any full-directory scans of the 40-entry agents Map via Map.prototype.values.
    let agentDirectoryScans = 0;
    const origValues = Map.prototype.values;
    const valuesSpy = vi.spyOn(Map.prototype, "values").mockImplementation(function (this: Map<unknown, unknown>) {
      if (this.size === count && this.has("agent-0") && this.has("agent-39")) agentDirectoryScans++;
      return origValues.call(this);
    });
    try {
      // With 39 initialized and 1 uninitialized, keystrokes on initialized agent-15 stay O(1) with 0 directory scans.
      await h.focus("agent-15");
      h.client.composers.mockClear();
      agentDirectoryScans = 0;
      for (const prompt of ["a", "ab", "abc"]) {
        mocks.composers["agent-15"] = { ...mocks.composers["agent-15"], prompt };
        await act(async () => { emitComposers(); await Promise.resolve(); });
      }
      expect(h.client.composers.mock.calls).toEqual([
        [{ agentId: "agent-15" }],
        [{ agentId: "agent-15" }],
        [{ agentId: "agent-15" }],
      ]);
      expect(agentDirectoryScans).toBe(0);

      // Initialize the final workspace-39.
      await h.focus("agent-39");

      // Once all 40 workspaces are initialized, focus switches and keystrokes trigger 0 composer probes and 0 directory scans.
      h.client.composers.mockClear();
      agentDirectoryScans = 0;
      await h.focus("agent-0");
      mocks.composers["agent-0"] = { ...mocks.composers["agent-0"], prompt: "done" };
      await act(async () => { emitComposers(); await Promise.resolve(); });
      await h.focus("agent-39");
      expect(h.client.composers).not.toHaveBeenCalled();
      expect(agentDirectoryScans).toBe(0);
    } finally {
      valuesSpy.mockRestore();
    }

    await act(async () => { stats15.unmount(); entry.unmount(); });
  });

  test("WorkspacePanels.hasUninitializedWorkspace stays O(1)-consistent across upsert, archive, move, remove, claim, fail, complete, eviction, and clear", async () => {
    const { WorkspacePanels } = await import("../client/workspace");
    const panels = new WorkspacePanels();
    expect(panels.hasUninitializedWorkspace()).toBe(false);

    // Upsert active agent -> uninitialized workspace present.
    panels.upsert({ id: "a1", workspaceId: "ws-1", title: "A1" });
    expect(panels.hasUninitializedWorkspace()).toBe(true);

    // Archive agent -> no active agents left in ws-1.
    panels.upsert({ id: "a1", workspaceId: "ws-1", title: "A1", archivedAt: "2026-01-01T00:00:00Z" });
    expect(panels.hasUninitializedWorkspace()).toBe(false);

    // Unarchive -> back to uninitialized.
    panels.upsert({ id: "a1", workspaceId: "ws-1", title: "A1", archivedAt: null });
    expect(panels.hasUninitializedWorkspace()).toBe(true);

    // Claim -> initializing counts as initialized; fail rolls back to uninitialized.
    expect(panels.claim("ws-1")).toBe(true);
    expect(panels.hasUninitializedWorkspace()).toBe(false);
    panels.fail("ws-1");
    expect(panels.hasUninitializedWorkspace()).toBe(true);

    // Complete -> ws-1 initialized.
    expect(panels.claim("ws-1")).toBe(true);
    panels.complete("ws-1");
    expect(panels.hasUninitializedWorkspace()).toBe(false);

    // Move a1 to uninitialized ws-2 -> uninitialized workspace becomes true.
    panels.upsert({ id: "a1", workspaceId: "ws-2", title: "A1" });
    expect(panels.hasUninitializedWorkspace()).toBe(true);

    // Remove a1 -> no active agents left in ws-2.
    panels.remove("a1");
    expect(panels.hasUninitializedWorkspace()).toBe(false);

    // Eviction consistency: keep active agent in ws-0 while completing 256 newer workspaces (> MAX_INITIALIZED_WORKSPACES).
    panels.upsert({ id: "a0", workspaceId: "ws-0", title: "A0" });
    panels.claim("ws-0");
    panels.complete("ws-0");
    expect(panels.hasUninitializedWorkspace()).toBe(false);
    for (let i = 1; i <= 256; i++) {
      panels.claim(`ws-evict-${i}`);
      panels.complete(`ws-evict-${i}`);
    }
    // ws-0 was evicted from bounded initialized map while a0 is still active -> synced back as uninitialized.
    expect(panels.hasInitialized("ws-0")).toBe(false);
    expect(panels.hasUninitializedWorkspace()).toBe(true);

    panels.clear();
    expect(panels.hasUninitializedWorkspace()).toBe(false);
  });
});
