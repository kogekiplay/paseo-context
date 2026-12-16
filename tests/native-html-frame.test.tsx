import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, create } from "react-test-renderer";
import { createElement, forwardRef, useImperativeHandle } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  encodeHtmlFrameMessages,
  HOST_CHUNK_MAX_UTF16,
  HTML_FRAME_MAX_BYTES,
  isMobileNativePlatform,
  resolveHostHtmlFrame,
  utf8ByteLength,
  type HostChunkMessage,
  type HostHtmlFrameHandle,
  type HostHtmlFrameProps,
} from "../client/native-html-frame";

const mocks = vi.hoisted(() => ({
  platform: { OS: "ios" },
  locale: "zh-CN",
  dispatch: vi.fn(),
  navigation: vi.fn(),
  copyText: vi.fn(async () => {}),
  postMessage: vi.fn(),
  htmlFrameImpl: null as any,
  module: { shouldStartLoadWithLockIdentifier: vi.fn() },
  appStateListeners: new Set<(state: string) => void>(),
  appStateCurrent: "active",
  rpc: vi.fn(async (input: { route: string; payload?: any }): Promise<unknown> => input.route === "ui.document"
    ? `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-%%PASEO_CONTEXT_NONCE%%'"><script nonce="%%PASEO_CONTEXT_NONCE%%">globalThis.__PASEO_CONTEXT_NONCE__="%%PASEO_CONTEXT_NONCE%%";/*${input.payload?.variant ?? "full"}:${input.payload?.locale ?? "all"}*/</script>`
    : { sessions: [], selected: null }),
  previewRpc: vi.fn(async () => ({ ok: true })),
  settings: {
    status: "ready",
    revision: "one",
    values: { defaultPlacement: "all", fleetTab: true },
    save: vi.fn(async () => true),
    reload: vi.fn(async () => {}),
    error: undefined as string | undefined,
  },
}));

const ForwardRefHtmlFrame = forwardRef<HostHtmlFrameHandle, HostHtmlFrameProps>((props, ref) => {
  useImperativeHandle(ref, () => ({
    postMessage: (message: unknown) => { mocks.postMessage(message); },
  }));
  return createElement("MockHostHtmlFrame", props as any);
});
ForwardRefHtmlFrame.displayName = "MockHostHtmlFrame";

vi.mock("react-native", () => ({
  Platform: mocks.platform,
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  AppState: {
    get currentState() { return mocks.appStateCurrent; },
    addEventListener: (_type: string, fn: (state: string) => void) => {
      mocks.appStateListeners.add(fn);
      return { remove: () => { mocks.appStateListeners.delete(fn); } };
    },
  },
  Linking: { openURL: mocks.navigation },
  UIManager: { dispatchViewManagerCommand: mocks.dispatch },
  findNodeHandle: () => 7,
  TurboModuleRegistry: { get: () => mocks.module },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (def: { name?: string }) => def?.name === "context.settings-preview" ? mocks.previewRpc : mocks.rpc,
  useSettings: () => mocks.settings,
  useTranslation: () => ({ locale: mocks.locale, t: () => "上下文" }),
  defineTranslations: (value: unknown) => value,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: mocks.copyText,
  Modal: Object.assign(({ children }: any) => children, { Content: ({ children }: any) => children }),
  get HtmlFrame() { return mocks.htmlFrameImpl; },
}));

import { NativeFrame } from "../client/native";
import { nativeWebViewPool } from "../client/native-pool";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let renderer: ReturnType<typeof create> | null = null;
let queryClient: QueryClient;

afterEach(async () => {
  vi.useRealTimers();
  if (renderer) await act(async () => renderer?.unmount());
  nativeWebViewPool.reset();
  mocks.appStateListeners.clear();
  mocks.appStateCurrent = "active";
  queryClient?.clear();
  renderer = null;
  vi.clearAllMocks();
  mocks.platform.OS = "ios";
  mocks.locale = "zh-CN";
  mocks.htmlFrameImpl = null;
  mocks.settings.status = "ready";
  mocks.settings.error = undefined;
  mocks.settings.revision = "one";
  mocks.rpc.mockImplementation(async (input: { route: string; payload?: any }) => input.route === "ui.document"
    ? `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-%%PASEO_CONTEXT_NONCE%%'"><script nonce="%%PASEO_CONTEXT_NONCE%%">globalThis.__PASEO_CONTEXT_NONCE__="%%PASEO_CONTEXT_NONCE%%";/*${input.payload?.variant ?? "full"}:${input.payload?.locale ?? "all"}*/</script>`
    : { sessions: [], selected: null });
});

const baseProps = {
  mode: "insights" as const,
  theme: { colors: { surface0: "#111111", foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3b82f6" } },
  host: { id: "host", label: "Host" },
  layout: { compact: true, platform: "ios" as const },
  openSettings: vi.fn(),
  openContext: vi.fn(),
};

async function mount(overrides: Record<string, unknown> = {}) {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient },
      createElement(NativeFrame, { ...baseProps, ...overrides } as any)));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  return renderer!.root;
}

