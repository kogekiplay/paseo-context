import type { PluginClientContext } from "@getpaseo/plugin/client";
import { act, create } from "react-test-renderer";
import { createElement, useSyncExternalStore } from "react";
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
  sidebarRow: vi.fn(() => null),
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
  SidebarRow: mocks.sidebarRow,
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

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setup(input: Partial<Preferences> = {}) {
  const values = preferenceSchema.parse(input);
  let resolve!: (value: Preferences) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<Preferences>((done, fail) => { resolve = done; reject = fail; });
  const commands: Record<string, any> = {}, screens: Record<string, any> = {};
  const panels = new Map<string, any>(), workspacePanels = new Map<string, any>();
  const removers: Array<ReturnType<typeof vi.fn>> = [];
  let observer: any, slash: any, sidebarItem: any, settingsScreen: any;
  const client = {
    rpc: vi.fn(() => pending), openPanel: vi.fn(), openScreen: vi.fn(), openSettings: vi.fn(),
    composers: vi.fn((selector: { agentId?: string; focused?: boolean }) => {
      const id = selector.agentId ?? mocks.focused;
      return id && id in mocks.composers ? [mocks.composers[id]] : [];
    }),
    addAgentPanel: vi.fn((panel: any) => {
      panels.set(panel.id, panel);
      const remove = vi.fn(() => { panels.delete(panel.id); }); removers.push(remove);
      return remove;
    }),
    addWorkspacePanel: vi.fn((panel: any) => {
      workspacePanels.set(panel.id, panel);
      const remove = vi.fn(() => { workspacePanels.delete(panel.id); }); removers.push(remove);
      return remove;
    }),
    addScreen: (screen: any) => { screens[screen.id] = screen; },
    addSidebarHeaderItem: vi.fn((item: any) => { sidebarItem = item; }),
    addSettingsScreen: vi.fn((screen: any) => { settingsScreen = screen; }),
    addCommandCenterItem: (command: any) => { commands[command.id] = command; },
    addSlashCommand: (command: any) => { slash = command; },
    addComposerPill: vi.fn(),
    paseo: { agents: { list: vi.fn(async () => ({ subscription: { subscribe: (value: any) => { observer = value; } } })) } },
  };
  const dispose = contribute(client as unknown as PluginClientContext);
  cleanups.push(dispose);
  const invocation = { agent: { id: "agent-a" }, workspace: { id: "workspace-a" }, openScreen: vi.fn() };
  return {
    client, commands, screens, panels, workspacePanels, removers, dispose, invocation,
    get sidebarItem() { return sidebarItem; },
    get settingsScreen() { return settingsScreen; },
    resolve: () => resolve(values),
    reject: (error: Error) => reject(error),
    submit: (args = "", override: Partial<typeof invocation> = {}) => slash.onSubmit({ ...invocation, ...override, args }),
    upsert: (agent: any) => {
      mocks.agents[agent.id] = agent;
      observer.update({ type: "agent_update", payload: { kind: "upsert", agent } });
    },
    remove: (agentId: string) => {
      delete mocks.agents[agentId];
      observer.update({ type: "agent_update", payload: { kind: "remove", agentId } });
    },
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
          currentScreen: null,
          openScreen: vi.fn(),
          openPopover: vi.fn(),
          ...props,
        }));
      });
      return entry;
    },
  };
}

async function mountWorkspace(
  h: ReturnType<typeof setup>,
  mode = "context",
  navigation = { openAgent: vi.fn() },
  workspaceId = "workspace-a",
) {
  const tab = { state: undefined, setState: vi.fn() };
  let panel!: ReturnType<typeof create>;
  await act(async () => {
    panel = create(createElement(h.workspacePanels.get(`workspace-${mode}`).Component, {
      workspaceId, navigation, tab,
      theme: { colors: { surface0: "white", foregroundMuted: "gray", border: "gray" } },
    }));
  });
  return { panel, navigation, tab };
}

