"""Session-change and budget-wording tests for PackChat-3.

Run: python -m pytest test_regressions_sessions.py -v
Fake transports only; every test reloads packchat and uses a temp state file.

Contract under test:
- The read cursor belongs to the session that earned it. Changing a seat's
  session_id resets the cursor and marks the seat fresh: the replacement
  session's next blob replays recent room history up to the 16 KiB cap,
  including the seat's own past replies (its new thread holds none of them).
- Saving the same session_id again, and legacy seats with no stamp, keep the
  normal delta (own replies excluded).
- A session switched mid-turn keeps the old reply in the room, but the
  replacement session still sees a fresh replay on its next turn.
- A failed bridge does not consume freshness: the retry still replays.
- An exhausted budget keeps the room paused and says what lifts it.
"""
import importlib
import os
import tempfile

import packchat

HERE = os.path.dirname(os.path.abspath(__file__))


def fresh_room():
    """Reload module state without touching any live room config."""
    importlib.reload(packchat)
    fd, path = tempfile.mkstemp(prefix="packchat-sessions-", suffix=".json")
    os.close(fd)
    os.unlink(path)
    packchat.STATE_FILE = path
    return packchat


def all_seats(pc, enabled=None):
    for u in pc.AGENT_ORDER:
        packchat.rooms[u]["session_id"] = "sid-" + u
        packchat.rooms[u]["enabled"] = True if enabled is None else (u in enabled)


def say(user, text):
    mid = packchat.next_seq()
    packchat.state["messages"].append(
        {"id": mid, "user": user, "turn": mid, "text": text})
    return mid


# ------------------------------------------------- session-change cursor tests

def test_session_switch_resets_cursor_and_replays_own_replies():
    pc = fresh_room()
    all_seats(pc)
    say("user", "first question")
    say("agent1", "my earlier answer")
    say("user", "follow-up")
    packchat.rooms["agent1"]["last_seen_id"] = 2
    packchat.rooms["agent1"]["last_seen_session"] = "sid-agent1"

    # Same session: normal delta, own reply stays excluded.
    blob = pc.compose_blob("agent1")
    assert "my earlier answer" not in blob
    assert "follow-up" in blob

    ok, _ = pc.update_seats({"agent1": {"session_id": "sid-agent1-new"}})
    assert ok is True
    assert packchat.rooms["agent1"]["last_seen_id"] == 0

    # Fresh session: recent history replays, including the seat's own reply.
    blob = pc.compose_blob("agent1")
    assert "first question" in blob
    assert "my earlier answer" in blob
    assert "follow-up" in blob


def test_saving_same_session_id_keeps_cursor_and_delta():
    pc = fresh_room()
    all_seats(pc)
    say("user", "first question")
    say("agent1", "my earlier answer")
    say("user", "follow-up")
    packchat.rooms["agent1"]["last_seen_id"] = 2
    packchat.rooms["agent1"]["last_seen_session"] = "sid-agent1"

    ok, _ = pc.update_seats({"agent1": {"session_id": "sid-agent1", "label": "Coordinator"}})
    assert ok is True
    assert packchat.rooms["agent1"]["last_seen_id"] == 2
    assert packchat.rooms["agent1"]["last_seen_session"] == "sid-agent1"
    blob = pc.compose_blob("agent1")
    assert "my earlier answer" not in blob
    assert "follow-up" in blob


def test_legacy_seat_without_session_stamp_stays_a_delta():
    """A seat saved before the stamp existed already earned its cursor in the
    current session: it must not look fresh just because the key is absent."""
    pc = fresh_room()
    all_seats(pc)
    say("user", "old question")
    say("agent1", "old answer")
    packchat.rooms["agent1"]["last_seen_id"] = 1
    assert "last_seen_session" not in packchat.rooms["agent1"]

    blob = pc.compose_blob("agent1")
    assert "old question" not in blob          # already seen
    assert "old answer" not in blob            # own reply still excluded


def test_fresh_session_replay_respects_bridge_cap():
    pc = fresh_room()
    all_seats(pc)
    for i in range(30):
        say("user", "x" * 2000 + f" tail{i}")
    pc.update_seats({"agent1": {"session_id": "sid-agent1-new"}})
    blob = pc.compose_blob("agent1")
    assert len(blob.encode("utf-8")) <= pc.BRIDGE_LIMIT
    assert "tail29" in blob                    # newest kept
    assert "tail0" not in blob                 # oldest trimmed
    assert "trimmed" in blob


