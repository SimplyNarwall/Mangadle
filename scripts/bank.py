"""
Battle royale title bank, shared by dev.py and build_day.py.

Titles are built with the same build_title the daily puzzles use, minus reviews, and saved one
file per title in data/bank/titles/<anilist id>.json (gitignored: the hints give answers away).
Every built daily puzzle also copies its titles in here, replacing older copies, so titles that
show up in dailies always have fresh AniList data. Prints counts only, never titles.
"""

import hashlib
import json
import os
import urllib.request

POOLS = ("normal", "hard", "all")
POOL_BY_TIER = {"possible": "normal", "not_possible": "hard", "random": "all"}


def paths(data_dir):
    root = os.path.join(data_dir, "bank")
    return {
        "root": root,
        "titles": os.path.join(root, "titles"),
        "skipped": os.path.join(root, "skipped.json"),
        "uploaded": os.path.join(root, "uploaded.json"),
    }


def load(data_dir):
    """({anilist id: pool}, set of ids never to try again)."""
    p = paths(data_dir)
    have = {}
    if os.path.isdir(p["titles"]):
        for name in os.listdir(p["titles"]):
            if name.endswith(".json"):
                try:
                    with open(os.path.join(p["titles"], name), encoding="utf-8") as f:
                        have[int(name[:-5])] = json.load(f).get("pool")
                except (ValueError, OSError):
                    pass
    skipped = set()
    if os.path.exists(p["skipped"]):
        with open(p["skipped"], encoding="utf-8") as f:
            skipped = set(json.load(f))
    return have, skipped


def for_bank(title, pool, built_on):
    """A daily-format title as a bank entry: no reviews, with its pool and build date."""
    t = json.loads(json.dumps(title))
    t.get("hints", {}).pop("reviews", None)
    t.pop("review_notes", None)
    t["pool"] = pool
    t["banked_at"] = built_on
    return t


def save(data_dir, entry, only_if_newer=False):
    """Write one entry. Returns "added", "updated", "same" or "older" (with only_if_newer,
    an existing entry built more recently than this one is kept)."""
    titles_dir = paths(data_dir)["titles"]
    os.makedirs(titles_dir, exist_ok=True)
    path = os.path.join(titles_dir, f"{entry['anilist_id']}.json")
    old = None
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
        if strip_date(old) == strip_date(entry):
            return "same"
        if only_if_newer and str(old.get("banked_at") or "") > str(entry.get("banked_at") or ""):
            return "older"
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(entry, f, ensure_ascii=False)
    os.replace(tmp, path)
    return "updated" if old else "added"


def strip_date(entry):
    return {k: v for k, v in entry.items() if k != "banked_at"}


def add_day(data_dir, day, built_on, only_if_newer=False):
    """Copy a built day's titles into the bank. A freshly built day replaces older copies;
    with only_if_newer (old days), a bank entry built more recently than the day is kept."""
    counts = {"added": 0, "updated": 0, "same": 0, "older": 0}
    for t in day.get("titles", []):
        pool = POOL_BY_TIER.get(t.get("tier"), "normal")
        counts[save(data_dir, for_bank(t, pool, built_on), only_if_newer)] += 1
    return counts


def file_hash(path):
    with open(path, "rb") as f:
        return hashlib.sha1(f.read()).hexdigest()


def upload(data_dir, reupload=False, batch=50):
    """Send new and changed bank entries to the worker's D1 bank."""
    worker = os.environ.get("MANGADLE_WORKER", "").rstrip("/")
    token = os.environ.get("MANGADLE_TOKEN", "")
    if not worker or not token:
        raise SystemExit("set MANGADLE_WORKER and MANGADLE_TOKEN first (same as for sync_suggestions.py)")
    p = paths(data_dir)
    have, _ = load(data_dir)
    # What each worker has, kept per worker address so a local test worker doesn't mix with the live one.
    record = {}
    if os.path.exists(p["uploaded"]):
        with open(p["uploaded"], encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, list):                                   # oldest format: ids sent to the live worker
            raw = {"live": {str(i): None for i in raw}}
        elif raw and not all(isinstance(v, dict) for v in raw.values()):
            raw = {"live": raw}                                     # older format: one worker's {id: fingerprint}
        record = raw
    local = "localhost" in worker or "127.0.0.1" in worker
    if not local and "live" in record and worker not in record:
        record[worker] = record.pop("live")                         # older records were for the live worker
    sent = {} if reupload else record.get(worker, {})
    record[worker] = sent
    hashes = {i: file_hash(os.path.join(p["titles"], f"{i}.json")) for i in have}
    # An entry goes up if it's new or changed since it was sent. (Ids from the older list format
    # have no fingerprint yet, so they go up once more.)
    todo = sorted(i for i in have if sent.get(str(i)) != hashes[i])
    print(f"uploading {len(todo)} new or changed title(s) ({len(have) - len(todo)} already up to date)")

    def post(path, body=None):
        req = urllib.request.Request(worker + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                                              "User-Agent": "mangadle-dev/1.0"},
                                     method="POST" if body is not None else "GET")
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read().decode())

    for start in range(0, len(todo), batch):
        ids = todo[start:start + batch]
        titles = []
        for i in ids:
            with open(os.path.join(p["titles"], f"{i}.json"), encoding="utf-8") as f:
                titles.append(json.load(f))
        post("/bank/upload", {"titles": titles})
        for i in ids:
            sent[str(i)] = hashes[i]
        with open(p["uploaded"], "w", encoding="utf-8") as f:
            json.dump(record, f)
        print(f"  {min(start + batch, len(todo))}/{len(todo)}")
    counts = post("/bank/status")["counts"]
    print("worker bank: " + ", ".join(f"{k} {n}" for k, n in counts.items()))
