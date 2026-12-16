import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { findNodeHandle, Linking, Platform, Pressable, Text, TurboModuleRegistry, UIManager, View } from "react-native";
import type { LayoutChangeEvent, TurboModule } from "react-native";
import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import * as pluginUi from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { bridgeRpc, settingsPreviewRpc } from "../shared/bridge";
import { preferences } from "../shared/contracts";
import {
  buildInitPayload, createSettingsSaver, handleBridgeAction, handleBridgeRpc,
  platformNameOf, uiDocumentQueryOptions, uiDocumentVariantOf,
} from "./bridge-shared";
import type { FrameProps } from "./frame";
import { messages } from "./messages";
import {
  encodeHtmlFrameMessages, isMobileNativePlatform, MAX_OUTBOUND_QUEUE_BYTES,
  MAX_OUTBOUND_QUEUE_TASKS, PRELOAD_DIRECT_POST_LIMIT, resolveHostHtmlFrame,
  type HostHtmlFrameErrorEvent, type HostHtmlFrameHandle,
} from "./native-html-frame";
import { isNativeDocumentUrl, isNativeLoadEventUrl, nativeDocumentUrl } from "./native-navigation";
import { HIDDEN_PAUSE_DELAY_MS, nativeWebViewPool, type NativeWebViewPoolEntry } from "./native-pool";

interface WebViewModule extends TurboModule {
  shouldStartLoadWithLockIdentifier(allow: boolean, lock: number): void;
}
interface ChunkBuffer {
  total: number;
  parts: Array<string | undefined>;
  received: number;
  timer: ReturnType<typeof setTimeout>;
}
interface OutboundChunkTask {
  frames: Array<unknown | undefined>;
  frameBytes: number[];
  cursor: number;
  remainingBytes: number;
  gen: number;
  nonce: string;
}
interface PendingInitState {
  payload: unknown;
  digest: string;
  gen: number;
  nonce: string;
}
interface PendingPreLoadError {
  id: number;
  error: string;
  gen: number;
  nonce: string;
}

// Legacy Paseo 0.16-0.19 hosts do not export HtmlFrame and rely on the host's
// pre-registered react-native-webview component. Modern hosts (>=0.20.0) use
// Paseo's official HtmlFrame directly without touching RNCWebView.
const RNCWebView = "RNCWebView" as unknown as ComponentType<any>;
const MAX_CHUNK_GROUPS = 4;
const MAX_CHUNKS_PER_MESSAGE = 1024;
const CHUNK_GROUP_TTL_MS = 30_000;
const MAX_COMPLETED_GROUPS = 128;
const MAX_SEEN_HISTORY_IDS = 256;
const MAX_REPORTED_RUNTIME_ERRORS = 64;
const MAX_PENDING_PRELOAD_ERRORS = 128;
const SINGLE_MARKER = "#paseo-context=";
const CHUNK_MARKER = "#paseo-context-chunk=";
let nonceSeq = 0;

function parseBridgeSource(text: string | undefined, channel: "url" | "title") {
  if (!text) return null;
  const singleAt = text.indexOf(SINGLE_MARKER);
  if (singleAt >= 0) {
    const raw = text.slice(singleAt + SINGLE_MARKER.length);
    const colon = raw.indexOf(":");
    const seq = colon >= 1 ? raw.slice(0, colon) : undefined;
    return { kind: "single" as const, raw, channel, seq, seqNum: seq && /^\d+$/.test(seq) ? Number(seq) : -1 };
  }
  const chunkAt = text.indexOf(CHUNK_MARKER);
  if (chunkAt >= 0) {
    const raw = text.slice(chunkAt + CHUNK_MARKER.length);
    const colon = raw.indexOf(":");
    const seq = colon >= 1 ? raw.slice(0, colon) : undefined;
    return { kind: "chunk" as const, raw, channel, seq, seqNum: seq && /^\d+$/.test(seq) ? Number(seq) : -1 };
  }
  return null;
}

function extractBridgeFrame(url?: string, title?: string) {
  const fromUrl = parseBridgeSource(url, "url");
  const fromTitle = parseBridgeSource(title, "title");
  if (!fromUrl) return fromTitle;
  if (!fromTitle) return fromUrl;
  return fromTitle.seqNum >= fromUrl.seqNum ? fromTitle : fromUrl;
}

function rememberBounded(set: Set<string>, key: string, limit: number) {
  set.delete(key);
  set.add(key);
  while (set.size > limit) set.delete(set.values().next().value!);
}

export function NativeFrame(props: FrameProps) {
  const { t } = useTranslation(messages);
  const Modal = pluginUi.Modal;
  const content = <NativeFrameHost {...props} />;
  return props.overlay ? <Modal title={t("context")} open onOpenChange={(open) => { if (!open) props.onClose?.(); }}>
    <Modal.Content scrollable={false} style={{ flex: 1 }} contentContainerStyle={{ padding: 0, gap: 0, flex: 1 }}>{content}</Modal.Content>
  </Modal> : content;
}