def test_mid_turn_session_switch_keeps_old_reply_but_replacement_stays_fresh():
    """Mid-turn switch rule: the old reply lands in the room; the replacement session's
    cursor stays fresh and replays it on the next turn."""
    pc = fresh_room()
    all_seats(pc, enabled={"agent1"})
    say("user", "before the switch")
    say("agent1", "earlier answer")
    packchat.rooms["agent1"]["last_seen_id"] = 2
    packchat.rooms["agent1"]["last_seen_session"] = "sid-agent1"

    def switching_bridge(node_exe, agent, blob, reply_timeout_ms, **kw):
        # Operator points the seat at a new session while the bridge is busy.
        pc.update_seats({"agent1": {"session_id": "sid-agent1-new"}})
        return "reply from the old session"

    packchat.run_bridge = switching_bridge
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"
    pc.chain_runner()

    texts = [m["text"] for m in packchat.state["messages"]]
    assert "reply from the old session" in texts          # old reply kept
    seat = packchat.rooms["agent1"]
    assert seat["session_id"] == "sid-agent1-new"
    assert seat["last_seen_session"] == "sid-agent1"      # stamped with origin
    assert seat["last_seen_session"] != seat["session_id"]

    blob = pc.compose_blob("agent1")                      # replacement's first turn
    assert "before the switch" in blob
    assert "earlier answer" in blob
    assert "reply from the old session" in blob


def test_failed_bridge_after_switch_keeps_replacement_fresh():
    """Freshness is a stateless comparison, not a one-shot flag: a failed
    bridge does not advance the cursor, so the retry still replays."""
    pc = fresh_room()
    all_seats(pc, enabled={"agent1"})
    say("user", "before the switch")
    say("agent1", "old answer")
    packchat.rooms["agent1"]["last_seen_id"] = 2
    packchat.rooms["agent1"]["last_seen_session"] = "sid-agent1"
    pc.update_seats({"agent1": {"session_id": "sid-agent1-new"}})

    def failing_bridge(node_exe, agent, blob, reply_timeout_ms, **kw):
        raise RuntimeError("bridge down")

    packchat.run_bridge = failing_bridge
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"
    pc.chain_runner()

    assert packchat.state["paused"] is True
    assert packchat.state["last_error"]
    blob = pc.compose_blob("agent1")
    assert "before the switch" in blob
    assert "old answer" in blob


def test_full_reset_stamps_cursor_to_current_session():
    pc = fresh_room()
    all_seats(pc)
    say("user", "x")
    say("agent1", "y")
    packchat.rooms["agent1"]["last_seen_id"] = 2
    pc.reset_room(full=True)
    for u in pc.AGENT_ORDER:
        assert packchat.rooms[u]["last_seen_id"] == 0
        assert packchat.rooms[u]["last_seen_session"] == packchat.rooms[u]["session_id"]


# ------------------------------------------------- budget wording / lock tests

def test_exhausted_budget_refuses_resume_until_budget_or_counters_change():
    pc = fresh_room()
    all_seats(pc)
    packchat.state["budget"] = 3
    packchat.state["turns_used"] = 3
    packchat.state["paused"] = True

    ok, msg = pc.set_paused(False)
    assert ok is False
    assert msg == "Budget expended. Reset counters or raise the budget before resuming."
    assert packchat.state["paused"] is True

    # Reset counters lifts the lock.
    pc.reset_room(full=False)
    ok, msg = pc.set_paused(False)
    assert ok is True and "running" in msg
    assert packchat.state["paused"] is False


def test_ui_budget_exhaustion_and_session_wording():
    with open(os.path.join(HERE, "ui.html"), encoding="utf-8") as f:
        ui = f.read()
    wording = "Budget expended. Reset counters or raise the budget before resuming."
    assert ui.count(wording) == 2, "exact wording must appear in status line and Resume tooltip"
    assert "$('startpause').disabled = exhausted" in ui
    assert "including the seat's own past replies" in ui
