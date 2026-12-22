"""YediCan in a Kubernetes cluster on this computer. Needs Docker, kind and kubectl.

    python deploy/local.py up      create the cluster if needed, then build and start everything
    python deploy/local.py down    delete the cluster, with all runs in it
"""

import argparse
import json
import secrets
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLUSTER = "yedican"
IMAGES = {"yedican-engine:local": "engine", "yedican-panel:local": "web"}
# Always this cluster, whatever kubectl points to at the moment.
KUBECTL = ["kubectl", "--context", f"kind-{CLUSTER}", "-n", "yedican"]


def run(*command: str, **options) -> None:
    print(">", *command, flush=True)
    subprocess.run(command, check=True, cwd=ROOT, **options)


def read(*command: str) -> str:
    return subprocess.run(command, check=True, cwd=ROOT, capture_output=True, encoding="utf-8").stdout


def up(build: bool) -> None:
    if CLUSTER not in read("kind", "get", "clusters").split():
        run("kind", "create", "cluster", "--name", CLUSTER, "--config", "deploy/kind.yaml", "--wait", "120s")
    if build:
        for image, folder in IMAGES.items():
            run("docker", "build", "-t", image, folder)
    run("kind", "load", "docker-image", "--name", CLUSTER, *IMAGES)

    run(*KUBECTL, "apply", "-f", "deploy/kubernetes/namespace.yaml")
    if not read(*KUBECTL, "get", "secret", "database", "--ignore-not-found"):
        secret = {"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "database"},
                  "stringData": {"password": secrets.token_urlsafe(24)}}
        run(*KUBECTL, "create", "-f", "-", input=json.dumps(secret), text=True)  # not visible in the process list
    old = read(*KUBECTL, "get", "deployment", "-o", "name").split()
    run(*KUBECTL, "apply", "-k", "deploy/kubernetes")
    mine = [name for name in ("deployment.apps/api", "deployment.apps/worker", "deployment.apps/panel") if name in old]
    if mine:
        run(*KUBECTL, "rollout", "restart", *mine)  # the new images have the names of the old ones
    for name in ("statefulset/database", *read(*KUBECTL, "get", "deployment", "-o", "name").split()):
        run(*KUBECTL, "rollout", "status", name, "--timeout=300s")
    print("\nPanel    http://localhost:8080\nAPI      http://localhost:8081\nGrafana  http://localhost:8082\n\n"
          "Runs to look at, while pods are killed:  cd engine, then python -m tests.cluster")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("action", choices=["up", "down"])
    p.add_argument("--no-build", action="store_true", help="use the images that are already there")
    a = p.parse_args()
    missing = [tool for tool in ("docker", "kind", "kubectl") if not shutil.which(tool)]
    if missing:
        sys.exit(f"Please install {', '.join(missing)} first.")
    try:
        if a.action == "up":
            up(build=not a.no_build)
        else:
            run("kind", "delete", "cluster", "--name", CLUSTER)
    except subprocess.CalledProcessError as e:
        sys.exit(f"{' '.join(e.cmd[:4])} … failed. {e.stderr or ''}")


if __name__ == "__main__":
    main()
