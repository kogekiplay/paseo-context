import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Sqlite from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { AntigravityDatabase } from "../server/antigravity-db";
import { ContextFold } from "../server/fold";
import { Pricing } from "../server/pricing";
import { agentOf, ContextService } from "../server/service";
import { SettingsPreview } from "../server/settings-preview";
import { statisticsOf } from "../server/statistics";
import { UiRoutes } from "../server/ui-routes";
import { upstreamOf } from "../server/upstream";
import { stringBytes } from "../server/value";
import { previewAgentId } from "../shared/bridge";
import { commandSchema, emptyParts, emptyUsage, preferenceSchema, requestSchema, type ProviderTiming, type Request } from "../shared/contracts";
import { assemble, systemAt } from "../shared/core/assemble";
import { daysBackOf, startOfRecentRange } from "../shared/core/days";
import { estimateSystemContent } from "../shared/core/estimate";
import { incrementOf } from "../shared/core/increment";
import { aggregateTotals } from "../shared/core/stats-aggregate";
import { plausibleTpsOf, TPS_PLAUSIBLE_MAX } from "../shared/core/tps";
import type { ContextTimeline, OverviewDaysValue, RecentFacts } from "../shared/core/types";
import { reportedUsageOf } from "../shared/usage";

const raw = { id: "v090-fixture", title: "Fixture", provider: "codex", status: "idle", labels: {}, cwd: "/demo" } as PaseoAgent;
const agent = agentOf(raw);
const route = (name: string) => `api/paseo-context/${name}`;
type RpcResult<T> = Promise<{ ok: true; value: T }>;
type Facts = { rev: number; live: boolean; parts: { recent: RecentFacts } };

class OfflinePricing extends Pricing { override async refresh() {} }

function routesFor(fold: ContextFold, onList = () => {}) {
  const entries = [{ agent: raw }];
  const paseo = { agents: {
    list: async () => { onList(); return { entries, pageInfo: { hasMore: false } }; },
    ref: () => ({ refresh: async () => entries[0] }),
  } } as unknown as PaseoApi;
  const service = new ContextService({
    locate: async () => null, read: async () => ({ entry: { fold } }), content: async () => "", clear() {},
  }, new OfflinePricing());
  const routes = new UiRoutes(service);
  return {
    service,
    read: <T>(name: string, body: object) => routes.rpc(route(name), { agentId: raw.id, ...body }, paseo) as RpcResult<T>,
    readHistory: (throughSeq: number, seqs?: unknown[]) => routes.rpc("history.page", { address: { sessionId: raw.id }, throughSeq, seqs }, paseo),
    clear: () => { routes.clear(); service.clear(); },
  };
}

function add(fold: ContextFold, type: string, payload: object, at = (fold.revision + 1) * 1000) {
  fold.apply({ type, payload, timestamp: at });
}

function usage(fold: ContextFold, id: string, at?: number, output = 10, turnId?: string) {
  add(fold, "token_usage_record", { response_id: id, ...(turnId ? { turn_id: turnId } : {}),
    usage: { input_tokens: 100, output_tokens: output } }, at);
}

function project(fold: ContextFold, requests = fold.requests) {
  const owner = { ...agent, provider: fold.provider };
  return upstreamOf({ agent: owner, fold, summary: fold.summary(owner), requests, revision: fold.revision });
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test("accepts finite throughput in (0, 1000]", () => {
  expect(TPS_PLAUSIBLE_MAX).toBe(1000);
  for (const value of [0, -1, NaN, Infinity, -Infinity, 1000.01, "42", undefined]) {
    expect(plausibleTpsOf(value)).toBeNull();
  }
  expect(plausibleTpsOf(42.5)).toBe(42.5);
  expect(plausibleTpsOf(TPS_PLAUSIBLE_MAX)).toBe(1000);
});

test("estimates trimmed text blocks with separators and skips empty or unserializable blocks", () => {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  const paragraph = { type: "text", text: " \t abcd \n" };
  const blank = { type: "text", text: " \t\n" };
  expect(estimateSystemContent([paragraph])).toBe(5);
  expect(estimateSystemContent([paragraph, blank, undefined, circular, paragraph])).toBe(7);
  expect(estimateSystemContent([blank, undefined, circular])).toBe(0);
  expect(estimateSystemContent([])).toBe(0);
  expect(estimateSystemContent(null)).toBe(0);
  expect(estimateSystemContent([42, paragraph])).toBe(6);
});

test("assembles all surviving system prompts and reports each addition in the increment", () => {
  const fold = new ContextFold("codex");
  add(fold, "session_meta", { base_instructions: "  abcd  " });
  usage(fold, "before");
  add(fold, "session_meta", { base_instructions: { text: "abcdefgh" } });
  add(fold, "session_meta", { base_instructions: " \t\n" });
  add(fold, "compacted", { message: "Conversation summary" });
  usage(fold, "after");
  const { head, headers } = project(fold);
  const [first, second, blank] = head.systems!;
  expect(head.systems!.map(({ tokens }) => tokens)).toEqual([5, 6, 0]);
  expect(head.current.system).toBe(11);
  expect(head.requests.map(({ system }) => system)).toEqual([5, 11]);
  const previous = assemble(head, headers, head.requests[0].seq);
  const current = assemble(head, headers, head.requests[1].seq);
  expect(previous).toMatchObject({ systems: [first], system: first });
  expect(current).toMatchObject({ systems: [first, second], system: { ...second, tokens: 11 } });
  expect(incrementOf(current, previous)).toMatchObject({
    system: second, tokenUp: { system: 6 }, tokens: { system: 6 }, counts: { system: 1 },
  });
  expect(incrementOf(current, null)).toMatchObject({
    system: { ...second, tokens: 11 }, counts: { system: 2 }, tokens: { system: 11 },
  });
  expect(systemAt(head, null, null)).toEqual({ ...second, tokens: 11, seqs: [first.seq, second.seq] });
  expect(systemAt(head, null, second.seq)).toEqual({ ...first, seqs: [first.seq] });
  expect(systemAt({ systems: [blank] }, null, null)).toBeNull();
});

test("system increments distinguish updates and removals from additions and support legacy views", () => {
  const first = { seq: 1, time: 1000, tokens: 5 };
  const second = { seq: 2, time: 2000, tokens: 6 };
  const third = { seq: 3, time: 3000, tokens: 3 };
  const surface = { nodes: [], archive: [] };
  const previous = assemble({ ...surface, systems: [third, second, first] }, null, null);
  const current = assemble({ ...surface, systems: [{ ...second, tokens: 8 }] }, null, null);
  expect(previous.systems).toEqual([first, second, third]);
  expect(incrementOf(current, previous)).toMatchObject({
    system: null, counts: { system: 0 }, removed: { system: 2 },
    tokenUp: { system: 2 }, tokenDown: { system: 8 },
  });
  const legacy = { ...previous, systems: undefined };
  expect(incrementOf(current, legacy)).toMatchObject({
    system: null, counts: { system: 0 }, removed: { system: 0 }, tokenDown: { system: 6 },
  });
  const header = { seq: 1, time: 1000, tools: [], systemTokens: 5 };
  expect(assemble(surface, { headers: [header] }, 2)).toMatchObject({ system: first, systems: [first] });
});

test("system history reads exactly the members selected by full, historical, and incremental views", async () => {
  const fold = new ContextFold("codex");
  const texts = [" \t abcd \n", " \t ", "abcdefgh"];
  add(fold, "session_meta", { base_instructions: texts[0] });
  usage(fold, "base");
  add(fold, "session_meta", { base_instructions: texts[1] });
  add(fold, "session_meta", { base_instructions: texts[2] });
  usage(fold, "before-removal");
  add(fold, "compacted", { message: "Summary" });
  usage(fold, "after-removal");
  const [first, blank, second] = fold.nodes;
  first.gone = fold.nodes.length;
  first.goneSeq = fold.requests[2].seq;
  const { head, headers } = project(fold);
  const base = assemble(head, headers, head.requests[0].seq);
  const before = assemble(head, headers, head.requests[1].seq);
  const after = assemble(head, headers, head.requests[2].seq);
  const live = assemble(head, headers, null);
  const added = incrementOf(before, base);
  expect(head.systems?.[0]).toMatchObject({ gone: head.requests[2].seq });
  expect(before.system).toMatchObject({ tokens: 11, seqs: [first.seq, second.seq] });
  expect(after.system).toMatchObject({ tokens: 6, seqs: [second.seq] });
  expect(live.system).toEqual(after.system);
  expect(added.system).toMatchObject({ tokens: 6, seqs: [second.seq] });

  const fixture = routesFor(fold);
  const contents = vi.spyOn(fixture.service, "contents")
    .mockImplementation(async (_data, ids) => new Map(ids.map((id) => [id, texts[id]])));
  const read = (seqs?: unknown[], throughSeq = second.seq!) => fixture.readHistory(throughSeq, seqs);
  const result = (text: string, seq = second.seq!) => ({ records: [
    { event: { type: "system/message", seq, data: { message: { content: [{ type: "text", text }] } } } },
  ] });
  try {
    await expect(read(before.system?.seqs)).resolves.toEqual(result("abcd\n\nabcdefgh"));
    expect(contents).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fold }), [first.id, second.id]);
    await expect(read(after.system?.seqs)).resolves.toEqual(result("abcdefgh"));
    await expect(read(added.system?.seqs)).resolves.toEqual(result("abcdefgh"));
    await expect(read()).resolves.toEqual(result("abcdefgh"));
    await expect(read([second.seq, 0, 0.5, Infinity, blank.seq, first.seq, second.seq], 42)).resolves.toEqual(result("abcd\n\nabcdefgh", 42));
    expect(contents).toHaveBeenLastCalledWith(expect.objectContaining({ fold }), [first.id, blank.id, second.id]);
    const reads = contents.mock.calls.length;
    await expect(read([])).resolves.toEqual({ records: [] });
    await expect(read([fold.nodes[3].seq, Infinity, 0, -1, "42"])).resolves.toEqual({ records: [] });
    await expect(read([...Array.from({ length: 512 }, (_, index) => index + 1), second.seq])).resolves.toMatchObject({ records: [
      { event: { type: "system/message", data: { truncated: true, requested: 513, returned: 0 } } },
    ] });
    expect(contents).toHaveBeenCalledTimes(reads);
  } finally { fixture.clear(); }
});

