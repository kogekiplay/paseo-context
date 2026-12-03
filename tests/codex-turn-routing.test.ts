import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { expect, test, vi } from "vitest";
import { ContextFold } from "../server/fold";
import { Pricing } from "../server/pricing";
import { ContextService } from "../server/service";
import { statisticsOf } from "../server/statistics";
import { upstreamOf, type Loaded } from "../server/upstream";
import type { Agent } from "../shared/contracts";
import { aggregateTotals } from "../shared/core/stats-aggregate";

const agent: Agent = {
  id: "session", workspaceId: null, parentId: null, title: "Fixture", cwd: "/project",
  provider: "codex", model: "", sessionId: null, createdAt: 1000, updatedAt: 62_000, running: false, archived: false,
};

const load = (fold: ContextFold): Loaded => ({
  agent, fold, requests: fold.requests, summary: fold.summary(agent), revision: fold.revision,
});
const add = (fold: ContextFold, type: string, at: number, payload: object) => fold.apply({ type, timestamp: at, payload });
const context = (fold: ContextFold, at: number, turn?: string, model?: string) =>
  add(fold, "turn_context", at, { turn_id: turn, model });
const event = (fold: ContextFold, at: number, type: string, turn?: string) =>
  add(fold, "event_msg", at, { type, turn_id: turn });
const user = (fold: ContextFold, at: number, text: string) =>
  add(fold, "response_item", at, { type: "message", role: "user", content: [{ type: "input_text", text }] });
const answer = (fold: ContextFold, at: number, text: string) =>
  add(fold, "response_item", at, { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const usage = (fold: ContextFold, id: string, at: number, turn?: string, output = 20, input = 100, model?: string) =>
  add(fold, "token_usage_record", at, { response_id: id, turn_id: turn, model, usage: { input_tokens: input, output_tokens: output } });
const settings = (fold: ContextFold, at: number, model: string) =>
  add(fold, "event_msg", at, { type: "thread_settings_applied", model });

async function pricedSession(fold: ContextFold) {
  const catalog = { openai: { models: {
    "old-model": { cost: { input: 2, output: 4 } },
    "new-model": { cost: { input: 3, output: 5 } },
  } } };
  const pricing = new Pricing();
  const service = new ContextService({
    locate: async () => null, read: async () => ({ entry: { fold } }), content: async () => "", clear() {},
  }, pricing);
  const raw = { id: agent.id, title: agent.title, provider: "codex", status: "idle", labels: {}, cwd: agent.cwd } as PaseoAgent;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(catalog))));
  try {
    await pricing.refresh();
    return await service.load(raw, {} as PaseoApi);
  } finally {
    service.clear();
    vi.unstubAllGlobals();
  }
}

test("an anonymous context row updates the model inside an explicitly started Codex turn", () => {
  const fold = new ContextFold("codex");
  event(fold, 1000, "task_started", "real");
  context(fold, 1100, undefined, "chosen-model");
  answer(fold, 1500, "Answer");
  usage(fold, "response", 2000, "real");

  expect(fold.requests).toMatchObject([{ turn: 1, time: 1000, duration: 1000, estimatedModelMs: 900,
    model: "chosen-model", response: "Answer", usage: { output: 20 } }]);
  expect(fold.contextTokens).toBe(100);
  expect(fold.meter.stats.turns).toBe(1);
  expect(statisticsOf(load(fold)).turns).toMatchObject([{ turn: 1, steps: [{ answer: "Answer", output: 20 }] }]);
});

test.each(["task_started", "turn_context"])("a named start pairs with an unused anonymous %s", (first) => {
  const fold = new ContextFold("codex");
  if (first === "task_started") {
    event(fold, 1000, first);
    context(fold, 1200, "real");
  } else {
    context(fold, 1000);
    event(fold, 1200, "task_started", "real");
  }
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 1, switched: false, stale: false });
  answer(fold, 1500, "Answer");
  usage(fold, "response", 2000, "real");
  expect(fold.requests).toMatchObject([{ turn: 1, time: 1000, duration: 1000, response: "Answer" }]);
  expect(statisticsOf(load(fold)).turns).toMatchObject([{ turn: 1, steps: [{ startTime: 1000, endTime: 2000 }] }]);
});

test.each(["same start kind", "output", "completed item", "usage"])("an anonymous turn stays separate after %s", (activity) => {
  const fold = new ContextFold("codex");
  context(fold, 1000);
  if (activity === "same start kind") context(fold, 60_000, "next");
  else {
    if (activity === "output") answer(fold, 1500, "Partial");
    else if (activity === "completed item") add(fold, "event_msg", 1500, { type: "item_completed", item: { type: "AgentMessage" } });
    else usage(fold, "first", 2000);
    event(fold, 60_000, "task_started", "next");
  }
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 2, switched: true, previousTurn: 1, stale: false });
  usage(fold, "new", 61_000, "next");
  expect(fold.requests.at(-1)).toMatchObject({ turn: 2, time: 60_000, duration: 1000 });
});

test.each(["turn_context", "task_started"])("a late %s for a closed ID leaves the new turn untouched", (kind) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  event(fold, 2000, "turn_aborted", "old");
  context(fold, 60_000, "next", "new-model");
  answer(fold, 60_200, "New answer");
  const payload = { turn_id: "old", model: "old-model", tools: [{ name: "stale-tool" }] };
  if (kind === "turn_context") add(fold, kind, 60_500, payload);
  else add(fold, "event_msg", 60_500, { ...payload, type: kind });
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 1, stale: true, switched: false });
  expect(fold.meter.codexTurns.modelOf(1)).toBe("old-model");
  expect(fold.toolEpochs).toHaveLength(0);
  usage(fold, "new", 61_000, "next", 20, 125);
  expect(fold.requests).toMatchObject([{ turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000,
    model: "new-model", response: "New answer" }]);
  expect(fold.contextTokens).toBe(125);
  expect(fold.model).toBe("new-model");
  expect(statisticsOf(load(fold)).turns.map(({ turn, steps }) => [turn, steps.length])).toEqual([[1, 1], [2, 1]]);
});

