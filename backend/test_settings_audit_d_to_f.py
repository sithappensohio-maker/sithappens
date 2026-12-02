"""Settings audit 2026-12-02, sections D to F: one home per setting, no dead entries.

- The Google review link has one home (Settings -> Review Links). The staff
  Request Review button and the report-card email use the same link; a link
  saved only in the old Email Designer box still works and moves over.
- The Email Designer lists only emails the app actually sends.
"""
import contextlib

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from email_templates_registry import EMAIL_TEMPLATES, NOT_SENT

ADMIN = {"id": "TEST_SETTINGS_DF-admin", "role": "admin", "name": "QA", "email": "qa@example.com"}


@contextlib.contextmanager
def _links(*, review_links_google, email_designer_google):
    run(server.get_settings())
    settings_before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0}))
    email_before = run(server.db.email_settings.find_one({"_id": "singleton"}))
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"review_links": {"google_url": review_links_google}}}))
    run(server.db.email_settings.update_one({"_id": "singleton"}, {"$set": {"google_review_url": email_designer_google}}, upsert=True))
    email_service.invalidate_settings_cache()
    try:
        yield
    finally:
        run(server.db.settings.replace_one({"id": "global"}, settings_before))
        run(server.db.email_settings.delete_many({"_id": "singleton"}))
        if email_before:
            run(server.db.email_settings.insert_one(email_before))
        email_service.invalidate_settings_cache()


def _button():
    return run(server.get_review_links(ADMIN))["google_url"]


def _email():
    return run(email_service.google_review_url())


def test_the_review_links_link_is_used_by_the_button_and_the_email():
    with _links(review_links_google="https://g.page/r/NEW/review", email_designer_google="https://g.page/r/OLD/review"):
        assert _button() == "https://g.page/r/NEW/review"
        assert _email() == "https://g.page/r/NEW/review"


def test_a_link_saved_only_in_the_old_email_designer_box_still_works_everywhere():
    with _links(review_links_google="", email_designer_google="https://g.page/r/OLD/review"):
        assert _email() == "https://g.page/r/OLD/review"
        assert _button() == "https://g.page/r/OLD/review"       # the staff button gets it too


def test_saving_review_links_moves_the_link_there_and_clearing_it_hides_the_button():
    with _links(review_links_google="", email_designer_google="https://g.page/r/OLD/review"):
        # The panel opens showing the old link; saving it puts it in its one home.
        run(server.set_review_links(server.ReviewLinksIn(google_url=_button()), ADMIN))
        saved = run(server.db.settings.find_one({"id": "global"}, {"_id": 0}))
        assert saved["review_links"]["google_url"] == "https://g.page/r/OLD/review"
        assert run(server.db.email_settings.find_one({"_id": "singleton"}))["google_review_url"] == ""
        assert _email() == "https://g.page/r/OLD/review"
        # Clearing the box now really removes the link from both places.
        run(server.set_review_links(server.ReviewLinksIn(google_url=""), ADMIN))
        assert _button() == "" and _email() == ""


def test_no_link_anywhere_is_blank():
    with _links(review_links_google="", email_designer_google=""):
        assert _button() == "" and _email() == ""


def test_the_email_designer_lists_only_emails_the_app_sends():
    listed = {t["slug"] for t in run(server.list_email_templates(ADMIN)) if t["kind"] == "system"}
    registered = {t["slug"] for t in EMAIL_TEMPLATES}
    assert NOT_SENT <= registered, "a slug in NOT_SENT that is not registered is a typo"
    assert not (listed & NOT_SENT)
    assert listed == registered - NOT_SENT
    for sent in ("client_booking_approved", "client_payment_received", "account_claim"):
        assert sent in listed


def test_a_template_that_is_not_listed_still_resolves_for_an_old_override():
    # Left registered on purpose: an override saved before it was hidden must not break.
    for slug in NOT_SENT:
        assert server._email_get_template(slug) is not None
