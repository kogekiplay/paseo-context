import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useAgent, useTabState, useTranslation, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { AgentPicker } from "./agent-picker";
import { FrameSurface } from "./frame";
import { messages } from "./messages";

export type PanelMode = "context" | "fleet" | "statistics";
export interface PanelAgent { id: string; workspaceId?: string; title?: string | null; archivedAt?: string | null }
const stateSchema = z.object({ agentId: z.string().optional() });
const MAX_WORKSPACES = 128, MAX_PANEL_ACTIVATIONS = MAX_WORKSPACES * 4, MAX_INITIALIZED_WORKSPACES = 256;
function remember<T>(map: Map<string, T>, key: string, value: T, limit: number): string[] {
  map.delete(key); map.set(key, value);
  const evicted: string[] = [];
  while (map.size > limit) {
    const oldest = map.keys().next().value!;
    map.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

/** Client-owned selection only. Session contents remain in the existing bounded data layer. */
export class WorkspacePanels {
  readonly agents = new Map<string, PanelAgent>();
  private selected = new Map<string, string>();
  private initialized = new Map<string, true>();
  private initializing = new Set<string>();
  private activeAgentsByWorkspace = new Map<string, number>();
  private uninitializedWorkspaces = new Set<string>();
  private listeners = new Set<() => void>();
  private workspaceListeners = new Map<string, Set<() => void>>();
  private workspaceRevisions = new Map<string, number>();
  private workspaceTick = 0;
  private panelActivations = new Map<string, number>();
  private dirtyWorkspaces = new Set<string>();
  private dirtyGlobal = false;
  private batchDepth = 0;
  private revision = 0;

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.revision;

  subscribeWorkspace(workspaceId: string, fn: () => void) {
    let bucket = this.workspaceListeners.get(workspaceId);
    if (!bucket) { bucket = new Set(); this.workspaceListeners.set(workspaceId, bucket); }
    bucket.add(fn);
    return () => {
      bucket.delete(fn);
      if (bucket.size === 0) this.workspaceListeners.delete(workspaceId);
    };
  }

  workspaceSnapshot(workspaceId: string) {
    return this.workspaceRevisions.get(workspaceId) ?? 0;
  }

  panelActivation(workspaceId: string, mode: PanelMode) {
    return this.panelActivations.get(`${workspaceId}:${mode}`) ?? 0;
  }

  activatePanel(workspaceId: string, mode: PanelMode) {
    const key = `${workspaceId}:${mode}`;
    const next = (this.panelActivations.get(key) ?? 0) + 1;
    remember(this.panelActivations, key, next, MAX_PANEL_ACTIVATIONS);
    this.notify(workspaceId, false);
  }

  private emitWorkspace(workspaceId: string) {
    const next = ++this.workspaceTick;
    remember(this.workspaceRevisions, workspaceId, next, MAX_WORKSPACES);
    const bucket = this.workspaceListeners.get(workspaceId);
    if (bucket) for (const fn of bucket) fn();
  }

  private notify(workspaceId?: string, global = true) {
    if (!workspaceId) return;
    if (this.batchDepth > 0) {
      this.dirtyWorkspaces.add(workspaceId);
      if (global) this.dirtyGlobal = true;
      return;
    }
    this.emitWorkspace(workspaceId);
    if (global) {
      this.revision++;
      for (const fn of this.listeners) fn();
    }
  }

  batch(fn: () => void) {
    this.batchDepth++;
    try { fn(); }
    finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && (this.dirtyWorkspaces.size > 0 || this.dirtyGlobal)) {
        const dirty = [...this.dirtyWorkspaces];
        const emitGlobal = this.dirtyGlobal;
        this.dirtyWorkspaces.clear();
        this.dirtyGlobal = false;
        for (const workspaceId of dirty) this.emitWorkspace(workspaceId);
        if (emitGlobal) {
          this.revision++;
          for (const listener of this.listeners) listener();
        }
      }
    }
  }

  private syncWorkspaceUninitialized(workspaceId?: string) {
    if (!workspaceId) return;
    if ((this.activeAgentsByWorkspace.get(workspaceId) ?? 0) > 0 && !this.hasInitialized(workspaceId)) {
      this.uninitializedWorkspaces.add(workspaceId);
    } else {
      this.uninitializedWorkspaces.delete(workspaceId);
    }
  }

  private adjustActiveAgents(workspaceId: string, delta: 1 | -1) {
    const next = (this.activeAgentsByWorkspace.get(workspaceId) ?? 0) + delta;
    if (next > 0) this.activeAgentsByWorkspace.set(workspaceId, next);
    else this.activeAgentsByWorkspace.delete(workspaceId);
    this.syncWorkspaceUninitialized(workspaceId);
  }

  upsert(agent: PanelAgent) {
    const next: PanelAgent = {
      id: agent.id,
      workspaceId: agent.workspaceId,
      title: agent.title ?? null,
      archivedAt: agent.archivedAt ?? null,
    };
    const prev = this.agents.get(next.id);
    if (prev && prev.workspaceId === next.workspaceId && prev.title === next.title && prev.archivedAt === next.archivedAt) return;
    const prevActive = prev?.workspaceId && !prev.archivedAt ? prev.workspaceId : undefined;
    const nextActive = next.workspaceId && !next.archivedAt ? next.workspaceId : undefined;
    this.agents.set(next.id, next);
    if (prevActive !== nextActive) {
      if (prevActive) this.adjustActiveAgents(prevActive, -1);
      if (nextActive) this.adjustActiveAgents(nextActive, 1);
    }
    if (prev?.workspaceId && prev.workspaceId !== next.workspaceId) this.notify(prev.workspaceId);
    this.notify(next.workspaceId);
  }

  remove(id: string) {
    const prev = this.agents.get(id);
    const removed = this.agents.delete(id);
    if (removed) {
      if (prev?.workspaceId && !prev.archivedAt) this.adjustActiveAgents(prev.workspaceId, -1);
      this.notify(prev?.workspaceId);
    }
  }

  selection(workspaceId: string) { return this.selected.get(workspaceId); }
  select(workspaceId: string, agentId: string) {
    if (this.selected.get(workspaceId) === agentId) return;
    remember(this.selected, workspaceId, agentId, MAX_WORKSPACES);
    this.notify(workspaceId, false);
  }
  hasInitialized(workspaceId: string) { return this.initialized.has(workspaceId) || this.initializing.has(workspaceId); }
  hasUninitializedWorkspace() { return this.uninitializedWorkspaces.size > 0; }
  claim(workspaceId: string) {
    if (this.hasInitialized(workspaceId)) return false;
    this.initializing.add(workspaceId);
    this.syncWorkspaceUninitialized(workspaceId);
    return true;
  }
  complete(workspaceId: string) {
    this.initializing.delete(workspaceId);
    const evicted = remember(this.initialized, workspaceId, true, MAX_INITIALIZED_WORKSPACES);
    this.syncWorkspaceUninitialized(workspaceId);
    for (const id of evicted) this.syncWorkspaceUninitialized(id);
  }
  fail(workspaceId: string) {
    this.initializing.delete(workspaceId);
    this.syncWorkspaceUninitialized(workspaceId);
  }
  clear() {
    this.agents.clear(); this.selected.clear(); this.initialized.clear(); this.initializing.clear();
    this.activeAgentsByWorkspace.clear(); this.uninitializedWorkspaces.clear();
    this.listeners.clear(); this.workspaceListeners.clear(); this.workspaceRevisions.clear();
    this.panelActivations.clear(); this.dirtyWorkspaces.clear(); this.dirtyGlobal = false;
  }
}

