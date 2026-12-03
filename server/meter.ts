import { emptyStats, type Stats } from "./meter-stats";
import { emptyUsage, type ProviderTiming, type Usage } from "../shared/contracts";
import type { UsageSource, UsageSources } from "../shared/core/types";
import { cumulativeDelta, requestUsage, sourcesOfUsage, usageBuckets, usageKeys, type NativeUsageProvider } from "./usage-fields";
import { antigravityStepIndex, mergeAntigravityUsage, type AntigravityStep } from "./antigravity-log";
import { CodexTurnRouter, type CodexTurnEvent } from "./codex-turns";
import { count, record, stringBytes, stringIndexBytes, text, timestamp, type RecordValue } from "./value";

export interface UsageObservation {
  id: string;
  usage: Usage;
  sources: UsageSources;
}
type ResponseUsage = UsageObservation & { buckets: Partial<Usage>; turnKey: string };
type AntigravityTiming = { provider: ProviderTiming; rawTtftMs: number | null | undefined };
const rowTime = (row: RecordValue) => timestamp(row.timestamp ?? row.createdAt ?? row.created_at) || NaN;
const MAX_LEGACY_SNAPSHOTS = 512;
const tupleOf = (buckets: Partial<Usage>) => usageKeys.map((key) => buckets[key] ?? null);

function invalidTtft(first: number, modelMs?: number) {
  return !Number.isFinite(first) || first < 0 || (modelMs !== undefined && first >= modelMs);
}

/** Folds complete JSONL lines; content and tool arguments are never retained. */
export class SessionFold {
  readonly stats: Stats;
  readonly usage = emptyUsage();
  readonly usageSources: UsageSources = {};
  readonly codexTurns = new CodexTurnRouter();
  lastCodexEvent: CodexTurnEvent | null = null;
  lastCodexDuplicate = false;
  lastTiming: { start: number; end: number; modelMs: number; ttftMs?: number; ttftInvalid?: boolean } | null = null;
  lastProviderTiming: ProviderTiming | null = null;
  lastUsage: UsageObservation | null = null;
  private turn = "initial";
  private turns = new Map<string, number>();
  private responses = new Map<string, ResponseUsage>();
  private modern = false;
  private lastCumulative: Partial<Usage> | null = null;
  private lastCumulativeAt = 0;
  private lastLegacySignature = "";
  private seenLegacySnapshots = new Set<string>();
  private requestGeneration = 0;
  private boundary = NaN;
  private requestStart: number | null = null;
  private firstOutput: number | null = null;
  private firstKind: "text" | "tool" | null = null;
  private lastUsageAt = NaN;
  private lastModelOutput = NaN;
  private toolsAfterOutput = false;
  private pendingTools = new Map<string, number>();
  private timings = new Map<string, { tokens: number; ms: number }>();
  private chain = new Map<string, { parent: string | null; at: number; attachment: boolean }>();
  private claudeStarts = new Map<string, { start: number; first: number | null }>();
  private claudeTtft = new Set<string>();
  private antigravityResponses = new Map<string, string>();
  private antigravityTiming = new Map<string, AntigravityTiming>();

  get residentBytes() {
    let bytes = 768 + stringBytes(this.turn) + stringBytes(this.lastLegacySignature) + stringIndexBytes(this.seenLegacySnapshots)
      + stringIndexBytes(this.turns.keys()) + this.turns.size * 8 + this.codexTurns.residentBytes + stringIndexBytes(this.claudeTtft);
    for (const map of [this.responses, this.pendingTools, this.timings, this.chain, this.claudeStarts,
      this.antigravityResponses, this.antigravityTiming]) bytes += stringIndexBytes(map.keys());
    for (const { parent } of this.chain.values()) bytes += 80 + stringBytes(parent);
    for (const id of this.antigravityResponses.values()) bytes += stringBytes(id);
    return bytes + this.responses.size * 320 + this.timings.size * 56
      + this.claudeStarts.size * 56 + this.antigravityTiming.size * 144;
  }

  constructor(readonly provider: NativeUsageProvider) {
    this.stats = emptyStats(provider);
  }

