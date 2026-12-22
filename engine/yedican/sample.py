"""A step for trying the engine without a model: it takes some time and says what it was told to say."""

import time


def work(ctx):
    time.sleep(ctx.input.get("seconds", 1))
    if ctx.attempt <= ctx.input.get("fails", 0):
        raise RuntimeError("the service did not answer")
    return {"said": ctx.input["say"]}


HANDLERS = {"work": work}
