"use client";

import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { buildMap, describeEvent, type Segment, type SegmentEnd } from "@/lib/history";
import type { RunEvent, Step } from "@/lib/types";
import { Icon, type IconName } from "./icon";

const COLOURS = 8;
const PLAY_MS = 650;
const TOP_ROWS = 76; // px, the event numbers and "Held by"

const ENDS: Record<SegmentEnd, { icon: IconName | null; text: string }> = {
  open: { icon: null, text: "still going" },
  succeeded: { icon: "check", text: "finished" },
  retry: { icon: "retry", text: "failed, tried again" },
  failed: { icon: "cross", text: "failed" },
  lost: { icon: "lost", text: "worker lost" },
  approved: { icon: "check", text: "approved" },
  rejected: { icon: "cross", text: "rejected" },
  expired: { icon: "clock", text: "expired" },
  cancelled: { icon: "dash", text: "cancelled" },
};

interface Props {
  events: RunEvent[];
  steps: Step[]; // all of them, also those added after the event on show
  known: Set<string>; // ids of the steps that exist at that event
  seq: number; // the event on show
  replaying: boolean;
  selected: string | null;
  onSeek: (seq: number | null) => void; // null: back to the newest event
  onSelect: (stepId: string) => void;
}

export function RunMap({ events, steps, known, seq, replaying, selected, onSeek, onSelect }: Props) {
  const map = useMemo(() => buildMap(events), [events]);
  const last = map.length;
  const box = useRef<HTMLDivElement>(null);
  const [columnWidth, setColumnWidth] = useState(32);
  const [playing, setPlaying] = useState(false);

  // Columns share the free width, but stay wide enough to hit. A longer run scrolls.
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      const labels = element.querySelector<HTMLElement>(".corner")!.offsetWidth;
      setColumnWidth(Math.min(72, Math.max(26, Math.floor((element.clientWidth - labels) / last))));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [last]);

  useEffect(() => {
    if (!playing) return;
    if (seq >= last) {
      setPlaying(false);
      onSeek(null);
      return;
    }
    const timer = setTimeout(() => onSeek(seq + 1), PLAY_MS);
    return () => clearTimeout(timer);
  }, [playing, seq, last, onSeek]);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const labels = element.querySelector<HTMLElement>(".corner")!.offsetWidth;
    const x = (seq - 1) * columnWidth;
    const free = element.clientWidth - labels;
    if (x < element.scrollLeft) element.scrollLeft = x;
    else if (x + columnWidth > element.scrollLeft + free) element.scrollLeft = x + columnWidth - free;
  }, [seq, columnWidth]);

  useEffect(() => {
    const element = box.current;
    const row = element?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!element || !row) return;
    const { top, bottom } = row.getBoundingClientRect();
    const { top: edge } = element.getBoundingClientRect();
    if (top < edge + TOP_ROWS) element.scrollTop -= edge + TOP_ROWS - top;
    else if (bottom > edge + element.clientHeight) element.scrollTop += bottom - edge - element.clientHeight;
  }, [selected]);

  const seek = (to: number) => {
    setPlaying(false);
    onSeek(to >= last ? null : Math.max(1, to));
  };
  const colour = (worker: string | null) => {
    if (worker === null) return "var(--wait)";
    const slot = map.workers.indexOf(worker);
    return slot < COLOURS ? `var(--worker-${slot + 1})` : "var(--worker-other)";
  };
  const place = (s: Segment, row: number): CSSProperties =>
    ({ gridColumn: `${s.from + 1} / ${s.to + 2}`, gridRow: row, "--c": colour(s.worker) }) as CSSProperties;

  const current = events[seq - 1];
  return (
    <section className="panel" aria-labelledby="map-title">
      <div className="map-head">
        <h2 id="map-title">Run map</h2>
        <div className="controls">
          <button type="button" className={replaying ? "primary" : "invisible"} disabled={!replaying}
            onClick={() => seek(last)}>Back to now</button>
          <button type="button" className="square" aria-label="Previous event" disabled={seq <= 1}
            onClick={() => seek(seq - 1)}><Icon name="back" /></button>
          <button type="button" className="play" disabled={last < 2} onClick={() => {
            if (!playing && seq >= last) onSeek(1);
            setPlaying(!playing);
          }}>
            <Icon name={playing ? "hand" : "play"} />{playing ? "Pause" : "Replay"}
          </button>
          <button type="button" className="square" aria-label="Next event" disabled={!replaying}
            onClick={() => seek(seq + 1)}><Icon name="forward" /></button>
        </div>
      </div>

      <p className="readout" aria-live={playing ? "off" : "polite"}>
        <span className="mono">Event {seq} of {last}</span>
        {current && <strong>{describeEvent(current, steps)}</strong>}
      </p>

      <div className="map-scroll" ref={box}>
        <div className="map" style={{
          "--w": `${columnWidth}px`, gridTemplateColumns: `var(--labels) repeat(${last}, var(--w))`,
        } as CSSProperties}>
          <span className="top-rows" />
          <span className="corner" style={{ gridRow: 1, gridColumn: 1 }}>Event</span>
          <div className="ruler" style={{ gridRow: 1, gridColumn: "2 / -1" }}>
            {events.map((e) => <span key={e.seq} aria-hidden="true">{e.seq}</span>)}
            <input type="range" min={1} max={last} value={seq} aria-label="Event to show"
              aria-valuetext={current && `Event ${seq}: ${describeEvent(current, steps)}`}
              onChange={(e) => seek(Number(e.target.value))} />
          </div>

          <span className="row-label holder" style={{ gridRow: 2, gridColumn: 1 }}>Held by</span>
          {map.holders.map((s) => (
            <span key={s.from} className={`hold ${s.end === "lost" ? "lost" : ""}`} style={place(s, 2)}
              title={`${s.worker}, events ${s.from} to ${s.to}: ${s.end === "lost" ? "lost" : "let go"}`}>
              <span>{s.worker}</span>
            </span>
          ))}

          {steps.map((step, i) => (
            <button key={step.id} type="button" className="row-label" aria-pressed={selected === step.id}
              disabled={!known.has(step.id)} title={known.has(step.id) ? step.name : "Not added yet"}
              style={{ gridRow: i + 3, gridColumn: 1 }} onClick={() => onSelect(step.id)}>
              <span className="mono">{step.index + 1}</span><span className="cut">{step.name}</span>
            </button>
          ))}
          {steps.flatMap((step, i) => (map.steps[step.id] ?? []).map((s) => {
            const who = s.worker === null ? "Waiting for a decision" : `${s.worker}, attempt ${s.attempt}`;
            const { icon, text } = ENDS[s.end];
            return (
              <button key={`${step.id}-${s.from}`} type="button" tabIndex={-1} style={place(s, i + 3)}
                className={`segment ${s.end} ${s.worker === null ? "waiting" : ""}`}
                aria-label={`${step.name}: ${who}, ${text}`} title={`${step.name}: ${who}, ${text}`}
                onClick={() => { onSelect(step.id); seek(s.to); }}>
                {icon && <Icon name={icon} />}
              </button>
            );
          }))}

          {steps.map((step, i) => (
            <span key={step.id} className="line" style={{ gridRow: i + 3, gridColumn: "1 / -1" }} />
          ))}
          {/* Twice, because the first two rows stay on top while the others scroll below them. */}
          {seq < last && ["2", `3 / ${steps.length + 3}`].map((rows, i) => (
            <span key={rows} className={i === 0 ? "future fixed" : "future"}
              style={{ gridRow: rows, gridColumn: `${seq + 2} / -1` }} />
          ))}
          <span className="playhead fixed" style={{ gridRow: "1 / 3", gridColumn: seq + 1 }} />
          <span className="playhead" style={{ gridRow: `3 / ${steps.length + 3}`, gridColumn: seq + 1 }} />
        </div>
      </div>

      <ul className="legend" aria-label="Legend">
        {map.workers.map((w) => (
          <li key={w}><i style={{ "--c": colour(w) } as CSSProperties} />{w}</li>
        ))}
        {Object.values(map.steps).flat().some((s) => s.worker === null) && (
          <li><i className="waiting" />waiting for a person</li>
        )}
        {map.holders.some((h) => h.end === "lost") && <li><Icon name="lost" />worker lost</li>}
      </ul>
    </section>
  );
}
