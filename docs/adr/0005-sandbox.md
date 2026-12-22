# 5. Untrusted code runs in a throwaway container

**Problem.** Code written by a model can be wrong or hostile. It must not reach the network, host files, secrets or
the database, and must not use up the machine.

**Options**

- Restricting Python itself: known to be escapable, because the language was not built for it.
- A Docker container with everything unnecessary taken away: available on every developer machine, but it shares the
  host's kernel.
- gVisor or a small virtual machine (Firecracker): stronger isolation, but Linux only and harder to set up, which does
  not fit the Windows development machine.

**Choice.** One new container per step, started through the `docker` command: no network, read-only root, a small
non-executable `/tmp`, an unprivileged user, no capabilities, no privilege gain, Docker's default seccomp filter, and
limits for memory, CPU, processes, open files, output and time. Nothing from the host is mounted or passed on. Input goes
in through stdin and JSON comes back through stdout, both limited and treated as untrusted.

Two clocks stop a container: the worker's, and one inside the container that still works if the worker is killed.

**What this does not protect against**

- **A bug in the Linux kernel or in Docker.** For hostile users, add gVisor or virtual machines.
- **The worker itself.** It can use Docker, which is close to being root on the host. Only code in the container is
  untrusted.
- **Wrong answers.** The code can return any JSON. Later steps must not trust it.
- The inner clock belongs to the same user as the code. It is a backup, not a security boundary.

**Steps outside the sandbox.** A Python thread cannot be stopped from outside. A step that runs longer than
`step_timeout_s` (600 s by default) gives up its lease and the worker process exits. This counts as a crash, so a step that
always hangs fails its run at the crash limit.
