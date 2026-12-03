import { expect, test } from "vitest";
import { ContextFold } from "../server/fold";
import { statisticsOf } from "../server/statistics";
import { upstreamOf, type Loaded } from "../server/upstream";
import type { Agent } from "../shared/contracts";
import { aggregateTotals } from "../shared/core/stats-aggregate";

const agent: Agent = {
  id: "session", workspaceId: null, parentId: null, title: "Fixture", cwd: "/project",
  provider: "codex", model: "", sessionId: null, createdAt: 1000, updatedAt: 62_000, running: false, archived: false,
};

const add = (fold: ContextFold, type: string, timestamp: number | undefined, payload: object) =>
  fold.apply({ type, timestamp, payload });
const context = (fold: ContextFold, at: number, turn: string, model?: string) =>
  add(fold, "turn_context", at, { turn_id: turn, model });
const event = (fold: ContextFold, at: number, type: string, turn: string) =>
  add(fold, "event_msg", at, { type, turn_id: turn });
const message = (fold: ContextFold, at: number | undefined, role: "user" | "assistant", text: string) =>
  add(fold, "response_item", at, { type: "message", role, content: [{ type: "text", text }] });
const modern = (fold: ContextFold, at: number, response_id: string, turn_id?: string, output = 20, input = 100, model?: string) =>
  add(fold, "token_usage_record", at, { response_id, turn_id, model, usage: { input_tokens: input, output_tokens: output } });
const legacy = (fold: ContextFold, at: number | undefined, info: object) =>
  add(fold, "event_msg", at, { type: "token_count", info });
const load = (fold: ContextFold): Loaded => ({
  agent, fold, requests: fold.requests, summary: fold.summary(agent), revision: fold.revision,
});
const turnsOf = (fold: ContextFold) => statisticsOf(load(fold)).turns;

test("late legacy usage and duplicate snapshots preserve the current context window", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  message(fold, 1500, "assistant", "Old answer");
  event(fold, 2000, "task_completed", "old");
  context(fold, 60_000, "next");
  message(fold, 60_500, "assistant", "Next answer");
  const current = { last_token_usage: { input_tokens: 80_000, output_tokens: 20 } };
  legacy(fold, 61_000, { ...current, model_context_window: 400_000 });
  const expectProjection = (output: number) => {
    expect(fold).toMatchObject({ contextTokens: 80_000, contextWindow: 400_000 });
    const { head } = upstreamOf(load(fold));
    expect(head).toMatchObject({ contextWindow: 400_000, last: { prompt: 80_000 }, generatedAnswerTokens: output });
    expect(fold.meter.stats.outputTokens).toBe(output);
  };
  expectProjection(20);

  const late = { last_token_usage: { input_tokens: 777, output_tokens: 10 }, model_context_window: 128_000 };
  legacy(fold, 1900, late);
  expectProjection(30);
  legacy(fold, 1900, late);
  expectProjection(30);
  add(fold, "event_msg", 61_000, { type: "token_count", info: current, model_context_window: 128_000 });
  expectProjection(30);
  legacy(fold, 61_001, { ...current, model_context_window: 128_000 });
  expectProjection(30);
  modern(fold, 62_000, "modern", "next", 5, 80_000);
  legacy(fold, 1800, late);
  expectProjection(35);
});

test("legacy snapshot identity survives a revised turn window and reordered JSON fields", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  context(fold, 60_000, "next");
  const original = { last_token_usage: { input_tokens: 100, output_tokens: 10 } };
  legacy(fold, 2500, original);
  expect(fold.requests[0]).toMatchObject({ turn: 1, usage: { output: 10 } });

  event(fold, 2000, "task_completed", "old");
  expect(fold.meter.codexTurns.historicalTurnAt(2500)).toBe(0);
  legacy(fold, 2500, original);
  legacy(fold, 2500, { last_token_usage: { output_tokens: 10, input_tokens: 100 } });
  message(fold, 60_500, "assistant", "Next answer");
  legacy(fold, 61_000, { last_token_usage: { input_tokens: 100, output_tokens: 20 } });
  legacy(fold, 61_001, { last_token_usage: { output_tokens: 20, input_tokens: 100 } });

  expect(fold.requests).toMatchObject([
    { turn: 1, usage: { output: 10 } },
    { turn: 2, response: "Next answer", usage: { output: 20 } },
  ]);
  expect(fold.meter.stats.outputTokens).toBe(30);
  expect(aggregateTotals(turnsOf(fold)).output).toBe(30);
});

