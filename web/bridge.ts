interface Pending {
  route: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup(): void;
}
interface NativeFrameItem { hash: (serial: number) => string; rpcId?: number; groupId?: number; retries: number }
interface HostChunkGroup {
  cid: string;
  id: number;
  total: number;
  parts: Array<string | undefined>;
  received: number;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_PENDING = 128;
// Stay below Chromium's 4096-char kMaxTitleChars so title mirroring never truncates chunks.
const MAX_HISTORY_CHUNK = 3_072;
const MAX_HISTORY_TOTAL = 2 * 1024 * 1024;
const HISTORY_PROBE_TIMEOUT_MS = 600;
const HISTORY_ACK_TIMEOUT_MS = 3000;
const HISTORY_MAX_RETRIES = 2;
const HISTORY_METHODS = ["replace", "hash", "push"] as const;
const HTML_FRAME_INBOUND_MAX_BYTES = 4 * 1024 * 1024 - 16_384;
const MAX_HOST_CHUNK_GROUPS = 8;
const MAX_HOST_CHUNKS = 32;
const MAX_HOST_CHUNK_GROUP_BYTES = 32 * 1024 * 1024;
const MAX_HOST_CHUNK_TOTAL_BYTES = 48 * 1024 * 1024;
const HOST_CHUNK_TTL_MS = 30_000;

const pending = new Map<number, Pending>();
const hostChunks = new Map<string, HostChunkGroup>();
let hostChunkTotalBytes = 0;
let serial = 0;
const getNonce = () => (globalThis as unknown as { __PASEO_CONTEXT_NONCE__?: string }).__PASEO_CONTEXT_NONCE__ ?? "";
const isHistoryTransport = () => (globalThis as any).__PASEO_CONTEXT_TRANSPORT__ === "history";

const nativeQueue: NativeFrameItem[] = [];
let nativeSending = false, nativeSerial = 0, nativeGroup = 0;
let inFlightSeq: number | null = null;
let historyConfirmed = false, nativeMethodIndex = 0;
let nativeAckTimer: ReturnType<typeof setTimeout> | null = null;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function showErrorBanner(message: string) {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
  const box = document.getElementById("pc-error");
  if (box) box.textContent = message;
}

export function isHtmlFrameNative(): boolean {
  const platform = typeof document !== "undefined" ? document.documentElement?.dataset?.paseoPlatform : undefined;
  return (platform === "ios" || platform === "android")
    && typeof (globalThis as Record<string, unknown>).__paseoHtmlFrameReceive === "function";
}

export function isHostMessage(event: MessageEvent): boolean {
  if (typeof parent !== "undefined" && event.source === parent) return true;
  if (!isHtmlFrameNative()) return false;
  if (event.origin !== "") return false;
  return event.source === null || (typeof window !== "undefined" && typeof parent !== "undefined" && parent === window);
}

function clearAckTimer() {
  if (nativeAckTimer !== null) {
    clearTimeout(nativeAckTimer);
    nativeAckTimer = null;
  }
}

function deleteHostChunkGroup(cid: string) {
  const group = hostChunks.get(cid);
  if (!group) return;
  clearTimeout(group.timer);
  hostChunks.delete(cid);
  hostChunkTotalBytes = Math.max(0, hostChunkTotalBytes - group.bytes);
}

function clearHostChunksForRpc(id: number) {
  for (const [cid, group] of hostChunks) {
    if (group.id === id) deleteHostChunkGroup(cid);
  }
}

function clearAllHostChunks() {
  for (const group of hostChunks.values()) clearTimeout(group.timer);
  hostChunks.clear();
  hostChunkTotalBytes = 0;
}

function rejectPending(id: number | undefined, message: string) {
  if (id === undefined) return;
  clearHostChunksForRpc(id);
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  clearTimeout(request.timer);
  request.cleanup();
  if (request.route === "clipboard.write") showErrorBanner(message);
  request.reject(new Error(message));
}

function failHostChunkGroup(cid: string, id: number, reason: string) {
  deleteHostChunkGroup(cid);
  clearHostChunksForRpc(id);
  rejectPending(id, reason);
}

function settleResult(data: any) {
  const request = pending.get(data.id);
  if (!request) return;
  pending.delete(data.id);
  clearTimeout(request.timer);
  request.cleanup();
  clearHostChunksForRpc(data.id);
  if (data.error) {
    const message = String(data.error);
    if (request.route === "clipboard.write") showErrorBanner(message);
    request.reject(new Error(message));
  } else {
    request.resolve(data.value);
  }
}

function handleHostChunk(data: any, nonce: string) {
  const cid = typeof data.cid === "string" && data.cid.length > 0 ? data.cid : "";
  const id = data.id;
  const index = data.index;
  const total = data.total;
  const part = data.part;
  if (!cid || typeof id !== "number" || !Number.isInteger(id)) return;
  if (!pending.has(id)) return;

  let group = hostChunks.get(cid);
  if (group && group.id !== id) {
    const oldId = group.id;
    failHostChunkGroup(cid, oldId, "Conflicting native bridge chunk metadata");
    rejectPending(id, "Conflicting native bridge chunk metadata");
    return;
  }
  if (
    typeof index !== "number"
    || !Number.isInteger(index)
    || typeof total !== "number"
    || !Number.isInteger(total)
    || total < 1
    || total > MAX_HOST_CHUNKS
    || index < 0
    || index >= total
    || typeof part !== "string"
  ) {
    failHostChunkGroup(cid, id, "Invalid native bridge chunk");
    return;
  }

  if (group) {
    if (group.total !== total) {
      failHostChunkGroup(cid, id, "Conflicting native bridge chunk metadata");
      return;
    }
    if (group.parts[index] !== undefined) {
      failHostChunkGroup(cid, id, "Duplicate native bridge chunk");
      return;
    }
  } else {
    while (hostChunks.size >= MAX_HOST_CHUNK_GROUPS) {
      const oldestCid = hostChunks.keys().next().value!;
      const oldest = hostChunks.get(oldestCid)!;
      failHostChunkGroup(oldestCid, oldest.id, "Native bridge chunk buffer evicted");
    }
    if (!pending.has(id)) return;
    group = {
      cid,
      id,
      total,
      parts: Array.from({ length: total }),
      received: 0,
      bytes: 0,
      timer: setTimeout(() => {
        failHostChunkGroup(cid, id, "Native bridge chunk reassembly timed out");
      }, HOST_CHUNK_TTL_MS),
    };
    hostChunks.set(cid, group);
  }

  const partBytes = utf8ByteLength(part);
  if (group.bytes + partBytes > MAX_HOST_CHUNK_GROUP_BYTES) {
    failHostChunkGroup(cid, id, "Response exceeds native bridge limit");
    return;
  }
  while (hostChunkTotalBytes + partBytes > MAX_HOST_CHUNK_TOTAL_BYTES) {
    let evicted = false;
    for (const [otherCid, otherGroup] of hostChunks) {
      if (otherCid === cid) continue;
      failHostChunkGroup(otherCid, otherGroup.id, "Native bridge chunk buffer evicted");
      evicted = true;
      break;
    }
    if (!evicted) {
      failHostChunkGroup(cid, id, "Response exceeds native bridge limit");
      return;
    }
    if (!pending.has(id) || !hostChunks.has(cid)) return;
  }

  group.parts[index] = part;
  group.received++;
  group.bytes += partBytes;
  hostChunkTotalBytes += partBytes;
  if (group.received < group.total) return;

  const combined = group.parts.join("");
  deleteHostChunkGroup(cid);
  let parsed: any;
  try {
    parsed = JSON.parse(combined);
  } catch {
    clearHostChunksForRpc(id);
    rejectPending(id, "Malformed chunked native bridge response");
    return;
  }
  if (!parsed || typeof parsed !== "object" || parsed.type !== "paseo-context:result" || parsed.nonce !== nonce || parsed.id !== id) {
    clearHostChunksForRpc(id);
    rejectPending(id, "Mismatched chunked native bridge response");
    return;
  }
  settleResult(parsed);
}

function resetBridgeTitleIfIdle() {
  if (!nativeQueue.length && typeof document !== "undefined" && document.title.startsWith("#paseo-context")) {
    document.title = "Paseo Context";
  }
}

function dropFrontFrame(reason: string) {
  const dropped = nativeQueue.shift();
  if (dropped?.groupId !== undefined) {
    for (let i = nativeQueue.length - 1; i >= 0; i--) {
      if (nativeQueue[i].groupId === dropped.groupId) nativeQueue.splice(i, 1);
    }
  }
  resetBridgeTitleIfIdle();
  rejectPending(dropped?.rpcId, reason);
}

function writeHistoryFrame(frame: string, method: typeof HISTORY_METHODS[number]) {
  if (typeof document !== "undefined") document.title = frame;
  if (method === "hash" && typeof location !== "undefined") {
    location.hash = frame;
    return;
  }
  if (method === "push" && typeof history.pushState === "function") {
    history.pushState(null, "", frame);
    return;
  }
  history.replaceState(null, "", frame);
}

const pumpNative = () => {
  if (nativeSending || !nativeQueue.length) return;
  nativeSending = true;
  clearAckTimer();
  const item = nativeQueue[0];
  const seq = ++nativeSerial;
  inFlightSeq = seq;
  const method = HISTORY_METHODS[nativeMethodIndex % HISTORY_METHODS.length];
  try {
    writeHistoryFrame(item.hash(seq), method);
  } catch {
    inFlightSeq = null;
    if (!historyConfirmed) nativeMethodIndex = (nativeMethodIndex + 1) % HISTORY_METHODS.length;
    dropFrontFrame("Native bridge history write failed");
    nativeSending = false;
    if (nativeQueue.length) queueMicrotask(pumpNative);
    return;
  }
  const timeoutMs = !historyConfirmed && item.retries < HISTORY_METHODS.length - 1
    ? HISTORY_PROBE_TIMEOUT_MS
    : HISTORY_ACK_TIMEOUT_MS;
  nativeAckTimer = setTimeout(() => {
    nativeAckTimer = null;
    if (!nativeSending || !nativeQueue.length) return;
    inFlightSeq = null;
    if (nativeQueue[0].retries < HISTORY_MAX_RETRIES) {
      nativeQueue[0].retries++;
      if (!historyConfirmed) nativeMethodIndex = (nativeMethodIndex + 1) % HISTORY_METHODS.length;
      nativeSending = false;
      pumpNative();
      return;
    }
    dropFrontFrame("Native bridge acknowledgement timed out");
    nativeSending = false;
    pumpNative();
  }, timeoutMs);
};

(globalThis as any).__PASEO_CONTEXT_ACK__ = (ackSeq?: string | number) => {
  if (!nativeSending) return;
  if (ackSeq !== undefined && String(ackSeq) !== String(inFlightSeq)) return;
  clearAckTimer();
  historyConfirmed = true;
  nativeQueue.shift();
  inFlightSeq = null;
  nativeSending = false;
  resetBridgeTitleIfIdle();
  pumpNative();
};

function cancelQueuedHistory(rpcId: number): void {
  const start = nativeSending ? 1 : 0;
  let write = start;
  for (let i = start; i < nativeQueue.length; i++) {
    const item = nativeQueue[i];
    if (item.rpcId !== rpcId) nativeQueue[write++] = item;
  }
  nativeQueue.length = write;
}

function enqueueHistory(message: unknown, rpcId?: number): boolean {
  const encoded = encodeURIComponent(JSON.stringify(message));
  if (encoded.length > MAX_HISTORY_TOTAL) return false;
  if (encoded.length <= MAX_HISTORY_CHUNK) {
    nativeQueue.push({ hash: (seq) => `#paseo-context=${seq}:${encoded}`, rpcId, retries: 0 });
  } else {
    const groupId = ++nativeGroup;
    const total = Math.ceil(encoded.length / MAX_HISTORY_CHUNK);
    for (let index = 0; index < total; index++) {
      const part = encoded.slice(index * MAX_HISTORY_CHUNK, (index + 1) * MAX_HISTORY_CHUNK);
      nativeQueue.push({
        hash: (seq) => `#paseo-context-chunk=${seq}:${groupId}:${index}:${total}:${part}`,
        rpcId,
        groupId,
        retries: 0,
      });
    }
  }
  pumpNative();
  return true;
}

function checkHtmlFrameOutbound(message: unknown): boolean {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(message);
  } catch {
    return false;
  }
  return typeof serialized === "string" && utf8ByteLength(serialized) <= HTML_FRAME_INBOUND_MAX_BYTES;
}

