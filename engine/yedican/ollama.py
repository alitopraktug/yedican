"""Asks a local language model through Ollama (https://ollama.com). Free, and nothing leaves the computer."""

import json
import os
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import httpx


class ModelError(Exception):
    """No usable answer. The step fails and is tried again."""


@dataclass(frozen=True)
class Reply:
    text: str
    tool: str | None = None
    arguments: Any = None
    tokens: dict[str, int] | None = None  # how many the model read and wrote, if it says so


# Messages, tool schemas, and a function that says whether anybody still needs the answer.
Model = Callable[[list[dict], list[dict], Callable[[], bool]], Reply]


class Ollama:
    def __init__(self, name: str, url: str = "http://127.0.0.1:11434", *, context: int = 16_384, think: bool = False,
                 silence_s: float = 300, max_characters: int = 200_000):
        self.name, self.url, self.context = name, url.rstrip("/"), context
        self.think, self.silence_s, self.max_characters = think, silence_s, max_characters

    @classmethod
    def from_env(cls) -> "Ollama":
        return cls(os.environ.get("YEDICAN_MODEL", "qwen3.5:4b"), os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434"))

    def __call__(self, messages: list[dict], tools: list[dict], stopped: Callable[[], bool]) -> Reply:
        body = {"model": self.name, "messages": messages, "tools": tools, "stream": True, "think": self.think,
                "options": {"temperature": 0, "num_ctx": self.context}}
        # Loading a model and reading a long conversation can take minutes before the first word.
        timeout = httpx.Timeout(10, read=self.silence_s)
        text, call, size, tokens = "", None, 0, None
        try:
            # trust_env=False: a proxy for the internet must not see or break calls to this computer.
            with httpx.Client(timeout=timeout, trust_env=False) as http, \
                    http.stream("POST", f"{self.url}/api/chat", json=body) as answer:
                if answer.status_code != 200:
                    raise ModelError(f"Ollama answered {answer.status_code}: {answer.read().decode()[:300]}")
                for line in answer.iter_lines():
                    if stopped():
                        raise ModelError("the answer is not needed any more")
                    size += len(line)
                    if size > 20 * self.max_characters:
                        raise ModelError("the model does not stop writing")
                    part = json.loads(line)
                    if "error" in part:
                        raise ModelError(f"Ollama: {part['error']}")
                    message = part.get("message", {})
                    text += message.get("content") or ""
                    # Only the first call counts: the model is told to make one at a time.
                    call = call or next(iter(message.get("tool_calls") or []), None)
                    if part.get("done"):
                        tokens = _tokens(part)
                        break
                else:
                    raise ModelError("the answer broke off")
        except httpx.ConnectError as e:
            raise ModelError(f"cannot reach Ollama at {self.url}, is it running?") from e
        except httpx.HTTPError as e:
            raise ModelError(f"the call to Ollama failed: {type(e).__name__} {e}") from e
        except ValueError as e:
            raise ModelError("Ollama sent something that is not JSON") from e
        function = call.get("function", {}) if call else {}
        arguments = function.get("arguments")
        if len(text) + len(json.dumps(arguments)) > self.max_characters:
            raise ModelError("the answer is too long")
        return Reply(text, str(function.get("name")), arguments, tokens) if call else Reply(text, tokens=tokens)


def _tokens(part: dict) -> dict[str, int] | None:
    counts = {"read": part.get("prompt_eval_count"), "written": part.get("eval_count")}
    return counts if all(type(n) is int for n in counts.values()) else None
