export interface PageTarget { agentId: string; mode: string; preview?: boolean }
interface LoaderOptions {
  read(target: PageTarget, signal: AbortSignal): Promise<unknown>;
  accept(target: PageTarget, result: any): void;
  error(error: unknown): void;
  interval?: number;
}

/** One active read per document; selection changes supersede old responses. */
export class PageLoader {
  private target: PageTarget | null = null;
  private visible = true;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: AbortController | null = null;
  private pendingRefresh = false;
  constructor(private options: LoaderOptions) {}
  configure(target: PageTarget) {
    if (this.target?.agentId === target.agentId && this.target.mode === target.mode && this.target.preview === target.preview) return;
    this.stopRead(); this.target = target;
    this.refresh();
  }
  visibility(visible: boolean) {
    if (this.visible === visible) return;
    this.visible = visible;
    this.stopRead();
    if (visible) this.refresh();
  }
  refresh(queueIfPending = false) {
    if (!this.visible || !this.target) return;
    if (this.pending) {
      if (queueIfPending) this.pendingRefresh = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const target = this.target, generation = this.generation;
    if (target.mode === "settings" || target.mode === "insights") return;
    const controller = new AbortController();
    this.pending = controller;
    void this.options.read(target, controller.signal).then((result) => {
      if (!controller.signal.aborted && generation === this.generation) this.options.accept(target, result);
    }).catch((error) => {
      if (!controller.signal.aborted && generation === this.generation) this.options.error(error);
    }).finally(() => {
      if (generation !== this.generation) return;
      this.pending = null;
      if (this.pendingRefresh) {
        this.pendingRefresh = false;
        this.refresh();
        return;
      }
      if (this.visible && !target.preview) this.timer = setTimeout(() => { this.timer = null; this.refresh(); }, this.options.interval ?? 5000);
    });
  }
  private stopRead() {
    this.generation++;
    this.pendingRefresh = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending?.abort(); this.pending = null;
  }
  dispose() { this.stopRead(); this.target = null; }
}
