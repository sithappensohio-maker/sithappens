"""The clip a client sends before a Video Help Session
(domains/video_sessions/clips.py).

Owner, 2026-11-28: clips need to be a few minutes long. That is hundreds of
megabytes, so a clip is uploaded in pieces, kept as a file, and played from
a short-lived link that supports seeking. These pin:

  * pieces sent in any order, or twice, become one file identical to the
    original, attached to the client's own booked, paid session;
  * the clip plays whole and by byte range, only from a valid link;
  * only a real video under the size limit, with room on the disk;
  * one clip per session, removed through the deletion log with its file;
  * unfinished uploads and clips of sessions long over are cleared;
  * the nightly media archive leaves clips out, and a media restore does
    not wipe them.

Uses the paying helpers of test_video_session_payment.py. Disposable tag
TEST_VIDEO_PAY.
"""
import os
import tarfile
import time
import uuid
from datetime import timedelta

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.backup import rules as backup_rules
from domains.video_sessions import clips
from test_video_session_payment import (  # noqa: F401 — the fixtures are used by name
    OWNER, _book, _buyer, _pay, _refused, _row, _wednesday, sent, stripe_and_settings,
)

DESK = {"id": "video-clip-desk", "role": "employee", "staff_role": "front_desk", "name": "Dee Desk",
        "permission_overrides": {"booking_edit": True, "pricing": False}}
NO_BOOKINGS = {**DESK, "id": "video-clip-reader", "permission_overrides": {"booking_edit": False}}
G = vars(server)
VIDEO = bytes(range(256)) * 40          # 10,240 bytes standing in for a phone video
PIECE = 4096                            # small pieces so one "video" is several of them


@pytest.fixture(autouse=True)
def media_in_tmp(tmp_path, monkeypatch):
    """Clips are files: keep them out of the real School media folder."""
    monkeypatch.setattr(server, "SCHOOL_MEDIA_ROOT", tmp_path / "school_media")
    (tmp_path / "school_media").mkdir()
    return tmp_path


class _Req:
    """The two things the routes read from a request."""
    def __init__(self, body=b"", headers=None):
        self._body, self.headers = body, headers or {}

    async def body(self):
        return self._body


def _paid(user, when="10:00"):
    booked = _book(user, _wednesday(), when)
    _pay(user, booked)
    return booked


def _start(user, booked, data=VIDEO, **over):
    body = server.VideoClipStartIn(**{"filename": "barking.mp4", "size_bytes": len(data), "mime": "video/mp4", **over})
    return run(server.portal_start_video_clip(booked["id"], body, user))


def _put(user, booked, upload_id, offset, data):
    return run(server.portal_put_video_clip_chunk(booked["id"], upload_id, offset, _Req(data), user))


def _upload(user, booked, data=VIDEO, order=None, **over):
    """Send `data` in pieces (optionally in a given order) and finish."""
    up = _start(user, booked, data, **over)
    offsets = list(range(0, len(data), PIECE))
    for off in (order or offsets):
        _put(user, booked, up["upload_id"], off, data[off:off + PIECE])
    return run(server.portal_finish_video_clip(booked["id"], up["upload_id"], user))


def _media(booked):
    return run(server.db.homework_media.find({"video_session_id": booked["id"]}, {"_id": 0}).to_list(10))


def _link(booked, who):
    return run(server.video_session_clip(booked["id"], who))


def _play(link, range_header=None):
    token = link["stream_path"].rsplit("/", 1)[1]
    resp = run(server.video_session_clip_stream(token, _Req(headers={"range": range_header} if range_header else {})))

    async def collect():
        out = b""
        if hasattr(resp, "body_iterator"):
            async for block in resp.body_iterator:
                out += block
        return out
    return resp, run(collect())


# ───────────────────────────── uploading in pieces

def test_pieces_in_any_order_become_one_file_attached_to_the_session():
    with _buyer() as user:
        booked = _paid(user)
        out = _upload(user, booked, order=[8192, 0, 4096, 0])   # out of order, and the first piece sent twice
        assert out["has_clip"] is True and out["clip_filename"] == "barking.mp4" and out["clip_size_bytes"] == len(VIDEO)
        rows = _media(booked)
        assert len(rows) == 1 and rows[0]["homework_id"] is None and rows[0]["storage_backend"] == "filesystem"
        assert (rows[0]["mime"], rows[0]["size_bytes"], rows[0]["dog_id"]) == ("video/mp4", len(VIDEO), user["dog_id"])
        assert "data" not in rows[0], "the video is a file, not a field in the database"
        with open(rows[0]["storage_path"], "rb") as fh:
            assert fh.read() == VIDEO
        assert clips.root(G) in __import__("pathlib").Path(rows[0]["storage_path"]).parents
        assert not (clips.root(G) / "_incoming").exists() or not list((clips.root(G) / "_incoming").iterdir())
        assert run(server.video_session_info(user))["clip_max_bytes"] == clips.MAX_BYTES >= 500 * 1024 * 1024


