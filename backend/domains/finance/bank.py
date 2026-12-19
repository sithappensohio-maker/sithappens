"""Finance → Bank: bring in bank and card transactions by upload or paste, and
mark each one Business, Personal, Split, Transfer, Already counted or Other income.

There is no bank login. The owner uploads a CSV export (Relay) or pastes rows
copied from a web page (Stripe's activity table, whose export download fails).
`parse_rows` reads either: it finds the columns by their header names, or uses
a column choice the owner made once for that header layout, which is kept in
`bank_import_formats` so the next upload of the same layout needs no choosing.

Rows go into `bank_transactions` as "unreviewed". Nothing dated before
START_DATE comes in (the owner starts fresh on 2027-01-01), pending rows wait
until they have posted, and a row already brought in is never brought in again:
its fingerprint (account, date, amount, payee, reference, balance, and which
copy of an identical row it is within the upload) is unique.

Marking money out Business (or the business part of a Split) writes a normal
expense, tagged with the transaction, so the P&L, Tax Center and reports pick it
up with no change. It is written straight to `expenses`, like the Stripe fee
expenses, not through POST /expenses: a card or bank payment never touches the
cash drawer, so a closed register day does not refuse it. Undo puts the row back
to unreviewed and deletes that expense through the deletion log.

Each unreviewed row may carry a suggestion (see "matching" below): a bill or
expense already logged, staff pay, cash carried to the bank, a Stripe payout,
or the other half of a transfer between two accounts. Accepting it records the
match, and a record can be matched by one row only.

Personal, Transfer, Already counted and Other income are recorded on the row
only for now; owner's draw, owner contributions and other income reach the
reports in a later step.
"""
import csv
import hashlib
import io
import re
import uuid
from datetime import date, timedelta
from typing import Any, Dict, List, Literal, Optional, Tuple

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

from domains.backup import deletion_log

START_DATE = "2027-01-01"
MAX_TEXT = 3_000_000            # an upload or paste, in characters
MAX_ROWS = 5000

FIELDS = ("date", "payee", "description", "amount", "debit", "credit", "status", "reference", "balance", "type")
# Header names that mean each field, lower-cased. First match wins, left to right.
ALIASES: Dict[str, Tuple[str, ...]] = {
    "date": ("date", "transaction date", "posted date", "posting date", "created", "created date", "post date"),
    "payee": ("payee", "merchant", "name", "vendor", "counterparty"),
    "description": ("description", "memo", "details", "note"),
    "amount": ("amount", "net", "net amount"),
    "debit": ("debit", "withdrawal", "withdrawals", "money out"),
    "credit": ("credit", "deposit", "deposits", "money in"),
    "status": ("status",),
    "reference": ("reference", "card", "account name"),
    "balance": ("balance", "running balance"),
    "type": ("transaction type", "type"),
}
MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], start=1)}

UNDO_FIELDS = {k: "" for k in ("category", "business_amount", "personal_amount", "note", "decided_at", "decided_by",
                                "expense_id", "match_key", "match_label", "rule_id", "rule_label")}
OUT_DECISIONS = ("business", "split", "personal", "transfer", "already_counted")
IN_DECISIONS = ("already_counted", "transfer", "personal", "other_income")


# ───────────────────────── reading an upload or a paste ─────────────────────────

def _cells(text: str) -> List[List[str]]:
    """Rows of cells. A paste from a web page is tab-separated; a CSV export is comma-separated."""
    text = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    first = next((ln for ln in text.split("\n") if ln.strip()), "")
    delim = "\t" if "\t" in first else ","
    rows = [[c.strip() for c in r] for r in csv.reader(io.StringIO(text), delimiter=delim)]
    return [r for r in rows if any(c for c in r)]


def header_signature(header: List[str]) -> str:
    return "|".join(h.strip().lower() for h in header)


def detect_mapping(header: List[str]) -> Dict[str, int]:
    """Which column holds each field, found by header name."""
    names = [h.strip().lower() for h in header]
    found: Dict[str, int] = {}
    for field in FIELDS:
        for alias in ALIASES[field]:
            if alias in names and names.index(alias) not in found.values():
                found[field] = names.index(alias)
                break
    # No payee column: the description is the payee (and there is no separate description).
    if "payee" not in found and "description" in found:
        found["payee"] = found.pop("description")
    return found


def mapping_ready(mapping: Dict[str, int]) -> bool:
    return "date" in mapping and "payee" in mapping and ("amount" in mapping or "debit" in mapping or "credit" in mapping)


def parse_amount(raw: str) -> Optional[float]:
    """"-$38.42", "$213.32", "(12.00)", "1,204.50", "−5" → a number; anything else → None."""
    s = (raw or "").strip().replace("\u2212", "-").replace("$", "").replace(",", "").replace(" ", "")
    s = re.sub(r"(?i)usd", "", s)
    if not s:
        return None
    neg = s.startswith("(") and s.endswith(")")
    s = s.strip("()")
    if s.startswith("+"):
        s = s[1:]
    try:
        v = float(s)
    except ValueError:
        return None
    return round(-abs(v) if neg else v, 2)


