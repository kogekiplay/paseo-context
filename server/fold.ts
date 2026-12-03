import { emptyParts, type Agent, type Command, type ContextEvent, type ContextNode, type FileActivity, type Parts, type Request, type Summary, type Tally } from "../shared/contracts";
import { estimateSystemContent, estimateTextTokens } from "../shared/core/estimate";
import { programsOfCommand } from "../shared/core/commands";
import { opsOfCall, opBearingTool, patchFiles, IMAGE_FILE_EXT } from "../shared/core/fileOps";
import type { CodexTurnEvent } from "./codex-turns";
import { SessionFold, type UsageObservation } from "./meter";
import { CollaborationLedger } from "./collaboration";
import { messagesOf, toolKind, type Message } from "./normalize";
import { AntigravityCalls, antigravityBackgroundTask, antigravityMessages, antigravityTaskResult, commandExitCode, type AntigravityStep } from "./antigravity-log";
import { count, detachPreview, detachSlice, parseArgs, record, stringBytes, stringIndexBytes, text, timestamp, type RecordValue } from "./value";
import { unionMs } from "./timing";
import { usageKeys } from "./usage-fields";
import { StatisticsSpans } from "./statistics-spans";
import { createHash, randomUUID } from "node:crypto";
import { goalOf, type WorkflowEvent } from "./workflow";

interface PendingRequest {
  turn: number; boundary: number; seq: number; parts: Parts; start: number; timedStart: number; anchor: number; model: string;
}
interface RetiredRequest extends PendingRequest {
  prompt: string; response: string; spanId?: string; endAt?: number; usageOnly?: true;
}
const retiredRequestBytes = (request: RetiredRequest) => 320 + stringBytes(request.prompt) + stringBytes(request.response)
  + stringBytes(request.model) + stringBytes(request.spanId);
type RequestTiming = Partial<Pick<Request,
  "estimatedModelMs" | "estimatedTtftMs" | "estimatedTtftInvalid" | "estimatedModelStart" | "estimatedModelEnd" | "providerTiming">>;
const nodeHash = (value: string) => createHash("sha256").update(value).digest("hex");
const MAX_RETIRED_REQUESTS = 8;

function elapsedMs(start: number, end: number): number | null {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= start) return null;
  const ms = end - start;
  return Number.isFinite(ms) ? ms : null;
}

export class ContextFold {
  readonly nodes: ContextNode[] = [];
  readonly contentHashes: string[] = [];
  readonly toolResults = new Map<string, ContextNode>();
  readonly requests: Request[] = [];
  readonly events: Array<ContextEvent & { seq: number }> = [];
  readonly files: FileActivity[] = [];
  readonly commands: Command[] = [];
  readonly tools = new Map<string, Tally>();
  readonly skills = new Map<string, Tally>();
  readonly programs = new Map<string, Tally>();
  readonly toolEpochs: Array<{ seq: number; time: number; nodeIds: number[] }> = [];
  readonly meter: SessionFold;
  readonly collaboration: CollaborationLedger;
  readonly statistics = new StatisticsSpans();
  contextTokens: number | null = null;
  contextWindow: number | null = null;
  maxOutput: number | null = null;
  model = "";
  humanInputs = 0;
  images = 0;
  private line = 0;
  private otherTurn = 0;
  private otherTurnIds = new Set<string>();
  private codexModelTurn = 0;
  private active = emptyParts();
  private pending: PendingRequest | null = null;
  // Aliases of a turn share the same retired step.
  private retiredPending = new Map<number, RetiredRequest>();
  private tentativeSnapshots = new Map<string, { turn: number; snapshot: RetiredRequest }>();
  private calls = new Map<string, { node: ContextNode; command?: Command; files: FileActivity[]; skill?: string;
    managed?: { action: string; taskId: string } }>();
  private toolCallCount = 0;
  private antigravityCalls?: AntigravityCalls;
  private requestIds = new Map<string, number>();
  private requestTimedStarts = new Map<string, number>();
  private turnInferredModels = new Map<number, Set<number>>();
  private claudeNodes = new Map<string, Map<string, number>>();
  private boundaryAt = 0;
  private boundaryLine = 0;
  private boundaryFromUser = false;
  private lastAnchor = 0;
  private contextRequest = -1;
  private contextFloorSeq = 0;
  private nodeTurns: number[] = [];
  private background = new Map<string, Command>();
  private lastPrompt = "";
  private modelMs = 0;
  private slot = 2;
  private toolIntervals = new Map<string, { start: number; end: number; kind: "tools" }>();
  private toolDurations = new Map<string, number>();
  private get turn() { return this.provider === "codex" ? this.meter.codexTurns.currentTurn : this.otherTurn; }
  private get acceptsStepBoundary() {
    return this.provider !== "codex" || this.meter.codexTurns.activeOpen || this.turn === 0;
  }
  get revision() { return this.line; }
  get hasToolTiming() { return this.toolDurations.size > 0; }
  requestIndex(id: string) { return this.requestIds.get(id); }
  get residentBytes() {
    // Include index and array overhead and budget two bytes per retained character.
    let bytes = 2048 + stringBytes(this.model) + stringBytes(this.lastPrompt) + stringBytes(this.pending?.model)
      + this.nodeTurns.length * 8 + this.collaboration.residentBytes + this.statistics.residentBytes
      + this.meter.residentBytes + (this.antigravityCalls?.residentBytes ?? 0);
    for (const node of this.nodes) bytes += 240 + stringBytes(node.title) + stringBytes(node.preview)
      + stringBytes(node.callId) + stringBytes(node.tool) + stringBytes(node.source);
    for (const hash of this.contentHashes) bytes += 8 + stringBytes(hash);
    for (const request of this.requests) bytes += 384 + stringBytes(request.id) + stringBytes(request.model)
      + stringBytes(request.prompt) + stringBytes(request.response);
    for (const event of this.events) {
      bytes += 144 + stringBytes(event.title) + stringBytes(event.detail) + stringBytes(event.agent);
      if (event.items) bytes += 32 + event.items.reduce((n, item) => n + 8 + stringBytes(item), 0);
    }
    for (const file of this.files) bytes += 128 + stringBytes(file.path) + stringBytes(file.tool);
    for (const command of this.commands) {
      bytes += 224 + stringBytes(command.command) + stringBytes(command.cwd) + stringBytes(command.tool)
        + stringBytes(command.description) + (command.outputNodes?.length ?? 0) * 8;
      for (const program of command.programs) bytes += 8 + stringBytes(program);
    }
    for (const epoch of this.toolEpochs) bytes += 96 + epoch.nodeIds.length * 8;
    for (const map of [this.tools, this.skills, this.programs]) bytes += stringIndexBytes(map.keys()) + map.size * 64;
    for (const map of [this.requestIds, this.requestTimedStarts, this.toolResults, this.toolDurations, this.background, this.toolIntervals, this.calls]) {
      bytes += stringIndexBytes(map.keys());
    }
    bytes += this.requestTimedStarts.size * 8;
    for (const indices of this.turnInferredModels.values()) bytes += 112 + indices.size * 40;
    for (const pending of this.retiredPending.values()) bytes += retiredRequestBytes(pending);
    bytes += stringIndexBytes(this.tentativeSnapshots.keys());
    for (const { snapshot } of this.tentativeSnapshots.values()) bytes += 40 + retiredRequestBytes(snapshot);
    for (const call of this.calls.values()) bytes += 112 + call.files.length * 8 + stringBytes(call.skill)
      + stringBytes(call.managed?.action) + stringBytes(call.managed?.taskId);
    bytes += this.toolIntervals.size * 64 + stringIndexBytes(this.otherTurnIds) + stringIndexBytes(this.claudeNodes.keys());
    for (const nodes of this.claudeNodes.values()) bytes += 80 + stringIndexBytes(nodes.keys());
    return bytes;
  }