export function WorkspaceSurface(props: PluginWorkspacePanelProps & {
  mode: PanelMode; controller: WorkspacePanels;
  openSettings: () => void; openContext: (agentId: string) => void;
}) {
  const { controller, workspaceId, theme } = props;
  const subscribe = useCallback((fn: () => void) => controller.subscribeWorkspace(workspaceId, fn), [controller, workspaceId]);
  const getSnapshot = useCallback(() => controller.workspaceSnapshot(workspaceId), [controller, workspaceId]);
  const revision = useSyncExternalStore(subscribe, getSnapshot);
  const { t } = useTranslation(messages);
  const [saved, save] = useTabState(props.tab, stateSchema, {});
  const agents = useMemo(
    () => [...controller.agents.values()].filter((a) => a.workspaceId === workspaceId && !a.archivedAt),
    [controller, workspaceId, revision],
  );
  const selected = [controller.selection(workspaceId), saved.agentId, agents[0]?.id]
    .find((id) => agents.some((agent) => agent.id === id));
  const agent = useAgent(selected ?? "", ({ id, title, workspaceId: owner }) => ({ id, title, workspaceId: owner }));
  const agentId = agent?.workspaceId === workspaceId ? agent.id : undefined;
  useEffect(() => {
    if (!agentId) return;
    if (controller.selection(workspaceId) !== agentId) controller.select(workspaceId, agentId);
    if (saved.agentId !== agentId) save({ agentId });
  }, [agentId, workspaceId, saved.agentId]);
  const activationToken = controller.panelActivation(workspaceId, props.mode);
  return <View style={{ flex: 1, minHeight: 0 }}>
    <AgentPicker agents={agents} agentId={agentId} theme={theme}
      onSelect={(value) => controller.select(workspaceId, value)} />
    {agentId ? <FrameSurface {...props} agentId={agentId} activationToken={activationToken} />
      : <Text style={{ padding: 24, color: theme.colors.foregroundMuted }}>{t("selectAgent")}</Text>}
  </View>;
}
