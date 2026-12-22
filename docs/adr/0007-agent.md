# 7. The agent decides its steps while it runs

**Problem.** A run was a fixed list of steps. An agent learns from each result what to do next, so its steps cannot be
known when the run is created.

**Options**

- One long step that contains the whole conversation: simple, but a crash loses everything and the model is asked again.
- A fixed number of turns, unused ones skipped: no engine change, but the history is full of steps that never happened.
- A step can add steps to the end of its run.

**Choice.** The third. A handler returns `Continue(output, next_steps)`. The engine records the output, the new steps and
the event `steps_added` in one transaction, so a decision and what follows from it are never recorded one without the
other. A recorded decision is never made again; an interrupted one is, and may turn out differently. That is safe because
nothing that depends on it has started.

For the agent, every decision of the model is a step of its own, and it adds two: the tool it chose and the next decision.
The conversation is rebuilt from the recorded steps, so any worker can continue it.

## The model is not trusted

- It chooses from three tools: read a file, run Python in the sandbox, save a file. Names and arguments are checked. A call
  that cannot work is explained to the model and costs it a turn.
- Which tools need approval is decided in the code. Saving a file always does, and the person sees the whole text.
- Files are text files in one folder. No paths, links, hidden files or Windows device names.
- Without Docker the model is not offered `run_python`. Its code never runs outside the sandbox.
- An agent has 12 turns. In the last one it gets no tools and can only answer. The cost limit of the run and the limit
  of 1,000 steps apply as well.

## What this does not solve

- The model can be wrong, and text in a file can talk it into something. The limits above bound the damage; they do not
  make the answer right.
- Every run of a worker shares one folder, and all workers need the same one. If a file appears between the request
  for approval and the approval, the person was told "new file" but it is replaced.
- An added step goes to the end of the run, so an agent step has to be the last one.
- Only Ollama is supported. It is free and runs on the user's computer.