test.each([
  ["legacy", true], ["legacy", false], ["modern", true], ["modern", false],
] as const)("%s old usage is isolated around a timed start after an untimed user (before start: %s)", (format, beforeStart) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  message(fold, 1500, "assistant", "Old answer");
  event(fold, 2000, "task_completed", "old");
  message(fold, undefined, "user", "Next prompt");
  const start = () => {
    event(fold, 60_000, "task_started", "next");
    expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "start", turn: 2, opened: false });
    message(fold, 60_500, "assistant", "Next answer");
  };
  if (!beforeStart) start();
  if (format === "legacy") legacy(fold, 1900, { last_token_usage: { input_tokens: 777, output_tokens: 10 } });
  else modern(fold, 1900, "late", undefined, 10, 777);
  expect(fold.meter.lastCodexEvent).toMatchObject({ kind: "usage", turn: 1, stale: true });
  expect(fold.contextTokens).toBeNull();
  if (beforeStart) start();
  expect(fold.meter.codexTurns.historicalTurnAt(3000)).toBe(0);
  modern(fold, 61_000, "next", "next");

  expect(fold.requests).toMatchObject([
    { turn: 1, response: "Old answer", usage: { input: 777, output: 10 } },
    { turn: 2, time: 60_000, duration: 1000, estimatedModelMs: 1000, prompt: "Next prompt", response: "Next answer" },
  ]);
  expect(fold.contextTokens).toBe(100);
});

test.each([false, true])("a confirmed correction takes over the active draft (old snapshot compacted: %s)", (compacted) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  message(fold, 1500, "assistant", "Old answer");
  event(fold, 2000, "task_completed", "old");
  if (compacted) add(fold, "compacted", 3000, { message: "Summary" });
  message(fold, 60_000, "user", "Next prompt");
  context(fold, 60_000, "next", "new-model");
  message(fold, 60_500, "assistant", "Next answer");
  modern(fold, 1900, "response", undefined, 10, 777);
  expect(fold.requests[0]).toMatchObject({ turn: 1, model: "old-model", usage: { output: 10 } });
  const oldSpan = fold.statistics.find("response")!;
  expect(oldSpan.id.startsWith("usage:")).toBe(compacted);
  expect(fold.contextTokens).toBeNull();
  modern(fold, 61_000, "response", "next", 20, 125);

  expect(fold.requests).toMatchObject([{ turn: 2, time: 60_000, usageAt: 61_000, duration: 1000,
    estimatedModelMs: 1000, model: "new-model", response: "Next answer", prompt: "Next prompt", usage: { output: 20 } }]);
  expect(fold.requests[0]).not.toHaveProperty("usageOnly");
  expect(fold.contextTokens).toBe(125);
  expect(fold.meter.stats).toMatchObject({ turns: 1, steps: 1, outputTokens: 20, modelMs: 1000 });
  expect(fold.statistics.find("response")).toMatchObject({ turn: 2 });
  if (compacted) expect(fold.statistics.find(oldSpan.id)).toBeUndefined();
  else expect(fold.statistics.find(oldSpan.id)).not.toHaveProperty("requestId");
  expect(turnsOf(fold).find(({ turn }) => turn === 1)?.steps).toMatchObject([{ answer: "Old answer", output: null }]);
  expect(turnsOf(fold).find(({ turn }) => turn === 2)?.steps).toMatchObject([
    { answer: "Next answer", output: 20, startTime: 60_000, endTime: 61_000 },
  ]);

  modern(fold, 61_100, "response", "old", 21, 130);
  expect(fold.requests).toMatchObject([{ turn: 2, response: "Next answer", usage: { output: 21 } }]);
  expect(fold.contextTokens).toBe(130);
});

test.each([undefined, "reported-model"])("a correction moves historical usage and its model to the confirmed old turn (%s)", (reported) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "first", "first-model");
  message(fold, 1500, "assistant", "First answer");
  event(fold, 2000, "task_completed", "first");
  context(fold, 3000, "second", "second-model");
  event(fold, 4000, "task_completed", "second");
  context(fold, 60_000, "current");
  message(fold, 60_500, "assistant", "Current answer");
  modern(fold, 1900, "late", undefined, 10, 777, reported);
  modern(fold, 60_700, "late", "second", 12, 777);

  expect(fold.requests[0]).toMatchObject({ turn: 2, usageOnly: true, time: 0, response: "", duration: null,
    model: reported ?? "second-model", usage: { output: 12 } });
  expect(fold.meter.codexTurns.modelOf(1)).toBe("first-model");
  expect(fold.statistics.find("late")).toMatchObject({ turn: 2, rawTurn: 2 });
  expect(fold.contextTokens).toBeNull();
  modern(fold, 61_000, "current", "current");
  expect(fold.requests[1]).toMatchObject({ response: "Current answer", duration: 1000 });
  expect(aggregateTotals(turnsOf(fold)).output).toBe(32);
});

