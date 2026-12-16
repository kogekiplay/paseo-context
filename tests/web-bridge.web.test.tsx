import { act, create } from "react-test-renderer";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { encodeHtmlFrameMessages, type HostChunkMessage } from "../client/native-html-frame";

type Listener = (event: any) => void;

const savedGlobals = {
  window: (globalThis as any).window,
  parent: (globalThis as any).parent,
  history: (globalThis as any).history,
  MessageEvent: (globalThis as any).MessageEvent,
  document: (globalThis as any).document,
  ReactNativeWebView: (globalThis as any).ReactNativeWebView,
};

let listeners: Record<string, Listener[]> = {};
let historyHashes: string[] = [];
let replaceStateImpl: (state: unknown, title: string, url?: string | null) => void;

function emit(type: string, event: any) {
  for (const fn of [...(listeners[type] ?? [])]) fn(event);
}

beforeEach(() => {
  vi.resetModules();
  listeners = {};
  historyHashes = [];
  replaceStateImpl = (_state, _title, url) => { if (typeof url === "string") historyHashes.push(url); };
  const win = {
    addEventListener: (type: string, fn: Listener) => { (listeners[type] ??= []).push(fn); },
    removeEventListener: (type: string, fn: Listener) => { listeners[type] = (listeners[type] ?? []).filter((l) => l !== fn); },
    dispatchEvent: (event: any) => { emit(event.type, event); return true; },
    postMessage: vi.fn(),
  };
  (globalThis as any).window = win;
  (globalThis as any).parent = win;
  (globalThis as any).history = { replaceState: (...args: [unknown, string, string?]) => replaceStateImpl(...args) };
  (globalThis as any).MessageEvent = class MockMessageEvent {
    type: string;
    data: unknown;
    source: unknown;
    origin: string;
    constructor(type: string, init: { data?: unknown; source?: unknown; origin?: string } = {}) {
      this.type = type;
      this.data = init.data;
      this.source = init.source ?? null;
      this.origin = init.origin ?? "";
    }
  };
  (globalThis as any).__PASEO_CONTEXT_NONCE__ = "nonce-1";
  (globalThis as any).__PASEO_CONTEXT_TRANSPORT__ = "history";
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as any).__PASEO_CONTEXT_NONCE__;
  delete (globalThis as any).__PASEO_CONTEXT_TRANSPORT__;
  delete (globalThis as any).__PASEO_CONTEXT_ACK__;
  delete (globalThis as any).__PASEO_CONTEXT_RECEIVE__;
  delete (globalThis as any).__PASEO_CONTEXT_SEND__;
  delete (globalThis as any).__paseoHtmlFrameReceive;
  for (const [key, value] of Object.entries(savedGlobals)) {
    if (value === undefined) delete (globalThis as any)[key];
    else (globalThis as any)[key] = value;
  }
});

