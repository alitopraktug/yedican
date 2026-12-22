import type { Metadata } from "next";
import Link from "next/link";
import { Experiment } from "@/components/experiment";
import { Status } from "@/components/status";
import { SOURCE } from "@/components/top";
import { RECORDINGS } from "@/lib/demo-client";

const TITLE = "AI agents that survive a crash";
const ABOUT = "YediCan records every step an AI agent takes. When the machine under it dies, another one continues.";
export const metadata: Metadata = {
  title: { absolute: `YediCan: ${TITLE}` }, description: ABOUT, openGraph: { title: `YediCan: ${TITLE}`, description: ABOUT },
};

const SITUATIONS: [scenario: string, title: string, text: string][] = [
  ["waiting_approval", "A person has to agree", "The run pauses before it pays. Approve or reject it yourself."],
  ["worker_lost_and_resumed", "A worker dies while it pays",
    "The payment is sent again with the same key, so the receiver can tell that it is the same one."],
  ["handed_over", "A new version is installed",
    "The old worker finishes its step and hands the run over. Nothing runs twice."],
  ["retry_after_failure", "The model does not answer", "The step is tried again, and the budget counts both tries."],
  ["budget_exceeded", "The budget is used up", "The run stops before the step that would cost too much, not after it."],
  ["worker_crash_limit", "One step kills every worker", "After five workers the run is given up, so it cannot take down all."],
];

export default function DemoHome() {
  return (
    <>
      <header className="hero">
        <h1>{TITLE}</h1>
        <p>
          YediCan records every step an agent takes. When the machine under it dies, another one continues after the last
          finished step.
        </p>
      </header>

      <Experiment />

      <section aria-labelledby="situations">
        <h2 id="situations">What else can go wrong</h2>
        <p className="quiet">Each of these runs was recorded from the real engine. Open one and replay it event by event.</p>
        <ul className="situations">
          {SITUATIONS.map(([scenario, title, text]) => {
            const { run } = RECORDINGS.find((r) => r.scenario === scenario)!.final;
            return (
              <li key={scenario}>
                <Link href={`/demo/runs/${run.id}`}>{title}</Link>
                <p>{text}</p>
                <Status status={run.status} />
              </li>
            );
          })}
        </ul>
        <p><Link href="/demo/runs">All recorded runs, as the panel lists them</Link></p>
      </section>

      <section aria-labelledby="how">
        <h2 id="how">How it works</h2>
        <ol className="how">
          <li>
            <h3>Every step is recorded</h3>
            <p>A finished step and its result go into PostgreSQL together. What is recorded never runs again.</p>
          </li>
          <li>
            <h3>A worker only borrows a run</h3>
            <p>It has the run for 15 seconds and renews that as long as it lives. If it dies, the time runs out and
              another worker takes over.</p>
          </li>
          <li>
            <h3>A worker that comes back is refused</h3>
            <p>Maybe it was not dead, only frozen. Each takeover has a new number, and writes with an old number do not
              count.</p>
          </li>
        </ol>
        <p>
          The step that was interrupted runs again, so steps run at least once. An effect outside, such as a payment, happens
          once only if the receiver honours the key that YediCan sends along.
        </p>
      </section>

      <section aria-labelledby="tested">
        <h2 id="tested">How it was tested</h2>
        <p className="tested">
          1,012 worker processes were killed within 125 seconds, while they worked on 611 runs. 438 of them died at the worst
          moment: after a step had its effect, and before that was recorded. Afterwards no step was lost or recorded twice,
          and no effect had happened twice.
        </p>
        <p><a href={`${SOURCE}#crash-test`}>All measurements, on Linux and Windows</a></p>
      </section>

      <footer className="foot">
        <p>
          <em>Yedi can</em> is Turkish for seven lives, which is how many a cat has there. This is a portfolio project with
          its <a href={SOURCE}>source and measurements on GitHub</a>. For real use, choose Temporal or LangGraph.
        </p>
      </footer>
    </>
  );
}
