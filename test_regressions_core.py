"""Fix-verification tests for PackChat-3 (fake transports only).

Run: python -m pytest test_regressions_core.py -v
Covers: generation counter (success + failure), counters-only reset, legacy
state load, overlapping runners, and the stale-PASS-after-flush distinction.
"""
import importlib
import json
import os
import tempfile
import threading

import packchat


def fresh_room():
    """Reload module state without touching any live room config."""
    importlib.reload(packchat)
    fd, path = tempfile.mkstemp(prefix="packchat-core-", suffix=".json")
    os.close(fd)
    os.unlink(path)
    packchat.STATE_FILE = path
    return packchat


def all_seats(pc, enabled=None):
    for u in pc.AGENT_ORDER:
        packchat.rooms[u]["session_id"] = "sid-" + u
        packchat.rooms[u]["enabled"] = True if enabled is None else (u in enabled)


def test_counters_reset_does_not_bump_generation():
    """Non-full reset keeps transcript and in-flight turns by design."""
    pc = fresh_room()
    all_seats(pc)
    gen = packchat.state["generation"]
    ok, _ = pc.reset_room(full=False)
    assert ok is True
    assert packchat.state["generation"] == gen
    ok, _ = pc.reset_room(full=True)
    assert ok is True
    assert packchat.state["generation"] == gen + 1


def test_generation_defaults_on_legacy_state_load():
    """A saved state written before generation existed loads safely at 0."""
    pc = fresh_room()
    with open(packchat.STATE_FILE, "w", encoding="utf-8") as f:
        json.dump({"room": {"budget": 6, "messages": []}, "seats": {}}, f)
    pc.load_all()
    assert packchat.state["generation"] == 0


def test_stale_runner_leaves_new_runner_ownership_and_signal_alone():
    """Overlapping-runner case: new runner starts before the old bridge returns.

    The stale runner must not touch state['runner'], turn_done, or the new
    room's transcript when its bridge finally returns.
    """
    pc = fresh_room()
    all_seats(pc)

    old_entered, old_release = threading.Event(), threading.Event()
    new_entered, new_release = threading.Event(), threading.Event()
    calls = []

    def old_bridge(node_exe, agent, blob, reply_timeout_ms, **kw):
        old_entered.set()
        old_release.wait(timeout=10)
        return "stale reply from old generation"

    def new_bridge(node_exe, agent, blob, reply_timeout_ms, **kw):
        calls.append(agent)
        new_entered.set()
        new_release.wait(timeout=10)
        return "fresh reply from new generation"

    packchat.run_bridge = old_bridge
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"
    old = threading.Thread(target=packchat.chain_runner, daemon=True)
    old.start()
    assert old_entered.wait(timeout=5)

    # Operator wipes the room and starts a new run while old bridge is blocked.
    pc.reset_room(full=True)
    packchat.turn_done.clear()
    packchat.run_bridge = new_bridge
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent2"
    new = threading.Thread(target=packchat.chain_runner, daemon=True)
    new.start()
    assert new_entered.wait(timeout=5)
    assert packchat.state["runner"] == "agent2"

    # Old bridge returns while the new runner is still mid-generation.
    packchat.turn_done.clear()
    old_release.set()
    old.join(timeout=10)
    assert not old.is_alive()
    assert packchat.state["runner"] == "agent2", "stale runner overwrote ownership"
    assert not packchat.turn_done.is_set(), "stale runner fired completion signal"
    assert [m["text"] for m in packchat.state["messages"]] == []
    assert packchat.state["last_error"] is None

    # New runner finishes normally and owns its completion signal.
    new_release.set()
    new.join(timeout=10)
    assert not new.is_alive()
    assert packchat.turn_done.is_set()
    texts = [m["text"] for m in packchat.state["messages"]]
    assert "fresh reply from new generation" in texts
    assert "stale reply from old generation" not in texts


def test_stale_pass_after_flush_not_counted_but_new_turn_can_pass():
    """Distinguishes the stale PASS from a genuine all-PASS lap on the new message."""
    pc = fresh_room()
    all_seats(pc, enabled={"agent1"})
    replies = iter(["PASS", "real answer to the new message"])

    def bridge(node_exe, agent, blob, reply_timeout_ms, **kw):
        state_on_entry = (list(packchat.state["pass_round"]), packchat.state["paused"])
        observed.append(state_on_entry)
        return next(replies)

    observed = []
    packchat.run_bridge = bridge
    packchat.state["pending"] = ["brand new human message"]
    packchat.state["paused"] = False
    packchat.state["queue_next"] = "agent1"
    packchat.chain_runner()

    texts = [m["text"] for m in packchat.state["messages"]]
    assert texts.count("PASS") == 1       # recorded in transcript, not counted
    assert "brand new human message" in texts
    assert "real answer to the new message" in texts
    assert not packchat.state["paused"]
    assert packchat.state["pass_round"] == []
    assert observed == [([], False), ([], False)], (
        f"stale PASS must not carry into the new lap: {observed!r}")
    assert packchat.state["turns_used"] == 1  # PASS spent no budget