test("system history reports truncation after counting all unique valid member sequences", async () => {
  const fold = new ContextFold("codex");
  for (let index = 0; index < 513; index++) add(fold, "session_meta", { base_instructions: `System ${index}` });
  const seqs = fold.nodes.map((node) => node.seq!);
  const fixture = routesFor(fold);
  const contents = vi.spyOn(fixture.service, "contents")
    .mockImplementation(async (_data, ids) => new Map(ids.map((id) => [id, fold.nodes[id].preview])));
  try {
    const throughSeq = seqs[512];
    await expect(fixture.readHistory(throughSeq, [...seqs, seqs[0], 0, 0.5, Infinity])).resolves.toEqual({ records: [
      { event: { type: "system/message", seq: throughSeq, data: { truncated: true, requested: 513, returned: 512,
        message: { content: [{ type: "text", text: fold.nodes.slice(0, 512).map((node) => node.preview).join("\n\n") }] } } } },
    ] });
    expect(contents).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fold }), fold.nodes.slice(0, 512).map((node) => node.id));
    const exact = await fixture.readHistory(throughSeq, [...seqs.slice(0, 512), seqs[0]]) as {
      records: Array<{ event: { data: Record<string, unknown> } }>;
    };
    expect(exact.records[0].event.data).not.toHaveProperty("truncated");
  } finally { fixture.clear(); }
});

test.each([
  { range: "today", back: 0, year: 2026, month: 0, day: 3 },
  { range: "7d", back: 6, year: 2025, month: 11, day: 28 },
  { range: "30d", back: 29, year: 2025, month: 11, day: 5 },
] as const)("$range starts at the corresponding local midnight", ({ range, back, year, month, day }) => {
  const now = new Date(2026, 0, 3, 19, 45).getTime();
  expect(daysBackOf(range)).toBe(back);
  expect(startOfRecentRange(range, now)).toBe(new Date(year, month, day).getTime());
});

function requestWith(overrides: Partial<Request>): Request {
  return {
    id: "step", index: 1, turn: 1, time: 1000, boundary: 0, parts: emptyParts(), model: "fixture",
    usage: { ...emptyUsage(), output: 800 }, duration: null, prompt: "", response: "", costUsd: null, ...overrides,
  };
}