def test_an_upload_with_a_piece_missing_is_not_accepted():
    with _buyer() as user:
        booked = _paid(user)
        up = _start(user, booked)
        _put(user, booked, up["upload_id"], 0, VIDEO[:PIECE])
        _put(user, booked, up["upload_id"], 8192, VIDEO[8192:])
        e = _refused(lambda: run(server.portal_finish_video_clip(booked["id"], up["upload_id"], user)), 409)
        assert e.headers["X-Expected-Offset"] == str(PIECE) and _media(booked) == []
        _put(user, booked, up["upload_id"], 4096, VIDEO[4096:8192])   # the missing piece arrives: now it finishes
        assert run(server.portal_finish_video_clip(booked["id"], up["upload_id"], user))["has_clip"] is True


def test_only_the_sessions_own_client_can_send_and_only_a_real_video_that_fits():
    with _buyer() as user, _buyer() as stranger:
        booked = _paid(user)
        _refused(lambda: _start(stranger, booked), 403)
        _refused(lambda: _start(OWNER, booked), 403)                       # the clip is the client's to send
        assert "video file" in _refused(lambda: _start(user, booked, mime="text/html"), 400).detail
        assert "too large" in _refused(lambda: _start(user, booked, size_bytes=clips.MAX_BYTES + 1), 400).detail
        up = _start(user, booked)
        _refused(lambda: _put(stranger, booked, up["upload_id"], 0, VIDEO[:PIECE]), 403)
        _refused(lambda: _put(user, booked, up["upload_id"], len(VIDEO) - 10, VIDEO[:PIECE]), 400)   # runs past the end
        _refused(lambda: _put(user, booked, up["upload_id"], 0, b""), 400)
        _refused(lambda: _put(user, booked, "../../etc", 0, VIDEO[:PIECE]), 404)                     # not an upload id
        _refused(lambda: _put(user, booked, uuid.uuid4().hex, 0, VIDEO[:PIECE]), 404)
        assert run(server.portal_abort_video_clip(booked["id"], up["upload_id"], user)) == {"ok": True}
        _refused(lambda: _put(user, booked, up["upload_id"], 0, VIDEO[:PIECE]), 404)

        unpaid = _book(user, _wednesday())
        assert "paid for" in _refused(lambda: _start(user, unpaid), 409).detail
        run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"status": "completed"}}))
        _refused(lambda: _start(user, booked), 409)                        # finished: too late for a clip
        assert _media(booked) == []


def test_a_session_that_closes_mid_upload_keeps_nothing():
    with _buyer() as user:
        booked = _paid(user)
        up = _start(user, booked)
        for off in range(0, len(VIDEO), PIECE):
            _put(user, booked, up["upload_id"], off, VIDEO[off:off + PIECE])
        run(server.cancel_booking(booked["id"], False, OWNER))
        _refused(lambda: run(server.portal_finish_video_clip(booked["id"], up["upload_id"], user)), 409)
        assert _media(booked) == [] and not [p for p in clips.root(G).glob("*.mp4")]


def test_an_upload_is_refused_when_the_disk_is_nearly_full(monkeypatch):
    with _buyer() as user:
        booked = _paid(user)
        monkeypatch.setattr(clips.shutil, "disk_usage", lambda p: type("U", (), {"free": clips.SPARE_BYTES + 100})())
        e = _refused(lambda: _start(user, booked), 507)
        assert "message us" in e.detail


# ───────────────────────────── watching

def test_the_clip_plays_whole_and_by_byte_range_from_its_link():
    with _buyer() as user, _buyer() as stranger:
        booked = _paid(user)
        _upload(user, booked)
        for who in (user, OWNER, DESK):
            link = _link(booked, who)
            assert link["filename"] == "barking.mp4" and link["size_bytes"] == len(VIDEO) and "data" not in link
        _refused(lambda: _link(booked, stranger), 403)
        _refused(lambda: _link(booked, NO_BOOKINGS), 403)

        resp, body = _play(link)
        assert resp.status_code == 200 and body == VIDEO and resp.media_type == "video/mp4"
        assert resp.headers["accept-ranges"] == "bytes" and resp.headers["content-length"] == str(len(VIDEO))
        assert resp.headers["x-content-type-options"] == "nosniff"

        resp, body = _play(link, "bytes=100-199")                 # scrubbing
        assert resp.status_code == 206 and body == VIDEO[100:200]
        assert resp.headers["content-range"] == f"bytes 100-199/{len(VIDEO)}"
        resp, body = _play(link, "bytes=10000-")                  # open-ended, as a phone asks
        assert resp.status_code == 206 and body == VIDEO[10000:]
        resp, body = _play(link, "bytes=-50")                     # the last 50 bytes
        assert resp.status_code == 206 and body == VIDEO[-50:]
        resp, body = _play(link, f"bytes={len(VIDEO)}-")          # past the end
        assert resp.status_code == 416 and resp.headers["content-range"] == f"bytes */{len(VIDEO)}"