test.each(["task_started", "turn_context"])("a new %s isolates output written after the previous abort", (kind) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  event(fold, 2000, "turn_aborted", "old");
  answer(fold, 1950, "Late old answer");
  if (kind === "task_started") event(fold, 60_000, kind, "next");
  else context(fold, 60_000, "next");
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 2, opened: true, switched: false });
  usage(fold, "next", 61_000, "next");
  expect(fold.requests).toMatchObject([{ turn: 2, time: 60_000, duration: 1000,
    estimatedModelStart: 60_000, estimatedModelMs: 1000, response: "", model: "" }]);
  expect(fold.nodes.some(({ preview }) => preview === "Late old answer")).toBe(true);
  expect(statisticsOf(load(fold)).turns.find(({ turn }) => turn === 2)?.steps).toMatchObject([{ answer: null, output: 20 }]);
});

test("a user boundary between closed and open Codex turns remains available to the next request", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  event(fold, 2000, "turn_aborted", "old");
  user(fold, 59_000, "Next prompt");
  answer(fold, 1950, "Late old answer");
  add(fold, "response_item", 1955, { type: "function_call_output", call_id: "old-tool", output: "Late tool output" });
  context(fold, 60_000, "next", "new-model");
  answer(fold, 60_500, "Current answer");
  answer(fold, 1960, "Another old answer");
  usage(fold, "next", 61_000, "next");
  expect(fold.requests).toMatchObject([{ turn: 2, time: 59_000, duration: 2000, estimatedModelMs: 1000,
    model: "new-model", response: "Current answer", prompt: "Next prompt" }]);
});

test.each(["modern", "legacy"])("a user after closure starts a new Codex turn with %s usage", (format) => {
  const fold = new ContextFold("codex");
  const info = { last_token_usage: { input_tokens: 100, output_tokens: 20 } };
  context(fold, 1000, "old");
  user(fold, 1000, "Old prompt");
  answer(fold, 1500, "Old answer");
  if (format === "modern") usage(fold, "old-response", 2000, "old");
  else add(fold, "event_msg", 2000, { type: "token_count", info });
  event(fold, 2200, "task_completed", "old");
  user(fold, 60_000, "Next prompt");
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 2, opened: true, switched: false });
  answer(fold, 60_500, "Next answer");
  if (format === "modern") usage(fold, "next-response", 61_000, "next");
  else add(fold, "event_msg", 61_000, { type: "token_count", info });

  expect(fold.requests).toMatchObject([
    { turn: 1, time: 1000, duration: 1000, response: "Old answer" },
    { turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000, response: "Next answer", prompt: "Next prompt" },
  ]);
  expect(fold.meter.stats).toMatchObject({ turns: 2, steps: 2, outputTokens: 40 });
  const { turns } = statisticsOf(load(fold));
  expect(turns).toMatchObject([
    { turn: 1, steps: [{ answer: "Old answer", output: 20 }] },
    { turn: 2, steps: [{ answer: "Next answer", output: 20 }] },
  ]);
  expect(aggregateTotals(turns).output).toBe(40);
});

test.each([true, false])("one legacy snapshot is counted once across a turn switch (explicit first start: %s)", (explicitStart) => {
  const fold = new ContextFold("codex");
  const report = { type: "token_count", info: { last_token_usage: { input_tokens: 100, output_tokens: 20 } } };
  const oldTurn = explicitStart ? 1 : 2;
  if (explicitStart) context(fold, 1000, "old");
  else {
    context(fold, 500, "previous");
    event(fold, 800, "task_completed", "previous");
  }
  add(fold, "event_msg", 1900, report);
  event(fold, 2000, "task_completed", "old");
  user(fold, 60_000, "Next prompt");
  answer(fold, 60_500, "Next answer");
  add(fold, "event_msg", 1900, report);
  expect(fold.requests).toHaveLength(1);
  add(fold, "event_msg", 61_000, report);

  expect(fold.requests).toMatchObject([{ turn: oldTurn, usage: { output: 20 } },
    { turn: oldTurn + 1, duration: 1000, response: "Next answer", usage: { output: 20 } }]);
  expect(fold.meter.stats).toMatchObject({ turns: 2, steps: 2, outputTokens: 40 });
  expect(aggregateTotals(statisticsOf(load(fold)).turns).output).toBe(40);
});

test.each([{ at: 1900, turn: 1 }, { at: 900, turn: 0 }])(
  "legacy usage timestamped $at between turns is historical (turn $turn)",
  ({ at, turn }) => {
    const fold = new ContextFold("codex");
    context(fold, 1000, "old");
    answer(fold, 1500, "Old answer");
    event(fold, 2000, "task_completed", "old");
    add(fold, "event_msg", at, { type: "token_count", info: { last_token_usage: { input_tokens: 777, output_tokens: 20 } } });

    expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn, stale: true });
    expect(fold.meter.codexTurns).toMatchObject({ currentTurn: 1, activeOpen: false });
    expect(fold.requests).toMatchObject([{ turn, usage: { input: 777, output: 20 } }]);
    expect(fold.contextTokens).toBeNull();
    user(fold, 60_000, "Next prompt");
    expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 2, opened: true });
  },
);

