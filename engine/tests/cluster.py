"""Cluster test: runs go on while pods are killed, stopped and replaced. Then every run is checked through the API.

Start the cluster first, see deploy/local.py. Then, from the engine directory:  python -m tests.cluster

It also gives the panel and the dashboard something to show.
"""

import argparse
import json
import random
import subprocess
import sys
import threading
import time
from collections import Counter

import httpx

API, GRAFANA = "http://127.0.0.1:8081", "http://127.0.0.1:8082"
NODE = "yedican-control-plane"
KUBECTL = ["kubectl", "--context", "kind-yedican", "-n", "yedican"]
SAYS = ["Orders read", "Prices checked", "Stock updated", "Invoice written", "Customer told", "Report saved"]
AT_ONCE = 8  # unfinished runs
PAUSE_S = 4  # between two strikes


def kubectl(*command: str, check: bool = True) -> str:
    return subprocess.run([*KUBECTL, *command], check=check, capture_output=True, encoding="utf-8").stdout


def pods(app: str) -> list[str]:
    """Those whose process runs and was not asked to stop. After a second crash, a pod waits before it starts again."""
    items = json.loads(kubectl("get", "pods", "-l", f"app={app}", "-o", "json"))["items"]
    return [p["metadata"]["name"] for p in items if "deletionTimestamp" not in p["metadata"]
            and any("running" in c["state"] for c in p["status"].get("containerStatuses", []))]


def kill(pod: str) -> None:
    """End its process like a crash. Even a forced `kubectl delete` would ask it to stop first."""
    script = f"""id=$(crictl ps -q --label io.kubernetes.pod.name={pod} | head -1)
                 kill -9 "$(crictl inspect -o go-template --template '{{{{.info.pid}}}}' "$id")" """
    subprocess.run(["docker", "exec", NODE, "sh", "-c", script], check=True, capture_output=True)


