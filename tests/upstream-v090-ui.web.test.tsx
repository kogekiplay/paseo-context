import { act, create } from "react-test-renderer";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  agentForestOf,
  agentRowOf,
  layoutForest,
  subagentCountOf,
} from "../src/client/agentTree";
import { makeContextBrowser } from "../src/client/components/browser";
import { makeCommandPanel } from "../src/client/components/commandPanel";
import { makeOverviewPanel } from "../src/client/components/overviewPanel";
import { makeRequestDetail } from "../src/client/components/requestDetail";
import { makePluginConfigCard } from "../src/client/components/settingsCard";
import { makeTimelineOverview } from "../src/client/components/timelineOverview";
import { detailStoreOf, resetTimelineDetailStores } from "../src/client/detailStore";
import { makeHeaderFetcher, watchHistoryFaces } from "../src/client/historyPage";
import { subscribeInvalidations, type InvalidationEvent } from "../src/client/invalidation";
import { panByWheel, wheelScrollHorizontally } from "../src/client/overscroll";
import { disposeRetention } from "../src/client/retention";
import { timelineOf } from "../src/client/wire";
import {
  anchoredScrollLeft,
  clampZoom,
  maxZoomOf,
  wheelZoomFactor,
  ZOOM_FIT,
  ZOOM_MAX,
  zoomAnchorOf,
  zoomLabelOf,
} from "../src/client/components/timelineZoom";
import { teamOfProjection } from "../src/client/fleetTeam";
import { DICTS } from "../src/client/i18n";
import { createContextSettings, type SettingsScopeLike } from "../src/client/settings";
import {
  METRIC_TEXT,
  metricCeilingOf,
  metricMaxOf,
  metricPercentLabel,
  metricValueOf,
  TIMELINE_METRICS,
} from "../src/client/timelineMetric";
import { isVerticalWheel, WHEEL_LINE_PX, wheelDeltaPx } from "../src/client/wheel";
import { plausibleTpsOf, TPS_PLAUSIBLE_MAX } from "../src/shared/tps";
import type { ClientCtx } from "../src/client/services";
import type { ViewKit } from "../src/client/viewkit";
import type { CommandRecord, ContextTimeline, RequestRecord } from "../src/shared/types";

const mocks = vi.hoisted(() => ({
  bridgeCall: vi.fn(),
  dateRangeProps: null as Record<string, unknown> | null,
  usageProps: null as Record<string, unknown> | null,
  heatmapProps: null as Record<string, unknown> | null,
}));

vi.mock("../web/bridge", () => ({
  call: (...args: unknown[]) => mocks.bridgeCall(...args),
}));

vi.mock("../web/vendor/ui/index.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useCodeHighlighter: () => () => undefined,
    Menu: ({ anchor }: { anchor: unknown }) => anchor,
  };
});

vi.mock("../src/client/components/dateRange", () => ({
  makeDateRange: () => function MockDateRange(props: Record<string, unknown>) {
    mocks.dateRangeProps = props;
    return createElement("div", { "data-testid": "date-range", "data-today": props.today });
  },
}));

vi.mock("../src/client/components/overviewUsage", () => ({
  makeOverviewUsage: () => function MockOverviewUsage(props: Record<string, unknown>) {
    mocks.usageProps = props;
    return createElement("div", { "data-testid": "overview-usage", "data-today": props.today });
  },
}));

vi.mock("../src/client/components/heatmap", () => ({
  todayKey: () => "2026-01-01",
  makeHeatmap: () => function MockHeatmap(props: Record<string, unknown>) {
    mocks.heatmapProps = props;
    return createElement("div", { "data-testid": "heatmap", "data-today": props.today });
  },
}));

vi.mock("../src/client/components/balanceCapsule", () => ({
  makeBalanceCapsule: () => () => null,
}));

vi.mock("../src/client/components/updatePill", () => ({
  makeUpdatePill: () => () => null,
}));

vi.mock("../src/client/components/useLazyMount", () => ({
  useLazyMount: () => [() => {}, false] as const,
}));