export function send(message: unknown): boolean {
  if (isHistoryTransport()) return enqueueHistory(message);
  const htmlFrame = isHtmlFrameNative();
  if (htmlFrame && !checkHtmlFrameOutbound(message)) return false;
  if (htmlFrame && typeof parent !== "undefined" && typeof window !== "undefined" && parent !== window) {
    parent.postMessage(message, "*");
    return true;
  }
  const native = (globalThis as unknown as { ReactNativeWebView?: { postMessage(value: string): void } }).ReactNativeWebView;
  if (native) native.postMessage(JSON.stringify(message));
  else parent.postMessage(message, "*");
  return true;
}
(globalThis as any).__PASEO_CONTEXT_SEND__ = send;

(globalThis as any).__PASEO_CONTEXT_RECEIVE__ = (data: unknown) => {
  window.dispatchEvent(new MessageEvent("message", { data, source: window }));
};
window.addEventListener("message", (event) => {
  const nonce = getNonce();
  if (!nonce || !isHostMessage(event) || event.data?.nonce !== nonce) return;
  if (event.data?.type === "paseo-context:host-chunk") {
    handleHostChunk(event.data, nonce);
    return;
  }
  if (event.data?.type !== "paseo-context:result") return;
  settleResult(event.data);
});
export function call(route: string, payload: unknown = {}, options: { signal?: AbortSignal } = {}): Promise<any> {
  if (options.signal?.aborted) return Promise.reject(new Error("Request aborted"));
  if (pending.size >= MAX_PENDING) return Promise.reject(new Error("Too many pending context requests"));
  const id = ++serial;
  const envelope = { type: "paseo-context:rpc", nonce: getNonce(), id, route, payload };
  return new Promise((resolve, reject) => {
    const abort = () => finish(new Error("Request aborted"));
    const cleanup = () => options.signal?.removeEventListener("abort", abort);
    const finish = (error: Error) => {
      const request = pending.get(id);
      if (request) clearTimeout(request.timer);
      pending.delete(id);
      cleanup();
      cancelQueuedHistory(id);
      clearHostChunksForRpc(id);
      if (route === "clipboard.write" && error.message !== "Request aborted" && error.message !== "Context view closed") {
        showErrorBanner(error.message);
      }
      reject(error);
    };
    const timer = setTimeout(() => finish(new Error("Paseo context request timed out")), 60000);
    pending.set(id, { route, resolve, reject, timer, cleanup });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (isHistoryTransport()) {
      if (!enqueueHistory(envelope, id)) finish(new Error("Payload exceeds native bridge limit"));
    } else if (!send(envelope)) {
      finish(new Error("Payload exceeds native bridge limit"));
    }
  });
}
window.addEventListener("pagehide", () => {
  clearAckTimer();
  clearAllHostChunks();
  for (const request of pending.values()) {
    clearTimeout(request.timer); request.cleanup(); request.reject(new Error("Context view closed"));
  }
  pending.clear();
  nativeQueue.length = 0;
  inFlightSeq = null;
  historyConfirmed = false;
  nativeMethodIndex = 0;
  nativeSending = false;
});
export function action(name: string, payload: unknown = {}) {
  if (!send({ type: "paseo-context:action", nonce: getNonce(), aid: ++serial, name, payload })) {
    showErrorBanner("Payload exceeds native bridge limit");
  }
}
