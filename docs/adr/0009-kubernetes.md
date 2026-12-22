# 9. Kubernetes and monitoring

**Plain YAML with kustomize.** Helm would add a template language for values that nobody changes yet. `kubectl` can do
kustomize by itself, and what is in the folder is what runs. `deploy/local.py` creates a local cluster (kind), builds the
images, makes a random database password and waits until everything is ready.

**How workers stop.** Kubernetes stops pods all the time: for a new version, for fewer replicas, to empty a machine. A
worker that is asked to stop finishes its step, hands the run over and leaves. The next worker continues at once and
repeats nothing. After 60 seconds Kubernetes kills it, and then it is a crash like any other: the lease runs out and the
step runs again. Before this change, every new version was a crash for each busy worker.

**No probes for workers.** A probe could only say that the process exists, which Kubernetes knows. A stuck worker ends
itself after `--step-timeout`, and the others notice a dead one by its lease.

**The health check of the API does not ask the database.** If it did, a short database failure would restart every API,
which repairs nothing.

**Metrics.** Prometheus asks each API and worker on a port of its own. Counters in memory lose numbers when their process
dies, which is exactly the moment this project is about. The number of runs and of lost workers therefore comes from the
database. Only durations and hand-overs are counted in memory, and may be slightly too low.

**No sandbox in the cluster.** The sandbox needs Docker ([ADR 5](0005-sandbox.md)). Giving pods the Docker socket would
make them root on the machine, which is worse than what the sandbox protects from. The options are a pod per step, for
which workers need the right to create pods, or gVisor. Neither is built. The workers in the cluster run a sample step
(`yedican/sample.py`), not the agent, whose files also live in a local folder.

**Protection.** The namespace refuses pods that run as root or with extra rights. Files in the containers are read-only.
Only the API and the workers may reach the database. The panel, the API and Grafana are open on 127.0.0.1 only, because
the API has no login.

## How it is tested

`python -m tests.cluster` creates runs for half a minute and meanwhile kills workers, an API and the database, stops
others and replaces all workers by new ones. Then it reads every run through the API: finished, no event missing, each
step recorded as succeeded once and in order, and no worker lost that was only asked to stop. Prometheus has to report
the same numbers. `promtool` checks when the alerts fire.

## Limits

- One database without a replica or a backup. While it restarts, nothing runs. In one test Kubernetes waited about 30
  seconds before the restart, because the database had been killed a few minutes earlier as well.
- One machine. The loss of a whole machine was not tried.
- No login, no encryption between pods, no automatic scaling, and nobody is called when an alert fires.
- The rules for the network only work if the cluster applies them. The test reports whether it does, and CI requires it.
