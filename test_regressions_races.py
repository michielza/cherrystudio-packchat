"""Regression reproductions for the four PackChat-3 issues at 7298bdf.

Covers: reset race + PASS-during-new-message.
Fake transports only, mirroring the pack testing convention; run_bridge stubbed.
Run with:
  python -m pytest test_regressions_races.py -v
"""
import importlib
import os
import tempfile
import threading
import time

import packchat  # noqa: E402


def fresh_room():
    """Reset module state WITHOUT touching the live room's state/room.json."""
    importlib.reload(packchat)
    fd, path = tempfile.mkstemp(prefix="packchat-test-", suffix=".json")
    os.close(fd)
    os.unlink(path)
    packchat.STATE_FILE = path
    return packchat


# --------------------------------------------------------- issue 1: reset race

def test_full_reset_race_stale_reply_lands_in_fresh_room():
    """REPRO (red until generation counter lands): a reply generated before a
    full reset must NOT be appended to the wiped room.

    Sequence: chain_runner captures state, releases lock, blocks inside
    run_bridge. Operator full-resets (transcript cleared, room paused,
    runner=None). Bridge then returns. chain_runner re-acquires the lock and
    appends the stale reply with next_seq() into the FRESH room.
    """
    pc = fresh_room()
    for u in pc.AGENT_ORDER:
        packchat.rooms[u]["session_id"] = "sid-" + u

    bridge_entered = threading.Event()
    bridge_release = threading.Event()

    def blocking_bridge(node_exe, agent, blob, reply_timeout_ms, **kw):
        bridge_entered.set()
        bridge_release.wait(timeout=10)
        return "stale reply from before the reset"

    packchat.run_bridge = blocking_bridge
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"

    t = threading.Thread(target=packchat.chain_runner, daemon=True)
    t.start()
    assert bridge_entered.wait(timeout=5), "bridge was never entered"

    ok, msg = packchat.reset_room(full=True)
    assert ok is True
    assert packchat.state["messages"] == [], "reset should wipe transcript"

    bridge_release.set()
    t.join(timeout=10)
    assert not t.is_alive()

    leaked = [m for m in packchat.state["messages"] if m["user"] == "agent1"]
    assert leaked == [], (
        f"STALE REPLY LEAKED INTO FRESH ROOM after full reset: {leaked!r}")


def test_full_reset_race_stale_error_lands_in_fresh_room():
    """Same race on the exception branch (the exception-branch guard): a bridge failure
    after a reset writes last_error into the wiped room and re-pauses it."""
    pc = fresh_room()
    for u in pc.AGENT_ORDER:
        packchat.rooms[u]["session_id"] = "sid-" + u

    bridge_entered = threading.Event()
    bridge_release = threading.Event()

    def failing_bridge(node_exe, agent, blob, reply_timeout_ms, **kw):
        bridge_entered.set()
        bridge_release.wait(timeout=10)
        raise RuntimeError("boom after reset")

    packchat.run_bridge = failing_bridge
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"

    t = threading.Thread(target=packchat.chain_runner, daemon=True)
    t.start()
    assert bridge_entered.wait(timeout=5)

    packchat.reset_room(full=True)
    bridge_release.set()
    t.join(timeout=10)

    assert packchat.state["last_error"] is None, (
        f"STALE ERROR LEAKED INTO FRESH ROOM: {packchat.state['last_error']!r}")


# ------------------------------------------------- issue 2: PASS during flush

def test_stale_pass_does_not_pause_right_after_new_human_message():
    """REPRO (red until the not-flushed gate lands): a PASS reply whose turn
    flushed a queued human message must not count toward the pass lap.

    Single enabled seat + flushed user message: the stale PASS immediately
    satisfies enabled.issubset(pass_round) and pauses the room right after
    the human said something new — the exact opposite of what the user wants.
    """
    pc = fresh_room()
    for u in pc.AGENT_ORDER:
        packchat.rooms[u]["session_id"] = "sid-" + u
        packchat.rooms[u]["enabled"] = (u == "agent1")  # single enabled seat

    # Distinguishing stub (the distinguishing stub): the FIRST turn answers with the
    # stale PASS; the SECOND turn — genuinely new, after the flush — answers
    # for real. A constant-PASS stub would pause legitimately on turn two and
    # mask whether the stale PASS was counted.
    replies = iter(["PASS", "real answer to the new message"])
    packchat.run_bridge = lambda *a, **kw: next(replies)
    packchat.state["pending"] = ["brand new human message"]
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"

    packchat.chain_runner()  # start-stop mode, single seat -> returns

    texts = [m["text"] for m in packchat.state["messages"]]
    assert "brand new human message" in texts, "flushed message missing"
    assert "real answer to the new message" in texts, "second turn never ran"
    assert packchat.state["pass_round"] == [], (
        f"stale PASS counted in the lap: {packchat.state['pass_round']!r}")
    assert packchat.state["turns_used"] == 1, (
        f"expected only the real reply to spend budget, got "
        f"{packchat.state['turns_used']}")
    assert not packchat.state["paused"], (
        "ROOM PAUSED on a stale PASS immediately after a NEW human message")


def test_pass_counts_when_no_new_message_flushed():
    """Control (green today): with nothing queued, a PASS from the only
    enabled seat SHOULD pause the room — the gate must not break the gate."""
    pc = fresh_room()
    for u in pc.AGENT_ORDER:
        packchat.rooms[u]["session_id"] = "sid-" + u
        packchat.rooms[u]["enabled"] = (u == "agent1")

    packchat.run_bridge = lambda *a, **kw: "PASS"
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"

    packchat.chain_runner()
    assert packchat.state["paused"] is True, "legit all-pass lap should pause"