test.each<{ name: string; request: Partial<Request>; expected: number | null }>([
  { name: "provider timing takes priority", request: { providerTiming: { modelMs: 2000 }, estimatedModelMs: 800, duration: 500 }, expected: 400 },
  { name: "deducts provider TTFT", request: { providerTiming: { modelMs: 2000, ttftMs: 400 } }, expected: 500 },
  { name: "deducts estimated TTFT when provider model time is absent", request: { providerTiming: { ttftMs: 0 }, estimatedModelMs: 1600, estimatedTtftMs: 800 }, expected: 1000 },
  { name: "falls back to recorded request duration when both model times are absent", request: { duration: 4000 }, expected: 200 },
  { name: "does not bypass zero provider model time", request: { providerTiming: { modelMs: 0 }, estimatedModelMs: 1600, duration: 4000 }, expected: null },
  { name: "does not bypass zero estimated model time", request: { estimatedModelMs: 0, duration: 4000 }, expected: null },
  { name: "does not bypass nonfinite provider model time", request: { providerTiming: { modelMs: Infinity }, estimatedModelMs: 1600, duration: 4000 }, expected: null },
  { name: "does not bypass nonfinite estimated model time", request: { estimatedModelMs: NaN, duration: 4000 }, expected: null },
  { name: "does not bypass flagged estimated TTFT when only step timing is present", request: { estimatedTtftInvalid: true, duration: 4000 }, expected: null },
  { name: "omits throughput above the plausibility limit", request: { providerTiming: { modelMs: 100 }, duration: 4000 }, expected: null },
  { name: "omits throughput when timing is missing", request: {}, expected: null },
  { name: "omits throughput when duration is zero", request: { duration: 0 }, expected: null },
  { name: "omits throughput for unobserved output", request: { usageSources: { input: "reported" }, duration: 1000 }, expected: null },
  { name: "omits throughput for zero output", request: { usage: emptyUsage(), duration: 1000 }, expected: null },
])("$name", ({ request, expected }) => {
  const { head } = project(new ContextFold("codex"), [requestWith(request)]);
  if (expected === null) expect(head.requests[0]).not.toHaveProperty("tps");
  else expect(head.requests[0].tps).toBe(expected);
});

test.each([-1, 2000, 3000, NaN, Infinity])("rejects invalid TTFT %s without falling back to other timing", (ttftMs) => {
  const fold = new ContextFold("codex");
  const { head } = project(fold, [
    requestWith({ providerTiming: { modelMs: 2000, ttftMs }, estimatedModelMs: 1000, duration: 4000 }),
    requestWith({ estimatedModelMs: 2000, estimatedTtftMs: ttftMs, duration: 4000 }),
  ]);
  for (const step of head.requests) expect(step).not.toHaveProperty("tps");
});

test("a Codex assistant row with no start timestamp cannot produce duration or throughput", () => {
  const fold = new ContextFold("codex");
  fold.apply({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ text: "Answer" }] } });
  const at = new Date(2026, 11, 2, 12).getTime();
  usage(fold, "late-usage", at);
  expect(fold.requests[0]).toMatchObject({ duration: null, time: at, usageAt: at });
  const step = project(fold).head.requests[0];
  expect(step).toMatchObject({ time: at, output: 10 });
  expect(step).not.toHaveProperty("activeMs");
  expect(step).not.toHaveProperty("tps");
});

test.each(["turn_context", "task_started"] as const)("Codex %s anchors step duration across tool execution without a user message", (event) => {
  const fold = new ContextFold("codex");
  if (event === "turn_context") add(fold, event, { turn_id: "one" }, 1000);
  else add(fold, "event_msg", { type: event, turn_id: "one" }, 1000);
  add(fold, "response_item", { type: "function_call", name: "exec_command", call_id: "cmd", arguments: { cmd: "pwd" } }, 2000);
  add(fold, "response_item", { type: "function_call_output", call_id: "cmd", output: "done" }, 6000);
  usage(fold, "tool-step", 7000, 20);
  const request = fold.requests[0];
  expect(request).toMatchObject({ time: 1000, duration: 6000, estimatedModelStart: 1000, estimatedModelMs: 1000 });
  expect(request.time + request.duration!).toBe(7000);
  expect(project(fold).head.requests[0]).toMatchObject({ time: 1000, activeMs: 6000, output: 20, tps: 20 });
});

test("Codex uses the user boundary for step timing and the later turn context for model timing", () => {
  const fold = new ContextFold("codex");
  add(fold, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Read the working directory" }] }, 1000);
  add(fold, "turn_context", { turn_id: "one" }, 1500);
  add(fold, "response_item", { type: "function_call", name: "exec_command", call_id: "cmd", arguments: { cmd: "pwd" } }, 2000);
  add(fold, "response_item", { type: "function_call_output", call_id: "cmd", output: "done" }, 6000);
  usage(fold, "tool-step", 7000, 20);
  const request = fold.requests[0];
  expect(request).toMatchObject({ time: 1000, duration: 6000, estimatedModelStart: 1500, estimatedModelMs: 500 });
  expect(request.time + request.duration!).toBe(7000);
  const data = { fold, agent, summary: fold.summary(agent), requests: fold.requests, revision: fold.revision };
  expect(upstreamOf(data).head.requests[0]).toMatchObject({ time: 1000, activeMs: 6000, output: 20, tps: 40 });
  const step = statisticsOf(data).turns.flatMap((turn) => turn.steps).find((step) => step.output === 20);
  expect(step).toMatchObject({ startTime: 1000, endTime: 7000, model: 500, tool: 4000 });
});

test("a later Codex user message supersedes the turn-context step boundary", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "one" }, 1000);
  add(fold, "response_item", { type: "message", role: "user", content: [{ text: "Prompt" }] }, 1200);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Answer" }] }, 2000);
  usage(fold, "answer", 3000, 20);
  expect(fold.requests[0]).toMatchObject({ time: 1200, duration: 1800 });
});

test("a same-turn Codex step without a new boundary keeps its own timeline timestamp and model throughput", () => {
  const fold = new ContextFold("codex");
  add(fold, "response_item", { type: "message", role: "user", content: [{ text: "Prompt" }] }, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "First answer" }] }, 2000);
  usage(fold, "first", 3000, 20);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Second answer" }] }, 4000);
  usage(fold, "second", 5000, 20);
  expect(fold.requests[1]).toMatchObject({ time: 4000, duration: null, estimatedModelStart: 3000, estimatedModelMs: 2000 });
  const second = project(fold).head.requests[1];
  expect(second).toMatchObject({ time: 4000, tps: 10 });
  expect(second).not.toHaveProperty("activeMs");
});

test.each([false, true])("a Codex abort releases the old step before starting the next turn (partial output: %s)", (partial) => {
  const fold = new ContextFold("codex");
  add(fold, "event_msg", { type: "task_started", turn_id: "t1" }, 1000);
  if (partial) add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Aborted partial" }] }, 1500);
  add(fold, "event_msg", { type: "turn_aborted", turn_id: "t1" }, 2000);
  add(fold, "event_msg", { type: "task_started", turn_id: "t2" }, 60_000);
  usage(fold, "second", 61_000, 20, "t2");

  expect(fold.requests).toHaveLength(1);
  expect(fold.requests[0]).toMatchObject({ id: "second", turn: 2, time: 60_000, duration: 1000, response: "" });
  expect(project(fold).head.requests[0]).toMatchObject({ turn: 2, time: 60_000, activeMs: 1000 });
  const data = { fold, agent, summary: fold.summary(agent), requests: fold.requests, revision: fold.revision };
  const second = statisticsOf(data).turns.find((turn) => turn.turn === 2);
  expect(second?.steps[0]).toMatchObject({ startTime: 60_000, endTime: 61_000 });
});

