"use client";

import Link from "next/link";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { type Bar, inWords, minutes, MODEL, plainName, RESCUES, saving, timeline, until } from "@/lib/rescue";
import { Icon } from "./icon";

const SPEED = 8;
const LINES = RESCUES.map(timeline);
const WHOLE = LINES[0]!;
const LONGEST = Math.max(...LINES.map((l) => l.length));
const colour = (worker: string) => (worker === "worker-a" ? "var(--worker-1)" : "var(--worker-2)");

/** A visitor kills the worker of an agent and sees what happens. Played from recordings of processes that were killed. */
export function Experiment() {
  const [chosen, setChosen] = useState(0); // which recording
  const [now, setNow] = useState(0); // ms of the run
  const [phase, setPhase] = useState<"ready" | "playing" | "paused" | "over">("ready");
  const line = LINES[chosen]!;
  const last = useRef(0);

  useEffect(() => {
    if (phase !== "playing") return;
    let frame = requestAnimationFrame(function tick(time) {
      const passed = last.current === 0 ? 0 : Math.min(200, time - last.current); // a hidden tab does not jump ahead
      last.current = time;
      setNow((ms) => Math.min(line.length, ms + passed * SPEED));
      frame = requestAnimationFrame(tick);
    });
    return () => {
      cancelAnimationFrame(frame);
      last.current = 0;
    };
  }, [phase, line]);
  useEffect(() => {
    if (phase === "playing" && now >= line.length) setPhase("over");
  }, [phase, now, line]);

  const bars = useMemo(() => until(line, now), [line, now]);
  const current = bars.find((b) => b.end === "open");
  const dead = line.killedAt !== null && now >= line.killedAt;
  // Not in the first moment: a double click on "Start" would hit the button that takes its place.
  const target = !dead && phase !== "over" && now > 3000 && current?.worker ? current : null;

  function start() {
    setChosen(0);
    setNow(0);
    setPhase("playing");
  }
  function kill() {
    const index = RESCUES.findIndex((r) => r.killed_in === target!.step);
    setChosen(index);
    // Its worker was killed near the end of the step. Go there, unless the visitor was even later.
    setNow((ms) => Math.max(ms, LINES[index]!.killedAt!));
    setPhase("playing");
  }

  const result = phase === "over" && line.killedAt !== null ? saving(line, WHOLE) : null;
  return (
    <section className="panel experiment" aria-labelledby="experiment-title">
      <div className="experiment-head">
        <div>
          <h2 id="experiment-title">Try it: kill the worker</h2>
          <p className="quiet">The agent’s goal: add up sales.csv by region and save the totals as report.md.</p>
        </div>
        <div className="controls">
          {(phase === "playing" || phase === "paused") && (
            <button type="button" onClick={() => setPhase(phase === "playing" ? "paused" : "playing")}>
              {phase === "playing" ? "Pause" : "Go on"}
            </button>
          )}
          {phase === "ready" && <button type="button" className="primary big" onClick={start}><Icon name="play" />Start the agent</button>}
          {(phase === "playing" || phase === "paused") && (
            <button type="button" className="danger big" disabled={!target} onClick={kill}>
              <Icon name="lost" />{dead ? "worker-a is dead" : "Kill worker-a"}
            </button>
          )}
          {phase === "over" && <button type="button" className="primary big" onClick={start}><Icon name="retry" />Start again</button>}
        </div>
      </div>

      <p className="readout">
        <span className="mono" aria-hidden="true">{minutes(now)}</span>
        <strong role="status">{describe()}</strong>
      </p>

      <ol className="timeline">
        {WHOLE.steps.map((step) => (
          <li key={step.id}>
            <span className="cut">{plainName(step)}</span>
            <span className="track">
              {phase === "ready" && WHOLE.bars.filter((b) => b.step === step.index).map((b) => (
                <span key={b.from} className="block ghost" style={place(b.from, b.to)} />
              ))}
              {phase !== "ready" && bars.filter((b) => b.step === step.index).map((b) => <Block key={b.from} bar={b} />)}
              {dead && RESCUES[chosen]!.killed_in === step.index && (
                <span className="gap" style={place(line.killedAt!, Math.min(now, line.noticedAt!))} />
              )}
            </span>
          </li>
        ))}
      </ol>
      <ul className="legend" aria-label="Legend">
        <li><i style={{ "--c": colour("worker-a") } as CSSProperties} />worker-a</li>
        <li><i style={{ "--c": colour("worker-b") } as CSSProperties} />worker-b</li>
        <li><i className="waiting" />waiting for a person</li>
        <li><i className="gap" />nobody has noticed yet</li>
      </ul>

      {phase === "over" && !result && (
        <p className="notice">Nothing went wrong this time. Start again and kill the worker, at any step you like.</p>
      )}
      {result && <Result {...result} step={plainName(line.steps[RESCUES[chosen]!.killed_in!]!)}
        run={RESCUES[chosen]!.initial.run.id} />}

      <p className="small quiet">
        Shown {SPEED} times faster. These are recordings: {MODEL} worked on the goal on four processor cores, and then a real
        worker process was killed once in each step. Your click picks the recording for the step on screen.
      </p>
    </section>
  );

  function describe(): string {
    if (phase === "ready") return "An agent will work for about two minutes. Kill its worker whenever you like.";
    if (phase === "over") return line.killedAt === null ? "Finished without a crash." : "Finished, in spite of the crash.";
    if (dead && now < line.noticedAt!) return "worker-a is dead. Its lease on the run has to end before another worker may take over.";
    if (!current) return "worker-a picks up the run.";
    const name = plainName(line.steps[current.step]!);
    if (current.worker === null) return `${name}: waits until a person has agreed. No worker is kept busy.`;
    const again = dead && current.step === RESCUES[chosen]!.killed_in ? " again" : "";
    return `${current.worker} works on step ${current.step + 1} of ${line.steps.length}${again}: ${name}`;
  }
}

