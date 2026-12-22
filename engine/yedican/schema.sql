CREATE TABLE IF NOT EXISTS runs (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name             text NOT NULL,
    status           text NOT NULL DEFAULT 'queued' CHECK (status IN
                       ('queued','running','waiting_approval','succeeded','failed','cancelled')),
    created_at       timestamptz NOT NULL DEFAULT now(),
    started_at       timestamptz,
    finished_at      timestamptz,
    worker_id        text,
    attempt          integer NOT NULL DEFAULT 0,   -- also the fencing token
    lease_expires_at timestamptz,
    cancel_requested boolean NOT NULL DEFAULT false,
    cost_used        double precision NOT NULL DEFAULT 0,
    cost_limit       double precision,
    last_seq         integer NOT NULL DEFAULT 0,
    error            jsonb,
    CHECK ((status = 'running') = (lease_expires_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS runs_claimable ON runs (created_at) WHERE status IN ('queued','running');

CREATE TABLE IF NOT EXISTS steps (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id          uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
    index           integer NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('llm','tool','code')),
    name            text NOT NULL,
    status          text NOT NULL DEFAULT 'pending' CHECK (status IN
                      ('pending','running','waiting_approval','succeeded','failed','cancelled')),
    attempt         integer NOT NULL DEFAULT 0,
    failures        integer NOT NULL DEFAULT 0,
    worker_id       text,
    started_at      timestamptz,
    finished_at     timestamptz,
    input           jsonb NOT NULL DEFAULT 'null',
    output          jsonb,
    error           jsonb,
    cost            double precision NOT NULL DEFAULT 0 CHECK (cost >= 0),
    idempotency_key text NOT NULL UNIQUE,
    approval        jsonb,
    UNIQUE (run_id, index)
);
CREATE INDEX IF NOT EXISTS steps_waiting ON steps (run_id) WHERE status = 'waiting_approval';

CREATE TABLE IF NOT EXISTS events (
    run_id  uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
    seq     integer NOT NULL,
    step_id uuid,
    type    text NOT NULL,
    at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    data    jsonb NOT NULL DEFAULT '{}',
    PRIMARY KEY (run_id, seq)
);
