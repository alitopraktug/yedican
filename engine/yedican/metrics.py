"""What the programs tell Prometheus.

Counters live in the memory of a process. If it is killed, what it counted since the last visit of Prometheus is lost,
and what a new one counts before the first visit is not seen as an increase. What must be right is therefore not
counted here: the API asks the database, which forgets nothing.
"""

from prometheus_client import Counter, Gauge, Histogram, start_http_server
from prometheus_client.core import CounterMetricFamily, GaugeMetricFamily
from prometheus_client.registry import REGISTRY, Collector
from psycopg import Error
from psycopg_pool import ConnectionPool

CLAIMS = Counter("yedican_claims", "Runs that a worker picked up, by what happened before", ["reason"])
for _reason in ("new", "approved", "handed_over", "lost"):
    CLAIMS.labels(_reason)  # so that the first one is an increase from zero, not a new series
LEASES_LOST = Counter("yedican_leases_lost", "Runs that a worker had to let go because its lease was over")
STEP_SECONDS = Histogram("yedican_step_seconds", "Duration of an attempt that was recorded", ["step", "outcome"],
                         buckets=(0.01, 0.03, 0.1, 0.3, 1, 3, 10, 30, 100, 300, 1000))
HTTP_SECONDS = Histogram("yedican_http_seconds", "Duration of an HTTP request", ["method", "route", "status"],
                         buckets=(0.003, 0.01, 0.03, 0.1, 0.3, 1, 3, 10))
STREAMS = Gauge("yedican_streams", "Open WebSocket connections")

STATUSES = ("queued", "running", "waiting_approval", "succeeded", "failed", "cancelled")
# A run waits for a worker if it is queued, or if its lease is over and nobody has noticed yet. The last event of a
# queued run says since when: it was created or approved then.
WAITING = """
SELECT count(*) AS n, COALESCE(EXTRACT(epoch FROM clock_timestamp() - min(since)), 0)::float8 AS longest FROM (
    SELECT e.at AS since FROM runs r JOIN events e ON e.run_id = r.id AND e.seq = r.last_seq WHERE r.status = 'queued'
    UNION ALL
    SELECT lease_expires_at FROM runs WHERE status = 'running' AND lease_expires_at <= clock_timestamp()
) waiting
"""


class Runs(Collector):
    """Asks the database when Prometheus asks us."""

    def __init__(self, pool: ConnectionPool):
        self.pool = pool

    def describe(self):
        return []  # otherwise the registry asks the database at registration to learn the names

    def collect(self):
        up = GaugeMetricFamily("yedican_database_up", "Whether the API can use the database")
        try:
            with self.pool.connection() as conn:
                found = {r["status"]: r["n"] for r in
                         conn.execute("SELECT status, count(*) AS n FROM runs GROUP BY status")}
                waiting = conn.execute(WAITING).fetchone()
                lost = conn.execute("SELECT count(*) AS n FROM events WHERE type = 'worker_lost'").fetchone()["n"]
        except Error:
            up.add_metric([], 0)
            yield up
            return
        up.add_metric([], 1)
        yield up
        runs = GaugeMetricFamily("yedican_runs", "Runs in the database", labels=["status"])
        for status in STATUSES:
            runs.add_metric([status], found.get(status, 0))
        yield runs
        yield CounterMetricFamily("yedican_workers_lost", "Times that a run lost its worker", value=lost)
        yield GaugeMetricFamily("yedican_runs_without_worker", "Runs that a worker could pick up now",
                                value=waiting["n"])
        yield GaugeMetricFamily("yedican_longest_wait_seconds", "How long the first of them has been waiting",
                                value=waiting["longest"])


def serve(address: str):
    host, port = address.rsplit(":", 1)
    return start_http_server(int(port), host, REGISTRY)