test("an ID-less modern usage is matched to the old time window without consuming the active reply", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  answer(fold, 1500, "Old answer");
  event(fold, 2000, "task_completed", "old");
  user(fold, 60_000, "Next prompt");
  answer(fold, 60_500, "Next answer");
  usage(fold, "late", 1900, undefined, 10, 777);
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn: 1, stale: true });
  expect(fold.contextTokens).toBeNull();
  usage(fold, "next", 61_000, "next");

  expect(fold.requests).toMatchObject([
    { turn: 1, response: "Old answer", usage: { output: 10 } },
    { turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000, response: "Next answer", usage: { output: 20 } },
  ]);
  expect(fold.contextTokens).toBe(100);
  expect(aggregateTotals(statisticsOf(load(fold)).turns).output).toBe(30);
});

test("confirmed modern response and turn IDs take precedence over an older timestamp", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  event(fold, 2000, "task_completed", "old");
  context(fold, 60_000, "next");
  usage(fold, "next", 1900, "next", 10);
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn: 2, stale: false });
  usage(fold, "next", 1950, undefined, 20);
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn: 2, stale: false, isCorrection: true });
  expect(fold.requests).toMatchObject([{ id: "next", turn: 2, usage: { output: 20 } }]);
});

test("an untimed close leaves a later anonymous usage free to open the next turn", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  usage(fold, "old", 1900, "old");
  event(fold, 0, "task_completed", "old");
  usage(fold, "next", 60_000);

  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn: 2, stale: false });
  expect(fold.requests).toMatchObject([{ turn: 1 }, { turn: 2, time: 60_000 }]);
});

test.each([{ at: 1900, turn: 1 }, { at: 2500, turn: 0 }])(
  "legacy usage timestamped $at routes to turn $turn without consuming the active reply",
  ({ at, turn }) => {
    const fold = new ContextFold("codex");
    context(fold, 1000, "old");
    answer(fold, 1500, "Old answer");
    event(fold, 2000, "task_completed", "old");
    user(fold, 60_000, "Next prompt");
    answer(fold, 60_500, "Next answer");
    const report = { type: "token_count", info: { last_token_usage: { input_tokens: 777, output_tokens: 10 } } };
    add(fold, "event_msg", at, report);
    expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn, stale: true });
    add(fold, "event_msg", at, report);
    expect(fold.requests).toHaveLength(1);
    expect(fold.requests[0]).toMatchObject({ turn, usage: { input: 777, output: 10 },
      ...(turn ? { response: "Old answer", duration: 1000 } : { usageOnly: true, response: "", duration: null }) });
    expect(fold.contextTokens).toBeNull();

    usage(fold, "next", 61_000, "next");
    expect(fold.requests[1]).toMatchObject({ turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000,
      prompt: "Next prompt", response: "Next answer" });
    expect(fold.contextTokens).toBe(100);
    const { turns } = statisticsOf(load(fold));
    expect(turns.find((entry) => entry.turn === turn)?.steps).toMatchObject([{ output: 10 }]);
    expect(turns.find((entry) => entry.turn === 2)?.steps).toMatchObject([{ output: 20, answer: "Next answer" }]);
  },
);

test("late legacy totals do not rewind the baseline for active cumulative usage", () => {
  const fold = new ContextFold("codex");
  const total = (at: number, input_tokens: number, output_tokens: number) =>
    add(fold, "event_msg", at, { type: "token_count", info: { total_token_usage: { input_tokens, output_tokens } } });
  context(fold, 1000, "old");
  total(2000, 100, 20);
  event(fold, 2200, "task_completed", "old");
  user(fold, 60_000, "Next prompt");
  total(61_000, 200, 40);
  total(1900, 90, 10);
  total(61_000, 200, 40);
  total(62_000, 250, 55);

  expect(fold.requests.map(({ turn, usage: { output } }) => [turn, output])).toEqual([[1, 20], [2, 20], [2, 15]]);
  expect(fold.meter.stats).toMatchObject({ steps: 3, outputTokens: 55 });
});

test.each([
  { includeExact: false, untimed: false, increments: [20, 20, 15], output: 55 },
  { includeExact: true, untimed: false, increments: [20, 20, 7, 15], output: 62 },
  { includeExact: false, untimed: true, increments: [20, 20, 2, 13], output: 55 },
])("out-of-order same-turn totals retain the baseline (exact: $includeExact, untimed: $untimed)",
  ({ includeExact, untimed, increments, output }) => {
    const fold = new ContextFold("codex");
    const total = (at: number, value: number, exact?: number) =>
      add(fold, "event_msg", at, { type: "token_count", info: {
        total_token_usage: { output_tokens: value },
        ...(exact === undefined ? {} : { last_token_usage: { output_tokens: exact } }),
      } });
    context(fold, 1000, "one");
    total(2000, 20);
    total(4000, 40);
    if (untimed) total(0, 42);
    total(3000, 30, includeExact ? 7 : undefined);
    total(5000, 55);

    expect(fold.requests.map((request) => request.usage.output)).toEqual(increments);
    expect(fold.meter.stats).toMatchObject({ turns: 1, steps: increments.length, outputTokens: output });
    if (includeExact) expect(fold.requests[2].usageSources?.output).toBe("reported");
  });

test("replaying an old user message preserves the current prompt and both timing boundaries", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  user(fold, 1000, "Old prompt");
  event(fold, 2000, "task_completed", "old");
  user(fold, 60_000, "Next prompt");
  user(fold, 1000, "Old prompt");
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 1, stale: true, opened: false });
  answer(fold, 60_500, "Next answer");
  usage(fold, "next", 61_000, "next");

  expect(fold.humanInputs).toBe(2);
  expect(fold.requests).toMatchObject([{ turn: 2, time: 60_000, duration: 1000,
    estimatedModelStart: 60_000, estimatedModelMs: 1000, prompt: "Next prompt", response: "Next answer" }]);
  expect(statisticsOf(load(fold)).turns.find(({ turn }) => turn === 2)).toMatchObject({
    prompt: "Next prompt", wall: 1000, steps: [{ startTime: 60_000, endTime: 61_000, answer: "Next answer" }],
  });
});

