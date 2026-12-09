"""ShootProof orders brought into Gallery Sales by themselves (domains/photography/shootproof_orders.py).

ShootProof is faked (the same pretend studio as the gallery tests, plus orders). What these pin:

  * a PAID order is recorded once, by its ShootProof order number, with
    gross = grand total + discounts - tax, and becomes income the way a
    hand-entered order does; an unpaid one, or one cancelled before it was
    ever recorded, is not;
  * it is tied to the customer of the gallery it was bought from when this
    app made that gallery, else to a customer on file with the same email;
  * whether ShootProof sent the tax to the state is kept, and tax it did NOT
    send is added up as tax the studio owes;
  * running again changes nothing that didn't change; the owner's costs,
    fees, notes, payout date and choice of customer are never overwritten;
    an order cancelled later keeps its row with all its money given back;
  * not connected, or ShootProof unreachable, is said plainly, and the
    every-few-hours job only runs while connected and when it's due.
"""
import uuid
from datetime import datetime, timedelta, timezone

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import external_sales, shootproof, shootproof_orders
from test_photography_shootproof_galleries import BRAND, OWNER, TAG, _Reply, _Studio, sp  # noqa: F401 — `sp` is the connected fake

G = vars(server)
DAY = server.business_today()


def _stamp(days_ago=2, hour=15):
    return (datetime.combine(DAY - timedelta(days=days_ago), datetime.min.time()).replace(hour=hour, tzinfo=timezone.utc)).isoformat()


def _sp_order(oid, *, grand=53.5, tax=3.5, discount=0.0, paid=True, status="new", event=None, email="buyer@example.test",
              name="Sarah Jones", automatic=True, released=None, days_ago=2):
    return {"type": "order", "id": oid, "created": _stamp(days_ago), "grandTotal": grand, "salesTax": tax, "adjustment": discount,
            "shippingCharge": 0, "orderStatus": status, "paymentStatus": "paid" if paid else "unpaid", "isPaid": paid,
            "eventId": event, "eventName": "Bella - Sarah Jones", "customerName": name, "customerEmail": email,
            "isAutomaticSalesTax": automatic, "profitReleased": bool(released), "profitReleaseDate": released}


class _WithOrders(_Studio):
    def __init__(self):
        super().__init__()
        self.orders = []

    async def send(self, method, url, token, *, params=None, body=None):
        path = url.replace(shootproof.API_URL, "")
        if path == f"/brand/{BRAND}/order" and method == "GET":
            self.calls.append((method, path, params))
            if self.offline:
                raise __import__("httpx").ConnectError("offline")
            page, rows = int((params or {}).get("page") or 1), int((params or {}).get("rows") or 25)
            ordered = sorted(self.orders, key=lambda o: o["created"], reverse=True)
            return _Reply(200, {"items": ordered[(page - 1) * rows: page * rows]})
        return await super().send(method, url, token, params=params, body=body)


@pytest.fixture
def shop(sp, monkeypatch):
    fake = _WithOrders()
    fake.access_tokens, fake.refresh_tokens, fake.n = sp.access_tokens, sp.refresh_tokens, sp.n   # the connection the `sp` fixture made
    monkeypatch.setattr(shootproof, "_send", fake.send)

    async def _no_cutoff(g):
        return ""
    monkeypatch.setattr(external_sales, "cutoff", _no_cutoff)
    saved = run(server.db.system_runs.find_one({"_id": shootproof_orders.SYNC_ROW}))
    run(server.db.system_runs.delete_one({"_id": shootproof_orders.SYNC_ROW}))
    fake.owner = sp.owner
    yield fake
    ids = [s["id"] for s in run(server.db.photo_external_sales.find({"created_by": "ShootProof", "order_ref": {"$regex": "^9"}}, {"_id": 0, "id": 1}).to_list(None))]
    run(server.db.retail_sales.delete_many({external_sales.INCOME_LINK: {"$in": ids}}))
    run(server.db.photo_external_sales.delete_many({"id": {"$in": ids}}))
    run(server.db.system_runs.delete_one({"_id": shootproof_orders.SYNC_ROW}))
    if saved:
        run(server.db.system_runs.insert_one(saved))


def _sale(ref):
    return run(server.db.photo_external_sales.find_one({"provider": "shootproof", "order_ref_key": external_sales.ref_key(ref)}, {"_id": 0}))


def _income(sale):
    return run(server.db.retail_sales.find_one({external_sales.INCOME_LINK: sale["id"]}, {"_id": 0}))


def _customer(name, email=None):
    doc = {"id": str(uuid.uuid4()), "name": name, "email": email or f"{uuid.uuid4().hex[:8]}@example.test", "tag": TAG}
    run(server.db.clients.insert_one(dict(doc)))
    return doc