function NativeFrameHost(props: FrameProps) {
  const [attempt, setAttempt] = useState(0);
  const { locale } = useTranslation(messages);
  if (!isMobileNativePlatform(Platform.OS)) {
    const chinese = locale.startsWith("zh");
    const accent = props.theme.colors.accent ?? props.theme.colors.foreground;
    return <View style={{ flex: 1, minHeight: 0, padding: 24, gap: 10, backgroundColor: props.theme.colors.surface0 }}>
      <Text style={{ color: props.theme.colors.foregroundMuted }}>
        {chinese ? "当前原生桌面端暂不支持嵌入式上下文界面" : "Embedded context UI is not supported on this native host yet"}
      </Text>
      {props.onClose ? <Pressable accessibilityRole="button" onPress={props.onClose}>
        <Text style={{ color: accent }}>{chinese ? "关闭" : "Close"}</Text>
      </Pressable> : null}
    </View>;
  }
  return <NativeFrameBody {...props} key={attempt} retry={() => setAttempt((value) => value + 1)} />;
}

function NativeFrameBody(props: FrameProps & { retry: () => void }) {
  const rpc = useRpc(bridgeRpc);
  const previewRpc = useRpc(settingsPreviewRpc);
  const settings = useSettings(preferences);
  const { locale } = useTranslation(messages);
  const HostHtmlFrame = resolveHostHtmlFrame(pluginUi as Record<string, unknown>);
  const useHostHtmlFrame = HostHtmlFrame !== null;
  const ref = useRef<any>(null);
  const htmlFrameRef = useRef<HostHtmlFrameHandle | null>(null);
  const mounted = useRef(true);
  const reported = useRef(new Set<string>());
  const reportedRuntimeErrors = useRef(new Set<string>());
  const chunks = useRef(new Map<string, ChunkBuffer>());
  const completedGroups = useRef(new Set<string>());
  const seenHistoryIds = useRef(new Set<string>());
  const seenHistorySeqs = useRef(new Set<string>());
  const outboundQueue = useRef<OutboundChunkTask[]>([]);
  const outboundQueuedBytesRef = useRef(0);
  const outboundTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const htmlFrameLoadedNonceRef = useRef("");
  const preLoadPostCountRef = useRef(0);
  const lastDirectInitDigestRef = useRef("");
  const pendingInitRef = useRef<PendingInitState | null>(null);
  const pendingPreLoadErrorsRef = useRef<Map<number, PendingPreLoadError>>(new Map());
  const hadMountedFrameRef = useRef(false);
  const hostChunkSeq = useRef(0);
  const webViewGen = useRef(0);
  const readyNonce = useRef("");
  const latest = useRef({ props, settings, locale, rpc, previewRpc });
  latest.current = { props, settings, locale, rpc, previewRpc };
  const saveSetting = useMemo(() => createSettingsSaver(() => latest.current.settings as any), []);
  const poolId = useMemo(() => `native${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`, []);
  const platform = platformNameOf(Platform.OS);
  const pooled = !props.overlay;
  const [mountEpoch, setMountEpoch] = useState(0);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const [layoutVisible, setLayoutVisible] = useState(true);
  const [paused, setPaused] = useState(false);
  const layoutVisibleRef = useRef(true);
  const pausedRef = useRef(false);
  const hasRenderedWebView = useRef(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevActivationToken = useRef(props.activationToken);
  layoutVisibleRef.current = layoutVisible;
  pausedRef.current = paused;

  const clearHideTimer = useCallback(() => {
    if (hideTimer.current !== null) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, []);

  const clearOutboundQueue = useCallback(() => {
    if (outboundTimer.current !== null) {
      clearTimeout(outboundTimer.current);
      outboundTimer.current = null;
    }
    for (const task of outboundQueue.current) {
      task.remainingBytes = 0;
      task.frames.fill(undefined);
    }
    outboundQueue.current.length = 0;
    outboundQueuedBytesRef.current = 0;
  }, []);

  const clearAllChunks = useCallback(() => {
    for (const entry of chunks.current.values()) clearTimeout(entry.timer);
    chunks.current.clear();
  }, []);

  const resetBridgeState = useCallback(() => {
    readyNonce.current = "";
    htmlFrameLoadedNonceRef.current = "";
    preLoadPostCountRef.current = 0;
    lastDirectInitDigestRef.current = "";
    pendingInitRef.current = null;
    pendingPreLoadErrorsRef.current.clear();
    clearOutboundQueue();
    clearAllChunks();
    completedGroups.current.clear();
    seenHistoryIds.current.clear();
    seenHistorySeqs.current.clear();
    reported.current.clear();
    reportedRuntimeErrors.current.clear();
  }, [clearAllChunks, clearOutboundQueue]);

  const pauseNow = useCallback(() => {
    if (!mounted.current) return;
    pausedRef.current = true;
    hasRenderedWebView.current = false;
    readyNonce.current = "";
    webViewGen.current++;
    resetBridgeState();
    setPaused(true);
    setReady(false);
    setSlow(false);
  }, [resetBridgeState]);

  const resumeNow = useCallback(() => {
    if (!mounted.current) return;
    if (pausedRef.current) {
      readyNonce.current = "";
      webViewGen.current++;
      resetBridgeState();
      pausedRef.current = false;
      setMountEpoch((epoch) => epoch + 1);
    }
    setPaused(false);
  }, [resetBridgeState]);

  const poolEntryRef = useRef<NativeWebViewPoolEntry | null>(null);
  if (!poolEntryRef.current) {
    poolEntryRef.current = {
      id: poolId,
      isVisible: () => layoutVisibleRef.current,
      pause: () => { pauseNow(); },
      resume: () => { resumeNow(); },
    };
  }
  poolEntryRef.current.pause = pauseNow;
  poolEntryRef.current.resume = resumeNow;

  const resumeFromUserOrFocus = useCallback(() => {
    clearHideTimer();
    resumeNow();
    if (pooled && poolEntryRef.current) nativeWebViewPool.activate(poolEntryRef.current);
  }, [clearHideTimer, resumeNow, pooled]);

  // Paseo supplies a query client per installation/host. All tabs reuse
  // the static markup without sharing session data across connections.
  const shouldMountWebView = !paused && (!pooled || layoutVisible || hasRenderedWebView.current);
  const markupQuery = useQuery({
    ...uiDocumentQueryOptions(rpc, { variant: uiDocumentVariantOf(props.mode), locale }),
    enabled: shouldMountWebView,
  });
  const nonce = useMemo(
    () => `native${(++nonceSeq).toString(36)}${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`,
    [markupQuery.data, mountEpoch, useHostHtmlFrame],
  );
  const activeNonceRef = useRef(nonce);
  activeNonceRef.current = nonce;
  const baseUrl = useMemo(() => nativeDocumentUrl(nonce), [nonce]);
  const chinese = locale.startsWith("zh");
  const docError = markupQuery.error ? (markupQuery.error instanceof Error ? markupQuery.error.message : String(markupQuery.error)) : "";
  const settingsError = !props.preview && (settings.status === "error" || settings.status === "invalid")
    ? (settings.error || (chinese ? "无法读取设置" : "Preferences unavailable")) : "";
  const failure = error || docError || settingsError;
  const failed = Boolean(failure);
  const failedRef = useRef(failed);
  failedRef.current = failed;

  const html = useMemo(() => {
    if (!shouldMountWebView || failed || !markupQuery.data) return "";
    const markup = markupQuery.data.replaceAll("%%PASEO_CONTEXT_NONCE%%", nonce);
    return !useHostHtmlFrame && Platform.OS === "android"
      ? markup.replace("globalThis.__PASEO_CONTEXT_NONCE__=", 'globalThis.__PASEO_CONTEXT_TRANSPORT__="history";globalThis.__PASEO_CONTEXT_NONCE__=')
      : markup;
  }, [shouldMountWebView, failed, markupQuery.data, nonce, useHostHtmlFrame]);

  const showingFrame = !paused && !failed && Boolean(html);

  useEffect(() => {
    if (showingFrame) {
      hadMountedFrameRef.current = true;
      return;
    }
    if (hadMountedFrameRef.current) {
      hadMountedFrameRef.current = false;
      readyNonce.current = "";
      webViewGen.current++;
      resetBridgeState();
      setReady(false);
      setSlow(false);
      setMountEpoch((epoch) => epoch + 1);
    }
  }, [showingFrame, resetBridgeState]);

  const prevHtml = useRef("");
  useEffect(() => {
    const before = prevHtml.current;
    prevHtml.current = html;
    // Reloading a live WebView on locale/variant change restarts the bridge sequence.
    if (before && html && before !== html) {
      const sameReadyNonce = readyNonce.current === activeNonceRef.current;
      if (sameReadyNonce) {
        clearAllChunks();
        completedGroups.current.clear();
        seenHistoryIds.current.clear();
        seenHistorySeqs.current.clear();
        reported.current.clear();
        reportedRuntimeErrors.current.clear();
        if (pendingInitRef.current && pendingInitRef.current.nonce !== activeNonceRef.current) {
          pendingInitRef.current = null;
        }
        for (const [errId, entry] of pendingPreLoadErrorsRef.current) {
          if (entry.nonce !== activeNonceRef.current) pendingPreLoadErrorsRef.current.delete(errId);
        }
        const kept: OutboundChunkTask[] = [];
        let keptBytes = 0;
        for (const task of outboundQueue.current) {
          if (task.nonce === activeNonceRef.current) {
            kept.push(task);
            keptBytes += task.remainingBytes;
          } else {
            task.remainingBytes = 0;
            task.frames.fill(undefined);
          }
        }
        outboundQueue.current = kept;
        outboundQueuedBytesRef.current = keptBytes;
        if (!outboundQueue.current.length && outboundTimer.current !== null) {
          clearTimeout(outboundTimer.current);
          outboundTimer.current = null;
        }
      } else {
        readyNonce.current = "";
        webViewGen.current++;
        resetBridgeState();
        setReady(false);
        setSlow(false);
      }
    }
  }, [html, clearAllChunks, resetBridgeState]);

  const loaded = !paused && ready && Boolean(html) && (!!props.preview || settings.status === "ready");

  const report = (phase: string) => {
    if (latest.current.props.preview || reported.current.has(phase)) return;
    reported.current.add(phase);
    void latest.current.rpc({ route: "ui.status", payload: { phase, platform: Platform.OS } }).catch(() => {});
  };
  const reportRuntimeError = (message: string, dedupeKey = message) => {
    if (latest.current.props.preview) return;
    if (reportedRuntimeErrors.current.has(dedupeKey)) return;
    rememberBounded(reportedRuntimeErrors.current, dedupeKey, MAX_REPORTED_RUNTIME_ERRORS);
    void latest.current.rpc({ route: "ui.error", payload: { message } }).catch(() => {});
  };
  const isFrameActive = (expectedNonce: string) =>
    mounted.current && !pausedRef.current && !failedRef.current && activeNonceRef.current === expectedNonce;
  const recordFatalError = (message: string) => {
    const text = message || "Could not load the UI";
    failedRef.current = true;
    readyNonce.current = "";
    htmlFrameLoadedNonceRef.current = "";
    preLoadPostCountRef.current = 0;
    lastDirectInitDigestRef.current = "";
    pendingInitRef.current = null;
    pendingPreLoadErrorsRef.current.clear();
    webViewGen.current++;
    clearOutboundQueue();
    setError((prev) => prev || text);
  };
  const inject = (script: string) => {
    const tag = findNodeHandle(ref.current);
    if (tag === null) return;
    UIManager.dispatchViewManagerCommand(tag, "injectJavaScript", [script]);
  };
  const dropOutboundHead = useCallback(() => {
    const dropped = outboundQueue.current.shift();
    if (!dropped) return;
    outboundQueuedBytesRef.current = Math.max(0, outboundQueuedBytesRef.current - dropped.remainingBytes);
    dropped.remainingBytes = 0;
    dropped.frames.fill(undefined);
  }, []);
  const pumpOutboundQueue = useCallback(() => {
    if (outboundTimer.current !== null) return;
    while (outboundQueue.current.length > 0) {
      const head = outboundQueue.current[0];
      if (head.gen !== webViewGen.current || head.nonce !== activeNonceRef.current) {
        dropOutboundHead();
        continue;
      }
      break;
    }
    if (!mounted.current || pausedRef.current || failedRef.current || outboundQueue.current.length === 0) {
      clearOutboundQueue();
      return;
    }
    // Wait until HtmlFrame onLoad fires before pumping queued frames so we never overflow PageOutbox (50 slots).
    if (htmlFrameLoadedNonceRef.current !== activeNonceRef.current) return;
    outboundTimer.current = setTimeout(() => {
      outboundTimer.current = null;
      if (!mounted.current || pausedRef.current || failedRef.current) {
        clearOutboundQueue();
        return;
      }
      if (htmlFrameLoadedNonceRef.current !== activeNonceRef.current) return;
      while (outboundQueue.current.length > 0) {
        const head = outboundQueue.current[0];
        if (head.gen !== webViewGen.current || head.nonce !== activeNonceRef.current) {
          dropOutboundHead();
          continue;
        }
        const idx = head.cursor++;
        const frame = head.frames[idx];
        const bytes = head.frameBytes[idx] ?? 0;
        head.frames[idx] = undefined;
        head.remainingBytes = Math.max(0, head.remainingBytes - bytes);
        outboundQueuedBytesRef.current = Math.max(0, outboundQueuedBytesRef.current - bytes);
        if (frame !== undefined) htmlFrameRef.current?.postMessage(frame);
        if (head.cursor >= head.frames.length) dropOutboundHead();
        break;
      }
      if (outboundQueue.current.length > 0) pumpOutboundQueue();
    }, 0);
  }, [clearOutboundQueue, dropOutboundHead]);
  const postDirectHtmlFrame = (frame: unknown, targetNonce: string) => {
    if (htmlFrameLoadedNonceRef.current !== targetNonce) {
      if (preLoadPostCountRef.current >= 48) return false;
      preLoadPostCountRef.current++;
    }
    htmlFrameRef.current?.postMessage(frame);
    return true;
  };
  const sendHtmlFrameRpcError = (id: number, errorMessage: string, targetGen: number, targetNonce: string) => {
    if (!isFrameActive(targetNonce) || webViewGen.current !== targetGen) return;
    const payload = { type: "paseo-context:result", nonce: targetNonce, id, value: null, error: errorMessage };
    if (htmlFrameLoadedNonceRef.current === targetNonce) {
      htmlFrameRef.current?.postMessage(payload);
      return;
    }
    if (postDirectHtmlFrame(payload, targetNonce)) return;
    if (!pendingPreLoadErrorsRef.current.has(id) && pendingPreLoadErrorsRef.current.size >= MAX_PENDING_PRELOAD_ERRORS) {
      return;
    }
    pendingPreLoadErrorsRef.current.set(id, { id, error: errorMessage, gen: targetGen, nonce: targetNonce });
  };
  const send = (data: unknown, targetGen = webViewGen.current, targetNonce = activeNonceRef.current) => {
    if (!isFrameActive(targetNonce) || webViewGen.current !== targetGen) {
      return;
    }
    if (!useHostHtmlFrame) {
      inject(`globalThis.__PASEO_CONTEXT_RECEIVE__?.(${JSON.stringify(data)});true;`);
      return;
    }
    const rec = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    const isInit = rec?.type === "paseo-context:init";
    const isLoaded = htmlFrameLoadedNonceRef.current === targetNonce;
    const encoded = encodeHtmlFrameMessages(data, targetNonce, () => `hc${++hostChunkSeq.current}`);
    if (!encoded.ok) {
      if (rec && rec.type === "paseo-context:result" && typeof rec.id === "number" && Number.isInteger(rec.id)) {
        sendHtmlFrameRpcError(rec.id, encoded.error, targetGen, targetNonce);
      } else {
        reportRuntimeError(`HtmlFrame message encoding failed: ${encoded.error}`, `encode:${encoded.error}`);
      }
      return;
    }
    if (isInit) {
      if (isLoaded) {
        pendingInitRef.current = null;
        htmlFrameRef.current?.postMessage(encoded.frames[0]);
        return;
      }
      let digest = "";
      try { digest = JSON.stringify(data) ?? ""; } catch { digest = ""; }
      if (!lastDirectInitDigestRef.current) {
        if (postDirectHtmlFrame(encoded.frames[0], targetNonce)) {
          lastDirectInitDigestRef.current = digest || "sent";
        } else {
          pendingInitRef.current = { payload: encoded.frames[0], digest, gen: targetGen, nonce: targetNonce };
        }
        return;
      }
      const latestDigest = pendingInitRef.current?.digest ?? lastDirectInitDigestRef.current;
      if (!digest || digest !== latestDigest) {
        pendingInitRef.current = { payload: encoded.frames[0], digest, gen: targetGen, nonce: targetNonce };
      }
      return;
    }
    if (encoded.frames.length === 1) {
      if (isLoaded) {
        htmlFrameRef.current?.postMessage(encoded.frames[0]);
        return;
      }
      if (outboundQueue.current.length === 0 && preLoadPostCountRef.current < PRELOAD_DIRECT_POST_LIMIT) {
        preLoadPostCountRef.current++;
        htmlFrameRef.current?.postMessage(encoded.frames[0]);
        return;
      }
    }
    if (
      outboundQueue.current.length >= MAX_OUTBOUND_QUEUE_TASKS
      || outboundQueuedBytesRef.current + encoded.totalBytes > MAX_OUTBOUND_QUEUE_BYTES
    ) {
      if (rec && rec.type === "paseo-context:result" && typeof rec.id === "number" && Number.isInteger(rec.id)) {
        sendHtmlFrameRpcError(rec.id, "Native bridge output queue full", targetGen, targetNonce);
      } else {
        reportRuntimeError("HtmlFrame output queue full", "queue:full");
      }
      return;
    }
    outboundQueue.current.push({
      frames: [...encoded.frames],
      frameBytes: encoded.frameBytes,
      cursor: 0,
      remainingBytes: encoded.totalBytes,
      gen: targetGen,
      nonce: targetNonce,
    });
    outboundQueuedBytesRef.current += encoded.totalBytes;
    pumpOutboundQueue();
  };
  const initialize = (targetNonce = activeNonceRef.current) => {
    if (!isFrameActive(targetNonce)) return;
    const { props, settings, locale } = latest.current;
    const values = props.preview?.values ?? (settings.status === "ready" ? settings.values : null);
    if (!values) return;
    send(buildInitPayload(props, values, targetNonce, locale, platformNameOf(Platform.OS)), webViewGen.current, targetNonce);
  };

  useEffect(() => {
    mounted.current = true;
    report("mounted");
    const entry = poolEntryRef.current!;
    if (pooled) {
      nativeWebViewPool.register(entry);
      if (layoutVisibleRef.current && !pausedRef.current) nativeWebViewPool.activate(entry);
    }
    return () => {
      mounted.current = false;
      readyNonce.current = "";
      webViewGen.current++;
      clearHideTimer();
      resetBridgeState();
      if (pooled) nativeWebViewPool.unregister(entry.id);
    };
  }, [pooled, clearHideTimer, resetBridgeState]);

  useEffect(() => {
    if (prevActivationToken.current === props.activationToken) return;
    prevActivationToken.current = props.activationToken;
    if (props.activationToken !== undefined && layoutVisibleRef.current) {
      resumeFromUserOrFocus();
    }
  }, [props.activationToken, resumeFromUserOrFocus]);

  useEffect(() => {
    if (markupQuery.data && !markupQuery.error && error) setError("");
  }, [markupQuery.data, markupQuery.error]);

  useEffect(() => {
    if (!paused && readyNonce.current === nonce) initialize(nonce);
  }, [
    paused,
    nonce,
    settings.status,
    settings.status === "ready" ? settings.revision : "",
    props.preview?.values,
    locale,
    props.mode,
    props.agentId,
    props.theme.colors.surface0,
    platform,
  ]);

  useEffect(() => {
    if (paused || loaded || failed || !shouldMountWebView) return;
    const timer = setTimeout(() => setSlow(true), 15000);
    return () => clearTimeout(timer);
  }, [paused, loaded, failed, shouldMountWebView]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    const nextVisible = width > 0 && height > 0;
    const wasVisible = layoutVisibleRef.current;
    layoutVisibleRef.current = nextVisible;
    setLayoutVisible(nextVisible);
    if (!pooled) return;
    if (!nextVisible) {
      if (!hasRenderedWebView.current) {
        clearHideTimer();
        nativeWebViewPool.deactivate(poolId);
        pauseNow();
        return;
      }
      if (hideTimer.current === null && !pausedRef.current) {
        hideTimer.current = setTimeout(() => {
          hideTimer.current = null;
          if (!mounted.current || layoutVisibleRef.current) return;
          nativeWebViewPool.deactivate(poolId);
          pauseNow();
        }, HIDDEN_PAUSE_DELAY_MS);
      }
      return;
    }
    clearHideTimer();
    if (!wasVisible) {
      resumeFromUserOrFocus();
    }
  }, [pooled, poolId, clearHideTimer, pauseNow, resumeFromUserOrFocus]);

  const handleIncomingMessage = (data: any, expectedNonce: string) => {
    if (!isFrameActive(expectedNonce)) return;
    if (!data || typeof data !== "object" || data.nonce !== expectedNonce) return;
    if (data.type === "paseo-context:ready") {
      readyNonce.current = expectedNonce;
      hasRenderedWebView.current = true;
      setSlow(false); setReady(true); report("JavaScript ready"); initialize(expectedNonce); return;
    }
    if (data.type === "paseo-context:status") { report("rendered"); return; }
    if (data.type === "paseo-context:fatal") { recordFatalError(String(data.message ?? "JavaScript error")); report("JavaScript error"); return; }
    if (data.type === "paseo-context:error") {
      reportRuntimeError(String(data.message ?? ""));
      return;
    }
    if (data.type === "paseo-context:action") {
      handleBridgeAction(data, latest.current.props, (url) => { void Linking.openURL(url); });
      return;
    }
    if (data.type !== "paseo-context:rpc") return;
    const gen = webViewGen.current;
    const reply = (value: unknown, err?: string) => {
      if (isFrameActive(expectedNonce) && webViewGen.current === gen) {
        send({ type: "paseo-context:result", nonce: expectedNonce, id: data.id, value, error: err }, gen, expectedNonce);
      }
    };
    void (async () => {
      try {
        const { props, rpc, previewRpc } = latest.current;
        const value = await handleBridgeRpc(data, { props, rpc, previewRpc, saveSetting, copyText: pluginUi.copyText });
        reply(value);
      } catch (err) { reply(null, err instanceof Error ? err.message : String(err)); }
    })();
  };

  const receiveHistory = (message: string, expectedNonce: string) => {
    if (!isFrameActive(expectedNonce)) return;
    let data: any;
    try { data = JSON.parse(message); } catch { return; }
    if (data?.nonce !== expectedNonce) return;
    const dedupeKey = data.type === "paseo-context:rpc" && data.id !== undefined
      ? `rpc:${data.id}`
      : data.type === "paseo-context:action" && data.aid !== undefined
        ? `act:${data.aid}`
        : "";
    if (dedupeKey) {
      if (seenHistoryIds.current.has(dedupeKey)) return;
      rememberBounded(seenHistoryIds.current, dedupeKey, MAX_SEEN_HISTORY_IDS);
    }
    handleIncomingMessage(data, expectedNonce);
  };

  const handleChunkFrame = (raw: string, expectedNonce: string) => {
    if (!isFrameActive(expectedNonce)) return;
    // Format: <seq>:<groupId>:<index>:<total>:<encodedPart>
    const first = raw.indexOf(":");
    const second = first < 0 ? -1 : raw.indexOf(":", first + 1);
    const third = second < 0 ? -1 : raw.indexOf(":", second + 1);
    const fourth = third < 0 ? -1 : raw.indexOf(":", third + 1);
    if (first < 1 || second < 0 || third < 0 || fourth < 0) return;
    const groupId = raw.slice(first + 1, second);
    const index = Number(raw.slice(second + 1, third));
    const total = Number(raw.slice(third + 1, fourth));
    if (!groupId || !Number.isInteger(index) || !Number.isInteger(total) || total < 1 || total > MAX_CHUNKS_PER_MESSAGE || index < 0 || index >= total) return;
    if (completedGroups.current.has(groupId)) return;
    const part = raw.slice(fourth + 1);
    let entry = chunks.current.get(groupId);
    if (entry && entry.total !== total) {
      clearTimeout(entry.timer);
      chunks.current.delete(groupId);
      entry = undefined;
    }
    if (!entry) {
      while (chunks.current.size >= MAX_CHUNK_GROUPS) {
        const oldestKey = chunks.current.keys().next().value!;
        const oldest = chunks.current.get(oldestKey);
        if (oldest) clearTimeout(oldest.timer);
        chunks.current.delete(oldestKey);
      }
      entry = {
        total,
        parts: Array.from({ length: total }),
        received: 0,
        timer: setTimeout(() => { chunks.current.delete(groupId); }, CHUNK_GROUP_TTL_MS),
      };
      chunks.current.set(groupId, entry);
    } else {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => { chunks.current.delete(groupId); }, CHUNK_GROUP_TTL_MS);
    }
    if (entry.parts[index] === undefined) entry.received++;
    entry.parts[index] = part;
    if (entry.received < entry.total) return;
    clearTimeout(entry.timer);
    chunks.current.delete(groupId);
    rememberBounded(completedGroups.current, groupId, MAX_COMPLETED_GROUPS);
    const combined = entry.parts.join("");
    const message = decodeURIComponent(combined);
    receiveHistory(message, expectedNonce);
  };

  const handleBridgeFrame = (frame: NonNullable<ReturnType<typeof extractBridgeFrame>>, expectedNonce: string) => {
    if (!isFrameActive(expectedNonce)) return false;
    const gen = webViewGen.current;
    const ackSeq = frame.seq;
    if (ackSeq !== undefined && seenHistorySeqs.current.has(ackSeq)) return false;
    if (ackSeq !== undefined) rememberBounded(seenHistorySeqs.current, ackSeq, MAX_SEEN_HISTORY_IDS);
    report(`history bridge ready (${frame.channel})`);
    const leadingColon = frame.raw.indexOf(":");
    try {
      if (frame.kind === "single") {
        if (leadingColon >= 1) {
          const message = decodeURIComponent(frame.raw.slice(leadingColon + 1));
          receiveHistory(message, expectedNonce);
        }
      } else {
        handleChunkFrame(frame.raw, expectedNonce);
      }
    } catch {
      // Malformed or truncated hash payloads must still release the bridge queue.
    } finally {
      if (isFrameActive(expectedNonce) && webViewGen.current === gen) {
        inject(ackSeq !== undefined
          ? `globalThis.__PASEO_CONTEXT_ACK__?.(${JSON.stringify(ackSeq)});true;`
          : "globalThis.__PASEO_CONTEXT_ACK__?.();true;");
      }
    }
    return true;
  };

  // Android's WebView may expose loadDataWithBaseURL("about:blank") as a
  // data: URL; a unique HTTPS origin avoids that alias and also supports
  // same-origin history state updates. The HTML is supplied locally, not fetched.
  const source = useMemo(() => ({ html, baseUrl }), [html, baseUrl]);
  const accent = props.theme.colors.accent ?? props.theme.colors.foreground;

  if (paused && !props.overlay) {
    return <View onLayout={handleLayout} style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: props.theme.colors.surface0 }}>
      <Pressable
        accessibilityRole="button"
        onPress={resumeFromUserOrFocus}
        style={{
          paddingVertical: 14,
          paddingHorizontal: 18,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: props.theme.colors.border ?? props.theme.colors.foregroundMuted,
          backgroundColor: props.theme.colors.surface1 ?? props.theme.colors.surface0,
        }}
      >
        <Text style={{ color: props.theme.colors.foreground, fontSize: 13 }}>
          {chinese ? "已暂停以节省内存，点击恢复" : "Paused to save memory — tap to resume"}
        </Text>
      </Pressable>
    </View>;
  }

  const statusBanner = !loaded || failed ? <View style={{ padding: 24, gap: 10, backgroundColor: props.theme.colors.surface0 }}>
    <Text accessibilityRole={failed ? "alert" : undefined} style={{ color: failed ? props.theme.colors.foreground : props.theme.colors.foregroundMuted }}>
      {failed ? `Paseo Context: ${failure}` : slow ? (chinese ? "界面加载较慢…" : "The interface is taking longer than usual…") : (chinese ? "正在加载原版界面…" : "Loading interface…")}
    </Text>
    {failed || slow ? <Pressable accessibilityRole="button" onPress={() => {
      readyNonce.current = "";
      webViewGen.current++;
      resetBridgeState();
      failedRef.current = false;
      setError("");
      if (markupQuery.error) void markupQuery.refetch().catch(() => {});
      if (settings.status !== "ready") void settings.reload().catch(() => {});
      props.retry();
    }}>
      <Text style={{ color: accent }}>{chinese ? "重新加载" : "Reload"}</Text>
    </Pressable> : null}
    {props.onClose ? <Pressable accessibilityRole="button" onPress={props.onClose}>
      <Text style={{ color: accent }}>{chinese ? "关闭" : "Close"}</Text>
    </Pressable> : null}
  </View> : null;

  if (failed || !html) {
    return <View onLayout={handleLayout} style={{ flex: 1, minHeight: 0, backgroundColor: props.theme.colors.surface0 }}>
      {statusBanner}
    </View>;
  }

  const frameNonce = nonce;
  const frameBaseUrl = baseUrl;

  return <View onLayout={handleLayout} style={{ flex: 1, minHeight: 0, backgroundColor: props.theme.colors.surface0 }}>
    {statusBanner}
    {useHostHtmlFrame ? createElement(HostHtmlFrame, {
      key: frameNonce,
      ref: htmlFrameRef,
      html,
      fill: true,
      scrollEnabled: true,
      onMessage: (message: unknown) => {
        if (!isFrameActive(frameNonce)) return;
        if (!message || typeof message !== "object") return;
        handleIncomingMessage(message, frameNonce);
      },
      onLoad: () => {
        if (!isFrameActive(frameNonce)) return;
        hasRenderedWebView.current = true;
        htmlFrameLoadedNonceRef.current = frameNonce;
        const pendingInit = pendingInitRef.current;
        pendingInitRef.current = null;
        if (pendingInit && pendingInit.gen === webViewGen.current && pendingInit.nonce === frameNonce) {
          htmlFrameRef.current?.postMessage(pendingInit.payload);
        }
        if (pendingPreLoadErrorsRef.current.size > 0) {
          const queuedErrors = [...pendingPreLoadErrorsRef.current.values()];
          pendingPreLoadErrorsRef.current.clear();
          for (const item of queuedErrors) {
            if (!isFrameActive(frameNonce) || item.gen !== webViewGen.current || item.nonce !== frameNonce) continue;
            htmlFrameRef.current?.postMessage({
              type: "paseo-context:result",
              nonce: frameNonce,
              id: item.id,
              value: null,
              error: item.error,
            });
          }
        }
        report("document loaded");
        pumpOutboundQueue();
      },
      onError: (event: HostHtmlFrameErrorEvent) => {
        if (!isFrameActive(frameNonce)) return;
        const type = event?.type;
        const message = String(event?.message ?? "").trim() || `HtmlFrame ${type ?? "unknown"} error`;
        if (type === "load" || type === "navigation") {
          recordFatalError(message);
          report(`HtmlFrame ${type} error`);
          return;
        }
        if (type === "script") {
          if (readyNonce.current !== frameNonce) {
            recordFatalError(message);
            report("HtmlFrame script error");
          } else {
            reportRuntimeError(`HtmlFrame script error: ${message}`, `script:${message}`);
          }
          return;
        }
        if (type === "message") {
          const dir = event?.direction ? ` (${event.direction})` : "";
          reportRuntimeError(`HtmlFrame message${dir} error: ${message}`, `message:${event?.direction ?? ""}:${message}`);
          return;
        }
        if (type === "csp") {
          reportRuntimeError(`HtmlFrame csp error: ${message}`, `csp:${message}`);
          return;
        }
        reportRuntimeError(`HtmlFrame error: ${message}`, `unknown:${message}`);
      },
    }) : createElement(RNCWebView, {
      key: frameNonce, ref, source, newSource: source, style: { flex: 1, backgroundColor: props.theme.colors.surface0 },
      javaScriptEnabled: true, messagingEnabled: true, messagingModuleName: "",
      onMessage: (event: { nativeEvent: { data: string } }) => {
        if (!isFrameActive(frameNonce)) return;
        let data: any;
        try { data = JSON.parse(event.nativeEvent.data); } catch { return; }
        handleIncomingMessage(data, frameNonce);
      },
      onLoadingFinish: (event: { nativeEvent: { url?: string; title?: string } }) => {
        if (!isFrameActive(frameNonce)) return;
        hasRenderedWebView.current = true;
        if (event.nativeEvent.title?.startsWith("Paseo Context error:")) {
          recordFatalError(event.nativeEvent.title); report(event.nativeEvent.title.slice(0, 150));
          return;
        }
        if (Platform.OS === "android" && (!event.nativeEvent.url || isNativeLoadEventUrl(event.nativeEvent.url, frameBaseUrl, true))) {
          const bridgeFrame = extractBridgeFrame(event.nativeEvent.url, event.nativeEvent.title);
          if (bridgeFrame) { handleBridgeFrame(bridgeFrame, frameNonce); return; }
        }
        report("document loaded"); initialize(frameNonce);
      },
      onLoadingProgress: Platform.OS === "android" ? (event: { nativeEvent: { url?: string; title?: string } }) => {
        if (!isFrameActive(frameNonce)) return;
        if (event.nativeEvent.url && !isNativeLoadEventUrl(event.nativeEvent.url, frameBaseUrl, true)) return;
        const bridgeFrame = extractBridgeFrame(event.nativeEvent.url, event.nativeEvent.title);
        if (bridgeFrame) handleBridgeFrame(bridgeFrame, frameNonce);
      } : undefined,
      // Android routes WebView.postMessage through a host-owned JS emitter which
      // plugins cannot subscribe to. Local same-origin history events use the
      // native view's direct event channel and never load a network URL.
      onLoadingStart: (event: { nativeEvent: { url: string; title?: string } }) => {
        if (!isFrameActive(frameNonce)) return;
        const url = event.nativeEvent.url;
        if (!isNativeLoadEventUrl(url, frameBaseUrl, Platform.OS === "android")) {
          const tag = findNodeHandle(ref.current);
          if (tag !== null) UIManager.dispatchViewManagerCommand(tag, "stopLoading", []);
          recordFatalError("Navigation outside the bundled interface was blocked.");
          const scheme = /^[a-z]+(?=:)/i.exec(url)?.[0] ?? "unknown";
          report(`unexpected navigation blocked (${scheme})`); return;
        }
        hasRenderedWebView.current = true;
        const bridgeFrame = extractBridgeFrame(url, Platform.OS === "android" ? event.nativeEvent.title : undefined);
        if (!bridgeFrame) { report("navigation started"); return; }
        handleBridgeFrame(bridgeFrame, frameNonce);
      },
      onLoadingError: (event: { nativeEvent: { description?: string } }) => {
        if (!isFrameActive(frameNonce)) return;
        recordFatalError(event.nativeEvent.description ?? "Could not load the UI");
      },
      onShouldStartLoadWithRequest: (event: { nativeEvent: { url: string; lockIdentifier: number } }) => {
        const { url, lockIdentifier } = event.nativeEvent;
        const allowed = isFrameActive(frameNonce) && isNativeDocumentUrl(url, frameBaseUrl);
        TurboModuleRegistry.get<WebViewModule>("RNCWebViewModule")?.shouldStartLoadWithLockIdentifier(allowed, lockIdentifier);
      },
      cacheEnabled: false, incognito: true, domStorageEnabled: false,
      thirdPartyCookiesEnabled: false, setSupportMultipleWindows: false,
      javaScriptCanOpenWindowsAutomatically: false,
      automaticallyAdjustContentInsets: false, contentInsetAdjustmentBehavior: "never", nestedScrollEnabled: !!props.preview,
    })}
  </View>;
}
