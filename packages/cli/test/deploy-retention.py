"""Local-only release fixtures. No engine or network access."""

from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "deploy"))
import retain


class Engine:
    def __init__(self, root):
        self.images = {}
        self.removed = []
        self.items = [{"Name": "aicr", "Image": "4" * 64, "State": {"Running": True},
                       "Mounts": [{"Source": str(root / "data/db"), "Destination": "/app/data"}]}]

    def containers(self):
        return self.items

    def tags(self, image):
        return self.images.get(image)

    def remove(self, image):
        self.removed.append(image)
        del self.images[image]


class Retention(unittest.TestCase):
    def setUp(self):
        staging = ROOT / "build/tmp/deploy-retention"
        staging.mkdir(parents=True, exist_ok=True)
        temp = tempfile.TemporaryDirectory(dir=staging)
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        self.root = Path.cwd()
        self.engine = Engine(self.root)
        self.args = SimpleNamespace(image="aicr:latest", container="aicr", port=8090, engine="podman",
                                    apply=False, plan_id=None, verified_release=None)
        self.ids = {}
        self.backups = {}
        for n in range(1, 5):
            rid = f"v1.2.{n}-" + str(n) * 8
            image = str(n) * 64
            self.ids[n] = rid
            self.engine.images[image] = {"localhost/aicr:" + rid}
            data = json.dumps({"status": "verified", "releaseId": rid, "commit": str(n) * 40, "imageId": image,
                               "activatedAt": f"2026-12-0{n}T13:00:00+00:00", "archiveSha256": "e" * 64})
            for kind in ("incoming", "releases"):
                path = Path(kind) / rid
                path.mkdir(parents=True)
                (path / "image-id").write_text(image)
                if kind == "releases":
                    (path / "release.json").write_text(data)
                else:
                    (path / "manifest.json").write_text(json.dumps({"name": "aicodereviewer", "version": f"1.2.{n}"}))
                    (path / "data/db").mkdir(parents=True)
            if n == 4:
                self.engine.images[image].add("localhost/aicr:latest")
                Path("release.json").write_text(data)
            else:
                backup = Path("backups") / f"pre-v1.2.{n+1}-2026120{n}T103505Z"
                self.backups[n] = backup
                (backup / "deploy").mkdir(parents=True)
                (backup / "sqlite").mkdir()
                (backup / "release.json").write_text(data)
                (backup / "image-id").write_text(image)
                for file in ("deploy.sh", "deploy/Dockerfile", "source.tar.gz", ".env", "config.yaml",
                             "sqlite/platform.sqlite", "aicr.container"):
                    (backup / file).write_text("private-sample")
        self.engine.images["3" * 64].add("localhost/aicr:previous")
        Path("data/db").mkdir(parents=True)
        Path("data/db/platform.sqlite").write_text("live")
        Path("backups/pre-v1.2.1-20261201T000000Z.other").mkdir()

    def invoke(self, healthy=True):
        out = io.StringIO()
        with patch.object(retain, "Podman", return_value=self.engine), \
                patch.object(retain, "healthy", side_effect=None if healthy else ValueError("unready")), \
                redirect_stdout(out):
            retain.run(self.args)
        self.assertNotIn("private-sample", out.getvalue())
        return [json.loads(line) for line in out.getvalue().splitlines()]

    def prepare(self):
        self.args.apply = False
        preview, = self.invoke()
        self.args.plan_id = preview["planId"]
        self.args.verified_release = self.ids[4]
        self.args.apply = True
        return preview

    def test_exact_retirement(self):
        preview = self.prepare()
        self.assertFalse(self.engine.removed)
        self.assertTrue(self.backups[1].exists())
        self.assertEqual([item["release"] for item in preview["keep"]], [self.ids[i] for i in (4, 3, 2)])
        self.assertEqual(len(preview["removeDirectories"]), 3)
        _, result = self.invoke()
        self.assertEqual(result["retained"], [self.ids[i] for i in (4, 3, 2)])
        self.assertEqual(self.engine.removed, ["1" * 64])
        self.assertFalse(self.backups[1].exists())
        self.assertTrue(self.backups[2].exists())
        self.assertTrue(Path("backups/pre-v1.2.1-20261201T000000Z.other").exists())
        self.assertEqual(Path("data/db/platform.sqlite").read_text(), "live")
        self.assertFalse(self.prepare()["removeDirectories"])

    def test_stale_or_unverified(self):
        self.prepare()
        self.args.verified_release = self.ids[3]
        with self.assertRaises(ValueError):
            self.invoke()
        self.args.verified_release = self.ids[4]
        with self.assertRaises(ValueError):
            self.invoke(healthy=False)
        (self.backups[3] / ".env").write_text("changed after preview")
        with self.assertRaises(ValueError):
            self.invoke()
        self.assertFalse(self.engine.removed)
        self.assertTrue(self.backups[1].exists())

    def test_foreign_data(self):
        incoming = Path("incoming") / self.ids[1]
        (incoming / "data/db/keep").write_text("protected")
        (self.backups[1] / "extra").write_text("preserve")
        self.engine.items[0]["Mounts"].append({"Source": str(self.root / "releases" / self.ids[1]), "Destination": "/mount"})
        preview = self.prepare()
        self.assertFalse(preview["removeDirectories"])
        self.assertFalse(preview["removeImages"])
        self.invoke()
        self.assertTrue((incoming / "data/db/keep").exists())
        self.assertTrue((self.backups[1] / "extra").exists())

    def test_image_and_container_guards(self):
        self.engine.images["1" * 64].add("localhost/another:stable")
        self.assertFalse(self.prepare()["removeImages"])
        self.engine.images["1" * 64].remove("localhost/another:stable")
        self.engine.items.append({"Name": "other", "Image": "1" * 64, "State": {"Running": False}, "Mounts": []})
        self.assertFalse(self.prepare()["removeImages"])
        self.engine.images.pop("2" * 64)
        with self.assertRaises(ValueError):
            self.invoke()
        self.assertFalse(self.engine.removed)

    def test_root_and_manifest(self):
        self.engine.items[0]["Mounts"][0]["Source"] = str(self.root.parent)
        with self.assertRaises(ValueError):
            self.invoke()
        self.engine.items[0]["Mounts"][0]["Source"] = str(self.root / "data/db")
        Path("release.json").write_text(Path("release.json").read_text().replace("verified", "pending"))
        with self.assertRaises(ValueError):
            self.invoke()
        self.assertFalse(self.engine.removed)

    def test_engine_arguments(self):
        image = "a" * 64
        client = retain.Podman("podman")
        result = SimpleNamespace(returncode=0, stdout=b"")
        with patch.object(retain.subprocess, "run", return_value=result) as call:
            client.remove(image)
            self.assertEqual(call.call_args.args[0],
                             ["podman", "--storage-driver=overlay", "image", "rm", "--no-prune", image])
            result.returncode = 125
            with self.assertRaises(ValueError):
                client.tags(image)
            result.returncode = 1
            self.assertIsNone(client.tags(image))


if __name__ == "__main__":
    unittest.main()
