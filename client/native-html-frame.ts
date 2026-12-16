import type { ComponentType } from "react";

export const HTML_FRAME_MAX_BYTES = 4 * 1024 * 1024;
export const HTML_FRAME_SAFE_BYTES = 3_500_000;
export const HOST_CHUNK_MAX_UTF16 = 512 * 1024;
export const MAX_HOST_CHUNKS = 32;
export const MAX_HOST_SERIALIZED_BYTES = 32 * 1024 * 1024;
export const MAX_OUTBOUND_QUEUE_TASKS = 8;
export const MAX_OUTBOUND_QUEUE_BYTES = 48 * 1024 * 1024;
export const PRELOAD_DIRECT_POST_LIMIT = 32;

export interface HostHtmlFrameHandle {
  postMessage(message: unknown): void;
}

export type HostHtmlFrameErrorType = "csp" | "script" | "message" | "navigation" | "load";

export interface HostHtmlFrameErrorEvent {
  type: HostHtmlFrameErrorType;
  message: string;
  direction?: "inbound" | "outbound";
  list?: string;
  entry?: string;
}

export interface HostHtmlFrameProps {
  html: string;
  fill?: boolean;
  scrollEnabled?: boolean;
  active?: boolean;
  onMessage?: (message: unknown) => void;
  onError?: (error: HostHtmlFrameErrorEvent) => void;
  onLoad?: () => void;
  testID?: string;
}

export interface HostChunkMessage {
  type: "paseo-context:host-chunk";
  nonce: string;
  cid: string;
  id: number;
  index: number;
  total: number;
  part: string;
}

export type EncodedHtmlFrameMessages =
  | { ok: true; frames: unknown[]; frameBytes: number[]; totalBytes: number }
  | { ok: false; error: string };

export function resolveHostHtmlFrame(ui: Record<string, unknown>): ComponentType<any> | null {
  if (!ui || typeof ui !== "object") return null;
  let candidate: unknown;
  try {
    if (!("HtmlFrame" in ui)) return null;
    candidate = ui.HtmlFrame;
  } catch {
    return null;
  }
  if (typeof candidate === "function") return candidate as ComponentType<any>;
  if (typeof candidate === "object" && candidate !== null && "$$typeof" in candidate) {
    return candidate as ComponentType<any>;
  }
  return null;
}

export function isMobileNativePlatform(os: string): boolean {
  return os === "ios" || os === "android";
}

export function utf8ByteLength(text: string): number {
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

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clampSurrogateSlice(text: string, start: number, maxLength: number): number {
  let end = Math.min(start + maxLength, text.length);
  if (
    end > start
    && end < text.length
    && isHighSurrogate(text.charCodeAt(end - 1))
    && isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return end - start;
}

function chunkEnvelopeBytes(
  nonce: string,
  cid: string,
  id: number,
  index: number,
  total: number,
  part: string,
): number {
  const envelope: HostChunkMessage = {
    type: "paseo-context:host-chunk",
    nonce,
    cid,
    id,
    index,
    total,
    part,
  };
  return utf8ByteLength(JSON.stringify(envelope));
}

export function encodeHtmlFrameMessages(
  message: unknown,
  nonce: string,
  nextChunkId: () => string,
): EncodedHtmlFrameMessages {
  let raw: string | undefined;
  try {
    raw = JSON.stringify(message);
  } catch {
    return { ok: false, error: "Response is not JSON-serializable" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Response is not JSON-serializable" };
  }

  const rawBytes = utf8ByteLength(raw);
  if (rawBytes <= HTML_FRAME_SAFE_BYTES) {
    return { ok: true, frames: [message], frameBytes: [rawBytes], totalBytes: rawBytes };
  }

  const record = message && typeof message === "object" ? (message as Record<string, unknown>) : null;
  if (
    !record
    || record.type !== "paseo-context:result"
    || typeof record.id !== "number"
    || !Number.isInteger(record.id)
    || rawBytes > MAX_HOST_SERIALIZED_BYTES
  ) {
    return { ok: false, error: "Response exceeds native bridge limit" };
  }

  const cid = nextChunkId();
  const id = record.id;
  const parts: string[] = [];
  let offset = 0;

  while (offset < raw.length) {
    if (parts.length >= MAX_HOST_CHUNKS) {
      return { ok: false, error: "Response exceeds native bridge limit" };
    }
    const index = parts.length;
    let len = clampSurrogateSlice(raw, offset, Math.min(HOST_CHUNK_MAX_UTF16, raw.length - offset));
    if (len <= 0) {
      return { ok: false, error: "Response exceeds native bridge limit" };
    }
    let part = raw.slice(offset, offset + len);
    if (chunkEnvelopeBytes(nonce, cid, id, index, 99, part) > HTML_FRAME_SAFE_BYTES) {
      let lo = 1;
      let hi = len - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const candidateLen = clampSurrogateSlice(raw, offset, mid);
        if (candidateLen <= 0) {
          lo = mid + 1;
          continue;
        }
        const candidatePart = raw.slice(offset, offset + candidateLen);
        if (chunkEnvelopeBytes(nonce, cid, id, index, 99, candidatePart) <= HTML_FRAME_SAFE_BYTES) {
          best = candidateLen;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best <= 0) {
        return { ok: false, error: "Response exceeds native bridge limit" };
      }
      len = best;
      part = raw.slice(offset, offset + len);
    }
    parts.push(part);
    offset += len;
  }

  const total = parts.length;
  if (total < 1 || total > MAX_HOST_CHUNKS) {
    return { ok: false, error: "Response exceeds native bridge limit" };
  }

  const frames: HostChunkMessage[] = [];
  const frameBytes: number[] = [];
  let totalBytes = 0;
  for (let index = 0; index < total; index++) {
    const frame: HostChunkMessage = {
      type: "paseo-context:host-chunk",
      nonce,
      cid,
      id,
      index,
      total,
      part: parts[index],
    };
    const bytes = utf8ByteLength(JSON.stringify(frame));
    if (bytes >= HTML_FRAME_MAX_BYTES) {
      return { ok: false, error: "Response exceeds native bridge limit" };
    }
    frames.push(frame);
    frameBytes.push(bytes);
    totalBytes += bytes;
  }

  return { ok: true, frames, frameBytes, totalBytes };
}