test.each(["turn_context", "task_started"])("an anonymous %s confirms rather than splits a user-started turn", (kind) => {
  const fold = new ContextFold("codex");
  user(fold, 1000, "Prompt");
  if (kind === "task_started") {
    event(fold, 1100, kind);
    context(fold, 1200, "real");
  } else {
    context(fold, 1100);
    event(fold, 1200, "task_started", "real");
  }
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 1, opened: false, switched: false });
  answer(fold, 1500, "Answer");
  usage(fold, "response", 2000, "real");
  expect(fold.requests).toMatchObject([{ turn: 1, time: 1000, duration: 1000, estimatedModelMs: 800, response: "Answer" }]);
});

test("a late start for an ID first seen in an unmatched close stays unassigned", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "current", "new-model");
  event(fold, 1200, "task_completed", "unknown");
  context(fold, 1400, "unknown", "old-model");
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 0, stale: true });
  usage(fold, "new", 2000, "current");
  expect(fold.requests).toMatchObject([{ turn: 1, duration: 1000, estimatedModelMs: 1000, model: "new-model" }]);
});

test("replaying an unmatched abort never binds or closes a later anonymous turn", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "first");
  event(fold, 1500, "turn_aborted", "foreign-id");
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "close", turn: 0, stale: true });
  event(fold, 2000, "task_completed", "first");
  context(fold, 60_000);
  answer(fold, 60_200, "Current answer");
  for (const at of [60_400, 60_500]) {
    event(fold, at, "turn_aborted", "foreign-id");
    expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "close", turn: 0, stale: true });
  }
  usage(fold, "new", 61_000, "next", 20, 125);
  expect(fold.requests).toMatchObject([{ turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000, response: "Current answer" }]);
  expect(fold.contextTokens).toBe(125);
  expect(statisticsOf(load(fold)).turns[1]).toMatchObject({ turn: 2, aborted: false, steps: [{ aborted: false, endTime: 61_000 }] });
});

test("an anonymous Codex turn can first acquire its real ID at abort", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000);
  answer(fold, 1500, "Partial");
  event(fold, 2000, "turn_aborted", "real");
  context(fold, 60_000, "next");
  answer(fold, 60_200, "Next answer");
  usage(fold, "old", 60_500, "real", 10, 350);
  expect(fold.contextTokens).toBeNull();
  usage(fold, "new", 61_000, "next");

  expect(fold.requests).toMatchObject([
    { turn: 1, time: 1000, duration: 1000, response: "Partial", usageAt: 60_500 },
    { turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000, response: "Next answer" },
  ]);
  expect(fold.contextTokens).toBe(100);
  expect(statisticsOf(load(fold)).turns).toMatchObject([
    { turn: 1, steps: [{ aborted: true, endTime: 2000, output: 10 }] },
    { turn: 2, steps: [{ aborted: false, endTime: 61_000, output: 20 }] },
  ]);
});

test("a late correction binds its new Codex ID to the turn that owns the response", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000);
  answer(fold, 1500, "Old answer");
  usage(fold, "old-first", 2000, undefined, 8);
  context(fold, 60_000, "next");
  answer(fold, 60_200, "New answer");
  usage(fold, "old-first", 60_400, "old-id", 10, 275);
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn: 1, isCorrection: true, stale: true });
  usage(fold, "old-late", 60_500, "old-id", 9, 355);
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn: 1, isCorrection: false, stale: true });
  expect(fold.contextTokens).toBe(100);
  usage(fold, "new", 61_000, "next", 20, 125);

  expect(fold.requests).toMatchObject([
    { id: "old-first", turn: 1, response: "Old answer", usage: { output: 10 } },
    { id: "old-late", turn: 1, response: "", usageOnly: true },
    { id: "new", turn: 2, response: "New answer", duration: 1000, estimatedModelMs: 1000 },
  ]);
  expect(fold.contextTokens).toBe(125);
  expect(fold.meter.stats).toMatchObject({ turns: 2, outputTokens: 39 });
});

test("closing by a confirmed Codex alias retires one snapshot shared by both provider IDs", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "original");
  usage(fold, "first", 2000, "original", 10);
  usage(fold, "first", 2100, "alias", 10);
  context(fold, 2500, "original");
  answer(fold, 2700, "Partial");
  event(fold, 3000, "turn_aborted", "alias");
  context(fold, 60_000, "next");
  usage(fold, "late", 60_500, "original", 10);
  usage(fold, "later", 60_600, "alias", 10);

  expect(fold.requests.slice(1)).toMatchObject([
    { turn: 1, time: 2500, duration: 500, response: "Partial" },
    { turn: 1, usageOnly: true },
  ]);
  expect(fold.meter.stats.turns).toBe(1);
});

test("compaction preserves the observed historical model for real pricing", async () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  event(fold, 2000, "turn_aborted", "old");
  add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "initial-next-model");
  settings(fold, 60_100, "new-model");
  usage(fold, "new", 61_000, "next");
  usage(fold, "late", 61_500, "old", 10);
  expect(fold.requests).toMatchObject([{ model: "new-model" }, { model: "old-model", usageOnly: true }]);

  const { requests: [current, historical], summary } = await pricedSession(fold);
  expect(current.costUsd).toBeCloseTo(0.0004, 10);
  expect(historical.costUsd).toBeCloseTo(0.00024, 10);
  expect(summary.costComplete).toBe(true);
  expect(summary.costUsd).toBeCloseTo(0.00064, 10);
});

