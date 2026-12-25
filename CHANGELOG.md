# Changelog

## 0.5.10 — 2026-12-25

- Hub: the check that a transcript goes on where the hub's copy ends no longer
  reads the whole copy. The hub keeps the running SHA-256 of 500 transcripts in
  memory and adds only the new bytes. In a replay of 1,845 real pushes every
  digest was the same, and 55 GB of reads became none. On any doubt, once
  a day and after a restart it reads the whole copy as before.
- Hub: an append stops when the disk cannot tell the state of the copy, or when
  something changed the copy during the check. Before, new bytes could then land
  behind bytes they do not belong to. The satellite tries again.

## 0.5.9 — 2026-12-25

- Hub: a push reads only the new bytes of its transcript, not the whole mirror.
  In replays of real pushes that took about a tenth of the processor time and
  a twentieth of the reads, and the stored messages were the same. The hub
  keeps in memory where it stopped; on any doubt, once a day and after a restart
  it reads the whole file as before.
- `hub.log` says for each push how the mirror was read (`mode=tail` or
  `mode=full` with the reason) and how many bytes.

## 0.5.8 — 2026-12-25

- Linux without a graphics card: the background embedder looks at the free
  memory first. One long message can take 4.5 GB there, so it waits until the
  memory holds it, and shorter ones go on. What waits stays in the queue and is
  searchable by keyword. A computer that never has enough memory free keeps
  its longest messages without a vector.
- When the embedding server fails, it is ended before another process takes
  over, so two models never run at once.

## 0.5.7 — 2026-12-25

- Satellites write one line for all unchanged transcripts of a push instead of
  one line each, and `push.log` starts anew above 20 MB. `recall doctor` and
  `recall status` read the end of the present and the previous log.

## 0.5.6 — 2026-12-25

- Storing a long session again takes about a tenth of the time.
- Reading a session by the first characters of its id uses the index.

## 0.5.5 — 2026-12-25

- `--all` searches are faster: the semantic scan reads only vectors and looks up
  a message only when it can enter the result. Results are unchanged.
- Searches no longer read the whole index to count messages or to look for
  vectors of an older version.
- On Linux the embedding model starts with the context its texts need, which
  takes about half the time and far less memory for a search.
- Error messages of the embedding process no longer hold the texts it was given.

## 0.5.4 — 2026-12-25

- A search no longer waits for another writer when it opens the index. Before,
  it could fail after five seconds behind a long write.
- `recall repair --full` deletes nothing any more. It reads every transcript
  again, adds missing messages and corrects Claude and Gemini messages whose
  text differs, so sessions without a transcript keep their history.
- Hub: a satellite transcript over 8 MB that was rewritten now replaces the old
  copy in one step. Before, old and new messages of the session stayed mixed.
- A message with an unreadable time is indexed with the time of the message
  before it, and no longer drops the vectors of its session.
- After a read error a Codex sub-agent no longer turns into a normal session.
- An embedding process that hangs is ended after a time limit.

## 0.5.3 — 2026-12-25

- Messages that wait for a vector are now kept in a queue. The background
  embedder no longer searches the whole index in each round: on a
  1,000,000-message index a round went from 65 s and 2.9 GB of reads to 0.2 s
  and 5 MB, so the embedder ends while agents keep working. An index from an
  older version fills its queue by itself, in the background, on the first
  run. A full search stays as a daily check.
- The background scan for text that no Stop hook has brought, such as turns
  that still run, takes at most a tenth of the time and comes at least every
  30 seconds or so on a hub, also while no turn ends. A Stop hook that failed
  gets a scan at once.
- A message that is replaced while its vector is computed gets a vector of its
  new text.

## 0.5.2 — 2026-12-24

- Searches are faster and use far less memory, most of all with `--all`: the
  semantic scan no longer loads text and metadata for every message. On a
  742,000-message index, `--all` went from about 12 s to about 5 s. Results
  are unchanged.

## 0.5.1 — 2026-12-23

- Transcripts over 512 MB now ingest. The readers parse one line at a time and
  drop base64 image data, so an image-heavy session no longer fails on every
  scan. Indexed text and message ids are unchanged.
- The hub service unit uses `Restart=always`, so the hub comes back after a
  clean exit on SIGTERM.

## 0.5.0 — 2026-12-16

- Added Gemini (Antigravity CLI) transcript search, session reads, backfill,
  Stop hook, skill installation and hub sync. Use `--vendor gemini` with
  search, list or backfill. Upgrade the hub before pushing Gemini history.
- Fixed Gemini Stop pushes through symlinked directories on macOS and Linux.
  Skipped named transcripts now appear in `push.log`.
- Fixed Windows Stop commands for paths with spaces, apostrophes and
  ampersands, including Codex in PowerShell. Reinstalling preserves working
  `node C:/…/stop-hook.js` commands for Claude Code, Codex and Gemini.
- Gemini installation recognizes existing Stop hooks across groups, keeps
  longer timeouts and defaults to 30 seconds. Unchanged skills no longer
  trigger a warning. Invalid Gemini hooks no longer interrupt uninstall.
- Reinstalling restores missing vendor metadata from indexed paths so
  `--vendor` includes older sessions. Gemini scans retry unavailable summaries
  and pick up late workspace and parent records. Direct parents take priority
  over the root conversation reported by Stop.
- When another push holds the lock, Gemini Stop sends only its own transcript.
  Linked `brain/` directories retain project and parent information. On older
  hubs, doctor keeps Claude and Codex pending counts and recommends upgrading.

## 0.4.0 — 2026-09-11

Satellite mode: one hub keeps the database and the model, and any number of
satellite machines push their transcripts to it and forward their queries there.

### Added