test.each([2100, 60_500, 61_500])("Codex delayed usage at %d retains the aborted turn and does not consume the next step", (lateAt) => {
  const fold = new ContextFold("codex");
  const flushOld = () => {
    usage(fold, "late", lateAt, 10, "t1");
    expect(fold.meter.lastTiming).toBeNull();
    expect(fold.meter.stats.turns).toBe(lateAt < 61_000 ? 1 : 2);
  };
  add(fold, "event_msg", { type: "task_started", turn_id: "t1" }, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Old partial" }] }, 1500);
  add(fold, "event_msg", { type: "turn_aborted", turn_id: "t1" }, 2000);
  if (lateAt < 60_000) flushOld();
  add(fold, "event_msg", { type: "task_started", turn_id: "t2" }, 60_000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Current answer" }] }, 60_200);
  if (lateAt > 60_000 && lateAt < 61_000) flushOld();
  usage(fold, "current", 61_000, 20, "t2");
  if (lateAt > 61_000) flushOld();

  const old = fold.requests.find(({ id }) => id === "late");
  expect(old).toMatchObject({ turn: 1, time: 1000, usageAt: lateAt, duration: 1000, response: "Old partial" });
  expect(old).not.toHaveProperty("estimatedModelMs");
  expect(project(fold).head.requests.find(({ turn }) => turn === 1)).toMatchObject({ activeMs: 1000 });
  expect(fold.requests.find(({ id }) => id === "current")).toMatchObject({
    turn: 2, time: 60_000, duration: 1000, estimatedModelStart: 60_000, estimatedModelMs: 1000, response: "Current answer",
  });
  const data = { fold, agent, summary: fold.summary(agent), requests: fold.requests, revision: fold.revision };
  const stats = statisticsOf(data);
  expect(stats.turns.find((turn) => turn.turn === 1)?.steps[0]).toMatchObject({ startTime: 1000, endTime: 2000, output: 10, aborted: true });
  expect(stats.turns.find((turn) => turn.turn === 2)?.steps[0]).toMatchObject({ startTime: 60_000, endTime: 61_000, model: 1000, output: 20 });
  add(fold, "token_usage_record", { response_id: "late", turn_id: "t1", usage: { input_tokens: 70, output_tokens: 11 } }, 62_000);
  expect(fold.requests.find(({ id }) => id === "late")?.usage).toMatchObject({ input: 70, output: 11 });
  expect(fold.contextTokens).toBe(100);
  expect(fold.meter.stats).toMatchObject({ turns: 2, modelMs: 1000, outputTokens: 31, timedOutputTokens: 20 });
});

test("Codex attributes late usage to an unreported turn replaced by a new turn context", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "t1" }, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Old partial" }] }, 1500);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  usage(fold, "late", 60_500, 10, "t1");
  expect(fold.meter.lastTiming).toBeNull();
  expect(fold.meter.stats).toMatchObject({ turns: 1, modelMs: 0, outputTokens: 10 });
  usage(fold, "current", 61_000, 20, "t2");
  expect(fold.requests).toMatchObject([
    { turn: 1, time: 1000, usageAt: 60_500, duration: null, response: "Old partial" },
    { turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000 },
  ]);
  const [old, current] = project(fold).head.requests;
  expect(old).not.toHaveProperty("activeMs");
  expect(old).not.toHaveProperty("tps");
  expect(current).toMatchObject({ activeMs: 1000, tps: 20 });
  expect(fold.meter.stats).toMatchObject({ turns: 2, modelMs: 1000, outputTokens: 30, timedOutputTokens: 20 });
});

test("a Codex abort without a timestamp leaves delayed usage without a trusted step end", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "t1" }, 1000);
  fold.apply({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "t1" } });
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  usage(fold, "late", 60_500, 10, "t1");
  expect(fold.requests[0]).toMatchObject({ turn: 1, time: 1000, usageAt: 60_500, duration: null });
  const [old] = project(fold).head.requests;
  expect(old).not.toHaveProperty("activeMs");
  expect(old).not.toHaveProperty("tps");
});

test.each(["compaction", "first delayed response"])("Codex isolates stale usage after %s removes the retired snapshot", (removedBy) => {
  const fold = new ContextFold("codex");
  add(fold, "event_msg", { type: "task_started", turn_id: "t1" }, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Old partial" }] }, 1500);
  add(fold, "event_msg", { type: "turn_aborted", turn_id: "t1" }, 2000);
  if (removedBy === "compaction") add(fold, "compacted", { message: "Summary" }, 2500);
  add(fold, "event_msg", { type: "task_started", turn_id: "t2" }, 60_000);
  add(fold, "response_item", { type: "message", role: "user", content: [{ text: "Current prompt" }] }, 60_000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Current answer" }] }, 60_200);
  if (removedBy === "first delayed response") {
    usage(fold, "first-late", 60_400, 9, "t1");
    expect(fold.requests[0]).toMatchObject({ turn: 1, response: "Old partial" });
  }

  add(fold, "token_usage_record", { response_id: "no-snapshot", turn_id: "t1",
    usage: { input_tokens: 777, output_tokens: 10 } }, 60_500);
  const stale = fold.requests.at(-1);
  expect(stale).toMatchObject({ id: "no-snapshot", turn: 1, time: 0, usageAt: 60_500, duration: null, usageOnly: true,
    prompt: "", response: "", parts: emptyParts(), usage: { input: 777, output: 10 } });
  expect(stale).not.toHaveProperty("estimatedModelMs");
  expect(fold.contextTokens).toBeNull();
  expect(fold.statistics.find("no-snapshot")).toMatchObject({ rawTurn: 1, closed: true, nodeIds: [] });
  expect(project(fold).head.requests.some(({ output }) => output === 10)).toBe(false);

  add(fold, "token_usage_record", { response_id: "current", turn_id: "t2",
    usage: { input_tokens: 125, output_tokens: 20 } }, 61_000);
  expect(fold.requests.at(-1)).toMatchObject({ id: "current", turn: 2, time: 60_000, duration: 1000,
    estimatedModelMs: 1000, prompt: "Current prompt", response: "Current answer" });
  expect(fold.contextTokens).toBe(125);
  expect(fold.statistics.rows.filter(({ turn }) => turn === 2)).toMatchObject([{ requestId: "current" }]);
});

test.each(["turn_aborted", "task_complete", "task_completed"])("a late Codex %s only closes its own turn", (type) => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "t1" }, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Old partial" }] }, 1500);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Current answer" }] }, 60_200);
  add(fold, "event_msg", { type, turn_id: "t1" }, 60_500);
  usage(fold, "current", 61_000, 20, "t2");
  expect(fold.requests[0]).toMatchObject({ turn: 2, time: 60_000, duration: 1000,
    estimatedModelMs: 1000, response: "Current answer" });
  expect(fold.contextTokens).toBe(100);
  usage(fold, "old", 61_500, 10, "t1");
  expect(fold.requests[1]).toMatchObject({ turn: 1, duration: null });
  const data = { fold, agent, summary: fold.summary(agent), requests: fold.requests, revision: fold.revision };
  const [old, current] = statisticsOf(data).turns;
  expect(old.steps[0]).toMatchObject({ aborted: type === "turn_aborted", endTime: 1500 });
  expect(current.steps[0]).toMatchObject({ aborted: false, endTime: 61_000, model: 1000 });
});