describe("Workspace tabs", () => {
  test("registers context, fleet and statistics in the workspace + menu without composer pills", async () => {
    mocks.focused = null;
    const h = setup(); h.resolve(); await h.snapshot();
    expect([...h.workspacePanels.keys()]).toEqual(["workspace-context", "workspace-fleet", "workspace-statistics"]);
    expect([...h.workspacePanels.values()].map((panel) => panel.title)).toEqual(["context", "fleet", "statistics"]);
    expect([...h.workspacePanels.values()].every((panel) => panel.locations.join() === "workspace")).toBe(true);
    expect(h.client.addComposerPill).not.toHaveBeenCalled();
  });

  test("a cold native mount creates all three tabs upfront via Entry, uses statistics' committed navigator, then returns to the conversation", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel.mock.calls).toEqual([
      ["workspace-context", { workspaceId: "workspace-a", location: "workspace" }],
      ["workspace-fleet", { workspaceId: "workspace-a", location: "workspace" }],
      ["workspace-statistics", { workspaceId: "workspace-a", location: "workspace" }],
    ]);
    expect(mocks.composers["agent-a"].focus).not.toHaveBeenCalled();
    // The host switches away from the source tab before its surface commits.
    mocks.focused = null;
    const { panel, navigation, tab } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
    expect(navigation.openAgent.mock.invocationCallOrder[0]).toBeGreaterThan(h.client.openPanel.mock.invocationCallOrder.at(-1)!);
    expect(mocks.composers["agent-a"].focus).not.toHaveBeenCalled();
    expect(tab.setState).toHaveBeenCalledWith({ agentId: "agent-a" });
    expect(h.client.addComposerPill).not.toHaveBeenCalled();
    await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => { entry.unmount(); panel.unmount(); });
  });

  test("imperative fallback initializes default tabs even when the sidebar item is not mounted", async () => {
    const h = setup();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel.mock.calls).toEqual([
      ["workspace-context", { workspaceId: "workspace-a", location: "workspace" }],
      ["workspace-fleet", { workspaceId: "workspace-a", location: "workspace" }],
      ["workspace-statistics", { workspaceId: "workspace-a", location: "workspace" }],
    ]);
    mocks.focused = null;
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
    await act(async () => panel.unmount());
  });

  test("agent commands select the originating workspace without opening standalone screens", async () => {
    mocks.focused = null;
    const h = setup(); h.resolve(); await h.snapshot();
    await h.commands.context.onSelect(h.invocation);
    await h.submit(); await h.submit("current"); await h.submit("fleet");
    await h.commands.fleet.onSelect({ ...h.invocation, agent: { id: "agent-b" }, workspace: { id: "workspace-b" } });
    await h.submit("stats");
    expect(h.client.openPanel.mock.calls).toEqual([
      ...Array.from({ length: 3 }, () => ["workspace-context", { workspaceId: "workspace-a", location: "workspace" }]),
      ["workspace-fleet", { workspaceId: "workspace-a", location: "workspace" }],
      ["workspace-fleet", { workspaceId: "workspace-b", location: "workspace" }],
      ["workspace-statistics", { workspaceId: "workspace-a", location: "workspace" }],
    ]);
    expect(h.client.openScreen).not.toHaveBeenCalled();
  });

  test("uses a host-bound surface navigator synchronously when available instead of stale input visibility", async () => {
    mocks.focused = null;
    const h = setup(); h.resolve(); await h.snapshot();
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    const entry = await h.mountEntry();
    await h.focus("agent-a");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
    expect(navigation.openAgent.mock.invocationCallOrder[0]).toBeGreaterThan(h.client.openPanel.mock.invocationCallOrder.at(-1)!);
    expect(mocks.composers["agent-a"].focus).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); panel.unmount(); });
  });

  test("workspace tabs share the selected agent, persist it and reject agents from other workspaces", async () => {
    mocks.focused = null;
    const h = setup(); h.resolve(); await h.snapshot();
    const navigation = { openAgent: vi.fn() }, tab = { state: { agentId: "other-workspace-agent" }, setState: vi.fn() };
    mocks.agents["other-workspace-agent"] = { id: "other-workspace-agent", workspaceId: "workspace-b" };
    let panel!: ReturnType<typeof create>;
    const props = { workspaceId: "workspace-a", navigation, tab,
      theme: { colors: { surface0: "white", foregroundMuted: "gray", border: "gray" } } };
    await act(async () => { panel = create(createElement(h.workspacePanels.get("workspace-statistics").Component, props)); });
    expect(mocks.frame).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "agent-a", mode: "statistics" }), undefined);
    expect(tab.setState).toHaveBeenCalledWith({ agentId: "agent-a" });
    await act(async () => panel.unmount());
    expect(navigation.openAgent).not.toHaveBeenCalled();
  });

  test("disabled placement avoids default initialization, and teardown cancels it before navigation", async () => {
    const hidden = setup({ defaultPlacement: "hide" });
    const hiddenEntry = await hidden.mountEntry();
    hidden.resolve(); await hidden.snapshot();
    expect(hidden.client.openPanel).not.toHaveBeenCalled();
    expect(hidden.client.addComposerPill).not.toHaveBeenCalled();
    await act(async () => hiddenEntry.unmount());

    const h = setup();
    mocks.settings = { status: "loading" };
    const entry = await h.mountEntry();
    await h.snapshot();
    h.dispose();
    h.resolve();
    await flushMicrotasks();
    expect(h.client.openPanel).not.toHaveBeenCalled();
    expect(mocks.composers["agent-a"].focus).not.toHaveBeenCalled();
    await act(async () => entry.unmount());
  });

  test("retained background composers never create default tabs or change focus", async () => {
    mocks.focused = "agent-b";
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).not.toHaveBeenCalled();
    expect(mocks.composers["agent-a"].focus).not.toHaveBeenCalled();
    expect(mocks.composers["agent-b"].focus).not.toHaveBeenCalled();
    expect(h.client.addComposerPill).not.toHaveBeenCalled();
    await act(async () => entry.unmount());
  });

  test("a failed first opening rolls back its claim and supports a cold retry", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.focused = null;
      const h = setup(); h.resolve(); await h.snapshot();
      const entry = await h.mountEntry();
      h.client.openPanel.mockImplementationOnce(() => { throw new Error("Workspace not ready"); });
      await h.focus("agent-a");
      expect(h.client.openPanel).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
      // Switching focus away and back retries because the workspace claim rolled back.
      await h.focus(null);
      await h.focus("agent-a");
      expect(h.client.openPanel).toHaveBeenCalledTimes(4);
      mocks.focused = null;
      const { panel, navigation } = await mountWorkspace(h, "statistics");
      expect(h.client.openPanel).toHaveBeenCalledTimes(4);
      expect(navigation.openAgent).toHaveBeenCalledOnce();
      await act(async () => { entry.unmount(); panel.unmount(); });
    } finally { errorSpy.mockRestore(); }
  });

  test("a failed explicit return never retries completed tab creation", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.focused = null;
      const h = setup(); h.resolve(); await h.snapshot();
      const navigation = { openAgent: vi.fn(() => { throw new Error("Navigation unavailable"); }) };
      const { panel } = await mountWorkspace(h, "statistics", navigation);
      const entry = await h.mountEntry();
      await h.focus("agent-a");
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      expect(errorSpy).toHaveBeenCalled();
      await h.snapshot();
      await h.focus(null);
      await h.focus("agent-a");
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      await act(async () => { entry.unmount(); panel.unmount(); });
    } finally { errorSpy.mockRestore(); }
  });

  test("observer unmount cancels a pending return while preserving all created tabs", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => entry.unmount());
    mocks.focused = null;
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => panel.unmount());
  });

  test("a delayed panel mount after expiry preserves created tabs and never navigates", async () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      const entry = await h.mountEntry();
      h.resolve(); await h.snapshot();
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(501);
      mocks.focused = null;
      const { panel, navigation } = await mountWorkspace(h, "statistics");
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      expect(navigation.openAgent).not.toHaveBeenCalled();
      await act(async () => { entry.unmount(); panel.unmount(); });
    } finally { vi.useRealTimers(); }
  });

  test("observer unmount cancels before target panel's layout effect in the same React commit", async () => {
    const h = setup();
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(createElement(h.sidebarItem.Component, {
        currentScreen: null, openScreen: vi.fn(), openPopover: vi.fn(),
      }));
    });
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    mocks.focused = null;
    const navigation = { openAgent: vi.fn() };
    await act(async () => tree.update(createElement(h.workspacePanels.get("workspace-statistics").Component, {
      workspaceId: "workspace-a", navigation, tab: { state: undefined, setState: vi.fn() },
      theme: { colors: { surface0: "white", foregroundMuted: "gray", border: "gray" } },
    })));
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => tree.unmount());
  });

  test("imperative reconcile and mounted observer share the observer's lifetime", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => entry.unmount());
    mocks.focused = null;
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => panel.unmount());
  });

  test("moving an agent cancels the old workspace return and initializes the new workspace", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => {
      h.upsert({ ...mocks.agents["agent-a"], workspaceId: "workspace-b" });
    });
    await flushMicrotasks();
    expect(h.client.openPanel).toHaveBeenCalledTimes(6);
    expect(h.client.openPanel).toHaveBeenLastCalledWith("workspace-statistics", { workspaceId: "workspace-b", location: "workspace" });
    // Mounting the new workspace finishes the new return and goes back to agent-a.
    mocks.focused = null;
    const newPanel = await mountWorkspace(h, "statistics", { openAgent: vi.fn() }, "workspace-b");
    expect(newPanel.navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
    // Mounting the old workspace afterward must not trigger any navigation.
    const oldPanel = await mountWorkspace(h, "statistics", { openAgent: vi.fn() }, "workspace-a");
    expect(oldPanel.navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); oldPanel.panel.unmount(); newPanel.panel.unmount(); });
  });

  test("a different focused agent cancels a cold return, including while the observer stays mounted", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    await h.focus("agent-b");
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); panel.unmount(); });
  });

  test("live source updates keep an in-flight return intact", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    await h.snapshot();
    await act(async () => {
      h.upsert({ id: "agent-a", workspaceId: "workspace-a", title: "Agent A Updated" });
    });
    mocks.focused = null;
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).toHaveBeenCalledOnce();
    await act(async () => { entry.unmount(); panel.unmount(); });
  });

  test("waits for panel registration before opening a tab", async () => {
    mocks.focused = null;
    const h = setup();
    const opening = h.submit();
    await Promise.resolve();
    expect(h.client.openPanel).not.toHaveBeenCalled();
    h.resolve(); await opening;
    expect(h.workspacePanels.has("workspace-context")).toBe(true);
    expect(h.client.openPanel).toHaveBeenCalledOnce();
  });

  test("respects Explorer-only placement for context while fleet uses workspace tabs", async () => {
    mocks.focused = null;
    const h = setup({ defaultPlacement: "sidebar" }); h.resolve();
    await h.submit(); await h.submit("fleet");
    expect(h.client.openPanel.mock.calls).toEqual([
      ["context", { agentId: "agent-a", workspaceId: "workspace-a", location: "explorer" }],
      ["workspace-fleet", { workspaceId: "workspace-a", location: "workspace" }],
    ]);
  });

  test("hidden panels retain explicit screen access without opening unregistered tabs", async () => {
    mocks.focused = null;
    const h = setup({ defaultPlacement: "hide", fleetTab: false }); h.resolve();
    await h.submit(); await h.submit("fleet");
    expect(h.panels.size).toBe(0);
    expect([...h.workspacePanels.keys()]).toEqual(["workspace-statistics"]);
    expect(h.client.openPanel).not.toHaveBeenCalled();
    expect(h.client.openScreen.mock.calls).toEqual([
      [{ screenId: "context", params: { agentId: "agent-a", mode: "context" } }],
      [{ screenId: "context", params: { agentId: "agent-a", mode: "fleet" } }],
    ]);
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(createElement(h.screens.context.Component,
      { params: { agentId: "agent-a", mode: "fleet" } })); });
    expect(mocks.frame).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "fleet", agentId: "agent-a", overlay: false }), undefined);
    await act(async () => renderer.unmount());
  });

  test("modal and insights remain explicit alternatives", async () => {
    mocks.focused = null;
    const h = setup(); h.resolve();
    await h.submit("modal"); await h.submit("insights");
    expect(h.client.openPanel).not.toHaveBeenCalled();
    expect(h.client.openScreen).toHaveBeenCalledWith({ screenId: "context", params: { agentId: "agent-a", mode: "modal" } });
    expect(h.invocation.openScreen).toHaveBeenCalledWith({ screenId: "insights" });
  });

  test("native log sessions remain accessible without inventing a Paseo agent tab", async () => {
    mocks.focused = null;
    const h = setup(); h.resolve();
    await h.commands.context.onSelect({ ...h.invocation, agent: { id: "native:codex/session" } });
    expect(h.client.openPanel).not.toHaveBeenCalled();
    expect(h.client.openScreen).toHaveBeenCalledWith({ screenId: "context", params: { agentId: "native:codex/session", mode: "context" } });
  });

  test("teardown removes owned panels and cancels deferred navigation", async () => {
    mocks.focused = null;
    const loaded = setup(); loaded.resolve(); await loaded.snapshot(); loaded.dispose();
    expect(loaded.panels.size).toBe(0);
    expect(loaded.workspacePanels.size).toBe(0);
    expect(loaded.client.addComposerPill).not.toHaveBeenCalled();
    expect(loaded.removers.every((remove) => remove.mock.calls.length === 1)).toBe(true);
    const pending = setup(), opening = pending.submit();
    pending.dispose(); pending.resolve(); await opening;
    expect(pending.client.openPanel).not.toHaveBeenCalled();
    expect(pending.client.openScreen).not.toHaveBeenCalled();
  });

  test("cross-workspace or unchanged agent_update does not re-render unrelated WorkspaceSurface", async () => {
    mocks.focused = null;
    const h = setup(); h.resolve(); await h.snapshot();
    const { panel } = await mountWorkspace(h, "context");
    mocks.frame.mockClear();
    // Same workspace, identical PanelAgent fields (e.g. live running/status churn).
    await act(async () => {
      h.upsert({ id: "agent-a", workspaceId: "workspace-a", title: "Agent A", status: "running" });
    });
    expect(mocks.frame).not.toHaveBeenCalled();
    // Different workspace upsert must not re-render workspace-a.
    await act(async () => {
      h.upsert({ id: "agent-other", workspaceId: "workspace-b", title: "Other" });
    });
    expect(mocks.frame).not.toHaveBeenCalled();
    // Actual title change in workspace-a does re-render workspace-a.
    await act(async () => {
      h.upsert({ id: "agent-a", workspaceId: "workspace-a", title: "Agent A Renamed" });
    });
    expect(mocks.frame).toHaveBeenCalledTimes(1);
    await act(async () => panel.unmount());
  });

  test("workspace-statistics is registered once and not torn down when toggling defaultPlacement or fleetTab", async () => {
    mocks.focused = null;
    const h = setup({ defaultPlacement: "all", fleetTab: true }); h.resolve(); await h.snapshot();
    const statsBefore = h.workspacePanels.get("workspace-statistics");
    const statsAddCalls = () => h.client.addWorkspacePanel.mock.calls.filter(([p]: any) => p.id === "workspace-statistics").length;
    expect(statsAddCalls()).toBe(1);
    mocks.settings = { status: "ready", revision: "rev-2", values: preferenceSchema.parse({ defaultPlacement: "sidebar", fleetTab: false }) };
    const { panel } = await mountWorkspace(h, "statistics");
    expect(statsAddCalls()).toBe(1);
    expect(h.workspacePanels.get("workspace-statistics")).toBe(statsBefore);
    expect(h.workspacePanels.has("workspace-fleet")).toBe(false);
    expect(h.workspacePanels.has("workspace-context")).toBe(false);
    await act(async () => panel.unmount());
  });

  test("dispose invokes static registration cleanups when supplied by host", async () => {
    const staticCleanups = Array.from({ length: 10 }, () => vi.fn());
    let index = 0;
    const nextCleanup = () => staticCleanups[index++];
    const client = {
      rpc: vi.fn(() => Promise.resolve(preferenceSchema.parse({}))),
      openPanel: vi.fn(), openScreen: vi.fn(), openSettings: vi.fn(),
      composers: () => [],
      addAgentPanel: vi.fn(() => vi.fn()),
      addWorkspacePanel: vi.fn(() => vi.fn()),
      addScreen: vi.fn(nextCleanup),
      addSidebarHeaderItem: vi.fn(nextCleanup),
      addSettingsScreen: vi.fn(nextCleanup),
      addCommandCenterItem: vi.fn(nextCleanup),
      addSlashCommand: vi.fn(nextCleanup),
      addComposerPill: vi.fn(() => ({ remove: vi.fn() })),
      paseo: { agents: { list: vi.fn(async () => ({ subscription: { subscribe: vi.fn() } })) } },
    };
    const dispose = contribute(client as unknown as PluginClientContext);
    dispose();
    expect(staticCleanups.every((fn) => fn.mock.calls.length === 1)).toBe(true);
    expect(client.addComposerPill).not.toHaveBeenCalled();
  });

  test("WorkspacePanels bounds workspaceRevisions, keeps workspace initialized on agent removal, and scopes activationToken per workspace:mode", async () => {
    const { WorkspacePanels } = await import("../client/workspace");
    const panels = new WorkspacePanels();
    for (let i = 0; i < 160; i++) {
      panels.upsert({ id: `a-${i}`, workspaceId: `ws-${i}`, title: `Agent ${i}` });
      panels.select(`ws-${i}`, `a-${i}`);
      panels.activatePanel(`ws-${i}`, "context");
    }
    // Oldest workspaces (ws-0..ws-31) were evicted from bounded workspaceRevisions map.
    expect(panels.workspaceSnapshot("ws-0")).toBe(0);
    // Most recent workspaces remain tracked.
    expect(panels.workspaceSnapshot("ws-159")).toBeGreaterThan(0);
    expect(panels.panelActivation("ws-159", "context")).toBe(1);
    // Workspace initialization state is tracked per workspace and survives agent removal.
    expect(panels.claim("ws-159")).toBe(true);
    expect(panels.claim("ws-159")).toBe(false);
    panels.complete("ws-159");
    panels.remove("a-159");
    expect(panels.hasInitialized("ws-159")).toBe(true);
    // Switching agent does NOT bump sibling panel activation tokens.
    panels.select("ws-159", "a-159-alt");
    expect(panels.panelActivation("ws-159", "context")).toBe(1);
    expect(panels.panelActivation("ws-159", "fleet")).toBe(0);
    expect(panels.panelActivation("ws-159", "statistics")).toBe(0);
    // Explicit panel activation wakes only the target panel mode.
    panels.activatePanel("ws-159", "fleet");
    expect(panels.panelActivation("ws-159", "fleet")).toBe(1);
    expect(panels.panelActivation("ws-159", "context")).toBe(1);
    expect(panels.panelActivation("ws-159", "statistics")).toBe(0);
    panels.clear();

    // End-to-end check via contribute(): opening fleet bumps only fleet's activationToken, not sibling context.
    mocks.focused = null;
    const h = setup(); h.resolve(); await h.snapshot();
    const ctxPanel = await mountWorkspace(h, "context");
    const fleetPanel = await mountWorkspace(h, "fleet");
    const tokenOf = (mode: string) => {
      const call = [...mocks.frame.mock.calls].reverse().find(([p]: any) => p.mode === mode) as any;
      return call?.[0]?.activationToken;
    };
    const ctxBefore = tokenOf("context");
    const fleetBefore = tokenOf("fleet");
    await act(async () => { await h.submit("fleet"); });
    expect(tokenOf("fleet")).toBeGreaterThan(fleetBefore);
    expect(tokenOf("context")).toBe(ctxBefore);
    await act(async () => { ctxPanel.panel.unmount(); fleetPanel.panel.unmount(); });
  });

  test("never calls client.addComposerPill across initial snapshot, agent updates, subagent creation, and teardown", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    mocks.focused = null;
    const { panel } = await mountWorkspace(h);
    mocks.composers["agent-sub"] = { context: "agent", prompt: "", focus: vi.fn(async () => {}) };
    await act(async () => {
      h.upsert({ id: "agent-sub", workspaceId: "workspace-a", title: "Subagent" });
      h.upsert({ id: "agent-a", workspaceId: "workspace-a", title: "Agent A", status: "running" });
      h.remove("agent-sub");
    });
    expect(h.client.addComposerPill).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); panel.unmount(); });
    h.dispose();
    expect(h.client.addComposerPill).not.toHaveBeenCalled();
  });

  test("subagent drawer creation in an initialized workspace adds no pill, opens no extra tabs, and never steals focus", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    mocks.focused = null;
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).toHaveBeenCalledTimes(1);

    h.client.openPanel.mockClear();
    h.client.composers.mockClear();
    navigation.openAgent.mockClear();
    mocks.focused = "agent-a";
    mocks.composers["agent-sub"] = { context: "agent", prompt: "", focus: vi.fn(async () => {}) };

    // A subagent spawns in the same workspace while focus stays on parent agent-a.
    await act(async () => {
      h.upsert({ id: "agent-sub", workspaceId: "workspace-a", title: "Subagent Drawer" });
    });
    await flushMicrotasks();

    expect(h.client.addComposerPill).not.toHaveBeenCalled();
    expect(h.client.openPanel).not.toHaveBeenCalled();
    // agent_update skips imperative client.composers({ focused: true }) for an already initialized workspace.
    expect(h.client.composers.mock.calls.some(([sel]: any) => sel.focused)).toBe(false);
    expect(navigation.openAgent).not.toHaveBeenCalled();
    expect(mocks.composers["agent-a"].focus).not.toHaveBeenCalled();
    expect(mocks.composers["agent-sub"].focus).not.toHaveBeenCalled();

    // Live status churn on an already initialized workspace makes zero client.composers calls.
    h.client.composers.mockClear();
    await act(async () => {
      h.upsert({ id: "agent-a", workspaceId: "workspace-a", title: "Agent A", status: "running" });
    });
    expect(h.client.composers).not.toHaveBeenCalled();

    // Removing/archiving the subagent does not reset workspace initialization or reopen tabs.
    await act(async () => { h.remove("agent-sub"); });
    await h.focus("agent-a");
    expect(h.client.openPanel).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); panel.unmount(); });
  });

  test("focusing a second agent in an already initialized workspace does not reopen workspace tabs", async () => {
    const h = setup();
    const entry = await h.mountEntry();
    h.resolve(); await h.snapshot();
    mocks.focused = null;
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);

    h.client.openPanel.mockClear();
    navigation.openAgent.mockClear();
    mocks.composers["agent-a2"] = { context: "agent", prompt: "", focus: vi.fn(async () => {}) };
    await act(async () => {
      h.upsert({ id: "agent-a2", workspaceId: "workspace-a", title: "Agent A2" });
    });
    await h.focus("agent-a2");

    expect(h.client.openPanel).not.toHaveBeenCalled();
    expect(navigation.openAgent).not.toHaveBeenCalled();
    expect(mocks.composers["agent-a2"].focus).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); panel.unmount(); });
  });

  test("insightsEntry: false hides SidebarRow while still automatically initializing default tabs", async () => {
    mocks.settings = {
      status: "ready",
      revision: "rev-hide-entry",
      values: preferenceSchema.parse({ insightsEntry: false }),
    };
    const h = setup({ insightsEntry: false });
    const entry = await h.mountEntry();
    expect(mocks.sidebarRow).not.toHaveBeenCalled();

    h.resolve(); await h.snapshot();
    expect(mocks.sidebarRow).not.toHaveBeenCalled();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    mocks.focused = null;
    const { panel, navigation } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
    expect(mocks.sidebarRow).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); panel.unmount(); });
  });

  test("keystroke composer updates on an initialized focused agent do not re-render SidebarRow or rescan agents", async () => {
    mocks.settings = { status: "ready", revision: "rev-1", values: preferenceSchema.parse({ insightsEntry: true }) };
    mocks.composers["agent-c"] = { context: "agent", prompt: "", focus: vi.fn(async () => {}) };
    mocks.composers["agent-d"] = { context: "agent", prompt: "", focus: vi.fn(async () => {}) };
    const h = setup({ insightsEntry: true });
    const entry = await h.mountEntry();
    h.resolve();
    await h.snapshot([
      { id: "agent-a", workspaceId: "workspace-a", title: "Agent A" },
      { id: "agent-b", workspaceId: "workspace-b", title: "Agent B" },
      { id: "agent-c", workspaceId: "workspace-c", title: "Agent C" },
      { id: "agent-d", workspaceId: "workspace-d", title: "Agent D" },
    ]);
    mocks.focused = null;
    const { panel } = await mountWorkspace(h, "statistics");
    await h.focus("agent-a");
    expect(mocks.sidebarRow).toHaveBeenCalledTimes(1);
    mocks.sidebarRow.mockClear(); h.client.openPanel.mockClear(); h.client.composers.mockClear();
    for (const prompt of ["h", "he", "hel"]) {
      mocks.composers["agent-a"] = { context: "agent", prompt, focus: vi.fn(async () => {}) };
      await act(async () => { emitComposers(); await Promise.resolve(); });
    }
    expect(mocks.sidebarRow).not.toHaveBeenCalled();
    expect(h.client.openPanel).not.toHaveBeenCalled();
    expect(h.client.composers.mock.calls).toEqual([[{ agentId: "agent-a" }], [{ agentId: "agent-a" }], [{ agentId: "agent-a" }]]);
    await act(async () => { entry.unmount(); panel.unmount(); });
  });
  test("Major #2: useSettings ready initializes default tabs and opens panels without waiting on pending or rejected startup RPC", async () => {
    mocks.settings = { status: "ready", revision: "rev-1", values: preferenceSchema.parse({}) };
    const pendingRpc = setup();
    const entry1 = await pendingRpc.mountEntry();
    await pendingRpc.snapshot();
    expect(pendingRpc.client.openPanel).toHaveBeenCalledTimes(3);
    await pendingRpc.submit("fleet");
    expect(pendingRpc.client.openPanel).toHaveBeenLastCalledWith("workspace-fleet", { workspaceId: "workspace-a", location: "workspace" });
    await act(async () => entry1.unmount());
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rejectedRpc = setup();
      rejectedRpc.reject(new Error("RPC unavailable"));
      await flushMicrotasks();
      const entry2 = await rejectedRpc.mountEntry();
      await rejectedRpc.snapshot();
      expect(rejectedRpc.client.openPanel).toHaveBeenCalledTimes(3);
      mocks.focused = null;
      const { panel, navigation } = await mountWorkspace(rejectedRpc, "statistics");
      expect(rejectedRpc.client.openPanel).toHaveBeenCalledTimes(3);
      expect(navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
      await act(async () => { entry2.unmount(); panel.unmount(); });
    } finally { errorSpy.mockRestore(); }
  });
  test("Major #3: navigating to a plugin screen or another workspace during cold return cancels return navigation", async () => {
    const byCurrentScreen = setup();
    const entry = await byCurrentScreen.mountEntry({ currentScreen: null });
    byCurrentScreen.resolve(); await byCurrentScreen.snapshot();
    expect(byCurrentScreen.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => {
      entry.update(createElement(byCurrentScreen.sidebarItem.Component, {
        currentScreen: { screenId: "insights", params: {} }, openScreen: vi.fn(), openPopover: vi.fn(),
      }));
    });
    mocks.focused = null;
    const p1 = await mountWorkspace(byCurrentScreen, "statistics");
    expect(byCurrentScreen.client.openPanel).toHaveBeenCalledTimes(3);
    expect(p1.navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => { entry.unmount(); p1.panel.unmount(); });
    for (const screenKind of ["insights", "settings"] as const) {
      mocks.focused = "agent-a";
      const h = setup(), e = await h.mountEntry();
      h.resolve(); await h.snapshot();
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      let screenTree!: ReturnType<typeof create>;
      await act(async () => {
        screenTree = create(createElement(
          screenKind === "insights" ? h.screens.insights.Component : h.settingsScreen.Component,
          { params: {}, navigation: { openAgent: vi.fn() } },
        ));
      });
      mocks.focused = null;
      const mounted = await mountWorkspace(h, "statistics");
      expect(h.client.openPanel).toHaveBeenCalledTimes(3);
      expect(mounted.navigation.openAgent).not.toHaveBeenCalled();
      await act(async () => { screenTree.unmount(); e.unmount(); mounted.panel.unmount(); });
    }
    mocks.focused = "agent-a";
    const h = setup(), e = await h.mountEntry();
    h.resolve(); await h.snapshot();
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    mocks.focused = null;
    const other = await mountWorkspace(h, "context", { openAgent: vi.fn() }, "workspace-b");
    expect(other.navigation.openAgent).not.toHaveBeenCalled();
    const target = await mountWorkspace(h, "statistics", { openAgent: vi.fn() }, "workspace-a");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    expect(target.navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => { e.unmount(); other.panel.unmount(); target.panel.unmount(); });
  });
  test("Major #1: when Entry is hidden, initial snapshot syncs current workspace while switching to another existing workspace uses manual commands", async () => {
    const h = setup(); h.resolve();
    await h.snapshot([
      { id: "agent-a", workspaceId: "workspace-a", title: "Agent A" },
      { id: "agent-b", workspaceId: "workspace-b", title: "Agent B" },
    ]);
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    mocks.focused = null;
    const { panel } = await mountWorkspace(h, "statistics");
    expect(h.client.openPanel).toHaveBeenCalledTimes(3);
    h.client.openPanel.mockClear();
    await h.focus("agent-b");
    expect(h.client.openPanel).not.toHaveBeenCalled();
    await h.commands.context.onSelect({ agent: { id: "agent-b" }, workspace: { id: "workspace-b" }, openScreen: vi.fn() });
    await h.submit("fleet", { agent: { id: "agent-b" }, workspace: { id: "workspace-b" } });
    expect(h.client.openPanel.mock.calls).toEqual([
      ["workspace-context", { workspaceId: "workspace-b", location: "workspace" }],
      ["workspace-fleet", { workspaceId: "workspace-b", location: "workspace" }],
    ]);
    await act(async () => panel.unmount());
  });
  test("Minor #1: unmounting one of two simultaneous Entry observers preserves return; unmounting the last cancels it", async () => {
    const h1 = setup(), entryA = await h1.mountEntry(), entryB = await h1.mountEntry();
    h1.resolve(); await h1.snapshot();
    expect(h1.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => entryA.unmount());
    mocks.focused = null;
    const mounted1 = await mountWorkspace(h1, "statistics");
    expect(h1.client.openPanel).toHaveBeenCalledTimes(3);
    expect(mounted1.navigation.openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-a" });
    await act(async () => { entryB.unmount(); mounted1.panel.unmount(); });
    mocks.focused = "agent-a";
    const h2 = setup(), entryC = await h2.mountEntry(), entryD = await h2.mountEntry();
    h2.resolve(); await h2.snapshot();
    expect(h2.client.openPanel).toHaveBeenCalledTimes(3);
    await act(async () => entryC.unmount());
    await act(async () => entryD.unmount());
    mocks.focused = null;
    const mounted2 = await mountWorkspace(h2, "statistics");
    expect(h2.client.openPanel).toHaveBeenCalledTimes(3);
    expect(mounted2.navigation.openAgent).not.toHaveBeenCalled();
    await act(async () => mounted2.panel.unmount());
  });
  test("Minor #2: WorkspacePanels.emitWorkspace uses monotonic ticks so evicted workspaces never collide with old revision 1", async () => {
    const { WorkspacePanels } = await import("../client/workspace");
    const panels = new WorkspacePanels();
    panels.select("ws-0", "a-0");
    const initialRevision = panels.workspaceSnapshot("ws-0");
    expect(initialRevision).toBe(1);
    for (let i = 1; i <= 130; i++) panels.select(`ws-${i}`, `a-${i}`);
    expect(panels.workspaceSnapshot("ws-0")).toBe(0);
    panels.select("ws-0", "a-0-next");
    expect(panels.workspaceSnapshot("ws-0")).toBeGreaterThan(initialRevision);
    panels.clear();
  });
  test("Minor #3: skips composer probing when all workspaces are initialized and filters mismatched provider/mode hints", async () => {
    const h1 = setup(), entry1 = await h1.mountEntry();
    h1.resolve();
    await h1.snapshot([
      { id: "agent-a", workspaceId: "workspace-a", title: "Agent A" },
      { id: "agent-b", workspaceId: "workspace-b", title: "Agent B" },
    ]);
    mocks.focused = null;
    const pA = await mountWorkspace(h1, "statistics", { openAgent: vi.fn() }, "workspace-a");
    await h1.focus("agent-b");
    expect(h1.client.openPanel).toHaveBeenLastCalledWith("workspace-statistics", { workspaceId: "workspace-b", location: "workspace" });
    h1.client.composers.mockClear();
    await h1.focus("agent-a");
    await h1.focus("agent-b");
    expect(h1.client.composers).not.toHaveBeenCalled();
    await act(async () => { entry1.unmount(); pA.panel.unmount(); });
    mocks.focused = null;
    mocks.composers["agent-c"] = {
      context: "agent", prompt: "", focus: vi.fn(async () => {}),
      agent: { provider: "codex", model: null, mode: "auto", thinking: null, options: {}, metadata: { role: "target" } },
    };
    const h2 = setup(), entry2 = await h2.mountEntry();
    h2.resolve();
    await h2.snapshot([
      { id: "agent-a", workspaceId: "workspace-a", title: "Claude Plan", provider: "claude", currentModeId: "plan", metadata: { role: "other" } },
      { id: "agent-b", workspaceId: "workspace-b", title: "Codex Plan", provider: "codex", currentModeId: "plan", metadata: { role: "target" } },
      { id: "agent-c", workspaceId: "workspace-c", title: "Codex Auto", provider: "codex", currentModeId: "auto", metadata: { role: "target" } },
    ]);
    h2.client.composers.mockClear();
    await h2.focus("agent-c");
    const probedIds = h2.client.composers.mock.calls.filter(([sel]: any) => sel.agentId).map(([sel]: any) => sel.agentId);
    expect(probedIds).not.toContain("agent-a");
    expect(probedIds).not.toContain("agent-b");
    expect(probedIds).toContain("agent-c");
    expect(h2.client.openPanel).toHaveBeenCalledWith("workspace-context", { workspaceId: "workspace-c", location: "workspace" });
    await act(async () => entry2.unmount());
  });
});
