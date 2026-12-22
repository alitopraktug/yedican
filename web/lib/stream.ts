import type { Client } from "./client.ts";
import type { RunEvent } from "./types.ts";

export type StreamStatus = "connecting" | "live" | "reconnecting" | "finished";

const PAGE = 500;
const CHECK_MS = 20_000;

/**
 * Delivers every event of a run once and in order, following "Rules for clients" in docs/API.md.
 *
 * It first reads the history, then listens. After a gap it reads the missing part from the server and ignores the
 * socket meanwhile: whatever arrives in that time is part of what it reads.
 *
 * A socket can also die without a word, for example when the server hangs. Reading again now and then shows that.
 */
export class RunStream {
  lastSeq = 0;
  private highestSeen = 0;
  private catchingUp = false;
  private stopped = false;
  private failures = 0;
  private closeSocket: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checks: ReturnType<typeof setInterval> | undefined;
  private readonly client: Pick<Client, "getEvents" | "openStream">;
  private readonly runId: string;
  private readonly onEvents: (events: RunEvent[]) => void;
  private readonly onStatus: (status: StreamStatus) => void;
  private readonly retryDelay: (failures: number) => number;
  private readonly checkMs: number;

  constructor(
    client: Pick<Client, "getEvents" | "openStream">,
    runId: string,
    onEvents: (events: RunEvent[]) => void,
    onStatus: (status: StreamStatus) => void,
    retryDelay = (failures: number) => Math.min(15_000, 1000 * 2 ** (failures - 1)) * (0.75 + Math.random() / 2),
    checkMs = CHECK_MS,
  ) {
    this.client = client;
    this.runId = runId;
    this.onEvents = onEvents;
    this.onStatus = onStatus;
    this.retryDelay = retryDelay;
    this.checkMs = checkMs;
  }

  async start(): Promise<void> {
    this.onStatus("connecting");
    this.checks = setInterval(() => {
      if (this.closeSocket && !this.catchingUp) void this.catchUp();
    }, this.checkMs);
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.checks);
    this.closeSocket?.();
    this.closeSocket = null;
  }

  private async connect(): Promise<void> {
    if (!(await this.catchUp()) || this.stopped) return;
    let current = true; // events of an older socket must not be mixed with a newer one
    const close = this.client.openStream(this.runId, this.lastSeq, {
      onOpen: () => {
        if (!current || this.stopped) return;
        this.failures = 0;
        this.onStatus("live");
      },
      onEvent: (event) => {
        if (current && !this.stopped) this.receive(event);
      },
      onClose: () => {
        if (!current || this.stopped) return;
        current = false;
        this.closeSocket = null;
        this.retry();
      },
    });
    this.closeSocket = () => {
      current = false;
      close();
    };
    if (this.stopped) this.closeSocket();
  }

  private receive(event: RunEvent): void {
    this.highestSeen = Math.max(this.highestSeen, event.seq);
    if (this.catchingUp || event.seq <= this.lastSeq) return;
    if (event.seq === this.lastSeq + 1) this.deliver([event]);
    else void this.catchUp();
  }

  /** Read events until nothing is missing. Returns false if the stream ended or has to reconnect. */
  private async catchUp(): Promise<boolean> {
    this.catchingUp = true;
    try {
      for (;;) {
        const page = await this.client.getEvents(this.runId, this.lastSeq, PAGE);
        if (this.stopped) return false;
        const before = this.lastSeq;
        const next: RunEvent[] = [];
        for (const event of page.items) {
          if (event.seq === this.lastSeq + next.length + 1) next.push(event);
        }
        if (next.length > 0) this.deliver(next);
        if (this.stopped) return false;
        if (this.lastSeq >= Math.max(page.last_seq, this.highestSeen)) return true;
        if (this.lastSeq === before) throw new Error("the server announced events that it did not return");
      }
    } catch {
      if (!this.stopped) {
        this.closeSocket?.();
        this.closeSocket = null;
        this.retry();
      }
      return false;
    } finally {
      this.catchingUp = false;
    }
  }

  private deliver(events: RunEvent[]): void {
    this.lastSeq = events[events.length - 1]!.seq;
    this.onEvents(events);
    if (events.some((e) => e.type === "run_finished")) {
      this.stop();
      this.onStatus("finished");
    }
  }

  private retry(): void {
    this.failures += 1;
    this.onStatus("reconnecting");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.connect(), this.retryDelay(this.failures));
  }
}