  constructor(readonly provider: string, readonly epoch: string = randomUUID()) {
    this.meter = new SessionFold(provider === "claude" || provider === "antigravity" ? provider : "codex");
    this.collaboration = new CollaborationLedger(provider === "antigravity");
    if (provider === "antigravity") this.antigravityCalls = new AntigravityCalls();
  }
  private tally(map: Map<string, Tally>, name: string, at: number) {
    if (!name) return;
    const t = map.get(name) ?? { name, count: 0, last: 0 };
    t.count++;
    t.last = Math.max(t.last, at);
    map.set(name, t);
  }
  private event(kind: ContextEvent["kind"], at: number, title: string, detail: string, fields?: Omit<WorkflowEvent, "kind" | "title">) {
    const ord = this.events.length;
    this.events.push({ id: ord, ord, seq: this.line * 1_000_000, time: at, kind, title, detail, ...fields });
  }
  private observeModel(model: string, at: number) {
    if (!model) return;
    if (this.provider === "codex") this.codexModelTurn = this.meter.codexTurns.activeOpen ? this.turn : 0;
    if (this.pending && !this.pending.model) this.pending.model = model;
    if (model === this.model) return;
    if (this.model) this.event("model", at, model, `${this.model} → ${model}`);
    this.model = model;
  }
  private trackTurnInferredModel(turn: number, index: number) {
    const indices = this.turnInferredModels.get(turn) ?? new Set<number>();
    indices.add(index);
    this.turnInferredModels.set(turn, indices);
  }
  private untrackTurnInferredModel(turn: number, index: number) {
    const indices = this.turnInferredModels.get(turn);
    if (indices?.delete(index) && indices.size === 0) this.turnInferredModels.delete(turn);
  }
  private syncTurnInferredModels(turn: number) {
    const indices = this.turnInferredModels.get(turn);
    if (turn <= 0 || !indices) return;
    const inferred = this.meter.codexTurns.modelOf(turn);
    // Every tracked request starts with the same model and is refreshed together.
    const first = indices.values().next().value;
    if (first === undefined || this.requests[first].model === inferred) return;
    for (const index of indices) this.requests[index].model = inferred;
  }
  private compact(at: number) {
    for (const n of this.nodes) if (n.gone === undefined && n.category !== "system" && n.category !== "tools") {
      n.gone = this.nodes.length; n.goneSeq = this.line * 1_000_000;
    }
    const keep = { system: this.active.system, tools: this.active.tools };
    this.active = { ...emptyParts(), ...keep };
    this.resetContext();
    this.event("compaction", at, "Context compacted", "Earlier messages were replaced by a summary.");
  }
  private resetContext() {
    this.contextTokens = null;
    this.contextFloorSeq = this.line * 1_000_000;
    this.pending = null;
    this.retiredPending.clear();
    this.tentativeSnapshots.clear();
    this.lastAnchor = this.boundaryLine;
    this.boundaryFromUser = false;
  }
  private startRequest(at: number, allowBoundary = true, turn = this.turn): PendingRequest {
    const anchor = this.boundaryLine > this.lastAnchor ? this.boundaryLine : 0;
    const timedStart = allowBoundary && anchor > 0 && this.boundaryAt > 0 ? this.boundaryAt : 0;
    const scopedModel = this.provider !== "codex" || this.codexModelTurn === turn || (this.codexModelTurn === 0 && turn === 1);
    return { turn, boundary: this.nodes.length, seq: this.line * 1_000_000 + 1, parts: { ...this.active },
      start: timedStart || at, timedStart, anchor, model: scopedModel ? this.model : "" };
  }
  private storeRetiredStep(turn: number, snapshot: RetiredRequest) {
    this.retiredPending.delete(turn);
    this.retiredPending.set(turn, snapshot);
    if (this.retiredPending.size > MAX_RETIRED_REQUESTS) this.retiredPending.delete(this.retiredPending.keys().next().value!);
  }
  private retireCodexStep(turn: number, at: number, keepUserBoundary: boolean, trustedEnd: boolean) {
    const pending = this.pending ?? (!keepUserBoundary && this.boundaryLine > this.lastAnchor
      ? this.startRequest(at, true, turn) : null);
    if (pending) {
      const span = this.statistics.unclaimedCurrent(turn);
      this.storeRetiredStep(turn, { ...pending, turn, spanId: span?.id,
        endAt: trustedEnd && Number.isFinite(at) && at > 0 ? at : undefined,
        prompt: span?.prompt || this.lastPrompt, response: this.responsePreview(pending.boundary, turn) });
    }
    if (!keepUserBoundary) {
      this.lastAnchor = Math.max(this.lastAnchor, this.boundaryLine);
      this.boundaryFromUser = false;
    }
    this.pending = null;
  }
  private add(message: Message, at: number, row: RecordValue, replayed: boolean, metadataOnly: boolean, allowBoundary: boolean, turn = this.turn) {
    if (!message.text && !message.tool && !message.images && !(message.callId
      && (this.antigravityCalls || message.category === "tool" && this.calls.has(message.callId)))) return;
    if (!replayed && this.provider === "timeline" && message.category === "calls"
      && message.callId && this.calls.has(message.callId)) return;
    const preview = detachPreview(message.text, 180);
    if (this.provider === "claude") {
      const key = text(record(row.message).id) || text(row.uuid);
      if (key) {
        const seen = this.claudeNodes.get(key) ?? new Map<string, number>();
        const signature = `${row.apiBlockIndex ?? message.block}:${message.category}:${message.callId ?? ""}`;
        const previous = seen.get(signature);
        if (previous !== undefined) {
          const node = this.nodes[previous], tokens = message.images ? 1024 * message.images : estimateTextTokens(message.text);
          if (node.gone === undefined) this.active[node.category] += tokens - node.tokens;
          node.tokens = tokens; node.preview = preview;
          node.textLength = message.text.length;
          node.line = this.line; node.block = message.block;
          node.error = message.error;
          this.contentHashes[previous] = nodeHash(message.text);
          return;
        }
        seen.set(signature, this.nodes.length);
        this.claudeNodes.set(key, seen);
      }
    }
    if (!replayed && message.category === "user") this.lastPrompt = preview;
    if (!replayed && turn === this.turn && this.acceptsStepBoundary
      && ["assistant", "reasoning", "calls"].includes(message.category) && this.pending === null) {
      this.pending = this.startRequest(at, allowBoundary);
    }
    const collaborationFailed = !replayed && this.collaboration.apply(message, this.nodes.length, at,
      ({ kind, title, ...fields }) => this.event(kind, at, title, "", fields));
    if (collaborationFailed && !message.error) message = { ...message, error: true };
    const imageTokens = 1024 * (message.images ?? 0);
    const tokens = metadataOnly ? 0 : message.category === "system"
      ? estimateSystemContent([{ type: "text", text: message.text }])
      : imageTokens + (this.antigravityCalls || !imageTokens ? estimateTextTokens(message.text) : 0);
    const node: ContextNode = {
      id: this.nodes.length, seq: this.line * 1_000_000 + this.slot++, line: this.line, block: message.block, category: message.category, time: at,
      tokens, title: message.title || message.category, preview,
      textLength: message.text.length,
      ...(message.images ? { images: message.images } : {}),
      ...(message.callId ? { callId: message.callId } : {}), ...(message.tool ? { tool: message.tool, source: this.toolSource(message.tool) } : {}),
      ...(message.error === undefined ? {} : { error: message.error }), ...(replayed ? { replayed: true } : {}),
    };
    let loadedSkill: string | undefined;
    if (message.category === "tool" && message.callId) {
      const call = this.calls.get(message.callId);
      const start = message.toolTimes?.start, end = message.toolTimes?.end;
      const explicit = start !== undefined && end !== undefined && end >= start;
      const paired = !this.antigravityCalls && call && call.node.time > 0 && at >= call.node.time
        && (this.provider !== "timeline" || call.node.line !== this.line);
      const duration = message.durationMs ?? (explicit ? end - start : paired ? at - call.node.time : undefined);
      if (start !== undefined) node.toolStartedAt = start;
      if (end !== undefined && (start === undefined || end >= start)) node.toolEndedAt = end;
      if (!replayed && !message.pending && duration !== undefined) {
        node.toolDurationMs = duration;
        this.toolDurations.set(message.callId, duration);
        if (explicit) this.toolIntervals.set(message.callId, { start, end, kind: "tools" });
        else if (paired) this.toolIntervals.set(message.callId, { start: call.node.time, end: at, kind: "tools" });
      }
      if (call) {
        const manageTask = call.managed;
        const taskId = this.antigravityCalls && call.command && !manageTask ? antigravityBackgroundTask(message.text) : undefined;
        const code = call.command && !manageTask ? commandExitCode(message.text, Boolean(this.antigravityCalls)) : undefined;
        const launch = taskId && code === undefined;
        loadedSkill = call.skill;
        node.tool = call.node.tool;
        node.title = call.node.title;
        node.source = call.node.source;
        if (!replayed && start !== undefined) {
          call.node.toolStartedAt = start;
          call.node.time = start;
          if (call.command && !manageTask) call.command.time = start;
          for (const file of call.files) file.time = start;
          const tally = call.node.tool && this.tools.get(call.node.tool);
          if (tally) tally.last = Math.max(tally.last, start);
          for (const program of call.command?.programs ?? []) {
            const tally = this.programs.get(program)!;
            tally.last = Math.max(tally.last, start);
          }
        }
        if (!replayed && !message.pending) for (const file of call.files) file.error = message.error === true;
        if (!replayed && call.command && (!message.pending || launch)) {
          const c = call.command;
          const managed = manageTask && this.background.get(manageTask.taskId) === c && !message.error
            ? antigravityTaskResult(message.text, manageTask.action, manageTask.taskId) : null;
          if (!manageTask || managed && managed.status !== "running") {
            const head = detachSlice(message.text, 2048);
            const background = !manageTask && end === undefined && (Boolean(launch)
              || !this.antigravityCalls && /Process running with session ID|still running|background job/i.test(head));
            c.exit = managed ? managed.exit : code === undefined ? null : Number(code);
            c.status = managed?.status ?? (background ? "running"
              : message.error || (c.exit !== null && c.exit !== 0) ? "failed" : "completed");
            c.duration = background || manageTask ? null : duration
              ?? (!this.antigravityCalls && c.time > 0 && at >= c.time && (this.provider !== "timeline" || paired) ? at - c.time : null);
            c.outputNode = node.id;
            c.outputNodes ??= [];
            if (!c.outputNodes.includes(node.id)) c.outputNodes.push(node.id);
            const processId = taskId ?? /Process running with session ID\s+([a-zA-Z0-9_-]+)/.exec(head)?.[1];
            if (background && processId) this.background.set(detachSlice(processId), c);
            if (!background) for (const [id, command] of this.background) if (command === c) this.background.delete(id);
          }
        }
      }
    }
    this.nodes.push(node);
    this.contentHashes[node.id] = nodeHash(message.text);
    this.nodeTurns.push(turn);
    this.active[message.category] += tokens;
    if (!replayed) {
      this.images += message.images ?? 0;
      if (message.category === "tool" && message.callId && !message.pending) this.toolResults.set(message.callId, node);
      if (message.category === "calls" && (message.tool || this.antigravityCalls && message.callId)) this.call(node, message, at);
      if (message.category === "inject") this.event("inject", at, message.title, node.preview);
    }
    if (message.category === "tool" && loadedSkill) {
      const captured = /(?:^|\n)name:\s*([^\n]+)/.exec(message.text)?.[1];
      const name = captured === undefined ? loadedSkill : detachSlice(captured.trim());
      node.category = "skill";
      this.active.tool -= tokens;
      this.active.skill += tokens;
      if (!replayed && !message.pending) {
        this.tally(this.skills, name, at);
        this.event("skill", at, name, node.preview);
      }
    }
  }
  private toolSource(name: string) {
    const named = /^mcp__(.+?)__/.exec(name);
    if (named) return `mcp:${named[1]}`;
    const m = /^(?:mcp__|mcp[._])([^_.]+)(?:__|[._])/.exec(name);
    return m ? `mcp:${m[1]}` : name.includes(".") ? name.split(".").slice(0, -1).join(".") : "provider";
  }
  private call(node: ContextNode, message: Message, at: number) {
    const name = message.tool || "", kind = toolKind(name), args = message.args ?? parseArgs(message.text);
    this.toolCallCount++;
    this.tally(this.tools, name, at);
    const files: FileActivity[] = opsOfCall({ seq: node.id, tool: kind, argsRaw: opBearingTool(kind) ? JSON.stringify(args) : undefined, time: at }).map((f) => ({
      id: node.id, time: at, path: f.path, kind: IMAGE_FILE_EXT.test(f.path) ? "image" : f.kind,
      tool: name, added: f.added, removed: f.removed, error: false,
    }));
    if (kind === "patch") {
      const patch = text(args.input) || message.text;
      for (const file of patchFiles(patch)) files.push({ ...file, path: detachSlice(file.path), id: node.id, time: at, kind: "write", tool: name, error: false });
    }
    this.files.push(...files);
    let command: Command | undefined;
    if (kind === "bash" || kind === "pwsh") {
      const cmd = text(args.cmd ?? args.command);
      if (cmd) {
        const description = detachSlice(text(args.description ?? args.toolSummary).trim(), 240);
        const programs = programsOfCommand(cmd, kind).map((program) => detachSlice(program));
        for (const program of programs) this.tally(this.programs, program, at);
        command = { id: node.id, time: at, tool: name, command: detachSlice(cmd, 2000), cwd: text(args.workdir ?? args.cwd),
          ...(description ? { description } : {}),
          programs, status: "running", exit: null, duration: null, outputNode: null };
        this.commands.push(command);
      }
    }
    if (kind === "write_stdin") command = this.background.get(String(args.session_id ?? ""));
    const managed = this.antigravityCalls && name === "manage_task" ? {
      action: detachSlice(text(args.Action ?? args.action).trim().toLowerCase(), 32),
      taskId: detachSlice(text(args.TaskId ?? args.task_id), 160),
    } : undefined;
    if (managed?.action === "status" || managed?.action === "kill") command = this.background.get(managed.taskId);
    const skillPath = files.find((f) => /(?:^|[/\\])SKILL\.md$/i.test(f.path))?.path
      ?? (command && /\b(?:cat|sed|head|bat)\b/.test(command.command) ? command.command.match(/(?:^|\s)([^\s'"]*SKILL\.md)\b/)?.[1] : undefined);
    const skill = skillPath ? skillPath.replace(/[/\\]SKILL\.md$/i, "").split(/[/\\]/).at(-1) : /(?:^|[._])skill$/i.test(name) ? text(args.name) || "skill" : undefined;
    if (message.callId) this.calls.set(message.callId, { node, command, files, managed, skill: skill === undefined ? undefined : detachSlice(skill) });
  }

  private responsePreview(boundary: number, turn?: number) {
    let preview = "", first = true;
    for (let index = boundary; index < this.nodes.length && preview.length < 240; index++) {
      const nodeTurn = this.nodeTurns[index];
      if (turn !== undefined && nodeTurn !== turn && !(turn === 1 && nodeTurn === 0)) continue;
      const node = this.nodes[index];
      if (node.category !== "assistant" && node.category !== "calls") continue;
      preview += (first ? "" : " · ") + node.preview;
      first = false;
    }
    return detachSlice(preview, 240);
  }

  private usageOnlyStep(turn: number): RetiredRequest {
    return { turn, boundary: 0, seq: this.line * 1_000_000 + 1, usageOnly: true,
      parts: emptyParts(), start: 0, timedStart: 0, anchor: 0, model: "", prompt: "", response: "" };
  }

  private updateContextPressure(index: number) {
    const request = this.requests[index];
    const seq = request.seq ?? 0;
    // A reassigned response retains its ledger index but receives a new step sequence.
    if (request.usageSources?.input === "reported" && seq >= this.contextFloorSeq
      && seq >= (this.requests[this.contextRequest]?.seq ?? 0)) {
      this.contextTokens = request.usage.input;
      this.contextRequest = index;
    }
  }

  private request(observation: UsageObservation, at: number, model: string, timing: RequestTiming, allowBoundary: boolean, historical: boolean,
    native?: { start: number; timedStart: number; checkpoint: boolean }, retired?: RetiredRequest,
    codexUsage?: Extract<CodexTurnEvent, { kind: "usage" }>) {
    const { id, usage, sources } = observation;
    const fields = usageKeys.filter((field) => sources[field] !== undefined);
    const previousIndex = this.requestIds.get(id);
    const index = previousIndex ?? this.requests.length;
    const previous = this.requests[index];
    const reassigned = previous && codexUsage?.reassignedFrom !== undefined && previous.turn !== codexUsage.turn;
    if (codexUsage?.reassignedFrom !== undefined) {
      // This also signals explicit confirmation of a response that stays in its original turn.
      const claimed = this.tentativeSnapshots.get(id);
      this.tentativeSnapshots.delete(id);
      if (reassigned && claimed && !this.retiredPending.has(claimed.turn)) this.storeRetiredStep(claimed.turn, claimed.snapshot);
    }
    if (previous && !reassigned) {
      if (model) {
        this.untrackTurnInferredModel(previous.turn, index);
        previous.model = model;
      }
      previous.usage = usage;
      previous.usageFields = fields;
      previous.usageSources = sources;
      if (!previous.usageAt && at > 0) previous.usageAt = at;
      if (timing.estimatedModelMs !== undefined) {
        delete previous.estimatedTtftMs;
        delete previous.estimatedTtftInvalid;
      }
      Object.assign(previous, timing);
      const prevStepStart = this.requestTimedStarts.get(id) ?? 0;
      if (native || this.provider === "claude") {
        if (native && at > 0) previous.usageAt = at;
        previous.response = this.responsePreview(previous.boundary);
        previous.duration = native ? timing.providerTiming?.modelMs ?? previous.duration
          : elapsedMs(prevStepStart, at);
        this.pending = null;
      }
      if (!historical && !native?.checkpoint) this.updateContextPressure(index);
      return;
    }
    if (reassigned) {
      this.untrackTurnInferredModel(previous.turn, index);
      this.statistics.detachRequest(id);
      if (historical) {
        retired = this.usageOnlyStep(codexUsage.turn);
        this.statistics.recordHistoricalUsage(this.line, codexUsage.turn, id);
      }
      model ||= codexUsage.reportedModel || "";
      this.requestTimedStarts.delete(id);
    }
    const pending = retired ?? this.pending ?? this.startRequest(at, allowBoundary);
    const response = retired?.response ?? this.responsePreview(pending.boundary, this.provider === "codex" ? pending.turn : undefined);
    const stepStart = native ? native.timedStart : pending.timedStart;
    const start = retired?.usageOnly ? 0 : native ? native.start || at : stepStart || pending.start || at;
    if (!native && stepStart > 0) this.requestTimedStarts.set(id, stepStart);
    const stepEnd = retired ? retired.endAt : at;
    const duration = native ? timing.providerTiming?.modelMs ?? elapsedMs(native.timedStart, at)
      : stepEnd === undefined ? null : elapsedMs(stepStart, stepEnd);
    const turn = retired?.turn ?? Math.max(1, this.turn);
    const snapshotModel = pending.model;
    const inferredModel = this.provider === "codex" && turn > 0 && !model && !snapshotModel;
    const stepModel = inferredModel ? this.meter.codexTurns.modelOf(turn)
      : this.provider === "codex" ? snapshotModel : native?.checkpoint ? "" : snapshotModel || this.model;
    const usageAt = reassigned && historical ? previous.usageAt ?? at : at;
    const request: Request = { id, index: index + 1, turn, time: start,
      boundary: pending.boundary, seq: pending.seq, parts: pending.parts, usage,
      model: model || stepModel,
      duration, prompt: retired?.prompt ?? this.lastPrompt, response, costUsd: null, usageFields: fields, usageSources: sources,
      ...(retired || usageAt > 0 ? { usageAt } : {}), ...(retired?.usageOnly ? { usageOnly: true } : {}), ...timing };
    if (previous) this.requests[index] = request;
    else this.requests.push(request);
    if (inferredModel) this.trackTurnInferredModel(turn, index);
    this.requestIds.set(id, index);
    if (!historical && !native?.checkpoint) this.updateContextPressure(index);
    if (!retired) {
      this.lastAnchor = Math.max(this.lastAnchor, pending.anchor);
      this.pending = null;
    }
  }
  apply(value: unknown, native?: AntigravityStep, metadataOnly = false) {
    this.line++;
    this.slot = 2;
    const row = record(value), p = record(row.payload);
    const antigravity = this.antigravityCalls;
    const at = native?.at ?? timestamp(row.timestamp ?? row.createdAt ?? row.created_at);
    if (this.provider === "claude" && (row.isSidechain === true || row.isApiErrorMessage === true)) return;
    if (this.provider === "codex" || this.provider === "claude" || antigravity) this.meter.apply(row, this.line, native);
    const codexEvent = this.meter.lastCodexEvent;
    const rowModel = text(p.model);
    const settingsApplied = row.type === "event_msg" && p.type === "thread_settings_applied";
    if (codexEvent) this.syncTurnInferredModels(codexEvent.turn);
    else if (rowModel && settingsApplied && this.provider === "codex") this.syncTurnInferredModels(this.turn);
    if (codexEvent?.kind === "start" && codexEvent.stale) return;
    const codexUsage = codexEvent?.kind === "usage" ? codexEvent : undefined;
    const codexClose = codexEvent?.kind === "close" ? codexEvent : undefined;
    const taskStarted = row.type === "event_msg" && p.type === "task_started";
    const turnStart = row.type === "turn_context" || taskStarted || codexEvent?.kind === "start";
    if (codexEvent?.kind === "start" && codexEvent.opened) {
      if (codexEvent.switched) {
        // Only a user boundary that has not started the old pending step can carry into the new turn.
        const keepUserBoundary = this.boundaryFromUser && this.boundaryLine > (this.pending?.anchor ?? this.lastAnchor);
        if (!keepUserBoundary || this.pending) this.retireCodexStep(codexEvent.previousTurn, at, keepUserBoundary, false);
      } else if (codexEvent.turn > 1) {
        if (this.pending && this.pending.turn !== codexEvent.turn) this.pending = null;
        if (!this.boundaryFromUser) this.lastAnchor = Math.max(this.lastAnchor, this.boundaryLine);
      } else if (this.pending?.turn === 0) {
        this.pending.turn = codexEvent.turn;
      }
    } else if (turnStart && this.provider !== "codex") {
      const turnId = text(p.turn_id) || (row.type === "turn_context" ? `context:${this.line}` : "");
      if (turnId) {
        this.otherTurnIds.add(turnId);
        this.otherTurn = this.otherTurnIds.size;
      }
    }
    if (codexEvent?.kind === "start") {
      const carriedModel = codexEvent.opened ? this.meter.codexTurns.modelOf(codexEvent.turn) : "";
      this.observeModel(rowModel || carriedModel, at);
    }
    if (row.type === "turn_context") {
      if (this.provider !== "codex") this.observeModel(rowModel, at);
      if (p.effort) this.event("mode", at, text(p.effort), "Reasoning effort");
    }
    if (row.type === "event_msg" && p.type === "thread_rolled_back") {
      const n = Math.floor(count(p.num_turns));
      const turns = [...new Set(this.nodes.filter((node) => node.category === "user" && node.gone === undefined).map((node) => this.nodeTurns[node.id]))];
      const removed = new Set(turns.slice(Math.max(0, turns.length - n)));
      if (n > 0) {
        for (const node of this.nodes) if (node.gone === undefined && removed.has(this.nodeTurns[node.id]) && node.category !== "system" && node.category !== "tools") {
          node.gone = this.nodes.length; node.goneSeq = this.line * 1_000_000;
        }
        this.active = emptyParts();
        for (const node of this.nodes) if (node.gone === undefined) this.active[node.category] += node.tokens;
        this.resetContext();
        this.event("prune", at, "Conversation rollback", `${n} turns removed from active context`);
      }
    }
    const checkpoint = !!antigravity && row.type === "CHECKPOINT";
    const checkpointRequest = checkpoint && this.meter.lastUsage ? this.startRequest(at) : null;
    if (checkpointRequest) checkpointRequest.seq = this.line * 1_000_000 - 1;
    const agyUsageAt = native?.type === "PLANNER_RESPONSE" || native?.type === "CHECKPOINT" ? native.usageAt : undefined;
    if (row.type === "compacted" || (row.type === "system" && row.subtype === "compact_boundary")
      || (row.type === "compaction" && row.status === "completed") || checkpoint) this.compact(checkpoint ? agyUsageAt ?? at : at);
    const info = record(p.info);
    const staleContextWindow = this.provider === "codex" && (
      codexEvent?.stale === true || this.meter.lastCodexDuplicate
      || row.type === "event_msg" && p.type === "token_count" && this.meter.codexTurns.historicalTurnAt(at) !== undefined
    );
    if (!staleContextWindow) {
      if (count(info.model_context_window) > 0) this.contextWindow = count(info.model_context_window);
      if (count(p.model_context_window) > 0) this.contextWindow = count(p.model_context_window);
    }
    const providerTiming = this.meter.lastProviderTiming;
    const messages = antigravity ? antigravity.link(row, antigravityMessages(row, metadataOnly), this.line, native)
      : messagesOf(row, this.provider);
    const replayed = row.type === "compacted" && Array.isArray(p.replacement_history);
    const hasUser = !replayed && messages.some((message) => message.category === "user");
    const previousCodexTurn = this.provider === "codex" && row.type === "response_item" && !hasUser
      ? this.meter.codexTurns.historicalTurnAt(at) : undefined;
    if (hasUser) {
      this.humanInputs++;
      if (this.provider !== "codex") this.otherTurn++;
      if (antigravity) this.lastPrompt = "";
    }
    const claudeAssistant = this.provider === "claude" && row.type === "assistant";
    const firstBlock = row.apiBlockIndex === undefined || row.apiBlockIndex === 0;
    const allowBoundary = !claudeAssistant || firstBlock;
    const messageId = claudeAssistant ? text(record(row.message).id) : "";
    if (messageId) {
      const previous = this.requestIds.get(messageId);
      const request = previous === undefined ? null : this.requests[previous];
      this.pending = request ? { turn: request.turn, boundary: request.boundary, seq: request.seq!, parts: request.parts, start: request.time,
        timedStart: this.requestTimedStarts.get(messageId) ?? 0, anchor: 0, model: request.model }
        : this.pending ?? this.startRequest(at, allowBoundary);
    }
    if (row.type === "turn_context" && Array.isArray(p.tools)) {
      for (const id of this.toolEpochs.at(-1)?.nodeIds ?? []) {
        const node = this.nodes[id];
        node.gone = this.nodes.length; node.goneSeq = this.line * 1_000_000;
      }
      this.active.tools = 0;
    }
    const firstNode = this.nodes.length;
    for (const message of messages) {
      const time = message.toolTimes?.end ?? providerTiming?.end ?? (checkpoint ? agyUsageAt : undefined) ?? at;
      this.add(message, time, row, replayed, metadataOnly, allowBoundary, previousCodexTurn);
    }
    if (row.type === "turn_context" && Array.isArray(p.tools)) this.toolEpochs.push({
      seq: this.line * 1_000_000 + 1, time: at,
      nodeIds: this.nodes.slice(firstNode).filter((node) => node.category === "tools").map((node) => node.id),
    });
    const startsUnanchoredCodexStep = this.provider === "codex" && turnStart && at > 0
      && (this.boundaryLine <= this.lastAnchor || this.boundaryAt <= 0);
    if (startsUnanchoredCodexStep || hasUser || !replayed && previousCodexTurn === undefined && this.acceptsStepBoundary
      && this.provider !== "timeline" && messages.some((message) => message.category === "tool")) {
      this.boundaryAt = at;
      this.boundaryLine = this.line;
      this.boundaryFromUser = hasUser;
    }
    const stats = this.meter.stats;
    this.modelMs = stats.modelMs;
    const measured = this.meter.lastTiming;
    const timing: RequestTiming = providerTiming ? { providerTiming } : measured ? { estimatedModelMs: measured.modelMs, estimatedModelStart: measured.start,
      estimatedModelEnd: measured.end, ...(measured.ttftMs === undefined ? {} : { estimatedTtftMs: measured.ttftMs }),
      ...(measured.ttftInvalid === true ? { estimatedTtftInvalid: true } : {}) } : {};
    const observation = this.meter.lastUsage;
    const previousIndex = observation && codexUsage?.isCorrection ? this.requestIds.get(observation.id) : undefined;
    const historicalUsage = codexUsage?.stale === true || codexUsage?.reassignedFrom === undefined
      && previousIndex !== undefined && this.requests[previousIndex].usageOnly === true;
    const agyModel = antigravity ? text(row.model) : "";
    if (agyModel) this.observeModel(agyModel, at);
    if (observation) {
      const recordModel = antigravity ? agyModel : this.provider === "claude" ? text(record(row.message).model) : rowModel;
      if (this.provider === "claude") this.observeModel(recordModel, at);
      if (checkpointRequest) this.pending = checkpointRequest;
      let retired: RetiredRequest | undefined;
      if (codexUsage?.stale && !codexUsage.isCorrection) {
        const { turn } = codexUsage;
        retired = this.retiredPending.get(turn) ?? this.usageOnlyStep(turn);
        this.retiredPending.delete(turn);
        // A newly routed historical modern response without a provider turn ID is provisional.
        if (!retired.usageOnly && row.type === "token_usage_record" && !text(p.turn_id)) {
          this.tentativeSnapshots.set(observation.id, { turn, snapshot: retired });
        }
        this.statistics.recordHistoricalUsage(this.line, turn, observation.id, retired.spanId);
      }
      this.request(observation, antigravity ? agyUsageAt ?? providerTiming?.end ?? timestamp(row.completed_at) : at,
        recordModel, historicalUsage ? {} : timing, allowBoundary, historicalUsage,
        antigravity ? { start: providerTiming?.start ?? at, timedStart: providerTiming?.start ?? 0, checkpoint } : undefined, retired, codexUsage);
    }
    if (settingsApplied) this.observeModel(rowModel, at);
    if (row.type === "goal/change") {
      const data = record(row.data);
      const goal = goalOf(data.operation, record(data.goal).objective);
      if (goal) this.event(goal.kind, at, goal.title, "", { count: goal.count });
    }
    const taskClosed = row.type === "event_msg" && ["task_complete", "task_completed", "turn_aborted"].includes(text(p.type));
    const close = taskClosed
      ? p.type === "turn_aborted" ? "abort" : "complete"
      : row.type === "system" && row.subtype === "turn_duration" ? "complete" : undefined;
    const statisticsAt = messages.reduce((latest, message) => Math.max(latest, message.toolTimes?.end ?? 0),
      Math.max(at, providerTiming?.end ?? 0, agyUsageAt ?? 0));
    if (!historicalUsage && !codexClose?.stale && previousCodexTurn === undefined) this.statistics.observe({ line: this.line, at: statisticsAt,
      turn: this.turn, firstNode,
      nodes: replayed ? [] : this.nodes.slice(firstNode), requestId: observation?.id,
      responseKey: this.provider === "claude" && row.type === "assistant" ? text(record(row.message).id) || undefined : undefined,
      turnStart: turnStart || !!antigravity && hasUser,
      close: close ?? (antigravity && row.type === "ERROR_MESSAGE" ? "interrupt" : undefined) });
    if (codexClose && !codexClose.stale) {
      this.retireCodexStep(codexClose.turn, at, false, true);
    } else if (codexClose?.turn && close === "abort") {
      this.statistics.markHistoricalAbort(codexClose.turn, !(at > 0));
    }
  }
  summary(agent: Agent, source: Summary["source"] = "native"): Summary {
    const s = this.meter.stats, usage = { ...this.meter.usage }, usageSources = { ...this.meter.usageSources };
    const sorted = (map: Map<string, Tally>) => [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const intervals: NonNullable<Summary["intervals"]> = [...this.toolIntervals.values()];
    for (const request of this.requests) {
      const start = request.providerTiming?.start ?? request.estimatedModelStart;
      const end = request.providerTiming?.end ?? request.estimatedModelEnd;
      if (start !== undefined && end !== undefined && end >= start) intervals.push({ start, end, kind: "model" });
    }
    return { agent: { ...agent, model: this.model || agent.model }, source, usage, usageSources,
      turns: this.antigravityCalls ? this.humanInputs || s.turns : s.turns || this.turn || this.humanInputs,
      steps: s.steps || this.requests.length, humanInputs: this.humanInputs,
      toolCalls: this.toolCallCount, images: this.images,
      contextTokens: this.contextTokens, contextWindow: this.contextWindow, maxOutput: this.maxOutput,
      ...(this.contextTokens === null ? {} : { contextSource: "reported" }),
      parts: { ...this.active }, costUsd: null, costComplete: false,
      modelMs: this.modelMs, toolMs: [...this.toolDurations.values()].reduce((n, duration) => n + duration, 0),
      ttftMs: s.ttftMs, timedOutputTokens: s.timedOutputTokens, intervals, wallMs: unionMs(intervals),
      tools: sorted(this.tools), skills: sorted(this.skills), programs: sorted(this.programs), activity: this.activity(),
      notices: [source === "native" ? "native-estimate" : source === "timeline" ? "timeline-limited" : "unavailable",
        ...(!this.nodes.some((n) => n.category === "system") ? ["system-unavailable"] : []),
        ...(!this.nodes.some((n) => n.category === "tools") ? ["schemas-unavailable"] : [])],
    };
  }
  private activity(): Summary["activity"] {
    const days = new Map<number, { time: number; tools: Map<string, Tally>; skills: Map<string, Tally>; programs: Map<string, Tally> }>();
    const add = (kind: "tools" | "skills" | "programs", name: string, at: number) => {
      if (!(at > 0)) return;
      const date = new Date(at); date.setHours(0, 0, 0, 0); const time = date.getTime();
      const day = days.get(time) ?? { time, tools: new Map(), skills: new Map(), programs: new Map() };
      this.tally(day[kind], name, at); days.set(time, day);
    };
    for (const node of this.nodes) if (!node.replayed && node.category === "calls" && node.tool) add("tools", node.tool, node.time);
    for (const event of this.events) if (event.kind === "skill") add("skills", event.title, event.time);
    for (const command of this.commands) for (const program of command.programs) add("programs", program, command.time);
    return [...days.values()].map((day) => ({ time: day.time, tools: [...day.tools.values()], skills: [...day.skills.values()], programs: [...day.programs.values()] }));
  }
}
