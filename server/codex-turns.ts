import { stringBytes, stringIndexBytes } from "./value";

type StartKind = "task_started" | "turn_context";
type Start = { kind: "start"; turn: number; opened: boolean; switched: boolean; previousTurn: number; stale: boolean };
type Close = { kind: "close"; turn: number; stale: boolean };
type Usage = { kind: "usage"; turn: number; stale: boolean; isCorrection: boolean; resolvedModel: string;
  reassignedFrom?: number; reportedModel?: string };
type ResponseTurn = { turn: number; confirmed: boolean; reportedModel?: string };
export type CodexTurnEvent = Start | Close | Usage;

/** Routes lifecycle events and usage to stable, session-local turn numbers. */
export class CodexTurnRouter {
  currentTurn = 0;
  private nextTurn = 1;
  private openTurn = false;
  private currentHasRealId = false;
  private openedBy: StartKind | "usage" | "user" | null = null;
  private hadActivity = false;
  private hadUsage = false;
  private currentTurnStartAt = 0;
  private lastClosedEndAt = 0;
  private turnWindows = new Map<number, { start: number; end?: number }>();
  private pendingNextModel = "";
  private provisionalModel = false;
  private idToTurn = new Map<string, number>();
  private unknownClosedIds = new Set<string>();
  private closedTurns = new Set<number>();
  private turnModels = new Map<number, string | null>();
  private pendingIdModels = new Map<string, string | null>();
  private pendingResponseModels = new Map<string, string | null>();
  private responseToTurn = new Map<string, ResponseTurn>();

  get activeOpen() { return this.openTurn; }
  get nextTurnNumber() { return this.nextTurn; }

  get residentBytes() {
    let bytes = 384 + stringBytes(this.pendingNextModel) + stringIndexBytes(this.idToTurn.keys()) + stringIndexBytes(this.unknownClosedIds)
      + stringIndexBytes(this.responseToTurn.keys()) + this.idToTurn.size * 8 + this.responseToTurn.size * 64
      + this.closedTurns.size * 40 + this.turnWindows.size * 80;
    for (const response of this.responseToTurn.values()) bytes += stringBytes(response.reportedModel);
    for (const model of this.turnModels.values()) bytes += 64 + stringBytes(model);
    for (const models of [this.pendingIdModels, this.pendingResponseModels]) {
      bytes += stringIndexBytes(models.keys());
      for (const model of models.values()) bytes += 8 + stringBytes(model);
    }
    return bytes;
  }

  private mergeModel<K>(map: Map<K, string | null>, key: K, model: string | null) {
    const previous = map.get(key);
    if (previous === undefined) map.set(key, model);
    else if (previous !== null && previous !== model) map.set(key, null);
  }

  private bindId(rawId: string, turn: number) {
    if (!rawId || turn <= 0) return;
    this.idToTurn.set(rawId, turn);
    this.unknownClosedIds.delete(rawId);
    const staged = this.pendingIdModels.get(rawId);
    if (staged !== undefined) {
      this.pendingIdModels.delete(rawId);
      this.mergeModel(this.turnModels, turn, staged);
    }
  }

  private open(kind: StartKind | "usage" | "user", rawId: string, at: number, model = "", known?: number) {
    this.currentTurn = known ?? this.nextTurn++;
    this.openTurn = true;
    this.openedBy = kind;
    this.hadActivity = false;
    this.hadUsage = false;
    this.currentTurnStartAt = 0;
    this.recordStart(at);
    this.currentHasRealId = rawId !== "";
    this.bindId(rawId, this.currentTurn);
    this.provisionalModel = !model && this.pendingNextModel !== "";
    if (this.provisionalModel) this.turnModels.set(this.currentTurn, this.pendingNextModel);
    else this.observeTurnModel(this.currentTurn, model);
    this.pendingNextModel = "";
  }

  private recordStart(at: number) {
    if (this.currentTurnStartAt === 0 && Number.isFinite(at) && at > 0) {
      this.currentTurnStartAt = at;
      this.turnWindows.set(this.currentTurn, { start: at });
    }
  }

