import runsJson from "./runs.json";
import type { Run, RunEvent, Step } from "./types";

export interface RecordedRunScenario {
  name?: string;
  initial: {
    run: Run;
    steps: Step[];
  };
  events: RunEvent[];
  final: {
    run: Run;
    steps: Step[];
  };
}

export const RECORDED_RUNS: RecordedRunScenario[] = runsJson as unknown as RecordedRunScenario[];
