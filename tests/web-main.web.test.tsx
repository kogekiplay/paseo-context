import { act, create } from "react-test-renderer";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

type Listener = (event: any) => void;

const mocks = vi.hoisted(() => ({
  overviewMounts: 0,
  overviewRenders: 0,
  contextMounts: 0,
  renderedTree: null as ReactNode,
  modalCloseTrigger: null as (() => void) | null,
  unmountRoot: vi.fn(),
}));

vi.mock("react-dom/client", () => ({
  createRoot: () => ({
    render: (node: ReactNode) => { mocks.renderedTree = node; },
    unmount: () => { mocks.unmountRoot(); },
  }),
}));

vi.mock("../src/client/components/contextView", () => ({
  makeContextView: () => function MockContextView() {
    useEffect(() => { mocks.contextMounts++; }, []);
    return "ContextView";
  },
}));
vi.mock("../src/client/components/fleetView", () => ({ makeFleetView: () => () => "FleetView" }));
vi.mock("../src/client/components/overviewPanel", () => ({
  makeOverviewPanel: () => function MockOverview() {
    mocks.overviewRenders++;
    useEffect(() => { mocks.overviewMounts++; }, []);
    return "Overview";
  },
}));
vi.mock("../src/client/components/settingsCard", () => ({ makePluginConfigCard: () => () => "SettingsCard" }));
vi.mock("../src/client/components/contextModal", () => ({
  makeContextModal: () => function MockModal() { return "ContextModal"; },
}));
vi.mock("../src/client/components/richText", () => ({
  makeRichText: () => ({ useRichView: () => ({ tools: null, body: null }) }),
}));
vi.mock("../web/statistics", () => ({ makeStatisticsView: () => () => "Statistics" }));
vi.mock("../src/client/historyPage", () => ({ watchHistoryFaces: () => {} }));
vi.mock("../.tmp/web/tailwind.css", () => ({}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const saved = {
  window: (globalThis as any).window,
  parent: (globalThis as any).parent,
  document: (globalThis as any).document,
  navigator: (globalThis as any).navigator,
  requestAnimationFrame: (globalThis as any).requestAnimationFrame,
};

let winListeners: Record<string, Listener[]> = {};
let docListeners: Record<string, Listener[]> = {};
let posted: unknown[] = [];
let renderer: ReturnType<typeof create> | null = null;
let bodyAttrs = new Map<string, string>();
let htmlDataset: Record<string, string> = {};
let bodyStyle: Record<string, string> = {};

function emitWin(type: string, event: any) {
  for (const fn of [...(winListeners[type] ?? [])]) fn(event);
}

beforeEach(() => {
  vi.resetModules();
  mocks.overviewMounts = 0;
  mocks.overviewRenders = 0;
  mocks.contextMounts = 0;
  mocks.renderedTree = null;
  mocks.unmountRoot.mockClear();
  winListeners = {};
  docListeners = {};
  posted = [];
  bodyAttrs = new Map();
  htmlDataset = {};
  bodyStyle = {};

  const win = {
    addEventListener: (type: string, fn: Listener) => { (winListeners[type] ??= []).push(fn); },
    removeEventListener: (type: string, fn: Listener) => { winListeners[type] = (winListeners[type] ?? []).filter((l) => l !== fn); },
    postMessage: (msg: unknown) => { posted.push(msg); },
  };
  (globalThis as any).window = win;
  (globalThis as any).parent = win;
  (globalThis as any).document = {
    hidden: false,
    documentElement: { dataset: htmlDataset },
    body: {
      style: bodyStyle,
      toggleAttribute: (name: string, force?: boolean) => { if (force) bodyAttrs.set(name, ""); else bodyAttrs.delete(name); },
      setAttribute: (name: string, value: string) => { bodyAttrs.set(name, value); },
      removeAttribute: (name: string) => { bodyAttrs.delete(name); },
      hasAttribute: (name: string) => bodyAttrs.has(name),
    },
    addEventListener: (type: string, fn: Listener) => { (docListeners[type] ??= []).push(fn); },
    getElementById: () => ({ textContent: "" }),
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: {} });
  (globalThis as any).requestAnimationFrame = (fn: () => void) => { fn(); return 1; };
  (globalThis as any).__PASEO_CONTEXT_NONCE__ = "main-nonce";
});

afterEach(async () => {
  emitWin("pagehide", { type: "pagehide" });
  if (renderer) await act(async () => renderer!.unmount());
  renderer = null;
  delete (globalThis as any).__PASEO_CONTEXT_NONCE__;
  delete (globalThis as any).__PASEO_CONTEXT_BOOTED__;
  delete (globalThis as any).__PASEO_CONTEXT_SEND__;
  delete (globalThis as any).__PASEO_CONTEXT_RECEIVE__;
  delete (globalThis as any).__PASEO_CONTEXT_ACK__;
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete (globalThis as any)[key];
    else Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});

describe("web/main entry lifecycle", () => {
  test("shows loading before first init, dedupes identical init, sets platform/dark, and scopes previewKey", async () => {
    await import("../web/main");
    expect((globalThis as any).__PASEO_CONTEXT_BOOTED__).toBe(true);
    expect(posted).toContainEqual({ type: "paseo-context:ready", nonce: "main-nonce" });

    await act(async () => { renderer = create(mocks.renderedTree as any); });
    // Before init: renders loading status instead of trend.empty.
    expect(JSON.stringify(renderer!.toJSON())).toContain("Loading");

    const initMsg = {
      type: "paseo-context:init",
      nonce: "main-nonce",
      mode: "insights",
      agentId: "",
      locale: "zh-CN",
      platform: "win32",
      dark: true,
      preview: true,
      preferences: { defaultOverviewRange: "7d", fleetTab: "show", defaultPlacement: "all" },
    };
    await act(async () => emitWin("message", { source: (globalThis as any).parent, data: initMsg }));
    expect(htmlDataset.platform).toBe("win32");
    expect(bodyAttrs.has("data-ds-dark-theme")).toBe(true);
    expect(bodyAttrs.has("data-pc-preview")).toBe(true);
    expect(mocks.overviewMounts).toBe(1);

    // Duplicate identical init does not re-render Overview.
    const rendersBeforeDedupe = mocks.overviewRenders;
    await act(async () => emitWin("message", { source: (globalThis as any).parent, data: { ...initMsg, preferences: { ...initMsg.preferences } } }));
    expect(mocks.overviewRenders).toBe(rendersBeforeDedupe);
    expect(mocks.overviewMounts).toBe(1);

    // Changing unrelated entry preference in preview does not remount Overview.
    await act(async () => emitWin("message", {
      source: (globalThis as any).parent,
      data: { ...initMsg, preferences: { ...initMsg.preferences, fleetTab: "hide" } },
    }));
    expect(mocks.overviewMounts).toBe(1);

    // Changing defaultOverviewRange DOES remount Overview in preview.
    await act(async () => emitWin("message", {
      source: (globalThis as any).parent,
      data: { ...initMsg, preferences: { ...initMsg.preferences, defaultOverviewRange: "30d" } },
    }));
    expect(mocks.overviewMounts).toBe(2);
  });

  test("modal mode opens modalStore and dispatches close action when dismissed", async () => {
    const { modalStoreOf } = await import("../src/client/modalStore");
    await import("../web/main");
    await act(async () => { renderer = create(mocks.renderedTree as any); });

    await act(async () => emitWin("message", {
      source: (globalThis as any).parent,
      data: {
        type: "paseo-context:init",
        nonce: "main-nonce",
        mode: "modal",
        agentId: "agent-modal",
        locale: "en",
        platform: "darwin",
        dark: false,
        preview: false,
        preferences: {},
      },
    }));
    expect(bodyStyle.background).toBe("transparent");
    expect(modalStoreOf("agent-modal").getSnapshot()).toBe(true);

    posted = [];
    await act(async () => { modalStoreOf("agent-modal").set(false); });
    expect(posted).toContainEqual(expect.objectContaining({ type: "paseo-context:action", nonce: "main-nonce", name: "close", payload: {}, aid: expect.any(Number) }));

    emitWin("pagehide", { type: "pagehide" });
    expect(mocks.unmountRoot).toHaveBeenCalledTimes(1);
  });

  test("compactDigest produces a tiny fixed-size hash for large family payloads", async () => {
    const { compactDigest } = await import("../web/main");
    const largeA = JSON.stringify({ rows: Array.from({ length: 200 }, (_, i) => ({ id: `a-${i}`, text: "payload".repeat(20) })) });
    const largeB = largeA.replace("a-199", "a-999");
    const digestA1 = compactDigest(largeA);
    const digestA2 = compactDigest(largeA);
    const digestB = compactDigest(largeB);
    expect(digestA1).toBe(digestA2);
    expect(digestA1).not.toBe(digestB);
    expect(digestA1.length).toBeLessThan(32);
  });

  test("Major #1: web/main subscribes to sessions invalidation to trigger bootstrap refresh and cleans up on pagehide", async () => {
    const { invalidate } = await import("../src/client/invalidation");
    await import("../web/main");
    await act(async () => { renderer = create(mocks.renderedTree as any); });

    const bootstrapCalls = () => posted.filter((m: any) => m?.type === "paseo-context:rpc" && m?.route === "bootstrap");
    const replyLastBootstrap = (rev: number) => {
      const req = bootstrapCalls().at(-1) as any;
      emitWin("message", {
        source: (globalThis as any).parent,
        data: {
          type: "paseo-context:result",
          nonce: "main-nonce",
          id: req.id,
          ok: true,
          value: {
            selected: { revision: `r${rev}`, head: { ok: true, detailRev: rev, current: { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 0 }, nodes: [], archive: [], droppedNodes: 0, requests: [], events: [] } },
            sessions: [],
            familyRevision: `f${rev}`,
          },
        },
      });
    };

    // Init in preview mode (no 5s poll) -> triggers initial bootstrap #1.
    await act(async () => emitWin("message", {
      source: (globalThis as any).parent,
      data: {
        type: "paseo-context:init",
        nonce: "main-nonce",
        mode: "context",
        agentId: "agent-main",
        locale: "en",
        platform: "darwin",
        dark: false,
        preview: true,
        preferences: {},
      },
    }));
    expect(bootstrapCalls()).toHaveLength(1);

    // Invalidation for a different session is ignored.
    invalidate("sessions", { sessionId: "other-agent", revision: 1 });
    await act(async () => { replyLastBootstrap(1); await Promise.resolve(); await Promise.resolve(); });
    expect(bootstrapCalls()).toHaveLength(1);

    // Invalidation for current session while idle immediately triggers bootstrap #2 even in preview mode.
    await act(async () => {
      invalidate("sessions", { sessionId: "agent-main", revision: 1 });
      await Promise.resolve();
    });
    expect(bootstrapCalls()).toHaveLength(2);

    // Invalidation while bootstrap #2 is in flight queues bootstrap #3 right after #2 settles.
    invalidate("sessions", { sessionId: "agent-main", revision: 2 });
    expect(bootstrapCalls()).toHaveLength(2);
    await act(async () => { replyLastBootstrap(2); await Promise.resolve(); await Promise.resolve(); });
    expect(bootstrapCalls()).toHaveLength(3);
    await act(async () => { replyLastBootstrap(3); await Promise.resolve(); await Promise.resolve(); });

    // After pagehide, invalidations no longer trigger bootstrap.
    emitWin("pagehide", { type: "pagehide" });
    invalidate("sessions", { sessionId: "agent-main", revision: 3 });
    expect(bootstrapCalls()).toHaveLength(3);
  });

  test("Major #1 end-to-end: revision mismatch during system expand triggers PageLoader bootstrap and auto-recovers in preview and normal mode", async () => {
    const { createElement, useState } = await import("react");
    const { PageLoader } = await import("../web/page-loader");
    const { subscribeInvalidations } = await import("../src/client/invalidation");
    const { makeContextBrowser } = await import("../src/client/components/browser");
    const { createContextSettings } = await import("../src/client/settings");
    const { DICTS } = await import("../src/client/i18n");
    const { disposeRetention } = await import("../src/client/retention");
    const historyPage = await vi.importActual<typeof import("../src/client/historyPage")>("../src/client/historyPage");

    for (const preview of [true, false]) {
      disposeRetention();
      let serverRev = 1;
      const bootstrapRevs: number[] = [];
      const historyCalls: Array<{ throughSeq: number; seqs?: readonly number[]; revision?: number }> = [];
      let stopWatch: (() => void) | undefined;
      historyPage.watchHistoryFaces({
        inject: (_deps: readonly string[], fn: (c: unknown) => unknown) => {
          const res = fn({
            remote: {
              session: {
                page: async (req: { throughSeq: number; seqs?: readonly number[]; revision?: number }) => {
                  historyCalls.push({ throughSeq: req.throughSeq, seqs: req.seqs ? [...req.seqs] : undefined, revision: req.revision });
                  if (req.revision !== serverRev) throw new Error("Context revision changed; refresh the session and retry");
                  const bySeq: Record<number, string> = { 10: "old-sys", 20: "new-sys" };
                  const joined = (req.seqs ?? [req.throughSeq]).map((s) => bySeq[s] ?? "").filter(Boolean).join("\n\n");
                  return {
                    ok: true,
                    value: { records: [{ event: { type: "system/message", seq: req.throughSeq, data: { message: { content: [{ type: "text", text: joined }] } } } }] },
                  };
                },
              },
            },
          });
          if (typeof res === "function") stopWatch = res as () => void;
        },
      } as any);

      const fetchHeader = historyPage.makeHeaderFetcher(() => ({ kind: "session", sessionId: "agent-e2e" }))!;
      const makeHead = (rev: number) => ({
        ok: true,
        paseoComplete: true,
        detailRev: rev,
        current: { system: rev === 1 ? 4 : 12, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: rev === 1 ? 4 : 12 },
        nodes: [],
        archive: [],
        droppedNodes: 0,
        requests: [{ seq: 25, turn: 1, step: 1, time: 300, system: rev === 1 ? 4 : 12, tools: 0, user: 0, inject: 0, assistant: 0, tool: 0, total: rev === 1 ? 4 : 12 }],
        events: [],
        systems: rev === 1
          ? [{ seq: 10, time: 100, tokens: 4 }]
          : [{ seq: 10, time: 100, tokens: 4 }, { seq: 20, time: 200, tokens: 8 }],
      });

      let setHeadState!: (head: any) => void;
      const loader = new PageLoader({
        read: async () => {
          bootstrapRevs.push(serverRev);
          return makeHead(serverRev);
        },
        accept: (_target, head) => { setHeadState(head); },
        error: () => {},
        interval: 60_000,
      });
      const offInv = subscribeInvalidations((ev) => {
        if (ev.kind === "sessions" && ev.sessionId === "agent-e2e") loader.refresh(true);
      });

      const dict = DICTS.en as Record<string, string>;
      const kit = {
        t: (key: string, params: Record<string, string | number> = {}) => {
          let v = dict[key] ?? key;
          for (const [k, val] of Object.entries(params)) v = v.replaceAll(`{${k}}`, String(val));
          return v;
        },
        fmt: String,
        fmtTime: String,
        catLabel: (c: string) => c,
        useLocaleTick: () => 0,
      } as any;
      const Browser = makeContextBrowser(kit, () => createElement("div"), createContextSettings());

      function Harness() {
        const [head, setHead] = useState<any>(() => makeHead(1));
        setHeadState = setHead;
        return createElement(Browser, { data: head, headers: null, fetchHeader, pinSeq: 25, session: "agent-e2e" });
      }

      try {
        await act(async () => {
          renderer = create(createElement(Harness));
          loader.configure({ agentId: "agent-e2e", mode: "context", preview });
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(bootstrapRevs).toEqual([1]);

        // Server advances to rev 2 before user expands System Prompt.
        serverRev = 2;
        const sysBtn = renderer!.root
          .findAll((n) => n.type === "button" && typeof n.props.className === "string" && n.props.className.includes("lc-br-cat-row"))
          .find((b) => b.findByProps({ className: "lc-br-cat-label" }).children.join("") === "system")!;
        await act(async () => { sysBtn.props.onClick(); });
        for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });

        expect(bootstrapRevs).toEqual([1, 2]);
        expect(historyCalls).toEqual([
          { throughSeq: 10, seqs: [10], revision: 1 },
          { throughSeq: 20, seqs: [10, 20], revision: 2 },
        ]);
        expect(renderer!.root.findAll((n) => n.props?.text === "old-sys\n\nnew-sys").length).toBeGreaterThan(0);
      } finally {
        offInv();
        loader.dispose();
        stopWatch?.();
        if (renderer) await act(async () => renderer!.unmount());
        renderer = null;
        disposeRetention();
      }
    }
  });

  test("Minor #1: unmounting useFetchOnMiss aborts in-flight history.page AbortSignal, stops subsequent 512-batches, and avoids partial caching", async () => {
    const { createElement } = await import("react");
    const { useFetchOnMiss } = await import("../src/client/components/fetchOnMiss");
    const { disposeRetention } = await import("../src/client/retention");
    const historyPage = await vi.importActual<typeof import("../src/client/historyPage")>("../src/client/historyPage");

    disposeRetention();
    const seqs513 = Array.from({ length: 513 }, (_, i) => i + 1);
    const pageCalls: Array<{ seqs?: readonly number[]; signal?: AbortSignal }> = [];
    let resolveBatch1!: (value: unknown) => void;
    let stopWatch: (() => void) | undefined;
    historyPage.watchHistoryFaces({
      inject: (_deps: readonly string[], fn: (c: unknown) => unknown) => {
        const res = fn({
          remote: {
            session: {
              page: (req: { throughSeq: number; seqs?: readonly number[] }, signal?: AbortSignal) => {
                pageCalls.push({ seqs: req.seqs ? [...req.seqs] : undefined, signal });
                if (pageCalls.length === 1) {
                  return new Promise((resolve) => { resolveBatch1 = resolve; });
                }
                const joined = (req.seqs ?? []).map((id) => `p${id}`).join("\n\n");
                return Promise.resolve({
                  ok: true,
                  value: { records: [{ event: { type: "system/message", seq: req.throughSeq, data: { message: { content: [{ type: "text", text: joined }] } } } }] },
                });
              },
            },
          },
        });
        if (typeof res === "function") stopWatch = res as () => void;
      },
    } as any);

    const fetchHeader = historyPage.makeHeaderFetcher(() => ({ kind: "session", sessionId: "agent-abort" }))!;
    const fetcher = (_key: string, signal?: AbortSignal) => fetchHeader(513, seqs513, 3, signal);

    function Probe() {
      useFetchOnMiss("sys:513", fetcher, "abort-test", "agent-abort:3");
      return null;
    }

    try {
      await act(async () => { renderer = create(createElement(Probe)); });
      expect(pageCalls).toHaveLength(1);
      expect(pageCalls[0].seqs).toHaveLength(512);
      expect(pageCalls[0].signal?.aborted).toBe(false);

      // Unmount while batch 1 is pending -> signal aborts immediately.
      await act(async () => { renderer!.unmount(); });
      renderer = null;
      expect(pageCalls[0].signal?.aborted).toBe(true);

      // Resolving batch 1 after abort must NOT launch batch 2 or pollute cache.
      resolveBatch1({
        ok: true,
        value: { records: [{ event: { type: "system/message", seq: 513, data: { message: { content: [{ type: "text", text: "partial-batch-1" }] } } } }] },
      });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(pageCalls).toHaveLength(1);

      // Subsequent fresh fetch (non-aborted) misses cache and completes both batches cleanly.
      const fresh = await fetchHeader(513, seqs513, 3);
      expect(pageCalls).toHaveLength(3);
      expect(fresh?.system?.split("\n\n")).toHaveLength(513);
    } finally {
      stopWatch?.();
      disposeRetention();
    }
  });

  test("Minor (Android history bridge): aborting a queued or partially-sent chunked RPC prunes unsent chunks while preserving in-flight ACK", async () => {
    const savedHistory = (globalThis as any).history;
    const savedTransport = (globalThis as any).__PASEO_CONTEXT_TRANSPORT__;
    const frames: string[] = [];
    (globalThis as any).document.documentElement.dataset.platform = "android";
    (globalThis as any).document.title = "";
    (globalThis as any).__PASEO_CONTEXT_TRANSPORT__ = "history";
    (globalThis as any).history = {
      replaceState: (_state: unknown, _title: string, url: string) => { frames.push(url); },
      pushState: (_state: unknown, _title: string, url: string) => { frames.push(url); },
    };

    try {
      const bridge = await import("../web/bridge");
      const ack = () => { (globalThis as any).__PASEO_CONTEXT_ACK__(); };
      const bigSeqs = Array.from({ length: 512 }, (_, i) => 10_000 + i);

      // 1. Send a placeholder frame and hold its ACK so nativeSending === true.
      bridge.send({ type: "paseo-context:ready", nonce: "main-nonce" });
      expect(frames).toHaveLength(1);
      expect(frames[0]).toContain("#paseo-context=1:");

      // 2. Enqueue a large 512-member history.page RPC (splits into multiple chunks) and abort BEFORE chunk 0 sends.
      const abortQueued = new AbortController();
      const queuedPromise = bridge.call("history.page", { throughSeq: 10511, seqs: bigSeqs, revision: 1 }, { signal: abortQueued.signal });
      abortQueued.abort();
      await expect(queuedPromise).rejects.toThrow("Request aborted");

      // Release placeholder ACK -> NONE of the aborted RPC's chunks may be emitted.
      ack();
      expect(frames).toHaveLength(1);
      expect((globalThis as any).document.title).toBe("Paseo Context");

      // A subsequent normal RPC sends in order and ACKs cleanly.
      const normalPromise = bridge.call("bootstrap", { agentId: "a1" });
      expect(frames).toHaveLength(2);
      expect(frames[1]).toContain("bootstrap");
      ack();
      expect((globalThis as any).document.title).toBe("Paseo Context");

      // 3. Now start a large chunked RPC immediately so chunk 0 is in flight (nativeSending === true),
      // then abort while chunk 0 is pending ACK -> chunks 1..N are pruned and ACK frees the queue cleanly.
      const abortInFlight = new AbortController();
      const inFlightPromise = bridge.call("history.page", { throughSeq: 10511, seqs: bigSeqs, revision: 2 }, { signal: abortInFlight.signal });
      expect(frames).toHaveLength(3);
      expect(frames[2]).toMatch(/^#paseo-context-chunk=3:\d+:0:[2-9]\d*:/);
      abortInFlight.abort();
      await expect(inFlightPromise).rejects.toThrow("Request aborted");

      // ACK chunk 0 -> chunks 1..N must NOT be sent, bridge returns idle, and next RPC flows normally.
      ack();
      expect(frames).toHaveLength(3);
      expect((globalThis as any).document.title).toBe("Paseo Context");

      const afterAbortPromise = bridge.call("bootstrap", { agentId: "a2" });
      expect(frames).toHaveLength(4);
      expect(frames[3]).toContain("a2");
      ack();

      // Cleanly settle open call promises on pagehide so no unhandled rejections remain.
      const settle = Promise.allSettled([normalPromise, afterAbortPromise]);
      emitWin("pagehide", { type: "pagehide" });
      await settle;
    } finally {
      if (savedHistory === undefined) delete (globalThis as any).history;
      else (globalThis as any).history = savedHistory;
      if (savedTransport === undefined) delete (globalThis as any).__PASEO_CONTEXT_TRANSPORT__;
      else (globalThis as any).__PASEO_CONTEXT_TRANSPORT__ = savedTransport;
    }
  });
});
