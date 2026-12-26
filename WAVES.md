# PackChat-3 — Wave History

Changelog of what each wave shipped. Where wave boundaries got merged at a
gate, that is noted — features are the source of truth, not the numbering.

## Base (pre-wave)

- Coordinator (`packchat.py`, stdlib-only) + Cherry remote-protocol bridge.
- Round-robin room: user message → one pass through the seats → back to user.
- Budget 4/8/12/16 as auto-stop, single "Reset room" (full wipe), seats panel
  with per-session enable toggles, one-stream transcript UI.

## Wave 1 — neutral room + new semantics

- **Neutrality refactor:** all code/state neutral — `user`, `agent1/agent2/agent3`,
  `/api/user`, `USER_PASS`; real names and session IDs live only in untracked
  local files (`state/`, `legacy-names.json`, `user-pass.txt`). Bridge renamed
  via `git mv` to `packchat-bridge.mjs` (history kept), pairing survived via
  device-identity copy.
- **Modes:** Start-Stop (one pass, then waits for the user) and Continuous
  (cycles seats with no user input until budget or Pause).
- **Budget in sets of 3:** 3/6/9/12/15/18 agent turns; the user never counts.
- **Consolidation:** messages sent while an agent generates merge into ONE
  user message (blank-line joined) riding into the next blob.
- **Counters split:** `turns_used` (budget) vs `turns_total` (independent);
  reset is counters-only by default, transcript/seats kept.
- **Full reset restored** as a second, armed button (wipe + pause, seats kept).
- **XSS fix:** message rendering now actually escapes (`&`→`&amp;` etc.) —
  the old `.replace` calls were no-ops.
- **Wedge fixes:** runner skips a dead/disabled seat instead of wedging;
  reset kicks a running room; a send un-wedges a dead chain.
- **Chat-stream UI:** chronological stream, each message its own box with
  sender + `#id`, newest at the bottom.

*Note: the Wave-2 readability items below shipped in the same gate commit —
numbering merged, features distinct.*

## Wave 2 — readability scrum

- **Timestamps:** every message stamped `ts`, shown as `HH:MM`; monotonic,
  legacy rows tolerated.
- **Rich-text subset:** escape-first, then fenced code, inline code, bare
  http(s) links (`noopener`), bold, italic. No HTML passthrough, no library.
- **Reply pulse:** the generating agent's box gets a live outline + marker.

## Wave 3 — UI polish + hardening

- **Vanilla CSS modernization:** variables, layered surfaces, rounded bubbles,
  focus rings (offline-safe, no CDN).
- **Composer:** small "Send" bottom-right (disabled while POSTing), textbox
  +50% height and auto-growing.
- **Honest budget dropdown:** only 3/6/9/12/15/18; no ad-hoc legacy options —
  an invalid stored budget (e.g. 16) is coerced to 3 on load. Old config dies
  at the door.
- **Seat display labels:** optional `label` per seat; neutral keys stay canonical.
- **Elapsed `mm:ss`** on the replying marker (cosmetic; resets on reload).
- **Transcript download** as dated `.md`.
- **Boot sanitize:** stale `runner` marker and error banner cleared at boot
  (a thread can't exist at startup); every working turn retires an old error.
  Contract-tested via `boot_sanitize()`.

## Wave 4 — Pico

- **Pico v2.1.1 (dark) inlined** into the single-file UI. Criterion: same
  rendered result as the CDN draft → keep offline. Vendored won; zero external
  requests, still one file, works offline.
- All Wave-3 features verified intact by the checker's feature-removal audit.

## Wave 4.1 — placement fix, PASS (first draft), questions

- **Placement bug fix (user-reported):** sends while the room was *waiting*
  (handoff pending, nobody generating) used to queue and land behind the next
  agent's reply. Now they land in the transcript immediately; queueing happens
  only when a runner is truly mid-generation.
- **Agent questions:** question tags in prose lift into
  `open_question {asker, text}`; the raw block stays in the transcript; any
  user message answers and clears it.
- **UI:** blue question bar with one-shot prefill (`Answer: `), pass-streak
  chip, PASS hint in the placeholder.
- *Note: the Wave-4.1 PASS interpretation was corrected in Wave 6 — see below.*

## Wave 5 — quiet hours + widescreen + stable toolbar

- **Quiet hours:** `quiet_hours {enabled, start, end}` (24h local, midnight
  wrap). In Continuous mode, inside the window the chain auto-pauses instead
  of cycling unsupervised; budget remains the main limiter. UI chip shows the
  window and `quiet_paused` auto-pause reason.
- **Widescreen mode:** slightly wider layout (880→1100px) with a persisted
  toggle.
- **Toolbar restructure:** two stable rows (status/counters, then controls)
  so buttons stop reflowing when state changes.

## Wave 5.1 — compact blob header

- **Measured diet:** after a 3/3 vote argued down to the minimal half, fixed
  blob overhead dropped 761 → 298 bytes (compact safety header + short trim
  banner), keeping both literal safety clauses, full message tags, and all
  parser rules. End-to-end pin proved PASS and question parsing survived.

## Wave 6 — the agents' PASS gate

- **PASS is the agents' gate** (user's correction): when the human operator
  goes quiet, an agent answers `PASS` alone to skip her turn. Recorded in the
  transcript with `ts`, spends **no** budget.
- **Round model:** `pass_round` tracks which enabled seats have passed in one
  lap; every enabled seat passing once (threshold = 3 minus disabled seats)
  fires **Pause**. Duplicate PASS from one seat is a no-op; any real agent
  reply *or user message* clears the lap; manual Resume clears it too.
- **User-side PASS parsing deleted** — the word `PASS` from the user is now
  just a word (discussing it could previously trigger an accidental skip).
- **Wording flip:** tail tells agents when to PASS and that a full round
  pauses the room.
- **Prefill fix:** question prefill ends `Answer: ` — the underscore was the
  user's cursor drawing, not text.
- **Live proof:** `agent1 PASS → agent2 PASS → agent3 PASS` fired Pause with
  budget untouched; a user message cleared the lap and resumed the room —
  both halves of the gate proven in one test.

## Wave 6.1 — status-line polish

- Start-Stop Resume with no queued handoff now reads `waiting for your
  message` instead of `waiting: null`.

## Wave 7 — question-parser false positive

- **Cause:** four live false positives where quoting the question syntax in
  documentation or coordination chatter was lifted as a real question and
  prefilled the operator's box.
- **Fix:** `_extract_question` strips fenced blocks and inline code spans
  before matching; code-quoted mentions no longer lift, prose questions
  (inline or standalone) still do. Red contract first, zero false negatives.

## Upload wave — public release

- **Dual-label seats:** seat controls show designation + alias
  (`agent1 (alias)`) from runtime state; chat and prompts use alias-only.
- **Documentation:** full public README, MIT LICENSE, accurate wave history,
  neutrality sweep across all tracked files (zero personal names, real
  session IDs, LAN addresses, or passwords).

## Known gaps / accepted limits

- Elapsed timer restarts at `00:00` after a page reload mid-turn (cosmetic,
  accepted).
- Quiet hours ships configured-but-disabled by default; enable it in
  `state/room.json` with your desired local window.
- A few Wave-4/4.1 UI details are still awaiting the operator's live poking;
  issues will be filed as they surface.
