"""There is one kennel list: the Kennel Board's (owner decision 2026-12-02).

Settings -> Capacity kept a second list (settings.kennels) that fed the Kennel
dropdown on the staff booking form, while the Kennel Board kept its own. A
kennel added on one never showed on the other. The booking form now reads the
board's list. Names that existed only in the old Settings list are carried
onto the board's list once, so nothing disappears.

The global settings row is put back as it was after each test.
"""
import contextlib

import httpx

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run

_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
ADMIN = {"id": "TEST_ONE_KENNEL-admin", "role": "admin", "name": "QA", "email": "qa@example.com"}
DEFAULT = ["Kennel A", "Kennel B", "Kennel C", "Kennel D", "Suite 1", "Suite 2"]


@contextlib.contextmanager
def _saved(*, settings_list, board_list, merged=False):
    """The settings row as an install has it before the change: an old Settings list,
    a Kennel Board list (None = never edited), and nothing carried over yet."""
    run(server.get_settings())
    before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0}))
    board = {"rooms": ["Main Room"]}
    if board_list is not None:
        board["kennels"] = board_list
    if merged:
        board["settings_kennels_merged"] = True
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"kennels": settings_list, "kennel_board": board}}))
    try:
        yield
    finally:
        run(server.db.settings.replace_one({"id": "global"}, before))


def _board():
    return run(server.get_kennel_board_labels(ADMIN))["kennels"]


def _booking_form():
    """What the staff booking form's Kennel dropdown is filled from."""
    return run(_http.get("/api/settings/public")).json()["kennels"]


def test_the_booking_form_reads_the_kennel_boards_list():
    with _saved(settings_list=list(DEFAULT), board_list=["Run 1", "Run 2"]):
        assert _board() == ["Run 1", "Run 2"]
        assert _booking_form() == ["Run 1", "Run 2"]
        run(server.set_kennel_board_labels(server.KennelBoardLabelsIn(kennels=["Run 1", "Run 2", "Run 3"]), ADMIN))
        assert _booking_form() == ["Run 1", "Run 2", "Run 3"], "a kennel added on the board shows when booking"


def test_names_only_in_the_old_settings_list_are_carried_onto_the_board_once():
    with _saved(settings_list=["Run 2", "Suite 9", "  run 1 "], board_list=["Run 1", "Run 2"]):
        assert _board() == ["Run 1", "Run 2", "Suite 9"]          # "run 1" is the board's "Run 1"
        assert _booking_form() == ["Run 1", "Run 2", "Suite 9"]
        # Removing a carried-over kennel on the board sticks: it is not carried over again.
        run(server.set_kennel_board_labels(server.KennelBoardLabelsIn(kennels=["Run 1", "Run 2"]), ADMIN))
        assert _board() == ["Run 1", "Run 2"]
        assert _booking_form() == ["Run 1", "Run 2"]
        assert _board() == ["Run 1", "Run 2"]


def test_a_board_list_never_edited_takes_the_settings_list_as_it_is():
    # The board was still showing its built-in names; the owner's real kennels were in Settings.
    with _saved(settings_list=["North 1", "North 2"], board_list=None):
        assert _board() == ["North 1", "North 2"]
        assert _booking_form() == ["North 1", "North 2"]


def test_an_untouched_settings_list_adds_nothing_to_an_edited_board():
    # The Settings list still holds the six built-in names: there is nothing of the owner's to carry.
    with _saved(settings_list=list(DEFAULT), board_list=["Only Kennel"]):
        assert _board() == ["Only Kennel"]
        assert _booking_form() == ["Only Kennel"]


def test_saving_the_board_first_does_not_let_old_names_come_back_later():
    with _saved(settings_list=["Old Name"], board_list=["Run 1"]):
        # The first thing that happens is an edit on the board, before anything read the list.
        run(server.set_kennel_board_labels(server.KennelBoardLabelsIn(kennels=["Run 1", "Old Name", "Run 2"]), ADMIN))
        run(server.set_kennel_board_labels(server.KennelBoardLabelsIn(kennels=["Run 1", "Run 2"]), ADMIN))
        assert _board() == ["Run 1", "Run 2"]


def test_other_board_labels_are_untouched_by_the_carry_over():
    with _saved(settings_list=["Suite 9"], board_list=["Run 1"]):
        labels = run(server.get_kennel_board_labels(ADMIN))
        assert labels["rooms"] == ["Main Room"]
        assert labels["kennels"] == ["Run 1", "Suite 9"]


def test_settings_reports_the_boards_list_and_an_old_screen_saving_kennels_edits_it():
    with _saved(settings_list=list(DEFAULT), board_list=["Run 1"], merged=True):
        assert run(server.fetch_settings(ADMIN))["kennels"] == ["Run 1"]
        run(server.save_settings(server.SettingsIn(kennels=["Run 1", " Run 7 ", ""]), ADMIN))
        assert _board() == ["Run 1", "Run 7"]
        assert run(server.fetch_settings(ADMIN))["kennels"] == ["Run 1", "Run 7"]