vi.mock("../src/client/skills", () => ({
  readSkillCatalog: async () => null,
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReturnType<typeof create> | null = null;
const savedGlobals = {
  document: (globalThis as any).document,
  window: (globalThis as any).window,
};

function makeKit(locale: "en" | "zh" = "en"): ViewKit {
  const dict = DICTS[locale] as Record<string, string>;
  const t = (key: string, params: Record<string, string | number> = {}) => {
    let value = dict[key] ?? (DICTS.en as Record<string, string>)[key] ?? key;
    for (const [k, v] of Object.entries(params)) value = value.replaceAll(`{${k}}`, String(v));
    return value;
  };
  return {
    t,
    fmt: (n: number) => String(n),
    fmtDuration: (ms: number) => `${Math.round(ms / 100) / 10}s`,
    fmtTime: (ts: number) => `t:${ts}`,
    fmtShare: (part: number, total: number) => `${Math.round((part / Math.max(1, total)) * 100)}%`,
    catLabel: (c: string) => c,
    eventLabel: () => "event",
    eventAt: () => "at",
    useLocaleTick: () => 0,
  } as unknown as ViewKit;
}

function makeRequest(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    turn: 1,
    step: 1,
    time: 1_700_000_000_000,
    seq: 10,
    total: 1000,
    prompt: 800,
    system: 100,
    tools: 200,
    user: 100,
    inject: 0,
    assistant: 300,
    tool: 300,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.bridgeCall.mockReset();
  mocks.dateRangeProps = null;
  mocks.usageProps = null;
  mocks.heatmapProps = null;
  (globalThis as any).document = {
    visibilityState: "visible",
    body: {
      hasAttribute: (name: string) => name === "data-pc-preview",
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as any).window = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
});

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = null;
  for (const [key, value] of Object.entries(savedGlobals)) {
    if (value === undefined) delete (globalThis as any)[key];
    else (globalThis as any)[key] = value;
  }
});

describe("v0.88.0–v0.90.1 upstream frontend adaptations", () => {
  test("timelineMetric and plausibleTpsOf compute duration/tps/cache metrics and filter implausible >1000 tok/s spikes", () => {
    expect(TIMELINE_METRICS).toEqual(["duration", "tps", "cache"]);
    expect(METRIC_TEXT.cache.axis).toBe("timeline.cacheAxis");
    expect(plausibleTpsOf(42.5)).toBe(42.5);
    expect(plausibleTpsOf(TPS_PLAUSIBLE_MAX)).toBe(1000);
    expect(plausibleTpsOf(1000.1)).toBeNull();
    expect(plausibleTpsOf(0)).toBeNull();
    expect(plausibleTpsOf(-5)).toBeNull();
    expect(plausibleTpsOf(Number.NaN)).toBeNull();

    const normal = makeRequest({ activeMs: 2400, tps: 58.4, prompt: 1000, cacheRead: 750 });
    const spike = makeRequest({ seq: 11, activeMs: 900, tps: 1450, prompt: 1000, cacheRead: 500 });
    const missing = makeRequest({ seq: 12 });

    expect(metricValueOf(normal, "duration")).toBe(2400);
    expect(metricValueOf(normal, "tps")).toBe(58.4);
    expect(metricValueOf(normal, "cache")).toBe(75);
    expect(metricValueOf(spike, "tps")).toBeNull();
    expect(metricValueOf(missing, "duration")).toBeNull();
    expect(metricValueOf(missing, "cache")).toBeNull();
    expect(metricValueOf(undefined, "duration")).toBeNull();

    expect(metricCeilingOf([], "duration")).toBeNull();
    expect(metricCeilingOf([20, 80], "cache")).toBe(100);
    expect(metricCeilingOf([12, 88, 40], "tps")).toBe(88);
    expect(metricMaxOf([normal, spike, missing], "duration")).toBe(2400);
    expect(metricMaxOf([normal, spike, missing], "tps")).toBe(58.4);
    expect(metricMaxOf([normal, spike, missing], "cache")).toBe(100);
    expect(metricMaxOf([missing], "cache")).toBeNull();
    expect(metricPercentLabel(74.6)).toBe("75%");
  });

  test("RequestDetail shows step tps and duration chips, hides implausible tps, and hides step duration in turn mode", async () => {
    const kit = makeKit("en");
    const Detail = makeRequestDetail(
      kit,
      () => createElement("div", { className: "mock-bar" }),
      () => createElement("div", { className: "mock-legend" }),
    );

    await act(async () => {
      renderer = create(createElement(Detail, {
        request: makeRequest({ activeMs: 3200, tps: 45.67, output: 120, cacheRead: 400 }),
      }));
    });
    const stepMetrics = renderer!.root
      .findAllByProps({ className: "lc-detail-metric" })
      .map((node) => node.children.join(""));
    expect(stepMetrics).toContain("Throughput 45.7 tok/s");
    expect(stepMetrics).toContain("Duration 3.2s");

    // Implausible throughput (>1000) is suppressed while duration stays visible in step mode.
    await act(async () => {
      renderer!.update(createElement(Detail, {
        request: makeRequest({ activeMs: 1500, tps: 1500 }),
      }));
    });
    const filteredMetrics = renderer!.root
      .findAllByProps({ className: "lc-detail-metric" })
      .map((node) => node.children.join(""));
    expect(filteredMetrics.some((m) => m.includes("Throughput"))).toBe(false);
    expect(filteredMetrics).toContain("Duration 1.5s");

    // Turn granularity (stepCount > 1) suppresses the step duration chip.
    await act(async () => {
      renderer!.update(createElement(Detail, {
        request: makeRequest({ stepCount: 3, activeMs: 6400, tps: 38.2 }),
      }));
    });
    const turnMetrics = renderer!.root
      .findAllByProps({ className: "lc-detail-metric" })
      .map((node) => node.children.join(""));
    expect(turnMetrics).toContain("Throughput 38.2 tok/s");
    expect(turnMetrics.some((m) => m.includes("Duration"))).toBe(false);
  });

  test("wheel and timelineZoom helpers compute vertical wheel deltas, zoom bounds, and anchored scroll positions", () => {
    expect(wheelDeltaPx(120, 0, 500)).toBe(120);
    expect(wheelDeltaPx(3, 1, 500)).toBe(3 * WHEEL_LINE_PX);
    expect(wheelDeltaPx(1, 2, 500)).toBe(500);
    expect(isVerticalWheel({ ctrlKey: false, metaKey: false, deltaX: 4, deltaY: 12 })).toBe(true);
    expect(isVerticalWheel({ ctrlKey: false, metaKey: false, deltaX: 20, deltaY: 4 })).toBe(false);
    expect(isVerticalWheel({ ctrlKey: true, metaKey: false, deltaX: 0, deltaY: 12 })).toBe(false);
    expect(isVerticalWheel({ ctrlKey: false, metaKey: true, deltaX: 0, deltaY: 12 })).toBe(false);

    expect(wheelZoomFactor(-120, 0, 400)).toBeGreaterThan(1);
    expect(wheelZoomFactor(120, 0, 400)).toBeLessThan(1);
    expect(maxZoomOf(400, 100)).toBe(6);
    expect(maxZoomOf(0, 100)).toBe(ZOOM_MAX);
    expect(clampZoom(0.2, 8)).toBe(ZOOM_FIT);
    expect(clampZoom(12, 8)).toBe(8);
    expect(zoomLabelOf(2.34)).toBe("×2.3");

    const anchor = zoomAnchorOf(100, 200, 1000);
    expect(anchor).toEqual({ frac: 0.3, vx: 200 });
    expect(anchoredScrollLeft(anchor, 2000, 400)).toBe(400);
    expect(anchoredScrollLeft({ frac: 1, vx: 0 }, 800, 400)).toBe(400);
    expect(anchoredScrollLeft({ frac: 0, vx: 300 }, 800, 400)).toBe(0);
  });

  test("CommandPanel shows description in collapsed rows and stripes odd rows (index % 2 === 0)", async () => {
    const CommandPanel = makeCommandPanel(makeKit("en"));
    const commands: CommandRecord[] = [
      {
        seq: 1,
        time: 1_000,
        tool: "bash",
        cmd: "git status",
        start: 1_000,
        end: 1_150,
        status: "completed",
        err: false,
      },
      {
        seq: 2,
        time: 3_000,
        tool: "bash",
        cmd: "npm test",
        description: "Run unit test suite",
        start: 3_000,
        end: 4_200,
        status: "completed",
        err: false,
      },
    ];

    await act(async () => {
      renderer = create(createElement(CommandPanel, { commands }));
    });

    const items = renderer!.root.findAll((node) => node.type === "div" && typeof node.props.className === "string" && node.props.className.startsWith("lc-cmd-item"));
    expect(items).toHaveLength(2);
    // Odd visual rows (1st row = index 0) receive lc-cmd-item-alt.
    expect(items[0].props.className).toContain("lc-cmd-item-alt");
    expect(items[1].props.className).not.toContain("lc-cmd-item-alt");

    // Collapsed command with description renders .lc-cmd-desc and .lc-cmd-toggle-desc.
    const toggles = renderer!.root.findAll((node) => node.type === "button" && typeof node.props.className === "string" && node.props.className.startsWith("lc-cmd-toggle"));
    expect(toggles[0].props.className).toContain("lc-cmd-toggle-desc");
    expect(toggles[1].props.className).not.toContain("lc-cmd-toggle-desc");
    const descNodes = renderer!.root.findAllByProps({ className: "lc-cmd-desc" });
    expect(descNodes).toHaveLength(1);
    expect(descNodes[0].children.join("")).toBe("Run unit test suite");

    // Expanding the row moves description out of the collapsed header.
    await act(async () => { toggles[0].props.onClick({ stopPropagation: () => {} }); });
    expect(renderer!.root.findAllByProps({ className: "lc-cmd-desc" })).toHaveLength(0);
  });

  test("OverviewPanel anchors DateRange, OverviewUsage, Heatmap, and fallback span to host days.today", async () => {
    mocks.bridgeCall.mockImplementation(async (_route: string, body: { part?: string }) => {
      if (body.part === "days") {
        return {
          ok: true,
          value: {
            revision: "rev-days",
            pricingReady: true,
            days: [{ key: "2026-08-19", tokens: 1200, sessions: 1, costUsd: 0.1 }],
            today: "2026-08-20",
          },
        };
      }
      if (body.part === "summary") {
        return {
          ok: true,
          value: {
            revision: "rev-sum",
            pricingReady: true,
            summary: {
              sessions: 1,
              sessionsTotal: 1,
              sessionsArchived: 0,
              archivedScoped: 0,
              tokens: 1200,
              turns: 2,
              costUsd: 0.1,
              costSessions: 1,
              usageSessions: 1,
              cacheHit: "50",
              tokenParts: [],
              timing: null,
              windowTiming: { calls: 1, toolCalls: 0, toolsMs: 0, wallMs: 500 },
              coverage: { complete: true, remaining: 0, failed: 0, running: false, total: 1, covered: 1, unsupported: 0, unreadable: 0 },
            },
          },
        };
      }
      return {
        ok: true,
        value: {
          revision: "rev-page",
          pricingReady: true,
          page: { items: [], index: 0, count: 1, total: 0, scopeTotal: 0, groups: [] },
        },
      };
    });

    const settings = createContextSettings();
    const scope: SettingsScopeLike = {
      getSnapshot: () => ({ status: "ready", value: { defaultOverviewRange: "7d" }, writable: true }),
      subscribe: () => () => {},
      set: async () => {},
    };
    const detach = settings.attach(scope);
    const ctx = {
      locale: { getLocale: () => ({ active: "en" }) },
    } as unknown as ClientCtx;
    const OverviewPanel = makeOverviewPanel(ctx, makeKit("en"), settings);

    await act(async () => {
      renderer = create(createElement(OverviewPanel, {}));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(mocks.dateRangeProps?.today).toBe("2026-08-20");
    expect(mocks.dateRangeProps?.value).toEqual({ from: "2026-08-14", to: "2026-08-20" });
    expect(mocks.usageProps?.today).toBe("2026-08-20");
    expect(mocks.heatmapProps?.today).toBe("2026-08-20");
    detach();
  });

  test("fleetTeam keeps projection hook order stable and agentTree supports side origin, subagentCountOf, and single-leaf width clamp", () => {
    const calledKeys: string[] = [];
    const readProjection = (hasTeam: boolean) => ({
      sessionId: "root",
      useProjection: (key: string) => {
        calledKeys.push(key);
        if (key === "agentTeam") return hasTeam ? { name: "alpha", lead: "root", members: [], tasks: [] } : null;
        if (key === "subagentCatalog") return { items: [] };
        return null;
      },
    });

    expect(teamOfProjection(readProjection(false), "root")).toBeNull();
    expect(calledKeys).toEqual(["agentTeam", "subagentCatalog"]);
    calledKeys.length = 0;
    expect(teamOfProjection(readProjection(true), "root")).not.toBeNull();
    expect(calledKeys).toEqual(["agentTeam", "subagentCatalog"]);

    // agentRowOf parses both subagent and side origins.
    expect(agentRowOf({ origin: "side", running: false, blank: false, updatedAt: 1 })?.origin).toBe("side");
    expect(agentRowOf({ origin: "subagent", running: true, blank: false, updatedAt: 2 })?.origin).toBe("subagent");
    expect(agentRowOf({ origin: "other", running: false, blank: false, updatedAt: 3 })?.origin).toBeUndefined();

    // subagentCountOf counts non-blank subagent descendants and excludes side conversations.
    const snapshot = {
      byId: {
        root: { title: "Root", running: false, blank: false, updatedAt: 10 },
        child1: { title: "Sub", parentId: "root", origin: "subagent", running: false, blank: false, updatedAt: 11 },
        side1: { title: "Side", parentId: "root", origin: "side", running: false, blank: false, updatedAt: 12 },
        grand: { title: "Grand", parentId: "child1", origin: "subagent", running: false, blank: false, updatedAt: 13 },
        blankChild: { title: "Blank", parentId: "root", origin: "subagent", running: false, blank: true, updatedAt: 14 },
      },
    };
    expect(subagentCountOf(snapshot, "root")).toBe(2);
    expect(subagentCountOf(snapshot, "missing")).toBeNull();

    // Single-leaf width protection clamps card layout to stageWidth on narrow viewports.
    const singleForest = agentForestOf({ byId: { solo: { title: "Solo", running: false, blank: false, updatedAt: 10 } } }, "solo")!;
    const narrowLayout = layoutForest(singleForest, 180, true);
    expect(narrowLayout.width).toBe(180);
  });

  test("PluginConfigCard omits deprecated defaultDurationCurve and DSH-only sessionPanelCard rows", async () => {
    const settings = createContextSettings();
    const scope: SettingsScopeLike = {
      getSnapshot: () => ({ status: "ready", value: {}, writable: true }),
      subscribe: () => () => {},
      set: async () => {},
    };
    const detach = settings.attach(scope);
    const Card = makePluginConfigCard(makeKit("en"));

    await act(async () => {
      renderer = create(createElement(Card, {
        useContextSettings: (sel) => sel(settings.store.getSnapshot()),
        set: (field, value) => settings.set(field, value),
      }));
    });

    const labels = renderer!.root
      .findAllByProps({ className: "lc-settings-label" })
      .map((node) => node.children.join(""));
    expect(labels).toContain("Context panel entry");
    expect(labels).toContain("Fleet tab");
    expect(labels).toContain("Context Insights · Balance source");
    expect(labels.some((l) => l.includes("Duration curve"))).toBe(false);
    expect(labels.some((l) => l.includes("Session panel"))).toBe(false);
    detach();
  });

  test("Major #4: wheelScrollHorizontally and TimelineOverview only preventDefault when pan or zoom actually changes", async () => {
    const wheelListeners: Array<(e: WheelEvent) => void> = [];
    const scroller = {
      scrollLeft: 0,
      scrollWidth: 600,
      clientWidth: 200,
      clientHeight: 150,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 150 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLElement;
    const target = {
      addEventListener: (type: string, fn: (e: WheelEvent) => void) => {
        if (type === "wheel") wheelListeners.push(fn);
      },
      removeEventListener: () => {},
    } as unknown as HTMLElement;

    const detachWheel = wheelScrollHorizontally(scroller, target);
    const makeWheel = (overrides: Partial<WheelEvent> = {}) => {
      const preventDefault = vi.fn();
      return {
        event: {
          deltaX: 0,
          deltaY: 0,
          deltaMode: 0,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          clientX: 100,
          preventDefault,
          ...overrides,
        } as unknown as WheelEvent,
        preventDefault,
      };
    };

    // At left edge scrolling up -> cannot pan left -> does not block outer vertical scroll.
    const atLeft = makeWheel({ deltaY: -60 });
    wheelListeners[0](atLeft.event);
    expect(atLeft.preventDefault).not.toHaveBeenCalled();

    // Valid downward scroll pans horizontally and calls preventDefault.
    const panRight = makeWheel({ deltaY: 400 });
    wheelListeners[0](panRight.event);
    expect(panRight.preventDefault).toHaveBeenCalledTimes(1);
    expect(scroller.scrollLeft).toBe(400);

    // Already at right edge (max=400) scrolling down -> does not block outer vertical scroll.
    const atRight = makeWheel({ deltaY: 60 });
    wheelListeners[0](atRight.event);
    expect(atRight.preventDefault).not.toHaveBeenCalled();
    expect(panByWheel(scroller, atRight.event, 400)).toBe(false);
    detachWheel();

    // TimelineOverview wheel zoom & shift-pan preventDefault gating.
    const rowWheelListeners: Array<(e: WheelEvent) => void> = [];
    const overviewRow = {
      addEventListener: (type: string, fn: (e: WheelEvent) => void) => {
        if (type === "wheel") rowWheelListeners.push(fn);
      },
      removeEventListener: (type: string, fn: (e: WheelEvent) => void) => {
        if (type !== "wheel") return;
        const idx = rowWheelListeners.indexOf(fn);
        if (idx >= 0) rowWheelListeners.splice(idx, 1);
      },
    };
    const overviewScroller = {
      scrollLeft: 0,
      clientWidth: 400,
      clientHeight: 150,
      scrollWidth: 400,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 150 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const overviewWrap = {
      querySelector: () => null,
    };
    const TimelineOverview = makeTimelineOverview(makeKit("en"));
    const requests = Array.from({ length: 40 }, (_, i) => makeRequest({ seq: i + 1, turn: 1, step: i + 1 }));

    await act(async () => {
      renderer = create(createElement(TimelineOverview, {
        requests,
        events: [],
        selectedSeq: null,
        hoveredSeq: null,
        activeTurn: null,
        granularity: "step",
        mode: "total",
        hoverCat: null,
        metric: "duration",
        onSelect: () => {},
        onHover: () => {},
        onHoverTurn: () => {},
        onPickTurn: () => {},
      }), {
        createNodeMock: (el: any) => {
          if (el.props?.className === "lc-chartrow") return overviewRow;
          if (el.props?.className === "lc-chart-wrap") return overviewWrap;
          if (typeof el.props?.className === "string" && el.props.className.includes("lc-chart-scroll")) return overviewScroller;
          return {};
        },
      });
    });

    expect(rowWheelListeners).toHaveLength(1);
    // At ZOOM_FIT scrolling down cannot zoom out further -> must NOT call preventDefault.
    const zoomOutAtFit = makeWheel({ deltaY: 120 });
    await act(async () => { rowWheelListeners[0](zoomOutAtFit.event); });
    expect(zoomOutAtFit.preventDefault).not.toHaveBeenCalled();

    // Shift+wheel at ZOOM_FIT cannot pan -> must NOT call preventDefault.
    const shiftAtFit = makeWheel({ shiftKey: true, deltaY: 120 });
    await act(async () => { rowWheelListeners[0](shiftAtFit.event); });
    expect(shiftAtFit.preventDefault).not.toHaveBeenCalled();

    // Scrolling up zooms in -> MUST call preventDefault.
    const zoomIn = makeWheel({ deltaY: -300 });
    await act(async () => { rowWheelListeners[0](zoomIn.event); });
    expect(zoomIn.preventDefault).toHaveBeenCalledTimes(1);
    const chartRow = renderer!.root.findByProps({ className: "lc-chartrow" });
    expect(chartRow.findAllByProps({ className: "lc-zoom-chip" })).toHaveLength(1);

    // Shift+wheel while zoomed and able to pan -> MUST call preventDefault.
    const shiftPan = makeWheel({ shiftKey: true, deltaY: 80 });
    await act(async () => { rowWheelListeners[0](shiftPan.event); });
    expect(shiftPan.preventDefault).toHaveBeenCalledTimes(1);

    // Zoom all the way to maxZoom, then scrolling up further must NOT call preventDefault.
    const zoomMax = makeWheel({ deltaY: -10_000 });
    await act(async () => { rowWheelListeners[0](zoomMax.event); });
    const atMaxZoom = makeWheel({ deltaY: -120 });
    await act(async () => { rowWheelListeners[0](atMaxZoom.event); });
    expect(atMaxZoom.preventDefault).not.toHaveBeenCalled();

    // Minor #2: if the browser ignores subpixel scrollLeft writes (readback unchanged),
    // panByWheel returns false and wheelScrollHorizontally does not call preventDefault.
    const subpixelListeners: Array<(e: WheelEvent) => void> = [];
    let flooredScroll = 0;
    const subpixelEl = {
      get scrollLeft() { return flooredScroll; },
      set scrollLeft(val: number) { flooredScroll = Math.floor(val); },
      scrollWidth: 600,
      clientWidth: 200,
    } as unknown as HTMLElement;
    const subpixelTarget = {
      addEventListener: (type: string, fn: (e: WheelEvent) => void) => {
        if (type === "wheel") subpixelListeners.push(fn);
      },
      removeEventListener: () => {},
    } as unknown as HTMLElement;
    const detachSubpixel = wheelScrollHorizontally(subpixelEl, subpixelTarget);
    const tinyWheel = makeWheel({ deltaY: 0.4 });
    expect(panByWheel(subpixelEl, tinyWheel.event, 400)).toBe(false);
    subpixelListeners[0](tinyWheel.event);
    expect(tinyWheel.preventDefault).not.toHaveBeenCalled();
    expect(flooredScroll).toBe(0);
    detachSubpixel();
  });

  test("Major #5 & Minor #3: TimelineOverview clamps keyboard cursor when requests shorten and supports touch zoom buttons", async () => {
    const onSelect = vi.fn();
    const overviewRow = { addEventListener: () => {}, removeEventListener: () => {} };
    const overviewScroller = {
      scrollLeft: 0,
      clientWidth: 200,
      clientHeight: 150,
      scrollWidth: 200,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 150 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const overviewWrap = { querySelector: () => null };
    const TimelineOverview = makeTimelineOverview(makeKit("en"));
    const four = [
      makeRequest({ seq: 10, turn: 1, step: 1 }),
      makeRequest({ seq: 20, turn: 1, step: 2 }),
      makeRequest({ seq: 30, turn: 2, step: 1 }),
      makeRequest({ seq: 40, turn: 2, step: 2 }),
    ];
    const baseProps = {
      events: [],
      selectedSeq: null as number | null,
      hoveredSeq: null as number | null,
      activeTurn: null as number | null,
      granularity: "step" as const,
      mode: "total" as const,
      hoverCat: null as string | null,
      metric: "duration" as const,
      onSelect,
      onHover: () => {},
      onHoverTurn: () => {},
      onPickTurn: () => {},
    };

    await act(async () => {
      renderer = create(createElement(TimelineOverview, { ...baseProps, requests: four }), {
        createNodeMock: (el: any) => {
          if (el.props?.className === "lc-chartrow") return overviewRow;
          if (el.props?.className === "lc-chart-wrap") return overviewWrap;
          if (typeof el.props?.className === "string" && el.props.className.includes("lc-chart-scroll")) return overviewScroller;
          return {};
        },
      });
    });

    const chart = () => renderer!.root.findByProps({ className: "lc-chart lc-chart-milestones" });
    // Press End on 4 items -> moves cursor to index 3 (seq 40).
    await act(async () => {
      chart().props.onKeyDown({ key: "End", ctrlKey: false, metaKey: false, altKey: false, preventDefault: vi.fn() });
    });

    // Shorten requests to 2 items while still mounted, then press Enter and Space -> must not throw.
    const two = four.slice(0, 2);
    await act(async () => {
      renderer!.update(createElement(TimelineOverview, { ...baseProps, requests: two }));
    });
    await act(async () => {
      chart().props.onKeyDown({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false, preventDefault: vi.fn() });
    });
    expect(onSelect).toHaveBeenLastCalledWith(20);

    await act(async () => {
      renderer!.update(createElement(TimelineOverview, { ...baseProps, requests: two, selectedSeq: 20 }));
    });
    await act(async () => {
      chart().props.onKeyDown({ key: " ", ctrlKey: false, metaKey: false, altKey: false, preventDefault: vi.fn() });
    });
    expect(onSelect).toHaveBeenLastCalledWith(null);

    // Minor #3: .lc-zoom-bar renders as a sibling before .lc-chartrow (not inside .lc-chartrow),
    // and touch zoom buttons (+, -, and reset chip) zoom in, step out, and reset cleanly.
    const tree = renderer!.toJSON() as Array<{ props?: { className?: string } }>;
    expect(Array.isArray(tree)).toBe(true);
    expect(tree[0]?.props?.className).toBe("lc-zoom-bar");
    expect(tree[1]?.props?.className).toBe("lc-chartrow");
    const zoomBar = () => renderer!.root.findByProps({ className: "lc-zoom-bar" });
    const chartRow = () => renderer!.root.findByProps({ className: "lc-chartrow" });
    expect(chartRow().findAllByProps({ className: "lc-zoom-touch" })).toHaveLength(0);

    const zoomInBtn = () => zoomBar().findByProps({ className: "lc-zoom-step", "aria-label": "+" });
    const zoomOutBtn = () => zoomBar().findByProps({ className: "lc-zoom-step", "aria-label": "-" });
    expect(zoomOutBtn().props.disabled).toBe(true);
    expect(zoomBar().findAllByProps({ className: "lc-zoom-chip" })).toHaveLength(0);

    await act(async () => { zoomInBtn().props.onClick(); });
    expect(zoomOutBtn().props.disabled).toBe(false);
    expect(zoomBar().findByProps({ className: "lc-zoom-chip" }).children.join("")).toBe("×1.3");
    expect(chartRow().findByProps({ className: "lc-zoom-chip" }).children.join("")).toBe("×1.3");

    await act(async () => { zoomOutBtn().props.onClick(); });
    expect(zoomBar().findAllByProps({ className: "lc-zoom-chip" })).toHaveLength(0);
    expect(zoomOutBtn().props.disabled).toBe(true);

    await act(async () => { zoomInBtn().props.onClick(); });
    await act(async () => { zoomInBtn().props.onClick(); });
    const chip = zoomBar().findByProps({ className: "lc-zoom-chip" });
    expect(chip.children.join("")).toBe("×1.6");
    await act(async () => { chip.props.onClick(); });
    expect(zoomBar().findAllByProps({ className: "lc-zoom-chip" })).toHaveLength(0);
    expect(chartRow().findAllByProps({ className: "lc-zoom-chip" })).toHaveLength(0);
  });

  test("Major #3: wire preserves system gone/seqs and ContextBrowser isolates system prompt cache across full, delta, and detailRev", async () => {
    disposeRetention();
    const rawFast = {
      ok: true,
      current: { system: 12, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 12 },
      nodes: [],
      archive: [],
      droppedNodes: 0,
      requests: [],
      events: [],
      systems: [
        { seq: 10, time: 100, tokens: 4, gone: 30, seqs: [10] },
        { seq: 20, time: 200, tokens: 8, seqs: [10, 20] },
      ],
    };
    const fast = timelineOf(rawFast)!;
    expect(fast.systems).toEqual(rawFast.systems);

    // Slow path (triggered by non-finite gone on one node) preserves valid gone/seqs and drops invalid ones.
    const slow = timelineOf({
      ...rawFast,
      systems: [
        { seq: 10, time: 100, tokens: 4, gone: 30, seqs: [10] },
        { seq: 20, time: 200, tokens: 8, gone: Number.NaN, seqs: [20, Number.POSITIVE_INFINITY] },
      ],
    })!;
    expect(slow.systems).toEqual([
      { seq: 10, time: 100, tokens: 4, gone: 30, seqs: [10] },
      { seq: 20, time: 200, tokens: 8 },
    ]);

    const promptBySeq: Record<number, string> = { 10: "abcd", 20: "abcdefgh" };
    const pageCalls: Array<{ throughSeq: number; seqs?: readonly number[]; revision?: number }> = [];
    let stopWatch: (() => void) | undefined;
    const mockCtx = {
      inject: (_deps: readonly string[], fn: (c: unknown) => unknown) => {
        const res = fn({
          remote: {
            session: {
              page: async (req: { throughSeq: number; seqs?: readonly number[]; revision?: number }) => {
                pageCalls.push({ throughSeq: req.throughSeq, seqs: req.seqs ? [...req.seqs] : undefined, revision: req.revision });
                const ids = req.seqs ?? [req.throughSeq];
                const joined = ids.map((id) => promptBySeq[id] ?? "").filter(Boolean).join("\n\n");
                return {
                  ok: true,
                  value: {
                    records: [{
                      event: {
                        type: "system/message",
                        seq: req.throughSeq,
                        data: { message: { content: [{ type: "text", text: joined }] } },
                      },
                    }],
                  },
                };
              },
            },
          },
        });
        if (typeof res === "function") stopWatch = res as () => void;
      },
    } as unknown as ClientCtx;

    watchHistoryFaces(mockCtx);
    const fetchHeader = makeHeaderFetcher(() => ({ kind: "session", sessionId: "sess-sys" }))!;
    expect(fetchHeader).toBeDefined();

    const settings = createContextSettings();
    const Browser = makeContextBrowser(
      makeKit("en"),
      () => createElement("div", { className: "mock-bar" }),
      settings,
    );

    const makeTimeline = (detailRev: number): ContextTimeline => ({
      ok: true,
      detailRev,
      current: { system: 12, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 12 },
      nodes: [],
      archive: [],
      droppedNodes: 0,
      requests: [
        makeRequest({ seq: 15, turn: 1, step: 1, system: 4, tools: 0, user: 0, inject: 0, assistant: 0, tool: 0, total: 4 }),
        makeRequest({ seq: 25, turn: 1, step: 2, system: 12, tools: 0, user: 0, inject: 0, assistant: 0, tool: 0, total: 12 }),
      ],
      events: [],
      systems: [
        { seq: 10, time: 100, tokens: 4 },
        { seq: 20, time: 200, tokens: 8 },
      ],
    });

    const renderBrowser = (delta: boolean, detailRev: number) =>
      createElement(Browser, {
        data: makeTimeline(detailRev),
        headers: null,
        fetchHeader,
        pinSeq: 25,
        delta,
        onDeltaChange: () => {},
        session: "sess-sys",
      });

    try {
      await act(async () => {
        renderer = create(renderBrowser(false, 1));
      });
      // Expand the System Prompt category in full (total) view at step 2 (seq 25); browser auto-expands 'sys'.
      const sysCatBtn = renderer!.root
        .findAll((n) => n.type === "button" && typeof n.props.className === "string" && n.props.className.includes("lc-br-cat-row"))
        .find((b) => b.findByProps({ className: "lc-br-cat-label" }).children.join("") === "system")!;
      await act(async () => { sysCatBtn.props.onClick(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(pageCalls).toEqual([{ throughSeq: 20, seqs: [10, 20], revision: 1 }]);
      expect(renderer!.root.findByProps({ className: "lc-br-preview" }).children.join("")).toBe("abcd abcdefgh");
      expect(renderer!.root.findAll((n) => n.props?.text === "abcd\n\nabcdefgh").length).toBeGreaterThan(0);

      // Switch to delta view on the SAME step (seq 25): only new system node [20] should be fetched & rendered.
      await act(async () => { renderer!.update(renderBrowser(true, 1)); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(pageCalls).toEqual([
        { throughSeq: 20, seqs: [10, 20], revision: 1 },
        { throughSeq: 20, seqs: [20], revision: 1 },
      ]);
      expect(renderer!.root.findByProps({ className: "lc-br-preview" }).children.join("")).toBe("abcdefgh");
      expect(renderer!.root.findAll((n) => n.props?.text === "abcdefgh").length).toBeGreaterThan(0);
      expect(renderer!.root.findAll((n) => n.props?.text === "abcd\n\nabcdefgh")).toHaveLength(0);

      // Switch back to full view on the SAME step: hits cache for [10, 20], no 3rd RPC call.
      await act(async () => { renderer!.update(renderBrowser(false, 1)); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(pageCalls).toHaveLength(2);
      expect(renderer!.root.findByProps({ className: "lc-br-preview" }).children.join("")).toBe("abcd abcdefgh");
      expect(renderer!.root.findAll((n) => n.props?.text === "abcd\n\nabcdefgh").length).toBeGreaterThan(0);

      // Bumping detailRev invalidates cache and re-fetches with seqs: [10, 20] and revision: 2.
      promptBySeq[20] = "abcdefgh-v2";
      await act(async () => { renderer!.update(renderBrowser(false, 2)); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(pageCalls).toHaveLength(3);
      expect(pageCalls[2]).toEqual({ throughSeq: 20, seqs: [10, 20], revision: 2 });
      expect(renderer!.root.findByProps({ className: "lc-br-preview" }).children.join("")).toBe("abcd abcdefgh-v2");
      expect(renderer!.root.findAll((n) => n.props?.text === "abcd\n\nabcdefgh-v2").length).toBeGreaterThan(0);
    } finally {
      stopWatch?.();
      disposeRetention();
    }
  });

  test("Major #3 & Minor #1: revision mismatch invalidates sessions/DetailStore without caching, and >512 seqs batch with shared revision", async () => {
    disposeRetention();
    resetTimelineDetailStores();
    const calls: Array<{ throughSeq: number; seqs?: readonly number[]; revision?: number }> = [];
    const invalidations: InvalidationEvent[] = [];
    const offInv = subscribeInvalidations((ev) => { invalidations.push(ev); });
    const store = detailStoreOf("sess-rev");
    const refreshSpy = vi.spyOn(store, "refresh").mockImplementation(() => {});
    let stopWatch: (() => void) | undefined;
    const mockCtx = {
      inject: (_deps: readonly string[], fn: (c: unknown) => unknown) => {
        const res = fn({
          remote: {
            session: {
              page: async (req: { throughSeq: number; seqs?: readonly number[]; revision?: number }) => {
                calls.push({ throughSeq: req.throughSeq, seqs: req.seqs ? [...req.seqs] : undefined, revision: req.revision });
                if (req.revision === 1) throw new Error("Context revision changed; refresh the session and retry");
                const joined = (req.seqs ?? [req.throughSeq]).map((id) => `p${id}`).join("\n\n");
                return {
                  ok: true,
                  value: {
                    records: [{
                      event: {
                        type: "system/message",
                        seq: req.throughSeq,
                        data: { message: { content: [{ type: "text", text: joined }] } },
                      },
                    }],
                  },
                };
              },
            },
          },
        });
        if (typeof res === "function") stopWatch = res as () => void;
      },
    } as unknown as ClientCtx;

    watchHistoryFaces(mockCtx);
    const fetchHeader = makeHeaderFetcher(() => ({ kind: "session", sessionId: "sess-rev" }))!;
    try {
      // Stale revision rejects, triggers sessions invalidation + DetailStore.refresh, and does NOT cache.
      await expect(fetchHeader(10, [10], 1)).rejects.toThrow(/revision changed/i);
      expect(calls[0]).toEqual({ throughSeq: 10, seqs: [10], revision: 1 });
      expect(invalidations).toContainEqual({ kind: "sessions", sessionId: "sess-rev", revision: 1 });
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      await expect(fetchHeader(10, [10], 1)).rejects.toThrow(/revision changed/i);
      expect(calls).toHaveLength(2);

      // Fresh revision succeeds with new seqs and returns updated text.
      const fresh = await fetchHeader(20, [10, 20], 2);
      expect(fresh).toEqual({ system: "p10\n\np20", tools: [] });
      expect(calls[2]).toEqual({ throughSeq: 20, seqs: [10, 20], revision: 2 });

      // Minor #1: 513 seqs split into 2 batches (512 + 1) sharing revision=3 and stitched completely.
      const seqs513 = Array.from({ length: 513 }, (_, i) => i + 1);
      const beforeBatch = calls.length;
      const batched = await fetchHeader(513, seqs513, 3);
      const batchCalls = calls.slice(beforeBatch);
      expect(batchCalls).toHaveLength(2);
      expect(batchCalls[0]).toMatchObject({ throughSeq: 513, revision: 3 });
      expect(batchCalls[0].seqs).toHaveLength(512);
      expect(batchCalls[1]).toEqual({ throughSeq: 513, seqs: [513], revision: 3 });
      expect(batched?.system?.startsWith("p1\n\np2")).toBe(true);
      expect(batched?.system?.endsWith("p512\n\np513")).toBe(true);
      expect(batched?.system?.split("\n\n")).toHaveLength(513);
    } finally {
      offInv();
      refreshSpy.mockRestore();
      stopWatch?.();
      resetTimelineDetailStores();
      disposeRetention();
    }
  });
});