test.each([false, true])("a Codex usage turn ID aliases the anonymous turn (earlier anonymous usage: %s)", (anonymous) => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", {}, 1000);
  if (anonymous) usage(fold, "anonymous", 1700, 8);
  usage(fold, "first", 2000, 10, "old-id");
  expect(fold.meter.stats.turns).toBe(1);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Current answer" }] }, 60_200);
  add(fold, "token_usage_record", { response_id: "late", turn_id: "old-id",
    usage: { input_tokens: 777, output_tokens: 9 } }, 60_500);
  expect(fold.requests.at(-1)).toMatchObject({ id: "late", usageOnly: true, turn: 1, response: "", duration: null });
  expect(fold.contextTokens).toBe(100);
  expect(fold.meter.lastTiming).toBeNull();
  add(fold, "token_usage_record", { response_id: "current", turn_id: "t2",
    usage: { input_tokens: 125, output_tokens: 20 } }, 61_000);
  expect(fold.requests.at(-1)).toMatchObject({ turn: 2, time: 60_000, duration: 1000,
    estimatedModelMs: 1000, response: "Current answer" });
  expect(fold.contextTokens).toBe(125);
  expect(fold.meter.stats).toMatchObject({ turns: 2, outputTokens: anonymous ? 47 : 39 });
});

test("closing a Codex turn by its alias retires one snapshot for its other IDs", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", {}, 1000);
  usage(fold, "first", 2000, 10, "old-id");
  usage(fold, "first", 2100, 10, "alias-id");
  add(fold, "turn_context", { turn_id: "old-id" }, 2500);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Old partial" }] }, 2700);
  add(fold, "event_msg", { type: "turn_aborted", turn_id: "alias-id" }, 3000);
  expect(fold["retiredPending"].size).toBe(1);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  usage(fold, "late", 60_500, 10, "old-id");
  usage(fold, "later", 60_600, 10, "alias-id");
  expect(fold.requests.slice(1)).toMatchObject([
    { turn: 1, time: 2500, duration: 500, response: "Old partial" },
    { turn: 1, usageOnly: true },
  ]);
  expect(fold.meter.stats.turns).toBe(1);
});

test("switching from an anonymous Codex context resets unfinished model timing", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", {}, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Old partial" }] }, 1500);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  usage(fold, "current", 61_000, 20, "t2");
  expect(fold.requests[0]).toMatchObject({ turn: 2, duration: 1000, estimatedModelMs: 1000 });
  expect(project(fold).head.requests[0]).toMatchObject({ tps: 20 });
});

test("Codex usage-only history contributes to Statistics and cost while the real step stays latest", async () => {
  const fold = new ContextFold("codex");
  add(fold, "event_msg", { type: "task_started", turn_id: "t1" }, 1000);
  add(fold, "event_msg", { type: "turn_aborted", turn_id: "t1" }, 2000);
  add(fold, "compacted", { message: "Summary" }, 3000);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  usage(fold, "current", 61_000, 20, "t2");
  usage(fold, "late", 61_500, 10, "t1");
  const [current, old] = fold.requests;
  expect(requestSchema.parse(old)).toMatchObject({ time: 0, usageAt: 61_500, usageOnly: true });
  expect(old.seq).toBeGreaterThan(current.seq!);
  const data = { fold, agent, summary: fold.summary(agent), requests: fold.requests, revision: fold.revision };
  const { turns } = statisticsOf(data);
  expect(aggregateTotals(turns).output).toBe(30);
  expect(turns[0].steps.find(({ output }) => output === 10)).toMatchObject({
    startTime: null, endTime: null, answer: null, model: null, tps: null,
  });
  const full = upstreamOf(data, false).head, graph = upstreamOf(data, true).head;
  expect(full.requests.map(({ seq }) => seq)).toEqual([current.seq]);
  for (const head of [full, graph]) {
    expect(head.last?.seq).toBe(current.seq);
    expect(reportedUsageOf(head)?.outputTokens).toBe(30);
  }
  const { read, clear } = routesFor(fold);
  try {
    const { value } = await read<Facts>("facts", { parts: ["recent"] });
    expect(value.parts.recent.requests.map(({ seq }) => seq)).toEqual([current.seq]);
  } finally {
    clear();
  }
  add(fold, "token_usage_record", { response_id: "late", usage: { input_tokens: 777, output_tokens: 12 } }, 62_000);
  expect(fold.contextTokens).toBe(100);
  expect(aggregateTotals(statisticsOf(data).turns).output).toBe(32);
});

test("Codex records usage from a retired snapshot when its Statistics span is already claimed", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "t1" }, 1000);
  usage(fold, "first", 2000, 20, "t1");
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Trailing answer" }] }, 2070);
  add(fold, "event_msg", { type: "turn_aborted", turn_id: "t1" }, 2200);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  usage(fold, "late", 60_500, 10, "t1");
  expect(fold.requests[1]).toMatchObject({ turn: 1, time: 2070, response: "Trailing answer" });
  expect(fold.requests[1]).not.toHaveProperty("usageOnly");
  const data = { fold, agent, summary: fold.summary(agent), requests: fold.requests, revision: fold.revision };
  const { turns } = statisticsOf(data);
  expect(turns[0].steps.map(({ output }) => output)).toEqual([20, 10]);
  expect(aggregateTotals(turns).output).toBe(30);
});

test("both projections keep the highest request sequence when an old Codex response arrives last", async () => {
  const fold = new ContextFold("codex");
  add(fold, "event_msg", { type: "task_started", turn_id: "t1" }, 1000);
  add(fold, "event_msg", { type: "turn_aborted", turn_id: "t1" }, 2000);
  add(fold, "event_msg", { type: "task_started", turn_id: "t2" }, 60_000);
  usage(fold, "current", 61_000, 20, "t2");
  usage(fold, "late", 61_500, 10, "t1");
  expect(fold.requests.map(({ id }) => id)).toEqual(["current", "late"]);
  const [current, old] = fold.requests;
  expect(old.seq).toBeLessThan(current.seq!);

  const data = { fold, agent, summary: fold.summary(agent), requests: fold.requests, revision: fold.revision };
  const full = upstreamOf(data, false).head;
  expect(full.requests.map(({ seq }) => seq)).toEqual([old.seq, current.seq]);
  expect(full.last?.seq).toBe(current.seq);
  expect(upstreamOf(data, true).head.last?.seq).toBe(current.seq);
  const { read, clear } = routesFor(fold);
  try {
    const { value } = await read<Facts>("facts", { parts: ["recent"] });
    expect(value.parts.recent.requests.at(-1)?.seq).toBe(current.seq);
  } finally {
    clear();
  }
});