test("a relocated step owns context pressure by its current sequence across compaction", () => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old");
  event(fold, 2000, "task_completed", "old");
  context(fold, 60_000, "next");
  modern(fold, 1900, "tentative", undefined, 10, 777);
  modern(fold, 61_000, "earlier", "next", 10, 100);
  add(fold, "compacted", 61_500, { message: "Summary" });
  message(fold, 62_000, "user", "Latest prompt");
  message(fold, 62_500, "assistant", "Latest answer");
  modern(fold, 63_000, "tentative", "next", 20, 125);
  expect(fold.requests[0]).toMatchObject({ response: "Latest answer", duration: 1000 });
  expect(fold.contextTokens).toBe(125);
  modern(fold, 63_100, "earlier", "next", 10, 999);
  expect(fold.contextTokens).toBe(125);
  modern(fold, 63_200, "tentative", "next", 21, 130);
  expect(fold.contextTokens).toBe(130);

  const { head } = upstreamOf(load(fold));
  expect(head.requests).toMatchObject([
    { turn: 2, step: 1, seq: fold.requests[1].seq },
    { turn: 2, step: 2, seq: fold.requests[0].seq },
  ]);
  expect(head.events.find(({ kind }) => kind === "compaction")).toMatchObject({
    fromTurn: 2, fromStep: 1, turn: 2, step: 2,
  });
  expect(turnsOf(fold).find(({ turn }) => turn === 2)?.steps).toMatchObject([{ step: 1 }, { step: 2, answer: "Latest answer" }]);
});

test.each([false, true])("a moved tentative reply releases the old snapshot until context reset (compacted: %s)", (compacted) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "old", "old-model");
  message(fold, 1500, "assistant", "Old answer");
  event(fold, 2000, "task_completed", "old");
  modern(fold, 1900, "tentative", undefined, 10, 777);
  expect(fold.requests[0]).toMatchObject({ turn: 1, response: "Old answer", duration: 1000 });
  if (compacted) add(fold, "compacted", 3000, { message: "Summary" });
  context(fold, 60_000, "next", "new-model");
  message(fold, 60_500, "assistant", "Next answer");
  modern(fold, 61_000, "tentative", "next");
  modern(fold, 61_500, "actual-old", "old");

  expect(fold.requests[0]).toMatchObject({ turn: 2, response: "Next answer", duration: 1000 });
  const turns = turnsOf(fold);
  const old = turns.find(({ turn }) => turn === 1)!;
  if (compacted) {
    expect(fold.requests[1]).toMatchObject({ turn: 1, usageOnly: true, response: "" });
    expect(old.steps).toMatchObject([{ answer: "Old answer", output: null }, { output: 20, usageOnly: true }]);
  } else {
    expect(fold.requests[1]).toMatchObject({ turn: 1, response: "Old answer", time: 1000, duration: 1000, model: "old-model" });
    expect(old.steps).toMatchObject([{ answer: "Old answer", output: 20, startTime: 1000, endTime: 2000 }]);
  }
  expect(aggregateTotals(turns).output).toBe(40);
  expect(fold.contextTokens).toBe(100);
});

test.each([false, true])("an untimed lower cumulative snapshot preserves the baseline (exact usage: %s)", (exact) => {
  const fold = new ContextFold("codex");
  context(fold, 1000, "one");
  legacy(fold, 2000, { total_token_usage: { output_tokens: 20 } });
  legacy(fold, 4000, { total_token_usage: { output_tokens: 40 } });
  legacy(fold, undefined, { total_token_usage: { output_tokens: 30 },
    ...(exact ? { last_token_usage: { output_tokens: 7 } } : {}) });
  legacy(fold, 5000, { total_token_usage: { output_tokens: 55 } });

  expect(fold.requests.map((request) => request.usage.output)).toEqual(exact ? [20, 20, 7, 15] : [20, 20, 15]);
  expect(fold.meter.stats.outputTokens).toBe(exact ? 62 : 55);
  if (exact) expect(fold.requests[2].usageSources?.output).toBe("reported");
});