  private startCodexTurn(kind: "task_started" | "turn_context", payload: RecordValue, at: number) {
    const priorStart = this.requestStart ?? this.boundary;
    const keepInitialTiming = this.codexTurns.currentTurn === 0 && Number.isFinite(priorStart) && priorStart > 0;
    const event = this.codexTurns.onStart(kind, text(payload.turn_id), text(payload.model), at);
    if (!event.stale && kind === "task_started") this.requestGeneration++;
    // A log may start with valid in-progress output before its first turn_context.
    this.applyCodexStart(event, at, (event.opened && !keepInitialTiming) || kind === "task_started");
  }
  private applyCodexStart(event: Extract<CodexTurnEvent, { kind: "start" }>, at: number, resetTiming = event.opened) {
    this.lastCodexEvent = event;
    if (event.stale) return;
    if (event.opened) this.turn = `turn:${event.turn}`;
    if (resetTiming) {
      this.resetCodexTiming();
      this.boundary = NaN;
      this.lastUsageAt = NaN;
    }
    if (Number.isFinite(at)) this.boundary = at;
  }
  private resetCodexTiming() {
    this.pendingTools.clear();
    this.requestStart = null;
    this.firstOutput = null;
    this.firstKind = null;
    this.lastModelOutput = NaN;
    this.toolsAfterOutput = false;
  }
  private timed(id: string, output: number, end: number) {
    const usageAt = end;
    const start = this.requestStart ?? this.boundary;
    // Older Codex can flush usage after waiting for tools. Its last model
    // output is the conservative response endpoint (CC Switch's boundary rule).
    if (this.toolsAfterOutput) end = this.lastModelOutput;
    const ms = end - start;
    if (Number.isFinite(ms) && ms >= 100 && ms <= 3_600_000 && output > 0) {
      this.updateTiming(id, ms, output);
      this.lastTiming = { start, end, modelMs: ms };
      if (this.firstKind === "text" && this.firstOutput !== null) {
        const first = this.firstOutput - start;
        if (invalidTtft(first, ms)) this.lastTiming.ttftInvalid = true;
        else {
          this.stats.ttftMs += first;
          this.stats.ttftSteps++;
          this.lastTiming.ttftMs = first;
        }
      }
    }
    // When a flush follows a tool result, that result remains the next
    // observable inference boundary even if the flush was recorded later.
    if (!this.toolsAfterOutput || !Number.isFinite(this.boundary)) {
      this.boundary = Math.max(usageAt, Number.isFinite(this.boundary) ? this.boundary : usageAt);
    }
    this.lastUsageAt = usageAt;
    this.requestStart = null;
    this.firstOutput = null;
    this.firstKind = null;
    this.lastModelOutput = NaN;
    this.toolsAfterOutput = false;
  }
  private updateTiming(id: string, ms: number, output: number) {
    const prior = this.timings.get(id);
    this.stats.modelMs += ms - (prior?.ms ?? 0);
    this.stats.timedOutputTokens += output - (prior?.tokens ?? 0);
    this.timings.set(id, { tokens: output, ms });
  }

  private recordUsage(id: string, patch: Partial<Usage>, source: UsageSource, turnOverride?: string) {
    const previous = this.responses.get(id);
    const buckets = { ...previous?.buckets, ...patch };
    const sources = { ...previous?.sources, ...sourcesOfUsage(patch, source) };
    const usage = requestUsage(buckets, this.provider);
    const turnKey = turnOverride ?? previous?.turnKey ?? this.turn;
    this.responses.set(id, { id, buckets, usage, sources, turnKey });
    this.lastUsage = { id, usage, sources };
    for (const key of usageKeys) {
      this.usage[key] += usage[key] - (previous?.usage[key] ?? 0);
      const lane = sources[key], prior = this.usageSources[key];
      if (lane) this.usageSources[key] = prior && prior !== lane ? "mixed" : lane;
    }
    this.stats.inputTokens = this.usage.input;
    this.stats.cachedTokens = this.usage.cacheRead;
    this.stats.cacheWriteTokens = this.usage.cacheWrite;
    this.stats.outputTokens = this.usage.output;
    this.stats.steps = this.responses.size;
    if (previous?.turnKey !== turnKey) {
      if (previous) {
        const remaining = (this.turns.get(previous.turnKey) ?? 0) - 1;
        if (remaining > 0) this.turns.set(previous.turnKey, remaining);
        else this.turns.delete(previous.turnKey);
      }
      this.turns.set(turnKey, (this.turns.get(turnKey) ?? 0) + 1);
      this.stats.turns = this.turns.size;
    }
    return usage;
  }

