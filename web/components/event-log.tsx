import { clock, dateTime, pretty } from "@/lib/format";
import { describeEvent } from "@/lib/history";
import type { RunEvent, Step } from "@/lib/types";

const LOUD: Partial<Record<RunEvent["type"], string>> = {
  worker_lost: "bad", step_failed: "bad", run_resumed: "good", approval_requested: "warn",
};

export function EventLog({ events, steps, seq, onSeek }: {
  events: RunEvent[]; steps: Step[]; seq: number; onSeek: (seq: number) => void;
}) {
  return (
    <section className="panel" aria-labelledby="log-title">
      <div className="panel-head"><h2 id="log-title">Events</h2></div>
      <ol className="log">
        {events.map((event) => (
          <li key={event.seq} className={event.seq > seq ? "later" : event.seq === seq ? "current" : undefined}>
            <button type="button" onClick={() => onSeek(event.seq)}
              aria-current={event.seq === seq ? "step" : undefined}>
              <span className="mono seq">{event.seq}</span>
              <span className={LOUD[event.type]}>{describeEvent(event, steps)}</span>
              <time className="mono" dateTime={event.at} title={dateTime(event.at)}>{clock(event.at)}</time>
            </button>
            <details>
              <summary>{event.type}</summary>
              <pre>{pretty(event.data)}</pre>
            </details>
          </li>
        ))}
      </ol>
    </section>
  );
}
