# mangadle

A guessing game for manga, manhwa, and manhua, in two modes:
- **Daily puzzle** (`index.html`): 10 titles a day, 3 guesses each, hints cost points.
- **Battle royale** (`royale.html`): up to 12 friends guess the same title live while hints appear; the lowest scorers get knocked out. See section 6.

```
docs/            the website (GitHub Pages serves this folder)
  days/          one puzzle file per date, made by scripts/build_day.py
  js/config.js   site settings: worker URL, time zone
worker/          Cloudflare Worker + D1 database: shared stats, suggestions, battle royale rooms and title bank
scripts/         Python tools that make the puzzles and the bank (standard library only)
data/            snapshot, history, and the suggestion queue
  bank/          battle royale titles (stays on your computer, never committed)
```

Commands below are meant to be pasted as-is into the terminal (zsh on macOS).

## 1. Make the title pool

```
python3 scripts/anilist_snapshot.py --out data
```

Takes a few minutes. Writes `data/snapshot.json`, `data/raw_anilist.json`, and `data/summary.txt` (tier counts). The two big files are in `.gitignore`; re-run this every month or so to pick up new titles.

## 2. Build puzzles

```
python3 scripts/build_day.py --data data --days-dir docs/days --ahead 7
```

Builds today plus the next 6 days, skipping days that already exist. Each run also updates `data/history.json` (so nothing repeats within 50 days) and uses up entries from `data/suggestions.json`.

**Check each day before it goes live.** Open `docs/days/<date>.json` and look at `review_notes` for each title: names that were not redacted automatically but still appear in the summary or reviews. Edit any text that gives the answer away, then set `"reviewed": true`. To redo a day: add `--date 2026-11-14 --force`.

Then commit and push. The site picks up new day files automatically.

## 3. Turn on GitHub Pages

Repo Settings > Pages > Build and deployment: "Deploy from a branch", branch `main`, folder `/docs`.

The game works at this point. Without the worker it just skips shared stats and suggestions.

## 4. Deploy the worker (stats + suggestions)

Needs a free Cloudflare account and Node.js. Run these one at a time: `d1 create` prints a `database_id` to paste into `wrangler.toml`; `secret put` asks for any long random string (`openssl rand -hex 32` makes one), which `sync_suggestions.py` uses; `deploy` prints your worker URL.

```
cd worker
npx wrangler login
npx wrangler d1 create mangadle
npx wrangler d1 execute mangadle --remote --file=schema.sql
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

Then:
- Put the worker URL in `docs/js/config.js` (`workerUrl`).
- In `worker/wrangler.toml`, set `ALLOWED_ORIGIN` to your Pages origin (e.g. `https://yourname.github.io`) and run `npx wrangler deploy` again.

## 5. Pull player suggestions

```
export MANGADLE_WORKER=https://mangadle-api.yourname.workers.dev
export MANGADLE_TOKEN=<your ADMIN_TOKEN>
python3 scripts/sync_suggestions.py --data data
```

Run this before `build_day.py`. Suggested titles fill a day's slots first; random picks cover whatever tiers are missing. Each title is queued once (no repeats), the date it was sent is kept as `suggested_at`, and a suggestion only plays on days at least a week after it was sent (`MIN_SUGGESTION_AGE_DAYS` in `build_day.py`), so new suggestions don't all land at once.

Suggestion rules: each player can send one suggestion per day (Chicago time), so no one fills whole days with their own picks. It's tracked by browser, so it isn't meant to be cheat-proof. Only `anilist.co/manga/<number>` links are accepted. The worker rejects adult titles, light novels and titles that don't exist, and refuses a title suggested in the last 50 days. `sync_suggestions.py` checks every new suggestion against AniList again, drops repeats and titles played or built within 50 days of today (`NO_REPEAT_DAYS`), and cleans the existing queue the same way. After 50 days a title can be suggested again. It prints counts only, never titles, so syncing doesn't spoil upcoming days.

If your database was created before December 2026, run the migration once before deploying the new worker (from `worker/`):

```
npx wrangler d1 execute mangadle --remote --file=migrations-2026-12-03-suggestion-limits.sql
npx wrangler deploy
```

## 6. Battle royale

A live mode for up to 12 players at `royale.html`: everyone guesses the same title while hints appear, faster correct guesses score more, and the lowest scorers since the last elimination lose a life. The full design is in the "Mangadle Battle Royale Design" doc.

