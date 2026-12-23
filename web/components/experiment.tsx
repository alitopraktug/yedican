"use client";

import Link from "next/link";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { type Lang, WORDS } from "@/lib/experiment-words";
import { type Bar, minutes, MODEL, RESCUES, saving, timeline, until } from "@/lib/rescue";
import { Icon } from "./icon";

const SPEED = 8;
const LINES = RESCUES.map(timeline);
const WHOLE = LINES[0]!;
const LONGEST = Math.max(...LINES.map((l) => l.length));
const colour = (worker: string) => (worker === "worker-a" ? "var(--worker-1)" : "var(--worker-2)");

/** A visitor kills the worker of an agent and sees what happens. Played from recordings of processes that were killed. */
export function Experiment({ lang }: { lang: Lang }) {
  const w = WORDS[lang];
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
          <h2 id="experiment-title">{w.title}</h2>
          <p className="quiet">{w.goal}</p>
        </div>
        <div className="controls">
          {(phase === "playing" || phase === "paused") && (
            <button type="button" onClick={() => setPhase(phase === "playing" ? "paused" : "playing")}>
              {phase === "playing" ? w.pause : w.goOn}
            </button>
          )}
          {phase === "ready" && <button type="button" className="primary big" onClick={start}><Icon name="play" />{w.start}</button>}
          {(phase === "playing" || phase === "paused") && (
            <button type="button" className="danger big" disabled={!target} onClick={kill}>
              <Icon name="lost" />{dead ? w.dead : w.kill}
            </button>
          )}
          {phase === "over" && <button type="button" className="primary big" onClick={start}><Icon name="retry" />{w.again}</button>}
        </div>
      </div>

      <p className="readout">
        <span className="mono" aria-hidden="true">{minutes(now)}</span>
        <strong role="status">{describe()}</strong>
      </p>

      <ol className="timeline">
        {WHOLE.steps.map((step) => (
          <li key={step.id}>
            <span className="cut">{w.step(step)}</span>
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
      <ul className="legend" aria-label={w.legend}>
        <li><i style={{ "--c": colour("worker-a") } as CSSProperties} />worker-a</li>
        <li><i style={{ "--c": colour("worker-b") } as CSSProperties} />worker-b</li>
        <li><i className="waiting" />{w.person}</li>
        <li><i className="gap" />{w.unnoticed}</li>
      </ul>

      {phase === "over" && !result && (
        <p className="notice">{w.nothing}</p>
      )}
      {result && <Result {...result} w={w} lang={lang} step={w.step(line.steps[RESCUES[chosen]!.killed_in!]!)}
        run={RESCUES[chosen]!.initial.run.id} />}

      <p className="small quiet">
        {w.honest(SPEED, MODEL)}
      </p>
    </section>
  );

  function describe(): string {
    if (phase === "ready") return w.ready;
    if (phase === "over") return line.killedAt === null ? w.finished : w.finishedAnyway;
    if (dead && now < line.noticedAt!) return w.deadNow;
    if (!current) return w.picksUp;
    const name = w.step(line.steps[current.step]!);
    if (current.worker === null) return w.waits(name);
    const again = dead && current.step === RESCUES[chosen]!.killed_in;
    return w.works(current.worker, current.step + 1, line.steps.length, again, name);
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

function Result({ kept, tokens, ms, rescued, restarted, step, run, w, lang }: ReturnType<typeof saving>
  & { step: string; run: string; w: (typeof WORDS)[Lang]; lang: Lang }) {
  const longest = Math.max(rescued, restarted);
  return (
    <div className="result">
      <h3>
        {kept === 0 ? w.nothingKept : w.kept(kept, step)}
      </h3>
      <dl className="compare">
        <div>
          <dt>{w.withUs}</dt>
          <dd><span className="bar" style={{ width: `${(rescued / longest) * 100}%` }} />{minutes(rescued)}</dd>
        </div>
        <div>
          <dt>{w.over}</dt>
          <dd><span className="bar other" style={{ width: `${(restarted / longest) * 100}%` }} />{minutes(restarted)}</dd>
        </div>
      </dl>
      <p>
        {kept > 0 && `${w.spared(tokens.toLocaleString(lang), ms)} `}
        {rescued > restarted && `${w.slower} `}
        <Link href={`/demo/runs/${run}`}>{w.events}</Link>
      </p>
      <p className="small quiet">{w.calculated}</p>
    </div>
  );
}