describe("client/native-html-frame utilities", () => {
  test("detects forwardRef objects, function components, and absent HtmlFrame", () => {
    const fnComp = () => null;
    expect(resolveHostHtmlFrame({ HtmlFrame: ForwardRefHtmlFrame })).toBe(ForwardRefHtmlFrame);
    expect(resolveHostHtmlFrame({ HtmlFrame: fnComp })).toBe(fnComp);
    expect(resolveHostHtmlFrame({ HtmlFrame: undefined })).toBeNull();
    expect(resolveHostHtmlFrame({})).toBeNull();
    expect(resolveHostHtmlFrame({ HtmlFrame: { plain: true } })).toBeNull();
    expect(resolveHostHtmlFrame({ HtmlFrame: "RNCWebView" })).toBeNull();

    expect(isMobileNativePlatform("ios")).toBe(true);
    expect(isMobileNativePlatform("android")).toBe(true);
    expect(isMobileNativePlatform("macos")).toBe(false);
    expect(isMobileNativePlatform("windows")).toBe(false);
    expect(isMobileNativePlatform("web")).toBe(false);
  });

  test("utf8ByteLength matches Node Buffer.byteLength across ASCII, CJK, emoji, and lone surrogates", () => {
    const samples = [
      "",
      "hello world",
      "café naïve",
      "中文测试上下文面板",
      "🚀🔥👨‍👩‍👧‍👦🎉",
      "mix-a-é-中-🚀-end",
      "\ud800lonely\udfff",
    ];
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(Buffer.byteLength(sample, "utf8"));
    }
  });

  test("encodes small messages as single frames and chunks 8 MiB base64, history.page, backslashes, CJK, and emoji safely", () => {
    let cid = 0;
    const nextId = () => `c${++cid}`;

    // Small message -> zero overhead single frame with exact byte metadata.
    const small = { type: "paseo-context:result", nonce: "n1", id: 1, value: { ok: true } };
    const smallBytes = utf8ByteLength(JSON.stringify(small));
    const smallRes = encodeHtmlFrameMessages(small, "n1", nextId);
    expect(smallRes).toEqual({ ok: true, frames: [small], frameBytes: [smallBytes], totalBytes: smallBytes });

    // 8 MiB image base64 (~10.9 MiB ASCII).
    const base64 = "data:image/png;base64," + "A".repeat(11_000_000);
    const imgMsg = { type: "paseo-context:result", nonce: "n1", id: 2, value: base64 };
    const imgRes = encodeHtmlFrameMessages(imgMsg, "n1", nextId);
    expect(imgRes.ok).toBe(true);
    if (!imgRes.ok) throw new Error(imgRes.error);
    expect(imgRes.frames.length).toBeGreaterThan(1);
    expect(imgRes.frames.length).toBeLessThanOrEqual(32);
    for (const frame of imgRes.frames as HostChunkMessage[]) {
      expect(utf8ByteLength(JSON.stringify(frame))).toBeLessThan(HTML_FRAME_MAX_BYTES);
    }
    const reassembledImg = JSON.parse((imgRes.frames as HostChunkMessage[]).map((f) => f.part).join(""));
    expect(reassembledImg).toEqual(imgMsg);

    // Large history.page response with mixed backslashes, quotes, CJK, and emoji spanning exact HOST_CHUNK_MAX_UTF16 boundary.
    const historyRows = Array.from({ length: 120 }, (_, i) => ({
      seq: i,
      text: "\\".repeat(15_000) + '"quoted"' + "中文数据".repeat(2_000) + "🚀".repeat(5_000),
    }));
    const historyMsg = { type: "paseo-context:result", nonce: "n1", id: 3, value: { records: historyRows } };
    const histRes = encodeHtmlFrameMessages(historyMsg, "n1", nextId);
    expect(histRes.ok).toBe(true);
    if (!histRes.ok) throw new Error(histRes.error);
    expect(histRes.frames.length).toBeGreaterThan(1);
    for (const frame of histRes.frames as HostChunkMessage[]) {
      expect(utf8ByteLength(JSON.stringify(frame))).toBeLessThan(HTML_FRAME_MAX_BYTES);
      // Verify no chunk splits a UTF-16 surrogate pair at either boundary.
      const firstCode = frame.part.charCodeAt(0);
      const lastCode = frame.part.charCodeAt(frame.part.length - 1);
      expect(firstCode >= 0xdc00 && firstCode <= 0xdfff).toBe(false);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    }
    const reassembledHist = JSON.parse((histRes.frames as HostChunkMessage[]).map((f) => f.part).join(""));
    expect(reassembledHist).toEqual(historyMsg);

    // Surrogate pair directly landing on HOST_CHUNK_MAX_UTF16 boundary.
    const prefixLen = HOST_CHUNK_MAX_UTF16 - '{"type":"paseo-context:result","nonce":"n1","id":4,"value":"'.length - 1;
    const emojiBoundary = "x".repeat(prefixLen) + "🚀".repeat(1_000_000);
    const emojiMsg = { type: "paseo-context:result", nonce: "n1", id: 4, value: emojiBoundary };
    const emojiRes = encodeHtmlFrameMessages(emojiMsg, "n1", nextId);
    expect(emojiRes.ok).toBe(true);
    if (!emojiRes.ok) throw new Error(emojiRes.error);
    for (const frame of emojiRes.frames as HostChunkMessage[]) {
      const lastCode = frame.part.charCodeAt(frame.part.length - 1);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    }
    expect(JSON.parse((emojiRes.frames as HostChunkMessage[]).map((f) => f.part).join(""))).toEqual(emojiMsg);

    // Extreme envelope overhead forcing binary-search shrinking below HOST_CHUNK_MAX_UTF16.
    const bigNonce = "z".repeat(2_600_000);
    const shrinkMsg = { type: "paseo-context:result", nonce: bigNonce, id: 5, value: "\\".repeat(1_000_000) };
    const shrinkRes = encodeHtmlFrameMessages(shrinkMsg, bigNonce, nextId);
    expect(shrinkRes.ok).toBe(true);
    if (!shrinkRes.ok) throw new Error(shrinkRes.error);
    for (const frame of shrinkRes.frames as HostChunkMessage[]) {
      expect(utf8ByteLength(JSON.stringify(frame))).toBeLessThan(HTML_FRAME_MAX_BYTES);
    }
    expect(JSON.parse((shrinkRes.frames as HostChunkMessage[]).map((f) => f.part).join(""))).toEqual(shrinkMsg);

    // Oversized non-result message, > 32 MiB, > 32 chunks, and non-serializable values fail cleanly.
    const oversizedInit = { type: "paseo-context:init", nonce: "n1", blob: "a".repeat(3_600_000) };
    expect(encodeHtmlFrameMessages(oversizedInit, "n1", nextId)).toEqual({ ok: false, error: "Response exceeds native bridge limit" });

    const tooManyChunks = { type: "paseo-context:result", nonce: "n1", id: 6, value: "a".repeat(18_000_000) };
    expect(encodeHtmlFrameMessages(tooManyChunks, "n1", nextId)).toEqual({ ok: false, error: "Response exceeds native bridge limit" });

    const circular: Record<string, unknown> = { type: "paseo-context:result", nonce: "n1", id: 7 };
    circular.self = circular;
    expect(encodeHtmlFrameMessages(circular, "n1", nextId)).toEqual({ ok: false, error: "Response is not JSON-serializable" });
    expect(encodeHtmlFrameMessages(undefined, "n1", nextId)).toEqual({ ok: false, error: "Response is not JSON-serializable" });
  });
});