test("Codex starts step numbering over for usage with the new turn ID", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "t1" }, 1000);
  usage(fold, "first", 3000, 10, "t1");
  usage(fold, "second", 5000, 10, "t1");
  add(fold, "turn_context", { turn_id: "t2" }, 6000);
  usage(fold, "third", 8000, 20, "t2");
  expect(project(fold).head.requests.map(({ turn, step }) => [turn, step])).toEqual([[1, 1], [1, 2], [2, 1]]);
});

test.each(["task_complete", "task_completed", undefined])("Codex isolates a new turn after %s", (close) => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "t1" }, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Previous answer" }] }, 1500);
  if (close) add(fold, "event_msg", { type: close, turn_id: "t1" }, 2000);
  add(fold, "turn_context", { turn_id: "t2" }, 60_000);
  usage(fold, "second", 61_000, 20, "t2");
  expect(fold.requests[0]).toMatchObject({ turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000, response: "" });
  expect(project(fold).head.requests[0]).toMatchObject({ activeMs: 1000, tps: 20 });
});

test.each([false, true])("Codex preserves in-progress timing on a first or repeated turn context (repeated: %s)", (repeated) => {
  const fold = new ContextFold("codex");
  if (repeated) add(fold, "turn_context", { turn_id: "t1" }, 1000);
  else add(fold, "response_item", { type: "message", role: "user", content: [{ text: "Prompt" }] }, 1000);
  add(fold, "response_item", { type: "message", role: "assistant", content: [{ text: "Answer" }] }, 1500);
  add(fold, "turn_context", { turn_id: "t1" }, 2000);
  usage(fold, "first", 3000, 20, "t1");
  expect(fold.requests[0]).toMatchObject({ turn: 1, estimatedModelStart: 1000, estimatedModelMs: 2000, response: "Answer" });
  expect(project(fold).head.requests[0]).toMatchObject({ tps: 10 });
});

test("Codex retains only eight retired steps and clears them on compaction", () => {
  const fold = new ContextFold("codex");
  for (let index = 1; index <= 9; index++) {
    const turnId = `t${index}`;
    add(fold, "event_msg", { type: "task_started", turn_id: turnId }, index * 10_000);
    add(fold, "event_msg", { type: "turn_aborted", turn_id: turnId }, index * 10_000 + 1000);
  }
  expect([...fold["retiredPending"].keys()]).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  add(fold, "compacted", { message: "Summary" }, 100_000);
  expect(fold["retiredPending"].size).toBe(0);
});

test("updated Claude usage retains the step boundary when model timing starts later", () => {
  const fold = new ContextFold("claude");
  fold.apply({ type: "user", timestamp: 1000, message: { content: "Prompt" } });
  fold.apply({ type: "system", uuid: "provider-boundary", timestamp: 1500 });
  const message = { id: "response", content: [{ type: "text", text: "Answer" }] };
  fold.apply({ type: "assistant", parentUuid: "provider-boundary", apiBlockIndex: 0, timestamp: 2000,
    message: { ...message, usage: { output_tokens: 10 } } });
  expect(fold.requests[0]).toMatchObject({ time: 1000, duration: 1000, estimatedModelStart: 1500 });
  fold.apply({ type: "assistant", parentUuid: "provider-boundary", apiBlockIndex: 1, timestamp: 3000,
    message: { ...message, usage: { output_tokens: 20 } } });
  expect(fold.requests[0]).toMatchObject({ time: 1000, duration: 2000, estimatedModelStart: 1500, estimatedModelMs: 1500 });
});

test("later Claude usage for an existing request cannot turn its first usage time into a start", () => {
  const fold = new ContextFold("claude");
  const message = { id: "late-usage", content: [{ type: "text", text: "Answer" }] };
  const at = new Date(2026, 11, 2, 12).getTime();
  fold.apply({ type: "assistant", message });
  fold.apply({ type: "assistant", timestamp: at, message: { ...message, usage: { input_tokens: 100, output_tokens: 10 } } });
  fold.apply({ type: "assistant", timestamp: at + 2000, message: { ...message, usage: { input_tokens: 100, output_tokens: 15 } } });
  expect(fold.requests).toHaveLength(1);
  expect(fold.requests[0]).toMatchObject({ duration: null, time: at, usage: { output: 15 } });
  expect(project(fold).head.requests[0]).not.toHaveProperty("tps");
});

test("a Claude response that starts mid-block keeps its timeline timestamp without inventing duration", () => {
  const fold = new ContextFold("claude");
  const at = new Date(2026, 11, 2, 12).getTime();
  const message = { id: "partial", content: [{ type: "text", text: "Partial answer" }] };
  fold.apply({ type: "assistant", timestamp: at, apiBlockIndex: 1, message });
  fold.apply({ type: "assistant", timestamp: at + 2000, apiBlockIndex: 2,
    message: { ...message, usage: { input_tokens: 100, output_tokens: 20 } } });
  expect(fold.requests).toHaveLength(1);
  expect(fold.requests[0]).toMatchObject({ time: at, duration: null, usageAt: at + 2000 });
  const step = project(fold).head.requests[0];
  expect(step).toMatchObject({ time: at, output: 20 });
  expect(step).not.toHaveProperty("activeMs");
  expect(step).not.toHaveProperty("tps");
});

test("a cropped Claude usage record without a message id cannot borrow a user boundary", () => {
  const fold = new ContextFold("claude");
  fold.apply({ type: "user", timestamp: 1000, message: { content: "Prompt" } });
  fold.apply({ type: "assistant", timestamp: 3000, apiBlockIndex: 2, message: { usage: { output_tokens: 20 } } });
  expect(fold.requests[0]).toMatchObject({ time: 3000, duration: null });
  expect(project(fold).head.requests[0]).not.toHaveProperty("tps");
});

test("marks invalid estimated TTFT in Codex when first output coincides with completion", () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { turn_id: "turn" }, 1000);
  add(fold, "event_msg", { type: "item_completed", item: { type: "AgentMessage" }, started_at_ms: 3000 }, 3000);
  usage(fold, "same-end", 3000, 20);
  expect(requestSchema.parse(fold.requests[0])).toMatchObject({ estimatedModelMs: 2000, estimatedTtftInvalid: true });
  expect(fold.meter.stats).toMatchObject({ ttftMs: 0, ttftSteps: 0 });
  expect(project(fold).head.requests[0]).not.toHaveProperty("tps");
});