  apply(value: unknown, line: number, native?: AntigravityStep) {
    this.lastCodexEvent = null;
    this.lastCodexDuplicate = false;
    this.lastTiming = null;
    this.lastProviderTiming = null;
    this.lastUsage = null;
    const row = record(value);
    if (this.provider === "codex") this.codex(row, line);
    else if (this.provider === "claude") this.claudeRow(row, line);
    else this.antigravityRow(row, line, native);
  }

  private codexUsage(event: Extract<CodexTurnEvent, { kind: "usage" }>, id: string, rawTurn: string, buckets: Partial<Usage>, source: UsageSource, at: number) {
    this.lastCodexEvent = event;
    const key = event.turn > 0 ? `turn:${event.turn}` : event.isCorrection ? undefined : `unattributed:${rawTurn || id}`;
    const usage = this.recordUsage(id, buckets, source, key);
    if (event.isCorrection) {
      const timing = this.timings.get(id);
      if (timing && timing.tokens !== usage.output) this.updateTiming(id, timing.ms, usage.output);
      else if (!timing && !event.stale && event.reassignedFrom !== undefined) this.timed(id, usage.output, at);
    } else if (!event.stale) {
      this.timed(id, usage.output, at);
    }
  }

  private legacyCodexUsage(p: RecordValue, at: number, line: number) {
    const info = record(p.info);
    if (!info.total_token_usage && !info.last_token_usage) return;
    const exact = usageBuckets(info.last_token_usage, "codex");
    const cumulative = usageBuckets(info.total_token_usage, "codex");
    const snapshot = [tupleOf(cumulative), tupleOf(exact)];
    const hasTimestamp = Number.isFinite(at) && at > 0;
    const recordKey = hasTimestamp ? JSON.stringify([at, ...snapshot]) : "";
    if (recordKey && this.seenLegacySnapshots.has(recordKey)) {
      this.lastCodexDuplicate = true;
      return;
    }
    if (this.codexTurns.historicalTurnAt(at) === undefined) {
      const targetTurn = this.codexTurns.activeOpen ? this.codexTurns.currentTurn : this.codexTurns.nextTurnNumber;
      const signature = JSON.stringify([targetTurn, this.requestGeneration, ...snapshot]);
      if (signature === this.lastLegacySignature) {
        this.lastCodexDuplicate = true;
        return;
      }
      this.lastLegacySignature = signature;
    }
    const hasExact = Object.keys(exact).length > 0;
    // An older total can already be covered by a newer snapshot. Exact usage
    // still belongs to its own response, even when its total is out of order.
    const lowerCumulative = (["input", "output"] as const).some((key) => {
      const value = cumulative[key], baseline = this.lastCumulative?.[key];
      return value !== undefined && baseline !== undefined && value < baseline;
    });
    const olderTotal = hasTimestamp ? this.lastCumulativeAt > 0 && at < this.lastCumulativeAt : lowerCumulative;
    const buckets = hasExact ? exact : olderTotal ? {} : cumulativeDelta(cumulative, this.lastCumulative);
    if (!olderTotal && Object.keys(cumulative).length > 0) {
      this.lastCumulative = cumulative;
      if (hasTimestamp) this.lastCumulativeAt = at;
    }
    if (Object.keys(buckets).length === 0) return;
    if (!hasExact && this.requestStart === null && !Object.values(buckets).some((value) => value > 0)) return;
    if (recordKey) {
      this.seenLegacySnapshots.add(recordKey);
      if (this.seenLegacySnapshots.size > MAX_LEGACY_SNAPSHOTS) this.seenLegacySnapshots.delete(this.seenLegacySnapshots.values().next().value!);
    }
    const id = `legacy:${line}`;
    const event = this.codexTurns.onLegacyUsage(id, at, text(p.model));
    this.codexUsage(event, id, "", buckets, hasExact ? "reported" : "cumulative", at);
  }

