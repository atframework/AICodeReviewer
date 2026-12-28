"""Post-verification retention for manifest-based Podman deployments."""

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from datetime import datetime

RELEASE = re.compile(r"v\d+\.\d+\.\d+-[a-f0-9]{8}")
BACKUP = re.compile(r"pre-v\d+\.\d+\.\d+-\d{8}T\d{6}Z")
HEX = re.compile(r"[a-f0-9]{64}")
BACKUP_FILES = set("""
.env config.yaml deploy deploy.sh source.tar.gz release.json image-id aicr.container p4trust p4trust-meta
sqlite state-before.json private.tar.gz agent-improvement.tar.gz
""".split())
RELEASE_FILES = set("""
metrics.json image-id probes.json release.json baseline.json first-metrics.json first-probes.json
first-baseline.json source.tar.gz
""".split())
INCOMING_FILES = set("""
CHECKSUMS __pycache__ accept.err accept.py activate-release.sh backup backup-release.sh baseline.json
collect-release.sh config-check.err data deploy-private.log deploy.sh image-id lint-before.log lint-next.log
lint-rollback.log manifest.json metrics.json monitor.py post-cutover.json pre-cutover.json prebuild-release.sh
prebuild.log prebuild.sh probes.json recovery-before.err recovery-next.err recovery-rollback.err rollback.sh
sources-release.sh unchanged validation.err source.tar.gz
""".split())


def require(ok, message):
    if not ok:
        raise ValueError(message)


def manifest(path):
    require(path.resolve() == path and path.is_file(), "Invalid release manifest")
    item = json.loads(path.read_text(encoding="utf-8"))
    rid = item["releaseId"]
    require(RELEASE.fullmatch(rid) and item["status"] == "verified", "Unverified release")
    require(re.fullmatch("[a-f0-9]{40}", item["commit"]) and item["commit"].startswith(rid.split("-")[1]),
            "Release commit mismatch")
    require(HEX.fullmatch(item["imageId"]) and HEX.fullmatch(item["archiveSha256"]), "Invalid release digest")
    time = datetime.fromisoformat(item["activatedAt"].replace("Z", "+00:00"))
    require(time.tzinfo, "Missing activation timezone")
    return {"release": rid, "image": item["imageId"], "time": time.timestamp(),
            "commit": item["commit"], "archive": item["archiveSha256"]}


class Podman:
    def __init__(self, engine):
        self.engine = engine

    def run(self, *args, missing=False):
        # Never forward inspect output or an environment dump to deployment logs.
        proc = subprocess.run([self.engine, "--storage-driver=overlay", *args], capture_output=True, timeout=90)
        if missing and proc.returncode == 1:
            return None
        require(proc.returncode == 0, "Podman operation failed: " + args[0])
        return proc.stdout.decode()

    def containers(self):
        ids = self.run("ps", "-aq", "--no-trunc").split()
        require(ids and all(HEX.fullmatch(cid) for cid in ids), "Container inventory unavailable")
        return json.loads(self.run("container", "inspect", *ids))

    def tags(self, image):
        if self.run("image", "exists", image, missing=True) is None:
            return None
        item, = json.loads(self.run("image", "inspect", image))
        require(item.get("Id", item.get("ID")) == image, "Image identity changed")
        return set(item["RepoTags"] or [])

    def remove(self, image):
        self.run("image", "rm", "--no-prune", image)


def healthy(port):
    for path, field in (("/healthz", "ok"), ("/readyz", "ready")):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            connection.request("GET", path)
            response = connection.getresponse()
            require(response.status == 200 and json.load(response).get(field) is True, "Health check failed")
        finally:
            connection.close()


def mounts(containers):
    sources = {Path(m["Source"]).resolve() for c in containers for m in c["Mounts"] if m.get("Source")}
    # ismount() alone misses bind mounts on the same filesystem.
    if sys.platform == "linux":
        for line in Path("/proc/self/mountinfo").read_text().splitlines():
            sources.add(Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4])))
    return sources


def tree(path, sources):
    """Bind the preview to file identities and timestamps, never to secret contents."""
    require(path.resolve() == path and path.is_dir(), "Invalid directory")
    require(not any(path == mount or path in mount.parents for mount in sources), "Mounted directory")
    digest = hashlib.sha256()
    size = 0

    def visit(item):
        nonlocal size
        info = item.lstat()
        digest.update(repr((str(item.relative_to(path)), info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)).encode())
        if stat.S_ISDIR(info.st_mode):
            for child in sorted(item.iterdir()):
                if path.parent.name == "incoming" and (path / "data") in child.parents:
                    require(child.is_dir() and child.parent == path / "data" and
                            child.name in {"db", "workspaces", "logs"}, "Staging data present")
                visit(child)
        else:
            require(stat.S_ISREG(info.st_mode), "Non-regular deployment file")
            size += info.st_size

    visit(path)
    return {"bytes": size, "fingerprint": digest.hexdigest()}


def inspect_directory(path, sources):
    kind = path.parent.name
    stamp = tree(path, sources)
    allowed = {"backups": BACKUP_FILES, "incoming": INCOMING_FILES, "releases": RELEASE_FILES}[kind]
    require({p.name for p in path.iterdir()} <= allowed, "Unrecognized files")
    subdirs = {"backups": {"deploy", "sqlite"}, "incoming": {"data", "__pycache__"}, "releases": set()}[kind]
    require({p.name for p in path.iterdir() if p.is_dir()} <= subdirs, "Unexpected directory")
    if kind == "backups":
        for name in (".env", "config.yaml", "deploy.sh", "deploy/Dockerfile", "aicr.container",
                     "source.tar.gz", "sqlite/platform.sqlite"):
            require((path / name).is_file() and (path / name).stat().st_size > 0, "Incomplete rollback backup")
        sqlite = {"store.db", "queue.sqlite", "aicr.sqlite", "auto-commit.sqlite", "aicr.db", "platform.sqlite", "codegraph"}
        require({p.name for p in (path / "sqlite").iterdir()} <= sqlite, "Unexpected database contents")
    if kind == "incoming":
        require(not (path / "data").exists() or (path / "data").is_dir(), "Staging data present")
        package = json.loads((path / "manifest.json").read_text())
        require(package["name"] == "aicodereviewer" and path.name.startswith("v" + package["version"] + "-"),
                "Package version mismatch")
    return stamp