function place(from: number, to: number): CSSProperties {
  return { left: `${(from / LONGEST) * 100}%`, width: `${((to - from) / LONGEST) * 100}%` };
}

function Block({ bar }: { bar: Bar }) {
  const look = bar.worker === null ? "waiting" : bar.end === "killed" ? "lost" : "";
  return (
    <span className={`block ${look}`}
      style={{ ...place(bar.from, bar.to), "--c": bar.worker ? colour(bar.worker) : undefined } as CSSProperties}>
      {bar.end === "killed" && <Icon name="lost" />}
    </span>
  );
}

function Result({ kept, tokens, ms, rescued, restarted, step, run }: ReturnType<typeof saving> & { step: string; run: string }) {
  const longest = Math.max(rescued, restarted);
  return (
    <div className="result">
      <h3>
        {kept === 0 ? "Nothing was finished yet, so nothing could be saved."
          : `${kept} finished ${kept === 1 ? "step was" : "steps were"} kept. Only “${step}” ran again.`}
      </h3>
      <dl className="compare">
        <div>
          <dt>With YediCan</dt>
          <dd><span className="bar" style={{ width: `${(rescued / longest) * 100}%` }} />{minutes(rescued)}</dd>
        </div>
        <div>
          <dt>Starting over at once</dt>
          <dd><span className="bar other" style={{ width: `${(restarted / longest) * 100}%` }} />{minutes(restarted)}</dd>
        </div>
      </dl>
      <p>
        {kept > 0 && <>The model did not have to read and write {tokens.toLocaleString("en")} tokens again, and{" "}
          {inWords(ms)} of work were not repeated. </>}
        {rescued > restarted && <>Starting over would have been faster here: another worker waits up to 15 seconds before it
          takes over, to be sure that the first one is dead. </>}
        <Link href={`/demo/runs/${run}`}>Look at every event of this run</Link>
      </p>
      <p className="small quiet">The second time is calculated: until the crash, plus the whole run once more.</p>
    </div>
  );
}