  private antigravityRow(row: RecordValue, line: number, native?: AntigravityStep) {
    const index = antigravityStepIndex(row.step_index) ?? `line:${line}`;
    if (row.type === "USER_INPUT") {
      if (!row.source || row.source === "USER_EXPLICIT") this.turn = `agy:${index}`;
      return;
    }
    if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") return;
    const facts = native?.type === "PLANNER_RESPONSE" || native?.type === "CHECKPOINT" ? native : undefined;
    const buckets = mergeAntigravityUsage(usageBuckets(row, "antigravity"), facts?.usage);
    if (row.type === "CHECKPOINT" && !Object.keys(buckets).length) return;
    const responseId = facts?.responseId || text(row.response_id);
    const stepId = `agy:${index}`;
    const id = responseId ? this.antigravityResponses.get(responseId) ?? stepId : stepId;
    if (responseId) this.antigravityResponses.set(responseId, id);
    const usage = this.recordUsage(id, buckets, "reported");
    const prior = this.antigravityTiming.get(id), timing = facts?.timing;
    if (!timing && !prior) return;
    const modelMs = timing?.modelMs ?? prior?.provider.modelMs;
    const start = timing?.start ?? prior?.provider.start;
    const end = timing?.end ?? (start !== undefined && timing?.modelMs !== undefined ? start + timing.modelMs : prior?.provider.end);
    // Retain the original observation so usage-only updates keep its validity.
    const first = timing?.ttftInvalid === true ? null : timing?.ttftMs ?? prior?.rawTtftMs;
    const ttftInvalid = first === null || (first !== undefined && invalidTtft(first, modelMs));
    const ttftMs = ttftInvalid ? undefined : first ?? undefined;
    if (modelMs !== undefined) this.updateTiming(id, modelMs, usage.output);
    const previousTtft = prior?.provider.ttftMs;
    this.stats.ttftMs += (ttftMs ?? 0) - (previousTtft ?? 0);
    this.stats.ttftSteps += Number(ttftMs !== undefined) - Number(previousTtft !== undefined);
    this.lastProviderTiming = { start, end, modelMs, ttftMs, ...(ttftInvalid ? { ttftInvalid: true } : {}) };
    this.antigravityTiming.set(id, { provider: this.lastProviderTiming, rawTtftMs: first });
  }
  private codex(row: RecordValue, line: number) {
    const p = record(row.payload),
      at = rowTime(row);
    const hasOpenOrInitialTurn = this.codexTurns.activeOpen || this.codexTurns.currentTurn === 0;
    if (row.type === "event_msg") {
      if (p.type === "task_started") {
        this.startCodexTurn("task_started", p, at);
      }
      if (p.type === "thread_settings_applied") this.codexTurns.observeAppliedModel(text(p.model));
      if (p.type === "task_complete" || p.type === "task_completed" || p.type === "turn_aborted") {
        const event = this.lastCodexEvent = this.codexTurns.onClose(text(p.turn_id), at);
        if (!event.stale) {
          this.boundary = NaN;
          this.resetCodexTiming();
          this.lastUsageAt = NaN;
        }
      }
      if (p.type === "item_completed" && hasOpenOrInitialTurn && this.codexTurns.historicalTurnAt(at) === undefined) {
        this.codexTurns.markActivity();
        const item = record(p.item);
        if (
          (item.type === "Reasoning" || item.type === "AgentMessage") &&
          typeof p.started_at_ms === "number" &&
          Number.isFinite(p.started_at_ms)
        ) {
          if (this.requestStart === null) this.requestGeneration++;
          this.requestStart ??= this.boundary;
          this.firstKind ??= "text";
          this.firstOutput = Math.min(this.firstOutput ?? p.started_at_ms, p.started_at_ms);
        }
      }
      if (p.type === "token_count" && !this.modern) this.legacyCodexUsage(p, at, line);
    }
    if (row.type === "turn_context") this.startCodexTurn("turn_context", p, at);
    if (row.type === "token_usage_record") {
      const id = text(p.response_id) || String(row.ordinal ?? row.timestamp ?? line);
      const rawTurn = text(p.turn_id);
      this.modern = true;
      const event = this.codexTurns.onUsage(id, rawTurn, text(p.model), at);
      this.codexUsage(event, id, rawTurn, usageBuckets(p.usage, "codex"), "reported", at);
    }
    if (row.type === "response_item") {
      if (p.type === "message" && p.role === "user") {
        const start = this.codexTurns.onUser(at);
        if (start) {
          if (start.opened) this.requestGeneration++;
          this.applyCodexStart(start, at);
          if (start.stale) return;
        }
      } else if (!hasOpenOrInitialTurn || this.codexTurns.historicalTurnAt(at) !== undefined) return;
      const output =
        p.type === "reasoning" ||
        (p.type === "message" && p.role === "assistant") ||
        p.type === "function_call" ||
        p.type === "custom_tool_call";
      if (output) this.codexTurns.markActivity();
      if (
        output &&
        !(this.requestStart === null && at - this.lastUsageAt >= 0 && at - this.lastUsageAt <= 100)
      ) {
        if (this.requestStart === null) this.requestGeneration++;
        this.requestStart ??= this.boundary;
        this.firstKind ??=
          p.type === "function_call" || p.type === "custom_tool_call" ? "tool" : "text";
        this.lastModelOutput = at;
        this.toolsAfterOutput = false;
      }
      if (p.type === "message" && p.role !== "assistant" && Number.isFinite(at)) this.boundary = at;
      if (
        (p.type === "function_call" || p.type === "custom_tool_call") &&
        typeof p.call_id === "string"
      ) {
        this.pendingTools.set(p.call_id, at);
      }
      if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        if (Number.isFinite(this.lastModelOutput)) this.toolsAfterOutput = true;
        if (typeof p.call_id === "string") this.finishTool(p.call_id, at);
        // A parallel batch resumes inference after its last result, not its first.
        if (this.pendingTools.size === 0) this.boundary = at;
      }
    }
  }

  private finishTool(id: string, end: number) {
    const start = this.pendingTools.get(id);
    if (start !== undefined && Number.isFinite(end - start))
      this.stats.toolMs += Math.max(0, end - start);
    this.pendingTools.delete(id);
  }

  private claudeRow(row: RecordValue, line: number) {
    if (row.isSidechain === true || row.isApiErrorMessage === true) return;
    const msg = record(row.message),
      at = rowTime(row);
    if (typeof row.uuid === "string")
      this.chain.set(row.uuid, {
        parent: typeof row.parentUuid === "string" ? row.parentUuid : null,
        at,
        attachment: row.type === "attachment",
      });
    const content = Array.isArray(msg.content) ? msg.content.map(record) : [];
    if (row.type === "user") {
      for (const block of content) {
        if (block.type === "tool_result" && typeof block.tool_use_id === "string")
          this.finishTool(block.tool_use_id, at);
      }
      if (!content.some((c) => c.type === "tool_result") && row.isMeta !== true) {
        this.turn = typeof row.uuid === "string" ? row.uuid : String(row.timestamp);
      }
      this.boundary = at;
    }
    if (row.type !== "assistant") return;
    for (const block of content) {
      if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        !this.pendingTools.has(block.id)
      )
        this.pendingTools.set(block.id, at);
    }
    const id = text(msg.id) || String(line);
    let timing = this.claudeStarts.get(id);
    if (!timing) {
      let parent = typeof row.parentUuid === "string" ? row.parentUuid : null;
      let start = this.boundary;
      for (let hop = 0; parent && hop < 32; hop++) {
        const node = this.chain.get(parent);
        if (!node) break;
        if (!node.attachment) {
          start = node.at;
          break;
        }
        parent = node.parent;
      }
      const firstBlock = row.apiBlockIndex === undefined || row.apiBlockIndex === 0;
      if (!firstBlock) start = NaN;
      const duration = count(row.thinkingDurationMs);
      const first =
        firstBlock && content[0]?.type === "thinking" && duration > 0 ? at - duration : null;
      timing = { start, first };
      this.claudeStarts.set(id, timing);
    }
    if (!msg.usage) return;
    const usage = this.recordUsage(id, usageBuckets(msg.usage, "claude"), "reported");
    const ms = at - timing.start;
    if (Number.isFinite(ms) && ms >= 100 && ms <= 3_600_000) {
      this.updateTiming(id, ms, usage.output);
      this.lastTiming = { start: timing.start, end: at, modelMs: ms };
    }
    if (this.lastTiming === null || timing.first === null) return;
    const first = timing.first - timing.start;
    if (invalidTtft(first, ms)) {
      this.lastTiming.ttftInvalid = true;
      return;
    }
    this.lastTiming.ttftMs = first;
    if (typeof msg.stop_reason === "string" && !this.claudeTtft.has(id)) {
      this.claudeTtft.add(id);
      this.stats.ttftMs += first;
      this.stats.ttftSteps++;
    }
  }
}
