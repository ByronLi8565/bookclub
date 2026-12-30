interface ScheduleRow {
  id: number;
  callback: string;
  payload: string | null;
  time: number;
}

const wholeSeconds = (ms: number): number => Math.floor(ms / 1000);

/**
 * The state and delayed schedule of the SDK's `Agent`, held in memory. As in
 * agents 0.16.2, due times are whole seconds.
 */
export class Agent<Env, State> {
  initialState!: State;
  private stored?: State;
  private rows: ScheduleRow[] = [];
  private scheduled = 0;

  constructor(
    private readonly ctx: { readonly name: string },
    protected readonly env: Env,
  ) {}

  get name(): string {
    return this.ctx.name;
  }

  get state(): State {
    return this.stored ?? this.initialState;
  }

  setState(state: State): void {
    this.stored = state;
  }

  schedule(delayInSeconds: number, callback: string, payload?: unknown): Promise<void> {
    this.scheduled += 1;
    this.rows.push({
      id: this.scheduled,
      callback,
      payload: JSON.stringify(payload) ?? null,
      time: wholeSeconds(Date.now() + delayInSeconds * 1000),
    });
    return Promise.resolve();
  }

  /** When the next scheduled run is due, in ms, or null when nothing is waiting. */
  nextAlarm(): number | null {
    return this.rows.length === 0 ? null : Math.min(...this.rows.map((row) => row.time)) * 1000;
  }

  async alarm(): Promise<void> {
    const due = this.rows.filter((row) => row.time <= wholeSeconds(Date.now()));
    for (const row of due) {
      // SAFETY: `schedule` names one of this object's own methods, looked up as the SDK does.
      const run = (this as Record<string, unknown>)[row.callback];
      if (typeof run !== "function") throw new Error(`no scheduled method ${row.callback}`);
      await run.call(this, JSON.parse(row.payload ?? "null"));
      this.rows = this.rows.filter(({ id }) => id !== row.id);
    }
  }
}