def test_paid_orders_come_in_once_tied_to_their_customer_and_counted_as_income(shop):
    sarah, tom = _customer("Sarah Jones"), _customer("Tom Reed", email="tom.reed@example.test")
    gallery_client = {"id": str(uuid.uuid4()), "standalone": True, "session_key": "", "booking_id": "", "client_id": sarah["id"],
                      "shootproof": {"event_id": "9002"}, "tag": TAG, "title": "Bella's photos", "status": "published"}
    run(server.db.photo_galleries.insert_one(dict(gallery_client)))
    shop.orders = [
        _sp_order(90001, grand=53.5, tax=3.5, discount=5.0, event=9002, released=_stamp(1)),         # from a gallery this app made
        _sp_order(90002, grand=21.35, tax=1.35, email="TOM.REED@example.test", name="Tom Reed", automatic=False),   # by email; tax NOT remitted
        _sp_order(90003, paid=False),                                                                # never paid: not recorded
        _sp_order(90004, status="canceled"),                                                         # cancelled before it was recorded
    ]
    out = run(server.admin_photo_external_sales_bring_in(shop.owner))
    assert (out["ok"], out["added"], out["skipped"]) == (True, 2, 2)

    first = _sale("90001")
    assert (first["gross"], first["discounts"], first["sales_tax"], first["costs"], first["fees"]) == (55.0, 5.0, 3.5, 0.0, 0.0)
    assert (first["client_id"], first["customer_name"], first["source"], first["site_remits_tax"]) == (sarah["id"], "Sarah Jones", "shootproof", True)
    assert first["order_date"] == (DAY - timedelta(days=2)).isoformat() and first["paid_out_on"] == (DAY - timedelta(days=1)).isoformat()
    row = _income(first)
    assert (row["amount"], row["tax_amount"], row["date"], row["source_kind"]) == (50.0, 0.0, first["order_date"], external_sales.INCOME_KIND)
    second = _sale("90002")
    assert (second["client_id"], second["gross"], second["site_remits_tax"]) == (tom["id"], 20.0, False)
    assert _sale("90003") is None and _sale("90004") is None

    # Gallery Sales shows them, says when they came in, and adds up the tax ShootProof did NOT send to the state.
    start, end = (DAY - timedelta(days=10)).isoformat(), DAY.isoformat()
    listed = run(server.admin_photo_external_sales(start, end, shop.owner))
    mine = {s["order_ref"]: s for s in listed["sales"] if s["order_ref"] in ("90001", "90002")}
    assert (mine["90001"]["source"], mine["90001"]["tax_owed_by_you"], mine["90002"]["tax_owed_by_you"]) == ("shootproof", 0.0, 1.35)
    assert listed["totals"]["tax_owed_by_you"] >= 1.35
    assert listed["shootproof_sync"]["connected"] is True and listed["shootproof_sync"]["added"] == 2

    # The same orders again: nothing is added twice.
    again = run(shootproof_orders.bring_in(G))
    assert (again["added"], again["unchanged"]) == (0, 2)
    assert run(server.db.photo_external_sales.count_documents({"provider": "shootproof", "order_ref_key": "90001"})) == 1


def test_the_owners_part_is_never_overwritten_and_a_later_cancellation_gives_all_the_money_back(shop):
    other = _customer("Someone Else")
    shop.orders = [_sp_order(90011, grand=42.8, tax=2.8)]
    run(shootproof_orders.bring_in(G))
    sale = _sale("90011")
    # The owner adds the lab cost and fees, a note, a payout date and who it was really for.
    body = {**{k: sale[k] for k in ("order_ref", "order_date", "gross", "discounts", "sales_tax", "refunds", "customer_name")},
            "costs": 12.5, "fees": 1.4, "notes": "8x10 lab print", "paid_out_on": DAY.isoformat(), "client_id": other["id"], "provider": "shootproof"}
    run(server.admin_photo_external_sale_edit(sale["id"], server.PhotoExternalSaleIn(**body), OWNER))

    # ShootProof changes the name, releases the payout a different day, and the order is brought in again.
    shop.orders = [_sp_order(90011, grand=42.8, tax=2.8, name="Sarah J.", released=_stamp(0))]
    assert run(shootproof_orders.bring_in(G))["updated"] == 1
    sale = _sale("90011")
    assert (sale["costs"], sale["fees"], sale["notes"], sale["paid_out_on"], sale["client_id"]) == (12.5, 1.4, "8x10 lab print", DAY.isoformat(), other["id"])
    assert sale["customer_name"] == "Sarah J.", "ShootProof's own details are brought up to date"
    assert _income(sale)["amount"] == 40.0

    # Cancelled in ShootProof afterwards: the order stays, all its money given back, nothing counted.
    shop.orders = [_sp_order(90011, grand=42.8, tax=2.8, status="canceled")]
    assert run(shootproof_orders.bring_in(G))["cancelled"] == 1
    sale = _sale("90011")
    assert (sale["refunds"], external_sales.totals(sale)["income"]) == (40.0, 0.0)
    assert _income(sale) is None


def test_not_connected_or_unreachable_is_said_plainly_and_the_job_runs_only_when_due(shop):
    shop.orders = [_sp_order(90021)]
    shop.offline = True
    with pytest.raises(Exception) as err:
        run(shootproof_orders.bring_in(G))
    assert getattr(err.value, "status_code", None) == 424 and "couldn't be read" in str(err.value.detail)
    assert run(shootproof_orders.status(G))["ok"] is False and _sale("90021") is None
    shop.offline = False

    # The job: a failed run is tried again after half an hour, not three.
    assert run(shootproof_orders.run_scheduled(G)) is None
    run(server.db.system_runs.update_one({"_id": shootproof_orders.SYNC_ROW},
                                         {"$set": {"ran_at": (datetime.now(timezone.utc) - timedelta(minutes=40)).isoformat()}}))
    assert run(shootproof_orders.run_scheduled(G))["added"] == 1
    # Run fine just now -> not due again straight away.
    assert run(shootproof_orders.run_scheduled(G)) is None
    # Three hours later it is due again.
    run(server.db.system_runs.update_one({"_id": shootproof_orders.SYNC_ROW},
                                         {"$set": {"ran_at": (datetime.now(timezone.utc) - timedelta(hours=4)).isoformat()}}))
    assert run(shootproof_orders.run_scheduled(G))["unchanged"] == 1

    run(server.admin_photo_shootproof_disconnect(shop.owner))
    assert run(shootproof_orders.run_scheduled(G)) is None, "not connected: the job does nothing, and says nothing"
    with pytest.raises(Exception) as err:
        run(shootproof_orders.bring_in(G))
    assert err.value.status_code == 409 and "isn't connected" in err.value.detail
