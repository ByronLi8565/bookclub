import type { Schedule, ScheduleCriteria } from "agents";

interface ScheduleRow {
  id: string;
  callback: string;
  payload: string | null;
  delayInSeconds: number;
  time: number;
}

const wholeSeconds = (ms: number): number => Math.floor(ms / 1000);

/**
 * The state and delayed schedule of the SDK's `Agent`, held in memory. The
 * schedule keeps what agents 0.16.2 does and callers can trip over: due times
 * are whole seconds, `idempotent` matches any row with the same callback and
 * payload, and a run's own row stays until its callback returns.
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

  schedule(
    delayInSeconds: number,
    callback: string,
    payload?: unknown,
    options?: { idempotent?: boolean },
  ): Promise<void> {
    const stored = JSON.stringify(payload) ?? null;
    const same = (row: ScheduleRow) => row.callback === callback && row.payload === stored;
    if (options?.idempotent && this.rows.some(same)) return Promise.resolve();
    this.scheduled += 1;
    this.rows.push({
      id: String(this.scheduled),
      callback,
      payload: stored,
      delayInSeconds,
      time: wholeSeconds(Date.now() + delayInSeconds * 1000),
    });
    return Promise.resolve();
  }

  listSchedules({ timeRange }: ScheduleCriteria = {}): Promise<Schedule<unknown>[]> {
    const start = wholeSeconds(timeRange?.start?.getTime() ?? 0);
    const end = wholeSeconds(timeRange?.end?.getTime() ?? Number.MAX_SAFE_INTEGER);
    return Promise.resolve(
      this.rows
        .filter((row) => row.time >= start && row.time <= end)
        .map(({ payload, ...row }) => ({
          ...row,
          type: "delayed",
          payload: JSON.parse(payload ?? "null"),
        })),
    );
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

/** Stands in for a Durable Object namespace: one object per name. */
export interface Namespace {
  named(name: string): object;
}

export const getAgentByName = (namespace: Namespace, name: string): Promise<object> =>
  new Promise((resolve) => {
    resolve(namespace.named(name));
  });