How it fits together:
- `worker/src/game.js` holds every rule (rounds, scoring, eliminations, host and disconnect handling).
- `worker/src/room.js` is the Room Durable Object: one per room code, holding the game in memory and talking to players over WebSockets.
- `docs/royale.html` and `docs/js/royale.js` are the page. It only shows what the room sends; answers never reach the browser before a round ends (hard and all-pool rounds send the answer's dropdown entry so it can be guessed).
- Titles come from a bank in D1, built ahead of time on your computer.

Room settings (the host picks these in the lobby) include odds for four pools and which types can come up:
- **Easy:** the 300 most popular titles (0% by default; good for casual groups). Each bank entry records its popularity rank, refreshed from your snapshot on every `--upload`.
- **Normal:** possible titles (10,000+ popularity). **Hard:** 1,000 to 10,000. **Anything:** no popularity floor.
- **Types:** manga, manhwa and manhua checkboxes. Only ticked types come up, and the dropdown only lists them.

Setting it up (once, in this order):

```
cd worker
npx wrangler d1 execute mangadle --remote --file=migrations-2026-12-03-battle-royale.sql
npx wrangler d1 execute mangadle --remote --file=migrations-2026-12-04-easy-pool-and-types.sql
npx wrangler deploy
cd ..
python3 scripts/dev.py bank --normal 350 --hard 200 --all 60   # or the full bank below
python3 scripts/dev.py bank --from-days
python3 scripts/dev.py bank --upload
```

Then open `royale.html` on the live site (linked as "Battle royale" from the daily page) and create a room.

Building and uploading the bank (from the repo folder, with `MANGADLE_WORKER` and `MANGADLE_TOKEN` set):

```
python3 scripts/dev.py bank --hard 1800 --all 440   # add titles: every missing normal one, plus this many hard and all-pool
python3 scripts/dev.py bank --from-days             # copy every built daily puzzle's titles in (no AniList calls)
python3 scripts/dev.py bank --status                # counts per pool
python3 scripts/dev.py bank --upload                # send new and changed titles to the worker
```

- The numbers after `--normal`, `--hard` and `--all` mean "add this many more", not a total. Leaving out `--normal` adds every normal title still missing.
- Titles are saved in `data/bank/` (gitignored, since the hints give the answers away). A build can be stopped with Ctrl+C and resumed by running the same command; if you stop partway, check `--status` and lower the numbers first, since they count from the start of each run.
- Every day `build_day.py` builds (or `dev.py rebuild` rebuilds) also copies its titles into the bank, replacing older copies, so titles that appear in daily puzzles keep fresh AniList data for free. `--from-days` copies titles from days you've already built: it adds titles the bank doesn't have, and only replaces an entry when the day's data is newer. Days built before December 2026 don't record when they were built, so they only fill in missing titles.
- `--upload` sends only titles that are new or have changed since they were last sent (including popularity ranks that moved after a snapshot refresh).
- With a `--normal` limit, the top 300 titles are added first, so even a small sample has a full easy pool. `--status` shows how many of them are banked.
- Banked titles are a snapshot of AniList from when they were built. That's fine: an outdated "ongoing" or summary barely matters, and guesses are checked by AniList ID, so they always work.

Room state lives in memory, so deploying the worker ends any game in progress. Test with two tabs in one browser: each tab is its own player, and reloading a tab keeps its seat.

Testing battle royale locally (after changing `worker/` or the royale page): `npx wrangler dev` runs the rooms on your computer too, with a separate local database.

```
cd worker
npx wrangler d1 execute mangadle --local --file=schema.sql
npx wrangler dev
```

In another terminal, fill the local bank (it needs the same `ADMIN_TOKEN` in `worker/.dev.vars`, e.g. `ADMIN_TOKEN=test`):

```
MANGADLE_WORKER=http://localhost:8787 MANGADLE_TOKEN=test python3 scripts/dev.py bank --upload --reupload
```

Then open `http://localhost:8000/royale.html?api=http://localhost:8787` (with `dev.py serve` running) in two tabs. Uploads are tracked per worker address, so filling the local database doesn't affect what the live worker is sent.

## Re-processing the snapshot

After changing tiers or the filtering rules in `scripts/anilist_snapshot.py`, re-process the raw data you already have (no new download) and check the days you've already built:

```
python3 scripts/anilist_snapshot.py --raw data/raw_anilist.json --out data
python3 scripts/dev.py audit
```

`audit` lists any upcoming day containing a title the new snapshot no longer allows, without showing which, and prints the `rebuild` command for each.

Filtering rules (in `scripts/anilist_snapshot.py`):
- No adult titles and no light novels.
- No spin-offs or side stories: anything AniList links to a parent (manga, light novel, or anime), plus titles named "X: Something" when X is a more popular series (catches spin-offs AniList only links through their novel).
- No sequels: an entry is skipped if an earlier entry of its series is in the pool. If the only earlier entry is too obscure to be in the pool, or came out later (a prequel written afterwards), the entry stays and its answers also accept that entry's names.
- Alternative versions (e.g. different manga adaptations of the same game): only the most popular is picked, and it accepts every version's names.
- No prequels written after the original (Fairy Tail Zero, Psycho-Pass: Inspector Shinya Kogami): an entry is skipped if it leads into an earlier, more popular entry that's in the pool.
- Answers also accept the main title before a colon ("Kino's Journey" for "Kino's Journey: The Beautiful World") and the source light novel's names.

## Launch date and puzzle numbers

Puzzle #1 is `LAUNCH_DATE` near the top of `scripts/build_day.py` (currently 2026-11-11). Every day's number is counted from it, so to move the launch:

1. Change `LAUNCH_DATE`.
2. Run `python3 scripts/dev.py renumber` to update every day file, `data/history.json`, and the past days list.

Day files dated before the launch stay playable by URL but are hidden from the past days page; delete them if you don't want them.

## Past days

`archive.html` lists every day from launch through today (never future days, even ones already built), with your score for each one played in this browser. The list comes from `docs/days/index.json`, which `build_day.py` rewrites on every build; `python3 scripts/dev.py index` regenerates it by hand.

Future days can't be played on the live site unless the URL has `&preview` (locally they always open).

## Spoiler-free checking

The site never reads `"reviewed"`, so days go live as soon as they're pushed whether or not you check them. If you'll be playing too:

```
python3 scripts/dev.py check 2026-11-11 --blind
python3 scripts/dev.py check 2026-11-11 --blind --fix
```

`--blind` prints counts only, like "title 4: possible leaks in review 2 (1)". `--fix` replaces leaked title words with [title] and unredacted character names with [character]. Avoid plain `check`, `--full`, and opening day files; they show the answers.

## Testing locally

```
python3 scripts/dev.py fake
python3 scripts/dev.py serve
```

`fake` writes a practice day for 2000-01-01 into `.dev/` (no internet needed). `serve` runs the site at http://localhost:8000 and logs every request; leave it running while you test, and lines marked `!!` are errors.

While serving, add these to the URL:
- `?date=2026-11-11` plays any date (`?date=2000-01-01` for the fake day)
- `&reset` wipes your progress for that date so you can replay it
- Future dates open freely on localhost; on the live site they need `&preview`
- `&api=http://localhost:8787` points at a local worker instead of the one in `config.js`

Reviewing and fixing a day:

```
python3 scripts/dev.py check 2026-11-11
python3 scripts/dev.py check 2026-11-11 --full
python3 scripts/dev.py rebuild 2026-11-11 --same-titles
python3 scripts/dev.py rebuild 2026-11-11
python3 scripts/dev.py reset-stats 2026-11-11
python3 scripts/dev.py approve 2026-11-11
python3 scripts/dev.py shuffle --upcoming
```

In order: show each title's hints, answers, and possible leaks; the same plus every summary and review; rebuild with the same 10 titles (fresh hints and redaction); rebuild with new picks, which also clears that day's shared stats on the worker (needs `MANGADLE_WORKER` and `MANGADLE_TOKEN` set); clear a day's stats by hand; mark a day reviewed; randomize the title order of every day after today.

`check` flags any title words that still appear in a summary or review. Some are false alarms (a summary for *Tower of God* can say "tower"), so read them before editing. To fix one by hand, edit the text in `docs/days/<date>.json`; a `--same-titles` rebuild would overwrite your edits.

Local worker (optional):

```
cd worker
npx wrangler d1 execute mangadle --local --file=schema.sql
npx wrangler dev
```

The local worker runs at http://localhost:8787.

### Local testing routine

Run through this after changing the site, the scripts, or the worker, before pushing. None of it touches your real data or spoils real puzzles.

**1. Site smoke test (offline, 2 minutes)**

```
python3 scripts/dev.py fake
python3 scripts/dev.py serve
```

Open `http://localhost:8000/?date=2000-01-01&reset` and check:
- [ ] Reveal a few hints; the points shown go down by each hint's cost. The cover is blurred.
- [ ] A spoiler tag stays hidden until clicked.
- [ ] Type part of a title in the guess box; the dropdown highlights the matching words, and picking the right title is accepted.
- [ ] Guess wrong 3 times on another title; it scores 0 and shows the answer.
- [ ] Use "Give up" on one title.
- [ ] Reload the page; progress is kept.
- [ ] Finish all 10; the results screen shows, and "Copy results" gives the right share text.
- [ ] Past days page loads (the fake day isn't listed there; that's expected).
- [ ] Narrow the browser window to phone width; nothing overlaps.

The fake day's answers are printed by `dev.py fake`, so it's safe to use for testing.

**2. Real-data test (needs internet, doesn't spoil anything)**

Build a throwaway day far in the future. It goes in `.dev/days` (ignored by git, but served by `dev.py serve`), and uses a copy of `data/` so the real history and suggestion queue stay untouched:

```
cp -r data /tmp/mangadle-test-data
python3 scripts/build_day.py --data /tmp/mangadle-test-data --days-dir .dev/days --date 2099-01-01
python3 scripts/dev.py check 2099-01-01 --blind
```

Play it at `http://localhost:8000/?date=2099-01-01&preview&reset`. These are real titles you might see again later, so stick to checking that hints load and look right (covers, summaries, tags, characters, reviews) rather than reading closely. Then clean up:

```
rm -rf .dev /tmp/mangadle-test-data
```

(Optional: leaving `.dev/` around is harmless since git ignores it.)

**3. Worker test (optional, only after changing `worker/`)**

In one terminal: `cd worker && npx wrangler dev`. Then open `http://localhost:8000/?date=2000-01-01&reset&api=http://localhost:8787` and:
- [ ] Finish all 10 titles; the results screen shows the "Everyone today" chart and table.
- [ ] Submit a suggestion (any AniList manga link); it says it's in the queue, and the form greys out for the rest of the day.
- [ ] In a private window, submit the same link; it says it was suggested recently.

**4. Before pushing**

- [ ] `git status` shows only the changes you meant to make. Testing itself should change nothing: fake and test days live in `.dev/`, and caches and big data files are in `.gitignore`.
- [ ] `python3 scripts/dev.py check <date> --blind` is clean for every new day you're pushing.

## Gameplay notes

- 3 guesses per title (`MAX_GUESSES` in `docs/js/app.js`). A wrong guess only uses a guess; points come from hints alone. Repeating a guess doesn't count. A correct answer after more than one guess shows as e.g. `(2/3)` in the share text.
- Guesses are picked from a dropdown, not typed freely: typing part of any name (English, romaji, or an alias, any word order, ignoring "the/a/an/of/in") shows the 50 best matches, and the pick is checked by AniList ID. The list is every "possible" title (`docs/titles.json`, rewritten on every build) plus each day's `choices`: its titles from outside the possible pool (its not-possible and random picks). `python3 scripts/dev.py choices` adds this to days built before the dropdown existed.
- The answer is shown in English whenever AniList or MangaDex has an English title.
- Each day has 7 "possible" titles (AniList popularity 10,000+), 2 "not possible" (1,000 to 10,000), and 1 fully random (no floor). The mix is `REQUIRED_TIERS` in `scripts/build_day.py`; the cutoffs are `TIERS` in `scripts/anilist_snapshot.py`, and the builder applies them from popularity directly, so changing them needs no snapshot re-run.
- If a day gets rebuilt with new titles, players' saved progress for it resets automatically.
- Titles unlock in order: the next one opens once the current one is answered or given up.
- Redaction treats romanization variants of a character's name as the same name ("Yuuri", "Yuri", "Yūri"; "Hae-In", "Haein").

## Upkeep

**Whenever you build puzzles** (weekly is plenty with `--ahead 7`):

```
git pull
python3 scripts/sync_suggestions.py --data data
python3 scripts/build_day.py --data data --days-dir docs/days --ahead 7
python3 scripts/dev.py check --blind --fix
python3 scripts/dev.py bank --upload
git add docs/days data && git commit -m "puzzles" && git push
```

`bank --upload` sends the new days' titles (added to the bank automatically by `build_day.py`) to battle royale. Skip it if you're not using battle royale. `git add data` doesn't include `data/bank/`, which stays on your computer.

**About once a month:** refresh the AniList snapshot so new popular titles show up in the daily dropdown and the battle royale bank.

```
python3 scripts/anilist_snapshot.py --out data
python3 scripts/dev.py audit
python3 scripts/dev.py choices
python3 scripts/dev.py bank
python3 scripts/dev.py bank --upload
git add docs && git commit -m "refresh title list" && git push
```

`audit` lists any upcoming day with a title the new snapshot no longer allows and prints the `rebuild` command for it. `bank` with no numbers only adds newly popular normal titles, so it takes minutes.

**Whenever you like:** grow the battle royale samples with `python3 scripts/dev.py bank --hard 500 --all 300`, then `--upload`.

**After changing anything in `worker/`:** `cd worker && npx wrangler deploy`. This ends any battle royale game in progress, so do it when nobody's playing.

## Notes

- The puzzle date follows `timezone` in `docs/js/config.js` (America/Chicago). `SITE_TZ` in `scripts/build_day.py` must match it.
- Test any date with `?date=2026-11-11` in the URL.
- Day files include the answers, so a player who opens the browser's network tab can see them. Fine for friends; a public version would need the worker to check guesses.
- Cover blur strength is `--cover-blur` in `docs/css/style.css` (default 6px).