def test_a_link_that_is_not_a_valid_clip_link_plays_nothing():
    with _buyer() as user:
        booked = _paid(user)
        _upload(user, booked)
        media_id = _media(booked)[0]["id"]
        expired = server.jwt.encode({"kind": "video_session_clip", "mid": media_id, "exp": int(time.time()) - 5},
                                    server.JWT_SECRET, algorithm=server.JWT_ALG)
        other_kind = server.jwt.encode({"kind": "login", "mid": media_id, "exp": int(time.time()) + 600},
                                       server.JWT_SECRET, algorithm=server.JWT_ALG)
        forged = server.jwt.encode({"kind": "video_session_clip", "mid": media_id, "exp": int(time.time()) + 600},
                                   "not-the-secret-not-the-secret-not-the-secret", algorithm=server.JWT_ALG)
        for token in (expired, other_kind, forged, "nonsense"):
            _refused(lambda: run(server.video_session_clip_stream(token, _Req())), 403)
        # A link only ever names a video-session clip, never other media in the same collection.
        other = f"TEST_VIDEO_PAY-media-{uuid.uuid4().hex[:6]}"
        run(server.db.homework_media.insert_one({"id": other, "homework_id": "hw", "kind": "video", "data": "data:video/mp4;base64,AAAA"}))
        try:
            good = server.jwt.encode({"kind": "video_session_clip", "mid": other, "exp": int(time.time()) + 600},
                                     server.JWT_SECRET, algorithm=server.JWT_ALG)
            _refused(lambda: run(server.video_session_clip_stream(good, _Req())), 404)
        finally:
            run(server.db.homework_media.delete_many({"id": other}))


# ───────────────────────────── one clip, and tidying up

def test_a_new_clip_replaces_the_old_one_and_removing_it_removes_the_file():
    with _buyer() as user:
        booked = _paid(user)
        _upload(user, booked)
        first = _media(booked)[0]
        second_video = VIDEO[::-1]
        _upload(user, booked, second_video, filename="second.mov", mime="video/quicktime")
        rows = _media(booked)
        assert [r["filename"] for r in rows] == ["second.mov"] and rows[0]["storage_path"].endswith(".mov")
        assert not os.path.exists(first["storage_path"]), "the old file is gone, not left on the disk"
        assert run(server.db.deleted_records.find_one({"collection": "homework_media", "record_id": first["id"]}))
        assert _play(_link(booked, user))[1] == second_video

        out = run(server.portal_remove_video_session_clip(booked["id"], user))
        assert out["has_clip"] is False and _media(booked) == [] and not os.path.exists(rows[0]["storage_path"])
        assert "clip_media_id" not in _row(booked)["video"]
        _refused(lambda: _link(booked, user), 404)
        assert run(server.portal_remove_video_session_clip(booked["id"], user))["has_clip"] is False   # again: nothing changes


def test_a_clip_whose_file_is_gone_says_so_instead_of_failing():
    with _buyer() as user:
        booked = _paid(user)
        _upload(user, booked)
        os.remove(_media(booked)[0]["storage_path"])    # as after a restore that brought the record back without the file
        assert "no longer on the server" in _refused(lambda: _link(booked, OWNER), 404).detail


def test_unfinished_uploads_and_clips_of_sessions_long_over_are_cleared():
    with _buyer() as user:
        long_over, recent, live = _paid(user, "10:00"), _paid(user, "13:00"), _paid(user, "15:00")
        for b in (long_over, recent, live):
            _upload(user, b)
        today = server.business_today()
        run(server.db.bookings.update_one({"id": long_over["id"]}, {"$set": {
            "status": "completed", "date": (today - timedelta(days=clips.CLIP_KEEP_DAYS + 1)).isoformat()}}))
        run(server.db.bookings.update_one({"id": recent["id"]}, {"$set": {
            "status": "completed", "date": (today - timedelta(days=3)).isoformat()}}))
        old_file = _media(long_over)[0]["storage_path"]

        stale = _start(user, live)["upload_id"]
        fresh = _start(user, live)["upload_id"]
        ancient = time.time() - (clips.STALE_UPLOAD_HOURS + 1) * 3600
        os.utime(clips.root(G) / "_incoming" / stale, (ancient, ancient))

        run(server.admin_video_sessions(OWNER))   # opening the staff screen tidies up
        assert _media(long_over) == [] and not os.path.exists(old_file)
        assert not _row(long_over)["video"].get("clip_media_id")
        assert len(_media(recent)) == 1 and len(_media(live)) == 1
        assert not (clips.root(G) / "_incoming" / stale).exists()
        assert (clips.root(G) / "_incoming" / fresh).exists()