describe("web/bridge history transport & web/grammars backoff", () => {
  test("recovers from replaceState throw and ACK timeout without deadlocking Android queue", async () => {
    vi.useFakeTimers();
    const bridge = await import("../web/bridge");

    // 1. replaceState throws on first RPC -> rejects first RPC and immediately sends second.
    let failOnce = true;
    replaceStateImpl = (_s, _t, url) => {
      if (failOnce) { failOnce = false; throw new Error("URL blocked"); }
      if (typeof url === "string") historyHashes.push(url);
    };
    const first = bridge.call("bootstrap", { step: 1 });
    const second = bridge.call("bootstrap", { step: 2 });
    await expect(first).rejects.toThrow("history write failed");
    await Promise.resolve();
    expect(historyHashes).toHaveLength(1);
    expect(historyHashes[0]).toContain("#paseo-context=");

    // 2. Missing ACK probes fallback methods (600ms + 600ms) then times out after 3000ms & unblocks third message.
    const secondCheck = expect(second).rejects.toThrow("acknowledgement timed out");
    const third = bridge.call("bootstrap", { step: 3 });
    await vi.advanceTimersByTimeAsync(600);
    expect(historyHashes).toHaveLength(2); // probe retry 1
    await vi.advanceTimersByTimeAsync(600);
    expect(historyHashes).toHaveLength(3); // probe retry 2
    await vi.advanceTimersByTimeAsync(3000);
    await secondCheck;
    expect(historyHashes).toHaveLength(4); // third message pumped

    // Deliver ACK and result for third message.
    (globalThis as any).__PASEO_CONTEXT_ACK__();
    (globalThis as any).__PASEO_CONTEXT_RECEIVE__({ type: "paseo-context:result", nonce: "nonce-1", id: 3, value: { ok: 3 } });
    await expect(third).resolves.toEqual({ ok: 3 });
  });

  test("chunks large payloads under Chromium title limit, rejects > 2MiB, mirrors title, and resets on pagehide", async () => {
    const mockDoc = { title: "" };
    const mockLoc = { hash: "" };
    (globalThis as any).document = mockDoc;
    (globalThis as any).location = mockLoc;
    try {
      const bridge = await import("../web/bridge");

      // Oversized payload rejects immediately without touching history.
      await expect(bridge.call("clipboard.write", { text: "x".repeat(2_200_000) })).rejects.toThrow("exceeds native bridge limit");
      expect(historyHashes).toHaveLength(0);

      // Multi-chunk payload (> 3KB) splits into <= 3072-byte encoded #paseo-context-chunk= frames.
      const chunked = bridge.call("clipboard.write", { text: "a".repeat(5_000) });
      expect(historyHashes).toHaveLength(1);
      expect(historyHashes[0]).toMatch(/^#paseo-context-chunk=\d+:\d+:0:2:/);
      expect(mockDoc.title).toBe(historyHashes[0]);
      expect(mockDoc.title.length).toBeLessThan(4096);
      (globalThis as any).__PASEO_CONTEXT_ACK__();
      expect(historyHashes).toHaveLength(2);
      expect(historyHashes[1]).toMatch(/^#paseo-context-chunk=\d+:\d+:1:2:/);

      // pagehide rejects pending requests and resets nativeSending so subsequent sends work.
      emit("pagehide", { type: "pagehide" });
      await expect(chunked).rejects.toThrow("Context view closed");

      bridge.send({ type: "paseo-context:ready", nonce: "nonce-1" });
      expect(historyHashes).toHaveLength(3);
      (globalThis as any).__PASEO_CONTEXT_ACK__();
      expect(mockDoc.title).toBe("Paseo Context");
    } finally {
      delete (globalThis as any).document;
      delete (globalThis as any).location;
    }
  });

  test("enforces 128 pending RPC cap and web/grammars deduplicates in-flight + backs off on error", async () => {
    vi.useFakeTimers();
    (globalThis as any).__PASEO_CONTEXT_TRANSPORT__ = undefined;
    const bridge = await import("../web/bridge");
    const grammars = await import("../web/grammars");

    // In-flight deduplication: two parallel calls share one RPC.
    const p1 = grammars.loadGrammar("typescript");
    const p2 = grammars.loadGrammar("typescript");
    expect((globalThis as any).parent.postMessage).toHaveBeenCalledTimes(1);
    const sentId = (globalThis as any).parent.postMessage.mock.calls[0][0].id;
    (globalThis as any).__PASEO_CONTEXT_RECEIVE__({ type: "paseo-context:result", nonce: "nonce-1", id: sentId, error: "boom" });
    await expect(p1).rejects.toThrow("boom");
    await expect(p2).rejects.toThrow("boom");

    // Backoff rejects immediately during cooldown without sending another RPC.
    await expect(grammars.loadGrammar("typescript")).rejects.toThrow("backed off");
    expect((globalThis as any).parent.postMessage).toHaveBeenCalledTimes(1);

    // After 5s cooldown, retries normally.
    await vi.advanceTimersByTimeAsync(5001);
    const p3 = grammars.loadGrammar("typescript");
    expect((globalThis as any).parent.postMessage).toHaveBeenCalledTimes(2);
    const retryId = (globalThis as any).parent.postMessage.mock.calls[1][0].id;
    (globalThis as any).__PASEO_CONTEXT_RECEIVE__({ type: "paseo-context:result", nonce: "nonce-1", id: retryId, value: { name: "ts" } });
    await expect(p3).resolves.toEqual({ default: { name: "ts" } });

    // 128 pending cap.
    const requests = Array.from({ length: 128 }, (_, i) => bridge.call("ping", { i }));
    await expect(bridge.call("ping", { overflow: true })).rejects.toThrow("Too many pending");
    emit("pagehide", { type: "pagehide" });
    await Promise.allSettled(requests);
  });

  test("ignores stale ACKs from an earlier retry serial so queued frames stay synchronized", async () => {
    vi.useFakeTimers();
    const bridge = await import("../web/bridge");
    const first = bridge.call("ping", { n: 1 });
    const second = bridge.call("ping", { n: 2 });
    expect(historyHashes).toHaveLength(1);
    const seq1 = /^#paseo-context=(\d+):/.exec(historyHashes[0])![1];

    // Retry fires after initial 600ms probe with seq2.
    await vi.advanceTimersByTimeAsync(600);
    expect(historyHashes).toHaveLength(2);
    const seq2 = /^#paseo-context=(\d+):/.exec(historyHashes[1])![1];
    expect(seq2).not.toBe(seq1);

    // Delayed ACK for seq1 must be ignored while seq2 is in flight.
    (globalThis as any).__PASEO_CONTEXT_ACK__(seq1);
    expect(historyHashes).toHaveLength(2);

    // Matching ACK for seq2 pops Frame 1 and pumps Frame 2 with seq3.
    (globalThis as any).__PASEO_CONTEXT_ACK__(seq2);
    expect(historyHashes).toHaveLength(3);
    const seq3 = /^#paseo-context=(\d+):/.exec(historyHashes[2])![1];

    // Duplicate ACK for seq2 must not prematurely pop Frame 2.
    (globalThis as any).__PASEO_CONTEXT_ACK__(seq2);
    expect(historyHashes).toHaveLength(3);
    (globalThis as any).__PASEO_CONTEXT_ACK__(seq3);

    (globalThis as any).__PASEO_CONTEXT_RECEIVE__({ type: "paseo-context:result", nonce: "nonce-1", id: 1, value: "one" });
    (globalThis as any).__PASEO_CONTEXT_RECEIVE__({ type: "paseo-context:result", nonce: "nonce-1", id: 2, value: "two" });
    await expect(first).resolves.toBe("one");
    await expect(second).resolves.toBe("two");
  });

  test("rotates replace -> hash -> push during probe, locks confirmed method, and clears stale title on timeout", async () => {
    vi.useFakeTimers();
    const mockDoc = { title: "" };
    const hashWrites: string[] = [];
    const pushWrites: string[] = [];
    (globalThis as any).document = mockDoc;
    (globalThis as any).location = { set hash(v: string) { hashWrites.push(v); }, get hash() { return hashWrites.at(-1) ?? ""; } };
    (globalThis as any).history.pushState = (_s: unknown, _t: string, url?: string | null) => { if (typeof url === "string") pushWrites.push(url); };
    try {
      const bridge = await import("../web/bridge");
      const first = bridge.call("ping", { n: 1 });
      expect(historyHashes).toHaveLength(1); // attempt 0: replaceState
      await vi.advanceTimersByTimeAsync(600);
      expect(hashWrites).toHaveLength(1); // attempt 1: location.hash
      const hashSeq = /^#paseo-context=(\d+):/.exec(hashWrites[0])![1];
      (globalThis as any).__PASEO_CONTEXT_ACK__(hashSeq);
      expect(mockDoc.title).toBe("Paseo Context");
      (globalThis as any).__PASEO_CONTEXT_RECEIVE__({ type: "paseo-context:result", nonce: "nonce-1", id: 1, value: "ok" });
      await expect(first).resolves.toBe("ok");

      // Subsequent frame reuses confirmed location.hash directly and clears title if it later times out.
      const second = bridge.call("ping", { n: 2 });
      expect(hashWrites).toHaveLength(2);
      const secondCheck = expect(second).rejects.toThrow("acknowledgement timed out");
      await vi.advanceTimersByTimeAsync(9000);
      await secondCheck;
      expect(mockDoc.title).toBe("Paseo Context");
      expect(pushWrites).toHaveLength(0);
    } finally {
      delete (globalThis as any).document;
      delete (globalThis as any).location;
    }
  });
});

describe("web/bridge HtmlFrame transport, origin checks, reverse 4 MiB guard & chunk reassembly", () => {
  function setupHtmlFrameEnv(platform: "ios" | "android" = "ios", options: { sameParent?: boolean; errorBox?: { textContent: string } } = {}) {
    (globalThis as any).__PASEO_CONTEXT_TRANSPORT__ = undefined;
    (globalThis as any).__paseoHtmlFrameReceive = vi.fn();
    (globalThis as any).ReactNativeWebView = { postMessage: vi.fn() };
    const hostParent = options.sameParent ? (globalThis as any).window : { postMessage: vi.fn() };
    (globalThis as any).parent = hostParent;
    (globalThis as any).document = {
      documentElement: { dataset: { paseoPlatform: platform } },
      getElementById: (id: string) => (id === "pc-error" ? (options.errorBox ?? null) : null),
    };
    return hostParent;
  }

  test("isHostMessage enforces strict source/origin rules across web iframe, HtmlFrame, and non-redefinable parent fallback", async () => {
    // 1. Web iframe (not HtmlFrame): accepts parent only, rejects non-parent even with empty origin.
    (globalThis as any).__PASEO_CONTEXT_TRANSPORT__ = undefined;
    const hostWin = { postMessage: vi.fn() };
    (globalThis as any).parent = hostWin;
    (globalThis as any).document = { documentElement: { dataset: {} } };
    const bridge = await import("../web/bridge");
    expect(bridge.isHtmlFrameNative()).toBe(false);
    expect(bridge.isHostMessage(new MessageEvent("message", { source: hostWin as any, origin: "https://host" }))).toBe(true);
    expect(bridge.isHostMessage(new MessageEvent("message", { source: null, origin: "" }))).toBe(false);
    expect(bridge.isHostMessage(new MessageEvent("message", { source: (globalThis as any).window, origin: "" }))).toBe(false);

    // 2. HtmlFrame normal mode: send() prefers parent.postMessage over ReactNativeWebView; accepts hostParent.
    const hostParent = setupHtmlFrameEnv("ios");
    expect(bridge.isHtmlFrameNative()).toBe(true);
    bridge.send({ type: "paseo-context:ready", nonce: "nonce-1" });
    expect(hostParent.postMessage).toHaveBeenCalledWith({ type: "paseo-context:ready", nonce: "nonce-1" }, "*");
    expect((globalThis as any).ReactNativeWebView.postMessage).not.toHaveBeenCalled();
    expect(bridge.isHostMessage(new MessageEvent("message", { source: hostParent as any, origin: "" }))).toBe(true);

    // 3. HtmlFrame fallback when event.source is null or parent === window: requires origin === "".
    expect(bridge.isHostMessage(new MessageEvent("message", { source: null, origin: "" }))).toBe(true);
    expect(bridge.isHostMessage(new MessageEvent("message", { source: null, origin: "https://evil.invalid" }))).toBe(false);
    expect(bridge.isHostMessage(new MessageEvent("message", { source: {} as any, origin: "" }))).toBe(false);

    setupHtmlFrameEnv("android", { sameParent: true });
    expect(bridge.isHostMessage(new MessageEvent("message", { source: {} as any, origin: "" }))).toBe(true);
    expect(bridge.isHostMessage(new MessageEvent("message", { source: {} as any, origin: "https://evil.invalid" }))).toBe(false);

    // Wrong nonce or empty nonce is always rejected by message listener.
    const req = bridge.call("ping", {});
    emit("message", new MessageEvent("message", {
      source: null,
      origin: "",
      data: { type: "paseo-context:result", nonce: "wrong-nonce", id: 1, value: "bad" },
    }));
    emit("message", new MessageEvent("message", {
      source: null,
      origin: "https://evil.invalid",
      data: { type: "paseo-context:result", nonce: "nonce-1", id: 1, value: "evil" },
    }));
    emit("message", new MessageEvent("message", {
      source: null,
      origin: "",
      data: { type: "paseo-context:result", nonce: "nonce-1", id: 1, value: "good" },
    }));
    await expect(req).resolves.toBe("good");
  });

  test("reassembles encoded 8 MiB base64, backslashes, CJK, and emoji chunks (including out-of-order)", async () => {
    const hostParent = setupHtmlFrameEnv("ios");
    const bridge = await import("../web/bridge");

    const payloads = [
      "data:image/png;base64," + "A".repeat(10_500_000),
      { rows: ["\\".repeat(2_000_000), "中文🚀".repeat(400_000)] },
    ];
    let cid = 0;
    for (const expectedValue of payloads) {
      const promise = bridge.call("fetch", {});
      const sent = hostParent.postMessage.mock.calls.at(-1)![0];
      const encoded = encodeHtmlFrameMessages(
        { type: "paseo-context:result", nonce: "nonce-1", id: sent.id, value: expectedValue },
        "nonce-1",
        () => `cid-${++cid}`,
      );
      expect(encoded.ok).toBe(true);
      if (!encoded.ok) throw new Error(encoded.error);
      const frames = [...(encoded.frames as HostChunkMessage[])].reverse(); // out-of-order!
      for (const frame of frames) {
        emit("message", new MessageEvent("message", { source: hostParent as any, origin: "", data: frame }));
      }
      await expect(promise).resolves.toEqual(expectedValue);
    }
  });

  test("handles chunk errors: absolute 30s TTL, duplicates, conflicting total, group eviction, malformed JSON, abort, and pagehide", async () => {
    vi.useFakeTimers();
    const hostParent = setupHtmlFrameEnv("android");
    const bridge = await import("../web/bridge");

    // 1. Absolute 30s TTL (subsequent chunk at 20s does NOT extend TTL past 30s).
    const ttlReq = bridge.call("slow-chunk", {});
    const ttlId = hostParent.postMessage.mock.calls.at(-1)![0].id;
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-ttl", id: ttlId, index: 0, total: 3, part: '{"type":' },
    }));
    await vi.advanceTimersByTimeAsync(20_000);
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-ttl", id: ttlId, index: 1, total: 3, part: '"paseo-context:result"' },
    }));
    const ttlExpect = expect(ttlReq).rejects.toThrow("chunk reassembly timed out");
    await vi.advanceTimersByTimeAsync(10_001);
    await ttlExpect;

    // 2. Duplicate chunk rejects immediately.
    const dupReq = bridge.call("dup", {});
    const dupId = hostParent.postMessage.mock.calls.at(-1)![0].id;
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-dup", id: dupId, index: 0, total: 2, part: "a" },
    }));
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-dup", id: dupId, index: 0, total: 2, part: "a" },
    }));
    await expect(dupReq).rejects.toThrow("Duplicate native bridge chunk");

    // 3. Conflicting total rejects immediately.
    const conflictReq = bridge.call("conflict", {});
    const conflictId = hostParent.postMessage.mock.calls.at(-1)![0].id;
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-conf", id: conflictId, index: 0, total: 2, part: "a" },
    }));
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-conf", id: conflictId, index: 1, total: 3, part: "b" },
    }));
    await expect(conflictReq).rejects.toThrow("Conflicting native bridge chunk metadata");

    // 3b. Conflicting id on an existing cid with malformed index/total MUST reject BOTH A and B (m1).
    const reqA = bridge.call("conflict-a", {});
    const idA = hostParent.postMessage.mock.calls.at(-1)![0].id;
    const reqB = bridge.call("conflict-b", {});
    const idB = hostParent.postMessage.mock.calls.at(-1)![0].id;
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-cross", id: idA, index: 0, total: 2, part: "a" },
    }));
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-cross", id: idB, index: -1, total: 999, part: 123 as any },
    }));
    await expect(reqA).rejects.toThrow("Conflicting native bridge chunk metadata");
    await expect(reqB).rejects.toThrow("Conflicting native bridge chunk metadata");

    // 4. Malformed JSON & mismatched inner result reject immediately.
    const badJsonReq = bridge.call("bad-json", {});
    const badJsonId = hostParent.postMessage.mock.calls.at(-1)![0].id;
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-bad", id: badJsonId, index: 0, total: 1, part: "{not-json" },
    }));
    await expect(badJsonReq).rejects.toThrow("Malformed chunked native bridge response");

    // 5. Concurrent group eviction (> 8 groups evicts oldest and rejects its RPC immediately).
    const groupPromises: Promise<any>[] = [];
    const groupIds: number[] = [];
    for (let i = 0; i < 9; i++) {
      groupPromises.push(bridge.call("multi", { i }));
      groupIds.push(hostParent.postMessage.mock.calls.at(-1)![0].id);
    }
    const evictedCheck = expect(groupPromises[0]).rejects.toThrow("chunk buffer evicted");
    for (let i = 0; i < 9; i++) {
      emit("message", new MessageEvent("message", {
        source: hostParent as any, origin: "",
        data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: `grp-${i}`, id: groupIds[i], index: 0, total: 2, part: "{" },
      }));
    }
    await evictedCheck;

    // 6. AbortSignal and pagehide clean up buffered chunks and reject cleanly.
    const controller = new AbortController();
    const abortedReq = bridge.call("abortable", {}, { signal: controller.signal });
    const abortedId = hostParent.postMessage.mock.calls.at(-1)![0].id;
    emit("message", new MessageEvent("message", {
      source: hostParent as any, origin: "",
      data: { type: "paseo-context:host-chunk", nonce: "nonce-1", cid: "g-abort", id: abortedId, index: 0, total: 2, part: "{" },
    }));
    controller.abort();
    await expect(abortedReq).rejects.toThrow("Request aborted");

    emit("pagehide", { type: "pagehide" });
    await Promise.allSettled(groupPromises);
  });

  test("pre-checks page->host payloads over 4 MiB in HtmlFrame mode and reports clipboard.write errors to #pc-error", async () => {
    const errorBox = { textContent: "" };
    const hostParent = setupHtmlFrameEnv("ios", { errorBox });
    const bridge = await import("../web/bridge");

    // Generic > 4 MiB RPC immediately rejects without posting.
    await expect(bridge.call("bootstrap", { blob: "x".repeat(4_200_000) })).rejects.toThrow("Payload exceeds native bridge limit");
    expect(hostParent.postMessage).not.toHaveBeenCalled();

    // Non-serializable payload immediately rejects without posting.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(bridge.call("bootstrap", circular)).rejects.toThrow("Payload exceeds native bridge limit");
    expect(hostParent.postMessage).not.toHaveBeenCalled();

    // Oversized clipboard.write immediately rejects AND displays message in #pc-error!
    await expect(bridge.call("clipboard.write", { text: "y".repeat(4_200_000) })).rejects.toThrow("Payload exceeds native bridge limit");
    expect(errorBox.textContent).toBe("Payload exceeds native bridge limit");
    expect(hostParent.postMessage).not.toHaveBeenCalled();

    // m2: oversized send() returns false without posting, and oversized action() writes to #pc-error!
    errorBox.textContent = "";
    expect(bridge.send({ type: "paseo-context:status", nonce: "nonce-1", blob: "z".repeat(4_200_000) })).toBe(false);
    expect(hostParent.postMessage).not.toHaveBeenCalled();
    bridge.action("openExternal", { url: "https://example.invalid/" + "u".repeat(4_200_000) });
    expect(hostParent.postMessage).not.toHaveBeenCalled();
    expect(errorBox.textContent).toBe("Payload exceeds native bridge limit");
  });

  test("m3: ImagePreview resets failedSrc on close so reopening the same image retries loading, and blocks remote https in HtmlFrame", async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const savedRaf = (globalThis as any).requestAnimationFrame;
    let renderedTree: ReactNode = null;
    let openImageFn: ((sessionId: string, attachment: { attachmentId: string; name?: string }) => Promise<boolean>) | null = null;
    const hostParent = setupHtmlFrameEnv("ios");
    (globalThis as any).document = {
      hidden: false,
      documentElement: { dataset: { paseoPlatform: "ios" } },
      body: { toggleAttribute: () => {}, setAttribute: () => {}, removeAttribute: () => {}, style: { background: "" } },
      addEventListener: () => {},
      removeEventListener: () => {},
      getElementById: (id: string) => (id === "root" ? {} : null),
    };
    Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: {} });
    (globalThis as any).requestAnimationFrame = (cb: () => void) => { cb(); return 1; };

    vi.doMock("react-dom/client", () => ({
      createRoot: () => ({ render: (node: ReactNode) => { renderedTree = node; }, unmount: () => {} }),
    }));
    vi.doMock("../src/client/components/contextView", () => ({
      makeContextView: (ctx: any) => {
        openImageFn = ctx.get("uiConversation").openImage;
        return () => "ContextView";
      },
    }));
    vi.doMock("../src/client/components/fleetView", () => ({ makeFleetView: () => () => "FleetView" }));
    vi.doMock("../src/client/components/overviewPanel", () => ({ makeOverviewPanel: () => () => "Overview" }));
    vi.doMock("../src/client/components/settingsCard", () => ({ makePluginConfigCard: () => () => "Settings" }));
    vi.doMock("../src/client/components/contextModal", () => ({ makeContextModal: () => () => "Modal" }));
    vi.doMock("../src/client/components/richText", () => ({ makeRichText: () => ({ useRichView: () => ({ tools: null, body: null }) }) }));
    vi.doMock("../web/statistics", () => ({ makeStatisticsView: () => () => "Stats" }));
    vi.doMock("../src/client/historyPage", () => ({ watchHistoryFaces: () => {} }));
    vi.doMock("../.tmp/web/tailwind.css", () => ({}));

    let tree: ReturnType<typeof create> | null = null;
    try {
      await import("../web/main");
      await act(async () => { tree = create(renderedTree as any); });
      await act(async () => {
        emit("message", new MessageEvent("message", {
          source: hostParent as any,
          origin: "",
          data: { type: "paseo-context:init", nonce: "nonce-1", agentId: "a1", mode: "context", locale: "en", platform: "ios", preferences: {} },
        }));
      });
      // Open a data: image, trigger img onError -> fallback appears; close -> reopen SAME src -> img renders again!
      const open1 = openImageFn!("a1", { attachmentId: "att1", name: "photo.png" });
      const imgReq1 = hostParent.postMessage.mock.calls.at(-1)![0];
      await act(async () => {
        emit("message", new MessageEvent("message", {
          source: hostParent as any, origin: "",
          data: { type: "paseo-context:result", nonce: "nonce-1", id: imgReq1.id, value: "data:image/png;base64,AA==" },
        }));
        await open1;
      });
      const img1 = tree!.root.findByType("img" as any);
      await act(async () => img1.props.onError());
      expect(tree!.root.findAllByType("img" as any)).toHaveLength(0);

      // Close modal via close button, then reopen the exact same data URL.
      const closeBtn = tree!.root.findByProps({ className: "lc-modal-close" });
      await act(async () => closeBtn.props.onClick());
      const open2 = openImageFn!("a1", { attachmentId: "att1", name: "photo.png" });
      const imgReq2 = hostParent.postMessage.mock.calls.at(-1)![0];
      await act(async () => {
        emit("message", new MessageEvent("message", {
          source: hostParent as any, origin: "",
          data: { type: "paseo-context:result", nonce: "nonce-1", id: imgReq2.id, value: "data:image/png;base64,AA==" },
        }));
        await open2;
      });
      expect(tree!.root.findAllByType("img" as any)).toHaveLength(1);

      // Remote https:// image under HtmlFrame shows fallback instead of <img>.
      const closeBtn2 = tree!.root.findByProps({ className: "lc-modal-close" });
      await act(async () => closeBtn2.props.onClick());
      const open3 = openImageFn!("a1", { attachmentId: "att2", name: "remote.png" });
      const imgReq3 = hostParent.postMessage.mock.calls.at(-1)![0];
      await act(async () => {
        emit("message", new MessageEvent("message", {
          source: hostParent as any, origin: "",
          data: { type: "paseo-context:result", nonce: "nonce-1", id: imgReq3.id, value: "https://cdn.example.invalid/a.png" },
        }));
        await open3;
      });
      expect(tree!.root.findAllByType("img" as any)).toHaveLength(0);
      expect(tree!.root.findByProps({ className: "lc-detail-note" }).children.join("")).toContain("Remote images cannot be loaded");
    } finally {
      emit("pagehide", { type: "pagehide" });
      if (tree) await act(async () => tree?.unmount());
      vi.doUnmock("react-dom/client");
      vi.doUnmock("../src/client/components/contextView");
      vi.doUnmock("../src/client/components/fleetView");
      vi.doUnmock("../src/client/components/overviewPanel");
      vi.doUnmock("../src/client/components/settingsCard");
      vi.doUnmock("../src/client/components/contextModal");
      vi.doUnmock("../src/client/components/richText");
      vi.doUnmock("../web/statistics");
      vi.doUnmock("../src/client/historyPage");
      vi.doUnmock("../.tmp/web/tailwind.css");
      if (savedNavDesc) Object.defineProperty(globalThis, "navigator", savedNavDesc);
      else delete (globalThis as any).navigator;
      if (savedRaf === undefined) delete (globalThis as any).requestAnimationFrame;
      else (globalThis as any).requestAnimationFrame = savedRaf;
    }
  });
});