  onStart(kind: StartKind, rawId: string, model: string, at: number): Start {
    const known = rawId ? this.idToTurn.get(rawId) : undefined;
    if (rawId && (this.unknownClosedIds.has(rawId) || known !== undefined && this.closedTurns.has(known))) {
      if (known !== undefined) this.observeTurnModel(known, model);
      else if (model) this.mergeModel(this.pendingIdModels, rawId, model);
      return { kind: "start", turn: known ?? 0, opened: false, switched: false, previousTurn: 0, stale: true };
    }
    // A cropped log can identify the first user turn after its reply has begun.
    const firstContext = this.currentTurn === 1 && this.openedBy === "user" && kind === "turn_context" && !this.hadUsage;
    const pairsWithAnonymous = this.activeOpen && !this.currentHasRealId && (!this.hadActivity || firstContext)
      && rawId !== "" && known === undefined && this.openedBy !== null && this.openedBy !== kind;
    const confirmsUserStart = this.activeOpen && !this.currentHasRealId && !this.hadActivity && this.openedBy === "user" && !rawId;
    if (pairsWithAnonymous) {
      this.bindId(rawId, this.currentTurn);
      this.currentHasRealId = true;
    }
    const same = this.activeOpen && (rawId ? pairsWithAnonymous || known === this.currentTurn : confirmsUserStart || kind === "turn_context");
    const previousTurn = this.activeOpen && !same ? this.currentTurn : 0;
    if (!same) {
      if (previousTurn > 0) this.closedTurns.add(previousTurn);
      this.open(kind, rawId, at, model, known);
    } else {
      this.recordStart(at);
      if (confirmsUserStart) this.openedBy = kind;
      this.observeActiveModel(model);
    }
    return { kind: "start", turn: this.currentTurn, opened: !same,
      switched: previousTurn > 0 && previousTurn !== this.currentTurn, previousTurn, stale: false };
  }

  onUser(at: number): Start | null {
    const previousTurn = this.historicalTurnAt(at);
    if (previousTurn !== undefined) {
      return { kind: "start", turn: previousTurn, opened: false, switched: false, previousTurn: 0, stale: true };
    }
    if (this.activeOpen) return null;
    this.open("user", "", at);
    return { kind: "start", turn: this.currentTurn, opened: true, switched: false, previousTurn: 0, stale: false };
  }

  historicalTurnAt(at: number): number | undefined {
    if (!(at > 0)) return undefined;
    if (this.activeOpen && this.currentTurnStartAt > 0) {
      return at < this.currentTurnStartAt ? this.turnForOldTimestamp(at, false) : undefined;
    }
    if (at <= this.lastClosedEndAt) return this.turnForOldTimestamp(at, true);
  }

  private turnForOldTimestamp(at: number, requireClosedEnd: boolean): number {
    let latest = 0;
    for (const [turn, window] of this.turnWindows) {
      if (turn <= latest || this.activeOpen && turn === this.currentTurn) continue;
      if (requireClosedEnd && window.end === undefined) continue;
      if (window.start > 0 && at >= window.start && (window.end === undefined || at <= window.end)) latest = turn;
    }
    return latest;
  }

  markActivity() {
    if (this.activeOpen) {
      this.hadActivity = true;
      this.provisionalModel = false;
    }
  }

  onClose(rawId: string, at: number): Close {
    const known = rawId ? this.idToTurn.get(rawId) : undefined;
    if (this.activeOpen && (!rawId || known === this.currentTurn
      || known === undefined && !this.currentHasRealId && !this.unknownClosedIds.has(rawId))) {
      this.bindId(rawId, this.currentTurn);
      this.currentHasRealId ||= rawId !== "";
      this.closeTurn(this.currentTurn, at);
      this.openTurn = false;
      this.provisionalModel = false;
      return { kind: "close", turn: this.currentTurn, stale: false };
    }
    if (known !== undefined) this.closeTurn(known, at);
    else if (rawId) this.unknownClosedIds.add(rawId);
    return { kind: "close", turn: known ?? 0, stale: true };
  }