test("marks negative estimated TTFT in Claude without removing its measured duration", () => {
  const fold = new ContextFold("claude");
  fold.apply({ type: "user", timestamp: 1000, message: { content: "Prompt" } });
  fold.apply({ type: "assistant", timestamp: 1500, apiBlockIndex: 0, thinkingDurationMs: 750,
    message: { id: "negative-first", content: [{ type: "thinking", thinking: "Think" }] } });
  fold.apply({ type: "assistant", timestamp: 3000, apiBlockIndex: 1,
    message: { id: "negative-first", stop_reason: "end_turn", usage: { output_tokens: 20 } } });
  expect(fold.requests[0]).toMatchObject({ time: 1000, duration: 2000, estimatedTtftInvalid: true });
  expect(fold.meter.stats).toMatchObject({ ttftMs: 0, ttftSteps: 0 });
  const step = project(fold).head.requests[0];
  expect(step.activeMs).toBe(2000);
  expect(step).not.toHaveProperty("tps");
});

function antigravityUsage(fold: ContextFold, timing: ProviderTiming | undefined, output = 20) {
  const at = 10_000;
  fold.apply({ type: "PLANNER_RESPONSE", step_index: fold.revision, created_at: at, content: "Answer" },
    { type: "PLANNER_RESPONSE", at, usageAt: at + 2000, timing, responseId: "one-response", usage: { output } });
}

let sqlite: typeof Sqlite | undefined;
try { sqlite = process.getBuiltinModule?.("node:sqlite") as typeof Sqlite | undefined; } catch {}