test.each(["task_started", "turn_context", "user", "usage"])("between-turn settings are priced on the next %s opening", async (kind) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  answer(fold, 1500, "Old answer");
  event(fold, 2000, "turn_aborted", "old");
  settings(fold, 3000, "new-model");
  expect(fold.meter.codexTurns.modelOf(1)).toBe("old-model");
  if (kind === "task_started") event(fold, 60_000, kind, "next");
  else if (kind === "turn_context") context(fold, 60_000, "next");
  else if (kind === "user") user(fold, 60_000, "New prompt");
  if (kind !== "usage") answer(fold, 60_500, "New answer");
  usage(fold, "next", 61_000, "next");
  usage(fold, "late", 61_500, "old");
  expect(fold.meter.codexTurns.modelOf(1)).toBe("old-model");
  expect(fold.meter.codexTurns.modelOf(2)).toBe("new-model");

  const { requests: [current, historical], summary } = await pricedSession(fold);
  expect(current).toMatchObject({ turn: 2, model: "new-model", costUsd: expect.closeTo(0.0004, 10) });
  expect(historical).toMatchObject({ turn: 1, model: "old-model", response: "Old answer", costUsd: expect.closeTo(0.00028, 10) });
  expect(summary).toMatchObject({ costUsd: expect.closeTo(0.00068, 10), costComplete: true });
});

test("an opening model overrides and consumes the between-turn setting", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "first", "old-model");
  event(fold, 2000, "task_completed", "first");
  settings(fold, 3000, "staged-model");
  context(fold, 4000, "second", "new-model");
  usage(fold, "second", 5000, "second");
  event(fold, 5500, "task_completed", "second");
  user(fold, 6000, "Third prompt");
  usage(fold, "third", 7000, "third");
  expect(fold.meter.codexTurns.modelOf(2)).toBe("new-model");
  expect(fold.requests.map(({ turn, model }) => [turn, model])).toEqual([[2, "new-model"], [3, ""]]);
});

test.each(["start first", "user first", "applied setting after user"])(
  "an explicit model supersedes a carried setting before output with %s",
  async (order) => {
    const fold = new ContextFold("codex");
    context(fold, 1000, "old", "old-model");
    usage(fold, "old", 2000, "old");
    event(fold, 2200, "task_completed", "old");
    settings(fold, 3000, "old-model");
    const start = (at: number) => add(fold, "event_msg", at, { type: "task_started", turn_id: "next", model: "new-model" });
    if (order === "start first") start(60_000);
    user(fold, order === "start first" ? 60_100 : 60_000, "Next prompt");
    if (order === "user first") start(60_100);
    if (order === "applied setting after user") settings(fold, 60_100, "new-model");
    answer(fold, 60_500, "Next answer");
    usage(fold, "next", 61_000, "next");
    event(fold, 61_100, "task_completed", "next");
    add(fold, "compacted", 61_200, { message: "Summary" });
    usage(fold, "late", 61_500, "next", 10);

    const { requests, summary } = await pricedSession(fold);
    expect(requests).toMatchObject([
      { turn: 1, model: "old-model", costUsd: expect.closeTo(0.00028, 10) },
      { turn: 2, model: "new-model", response: "Next answer", costUsd: expect.closeTo(0.0004, 10) },
      { turn: 2, model: "new-model", usageOnly: true, costUsd: expect.closeTo(0.00035, 10) },
    ]);
    expect(summary).toMatchObject({ costUsd: expect.closeTo(0.00103, 10), costComplete: true });
  },
);

test("output makes a carried model evidence, so a later model change leaves delayed pricing unknown", async () => {
  const fold = new ContextFold("codex");
  settings(fold, 500, "old-model");
  user(fold, 1000, "Prompt");
  answer(fold, 1500, "Answer");
  settings(fold, 1600, "new-model");
  usage(fold, "positioned", 2000, "turn");
  event(fold, 2100, "task_completed", "turn");
  add(fold, "compacted", 2200, { message: "Summary" });
  usage(fold, "late", 2300, "turn", 10);

  const { requests, summary } = await pricedSession(fold);
  expect(requests).toMatchObject([
    { turn: 1, model: "old-model", costUsd: expect.closeTo(0.00028, 10) },
    { turn: 1, model: "", usageOnly: true, costUsd: null },
  ]);
  expect(summary).toMatchObject({ costUsd: null, costComplete: false });
});

test("a correction moves unassigned usage into its confirmed old turn and restores pricing", async () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  event(fold, 2000, "turn_aborted", "old");
  context(fold, 60_000, "next", "new-model");
  answer(fold, 60_200, "Current answer");
  usage(fold, "late", 60_400, "unknown", 10, 100);
  expect(fold.requests[0]).toMatchObject({ turn: 0, usageOnly: true, model: "", usage: { output: 10 } });
  usage(fold, "late", 60_500, "old", 12, 100);
  expect(fold.requests[0]).toMatchObject({ turn: 1, usageOnly: true, model: "old-model", usage: { output: 12 } });
  expect(fold.meter.lastCodexEvent).toMatchObject({ turn: 1, isCorrection: true, stale: true });
  expect(fold.meter.stats.turns).toBe(1);
  expect(fold.contextTokens).toBeNull();
  usage(fold, "next", 61_000, "next", 20, 125);
  expect(fold.requests[1]).toMatchObject({ turn: 2, response: "Current answer", duration: 1000, estimatedModelMs: 1000 });
  expect(fold.contextTokens).toBe(125);
  const { turns } = statisticsOf(load(fold));
  expect(turns.map(({ turn, output }) => [turn, output])).toEqual([[1, 12], [2, 20]]);
  expect(aggregateTotals(turns).output).toBe(32);
  expect(fold.meter.stats.turns).toBe(2);
  const { requests: [historical], summary } = await pricedSession(fold);
  expect(historical.costUsd).toBeCloseTo(0.000248, 10);
  expect(summary.costUsd).toBeCloseTo(0.000723, 10);
});