  private closeTurn(turn: number, at: number) {
    this.closedTurns.add(turn);
    const window = this.turnWindows.get(turn);
    const start = window?.start ?? 0;
    if (Number.isFinite(at) && at > 0 && at >= start && window?.end === undefined) {
      this.turnWindows.set(turn, { start, end: at });
      this.lastClosedEndAt = Math.max(this.lastClosedEndAt, at);
    }
  }

  onLegacyUsage(id: string, at: number, model = ""): Usage {
    const historical = this.historicalTurnAt(at);
    if (historical === undefined && !this.activeOpen) this.open("usage", "", at, model);
    const owner = { turn: historical ?? this.currentTurn, confirmed: historical === undefined };
    this.responseToTurn.set(id, owner);
    return this.usageOf(owner, false, id, "", model);
  }

  onUsage(responseId: string, rawId: string, model: string, at: number): Usage {
    const existing = responseId ? this.responseToTurn.get(responseId) : undefined;
    const known = rawId ? this.idToTurn.get(rawId) : undefined;
    if (existing !== undefined) {
      if (!existing.confirmed && known !== undefined && known > 0) {
        const owner = { turn: known, confirmed: true };
        this.responseToTurn.set(responseId, owner);
        const staged = this.pendingResponseModels.get(responseId);
        if (staged !== undefined) {
          this.pendingResponseModels.delete(responseId);
          this.mergeModel(this.turnModels, known, staged);
        }
        return { ...this.usageOf(owner, true, responseId, rawId, model),
          reassignedFrom: existing.turn, reportedModel: model || existing.reportedModel };
      }
      if (existing.confirmed && rawId && known === undefined) {
        this.bindId(rawId, existing.turn);
        if (this.activeOpen && existing.turn === this.currentTurn) this.currentHasRealId = true;
      }
      return this.usageOf(existing, true, responseId, rawId, model);
    }
    const historical = rawId ? undefined : this.historicalTurnAt(at);
    let turn = known ?? historical ?? 0;
    if (known === undefined && historical === undefined
      && !(rawId && (this.unknownClosedIds.has(rawId) || this.activeOpen && this.currentHasRealId))) {
      if (!this.activeOpen) this.open("usage", rawId, at, model);
      else if (rawId) {
        this.bindId(rawId, this.currentTurn);
        this.currentHasRealId = true;
      }
      turn = this.currentTurn;
    }
    const owner = { turn, confirmed: turn > 0 && historical === undefined };
    if (responseId) this.responseToTurn.set(responseId, owner);
    return this.usageOf(owner, false, responseId, rawId, model);
  }

  private usageOf(owner: ResponseTurn, isCorrection: boolean, responseId: string, rawId: string, model: string): Usage {
    const { turn } = owner;
    if (owner.confirmed) this.observeTurnModel(turn, model);
    else if (model) {
      if (turn === 0 && rawId) this.mergeModel(this.pendingIdModels, rawId, model);
      if (responseId) {
        owner.reportedModel = model;
        this.mergeModel(this.pendingResponseModels, responseId, model);
      }
    }
    const stale = turn === 0 || !this.activeOpen || turn !== this.currentTurn || this.closedTurns.has(turn);
    if (!stale) {
      this.hadUsage = true;
      this.markActivity();
    }
    return { kind: "usage", turn, stale, isCorrection, resolvedModel: model || this.modelOf(turn) };
  }

  observeTurnModel(turn: number, model: string) {
    if (turn > 0 && model) this.mergeModel(this.turnModels, turn, model);
  }

  private observeActiveModel(model: string) {
    if (!model) return;
    if (this.provisionalModel && !this.hadActivity) {
      this.turnModels.set(this.currentTurn, model);
      this.provisionalModel = false;
    } else this.observeTurnModel(this.currentTurn, model);
  }

  observeAppliedModel(model: string) {
    if (!model) return;
    if (this.activeOpen) this.observeActiveModel(model);
    else this.pendingNextModel = model;
  }

  modelOf(turn: number) { return this.turnModels.get(turn) ?? ""; }
}
