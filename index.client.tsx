import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useComposers, useSettings, type PluginAgentPanelProps, type PluginClientContext, type PluginComposer, type PluginScreenProps, type PluginSidebarItemProps, type PluginSurfaceProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { FrameSurface } from "./client/frame";
import { messages } from "./client/messages";
import { PreferencesScreen } from "./client/preferences";
import { WorkspacePanels, WorkspaceSurface, type PanelAgent, type PanelMode } from "./client/workspace";
import { preferences, preferencesRpc, type Preferences } from "./shared/contracts";

interface AgentComposerHint {
  provider?: string | null;
  currentModeId?: string | null;
  metadata?: Record<string, unknown> | null;
}

const HANDOFF_TIMEOUT_MS = 500;
const MAX_KNOWN_OPEN_AGENTS = 64;
const nowMs = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export default function contribute(client: PluginClientContext) {
  const lifetime = new AbortController();
  const controller = new WorkspacePanels(), agents = controller.agents;
  const mountedObservers = new Set<symbol>();
  const agentHints = new Map<string, AgentComposerHint>();
  const knownOpenAgentIds = new Set<string>();
  let options: Preferences | null = null, generation = 0;
  let lastFocusedAgentId: string | undefined;
  let navigation: PluginSurfaceProps["navigation"];
  let pendingReturn: { agentId: string; workspaceId: string; target: PanelMode;
    observed: boolean; deadline: number; timer: ReturnType<typeof setTimeout> } | undefined;
  let panelRemovers: Array<() => void> = [], panelKey = "";
  let statisticsRemover: (() => void) | undefined;
  const staticRemovers: Array<() => void> = [];
  const track = (cleanup: unknown) => { if (typeof cleanup === "function") staticRemovers.push(cleanup as () => void); };
  let activeTouched: Set<string> | null = null;
  const openModal = (id: string) => client.openScreen({ screenId: "context", params: { agentId: id, mode: "modal" } });
  const openSettings = () => client.openSettings("preferences");
  function rememberOpenAgent(agentId: string) {
    knownOpenAgentIds.delete(agentId);
    knownOpenAgentIds.add(agentId);
    while (knownOpenAgentIds.size > MAX_KNOWN_OPEN_AGENTS) {
      knownOpenAgentIds.delete(knownOpenAgentIds.values().next().value!);
    }
  }
  async function openAgentPanel(panel: PanelMode, agentId: string, workspaceId?: string) {
    if (!options) await ready;
    if (lifetime.signal.aborted) return;
    const workspace = workspaceId ?? agents.get(agentId)?.workspaceId;
    const available = panel === "context" ? options && options.defaultPlacement !== "hide" : panel === "fleet" ? options?.fleetTab : true;
    if (workspace && available && !agentId.startsWith("native:")) {
      rememberOpenAgent(agentId);
      controller.select(workspace, agentId);
      controller.activatePanel(workspace, panel);
      if (panel === "context" && options?.defaultPlacement === "sidebar") client.openPanel("context", { workspaceId: workspace, agentId, location: "explorer" });
      else client.openPanel(`workspace-${panel}`, { workspaceId: workspace, location: "workspace" });
    } else client.openScreen({ screenId: "context", params: { agentId, mode: panel } });
  }
  const openContext = (agentId: string, workspaceId?: string) => openAgentPanel("context", agentId, workspaceId);
  const common = { openSettings, openContext };
  function usePreferences() {
    const settings = useSettings(preferences);
    useEffect(() => { if (settings.status === "ready") updatePanels(settings.values); }, [settings.status === "ready" ? settings.revision : ""]);
    return settings;
  }
  function rememberNavigation(props: PluginSurfaceProps) { if (props.navigation) navigation = props.navigation; }
  function useCancelPendingReturnOnMount() {
    useLayoutEffect(() => { cancelPendingReturn(); }, []);
  }
  function Context(props: PluginAgentPanelProps) {
    rememberNavigation(props); usePreferences();
    useEffect(() => { rememberOpenAgent(props.params.agentId); }, [props.params.agentId]);
    return <FrameSurface {...props} {...common} mode="context" agentId={props.params.agentId} />;
  }
  function Fleet(props: PluginAgentPanelProps) {
    rememberNavigation(props); usePreferences();
    useEffect(() => { rememberOpenAgent(props.params.agentId); }, [props.params.agentId]);
    return <FrameSurface {...props} {...common} mode="fleet" agentId={props.params.agentId} />;
  }
  function useWorkspaceSurface(props: PluginWorkspacePanelProps, mode: PanelMode) {
    rememberNavigation(props); usePreferences();
    // Paseo 0.18.2 has no PluginWorkspacePanelProps.active flag and opening
    // workspace panels legitimately clears getFocusedAgent(). All default tabs
    // are created upfront once focus is confirmed, while cold-start return runs
    // in passive useEffect after all layout-phase cancel guards (cross-workspace
    // mount, full-screen route mount, currentScreen change, or last-observer
    // unmount), eliminating same-commit sibling order dependence.
    useLayoutEffect(() => {
      if (pendingReturn && pendingReturn.workspaceId !== props.workspaceId) cancelPendingReturn();
    }, [props.workspaceId]);
    useEffect(() => {
      const pending = pendingReturn;
      if (!pending || pending.workspaceId !== props.workspaceId || pending.target !== mode) return;
      cancelPendingReturn();
      const focused = client.composers({ focused: true })[0], agent = agents.get(pending.agentId);
      if (lifetime.signal.aborted || nowMs() > pending.deadline || !agent || agent.archivedAt || agent.workspaceId !== pending.workspaceId
        || focused && focused !== client.composers({ agentId: pending.agentId })[0]
        || !props.navigation) return;
      try {
        props.navigation.openAgent({ agentId: pending.agentId });
      } catch (error) { report(error); }
    });
  }
  function WorkspaceContext(props: PluginWorkspacePanelProps) { useWorkspaceSurface(props, "context"); return <WorkspaceSurface {...props} {...common} controller={controller} mode="context" />; }
  function WorkspaceFleet(props: PluginWorkspacePanelProps) { useWorkspaceSurface(props, "fleet"); return <WorkspaceSurface {...props} {...common} controller={controller} mode="fleet" />; }
  function WorkspaceStatistics(props: PluginWorkspacePanelProps) { useWorkspaceSurface(props, "statistics"); return <WorkspaceSurface {...props} {...common} controller={controller} mode="statistics" />; }
  function Screen(props: PluginScreenProps) {
    rememberNavigation(props);
    usePreferences();
    useCancelPendingReturnOnMount();
    const modal = props.params.mode === "modal", id = props.params.agentId;
    return <FrameSurface {...props} {...common} mode={modal ? "modal" : props.params.mode === "fleet" ? "fleet" : props.params.mode === "statistics" ? "statistics" : "context"} agentId={id} overlay={modal}
      onClose={() => id && (id.startsWith("native:") || !props.navigation ? openContext(id) : props.navigation.openAgent({ agentId: id }))} />;
  }
  function Insights(props: PluginScreenProps) { rememberNavigation(props); usePreferences(); useCancelPendingReturnOnMount(); return <FrameSurface {...props} {...common} mode="insights" />; }
  function Settings(props: PluginSurfaceProps) { rememberNavigation(props); useCancelPendingReturnOnMount(); return <PreferencesScreen {...props} settings={usePreferences()} />; }
  function updatePanels(next: Preferences) {
    options = next;
    const key = `${next.defaultPlacement}:${next.fleetTab}`;
    if (key === panelKey) return;
    cancelPendingReturn();
    panelKey = key;
    for (const remove of panelRemovers) remove(); panelRemovers = [];
    if (next.defaultPlacement !== "hide") panelRemovers.push(client.addAgentPanel({
      id: "context", title: messages.message("context"), icon: "ChartNoAxesCombined",
      locations: next.defaultPlacement === "tab" ? ["workspace"] : next.defaultPlacement === "sidebar" ? ["explorer"] : ["workspace", "explorer"],
      Component: Context,
    }));
    if (next.fleetTab) panelRemovers.push(client.addAgentPanel({ id: "fleet", title: messages.message("fleet"), icon: "Network", locations: ["workspace", "explorer"], Component: Fleet }));
    if (next.defaultPlacement !== "hide" && next.defaultPlacement !== "sidebar") panelRemovers.push(client.addWorkspacePanel({
      id: "workspace-context", title: messages.message("context"), icon: "ChartNoAxesCombined", locations: ["workspace"], Component: WorkspaceContext,
    }));
    if (next.fleetTab) panelRemovers.push(client.addWorkspacePanel({ id: "workspace-fleet", title: messages.message("fleet"), icon: "Network", locations: ["workspace"], Component: WorkspaceFleet }));
    if (!statisticsRemover) {
      statisticsRemover = client.addWorkspacePanel({ id: "workspace-statistics", title: messages.message("statistics"), icon: "ChartPie", locations: ["workspace"], Component: WorkspaceStatistics });
    }
    syncFocusedComposer(client.composers({ focused: true })[0]);
  }
  // Paseo 0.18.2 exposes focus subscriptions only via useComposers() inside a
  // mounted component (client.composers() is sync-only, composer pills always
  // render visibly, and composer items stay unmounted inside mobile sheets).
  // Hosting FocusedTabInitializer inside the sidebar header item keeps focus
  // tracking live across desktop and mobile. If the user explicitly hides this
  // sidebar item in Paseo Settings -> Sidebar, imperative sync still runs on
  // initial snapshot, preference updates, and new-agent upserts, while switching
  // to another existing workspace falls back to +, /context, or Command Center.
  function FocusedTabInitializer({
    settingsReady,
    settingsRevision,
    currentScreen,
  }: {
    settingsReady: boolean;
    settingsRevision: string;
    currentScreen: PluginSidebarItemProps["currentScreen"];
  }) {
    const focused = useComposers({ focused: true })[0];
    const revision = useSyncExternalStore(controller.subscribe, controller.snapshot);
    const ownerRef = useRef<symbol | undefined>(undefined);
    const owner = ownerRef.current ??= Symbol("default-tabs");
    // Layout cleanup runs before a newly mounted panel's layout effect, even
    // when the last observer unmounts in the very same React commit.
    useLayoutEffect(() => {
      mountedObservers.add(owner);
      return () => {
        mountedObservers.delete(owner);
        if (mountedObservers.size === 0 && pendingReturn?.observed) cancelPendingReturn();
      };
    }, [owner]);
    useLayoutEffect(() => {
      if (currentScreen) cancelPendingReturn();
    }, [currentScreen]);
    // Native clients retain hidden conversations. Mounting alone is not an
    // activity signal; only the host's focused composer may create default tabs.
    useEffect(() => {
      let active = true;
      if (currentScreen) {
        cancelPendingReturn();
        return () => { active = false; };
      }
      syncFocusedComposer(focused, () => active, true);
      return () => { active = false; };
    }, [focused, revision, settingsReady, settingsRevision, currentScreen, owner]);
    return null;
  }
  function Entry(props: PluginSidebarItemProps) {
    const settings = usePreferences();
    const settingsReady = settings.status === "ready";
    const settingsRevision = settingsReady ? settings.revision : "";
    return <>
      <FocusedTabInitializer
        settingsReady={settingsReady}
        settingsRevision={settingsRevision}
        currentScreen={props.currentScreen}
      />
      {settingsReady && settings.values.insightsEntry && <SidebarRow icon="ChartNoAxesCombined" active={props.currentScreen?.screenId === "insights"} onPress={() => props.openScreen({ screenId: "insights" })} />}
    </>;
  }
  track(client.addScreen({ id: "insights", title: messages.message("insights"), Component: Insights }));
  track(client.addScreen({ id: "context", title: messages.message("context"), Component: Screen }));
  track(client.addSidebarHeaderItem({ id: "insights", title: messages.message("insights"), Component: Entry }));
  track(client.addSettingsScreen({ id: "preferences", title: messages.message("settings"), icon: "Settings", Component: Settings }));
  track(client.addCommandCenterItem({ id: "insights", title: messages.message("insights"), icon: "ChartNoAxesCombined", context: "global",
    onSelect: ({ openScreen }) => openScreen({ screenId: "insights" }) }));
  track(client.addCommandCenterItem({ id: "context", title: messages.message("context"), icon: "ChartNoAxesCombined", context: "agent", onSelect: ({ agent, workspace }) => openContext(agent.id, workspace.id) }));
  track(client.addCommandCenterItem({ id: "fleet", title: messages.message("fleet"), icon: "Network", context: "agent", onSelect: ({ agent, workspace }) => openAgentPanel("fleet", agent.id, workspace.id) }));
  track(client.addCommandCenterItem({ id: "statistics", title: messages.message("statistics"), icon: "ChartPie", context: "agent", onSelect: ({ agent, workspace }) => openAgentPanel("statistics", agent.id, workspace.id) }));
  track(client.addCommandCenterItem({ id: "preferences", title: messages.message("settings"), icon: "Settings", context: "global", onSelect: ({ openSettings }) => openSettings("preferences") }));
  track(client.addSlashCommand({ name: "context", description: messages.message("context"), argumentHint: "[current | fleet | stats | insights | modal]", context: "agent",
    onSubmit: ({ args, agent, workspace, openScreen }) => {
      if (args === "fleet") return openAgentPanel("fleet", agent.id, workspace.id);
      if (args === "stats" || args === "statistics") return openAgentPanel("statistics", agent.id, workspace.id);
      if (args === "insights") openScreen({ screenId: "insights" });
      else if (args === "modal") openModal(agent.id);
      else return openContext(agent.id, workspace.id);
    } }));
  const ready = client.rpc(preferencesRpc, {}).then((values) => { if (!lifetime.signal.aborted && !options) updatePanels(values); }).catch((error) => {
    if (!lifetime.signal.aborted) console.error("[paseo-context] Preferences could not be loaded", error);
  });
  function matchesComposerHint(agentId: string, focused: PluginComposer) {
    const hint = agentHints.get(agentId);
    const composerAgent = focused.agent;
    if (!hint || !composerAgent) return true;
    if (hint.provider != null && composerAgent.provider != null && hint.provider !== composerAgent.provider) return false;
    if (hint.currentModeId != null && composerAgent.mode != null && hint.currentModeId !== composerAgent.mode) return false;
    if (hint.metadata && composerAgent.metadata) {
      const hintKeys = Object.keys(hint.metadata);
      const composerKeys = Object.keys(composerAgent.metadata);
      if (hintKeys.length !== composerKeys.length) return false;
      for (const key of hintKeys) {
        if (!Object.prototype.hasOwnProperty.call(composerAgent.metadata, key)) return false;
        const expected = hint.metadata[key];
        const actual = composerAgent.metadata[key];
        if (isPrimitive(expected) !== isPrimitive(actual)) return false;
        if (isPrimitive(expected) && isPrimitive(actual) && expected !== actual) return false;
      }
    }
    return true;
  }
  function findFocusedAgent(focused: PluginComposer | undefined) {
    if (!focused || lifetime.signal.aborted || (focused.context && focused.context !== "agent")) return undefined;
    if (!controller.hasUninitializedWorkspace()) return undefined;
    if (lastFocusedAgentId) {
      const cached = agents.get(lastFocusedAgentId);
      if (cached?.workspaceId && !cached.archivedAt && client.composers({ agentId: cached.id })[0] === focused) {
        rememberOpenAgent(cached.id);
        return cached;
      }
    }
    const probed = new Set<string>();
    if (lastFocusedAgentId) probed.add(lastFocusedAgentId);
    const probe = (agent: PanelAgent | undefined) => {
      if (!agent || probed.has(agent.id) || !agent.workspaceId || agent.archivedAt) return undefined;
      probed.add(agent.id);
      if (client.composers({ agentId: agent.id })[0] === focused) {
        lastFocusedAgentId = agent.id;
        rememberOpenAgent(agent.id);
        return agent;
      }
      return undefined;
    };
    // Pass 1: known open agents (hint-matched first, then remaining known open).
    for (const requireHint of [true, false]) {
      for (const id of knownOpenAgentIds) {
        const agent = agents.get(id);
        if (!agent || probed.has(id) || (requireHint && !matchesComposerHint(id, focused))) continue;
        const match = probe(agent);
        if (match) return match;
      }
    }
    // Pass 2: hint-matched candidates in uninitialized workspaces.
    for (const agent of agents.values()) {
      if (probed.has(agent.id) || !agent.workspaceId || agent.archivedAt || controller.hasInitialized(agent.workspaceId)) continue;
      if (!matchesComposerHint(agent.id, focused)) continue;
      const match = probe(agent);
      if (match) return match;
    }
    // Pass 3: hint-matched candidates in initialized workspaces (caches lastFocusedAgentId for O(1) keystrokes).
    for (const agent of agents.values()) {
      if (probed.has(agent.id) || !agent.workspaceId || agent.archivedAt || !controller.hasInitialized(agent.workspaceId)) continue;
      if (!matchesComposerHint(agent.id, focused)) continue;
      const match = probe(agent);
      if (match) return match;
    }
    // Pass 4: stale-hint fallback (uninitialized first, then initialized) so composer handle identity always wins.
    for (const initialized of [false, true]) {
      for (const agent of agents.values()) {
        if (probed.has(agent.id) || !agent.workspaceId || agent.archivedAt || controller.hasInitialized(agent.workspaceId) !== initialized) continue;
        const match = probe(agent);
        if (match) return match;
      }
    }
    lastFocusedAgentId = undefined;
    return undefined;
  }
  function cancelPendingReturn() {
    if (!pendingReturn) return;
    clearTimeout(pendingReturn.timer);
    pendingReturn = undefined;
  }
  async function initializeTabs(agentId: string, workspaceId: string, active = () => true, observed = false) {
    if (!options) await ready;
    const current = agents.get(agentId);
    const source = client.composers({ agentId })[0];
    if (!active() || (observed && mountedObservers.size === 0) || lifetime.signal.aborted || !current || current.archivedAt || current.workspaceId !== workspaceId
      || !source || client.composers({ focused: true })[0] !== source
      || !options || options.defaultPlacement === "hide" || !controller.claim(workspaceId)) return;
    const modes: PanelMode[] = [...(options.defaultPlacement !== "sidebar" ? ["context" as const] : []),
      ...(options.fleetTab ? ["fleet" as const] : []), "statistics"];
    controller.select(workspaceId, agentId);
    cancelPendingReturn();
    try {
      for (const mode of modes) client.openPanel(`workspace-${mode}`, { workspaceId, location: "workspace" });
    } catch (error) { controller.fail(workspaceId); throw error; }
    controller.complete(workspaceId);
    if (navigation) {
      navigation.openAgent({ agentId });
      return;
    }
    const target = modes.at(-1)!;
    pendingReturn = {
      agentId, workspaceId, target, observed,
      deadline: nowMs() + HANDOFF_TIMEOUT_MS,
      timer: setTimeout(() => cancelPendingReturn(), HANDOFF_TIMEOUT_MS),
    };
  }
  function syncFocusedComposer(focused: PluginComposer | undefined, active = () => true, observed = mountedObservers.size > 0) {
    if (lifetime.signal.aborted) return;
    if (pendingReturn && focused && focused !== client.composers({ agentId: pendingReturn.agentId })[0]) cancelPendingReturn();
    if (!focused || !options || options.defaultPlacement === "hide") return;
    const agent = findFocusedAgent(focused);
    if (!agent?.workspaceId || controller.hasInitialized(agent.workspaceId)) return;
    void initializeTabs(agent.id, agent.workspaceId, active, observed).catch(report);
  }
  function register(agent: {
    id: string; workspaceId?: string; title?: string | null; archivedAt?: string | null;
    provider?: string | null; currentModeId?: string | null; metadata?: Record<string, unknown> | null;
  }) {
    controller.upsert(agent);
    if (agent.workspaceId && !agent.archivedAt) {
      agentHints.set(agent.id, {
        provider: agent.provider,
        currentModeId: agent.currentModeId,
        metadata: agent.metadata,
      });
    } else {
      agentHints.delete(agent.id);
      knownOpenAgentIds.delete(agent.id);
    }
    if (pendingReturn?.agentId === agent.id && (!agent.workspaceId || agent.archivedAt || agent.workspaceId !== pendingReturn.workspaceId)) {
      cancelPendingReturn();
    }
    if (lastFocusedAgentId === agent.id && (!agent.workspaceId || agent.archivedAt)) {
      lastFocusedAgentId = undefined;
    }
  }
  function removeAgent(id: string) {
    if (pendingReturn?.agentId === id) cancelPendingReturn();
    if (lastFocusedAgentId === id) lastFocusedAgentId = undefined;
    agentHints.delete(id);
    knownOpenAgentIds.delete(id);
    controller.remove(id);
  }
  async function reconcile(first: Awaited<ReturnType<typeof client.paseo.agents.list>>) {
    const version = ++generation;
    const localTouched = new Set<string>();
    activeTouched = localTouched;
    try {
      const rows = new Map(first.entries.map(({ agent }) => [agent.id, agent]));
      let cursor = first.pageInfo.hasMore ? first.pageInfo.nextCursor : null;
      const seen = new Set<string>();
      while (cursor && !lifetime.signal.aborted && version === generation) {
        if (seen.has(cursor)) throw new Error("Agent directory returned a repeated cursor");
        seen.add(cursor);
        const page = await client.paseo.agents.list({ page: { cursor, limit: 200 }, signal: lifetime.signal });
        for (const { agent } of page.entries) rows.set(agent.id, agent);
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      }
      if (lifetime.signal.aborted || version !== generation) return;
      controller.batch(() => {
        for (const id of agents.keys()) if (!rows.has(id) && !localTouched.has(id)) removeAgent(id);
        for (const agent of rows.values()) if (!localTouched.has(agent.id)) register(agent);
      });
      syncFocusedComposer(client.composers({ focused: true })[0]);
    } finally {
      if (activeTouched === localTouched) activeTouched = null;
    }
  }
  const report = (error: unknown) => { if (!lifetime.signal.aborted) console.error("[paseo-context] Agent observation failed", error); };
  void client.paseo.agents.list({ page: { limit: 200 }, subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
    if (lifetime.signal.aborted) return;
    subscription.subscribe({
      snapshot: (snapshot) => { void reconcile(snapshot).catch(report); },
      update: (message) => {
        if (lifetime.signal.aborted || message.type !== "agent_update") return;
        const update = message.payload, id = update.kind === "upsert" ? update.agent.id : update.agentId;
        activeTouched?.add(id);
        if (update.kind === "upsert") {
          register(update.agent);
          if (update.agent.workspaceId && !update.agent.archivedAt && !controller.hasInitialized(update.agent.workspaceId)) {
            syncFocusedComposer(client.composers({ focused: true })[0]);
          }
        } else removeAgent(id);
      },
    });
  }).catch(report);
  return () => {
    lifetime.abort();
    cancelPendingReturn();
    for (const remove of panelRemovers) remove(); panelRemovers = [];
    statisticsRemover?.(); statisticsRemover = undefined;
    for (const remove of staticRemovers.splice(0)) remove();
    mountedObservers.clear();
    agentHints.clear();
    knownOpenAgentIds.clear();
    lastFocusedAgentId = undefined;
    activeTouched = null;
    controller.clear();
    navigation = undefined;
  };
}