def _keep(days):
    from domains.video_sessions import sessions
    return run(server.admin_save_video_session_settings(server.VideoSettingsIn(
        enabled=True, join_url="https://meet.example.com/pay-room", min_lead_hours=12, max_advance_days=365,
        hours=sessions.default_hours(), clip_keep_days=days), OWNER))


def test_the_owner_chooses_how_long_videos_are_kept_and_the_clean_up_runs_daily():
    """Was a gap: 30 days, fixed, and cleared only when someone opened the
    staff screen. Videos are not in the nightly backup, so how long they
    stay is the owner's call."""
    assert _keep(90)["clip_keep_days"] == 90 and _keep(90)["clip_keep_choices"] == [30, 90, 180, 365]
    with _buyer() as user:
        at_60, at_100 = _paid(user, "10:00"), _paid(user, "13:00")
        today = server.business_today()
        for booked, age in ((at_60, 60), (at_100, 100)):
            _upload(user, booked)
            run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {
                "status": "completed", "date": (today - timedelta(days=age)).isoformat()}}))
        assert _link(at_60, OWNER)["keep_days"] == 90   # the screen can say how long it has
        out = run(clips.prune(G))
        assert out["old_clips"] == 1 and len(_media(at_60)) == 1 and _media(at_100) == []
        assert _keep(30)["clip_keep_days"] == 30
        assert run(clips.prune(G))["old_clips"] == 1 and _media(at_60) == []
    # Anything that isn't one of the offered choices is the shortest, never "forever" by accident.
    assert _keep(7)["clip_keep_days"] == 30 and _keep(3650)["clip_keep_days"] == 30
    # The clean-up is a daily job of its own, not a side effect of opening a screen.
    assert "video_clip_prune" in [name for name, _ in server._scheduler_jobs()]


def test_staff_can_save_a_copy_of_a_clients_video():
    """Videos are deleted after the keep time and are not in the backups, so
    staff need a way to hold on to one that matters."""
    with _buyer() as user:
        booked = _paid(user)
        _upload(user, booked, filename='Rex "barks" at <door>.MOV', mime="video/quicktime")
        assert "download_path" not in _link(booked, user), "the client already has their own file"
        link = _link(booked, DESK)
        assert link["download_path"] != link["stream_path"]
        resp, body = _play({"stream_path": link["download_path"]})
        assert body == VIDEO and resp.headers["content-disposition"] == 'attachment; filename="Rex _barks_ at _door_.MOV"'
        resp, _ = _play(link)   # the ordinary link still plays in the page
        assert resp.headers["content-disposition"] == "inline"


# ───────────────────────────── backups

def test_the_nightly_media_archive_leaves_clips_out_and_a_restore_does_not_wipe_them(media_in_tmp, monkeypatch):
    assert clips.CLIP_DIR in backup_rules.MEDIA_DIRS_NOT_ARCHIVED
    backups = media_in_tmp / "backups"
    backups.mkdir()
    monkeypatch.setattr(server, "BACKUP_ROOT", str(backups))
    school = media_in_tmp / "school_media"
    (school / "lesson.mp4").write_bytes(b"school lesson video")
    with _buyer() as user:
        booked = _paid(user)
        _upload(user, booked)
        clip_file = _media(booked)[0]["storage_path"]

        made = server._write_school_media_archive(str(backups), "TESTSTAMP")
        assert made["files"] == 1 and made["verified"] is True
        with tarfile.open(made["path"], "r:gz") as tf:
            names = [m.name for m in tf.getmembers()]
        assert "school_media/lesson.mp4" in names and not [n for n in names if clips.CLIP_DIR in n]

        # A media restore swaps the whole folder for the archive's copy: the clips must come across.
        (school / "lesson.mp4").unlink()
        (school / "added-later.mp4").write_bytes(b"x")
        out = run(server.admin_restore_school_media(server.SchoolMediaRestoreIn(filename=made["filename"]), OWNER))
        assert out["ok"] is True
        assert (school / "lesson.mp4").read_bytes() == b"school lesson video" and not (school / "added-later.mp4").exists()
        assert os.path.exists(clip_file) and _play(_link(booked, user))[1] == VIDEO