def parse_date(raw: str, today: date) -> Optional[str]:
    """12/18/2026, 12/18/26, 2026-12-18, "Dec 18", "Dec 18, 2026", "December 18 2026" → ISO date.
    A date with no year (Stripe's table) is this year, or last year when that would be in the future."""
    s = (raw or "").strip()
    if not s:
        return None
    s = s.split("T")[0].split(" at ")[0].strip()
    try:
        m = re.fullmatch(r"(\d{4})-(\d{1,2})-(\d{1,2})", s)
        if m:
            return date(int(m[1]), int(m[2]), int(m[3])).isoformat()
        m = re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{2}|\d{4})", s)
        if m:
            y = int(m[3]) + (2000 if len(m[3]) == 2 else 0)
            return date(y, int(m[1]), int(m[2])).isoformat()
        m = re.fullmatch(r"([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,?\s+.*)?", s)
        if m and m[1][:3].lower() in MONTHS:
            mon, day = MONTHS[m[1][:3].lower()], int(m[2])
            if m[3]:
                return date(int(m[3]), mon, day).isoformat()
            d = date(today.year, mon, day)
            return (d if d <= today else date(today.year - 1, mon, day)).isoformat()
    except ValueError:
        return None
    return None


def _cell(row: List[str], mapping: Dict[str, int], field: str) -> str:
    i = mapping.get(field)
    return row[i].strip() if i is not None and i < len(row) else ""


def parse_rows(text: str, mapping: Optional[Dict[str, int]], today: date) -> Dict[str, Any]:
    """Read an upload or a paste. Returns the header, the mapping used, and every row read,
    each with its problem (if any). Writes nothing."""
    cells = _cells(text)
    if not cells:
        raise HTTPException(status_code=400, detail="That file or paste is empty.")
    header, body = cells[0], cells[1:]
    used = dict(mapping) if mapping else detect_mapping(header)
    used = {k: int(v) for k, v in used.items() if k in FIELDS and v is not None and 0 <= int(v) < len(header)}
    out = {"header": header, "signature": header_signature(header), "mapping": used,
           "ready": mapping_ready(used), "rows": []}
    if not out["ready"]:
        return out
    if len(body) > MAX_ROWS:
        raise HTTPException(status_code=400, detail=f"That has {len(body)} rows. Upload at most {MAX_ROWS} at a time.")
    for n, row in enumerate(body, start=2):
        rec: Dict[str, Any] = {"line": n}
        when = parse_date(_cell(row, used, "date"), today)
        if "amount" in used:
            amount = parse_amount(_cell(row, used, "amount"))
        else:
            out_amt, in_amt = parse_amount(_cell(row, used, "debit")), parse_amount(_cell(row, used, "credit"))
            amount = None if out_amt is None and in_amt is None else round((in_amt or 0) - abs(out_amt or 0), 2)
        status = _cell(row, used, "status")
        rec.update({
            # A row with no payee (a Stripe "Inbound payment" has no description) is named by its type.
            "date": when, "amount": amount, "payee": (_cell(row, used, "payee") or _cell(row, used, "type"))[:120],
            "description": _cell(row, used, "description")[:200], "reference": _cell(row, used, "reference")[:120],
            "status": status[:40], "type": _cell(row, used, "type")[:60],
            "balance": parse_amount(_cell(row, used, "balance")),
        })
        if not when:
            rec["problem"] = "no date it could read"
        elif amount is None:
            rec["problem"] = "no amount it could read"
        elif amount == 0:
            rec["problem"] = "zero amount"
        elif "pending" in status.lower():
            rec["problem"] = "pending"
        elif when < START_DATE:
            rec["problem"] = "before_start"
        out["rows"].append(rec)
    return out


