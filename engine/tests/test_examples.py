import json

from .export_examples import OUT, export


def shape(examples):
    """Everything but ids and times, which differ in every recording."""
    return [(e["scenario"], [(v["type"], v["step_id"] is None) for v in e["events"]],
             e["final"]["run"]["status"], float(e["final"]["run"]["cost_used"]),
             [s["status"] for s in e["final"]["steps"]]) for e in examples]


def test_the_examples_for_the_panel_match_the_engine(conn):
    assert shape(json.loads(OUT.read_text(encoding="utf-8"))) == shape(export(conn))
