#!/usr/bin/env python3
"""
Pull new player suggestions from the mangadle worker into data/suggestions.json,
then mark them as used on the worker so they aren't pulled twice.

Each new suggestion is dropped if it:
  - is already in the queue, or was sent twice
  - was played or is built within NO_REPEAT_DAYS (50) of today; older plays can be suggested again
  - isn't a real AniList manga, is adult, or isn't MANGA / ONE_SHOT (e.g. a light novel)
The existing queue is also cleaned of repeats and of titles played recently.

Usage:
    MANGADLE_WORKER=https://mangadle-api.you.workers.dev MANGADLE_TOKEN=... \
        python scripts/sync_suggestions.py --data data
"""
import argparse
import datetime as dt
import glob
import json
import os
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import anilist_snapshot as snap  # noqa: E402
from build_day import NO_REPEAT_DAYS  # noqa: E402

UA = "mangadle-sync/1.0"
ALLOWED_FORMATS = {"MANGA", "ONE_SHOT"}
CHECK_QUERY = "query($id:Int){Media(id:$id,type:MANGA){id isAdult format title{english romaji}}}"


def call(url, token, body=None):
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": UA},
        method="POST" if body is not None else "GET",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode())


def recently_played_ids(data_dir, days_dir, today=None):
    """Titles played, or built to play, within NO_REPEAT_DAYS of today. Older plays can be suggested again."""
    today = today or dt.date.today()
    near = lambda date: abs((dt.date.fromisoformat(str(date)[:10]) - today).days) <= NO_REPEAT_DAYS
    ids = set()
    hist = os.path.join(data_dir, "history.json")
    if os.path.exists(hist):
        for entry in json.load(open(hist, encoding="utf-8")):
            if near(entry["date"]):
                ids.update(entry.get("anilist_ids", []))
    for path in glob.glob(os.path.join(days_dir, "[0-9]*.json")):
        try:
            if near(os.path.basename(path)[:10]):
                ids.update(t["anilist_id"] for t in json.load(open(path, encoding="utf-8")).get("titles", []))
        except (ValueError, KeyError):
            pass
    return ids


def check(anilist_id):
    """Returns (ok, reason, name). A network failure keeps the suggestion (ok, reason=None)."""
    try:
        media = snap.post_graphql(CHECK_QUERY, {"id": anilist_id})["Media"]
    except RuntimeError as e:   # AniList answered with an error, e.g. no such manga
        return False, "not found on AniList", None
    except Exception as e:      # couldn't reach AniList: keep it, the build checks again
        print(f"  couldn't check {anilist_id} ({e}); keeping it", file=sys.stderr)
        return True, None, None
    if not media:
        return False, "not found on AniList", None
    name = (media.get("title") or {}).get("english") or (media.get("title") or {}).get("romaji")
    if media.get("isAdult"):
        return False, "adult", name
    if media.get("format") not in ALLOWED_FORMATS:
        return False, f"format {media.get('format')}", name
    return True, None, name


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data")
    ap.add_argument("--days-dir", default="docs/days")
    ap.add_argument("--worker", default=os.environ.get("MANGADLE_WORKER"))
    ap.add_argument("--token", default=os.environ.get("MANGADLE_TOKEN"))
    args = ap.parse_args()
    if not args.worker or not args.token:
        raise SystemExit("set MANGADLE_WORKER and MANGADLE_TOKEN (or pass --worker/--token)")

    worker = args.worker.rstrip("/")
    new = call(f"{worker}/suggestions", args.token)["suggestions"]
    path = os.path.join(args.data, "suggestions.json")
    queue = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else []
    played = recently_played_ids(args.data, args.days_dir)

    # Clean the existing queue: one entry per title, nothing played recently.
    cleaned, have = [], set()
    for q in queue:
        if q["anilist_id"] in have or q["anilist_id"] in played:
            continue
        cleaned.append(q)
        have.add(q["anilist_id"])
    removed_old = len(queue) - len(cleaned)
    queue = cleaned

    # Titles are never printed, so syncing doesn't spoil upcoming days.
    added, skipped = 0, {}
    for s in new:
        sid = s["anilist_id"]
        if sid in have:
            reason = "already queued"
        elif sid in played:
            reason = "played recently"
        else:
            ok, reason, _ = check(sid)
            if ok:
                reason = None
        if reason:
            skipped[reason] = skipped.get(reason, 0) + 1
            continue
        queue.append({
            "anilist_id": sid,
            "by": "player",
            "suggested_at": (s.get("created_at") or "")[:10] or None,  # plays no sooner than a week after this
        })
        have.add(sid)
        added += 1

    os.makedirs(args.data, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(queue, f, ensure_ascii=False, indent=1)
    if new:
        call(f"{worker}/suggestions/used", args.token, {"ids": [s["id"] for s in new]})
    print(f"pulled {len(new)} suggestion(s): {added} added"
          + "".join(f", {n} skipped ({r})" for r, n in sorted(skipped.items())))
    if removed_old:
        print(f"removed {removed_old} repeat or recently played entr{'y' if removed_old == 1 else 'ies'} from the queue")
    print(f"queue now has {len(queue)}")


if __name__ == "__main__":
    main()