class ClusterTest:
    def __init__(self, seed: int):
        self.rnd = random.Random(seed)
        self.api = httpx.Client(base_url=API, timeout=10)
        self.created: dict[str, int] = {}  # run id and how many steps it has
        self.strikes, self.failed_requests, self.violations = Counter(), Counter(), []
        self.stopped: set[str] = set()  # workers that were asked to stop, and must not count as lost
        self.over = threading.Event()

    def get(self, path: str, **params):
        """A person would reload the page, so try again for a while."""
        deadline = time.monotonic() + 60
        while True:
            try:
                return self.api.get(path, params=params).raise_for_status().json()
            except httpx.HTTPError as e:
                self.failed_requests[type(e).__name__] += 1
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.5)

    def create_runs(self) -> None:
        number = 0
        while not self.over.is_set():
            busy = sum(r["finished_at"] is None for r in self.get("/runs", limit=50)["items"])
            for _ in range(AT_ONCE - busy):
                number += 1
                says = self.rnd.sample(SAYS, self.rnd.randint(3, 6))
                steps = [{"kind": "tool", "name": "work", "cost": 1,
                          "input": {"say": say, "seconds": round(self.rnd.uniform(0.2, 1.5), 2),
                                    "fails": int(self.rnd.random() < 0.1)}} for say in says]
                try:
                    run = self.api.post("/runs", json={"name": f"Order {number}", "steps": steps}).raise_for_status()
                    self.created[run.json()["id"]] = len(steps)
                except httpx.HTTPError as e:
                    # Nobody knows whether it was created, so it is not expected to exist.
                    self.failed_requests[type(e).__name__] += 1
            self.over.wait(0.5)

    def workers(self) -> dict[str, str]:
        """Which pod each busy worker is in. A worker says its id when it starts."""
        busy = {r["worker_id"] for r in self.get("/runs", limit=50)["items"] if r["status"] == "running"}
        found = {}
        for pod in pods("worker"):
            ids = [line.split(":")[-2] for line in kubectl("logs", pod, check=False).splitlines() if ": ready" in line]
            if ids and ids[-1] in busy:
                found[ids[-1]] = pod
        return found

    def strike(self, what: str) -> None:
        action, app = what.split()
        if app == "workers":
            self.stopped |= set(self.workers())
            kubectl("rollout", "restart", "deployment", "worker")
        elif app == "worker":
            workers = self.workers()
            if not workers:
                return
            worker, pod = self.rnd.choice(sorted(workers.items()))
            if action == "stop":
                self.stopped.add(worker)
                kubectl("delete", "pod", pod, "--wait=false")
            else:
                kill(pod)
        else:
            pod = self.rnd.choice(pods(app))
            kill(pod) if action == "kill" else kubectl("delete", "pod", pod, "--wait=false")
        self.strikes[what] += 1
        print(f"{time.strftime('%H:%M:%S')} {what}", flush=True)

    def execute(self) -> None:
        creator = threading.Thread(target=self.create_runs)
        creator.start()
        try:
            time.sleep(PAUSE_S)
            # The database last: while it is down, a worker that stops cannot hand its run over.
            for what in ["kill worker", "stop worker", "kill api", "kill worker", "stop api", "replace workers",
                         "kill worker", "kill database"]:
                self.strike(what)
                time.sleep(PAUSE_S)
        finally:
            self.over.set()
            creator.join()
        deadline = time.monotonic() + 90
        while any(self.get(f"/runs/{run}")["finished_at"] is None for run in self.created):
            if time.monotonic() > deadline:
                self.violations.append("some runs did not finish")
                return
            time.sleep(1)

    def check_runs(self) -> Counter:
        seen = Counter()
        for run_id, length in self.created.items():
            run, steps = self.get(f"/runs/{run_id}"), self.get(f"/runs/{run_id}/steps")
            events = self.get(f"/runs/{run_id}/events", limit=500)["items"]
            name, types = run["name"], [e["type"] for e in events]
            seen.update(types)
            if run["status"] != "succeeded" or len(steps) != length:
                self.violations.append(f"{name}: {run['status']} with {len(steps)} of {length} steps")
            if [e["seq"] for e in events] != list(range(1, run["last_seq"] + 1)):
                self.violations.append(f"{name}: events are missing or repeated")
            if [e["step_id"] for e in events if e["type"] == "step_succeeded"] != [s["id"] for s in steps]:
                self.violations.append(f"{name}: steps were not each recorded as succeeded once, in order")
            for e in events:
                if e["type"] == "worker_lost" and e["data"]["worker_id"] in self.stopped:
                    self.violations.append(f"{name}: {e['data']['worker_id']} was asked to stop, but was lost")
        if not seen["worker_lost"]:
            self.violations.append("no run lost its worker, so the test proved nothing")
        return seen

    def check_network(self, required: bool) -> str:
        """The panel has no business with the database. Kubernetes accepts such rules even if nothing applies them."""
        connect = ("const s=require('net').connect(PORT,'HOST');s.setTimeout(3000,()=>process.exit(1));"
                   "s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1))")
        for host, port, allowed in [("api", 8000, True), ("database", 5432, False), ("worker-metrics", 9100, False)]:
            script = connect.replace("HOST", host).replace("PORT", str(port))
            done = subprocess.run([*KUBECTL, "exec", "deployment/panel", "--", "node", "-e", script])
            if (done.returncode == 0) == allowed:
                continue
            if required or allowed:
                self.violations.append(f"the panel {'cannot' if allowed else 'can'} connect to {host}")
            return "not applied"
        return "applied"

    def measured(self) -> dict[str, float]:
        """What Prometheus knows. Asked through Grafana, so that this way is checked as well."""
        time.sleep(12)  # two visits of Prometheus
        found = {}
        for name, query in {"workers": 'sum(up{job="worker"})', "apis": 'sum(up{job="api"})',
                            "succeeded": 'max(yedican_runs{status="succeeded"})',
                            "lost": "max(yedican_workers_lost_total)"}.items():
            answer = httpx.get(f"{GRAFANA}/api/datasources/proxy/uid/prometheus/api/v1/query", params={"query": query})
            result = answer.raise_for_status().json()["data"]["result"]
            found[name] = float(result[0]["value"][1]) if result else 0
        return found


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--seed", type=int, default=random.randrange(2**32))
    p.add_argument("--require-network-rules", action="store_true", help="fail if the cluster does not apply them")
    a = p.parse_args()
    print(f"seed {a.seed}", flush=True)
    started, test = time.monotonic(), ClusterTest(a.seed)
    network, before = test.check_network(a.require_network_rules), test.measured()
    test.execute()
    events, after = test.check_runs(), test.measured()
    expected = {"workers": 3, "apis": 2, "succeeded": before["succeeded"] + len(test.created),
                "lost": before["lost"] + events["worker_lost"]}
    if after != expected and not test.failed_requests:  # a failed request may have created a run we do not know
        test.violations.append(f"Prometheus says {after} instead of {expected}")
    if httpx.get(f"{GRAFANA}/api/dashboards/uid/yedican").status_code != 200:
        test.violations.append("the dashboard is missing")
    print(json.dumps({
        "seconds": round(time.monotonic() - started), "strikes": test.strikes, "runs": len(test.created),
        "steps": events["step_succeeded"], "workers lost": events["worker_lost"],
        "failed requests": test.failed_requests, "prometheus": after, "network rules": network,
        "violations": test.violations}, indent=2))
    sys.exit(bool(test.violations))


if __name__ == "__main__":
    main()