test.skipIf(!sqlite)("invalid SQLite TTFT suppresses throughput even when only step duration is available", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-v090-ttft-"));
  const database = new AntigravityDatabase(root, new AbortController().signal);
  try {
    const conversations = join(root, "conversations");
    await mkdir(conversations);
    const db = new sqlite!.DatabaseSync(join(conversations, "fixture.db"));
    try {
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
      db.prepare("INSERT INTO steps VALUES (1, 15, ?)").run(Buffer.from([
        0x0a, 2, 8, 10,   // Planner start timestamp, 10 seconds.
        0x32, 2, 8, 9,    // First-token timestamp, 9 seconds.
        0x42, 2, 8, 12,   // Usage timestamp, 12 seconds.
        0x4a, 2, 24, 20,  // Usage contains 20 output tokens.
      ]));
    } finally { db.close(); }
    const source = (await database.locate("fixture"))!;
    const { steps } = await database.read(source, () => {});
    const fold = new ContextFold("antigravity");
    fold.apply({ type: "PLANNER_RESPONSE", step_index: 1, content: "Answer" }, steps.get(1)!.facts);
    expect(fold.requests[0]).toMatchObject({ duration: 2000, providerTiming: { ttftInvalid: true, modelMs: undefined } });
    const step = project(fold).head.requests[0];
    expect(step).toMatchObject({ activeMs: 2000, output: 20 });
    expect(step).not.toHaveProperty("tps");
  } finally {
    database.clear();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([3000, -10, 2000, NaN, Infinity])("Antigravity fold keeps provider TTFT %s invalid through the timeline projection", (ttftMs) => {
  const fold = new ContextFold("antigravity");
  antigravityUsage(fold, { start: 10_000, modelMs: 2000, ttftMs });
  const request = requestSchema.parse(fold.requests[0]);
  expect(request.providerTiming).toMatchObject({ modelMs: 2000, ttftInvalid: true });
  expect(request.providerTiming?.ttftMs).toBeUndefined();
  expect(fold.meter.stats).toMatchObject({ ttftMs: 0, ttftSteps: 0 });
  const step = project(fold).head.requests[0];
  expect(step).toMatchObject({ activeMs: 2000, output: 20 });
  expect(step).not.toHaveProperty("tps");
});

test("Antigravity updates a response's TTFT contribution once and carries invalidity through usage-only records", () => {
  const fold = new ContextFold("antigravity");
  antigravityUsage(fold, { start: 10_000, modelMs: 2000, ttftMs: 500 }, 30);
  expect(project(fold).head.requests[0].tps).toBe(20);
  expect(fold.meter.stats).toMatchObject({ ttftMs: 500, ttftSteps: 1 });
  antigravityUsage(fold, { ttftMs: 3000 }, 30);
  antigravityUsage(fold, undefined, 30);
  expect(fold.meter.stats).toMatchObject({ ttftMs: 0, ttftSteps: 0 });
  expect(fold.requests[0].providerTiming?.ttftInvalid).toBe(true);
  expect(project(fold).head.requests[0]).not.toHaveProperty("tps");
  antigravityUsage(fold, { ttftMs: 500 }, 30);
  expect(fold.requests).toHaveLength(1);
  expect(fold.requests[0].providerTiming).toMatchObject({ ttftMs: 500, modelMs: 2000 });
  expect(fold.requests[0].providerTiming).not.toHaveProperty("ttftInvalid");
  expect(fold.meter.stats).toMatchObject({ ttftMs: 500, ttftSteps: 1 });
  expect(project(fold).head.requests[0].tps).toBe(20);
});

test("Antigravity uses only provider timing sources for request duration", () => {
  const fold = new ContextFold("antigravity");
  antigravityUsage(fold, { ttftMs: 500 });
  expect(fold.requests[0]).toMatchObject({ time: 10_000, duration: null });
  expect(project(fold).head.requests[0]).not.toHaveProperty("tps");
});

test.each([undefined, 0])("Antigravity retains normal throughput for missing or zero TTFT (%s)", (ttftMs) => {
  const fold = new ContextFold("antigravity");
  antigravityUsage(fold, { start: 10_000, modelMs: 2000, ttftMs });
  expect(fold.requests[0].providerTiming).not.toHaveProperty("ttftInvalid");
  expect(fold.meter.stats).toMatchObject({ ttftMs: 0, ttftSteps: ttftMs === undefined ? 0 : 1 });
  expect(project(fold).head.requests[0]).toMatchObject({ activeMs: 2000, tps: 10 });
});

test("omits throughput when usage is unavailable for the session", () => {
  const fold = new ContextFold("codex");
  const requests = [requestWith({ duration: 1000 })];
  const summary = fold.summary(agent, "unavailable");
  const { head } = upstreamOf({ agent, fold, summary, requests, revision: 1 });
  expect(head.requests[0]).not.toHaveProperty("tps");
  expect(head.requests[0]).not.toHaveProperty("output");
});

test("folds and projects bounded command descriptions for Bash and PowerShell", () => {
  const fold = new ContextFold("codex");
  function command(name: string, args: object) {
    add(fold, "response_item", { type: "function_call", name, call_id: `call-${fold.revision}`,
      arguments: JSON.stringify({ cmd: "echo hello", ...args }) });
  }
  command("exec_command", { description: "  Run project checks \n", toolSummary: "Ignored fallback" });
  command("powershell", { toolSummary: `  ${"x".repeat(250)}  ` });
  command("exec_command", { description: " \t ", toolSummary: "Ignored fallback" });
  command("powershell", {});
  const expected = ["Run project checks", "x".repeat(240), undefined, undefined];
  expect(fold.commands.map((row) => row.description)).toEqual(expected);
  expect(fold.commands.map((row) => commandSchema.parse(row).description)).toEqual(expected);
  const { head } = project(fold);
  expect(head.commands?.map((row) => row.tool)).toEqual(["bash", "pwsh", "bash", "pwsh"]);
  expect(head.commands?.map((row) => row.description)).toEqual(expected);
  expect(head.commands?.[2]).not.toHaveProperty("description");
  const bytes = fold.residentBytes;
  delete fold.commands[1].description;
  expect(bytes - fold.residentBytes).toBe(stringBytes(expected[1]));
});

test("facts.recent uses the request tail and excludes events at or before its first step", async () => {
  const fold = new ContextFold("codex");
  for (const id of ["first", "second", "third"]) usage(fold, id);
  const [first, second, third] = fold.requests.map((request) => request.seq!);
  [first - 1, first, second - 1, second, second + 1, third + 1].forEach((seq, id) => {
    fold.events.push({ id, seq, kind: "mode", title: `Event ${id}`, time: 1000, detail: "" });
  });
  const { head } = project(fold);
  const fixture = routesFor(fold);
  try {
    const body = { parts: ["recent"] };
    const { value } = await fixture.read<Facts>("facts", { ...body, window: { requestsTail: 2 } });
    expect(value).toMatchObject({ live: true, parts: { recent: { requests: head.requests.slice(-2), events: head.events.slice(-2) } } });
    for (const requestsTail of [0, -1, 0.5]) {
      const result = await fixture.read<Facts>("facts", { ...body, window: { requestsTail } });
      expect(result.value.parts.recent).toEqual({ requests: head.requests.slice(-1), events: head.events.slice(-1) });
    }
  } finally { fixture.clear(); }
});

test("facts.recent caps oversized tails and defaults invalid tails to the upstream cap", async () => {
  const fold = new ContextFold("codex");
  for (let index = 0; index < 1502; index++) usage(fold, `request-${index}`);
  const first = fold.requests[2].seq!;
  [first - 1, first, first + 1].forEach((seq, id) => {
    fold.events.push({ id, seq, kind: "mode", title: `Event ${id}`, time: 1000, detail: "" });
  });
  const { head } = project(fold);
  const fixture = routesFor(fold);
  try {
    for (const window of [undefined, ...[999999, NaN, Infinity, "24"].map((requestsTail) => ({ requestsTail }))]) {
      const { value } = await fixture.read<Facts>("facts", { parts: ["recent"], window });
      expect(value.parts.recent.requests).toHaveLength(1500);
      expect(value.parts.recent.requests[0].seq).toBe(first);
      expect(value.parts.recent.events).toEqual(head.events.slice(-1));
    }
  } finally { fixture.clear(); }
});

test("facts.recent returns no events when there are no requests", async () => {
  const fold = new ContextFold("codex");
  add(fold, "turn_context", { effort: "high" });
  expect(fold.events).toHaveLength(1);
  const fixture = routesFor(fold);
  try {
    const { value } = await fixture.read<Facts>("facts", { parts: ["recent"], window: { requestsTail: 2 } });
    expect(value.parts.recent).toEqual({ requests: [], events: [] });
  } finally { fixture.clear(); }
});

test("overview uses the same host day for the revision, range and days response across midnight", async () => {
  const before = new Date(2026, 11, 2, 23, 59, 59).getTime();
  let now = before;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const fold = new ContextFold("codex");
  usage(fold, "before-midnight", before - 1000, 1);
  usage(fold, "after-midnight", before + 6000, 2);
  const fixture = routesFor(fold, () => { now = before + 2000; });
  const overview = vi.spyOn(fixture.service, "overviewForScreen");
  const body = { part: "days", scope: { range: "today" } };
  try {
    const { value: first } = await fixture.read<OverviewDaysValue>("overview", body);
    const firstSnapshot = await overview.mock.results[0].value;
    expect(first.today).toBe("2026-12-02");
    expect(first.revision).toMatch(/:2026-12-02$/);
    expect(firstSnapshot.data).toMatchObject({ tokens: 101, window: { from: first.today, to: first.today, end: before + 999 } });
    expect(first.days).toMatchObject([{ key: first.today, tokens: 101 }, { key: "2026-12-03", tokens: 102 }]);

    const { value: next } = await fixture.read<OverviewDaysValue>("overview", { ...body, revision: first.revision });
    const nextSnapshot = await overview.mock.results[1].value;
    expect(next.today).toBe("2026-12-03");
    expect(next.revision).toMatch(/:2026-12-03$/);
    expect(nextSnapshot.data).toMatchObject({ tokens: 102, window: { from: next.today, to: next.today } });
  } finally { fixture.clear(); }
});

test("legacy duration-curve preferences are stripped without resetting other settings", () => {
  const current = { fleetTab: false, defaultOverviewRange: "today" };
  expect(preferenceSchema.parse({ ...current, defaultDurationCurve: true })).toEqual(preferenceSchema.parse(current));
  expect(preferenceSchema.parse({ ...current, defaultDurationCurve: "show" })).toEqual(preferenceSchema.parse(current));
});

test("the offline settings preview exposes recent steps, throughput, descriptions and the host day", async () => {
  const fetch = vi.fn(() => Promise.reject(new Error("Unexpected network request")));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 3, 12).getTime());
  const preview = new SettingsPreview();
  const input = { agentId: previewAgentId };
  try {
    const { value: head } = await (preview.handle(route("snapshot"), input) as RpcResult<ContextTimeline>);
    expect(new Set(head.commands?.map((row) => row.description))).toEqual(new Set(["Run project typecheck", "Run test suite"]));
    const { value: facts } = await (preview.handle(route("facts"), { ...input, parts: ["recent"], window: { requestsTail: 3 } }) as RpcResult<Facts>);
    expect(facts.parts.recent.requests).toEqual(head.requests.slice(-3));
    expect(facts.parts.recent.requests.some((row) => typeof row.tps === "number")).toBe(true);
    const { value: days } = await (preview.handle(route("overview"), { part: "days", scope: { range: "today" } }) as RpcResult<OverviewDaysValue>);
    expect(days.today).toBe("2026-12-03");
    expect(days.days).toContainEqual(expect.objectContaining({ key: days.today }));
    expect(fetch).not.toHaveBeenCalled();
  } finally { preview.clear(); }
});