test.each([false, true])("reassignment merges the original response's model evidence (model reported on correction: %s)", async (corrected) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  event(fold, 2000, "turn_aborted", "old");
  add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "new-model");
  usage(fold, "next", 61_000, "next");
  usage(fold, "late", 61_300, "old", 10);
  usage(fold, "reassigned", 61_400, "unmatched", 10, 100, corrected ? undefined : "new-model");
  if (corrected) usage(fold, "reassigned", 61_450, undefined, 10, 100, "new-model");
  expect(fold.requests[2]).toMatchObject({ turn: 0, model: "new-model", usageOnly: true });
  expect((await pricedSession(fold)).summary.costUsd).toBeCloseTo(0.00099, 10);
  usage(fold, "reassigned", 61_500, "old", 10);

  expect(fold.meter.codexTurns.modelOf(1)).toBe("");
  const { requests: [, historical, reassigned], summary } = await pricedSession(fold);
  expect(historical).toMatchObject({ turn: 1, model: "", costUsd: null });
  expect(reassigned).toMatchObject({ turn: 1, model: "new-model", usageOnly: true });
  expect(reassigned.costUsd).toBeCloseTo(0.00035, 10);
  expect(summary).toMatchObject({ costUsd: null, costComplete: false });
  expect(fold.contextTokens).toBe(100);
});

test("confirming one unknown response claims the active draft without changing other unknown usage", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "real", "new-model");
  answer(fold, 1500, "Answer");
  usage(fold, "old-one", 1600, "unknown", 10, 360);
  usage(fold, "old-two", 1700, "unknown", 5, 370);
  usage(fold, "old-one", 1750, "real", 12, 380);
  expect(fold.requests).toMatchObject([
    { id: "old-one", turn: 1, response: "Answer", duration: 750, estimatedModelMs: 750 },
    { id: "old-two", turn: 0, usageOnly: true, response: "" },
  ]);
  expect(fold.contextTokens).toBe(380);
  expect(fold.meter.stats.turns).toBe(2);
  user(fold, 2000, "Second prompt");
  answer(fold, 2500, "Second answer");
  usage(fold, "old-two", 3000, "real", 5, 390);
  expect(fold.requests[1]).toMatchObject({ turn: 1, response: "Second answer", duration: 1000, estimatedModelMs: 1000 });
  expect(fold.contextTokens).toBe(390);
  expect(fold.meter.stats.turns).toBe(1);
});

test.each([false, true])("a same-turn model switch prices delayed usage only with a known model (compacted: %s)", async (compacted) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  answer(fold, 1500, "Old-model answer");
  settings(fold, 1600, "new-model");
  event(fold, 2000, "turn_aborted", "old");
  if (compacted) add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "new-model");
  usage(fold, "next", 61_000, "next");
  usage(fold, "late", 61_500, "old", 10);
  expect(fold.meter.codexTurns.modelOf(1)).toBe("");

  const first = await pricedSession(fold);
  if (compacted) {
    expect(first.requests[1]).toMatchObject({ model: "", usageOnly: true, costUsd: null });
    expect(first.summary.costUsd).toBeNull();
    usage(fold, "late", 61_600, "old", 10, 100, "old-model");
    expect(fold.meter.codexTurns.modelOf(1)).toBe("");
  } else {
    expect(first.requests[1]).toMatchObject({ model: "old-model", response: "Old-model answer" });
  }
  const priced = compacted ? await pricedSession(fold) : first;
  expect(priced.requests[1].model).toBe("old-model");
  expect(priced.requests[1].costUsd).toBeCloseTo(0.00024, 10);
  expect(priced.summary.costUsd).toBeCloseTo(0.00064, 10);
});

test.each([false, true])("historical price converges when conflicting evidence arrives before usage: %s", async (before) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  answer(fold, 1500, "Old answer");
  event(fold, 2000, "turn_aborted", "old");
  add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "new-model");
  usage(fold, "next", 61_000, "next");
  if (before) context(fold, 61_400, "old", "new-model");
  usage(fold, "late", 61_500, "old", 10);
  if (!before) {
    expect(fold.requests[1]).toMatchObject({ model: "old-model", usageOnly: true });
    expect((await pricedSession(fold)).summary.costUsd).toBeCloseTo(0.00064, 10);
    context(fold, 61_600, "old", "new-model");
  }
  expect(fold.requests[1]).toMatchObject({ model: "", usageOnly: true });
  const priced = await pricedSession(fold);
  expect(priced.requests[1].costUsd).toBeNull();
  expect(priced.summary).toMatchObject({ costUsd: null, costComplete: false });
});

test.each([false, true])("an old positioned step without a snapshot model rechecks price (conflict first: %s)", async (before) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  answer(fold, 1500, "Old answer");
  event(fold, 2000, "turn_aborted", "old");
  context(fold, 2500, "old", "old-model");
  context(fold, 60_000, "next", "new-model");
  usage(fold, "next", 61_000, "next");
  if (before) context(fold, 61_400, "old", "new-model");
  usage(fold, "late", 61_500, "old", 10);
  if (!before) {
    expect(fold.requests[1].model).toBe("old-model");
    expect((await pricedSession(fold)).summary.costUsd).toBeCloseTo(0.00064, 10);
    context(fold, 61_600, "old", "new-model");
  }
  const priced = await pricedSession(fold);
  expect(priced.requests[1]).toMatchObject({ model: "", time: 1000, duration: 1000, response: "Old answer", costUsd: null });
  expect(priced.requests[1]).not.toHaveProperty("usageOnly");
  expect(priced.summary).toMatchObject({ costUsd: null, costComplete: false });
});

