import os
import uuid

import psycopg
import pytest
from psycopg.conninfo import make_conninfo

from yedican import store

SERVER = os.environ.get("DATABASE_URL", "postgresql://postgres:postgres@127.0.0.1:5439/postgres")


@pytest.fixture(scope="session")
def dsn():
    """A database of our own, so that tests never touch development data."""
    name = f"yedican_test_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(SERVER, autocommit=True) as admin:
        admin.execute(f"CREATE DATABASE {name}")
        try:
            own = make_conninfo(SERVER, dbname=name)
            with store.connect(own) as conn:
                store.create_schema(conn)
            yield own
        finally:
            admin.execute(f"DROP DATABASE {name} WITH (FORCE)")


@pytest.fixture
def conn(dsn):
    with store.connect(dsn) as c:
        c.execute("TRUNCATE runs CASCADE")
        yield c
