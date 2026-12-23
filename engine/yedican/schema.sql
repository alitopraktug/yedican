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
    cost_used        numeric NOT NULL DEFAULT 0,   -- numeric: with floats, 0.1 + 0.1 + 0.1 > 0.3
    cost_limit       numeric CHECK (cost_limit >= 0),
    last_seq         integer NOT NULL DEFAULT 0,
    error            jsonb,
    queue            text NOT NULL DEFAULT 'workers',   -- who may claim it, see mcp.py
    CHECK ((status = 'running') = (lease_expires_at IS NOT NULL))
);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS queue text NOT NULL DEFAULT 'workers';  -- for databases made before it
CREATE INDEX IF NOT EXISTS runs_claimable ON runs (created_at) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS runs_newest ON runs (created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS steps (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id          uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
    index           integer NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('llm','tool','code')),
    name            text NOT NULL,
    status          text NOT NULL DEFAULT 'pending' CHECK (status IN
                      ('pending','running','waiting_approval','succeeded','failed','cancelled')),
    attempt         integer NOT NULL DEFAULT 0,
    failures        integer NOT NULL DEFAULT 0,   -- errors raised by the handler
    crashes         integer NOT NULL DEFAULT 0,   -- workers lost in a row while running this step
    worker_id       text,
    started_at      timestamptz,
    finished_at     timestamptz,
    input           jsonb NOT NULL DEFAULT 'null',
    output          jsonb,
    error           jsonb,
    cost            numeric NOT NULL DEFAULT 0 CHECK (cost >= 0),   -- charged for every attempt
    idempotency_key text NOT NULL UNIQUE,
    approval        jsonb,
    approval_timeout_s double precision,
    CHECK ((approval IS NULL) = (approval_timeout_s IS NULL)),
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
CREATE INDEX IF NOT EXISTS events_lost ON events (run_id) WHERE type = 'worker_lost'; -- to count them often