def fingerprint(account: str, rec: Dict[str, Any], copy: int) -> str:
    key = "|".join(str(x) for x in (
        account.strip().lower(), rec["date"], f"{rec['amount']:.2f}", rec["payee"].strip().lower(),
        rec["reference"].strip().lower(), "" if rec["balance"] is None else f"{rec['balance']:.2f}", copy))
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def with_fingerprints(account: str, rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Each good row with its fingerprint. Two identical rows in one upload (two $5 coffees the
    same day) are told apart by which copy they are, so both come in, and both are skipped
    the next time the same rows are uploaded."""
    seen: Dict[str, int] = {}
    out = []
    for rec in rows:
        if rec.get("problem"):
            continue
        base = fingerprint(account, rec, 0)
        copy = seen.get(base, 0)
        seen[base] = copy + 1
        out.append({**rec, "fingerprint": base if copy == 0 else fingerprint(account, rec, copy)})
    return out


def _payment_method(reference: str, type_: str) -> str:
    text = f"{reference} {type_}".lower()
    return "card" if ("card" in text or "issuing" in text or "spend" in text) else "transfer"


# ───────────────────── matching: so nothing is counted twice ─────────────────────
#
# A bank row often shows money the app already knows about: a bill marked paid or an
# expense typed in by hand, staff pay from Payday, cash carried from the drawer to the
# bank, a Stripe payout, or the other half of a move between two of the owner's accounts.
# Each unreviewed row gets at most one suggestion. A suggestion tied to a record has a
# match key ("expense:<id>"); accepting it stores the key on the row, and a unique index
# lets one record be matched by one row only. Rows that only look like sales arriving
# (Stripe, Venmo, PayPal) get a suggestion with no key.

MATCH_DAYS = 5
STRIPE_WORDS = ("stripe", "inbound payment", "payout", "payments balance")
APP_PAYMENT_WORDS = ("venmo", "paypal", "square", "cash app")


def _gap(a: str, b: str) -> int:
    return abs((date.fromisoformat(a) - date.fromisoformat(b)).days)


def _same(a: float, b: float) -> bool:
    return abs(round(a, 2) - round(b, 2)) < 0.005


def _text(t: Dict[str, Any]) -> str:
    return " ".join(str(t.get(k) or "") for k in ("payee", "description", "type", "reference")).lower()


async def load_candidates(db, rows: List[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], set]:
    """Records the app already has that a bank row in `rows` could be, and the match keys
    already taken. Each candidate is {key, amount (as the bank sees it), date, decision, label}."""
    dated = [r["date"] for r in rows if r.get("date")]
    if not dated:
        return [], set()
    lo = (date.fromisoformat(min(dated)) - timedelta(days=MATCH_DAYS)).isoformat()
    hi = (date.fromisoformat(max(dated)) + timedelta(days=MATCH_DAYS)).isoformat()
    span = {"$gte": lo, "$lte": hi}
    out: List[Dict[str, Any]] = []
    async for e in db.expenses.find(
            {"date": span, "amount": {"$gt": 0}, "from_cash_drawer": {"$ne": True},
             "source_kind": {"$nin": ["bank_import", "stripe_processor_fee"]}},
            {"_id": 0, "id": 1, "date": 1, "amount": 1, "description": 1, "category": 1, "bill_id": 1}):
        what = "Bill paid" if e.get("bill_id") else "Expense"
        out.append({"key": f"expense:{e['id']}", "amount": -round(float(e["amount"]), 2), "date": e["date"],
                    "decision": "already_counted",
                    "label": f"{what}: {e.get('description') or 'expense'}" + (f" ({e['category']})" if e.get("category") else "")})
    async for p in db.payroll_payments.find(
            {"paid_on": span, "from_cash_drawer": {"$ne": True}},
            {"_id": 0, "id": 1, "paid_on": 1, "handed_over": 1, "amount": 1, "name": 1}):
        paid = p.get("handed_over") if p.get("handed_over") is not None else p.get("amount")
        out.append({"key": f"payroll:{p['id']}", "amount": -round(float(paid or 0), 2), "date": p["paid_on"],
                    "decision": "already_counted", "label": f"Staff pay to {p.get('name') or 'staff'} (Payday)"})
    async for a in db.till_adjustments.find(
            {"date": span, "adjustment_type": "bank_deposit"}, {"_id": 0, "id": 1, "date": 1, "amount": 1}):
        out.append({"key": f"till:{a['id']}", "amount": round(abs(float(a.get("amount") or 0)), 2), "date": a["date"],
                    "decision": "transfer", "label": "Cash taken from the register drawer to the bank"})
    async for p in db.stripe_payouts.find(
            {"arrival_date": span, "status": "paid"}, {"_id": 0, "id": 1, "arrival_date": 1, "amount": 1}):
        out.append({"key": f"payout:{p['id']}", "amount": round(float(p.get("amount") or 0), 2), "date": p["arrival_date"],
                    "decision": "already_counted", "label": "Stripe payout of sales the app already counted"})
    taken = set()
    async for t in db.bank_transactions.find({"match_key": {"$type": "string"}}, {"_id": 0, "match_key": 1}):
        taken.add(t["match_key"])
    return out, taken


def suggest(rows: List[Dict[str, Any]], candidates: List[Dict[str, Any]], taken: set,
            unsorted: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Row id → its suggestion, for the unreviewed rows in `rows`. A record is offered to one
    row only (the one closest in date). `unsorted` is every unreviewed bank row, for transfers."""
    open_rows = sorted((r for r in rows if r.get("status") == "unreviewed"), key=lambda r: (r["date"], r["id"]))
    used, out = set(taken), {}
    pairs = []   # (gap, row, candidate)
    for r in open_rows:
        for c in candidates:
            if c["key"] not in used and _same(c["amount"], r["amount"]) and _gap(c["date"], r["date"]) <= MATCH_DAYS:
                pairs.append((_gap(c["date"], r["date"]), r["date"], r["id"], c))
    for gap, _d, rid, c in sorted(pairs, key=lambda p: (p[0], p[1], p[2])):
        if rid in out or c["key"] in used:
            continue
        used.add(c["key"])
        out[rid] = {"decision": c["decision"], "match_key": c["key"], "label": c["label"]}
    for r in open_rows:
        if r["id"] in out:
            continue
        other = min((o for o in unsorted
                     if o["id"] != r["id"] and o.get("account") != r.get("account") and _same(o["amount"], -r["amount"])
                     and _gap(o["date"], r["date"]) <= 4 and f"bank:{o['id']}" not in used),
                    key=lambda o: (_gap(o["date"], r["date"]), o["id"]), default=None)
        if other:
            out[r["id"]] = {"decision": "transfer", "match_key": f"bank:{other['id']}",
                            "label": f"Money moved {'to' if r['amount'] < 0 else 'from'} {other['account']}"}
            continue
        words = _text(r)
        if r["amount"] > 0 and any(w in words for w in STRIPE_WORDS):
            out[r["id"]] = {"decision": "already_counted", "match_key": None,
                            "label": "Stripe sales arriving: the app counted each sale when it was made"}
        elif r["amount"] > 0 and any(w in words for w in APP_PAYMENT_WORDS):
            out[r["id"]] = {"decision": "already_counted", "match_key": None,
                            "label": "Customer payments you took in the app are already counted"}
    return out


# ─────────────────────────────────── rules ───────────────────────────────────
#
# A rule says: money going out (or coming in) whose payee contains this text is sorted
# this way. Rules sort new uploads by themselves, and a new rule sorts the rows already
# waiting. A row that matches a record (a bill paid, a payout, a transfer) is left for the
# owner to confirm: a rule never overrides a match. There is no Split rule, since the
# business part changes every time.

DECISION_WORDS = {"business": "Business", "personal": "Personal", "transfer": "Transfer",
                  "already_counted": "Already counted", "other_income": "Other income"}


def rule_label(rule: Dict[str, Any]) -> str:
    what = DECISION_WORDS.get(rule["decision"], rule["decision"])
    if rule.get("category"):
        what += f" · {rule['category']}"
    return f'Rule: "{rule["match"]}" → {what}'


def rule_matches(rule: Dict[str, Any], txn: Dict[str, Any]) -> bool:
    if (rule["direction"] == "out") != (txn["amount"] < 0):
        return False
    if rule.get("account") and rule["account"] != txn.get("account"):
        return False
    return rule["match"].lower() in f"{txn.get('payee') or ''} {txn.get('description') or ''}".lower()


def pick_rule(rules: List[Dict[str, Any]], txn: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """The rule for this row: the one with the longest matching text (the most specific)."""
    hits = [r for r in rules if rule_matches(r, txn)]
    return max(hits, key=lambda r: (len(r["match"]), r.get("created_at") or ""), default=None)


# ──────────────────── owner money and other income (reports) ────────────────────
#
# None of these is business profit, so none changes a profit figure anywhere:
# - owner's draw: business-account money spent on personal things (Personal rows, and
#   the personal part of a Split). Not an expense.
# - owner contributions: the owner's own money put into a business account. Not income.
# - other income: interest, cashback and the like. Kept out of business sales because it
#   is taxed differently (bank interest is not self-employment income; card cashback is
#   usually treated as a discount, not income). Reported beside profit for the accountant.

async def bank_money_summary(db, start_date: str, end_date: str) -> Dict[str, Any]:
    rows = await db.bank_transactions.find(
        {"date": {"$gte": start_date, "$lte": end_date}},
        {"_id": 0, "status": 1, "amount": 1, "personal_amount": 1, "payee": 1}).to_list(50000)
    draw = contributions = other = unsorted_total = 0.0
    unsorted = 0
    other_by_payee: Dict[str, float] = {}
    for r in rows:
        amt, st = float(r.get("amount") or 0), r.get("status")
        if st == "unreviewed":
            unsorted += 1
            unsorted_total += abs(amt)
        elif st in ("personal", "split") and amt < 0:
            draw += float(r.get("personal_amount") or 0)
        elif st == "personal" and amt > 0:
            contributions += amt
        elif st == "other_income":
            other += amt
            name = (r.get("payee") or "Other").strip() or "Other"
            other_by_payee[name] = other_by_payee.get(name, 0.0) + amt
    return {
        "owner_draw": round(draw, 2), "owner_contributions": round(contributions, 2),
        "other_income": round(other, 2),
        "other_income_by_payee": [{"name": k, "total": round(v, 2)}
                                  for k, v in sorted(other_by_payee.items(), key=lambda kv: -kv[1])],
        "unsorted_count": unsorted, "unsorted_total": round(unsorted_total, 2),
    }


# ──────────────────────────────── the routes ────────────────────────────────

def make_bank_domain(*, api, db, business_today, now_iso, require_admin_and_permission):
    finance = require_admin_and_permission("finance_reports")
    deleter = require_admin_and_permission("delete_records")

    class ReadIn(BaseModel):
        account: str = Field(min_length=1, max_length=40)
        text: str = Field(min_length=1, max_length=MAX_TEXT)
        filename: Optional[str] = Field(default="", max_length=200)
        # The owner's column choice: field → column number. Left out, the saved choice for this
        # header layout is used, else the columns are found by their header names.
        mapping: Optional[Dict[str, int]] = None

    class DecideIn(BaseModel):
        decision: Literal["business", "split", "personal", "transfer", "already_counted", "other_income"]
        category: Optional[str] = Field(default="", max_length=80)
        business_amount: Optional[float] = Field(default=None, gt=0)   # Split only: the business part
        note: Optional[str] = Field(default="", max_length=300)
        # A suggestion being accepted: the record this row is ("expense:<id>", "bank:<id>", ...).
        match_key: Optional[str] = Field(default=None, max_length=120)
        # "Remember": the text to look for in the payee, to sort every row like it the same way.
        remember: Optional[str] = Field(default=None, max_length=80)

    class RuleIn(BaseModel):
        match: str = Field(min_length=2, max_length=80)
        direction: Literal["out", "in"]
        decision: Literal["business", "personal", "transfer", "already_counted", "other_income"]
        category: Optional[str] = Field(default="", max_length=80)
        account: Optional[str] = Field(default="", max_length=40)

    def _account(name: str) -> str:
        return re.sub(r"\s+", " ", name).strip()

    async def _read(body: ReadIn) -> Tuple[Dict[str, Any], List[Dict[str, Any]], set]:
        account = _account(body.account)
        mapping = body.mapping
        if mapping is None:
            cells = _cells(body.text)
            sig = header_signature(cells[0]) if cells else ""
            saved = await db.bank_import_formats.find_one({"signature": sig}, {"_id": 0})
            mapping = (saved or {}).get("mapping")
        parsed = parse_rows(body.text, mapping, business_today())
        good = with_fingerprints(account, parsed["rows"]) if parsed["ready"] else []
        have = set()
        if good:
            async for r in db.bank_transactions.find(
                    {"fingerprint": {"$in": [g["fingerprint"] for g in good]}}, {"_id": 0, "fingerprint": 1}):
                have.add(r["fingerprint"])
        return parsed, good, have

    def _counts(parsed: Dict[str, Any], good: List[dict], have: set) -> Dict[str, int]:
        probs = [r.get("problem") for r in parsed["rows"]]
        return {
            "rows": len(parsed["rows"]),
            "new": sum(1 for g in good if g["fingerprint"] not in have),
            "already_in": sum(1 for g in good if g["fingerprint"] in have),
            "before_start": probs.count("before_start"),
            "pending": probs.count("pending"),
            "unreadable": sum(1 for p in probs if p in ("no date it could read", "no amount it could read")),
            "zero": probs.count("zero amount"),
        }

    @api.post("/admin/bank/preview")
    async def admin_bank_preview(body: ReadIn, _: dict = Depends(finance)):
        """What an upload would bring in. Writes nothing."""
        parsed, good, have = await _read(body)
        return {
            "header": parsed["header"], "mapping": parsed["mapping"], "ready": parsed["ready"],
            "start_date": START_DATE, "counts": _counts(parsed, good, have) if parsed["ready"] else None,
            "sample": parsed["rows"][:8],
            "problems": [r for r in parsed["rows"] if r.get("problem") in ("no date it could read", "no amount it could read")][:8],
        }

    @api.post("/admin/bank/import")
    async def admin_bank_import(body: ReadIn, user: dict = Depends(finance)):
        parsed, good, have = await _read(body)
        if not parsed["ready"]:
            raise HTTPException(status_code=400, detail="Pick which columns hold the date, the payee and the amount first.")
        account = _account(body.account)
        import_id, ts = str(uuid.uuid4()), now_iso()
        added, new_rows = 0, []
        for g in good:
            if g["fingerprint"] in have:
                continue
            doc = {
                "id": str(uuid.uuid4()), "fingerprint": g["fingerprint"], "import_id": import_id, "account": account,
                "date": g["date"], "amount": g["amount"], "payee": g["payee"], "description": g["description"],
                "reference": g["reference"], "bank_status": g["status"], "type": g["type"], "balance": g["balance"],
                "status": "unreviewed", "created_at": ts, "created_by": user.get("id"),
            }
            try:
                await db.bank_transactions.insert_one(dict(doc))
                added += 1
                new_rows.append(doc)
            except DuplicateKeyError:   # the same row brought in by a second upload at the same moment
                pass
        counts = {**_counts(parsed, good, have), "new": added,
                  "sorted_by_rule": await _apply_rules(user, new_rows) if new_rows else 0}
        await db.bank_imports.insert_one({
            "id": import_id, "account": account, "filename": (body.filename or "").strip()[:200],
            "counts": counts, "created_at": ts, "created_by": user.get("id"),
        })
        # Remember the columns for this header layout, so the next upload of it needs no choosing.
        await db.bank_import_formats.update_one(
            {"signature": parsed["signature"]},
            {"$set": {"signature": parsed["signature"], "header": parsed["header"], "mapping": parsed["mapping"],
                      "updated_at": ts},
             "$setOnInsert": {"id": str(uuid.uuid4()), "created_at": ts}},
            upsert=True)
        return {"import_id": import_id, "counts": counts}

    @api.get("/admin/bank/transactions")
    async def admin_bank_transactions(status: Optional[str] = None, account: Optional[str] = None,
                                      _: dict = Depends(finance)):
        q: Dict[str, Any] = {}
        if status == "reviewed":
            q["status"] = {"$ne": "unreviewed"}
        elif status:
            q["status"] = status
        if account:
            q["account"] = account
        rows = await db.bank_transactions.find(q, {"_id": 0}).sort([("date", -1), ("created_at", -1)]).to_list(MAX_ROWS)
        accounts = sorted(a for a in await db.bank_transactions.distinct("account") if a)
        unreviewed = await db.bank_transactions.count_documents({"status": "unreviewed"})
        imports = await db.bank_imports.find({}, {"_id": 0}).sort("created_at", -1).to_list(20)
        open_rows = [r for r in rows if r["status"] == "unreviewed"]
        if open_rows:
            candidates, taken = await load_candidates(db, open_rows)
            unsorted = await db.bank_transactions.find(
                {"status": "unreviewed"}, {"_id": 0, "id": 1, "account": 1, "amount": 1, "date": 1}).to_list(MAX_ROWS)
            hints = suggest(open_rows, candidates, taken, unsorted)
            for r in open_rows:
                if r["id"] in hints:
                    r["suggestion"] = hints[r["id"]]
        return {"transactions": rows, "accounts": accounts, "unreviewed": unreviewed,
                "imports": imports, "start_date": START_DATE}

    async def _check_match(txn: dict, key: str, decision: str) -> str:
        """The label for accepting match `key` on `txn`, or a 409 when it no longer fits."""
        gone = HTTPException(status_code=409, detail="That match is no longer there. Refresh the list.")
        if key.startswith("bank:"):
            other = await db.bank_transactions.find_one({"id": key[5:]}, {"_id": 0})
            if (decision != "transfer" or not other or other["status"] != "unreviewed"
                    or other.get("account") == txn.get("account") or not _same(other["amount"], -txn["amount"])):
                raise gone
            return f"Money moved {'to' if txn['amount'] < 0 else 'from'} {other['account']}"
        candidates, taken = await load_candidates(db, [txn])
        c = next((c for c in candidates if c["key"] == key), None)
        if (not c or key in taken or c["decision"] != decision or not _same(c["amount"], txn["amount"])
                or _gap(c["date"], txn["date"]) > MATCH_DAYS):
            raise gone
        return c["label"]

    async def _txn(txn_id: str) -> dict:
        txn = await db.bank_transactions.find_one({"id": txn_id}, {"_id": 0})
        if not txn:
            raise HTTPException(status_code=404, detail="That transaction is gone. Refresh the list.")
        return txn

    async def _sort(txn: dict, body: "DecideIn", user: dict, rule: Optional[dict] = None) -> dict:
        """Sort one row: check it, claim it, and write its expense. The Sort buttons and the rules
        both come through here."""
        txn_id = txn["id"]
        money_out = txn["amount"] < 0
        allowed = OUT_DECISIONS if money_out else IN_DECISIONS
        if body.decision not in allowed:
            raise HTTPException(status_code=400, detail=(
                "Money coming in can be Already counted, Transfer, Personal or Other income." if not money_out else
                "Money going out can be Business, Split, Personal, Transfer or Already counted."))
        spent = round(abs(txn["amount"]), 2)
        business_amount = None
        if body.decision == "business":
            business_amount = spent
        elif body.decision == "split":
            business_amount = round(float(body.business_amount or 0), 2)
            if not 0 < business_amount < spent:
                raise HTTPException(status_code=400, detail=f"The business part must be more than $0 and less than ${spent:,.2f}.")
        category = (body.category or "").strip()
        if business_amount and not category:
            raise HTTPException(status_code=400, detail="Pick an expense category for the business part.")
        fields = {
            "status": body.decision, "category": category if business_amount else "",
            "business_amount": business_amount,
            "personal_amount": round(spent - business_amount, 2) if body.decision == "split" else (
                spent if body.decision == "personal" else None),
            "note": (body.note or "").strip(), "decided_at": now_iso(), "decided_by": user.get("id"),
        }
        if rule:
            fields.update({"rule_id": rule["id"], "rule_label": rule_label(rule)})
        key = (body.match_key or "").strip() or None
        if key:
            fields.update({"match_key": key, "match_label": await _check_match(txn, key, body.decision)})
        # Claim the row first, only if it is still unreviewed: a double click decides it once. A record
        # can be matched by one row only (unique index on match_key).
        try:
            claimed = await db.bank_transactions.update_one({"id": txn_id, "status": "unreviewed"}, {"$set": fields})
        except DuplicateKeyError:
            raise HTTPException(status_code=409, detail="Another transaction was just matched to that. Refresh the list.")
        if claimed.modified_count != 1:
            raise HTTPException(status_code=409, detail="That transaction was already sorted. Refresh the list.")
        if key and key.startswith("bank:"):
            # The other half of the move is a transfer too.
            try:
                await db.bank_transactions.update_one(
                    {"id": key[5:], "status": "unreviewed"},
                    {"$set": {"status": "transfer", "match_key": f"bank:{txn_id}",
                              "match_label": f"Money moved {'from' if txn['amount'] < 0 else 'to'} {txn['account']}",
                              "decided_at": fields["decided_at"], "decided_by": fields["decided_by"]}})
            except DuplicateKeyError:
                pass
        if not business_amount:
            return await _txn(txn_id)
        payee = txn.get("payee") or "Bank transaction"
        expense = {
            "id": str(uuid.uuid4()), "date": txn["date"], "description": payee[:200],
            "amount": business_amount, "quantity": 1, "unit_price": business_amount, "category": category,
            "notes": " · ".join(x for x in (
                f"From {txn['account']}" + (" (business part of a split)" if body.decision == "split" else ""),
                fields["note"]) if x),
            "payment_method": _payment_method(txn.get("reference", ""), txn.get("type", "")),
            "tax_deductible": True, "from_cash_drawer": False, "vendor": payee[:120], "recurring": False,
            "source_kind": "bank_import", "bank_transaction_id": txn_id,
            "created_at": now_iso(), "created_by": user.get("id"),
        }
        try:
            await db.expenses.insert_one(dict(expense))
            await db.bank_transactions.update_one({"id": txn_id}, {"$set": {"expense_id": expense["id"]}})
        except Exception:
            await db.expenses.delete_one({"id": expense["id"]})
            await db.bank_transactions.update_one(
                {"id": txn_id, "status": body.decision},
                {"$set": {"status": "unreviewed"},
                 "$unset": {k: "" for k in fields if k != "status"}})
            raise
        return await _txn(txn_id)

    @api.post("/admin/bank/transactions/{txn_id}/decide")
    async def admin_bank_decide(txn_id: str, body: DecideIn, user: dict = Depends(finance)):
        if (body.remember or "").strip() and body.decision == "split":
            raise HTTPException(status_code=400, detail="A split can't be remembered: the business part changes each time.")
        txn = await _sort(await _txn(txn_id), body, user)
        applied = 0
        if (body.remember or "").strip():
            rule = await _save_rule(RuleIn(
                match=body.remember, direction="out" if txn["amount"] < 0 else "in", decision=body.decision,
                category=body.category or ""), user)
            applied = await _apply_rules(user, only=rule)
        return {**txn, "rule_applied": applied}

    async def _save_rule(body: "RuleIn", user: dict) -> dict:
        match = re.sub(r"\s+", " ", body.match).strip()
        if len(match) < 2:
            raise HTTPException(status_code=400, detail="Type at least 2 letters of the payee to look for.")
        if body.decision == "business" and body.direction != "out":
            raise HTTPException(status_code=400, detail="Only money going out can be Business.")
        if body.decision == "other_income" and body.direction != "in":
            raise HTTPException(status_code=400, detail="Only money coming in can be Other income.")
        category = (body.category or "").strip()
        if body.decision == "business" and not category:
            raise HTTPException(status_code=400, detail="Pick an expense category for the rule.")
        account = _account(body.account or "")
        # One rule per text, direction and account: saving again replaces it.
        await db.bank_rules.delete_many({"match_lower": match.lower(), "direction": body.direction, "account": account})
        rule = {"id": str(uuid.uuid4()), "match": match, "match_lower": match.lower(), "direction": body.direction,
                "decision": body.decision, "category": category if body.decision == "business" else "",
                "account": account, "created_at": now_iso(), "created_by": user.get("id")}
        await db.bank_rules.insert_one(dict(rule))
        return rule

    async def _apply_rules(user: dict, rows: Optional[List[dict]] = None, only: Optional[dict] = None) -> int:
        """Sort the waiting rows (or `rows`) that a rule covers. Returns how many it sorted."""
        rules = [only] if only else await db.bank_rules.find({}, {"_id": 0}).to_list(1000)
        if not rules:
            return 0
        if rows is None:
            rows = await db.bank_transactions.find({"status": "unreviewed"}, {"_id": 0}).to_list(MAX_ROWS)
        rows = [r for r in rows if r.get("status") == "unreviewed"]
        if not rows:
            return 0
        candidates, taken = await load_candidates(db, rows)
        unsorted = await db.bank_transactions.find(
            {"status": "unreviewed"}, {"_id": 0, "id": 1, "account": 1, "amount": 1, "date": 1}).to_list(MAX_ROWS)
        matched = {rid for rid, h in suggest(rows, candidates, taken, unsorted).items() if h.get("match_key")}
        if only:   # a new rule loses to an older, more specific one
            all_rules = await db.bank_rules.find({}, {"_id": 0}).to_list(1000)
        sorted_count = 0
        for txn in rows:
            if txn["id"] in matched:
                continue
            rule = pick_rule(all_rules if only else rules, txn)
            if not rule or (only and rule["id"] != only["id"]):
                continue
            try:
                await _sort(txn, DecideIn(decision=rule["decision"], category=rule.get("category") or ""), user, rule)
                sorted_count += 1
            except HTTPException:   # sorted meanwhile, or no longer fits the rule
                continue
        return sorted_count

    @api.get("/admin/bank/summary")
    async def admin_bank_summary(start_date: Optional[date] = None, end_date: Optional[date] = None,
                                 _: dict = Depends(finance)):
        """Owner's draw, owner contributions and other income from the Bank tab (this year by default)."""
        today = business_today()
        start = (start_date or date(today.year, 1, 1)).isoformat()
        end = (end_date or today).isoformat()
        return {"start_date": start, "end_date": end, **await bank_money_summary(db, start, end)}

    @api.get("/admin/bank/rules")
    async def admin_bank_rules(_: dict = Depends(finance)):
        rules = await db.bank_rules.find({}, {"_id": 0}).sort("match_lower", 1).to_list(1000)
        return {"rules": [{**r, "label": rule_label(r)} for r in rules]}

    @api.post("/admin/bank/rules")
    async def admin_bank_add_rule(body: RuleIn, user: dict = Depends(finance)):
        rule = await _save_rule(body, user)
        return {"rule": {**rule, "label": rule_label(rule)}, "applied": await _apply_rules(user, only=rule)}

    @api.delete("/admin/bank/rules/{rule_id}")
    async def admin_bank_delete_rule(rule_id: str, _: dict = Depends(finance)):
        """The rule goes. Rows it already sorted stay sorted (each can be undone)."""
        removed = await deletion_log.delete_one(db, "bank_rules", {"id": rule_id})
        if not removed:
            raise HTTPException(status_code=404, detail="That rule is gone. Refresh the list.")
        return {"ok": True}

    @api.post("/admin/bank/transactions/{txn_id}/undo")
    async def admin_bank_undo(txn_id: str, _: dict = Depends(deleter)):
        """Back to unreviewed. The expense it wrote, if any, is deleted (through the deletion log), so
        this needs delete permission, like undoing a bill payment."""
        txn = await _txn(txn_id)
        if txn["status"] == "unreviewed":
            return txn
        reset = await db.bank_transactions.update_one(
            {"id": txn_id, "status": txn["status"]},
            {"$set": {"status": "unreviewed"},
             "$unset": UNDO_FIELDS})
        if reset.modified_count != 1:
            raise HTTPException(status_code=409, detail="That transaction just changed. Refresh the list.")
        await deletion_log.delete_one(db, "expenses", {"bank_transaction_id": txn_id})
        if (txn.get("match_key") or "").startswith("bank:"):
            # The other half of the move goes back too, if it is still matched to this one.
            await db.bank_transactions.update_one(
                {"id": txn["match_key"][5:], "match_key": f"bank:{txn_id}"},
                {"$set": {"status": "unreviewed"}, "$unset": UNDO_FIELDS})
        return await _txn(txn_id)

    @api.delete("/admin/bank/imports/{import_id}")
    async def admin_bank_delete_import(import_id: str, _: dict = Depends(deleter)):
        """Take back a whole upload (the wrong file, the wrong account). Refused once any of its
        rows has been sorted: undo those first, so no expense is left behind."""
        imp = await db.bank_imports.find_one({"id": import_id}, {"_id": 0})
        if not imp:
            raise HTTPException(status_code=404, detail="That upload is gone. Refresh the list.")
        sorted_count = await db.bank_transactions.count_documents({"import_id": import_id, "status": {"$ne": "unreviewed"}})
        if sorted_count:
            raise HTTPException(status_code=409, detail=(
                f"{sorted_count} transaction{'s' if sorted_count != 1 else ''} from that upload "
                f"{'have' if sorted_count != 1 else 'has'} been sorted. Undo {'them' if sorted_count != 1 else 'it'} first."))
        removed = await deletion_log.delete_many(db, "bank_transactions", {"import_id": import_id, "status": "unreviewed"})
        await deletion_log.delete_one(db, "bank_imports", {"id": import_id})
        return {"ok": True, "removed": removed}

    return {
        "admin_bank_preview": admin_bank_preview, "admin_bank_import": admin_bank_import,
        "admin_bank_transactions": admin_bank_transactions, "admin_bank_decide": admin_bank_decide,
        "admin_bank_undo": admin_bank_undo, "admin_bank_delete_import": admin_bank_delete_import,
    }
