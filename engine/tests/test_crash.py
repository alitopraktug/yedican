import os
import random

from . import crash

SEED = int(os.environ.get("CRASH_SEED", random.randrange(2**32)))


def test_nothing_is_lost_or_repeated_when_workers_die(capsys):
    with capsys.disabled():
        print(f"\ncrash test seed {SEED} (set CRASH_SEED to repeat)", flush=True)
        report = crash.run(kills=200, seed=SEED)
        print(report)
    assert report.violations == []
    assert crash.proved_nothing(report) is None


def test_the_crash_test_notices_a_target_that_ignores_keys():
    """Without this, a checker that sees nothing would look like an engine that does nothing wrong."""
    report = crash.run(kills=20, seed=SEED, target_honours_keys=False, keep_on_failure=False)
    assert report.repeated_requests > 0
    assert len(report.violations) > 0
    assert all(v.startswith("effect ") for v in report.violations)