test("a live step inferred from prior usage also rechecks its model", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "current");
  usage(fold, "explicit", 2000, "current", 10, 100, "old-model");
  answer(fold, 2500, "Another answer");
  usage(fold, "inferred", 3000, "current", 10);
  expect(fold.requests.map(({ model }) => model)).toEqual(["old-model", "old-model"]);
  settings(fold, 3200, "new-model");
  expect(fold.requests.map(({ model }) => model)).toEqual(["old-model", ""]);
});

test.each([false, true])("a closed alias retains conflicting context evidence (evidence first: %s)", async (before) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  usage(fold, "original", 2000, "old", 10);
  event(fold, 2500, "task_completed", "old");
  add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "new-model");
  usage(fold, "next", 61_000, "next");
  event(fold, 61_100, "turn_aborted", "alias-id");
  usage(fold, "late", 61_500, "old", 10);
  expect((await pricedSession(fold)).summary.costUsd).toBeCloseTo(0.00088, 10);
  if (before) context(fold, 61_600, "alias-id", "new-model");
  usage(fold, "original", 61_700, "alias-id", 10);
  if (!before) context(fold, 61_800, "alias-id", "new-model");

  expect(fold.meter.codexTurns.modelOf(1)).toBe("");
  const priced = await pricedSession(fold);
  expect(priced.requests.map(({ turn, model, costUsd }) => [turn, model, costUsd])).toMatchObject([
    [1, "old-model", expect.closeTo(0.00024, 10)], [2, "new-model", expect.closeTo(0.0004, 10)], [1, "", null],
  ]);
  expect(priced.summary).toMatchObject({ costUsd: null, costComplete: false });
});

test("conflicting model reports for unassigned usage merge when its alias is confirmed", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  usage(fold, "original", 2000, "old", 10);
  context(fold, 60_000, "next", "new-model");
  usage(fold, "unassigned", 60_300, "alias-id", 10, 100, "old-model");
  usage(fold, "unassigned", 60_400, "alias-id", 10, 100, "new-model");
  usage(fold, "late", 60_500, "old", 10);
  expect(fold.requests.at(-1)).toMatchObject({ turn: 1, model: "old-model", usageOnly: true });
  usage(fold, "original", 60_600, "alias-id", 10);
  expect(fold.meter.codexTurns.modelOf(1)).toBe("");
  expect(fold.requests.map(({ turn, model }) => [turn, model])).toEqual([[1, "old-model"], [0, "new-model"], [1, ""]]);
});

test.each(["snapshot", "reported", "corrected"])("conflicting turn evidence preserves the request's %s model", async (source) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  answer(fold, 1500, "Old answer");
  event(fold, 2000, "turn_aborted", "old");
  if (source !== "snapshot") add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "new-model");
  usage(fold, "next", 61_000, "next");
  usage(fold, "late", 61_500, "old", 10, 100, source === "reported" ? "old-model" : undefined);
  if (source === "corrected") usage(fold, "late", 61_600, "old", 10, 100, "old-model");
  context(fold, 61_700, "old", "new-model");
  expect(fold.meter.codexTurns.modelOf(1)).toBe("");
  const priced = await pricedSession(fold);
  expect(priced.requests[1].model).toBe("old-model");
  expect(priced.requests[1].costUsd).toBeCloseTo(0.00024, 10);
  expect(priced.summary.costUsd).toBeCloseTo(0.00064, 10);
});

test.each([false, true])("unique evidence fills an empty historical model after compaction (reassigned: %s)", (reassigned) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  event(fold, 2000, "turn_aborted", "old");
  add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "new-model");
  usage(fold, "late", 60_500, reassigned ? "unknown" : "old", 10);
  if (reassigned) usage(fold, "late", 60_600, "old", 10);
  expect(fold.requests[0]).toMatchObject({ turn: 1, model: "", usageOnly: true });
  add(fold, "compacted", 60_700, { message: "Second summary" });
  context(fold, 60_800, "old", "old-model");
  expect(fold.requests[0].model).toBe("old-model");
  usage(fold, "explicit", 60_900, "old", 10, 100, "new-model");
  expect(fold.requests.map(({ model }) => model)).toEqual(["", "new-model"]);
});

test("settings evidence revises an unassigned request corrected into the active turn", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "current");
  usage(fold, "seed", 1200, "current", 10, 100, "old-model");
  usage(fold, "late", 1600, "unknown", 10);
  usage(fold, "late", 1700, "current", 10);
  expect(fold.requests[1]).toMatchObject({ turn: 1, model: "old-model" });
  expect(fold.requests[1]).not.toHaveProperty("usageOnly");
  settings(fold, 1800, "new-model");
  expect(fold.requests[1].model).toBe("");
  usage(fold, "current", 2000, "current");
  expect(fold.requests[2].model).toBe("new-model");
});

test("a pending step without a model keeps the first model observed before its usage", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "real");
  answer(fold, 1500, "Answer");
  settings(fold, 1600, "old-model");
  settings(fold, 1700, "new-model");
  usage(fold, "response", 2000, "real");
  expect(fold.requests).toMatchObject([{ model: "old-model", response: "Answer" }]);
});

