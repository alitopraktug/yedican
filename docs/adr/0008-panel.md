# 8. The panel follows runs through the public API

**Live and recorded runs.** `/` shows the runs of the API, `/demo` the recorded ones. Both use the same pages; only the
client behind them differs (`web/lib/client.ts`). A build flag would have been simpler, but then every build shows only
one of the two, and the recordings are what a visitor without a database can look at.

**No server in between.** The browser talks to the API directly, so the panel needs no copy of the contract on a second
server. The address of the API is read when a page is requested (`YEDICAN_API_URL`), so one build runs anywhere. The API
has to know the address of the panel (`--origin`), see [ADR 6](0006-api.md).

## A run

The panel loads the run, its steps and all events, and rebuilds the state from the events. New events come over the
WebSocket. Replay is the same calculation, stopped earlier, so past and present cannot disagree. A test compares the
result with what the API says about the same run after a worker died in it.

- Events carry no outputs. When a step has succeeded, the panel asks for the steps again, one request at a time, until it
  works. Until then it shows "Loading…".
- A connection can die without a word, for example when the server hangs. Every 20 seconds the panel also reads the events
  over HTTP, with a limit of 10 seconds. With a frozen server it took 30 seconds until the panel said so.

## The start page of the demo

A list of recorded runs tells a visitor nothing. The start page lets them kill a worker instead. That cannot happen for
real on a page without a server, so it is played from recordings, and the page says so.

- `engine/tests/record_rescue.py` lets a real model work on one goal once and keeps its replies with their times. Then it
  does the run again for every step, with these replies, and kills the worker process in that step. Waiting for the model
  seven more times would only add noise: the steps before the crash would differ from one recording to the next.
- A click picks the recording for the step on screen and jumps to the moment of its kill, which is near the end of the
  step. A test checks that the recordings are the same up to there.
- The time of "starting over" is calculated: the time until the crash plus one whole run. It is the best case for starting
  over, because it assumes that somebody notices the crash at once.

## The public site

With `YEDICAN_SITE` set to its address, the build writes plain files: the start page in English and Turkish, and the recorded
runs. GitHub Pages serves them for nothing, and there is no server that could be attacked or go down. Pages that need one
end in `.live.tsx` and are left out of that build, so the live panel cannot be published by mistake.

## The list

The contract has no events for the list of all runs. The panel asks for the newest page every 3 seconds, and for up to
200 runs if older ones were loaded. Runs after those 200 are not refreshed.

## Limits

- The longest possible run, 1,000 steps and 2,003 events, works but is not fast: 0.2 to 0.4 seconds for a jump in replay
  and 1.4 to 1.9 seconds to load, in three tries in Chromium on 4 cores. Everything is drawn at once, so much longer runs
  would need another way to draw.
- There is no login. The name of the person who approves is what they typed.