describe("NativeFrame with official Paseo HtmlFrame", () => {
  test("iOS and Android cold-start handshake (full + statistics) uses HtmlFrame without RNCWebView or Android history injection", async () => {
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;

    // 1. iOS full UI
    mocks.platform.OS = "ios";
    const iosRoot = await mount({ mode: "context" });
    expect(iosRoot.findAllByType("RNCWebView" as any)).toHaveLength(0);
    const iosFrame = iosRoot.findByType("MockHostHtmlFrame" as any);
    expect(iosFrame.props.fill).toBe(true);
    expect(iosFrame.props.scrollEnabled).toBe(true);
    const iosNonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(iosFrame.props.html)![1];
    expect(iosFrame.props.html).toContain(`script-src 'nonce-${iosNonce}'`);

    await act(async () => iosFrame.props.onMessage({ type: "paseo-context:ready", nonce: iosNonce }));
    expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "paseo-context:init",
      nonce: iosNonce,
      platform: "ios",
    }));
    // Wrong nonce ignored.
    mocks.postMessage.mockClear();
    await act(async () => iosFrame.props.onMessage({ type: "paseo-context:ready", nonce: "wrong" }));
    expect(mocks.postMessage).not.toHaveBeenCalled();

    // 2. Android full UI -> NO history transport injection!
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    mocks.postMessage.mockClear();
    mocks.platform.OS = "android";
    const androidRoot = await mount({ mode: "context" });
    expect(androidRoot.findAllByType("RNCWebView" as any)).toHaveLength(0);
    const androidFrame = androidRoot.findByType("MockHostHtmlFrame" as any);
    expect(androidFrame.props.html).not.toContain("__PASEO_CONTEXT_TRANSPORT__");
    const androidNonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(androidFrame.props.html)![1];
    await act(async () => androidFrame.props.onMessage({ type: "paseo-context:ready", nonce: androidNonce }));
    expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "paseo-context:init",
      nonce: androidNonce,
      platform: "android",
    }));

    // 3. Statistics mode on Android HtmlFrame
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    mocks.postMessage.mockClear();
    const statsRoot = await mount({ mode: "statistics" });
    const statsFrame = statsRoot.findByType("MockHostHtmlFrame" as any);
    expect(statsFrame.props.html).toContain("/*statistics:all*/");
    expect(statsFrame.props.html).not.toContain("__PASEO_CONTEXT_TRANSPORT__");
    const statsNonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(statsFrame.props.html)![1];
    await act(async () => statsFrame.props.onMessage({ type: "paseo-context:ready", nonce: statsNonce }));
    expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "paseo-context:init",
      mode: "statistics",
      nonce: statsNonce,
    }));
  });

  test("non-mobile native platforms (e.g. macos GPUI) show explicit fallback without RNCWebView or HtmlFrame", async () => {
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;
    mocks.platform.OS = "macos";
    const onClose = vi.fn();
    const zhRoot = await mount({ onClose });
    expect(zhRoot.findAllByType("RNCWebView" as any)).toHaveLength(0);
    expect(zhRoot.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(0);
    expect(mocks.rpc).not.toHaveBeenCalled();
    const zhTexts = zhRoot.findAllByType("Text" as any).map((t) => t.children.join(""));
    expect(zhTexts.some((t) => t.includes("当前原生桌面端暂不支持嵌入式上下文界面"))).toBe(true);
    const closeBtn = zhRoot.findByType("Pressable" as any);
    await act(async () => closeBtn.props.onPress());
    expect(onClose).toHaveBeenCalledOnce();

    // English locale check
    await act(async () => renderer!.unmount());
    renderer = null;
    mocks.locale = "en-US";
    const enRoot = await mount();
    const enTexts = enRoot.findAllByType("Text" as any).map((t) => t.children.join(""));
    expect(enTexts.some((t) => t.includes("Embedded context UI is not supported on this native host yet"))).toBe(true);
    expect(enRoot.findAllByType("Pressable" as any)).toHaveLength(0);
  });

  test("supports all 3 handshake orderings: ready-before-onLoad, onLoad-before-ready, and late settings ready", async () => {
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;

    // Ordering 1: ready arrives before onLoad
    const root1 = await mount();
    const frame1 = root1.findByType("MockHostHtmlFrame" as any);
    const nonce1 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame1.props.html)![1];
    await act(async () => frame1.props.onMessage({ type: "paseo-context:ready", nonce: nonce1 }));
    expect(mocks.postMessage).toHaveBeenCalledTimes(1);
    await act(async () => frame1.props.onLoad());
    expect(mocks.rpc).toHaveBeenCalledWith({ route: "ui.status", payload: { phase: "document loaded", platform: "ios" } });
    expect(mocks.postMessage).toHaveBeenCalledTimes(1);

    // Ordering 2: onLoad arrives before ready
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    mocks.postMessage.mockClear();
    const root2 = await mount();
    const frame2 = root2.findByType("MockHostHtmlFrame" as any);
    const nonce2 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame2.props.html)![1];
    await act(async () => frame2.props.onLoad());
    expect(mocks.postMessage).not.toHaveBeenCalled();
    await act(async () => frame2.props.onMessage({ type: "paseo-context:ready", nonce: nonce2 }));
    expect(mocks.postMessage).toHaveBeenCalledTimes(1);

    // Ordering 3: settings become ready after ready message already arrived
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    mocks.postMessage.mockClear();
    mocks.settings.status = "loading";
    const root3 = await mount();
    const frame3 = root3.findByType("MockHostHtmlFrame" as any);
    const nonce3 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame3.props.html)![1];
    await act(async () => frame3.props.onMessage({ type: "paseo-context:ready", nonce: nonce3 }));
    expect(mocks.postMessage).not.toHaveBeenCalled();

    mocks.settings.status = "ready";
    mocks.settings.revision = "two";
    await act(async () => {
      renderer!.update(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, baseProps as any)));
    });
    expect(mocks.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "paseo-context:init",
      nonce: nonce3,
    }));
  });

  test("classifies all 5 HtmlFrame onError types without ever falling back to RNCWebView", async () => {
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;

    // 1. load error -> fatal, subsequent onLoad must NOT clear error, never falls back to RNCWebView
    const root1 = await mount();
    const frame1 = root1.findByType("MockHostHtmlFrame" as any);
    const onLoad1 = frame1.props.onLoad;
    await act(async () => {
      frame1.props.onError({ type: "load", message: "WebView crashed" });
      onLoad1();
    });
    expect(root1.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(0);
    expect(root1.findAllByType("RNCWebView" as any)).toHaveLength(0);
    expect(root1.findAllByType("Text" as any).some((t) => t.children.join("").includes("WebView crashed"))).toBe(true);
    expect(mocks.rpc).not.toHaveBeenCalledWith({ route: "ui.status", payload: { phase: "document loaded", platform: "ios" } });

    // 2. navigation error -> fatal
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    const root2 = await mount();
    const frame2 = root2.findByType("MockHostHtmlFrame" as any);
    await act(async () => frame2.props.onError({ type: "navigation", message: "Blocked nav" }));
    expect(root2.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(0);
    expect(root2.findAllByType("RNCWebView" as any)).toHaveLength(0);
    expect(root2.findAllByType("Text" as any).some((t) => t.children.join("").includes("Blocked nav"))).toBe(true);

    // 3. startup script error (before ready) -> fatal, preserves first error
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    const root3 = await mount();
    const frame3 = root3.findByType("MockHostHtmlFrame" as any);
    await act(async () => {
      frame3.props.onError({ type: "script", message: "First boot failure" });
      frame3.props.onError({ type: "script", message: "Second boot failure" });
    });
    expect(root3.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(0);
    expect(root3.findAllByType("Text" as any).some((t) => t.children.join("").includes("First boot failure"))).toBe(true);

    // 4. post-ready script, message (with direction), and csp errors -> report ui.error (deduped), keep HtmlFrame mounted
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    mocks.rpc.mockClear();
    const root4 = await mount();
    const frame4 = root4.findByType("MockHostHtmlFrame" as any);
    const nonce4 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame4.props.html)![1];
    await act(async () => frame4.props.onMessage({ type: "paseo-context:ready", nonce: nonce4 }));
    await act(async () => {
      frame4.props.onError({ type: "script", message: "Runtime glitch" });
      frame4.props.onError({ type: "script", message: "Runtime glitch" });
      frame4.props.onError({ type: "message", direction: "inbound", message: "Malformed bridge frame" });
      frame4.props.onError({ type: "csp", list: "img-src", entry: "https://example.invalid", message: "Blocked remote image" });
    });
    expect(root4.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(1);
    const uiErrors = mocks.rpc.mock.calls.filter(([req]) => req.route === "ui.error").map(([req]) => req.payload.message);
    expect(uiErrors).toEqual([
      "HtmlFrame script error: Runtime glitch",
      "HtmlFrame message (inbound) error: Malformed bridge frame",
      "HtmlFrame csp error: Blocked remote image",
    ]);
  });

  test("paces chunked host responses serially, cancels on pause/resume with new nonce, and immediately returns small error on oversized/unserializable RPC results", async () => {
    vi.useFakeTimers();
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;
    let resolveLateRpc!: (value: unknown) => void;
    mocks.rpc.mockImplementation(async (input: { route: string; payload?: any }) => {
      if (input.route === "ui.document") {
        return '<script>globalThis.__PASEO_CONTEXT_NONCE__="%%PASEO_CONTEXT_NONCE%%";</script>';
      }
      if (input.route === "big-image") return "data:image/png;base64," + "B".repeat(5_000_000);
      if (input.route === "too-big") return "C".repeat(20_000_000);
      if (input.route === "circular") {
        const obj: Record<string, unknown> = {};
        obj.self = obj;
        return obj;
      }
      if (input.route === "late") return new Promise((resolve) => { resolveLateRpc = resolve; });
      return { ok: true };
    });

    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, { ...baseProps, mode: "context" } as any)));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    const frame1 = renderer!.root.findByType("MockHostHtmlFrame" as any);
    const nonce1 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame1.props.html)![1];
    const staleOnMessage = frame1.props.onMessage;
    const staleOnError = frame1.props.onError;
    await act(async () => frame1.props.onMessage({ type: "paseo-context:ready", nonce: nonce1 }));

    // 1. Oversized & non-serializable results immediately return small error result (no 60s hang).
    mocks.postMessage.mockClear();
    await act(async () => {
      frame1.props.onMessage({ type: "paseo-context:rpc", nonce: nonce1, id: 10, route: "too-big", payload: {} });
      frame1.props.onMessage({ type: "paseo-context:rpc", nonce: nonce1, id: 11, route: "circular", payload: {} });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.postMessage).toHaveBeenCalledWith({
      type: "paseo-context:result", nonce: nonce1, id: 10, value: null, error: "Response exceeds native bridge limit",
    });
    expect(mocks.postMessage).toHaveBeenCalledWith({
      type: "paseo-context:result", nonce: nonce1, id: 11, value: null, error: "Response is not JSON-serializable",
    });

    // 2. Large chunked response waits for onLoad, then paces via setTimeout(..., 0), one chunk per timer tick.
    mocks.postMessage.mockClear();
    await act(async () => {
      frame1.props.onLoad();
      frame1.props.onMessage({ type: "paseo-context:rpc", nonce: nonce1, id: 12, route: "big-image", payload: {} });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.postMessage).toHaveBeenCalledTimes(0); // Not blasted synchronously.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.postMessage).toHaveBeenCalledTimes(1);
    expect(mocks.postMessage.mock.calls[0][0]).toMatchObject({ type: "paseo-context:host-chunk", nonce: nonce1, id: 12, index: 0 });

    // Start a late RPC, then trigger fatal load error mid-chunk-delivery -> remaining chunks & late RPC MUST be cancelled!
    await act(async () => {
      frame1.props.onMessage({ type: "paseo-context:rpc", nonce: nonce1, id: 13, route: "late", payload: {} });
      await Promise.resolve();
    });
    mocks.postMessage.mockClear();
    await act(async () => {
      frame1.props.onError({ type: "load", message: "Fatal mid-stream" });
      resolveLateRpc({ afterFatal: true });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(mocks.postMessage).not.toHaveBeenCalled();

    // Test deterministic mid-stream cancellation via LRU pool eviction:
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    mocks.postMessage.mockClear();

    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, { ...baseProps, mode: "context" } as any),
        createElement(NativeFrame, { ...baseProps, mode: "fleet" } as any)));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    const firstFrame = renderer!.root.findAllByType("MockHostHtmlFrame" as any)[0];
    const firstNonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(firstFrame.props.html)![1];
    const oldOnMessage = firstFrame.props.onMessage;
    const oldOnError = firstFrame.props.onError;
    await act(async () => {
      firstFrame.props.onLoad();
      firstFrame.props.onMessage({ type: "paseo-context:rpc", nonce: firstNonce, id: 20, route: "big-image", payload: {} });
      firstFrame.props.onMessage({ type: "paseo-context:rpc", nonce: firstNonce, id: 21, route: "late", payload: {} });
      await Promise.resolve();
      await Promise.resolve();
    });
    // Deliver ONLY the first chunk, then immediately evict tab 1 by mounting a 3rd tab!
    await act(async () => { await vi.advanceTimersToNextTimerAsync(); });
    expect(mocks.postMessage).toHaveBeenCalledTimes(1);
    const totalChunks = mocks.postMessage.mock.calls[0][0].total;
    expect(totalChunks).toBeGreaterThan(2);

    mocks.postMessage.mockClear();
    await act(async () => {
      renderer!.update(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, { ...baseProps, mode: "context" } as any),
        createElement(NativeFrame, { ...baseProps, mode: "fleet" } as any),
        createElement(NativeFrame, { ...baseProps, mode: "statistics" } as any)));
    });
    // Drain timers -> ZERO remaining chunks from paused tab should be sent!
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(mocks.postMessage).not.toHaveBeenCalled();

    // Resume tab 1 -> fresh nonce generated, stale callbacks & late RPC dropped!
    const resumeBtn = renderer!.root.findAllByType("Pressable" as any).find((btn) =>
      btn.findAllByType("Text" as any).some((t) => t.children.join("").includes("已暂停以节省内存，点击恢复")))!;
    await act(async () => resumeBtn.props.onPress());
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    const resumedFrame = renderer!.root.findAllByType("MockHostHtmlFrame" as any)[0];
    const resumedNonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(resumedFrame.props.html)![1];
    expect(resumedNonce).not.toBe(firstNonce);

    // Late RPC from pre-pause generation resolves -> ignored.
    await act(async () => { resolveLateRpc({ stale: true }); await Promise.resolve(); });
    expect(mocks.postMessage).not.toHaveBeenCalled();

    // Stale callbacks from old HtmlFrame instance -> ignored!
    await act(async () => {
      oldOnMessage({ type: "paseo-context:ready", nonce: firstNonce });
      oldOnError({ type: "load", message: "Old instance error" });
      staleOnMessage({ type: "paseo-context:ready", nonce: nonce1 });
      staleOnError({ type: "load", message: "Very old error" });
    });
    expect(mocks.postMessage).not.toHaveBeenCalled();
    expect(renderer!.root.findAllByType("MockHostHtmlFrame" as any).length).toBeGreaterThanOrEqual(2);
  });

  test("M1 dual-channel diagnostics: pre-boot window error is fatal, post-boot error stays mounted via both diagnostics and HtmlFrame script onError", async () => {
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;
    const buildWebSrc = readFileSync(resolve("scripts/build-web.mjs"), "utf8");
    const diagMatch = /const diagnostics = `([^`]+)`;/.exec(buildWebSrc);
    expect(diagMatch).not.toBeNull();
    const diagCode = diagMatch![1];

    function runDiagnosticsError(booted: boolean, nonce: string, onSend: (msg: unknown) => void) {
      const errorListeners: Array<(e: any) => void> = [];
      const box = { textContent: "" };
      const fakeGlobal: Record<string, unknown> = {
        __PASEO_CONTEXT_NONCE__: nonce,
        __PASEO_CONTEXT_BOOTED__: booted,
        __PASEO_CONTEXT_SEND__: onSend,
      };
      const fn = new Function(
        "globalThis", "document", "window", "parent", "history", "addEventListener",
        diagCode,
      );
      fn(
        fakeGlobal,
        { title: "", getElementById: (id: string) => (id === "pc-error" ? box : null) },
        {},
        { postMessage: () => {} },
        { replaceState: () => {} },
        (type: string, cb: (e: any) => void) => { if (type === "error") errorListeners.push(cb); },
      );
      expect(errorListeners).toHaveLength(1);
      errorListeners[0]({ message: booted ? "Post-boot DOM error" : "Pre-boot syntax error" });
      return box;
    }

    // 1. Pre-boot error -> diagnostics sends paseo-context:fatal -> HtmlFrame unmounts with fatal error.
    const root1 = await mount();
    const frame1 = root1.findByType("MockHostHtmlFrame" as any);
    const nonce1 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame1.props.html)![1];
    await act(async () => {
      runDiagnosticsError(false, nonce1, (msg) => frame1.props.onMessage(msg));
    });
    expect(root1.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(0);
    expect(root1.findAllByType("Text" as any).some((t) => t.children.join("").includes("Pre-boot syntax error"))).toBe(true);

    // 2. Post-boot error -> both diagnostics (paseo-context:error) and host onError({ type: "script" }) keep HtmlFrame mounted and log ui.error.
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    mocks.rpc.mockClear();
    const root2 = await mount();
    const frame2 = root2.findByType("MockHostHtmlFrame" as any);
    const nonce2 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame2.props.html)![1];
    await act(async () => frame2.props.onMessage({ type: "paseo-context:ready", nonce: nonce2 }));
    let boxText = "";
    await act(async () => {
      const box = runDiagnosticsError(true, nonce2, (msg) => frame2.props.onMessage(msg));
      boxText = box.textContent;
      frame2.props.onError({ type: "script", message: "Post-boot DOM error" });
    });
    expect(boxText).toBe("Post-boot DOM error");
    expect(root2.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(1);
    const uiErrors = mocks.rpc.mock.calls.filter(([req]) => req.route === "ui.error").map(([req]) => req.payload.message);
    expect(uiErrors).toEqual([
      "Post-boot DOM error",
      "HtmlFrame script error: Post-boot DOM error",
    ]);
  });

  test("M2: settings error -> recovery rotates nonce so stale onError cannot unmount new HtmlFrame, and post-fatal RPC is ignored", async () => {
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;
    const root = await mount();
    const frame1 = root.findByType("MockHostHtmlFrame" as any);
    const nonce1 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame1.props.html)![1];
    const oldOnError = frame1.props.onError;

    // Settings transition to error -> HtmlFrame unmounts and mountEpoch rotates.
    mocks.settings.status = "error";
    mocks.settings.error = "Temp settings outage";
    await act(async () => {
      renderer!.update(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, baseProps as any)));
    });
    expect(root.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(0);

    // Settings recover -> new HtmlFrame mounts with a FRESH nonce!
    mocks.settings.status = "ready";
    mocks.settings.error = undefined;
    await act(async () => {
      renderer!.update(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, baseProps as any)));
    });
    const frame2 = root.findByType("MockHostHtmlFrame" as any);
    const nonce2 = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame2.props.html)![1];
    expect(nonce2).not.toBe(nonce1);

    // Late onError from old instance MUST NOT unmount the new HtmlFrame!
    await act(async () => oldOnError({ type: "load", message: "Old instance crash" }));
    expect(root.findAllByType("MockHostHtmlFrame" as any)).toHaveLength(1);

    // Post-fatal RPC arriving synchronously on old handler MUST NOT execute RPC!
    mocks.rpc.mockClear();
    const liveOnMessage = frame2.props.onMessage;
    await act(async () => {
      liveOnMessage({ type: "paseo-context:fatal", nonce: nonce2, message: "Fatal crash" });
      liveOnMessage({ type: "paseo-context:rpc", nonce: nonce2, id: 42, route: "bootstrap", payload: {} });
    });
    expect(mocks.rpc.mock.calls.some(([req]) => req.route === "bootstrap")).toBe(false);
  });

  test("M3: pre-load backpressure never overflows 50-slot PageOutbox, enforces 8-task/48MiB caps, and releases sent chunks", async () => {
    vi.useFakeTimers();
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;
    const huge95 = "X".repeat(9_500_000);
    const medium7 = "Y".repeat(7_000_000);
    mocks.rpc.mockImplementation(async (input: { route: string; payload?: any }) => {
      if (input.route === "ui.document") return '<script>globalThis.__PASEO_CONTEXT_NONCE__="%%PASEO_CONTEXT_NONCE%%";</script>';
      if (input.route === "huge95") return huge95;
      if (input.route === "medium7") return medium7;
      return { ok: true };
    });

    // Simulate Paseo's 50-slot pre-load PageOutbox.
    let frameLoaded = false;
    let preLoadCount = 0;
    const received: any[] = [];
    mocks.postMessage.mockImplementation((msg: unknown) => {
      if (!frameLoaded) {
        preLoadCount++;
        if (preLoadCount > 50) throw new Error("PageOutbox 50-slot overflow");
      }
      received.push(msg);
    });

    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, { ...baseProps, mode: "context" } as any)));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    const frame = renderer!.root.findByType("MockHostHtmlFrame" as any);
    const nonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame.props.html)![1];

    // Before onLoad: send ready (1 init) + 3 huge ~9.5M responses (> 50 total chunks combined!).
    await act(async () => {
      frame.props.onMessage({ type: "paseo-context:ready", nonce });
      frame.props.onMessage({ type: "paseo-context:rpc", nonce, id: 1, route: "huge95", payload: {} });
      frame.props.onMessage({ type: "paseo-context:rpc", nonce, id: 2, route: "huge95", payload: {} });
      frame.props.onMessage({ type: "paseo-context:rpc", nonce, id: 3, route: "huge95", payload: {} });
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
    });
    // Only init was posted pre-load (<= 50 slots, zero overflow!).
    expect(preLoadCount).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0].type).toBe("paseo-context:init");

    // Now onLoad fires -> all >50 chunks across the 3 responses pump in strict order!
    frameLoaded = true;
    await act(async () => {
      frame.props.onLoad();
      await vi.advanceTimersByTimeAsync(500);
    });
    const chunksById = new Map<number, HostChunkMessage[]>();
    for (const msg of received) {
      if (msg.type === "paseo-context:host-chunk") {
        const list = chunksById.get(msg.id) ?? [];
        list.push(msg);
        chunksById.set(msg.id, list);
      }
    }
    const totalChunksDelivered = (chunksById.get(1)?.length ?? 0) + (chunksById.get(2)?.length ?? 0) + (chunksById.get(3)?.length ?? 0);
    expect(totalChunksDelivered).toBeGreaterThan(50);
    for (const id of [1, 2, 3]) {
      const list = chunksById.get(id)!;
      expect(list.map((c) => c.index)).toEqual(Array.from({ length: list.length }, (_, i) => i));
      const parsed = JSON.parse(list.map((c) => c.part).join(""));
      expect(parsed.value.length).toBe(huge95.length);
    }

    // 2. Verify 48 MiB byte cap and 8-task cap immediately return "Native bridge output queue full".
    received.length = 0;
    await act(async () => {
      // Queue 8 × ~7 MiB (~56 MB > 48 MiB = 50,331,648 B) -> 8th exceeds 48 MiB cap and immediately returns queue full error!
      for (let i = 100; i < 108; i++) {
        frame.props.onMessage({ type: "paseo-context:rpc", nonce, id: i, route: "medium7", payload: {} });
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(received.some((m) => m.type === "paseo-context:result" && m.id === 107 && m.error === "Native bridge output queue full")).toBe(true);

    // Drain all queued chunks so queued bytes return to 0 and references are released.
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

    // 3. Verify 8-task cap (9 × ~4 MB = 36 MB < 48 MiB, so 9th triggers MAX_OUTBOUND_QUEUE_TASKS = 8).
    const small4 = "Z".repeat(4_000_000);
    mocks.rpc.mockImplementation(async (input: { route: string }) => {
      if (input.route === "ui.document") return '<script>globalThis.__PASEO_CONTEXT_NONCE__="%%PASEO_CONTEXT_NONCE%%";</script>';
      if (input.route === "small4") return small4;
      if (input.route === "huge95") return huge95;
      return { ok: true };
    });
    received.length = 0;
    await act(async () => {
      for (let i = 150; i < 159; i++) {
        frame.props.onMessage({ type: "paseo-context:rpc", nonce, id: i, route: "small4", payload: {} });
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(received.some((m) => m.type === "paseo-context:result" && m.id === 158 && m.error === "Native bridge output queue full")).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

    // After drain, another 4 × 9.5 MiB (~38 MiB) batch MUST succeed (proves sent bytes were decremented/released).
    received.length = 0;
    await act(async () => {
      for (let i = 200; i < 204; i++) {
        frame.props.onMessage({ type: "paseo-context:rpc", nonce, id: i, route: "huge95", payload: {} });
      }
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(received.some((m) => m.error === "Native bridge output queue full")).toBe(false);
    expect(received.filter((m) => m.type === "paseo-context:host-chunk" && m.id === 203).length).toBeGreaterThan(10);
  });

  test("M3-R1 & M3-R2: coalesces 33 pre-load init updates monotonically (agent-34 wins) and delivers all 128 pre-load RPC replies with zero drops or PageOutbox overflow", async () => {
    vi.useFakeTimers();
    mocks.htmlFrameImpl = ForwardRefHtmlFrame;
    mocks.rpc.mockImplementation(async (input: { route: string; payload?: any }) => {
      if (input.route === "ui.document") return '<script>globalThis.__PASEO_CONTEXT_NONCE__="%%PASEO_CONTEXT_NONCE%%";</script>';
      return { ok: input.payload?.n ?? true };
    });

    // 1. M3-R1: 33 pre-load agentId updates -> onLoad -> agent-34 before timers -> drain timers -> agent-34 wins strictly!
    let frameLoaded = false;
    let preLoadCount = 0;
    const delivered: any[] = [];
    mocks.postMessage.mockImplementation((msg: unknown) => {
      if (!frameLoaded) {
        preLoadCount++;
        if (preLoadCount > 50) throw new Error("PageOutbox 50-slot overflow");
      }
      delivered.push(msg);
    });

    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, { ...baseProps, mode: "context", agentId: "agent-0" } as any)));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    const frame = renderer!.root.findByType("MockHostHtmlFrame" as any);
    const nonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(frame.props.html)![1];
    await act(async () => frame.props.onMessage({ type: "paseo-context:ready", nonce }));

    for (let i = 1; i <= 33; i++) {
      await act(async () => {
        renderer!.update(createElement(QueryClientProvider, { client: queryClient },
          createElement(NativeFrame, { ...baseProps, mode: "context", agentId: `agent-${i}` } as any)));
      });
    }
    // Only the initial init consumed a PageOutbox slot before onLoad!
    expect(preLoadCount).toBe(1);

    // Fire onLoad (synchronously flushes agent-33), then IMMEDIATELY update to agent-34 before any timer runs.
    frameLoaded = true;
    await act(async () => {
      frame.props.onLoad();
      renderer!.update(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, { ...baseProps, mode: "context", agentId: "agent-34" } as any)));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    const initAgents = delivered.filter((m) => m.type === "paseo-context:init").map((m) => m.agentId);
    expect(initAgents).toEqual(["agent-0", "agent-33", "agent-34"]);

    // 2. M3-R2: 128 small RPCs submitted before onLoad against 50-slot PageOutbox -> 0 overflow, 128/128 replies delivered after onLoad!
    await act(async () => renderer!.unmount());
    renderer = null;
    nativeWebViewPool.reset();
    frameLoaded = false;
    preLoadCount = 0;
    delivered.length = 0;

    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: queryClient },
        createElement(NativeFrame, { ...baseProps, mode: "context", agentId: "stress" } as any)));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    const stressFrame = renderer!.root.findByType("MockHostHtmlFrame" as any);
    const stressNonce = /__PASEO_CONTEXT_NONCE__="([^"]+)"/.exec(stressFrame.props.html)![1];
    await act(async () => {
      stressFrame.props.onMessage({ type: "paseo-context:ready", nonce: stressNonce });
      for (let id = 1; id <= 128; id++) {
        stressFrame.props.onMessage({ type: "paseo-context:rpc", nonce: stressNonce, id, route: "ping", payload: { n: id } });
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(preLoadCount).toBeLessThanOrEqual(50);

    frameLoaded = true;
    await act(async () => {
      stressFrame.props.onLoad();
      await vi.advanceTimersByTimeAsync(500);
    });

    const results = delivered.filter((m) => m.type === "paseo-context:result");
    const uniqueIds = new Set(results.map((m) => m.id));
    expect(uniqueIds.size).toBe(128);
    expect(results).toHaveLength(128);
    for (const r of results) {
      expect(r.value !== null || r.error === "Native bridge output queue full").toBe(true);
    }
  });
});