test("untimed Codex usage leaves wall anchored to the positioned steps", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  answer(fold, 1500, "Old answer");
  usage(fold, "original", 2000, "old", 10);
  event(fold, 2000, "task_completed", "old");
  context(fold, 60_000, "next");
  usage(fold, "next", 61_000, "next", 20);
  usage(fold, "late", 61_500, "old", 7);

  const { turns } = statisticsOf(load(fold));
  const old = turns.find(({ turn }) => turn === 1)!;
  expect(old.steps[1]).toMatchObject({ usageOnly: true, startTime: null, endTime: null, tool: null, output: 7 });
  expect(old.wall).toBe(1000);
  expect(aggregateTotals(turns).output).toBe(37);
});

test("an actual unfinished Codex step with no timestamps leaves the idle turn wall unknown", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "real");
  answer(fold, 1500, "First answer");
  usage(fold, "first", 2000, "real");
  answer(fold, 0, "Unfinished answer");
  const [turn] = statisticsOf(load(fold)).turns;
  expect(turn.steps).toMatchObject([
    { startTime: 1000, endTime: 2000, output: 20 },
    { startTime: null, endTime: null, answer: "Unfinished answer", running: false },
  ]);
  expect(turn.steps[1]).not.toHaveProperty("usageOnly");
  expect(turn.wall).toBeNull();
});

test.each([false, true])("an untimed abort leaves the old step end unknown (next turn started: %s)", (next) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  answer(fold, 1500, "Partial");
  fold.apply({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "old" } });
  if (next) context(fold, 60_000, "next");
  usage(fold, "late", 60_500, "old", 10);
  expect(fold.requests[0]).toMatchObject({ turn: 1, time: 1000, duration: null, response: "Partial" });
  expect(fold.statistics.find("late")).toMatchObject({ closed: true, aborted: true, end: null });
  const [old] = statisticsOf(load(fold)).turns;
  expect(old).toMatchObject({
    turn: 1, wall: null, steps: [{ aborted: true, startTime: 1000, endTime: null, wall: null, output: 10 }],
  });
});

test("an untimed abort after usage preserves the request interval but leaves turn wall unknown", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  answer(fold, 1500, "Answer");
  usage(fold, "used", 2000, "old");
  fold.apply({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "old" } });
  context(fold, 3000, "next");
  expect(fold.statistics.find("used")).toMatchObject({ closed: true, aborted: true, end: null, closeEndUnknown: true });
  const [old] = statisticsOf(load(fold)).turns;
  expect(old).toMatchObject({
    wall: null, steps: [{ startTime: 1000, endTime: 2000, wall: 1000, aborted: true, turnEndUnknown: true }],
  });
});

test("a late untimed abort marks the old turn end unknown after opening the next turn", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  answer(fold, 1500, "Old answer");
  usage(fold, "used", 2000, "old");
  context(fold, 3000, "next");
  fold.apply({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "old" } });
  answer(fold, 3500, "Current answer");
  usage(fold, "next", 4000, "next");
  expect(fold.statistics.find("used")).toMatchObject({ closed: true, aborted: true, end: 2000, closeEndUnknown: true });
  expect(statisticsOf(load(fold)).turns).toMatchObject([
    { turn: 1, wall: null, steps: [{ startTime: 1000, endTime: 2000, wall: 1000, aborted: true, turnEndUnknown: true }] },
    { turn: 2, aborted: false, wall: 1000, steps: [{ endTime: 4000, answer: "Current answer" }] },
  ]);
});

test("a replayed untimed abort preserves a confirmed explicit close after switching turns", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  answer(fold, 1500, "Old answer");
  usage(fold, "used", 2000, "old");
  event(fold, 2200, "turn_aborted", "old");
  expect(statisticsOf(load(fold)).turns[0].wall).toBe(1200);
  context(fold, 3000, "next");
  fold.apply({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "old" } });

  expect(fold.statistics.find("used")).toMatchObject({ closed: true, aborted: true, end: 2200,
    explicitCloseEnd: true, closeEndUnknown: false });
  const [old] = statisticsOf(load(fold)).turns;
  expect(old).toMatchObject({ turn: 1, wall: 1200, steps: [{ startTime: 1000, endTime: 2200, wall: 1200, aborted: true }] });
  expect(old.steps[0]).not.toHaveProperty("turnEndUnknown");
});

test("unknown Codex IDs and their corrections stay unassigned while the active turn owns the context", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "real", "current-model");
  add(fold, "compacted", 1300, { message: "Summary" });
  answer(fold, 1500, "Current answer");
  usage(fold, "unknown", 1600, "other", 7, 777);
  usage(fold, "unknown", 1700, undefined, 9, 779);
  usage(fold, "reported-model", 1800, "another", 3, 800, "own-model");
  expect(fold.contextTokens).toBeNull();
  usage(fold, "real-response", 2000, "real", 20, 125);

  expect(fold.requests).toMatchObject([
    { id: "unknown", turn: 0, usageOnly: true, model: "", usage: { output: 9 } },
    { id: "reported-model", turn: 0, usageOnly: true, model: "own-model" },
    { id: "real-response", turn: 1, response: "Current answer", estimatedModelMs: 1000 },
  ]);
  expect(fold.contextTokens).toBe(125);
  expect(upstreamOf(load(fold)).head.requests).toMatchObject([{ turn: 1, output: 20 }]);
  const { turns } = statisticsOf(load(fold));
  expect(turns.find(({ turn }) => turn === 0)).toMatchObject({ output: 12, compactions: [], events: [], wall: null });
  expect(turns.find(({ turn }) => turn === 1)?.compactions).toHaveLength(1);
  expect(aggregateTotals(turns).output).toBe(32);
});