- **Experimental satellite mode.** `recall install --hub <url> --token <t>|-`
  registers a machine as a satellite: it stages no database, no model and no
  native addon.
  Its Stop hook spawns a detached push, and every query is forwarded to the hub
  and printed byte-identically, exit code included. `recall push [--full]`
  pushes pending transcripts on demand. Tested platforms and recovery steps are
  documented.
- **Hub daemon.** `recall hub serve [--bind <addr>] [--port <n>] [--detach]`
  mirrors satellite transcripts under `~/.recall/remote/<host>/` and answers
  their queries. `recall hub token --host <name>` issues a bearer token (one per
  host, stored hashed) and `--revoke <name>` withdraws it with no restart.
  `recall hub status` reports the daemon and per-host state. `recall hub
  install-service` registers a systemd user unit on Linux.
- **Wire handshake.** Every authenticated request carries `X-Recall-Wire`;
  a mismatch is refused with 426, so an old satellite fails loudly instead of
  silently.
- **`--project-key K`** scopes a search by an already-derived repo key
  (`git:`/`origin:`/`path:`) and skips derivation.
- **`recall repair --rekey-codex`** and **`recall repair --rekey-projects
  [--force]`** run the two one-time migrations attended.
- **Message repair.** `recall repair --messages` non-destructively repairs
  sequence ordering and recovers missed turns.
- **Stalled-message diagnostics.** `recall status` and `recall doctor` report
  stalled messages.
- **Local change attribution.** Local Codex patches, including moves, and
  Windows paths are supported for attribution.

### Changed

- **Default scoped search now returns every worktree, clone and subdirectory
  session of the same repo.** Project identity is a repo-derived key —
  `git:<root-commit>`, `origin:<normalized-url>` or `path:<dir>` — stored beside
  the old path. Forks that share a root commit merge into one scope.
- **Codex message ids are full session UUIDs.** The one-time attended migration
  (run by `recall install`, or `recall repair --rekey-codex`) re-ingests and
  re-embeds every Codex session whose rollout is still on disk and parses;
  sessions whose rollout is gone or empty keep their old ids and are reported by
  `recall doctor`.
- **Supported Node.js versions.** `engines.node` is
  `>=20.0.0 <21 || >=22.0.0 <23 || >=24.0.0` to admit Node 20 satellites
  while excluding Node 21 and 23, for whose ABIs `better-sqlite3` publishes no
  prebuild. The hub requires Node 22.16+ or 24+, and `recall install` enforces
  that floor and refuses both roles on Node 21 and 23. Node 20 also has no
  prebuilt binding, so npm compiles `better-sqlite3` from source: a Node 20
  satellite needs python3, make and a C/C++ compiler even though it never loads
  the binding. Node 22 or 24+ installs from a prebuild.
- **Shared blame parsing.** Transcript parsing is reused across blame commits.
- **Consistent migration snapshots.** Upgrades require consistent migration
  snapshots before proceeding.
- **Required CI gates.** A Linux workflow runs the full test suite on Node 22
  and 24, asserts that `npm ci` uses a prebuild rather than a node-gyp compile,
  and exercises the Node 20 satellite floor. The macOS Vitest job is now a
  required push gate instead of a dispatch-only, non-blocking job. The prebuild
  guard checks every documented OS/architecture pair (Linux x64/arm64, macOS
  x64/arm64 and Windows x64) for each hub major in its Node 20–26 table. It
  reports satellite-only source builds separately, fails on any admitted major
  it does not know, and states that later majors are not evaluated until the
  table is extended.
- **Explicit package contents.** A `files` allowlist includes the five bundles
  and the skill template, replacing the broad `dist/` inclusion and prepack
  removal of `dist/better_sqlite3.node`. Packing and publishing preserve the
  working-tree binding, and `scripts/ci/assert-tarball.mjs` asserts the exact
  published file set, with no `.node` or `.wasm` sidecar.

### Fixed

- **User hook preservation.** Install, migration and uninstall preserve foreign
  commands and prompt hooks grouped beside Recall, including user wrapper
  commands.
- **Embedding and transcript failures.** Failed embedding retries are bounded
  and NUL input is sanitized. Unreadable transcripts fail visibly without
  advancing watermarks or purging existing history.
- **Ingest accounting and fork history.** Ingest reports actual inserted rows
  and preserves copied Claude fork messages.
- **Search date filtering.** Search applies dates before both candidate limits,
  and search and lists use consistent UTC date-only bounds.
- **Hook resilience.** Hooks fail open on malformed payloads and retry transient
  database contention.
- **Codex child classification and metadata.** Live ingest and migration share
  child classification and preserve role/nickname metadata. The `session_meta`
  read bound is raised to 256 KB so child rollouts classify correctly instead
  of leaking in as top-level sessions.
- **Chunked transcript decoding.** Retained chunked readers decode safely
  across UTF-8 boundaries.
- **Staged bundle versions.** `recall --version` prints the real version from a
  staged bundle. Hooks, the daemon and the satellite CLI previously reported
  `unknown`.
- **Windows path scoping.** Non-git directories that differ only in path casing
  scope together through the project-key half of the filter. `project_id` is
  still stored with its original casing.

### Known limitations

- On a satellite, `recall --commit` and `recall --blame` see local sessions
  only. They read local git and local transcripts, never the hub index.
- A repo keyed `git:` on one machine and `origin:` on another — a shallow clone,
  for instance — does not unify until both machines agree on the key.
- The hub speaks plain HTTP. There is no TLS in v1; put the port on a private
  network.
- A hub token grants read of the whole hub index, and write only to that host's
  mirror. There is no per-host read scoping.
- A session id that already exists on the hub from a different transcript path
  is refused at ingest, never merged — the bytes are mirrored and `recall
  doctor` / `recall hub status` report the refusal count per host
  (`agent-<7hex>` subagent basenames are the known case).