def inventory(root, podman, image_name, container_name):
    active = manifest(root / "release.json")
    containers = podman.containers()
    sources = mounts(containers)
    running, = [c for c in containers if c["Name"].lstrip("/") == container_name]
    require(running["State"]["Running"] and running["Image"] == active["image"], "Active container mismatch")
    require(any(m["Destination"] == "/app/data" and Path(m["Source"]).resolve() == root / "data/db"
                for m in running["Mounts"]), "Active deployment root mismatch")
    used = {c["Image"] for c in containers}
    repo = image_name.rsplit(":", 1)[0]
    if "/" not in repo:
        repo = "localhost/" + repo
        image_name = "localhost/" + image_name
    identities = {active["release"]: active}
    paths, backups, skipped = {}, [], {}
    for kind, pattern in (("backups", BACKUP), ("releases", RELEASE), ("incoming", RELEASE)):
        base = root / kind
        if not base.exists():
            continue
        require(base.resolve() == base and base.is_dir() and base not in sources, "Invalid deployment parent")
        for path in sorted(base.iterdir()):
            if not pattern.fullmatch(path.name):
                continue
            name = path.relative_to(root).as_posix()
            try:
                stamp = inspect_directory(path, sources)
                record = identities[path.name] if kind == "incoming" else manifest(path / "release.json")
                rid = record["release"]
                require(kind == "backups" or path.name == rid, "Release directory mismatch")
                require((path / "image-id").read_text().strip() == record["image"], "Directory image mismatch")
            except (OSError, KeyError, TypeError, ValueError):
                skipped[name] = "unverified directory or protected contents"
                continue
            require(identities.setdefault(rid, record) == record, "Conflicting release manifests")
            if kind == "backups" and rid != active["release"]:
                backups.append(rid)
            paths[name] = {"release": rid, **stamp}

    history = sorted(set(backups), key=lambda rid: identities[rid]["time"], reverse=True)[:2]
    require(len(history) == 2, "Two complete rollback backups required")
    keep = [active["release"], *history]
    protected = {identities[k]["image"] for k in keep}
    require(active["time"] > identities[history[0]]["time"] > identities[history[1]]["time"],
            "Ambiguous deployment order")
    tags = {rid: repo + ":" + rid for rid in identities}
    for rid in keep:
        names = podman.tags(identities[rid]["image"])
        require(names and tags[rid] in names, "Missing rollback image tag for " + rid)
        if rid == active["release"]:
            require(image_name in names, "Active image tag mismatch")

    retired, images = set(), {}
    for rid, item in sorted(identities.items()):
        if item["time"] >= identities[history[1]]["time"]:
            continue
        image = item["image"]
        names = podman.tags(image)
        if image in used or image in protected or (names is not None and names != {tags[rid]}):
            skipped[rid] = "image shared, in use or not exclusively tagged for this release"
            continue
        retired.add(rid)
        if names:
            images[image] = tags[rid]
    return {
        "keep": [identities[rid] for rid in keep],
        "rollbackBackups": {p: item for p, item in paths.items() if p.startswith("backups/") and item["release"] in history},
        "removeDirectories": {p: item for p, item in paths.items() if item["release"] in retired},
        "removeImages": images,
        "skipped": skipped,
    }


def run(args):
    root = Path.cwd()
    podman = Podman(args.engine)
    healthy(args.port)
    plan = inventory(root, podman, args.image, args.container)
    token = hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest()
    before = shutil.disk_usage(root).free
    print(json.dumps({"planId": token, "freeBefore": before, **plan}), flush=True)
    if not args.apply:
        return
    require(args.verified_release == plan["keep"][0]["release"] and args.plan_id == token,
            "Review the current plan and confirm the verified release")
    healthy(args.port)
    for image, tag in plan["removeImages"].items():
        require(podman.tags(image) == {tag}, "Image references changed")
        require(all(c["Image"] != image for c in podman.containers()), "Container references changed")
        podman.remove(image)
        require(podman.tags(image) is None, "Podman retained the retired image")
    sources = mounts(podman.containers())
    for name, expected in plan["removeDirectories"].items():
        path = root / name
        require(tree(path, sources)["fingerprint"] == expected["fingerprint"], "Artifact changed after preview")
        shutil.rmtree(path)
    result = inventory(root, podman, args.image, args.container)
    require(result["keep"] == plan["keep"] and result["rollbackBackups"] == plan["rollbackBackups"],
            "Retained versions changed")
    healthy(args.port)
    after = shutil.disk_usage(root).free
    print(json.dumps({"freeAfter": after, "freeDelta": after - before,
                      "retained": [item["release"] for item in result["keep"]]}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(allow_abbrev=False)
    for field in ("engine", "image", "container"):
        parser.add_argument(field)
    parser.add_argument("port", type=int)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--verified-release")
    parser.add_argument("--plan-id")
    try:
        run(parser.parse_args())
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, http.client.HTTPException) as error:
        print("Retention stopped:", str(error) if type(error) is ValueError else type(error).__name__, file=sys.stderr)
        sys.exit(1)
