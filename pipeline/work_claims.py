import json
import os
from pathlib import Path
import fcntl

class FileLock:
    """Simple blocking file lock using fcntl (Linux/macOS only)."""

    def __init__(self, lock_path: str):
        self.lock_path = lock_path
        self._fd = None

    def __enter__(self):
        self._fd = open(self.lock_path, "w")
        fcntl.flock(self._fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *args):
        fcntl.flock(self._fd, fcntl.LOCK_UN)
        self._fd.close()


class ImageClaimer:
    """
    Coordinate multiple instances via a shared claims file.

    Each instance atomically claims an image_id before processing it.
    The claims file is a JSON dict mapping image_id -> status, where
    status is either a worker_id string (in-progress) or "done".
    """

    def __init__(self, claim_path: str):
        self.claim_path = claim_path
        self.lock_path = claim_path + ".lock"
        Path(self.claim_path).touch()
        Path(self.lock_path).touch()

    def _read_claims(self) -> dict:
        text = Path(self.claim_path).read_text().strip()
        if not text:
            return {}
        return json.loads(text)

    def _write_claims(self, claims: dict):
        tmp = self.claim_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(claims, f)
        os.replace(tmp, self.claim_path)

    def try_claim(self, image_id: str, worker_id: str) -> bool:
        """
        Attempt to claim an image_id. Returns True if this worker got it,
        False if another worker already claimed or completed it.
        """
        with FileLock(self.lock_path):
            claims = self._read_claims()
            if image_id in claims:
                return False
            claims[image_id] = worker_id
            self._write_claims(claims)
            return True

    def mark_done(self, image_id: str):
        """Mark an image as completed."""
        with FileLock(self.lock_path):
            claims = self._read_claims()
            claims[image_id] = "done"
            self._write_claims(claims)

    def seed_from_results(self, results_path: str) -> int:
        """Pre-populate claims with image IDs already in the results JSONL. Returns count seeded."""
        results_file = Path(results_path)
        if not results_file.exists():
            return 0
        existing_ids = set()
        for line in results_file.read_text().splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                existing_ids.add(json.loads(line)["id"])
            except (json.JSONDecodeError, KeyError):
                continue
        if not existing_ids:
            return 0
        with FileLock(self.lock_path):
            claims = self._read_claims()
            added = 0
            for image_id in existing_ids:
                if image_id not in claims:
                    claims[image_id] = "done"
                    added += 1
            self._write_claims(claims)
        return len(existing_ids)

    def get_claimed_ids(self) -> set:
        """Return all image IDs that are claimed or done."""
        with FileLock(self.lock_path):
            return set(self._read_claims().keys())