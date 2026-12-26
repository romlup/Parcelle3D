"""Cache disque LRU thread-safe pour les requêtes IGN Géoplateforme.

Stocké dans `parcelle3d/.cache/ign/` (ignoré des archives portables et des snapshots).
Permet de régénérer une même parcelle avec de nouveaux réglages en ~1-2 s.
"""

from __future__ import annotations

import hashlib
import os
import threading
import time
from pathlib import Path
from typing import Optional

_BASE_DIR = Path(__file__).resolve().parent.parent
CACHE_DIR = _BASE_DIR / ".cache" / "ign"
MAX_CACHE_BYTES = 300 * 1024 * 1024  # 300 Mo

_LOCK = threading.Lock()
_TLS = threading.local()


class CacheTracker:
    """Compteur léger de hits/misses pour une exécution du pipeline."""

    def __init__(self) -> None:
        self.hits = 0
        self.misses = 0
        self._lock = threading.Lock()

    def record(self, hit: bool) -> None:
        with self._lock:
            if hit:
                self.hits += 1
            else:
                self.misses += 1

    @property
    def total(self) -> int:
        return self.hits + self.misses


def set_thread_tracker(tracker: Optional[CacheTracker]) -> None:
    _TLS.tracker = tracker


def get_thread_tracker() -> Optional[CacheTracker]:
    return getattr(_TLS, "tracker", None)


def make_key(*parts: object) -> str:
    raw = "|".join(str(p) for p in parts).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


def cache_get(key: str, max_age_days: float = 21.0) -> Optional[bytes]:
    path = CACHE_DIR / f"{key}.bin"
    try:
        if not path.exists():
            return None
        st = path.stat()
        if (time.time() - st.st_mtime) > max_age_days * 86400.0:
            path.unlink(missing_ok=True)
            return None
        data = path.read_bytes()
        try:
            os.utime(path, None)
        except OSError:
            pass
        tr = get_thread_tracker()
        if tr is not None:
            tr.record(True)
        return data
    except OSError:
        return None


def cache_put(key: str, data: bytes) -> None:
    tr = get_thread_tracker()
    if tr is not None:
        tr.record(False)
    if not data or len(data) > 40 * 1024 * 1024:
        return
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = CACHE_DIR / f"{key}.{threading.get_ident()}.tmp"
        dst = CACHE_DIR / f"{key}.bin"
        tmp.write_bytes(data)
        os.replace(tmp, dst)
        _maybe_prune()
    except OSError:
        pass


def _maybe_prune() -> None:
    with _LOCK:
        if not CACHE_DIR.exists():
            return
        files = []
        total = 0
        for p in CACHE_DIR.glob("*.bin"):
            try:
                st = p.stat()
                files.append((st.st_mtime, st.st_size, p))
                total += st.st_size
            except OSError:
                continue
        if total <= MAX_CACHE_BYTES:
            return
        files.sort(key=lambda x: x[0])
        target = int(MAX_CACHE_BYTES * 0.78)
        for _, sz, p in files:
            if total <= target:
                break
            try:
                p.unlink(missing_ok=True)
                total -= sz
            except OSError:
                continue


def cache_stats() -> dict[str, float | int]:
    if not CACHE_DIR.exists():
        return {"files": 0, "size_mb": 0.0, "max_mb": round(MAX_CACHE_BYTES / (1024 * 1024), 0)}
    count = 0
    total = 0
    for p in CACHE_DIR.glob("*.bin"):
        try:
            total += p.stat().st_size
            count += 1
        except OSError:
            continue
    return {
        "files": count,
        "size_mb": round(total / (1024 * 1024), 2),
        "max_mb": round(MAX_CACHE_BYTES / (1024 * 1024), 0),
    }


def cache_clear() -> int:
    removed = 0
    with _LOCK:
        if not CACHE_DIR.exists():
            return 0
        for p in CACHE_DIR.glob("*"):
            try:
                if p.is_file():
                    p.unlink(missing_ok=True)
                    removed += 1
            except OSError:
                continue
    return removed
