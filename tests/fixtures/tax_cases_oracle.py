#!/usr/bin/env python3
"""
Independent oracle that writes tests/fixtures/tax_cases.json (WP-02).

It re-implements spec 04 §3 / research 18 with exact rational arithmetic
(fractions.Fraction), separately from src/services/taxEngine.js, so the JS
engine (and later the Dart port in dq_pos_core) is checked against a second
implementation instead of against its own output.

    python -I tests/fixtures/tax_cases_oracle.py      # rewrites tax_cases.json

The fixture is the contract: after any change here, the JS and Dart engines
must both pass every case. Changing an expected value needs a CONTRACT CHANGED
handoff to T2 (dq_pos_core mirrors the file byte for byte).
"""
import json
import math
import random
from fractions import Fraction as F
from pathlib import Path

ENGINE_VERSION = "1.0.0"
NEAR = 1000  # paise, ex-GST, under a slab limit
HEADING = "composition taxable person, not eligible to collect tax on supplies"

RULES = {
    "GST_0": {"code": "GST_0", "type": "fixed", "ratePercent": 0},
    "GST_3": {"code": "GST_3", "type": "fixed", "ratePercent": 3},
    "GST_5": {"code": "GST_5", "type": "fixed", "ratePercent": 5},
    "GST_12": {"code": "GST_12", "type": "fixed", "ratePercent": 12},
    "GST_18": {"code": "GST_18", "type": "fixed", "ratePercent": 18},
    "GST_28": {"code": "GST_28", "type": "fixed", "ratePercent": 28},
    "GST_40": {"code": "GST_40", "type": "fixed", "ratePercent": 40},
    "EXEMPT": {"code": "EXEMPT", "type": "exempt"},
    "APPAREL_SLAB_2500": {"code": "APPAREL_SLAB_2500", "type": "slab_by_unit_value",
                          "slabs": [{"upToPaise": 250000, "ratePercent": 5}, {"upToPaise": None, "ratePercent": 18}]},
    "FOOTWEAR_SLAB_2500": {"code": "FOOTWEAR_SLAB_2500", "type": "slab_by_unit_value",
                           "slabs": [{"upToPaise": 250000, "ratePercent": 5}, {"upToPaise": None, "ratePercent": 18}]},
    "APPAREL_SLAB_1000": {"code": "APPAREL_SLAB_1000", "type": "slab_by_unit_value",
                          "slabs": [{"upToPaise": 100000, "ratePercent": 5}, {"upToPaise": None, "ratePercent": 12}]},
    "FOOTWEAR_SLAB_1000": {"code": "FOOTWEAR_SLAB_1000", "type": "slab_by_unit_value",
                           "slabs": [{"upToPaise": 100000, "ratePercent": 12}, {"upToPaise": None, "ratePercent": 18}]},
    # Fixture-only rules (not seeded) to exercise cess, two-decimal rates and 3 slabs.
    "TEST_GST_28_CESS_12": {"code": "TEST_GST_28_CESS_12", "type": "fixed", "ratePercent": 28, "cessPercent": 12},
    "TEST_GST_0_25": {"code": "TEST_GST_0_25", "type": "fixed", "ratePercent": 0.25},
    "TEST_SLAB_3": {"code": "TEST_SLAB_3", "type": "slab_by_unit_value",
                    "slabs": [{"upToPaise": 100000, "ratePercent": 5}, {"upToPaise": 500000, "ratePercent": 12},
                              {"upToPaise": None, "ratePercent": 18}]},
}


class EngineError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def rhu(x):
    """Round a non-negative Fraction half-up to an integer."""
    return math.floor(x + F(1, 2))


def pct(v):
    return F(str(v))


def allocate(total, weights):
    s = sum(weights)
    if s == 0:
        assert total == 0
        return [0] * len(weights)
    exact = [F(total * w, s) for w in weights]
    shares = [math.floor(e) for e in exact]
    left = total - sum(shares)
    order = sorted(range(len(weights)), key=lambda i: (-(exact[i] - shares[i]), i))
    for i in order[:left]:
        shares[i] += 1
    return shares


def pick(rule, line_total, qty):
    """-> (rate Fraction, dead_band, near)"""
    t = rule["type"]
    cess = pct(rule.get("cessPercent", 0))
    if t == "fixed":
        return pct(rule["ratePercent"]), False, False
    if t != "slab_by_unit_value":
        return F(0), False, False
    slabs = sorted(rule["slabs"], key=lambda s: pct(s["ratePercent"]))
    unit = F(line_total, qty)

    def ex(rate):
        return unit * 100 / (100 + rate + cess)

    j = next(i for i, s in enumerate(slabs) if s["upToPaise"] is None or ex(pct(s["ratePercent"])) <= s["upToPaise"])
    rate = pct(slabs[j]["ratePercent"])
    dead = j > 0 and ex(rate) <= slabs[j - 1]["upToPaise"]
    near = slabs[j]["upToPaise"] is not None and ex(rate) > slabs[j]["upToPaise"] - NEAR
    return rate, dead, near


def num(fr):
    """Rate as a JSON number: 5 not 5.0, 0.25 stays 0.25."""
    return int(fr) if fr.denominator == 1 else float(fr)


def compute(inp):
    scheme = inp["scheme"]
    store = inp["storeStateCode"]
    buyer = inp.get("buyerStateCode")
    inter = buyer is not None and buyer != store
    if scheme == "composition" and inter:
        raise EngineError("INTER_STATE_NOT_ALLOWED")
    regular = scheme == "regular"
    lines = inp["lines"]
    for l in lines:
        if not isinstance(l["qty"], int) or l["qty"] <= 0:
            raise EngineError("INVALID_INPUT")
        for f in ("unitPricePaise", "mrpPaise", "lineDiscountPaise"):
            v = l.get(f)
            if v is not None and (not isinstance(v, int) or v < 0):
                raise EngineError("INVALID_INPUT")
    work = []
    for l in lines:
        gross = l["qty"] * l["unitPricePaise"]
        ld = l.get("lineDiscountPaise", 0) or 0
        if ld > gross:
            raise EngineError("DISCOUNT_EXCEEDS_VALUE")
        rule = RULES.get(l.get("rule")) if l.get("rule") else None
        if regular and rule is None:
            raise EngineError("PRODUCT_TAX_MISSING")
        work.append({"l": l, "gross": gross, "ld": ld, "offer": 0, "bill": 0, "value": gross - ld, "rule": rule})
    by_key = {w["l"]["key"]: w for w in work}
    for o in inp.get("offers") or []:
        members = [by_key[k] for k in o["lineKeys"]]
        if o["discountPaise"] > sum(m["value"] for m in members):
            raise EngineError("DISCOUNT_EXCEEDS_VALUE")
        for m, s in zip(members, allocate(o["discountPaise"], [m["value"] for m in members])):
            m["offer"] += s
            m["value"] -= s
    bd = inp.get("billDiscount")
    after = sum(w["value"] for w in work)
    bill_total = 0
    if bd:
        if bd.get("percent") is not None and bd.get("amountPaise") is not None:
            raise EngineError("INVALID_INPUT")
        if bd.get("percent") is not None:
            if pct(bd["percent"]) > 100:
                raise EngineError("DISCOUNT_EXCEEDS_VALUE")
            bill_total = rhu(after * pct(bd["percent"]) / 100)
        elif bd.get("amountPaise") is not None:
            bill_total = bd["amountPaise"]
    if bill_total > after:
        raise EngineError("DISCOUNT_EXCEEDS_VALUE")
    for w, s in zip(work, allocate(bill_total, [w["value"] for w in work])):
        w["bill"] = s
        w["value"] -= s

    warnings, out = [], []
    for w in work:
        l, lt = w["l"], w["value"]
        if l.get("mrpPaise") is not None and lt > l["mrpPaise"] * l["qty"]:
            raise EngineError("PRICE_ABOVE_MRP")
        row = {"key": l["key"], "qty": l["qty"], "unitPricePaise": l["unitPricePaise"],
               "mrpPaise": l.get("mrpPaise"), "ruleCode": w["rule"]["code"] if w["rule"] else None,
               "grossPaise": w["gross"], "lineDiscountPaise": w["ld"],
               "offerSharePaise": w["offer"], "billDiscountSharePaise": w["bill"], "lineTotalPaise": lt,
               "ratePercent": 0, "cessPercent": 0, "taxablePaise": lt, "cgstPaise": 0, "sgstPaise": 0,
               "igstPaise": 0, "cessPaise": 0, "taxPaise": 0}
        if regular:
            rule = w["rule"]
            rate, dead, near = pick(rule, lt, l["qty"])
            if rule["type"] == "slab_by_unit_value" and lt != w["gross"]:
                if pick(rule, w["gross"], l["qty"])[0] != rate:
                    warnings.append("SLAB_CHANGED_BY_DISCOUNT:" + l["key"])
            if dead:
                warnings.append("DEAD_BAND:" + l["key"])
            if near:
                warnings.append("NEAR_SLAB_BOUNDARY:" + l["key"])
            cess = F(0) if rule["type"] in ("exempt", "nil") else pct(rule.get("cessPercent", 0))
            taxable = rhu(F(lt * 100) / (100 + rate + cess))
            tax = lt - taxable
            c = min(tax, rhu(taxable * cess / 100))
            gst = tax - c
            row.update(ratePercent=num(rate), cessPercent=num(cess), taxablePaise=taxable, taxPaise=tax, cessPaise=c)
            if inter:
                row["igstPaise"] = gst
            else:
                row["cgstPaise"] = gst // 2
                row["sgstPaise"] = gst - gst // 2
        out.append(row)

    def s(f):
        return sum(r[f] for r in out)

    sub = s("lineTotalPaise")
    grand = rhu(F(sub, 100)) * 100 if inp.get("roundOff", "none") == "nearest_rupee" else sub
    totals = {"grossPaise": s("grossPaise"), "lineDiscountPaise": s("lineDiscountPaise"),
              "offerDiscountPaise": s("offerSharePaise"), "billDiscountPaise": s("billDiscountSharePaise"),
              "discountPaise": s("lineDiscountPaise") + s("offerSharePaise") + s("billDiscountSharePaise"),
              "taxablePaise": s("taxablePaise"), "cgstPaise": s("cgstPaise"), "sgstPaise": s("sgstPaise"),
              "igstPaise": s("igstPaise"), "cessPaise": s("cessPaise"), "taxPaise": s("taxPaise"),
              "subtotalPaise": sub, "roundOffPaise": grand - sub, "grandTotalPaise": grand}
    summary = []
    if regular:
        groups = {}
        for r in out:
            g = groups.setdefault((F(str(r["ratePercent"])), F(str(r["cessPercent"]))), {
                "ratePercent": r["ratePercent"], "cessPercent": r["cessPercent"], "taxablePaise": 0,
                "cgstPaise": 0, "sgstPaise": 0, "igstPaise": 0, "cessPaise": 0})
            for f in ("taxablePaise", "cgstPaise", "sgstPaise", "igstPaise", "cessPaise"):
                g[f] += r[f]
        summary = [groups[k] for k in sorted(groups)]
    return {"version": ENGINE_VERSION, "docType": "INV" if regular else "BOS",
            "heading": HEADING if scheme == "composition" else None, "interState": inter,
            "placeOfSupplyStateCode": buyer or store, "lines": out, "totals": totals,
            "taxSummary": summary, "warnings": warnings}


# ── cases ──────────────────────────────────────────────────────────────────

def line(key, unit, rule, qty=1, mrp=None, disc=None):
    l = {"key": key, "qty": qty, "unitPricePaise": unit, "mrpPaise": unit if mrp is None else mrp, "rule": rule}
    if disc:
        l["lineDiscountPaise"] = disc
    return l


def bill(lines, scheme="regular", store="29", buyer=None, round_off="none", offers=None, bill_discount=None):
    b = {"scheme": scheme, "storeStateCode": store, "buyerStateCode": buyer, "roundOff": round_off, "lines": lines}
    if offers:
        b["offers"] = offers
    if bill_discount:
        b["billDiscount"] = bill_discount
    return b


CASES = []


def case(cid, title, inp, spec=""):
    CASES.append({"id": cid, "title": title, "spec": spec, "input": inp})


# 04 §4 worked examples
case("T1", "Shirt ₹999, apparel slab → 5%", bill([line("8900000000011", 99900, "APPAREL_SLAB_2500")]), "04 T1")
case("T2", "Shirt ₹3,499 → 18%", bill([line("8900000000028", 349900, "APPAREL_SLAB_2500")]), "04 T2")
case("T3", "₹2,799 with 15% line discount → ₹2,379.15 at 5%, SLAB_CHANGED_BY_DISCOUNT",
     bill([line("8900000000035", 279900, "APPAREL_SLAB_2500", disc=41985)]), "04 T3; 17 TC-03")
case("T4", "Inclusive ₹2,625.00 = ex-GST ₹2,500.00 at 5% → 5% (not exceeding)",
     bill([line("8900000000042", 262500, "APPAREL_SLAB_2500")]), "04 T4; 18 Q2")
case("T4b", "Dead band: inclusive ₹2,800 → 18% + DEAD_BAND",
     bill([line("8900000000059", 280000, "APPAREL_SLAB_2500")]), "04 T4b; 18 §3")
case("T4c", "Just above the dead band: ₹2,950.01 → 18%, no warning",
     bill([line("8900000000066", 295001, "APPAREL_SLAB_2500")]), "04 T4c")
case("T4d", "BOGO: two ₹3,000 shirts, buy 1 get 1 → ₹1,500 each → 5% on both",
     bill([line("8900000000073", 300000, "APPAREL_SLAB_2500"), line("8900000000080", 300000, "APPAREL_SLAB_2500")],
          offers=[{"code": "BOGO", "lineKeys": ["8900000000073", "8900000000080"], "discountPaise": 300000}]),
     "04 T4d; 18 §4; Circular 92/11/2019")
case("T4d-qty", "BOGO as one line of qty 2 with a ₹3,000 line discount → 5%",
     bill([line("8900000000073", 300000, "APPAREL_SLAB_2500", qty=2, disc=300000)]), "04 T4d")
case("T5", "Bill discount ₹100 over ₹1,000 + ₹500 + ₹1 → 66.62 / 33.31 / 0.07",
     bill([line("L1", 100000, "GST_18"), line("L2", 50000, "GST_18"), line("L3", 100, "GST_18")],
          bill_discount={"amountPaise": 10000}), "04 T5; 17 TC-04")
case("T6", "Composition store → BOS with Rule 5(1)(g) heading, no tax",
     bill([line("A", 99900, "APPAREL_SLAB_2500"), line("B", 349900, "FOOTWEAR_SLAB_2500")], scheme="composition"),
     "04 T6; 17 TC-05")
case("T6-unreg", "Unregistered store → BOS, no tax, no heading",
     bill([line("A", 99900, None), line("B", 15000, None)], scheme="unregistered"), "04 POS-TAX-008")
case("T6-compo-intra-b2b", "Composition store, buyer in the same state → allowed, no tax",
     bill([line("A", 50000, "GST_18")], scheme="composition", buyer="29"), "04 POS-TAX-008")
case("T7", "Inter-state B2B → IGST only",
     bill([line("A", 99900, "APPAREL_SLAB_2500"), line("B", 349900, "GST_18")], buyer="27"), "04 T7")
case("T7-intra-b2b", "B2B buyer in the store's state → CGST + SGST",
     bill([line("A", 349900, "GST_18")], buyer="29"), "04 POS-TAX-007")
case("T8", "Round-off: ₹1,234.49 → ₹1,234.00 (−0.49)",
     bill([line("A", 123449, "GST_18")], round_off="nearest_rupee"), "04 T8")
case("T8-up", "Round-off: ₹1,234.50 → ₹1,235.00 (+0.50)",
     bill([line("A", 123450, "GST_18")], round_off="nearest_rupee"), "04 POS-TAX-009")
case("T8-none", "Round-off off: ₹1,234.49 stays", bill([line("A", 123449, "GST_18")]), "04 POS-TAX-009")
case("T9", "Price = MRP → grand total = MRP (not 1.18 × MRP)",
     bill([line("A", 99900, "GST_18", mrp=99900)]), "04 T9; 17 TC-01")
case("T10", "3 × ₹333.33, odd paise, no paisa lost",
     bill([line("A", 33333, "GST_18", qty=3)]), "04 T10")
case("T10-slab", "3 × ₹333.33 on the apparel slab", bill([line("A", 33333, "APPAREL_SLAB_2500", qty=3)]), "04 T10")

# 18: slab basis, dead band, discounts, BOGO
case("S-tc02-a", "Ex-GST ₹2,499.99 (incl ₹2,624.99) → 5% + NEAR_SLAB_BOUNDARY",
     bill([line("A", 262499, "APPAREL_SLAB_2500")]), "17 TC-02")
case("S-tc02-c", "Incl ₹2,625.01 → first paisa of the dead band → 18% + DEAD_BAND",
     bill([line("A", 262501, "APPAREL_SLAB_2500")]), "17 TC-02; 18 §3")
case("S-band-top", "Incl ₹2,950.00 = top of the dead band → 18% + DEAD_BAND",
     bill([line("A", 295000, "FOOTWEAR_SLAB_2500")]), "18 §3")
case("S-qty-per-piece", "Qty 2 at ₹2,625 each → per piece 5% (never per bill)",
     bill([line("A", 262500, "APPAREL_SLAB_2500", qty=2)]), "18 §2.1")
case("S-qty-fraction", "Qty 3, line total ₹7,874.99 → ₹2,624.996/piece → 5%",
     bill([line("A", 262500, "APPAREL_SLAB_2500", qty=3, disc=1)]), "18 §2")
case("S-mixed-bill", "One bill, 5% and 18% lines (test is per piece)",
     bill([line("A", 99900, "APPAREL_SLAB_2500"), line("B", 349900, "APPAREL_SLAB_2500")]), "18 §2.1")
case("S-bill-pct-crosses", "₹3,000 tag, 15% bill discount → ₹2,550 → 5% + SLAB_CHANGED_BY_DISCOUNT",
     bill([line("A", 300000, "APPAREL_SLAB_2500")], bill_discount={"percent": 15}), "18 §2 consequence 1")
case("S-flat-600", "₹3,000 tag with ₹600 off on the invoice → 5%",
     bill([line("A", 300000, "APPAREL_SLAB_2500", disc=60000)]), "18 §2 consequence 1")
case("S-discount-into-band", "₹3,200 tag, ₹350 off → ₹2,850 (dead band) → 18% + DEAD_BAND, no slab change",
     bill([line("A", 320000, "APPAREL_SLAB_2500", disc=35000)]), "18 §3")
case("S-3for2", "3-for-2 on ₹1,200 + ₹900 + ₹600: ₹600 off spread by value",
     bill([line("A", 120000, "APPAREL_SLAB_2500"), line("B", 90000, "APPAREL_SLAB_2500"),
           line("C", 60000, "APPAREL_SLAB_2500")],
          offers=[{"code": "3FOR2", "lineKeys": ["A", "B", "C"], "discountPaise": 60000}]), "18 §4")
case("S-bogo-unequal", "BOGO ₹4,000 + ₹2,000 (cheaper free): ₹2,000 spread → 2,666.67 / 1,333.33",
     bill([line("A", 400000, "APPAREL_SLAB_2500"), line("B", 200000, "APPAREL_SLAB_2500")],
          offers=[{"code": "BOGO", "lineKeys": ["A", "B"], "discountPaise": 200000}]), "18 §4")
case("S-offer-plus-bill", "Offer on two lines, then 10% bill discount over all three",
     bill([line("A", 300000, "APPAREL_SLAB_2500"), line("B", 300000, "APPAREL_SLAB_2500"), line("C", 149900, "GST_18")],
          offers=[{"code": "BOGO", "lineKeys": ["A", "B"], "discountPaise": 300000}],
          bill_discount={"percent": 10}), "04 §3 order: line → offer → bill")
case("S-offer-subset", "Offer on 2 of 3 lines leaves the third untouched",
     bill([line("A", 150000, "GST_18"), line("B", 50000, "GST_18"), line("C", 70000, "GST_5")],
          offers=[{"code": "COMBO", "lineKeys": ["A", "B"], "discountPaise": 20001}]), "18 §4")
case("S-old-apparel", "Old ₹1,000 rule: incl ₹1,100 → 12% + DEAD_BAND (band ₹1,050.01–₹1,120)",
     bill([line("A", 110000, "APPAREL_SLAB_1000")]), "18 §1, §8.7")
case("S-old-footwear", "Old footwear rule: ₹999 → 12%", bill([line("A", 99900, "FOOTWEAR_SLAB_1000")]), "18 §8.7")
case("S-three-slabs", "Three-slab rule: values in each slab and both bands",
     bill([line("A", 100000, "TEST_SLAB_3"), line("B", 110000, "TEST_SLAB_3"), line("C", 560000, "TEST_SLAB_3"),
           line("D", 590000, "TEST_SLAB_3"), line("E", 600000, "TEST_SLAB_3")]), "04 POS-TAX-015")

# Other rates, cess, rounding
case("R-all-rates", "One line at every rate incl. exempt",
     bill([line(r, 123457, r) for r in ("GST_0", "GST_3", "GST_5", "GST_12", "GST_18", "GST_28", "GST_40", "EXEMPT")]),
     "04 POS-TAX-012")
case("R-cess", "28% + 12% cess: ₹1,400 → taxable ₹1,000, cess ₹120, GST ₹280",
     bill([line("A", 140000, "TEST_GST_28_CESS_12")]), "04 POS-TAX-015")
case("R-cess-inter", "Cess, inter-state", bill([line("A", 99999, "TEST_GST_28_CESS_12")], buyer="07"), "04 POS-TAX-015")
case("R-two-decimals", "0.25% rate", bill([line("A", 100250, "TEST_GST_0_25")]), "money basis points")
case("R-summary-groups", "Tax summary groups by rate, ascending",
     bill([line("A", 149900, "GST_18"), line("B", 99900, "APPAREL_SLAB_2500"), line("C", 5000, "EXEMPT"),
           line("D", 349900, "FOOTWEAR_SLAB_2500"), line("E", 19900, "GST_5")]), "04 POS-TAX-012")
case("R-odd-split", "Odd GST → CGST gets the floor, SGST the extra paisa",
     bill([line("A", 101, "GST_18")]), "04 POS-TAX-007")
case("R-one-paisa", "₹0.01 at 18%", bill([line("A", 1, "GST_18")]), "edge")
case("R-big-qty", "1,000 × ₹999 at 5%", bill([line("A", 99900, "GST_5", qty=1000)]), "edge")
case("R-big-value", "₹1 crore line", bill([line("A", 1000000000, "GST_18")]), "edge")

# Discounts and free items
case("D-free-item", "Free item (₹0) gets a ₹0 bill-discount share",
     bill([line("A", 100000, "GST_18"), line("FREE", 0, "GST_18", mrp=19900)], bill_discount={"amountPaise": 5000}),
     "04 §6")
case("D-pct-rounding", "12.5% bill discount on ₹1,000.01 rounds half-up",
     bill([line("A", 100001, "GST_18")], bill_discount={"percent": 12.5}), "04 §3")
case("D-pct-equal-lines", "10% over three nearly equal lines",
     bill([line("A", 33333, "GST_18"), line("B", 33333, "GST_18"), line("C", 33334, "GST_18")],
          bill_discount={"percent": 10}), "04 T5")
case("D-full-discount", "100% bill discount → everything zero",
     bill([line("A", 50000, "GST_18"), line("B", 30000, "GST_5")], bill_discount={"percent": 100}), "edge")
case("D-line-equals-gross", "Line discount equal to the line value → ₹0 line",
     bill([line("A", 50000, "GST_18", disc=50000), line("B", 10000, "GST_18")]), "04 §6")
case("D-above-mrp-discounted", "Price above MRP brought under MRP by a discount → allowed",
     bill([line("A", 105000, "GST_18", mrp=100000, disc=5000)]), "04 POS-TAX-002")
case("D-no-mrp", "No MRP on the line → no MRP check", bill([{"key": "A", "qty": 1, "unitPricePaise": 50000,
                                                              "rule": "GST_18"}]), "edge")

# Errors
case("E-above-mrp", "Line total above MRP × qty → PRICE_ABOVE_MRP",
     bill([line("A", 100100, "GST_18", mrp=100000)]), "04 POS-TAX-002")
case("E-above-mrp-qty", "Above MRP over qty 2 → PRICE_ABOVE_MRP",
     bill([line("A", 50001, "GST_18", qty=2, mrp=50000)]), "04 POS-TAX-002")
case("E-line-discount", "Line discount above line value → DISCOUNT_EXCEEDS_VALUE",
     bill([line("A", 50000, "GST_18", disc=50001)]), "04 §6")
case("E-bill-discount", "Bill discount amount above bill value → DISCOUNT_EXCEEDS_VALUE",
     bill([line("A", 50000, "GST_18")], bill_discount={"amountPaise": 50001}), "04 §3")
case("E-bill-pct", "Bill discount above 100% → DISCOUNT_EXCEEDS_VALUE",
     bill([line("A", 50000, "GST_18")], bill_discount={"percent": 100.5}), "04 §3")
case("E-offer", "Offer discount above its lines' value → DISCOUNT_EXCEEDS_VALUE",
     bill([line("A", 50000, "GST_18"), line("B", 50000, "GST_18")],
          offers=[{"code": "X", "lineKeys": ["A"], "discountPaise": 50001}]), "18 §4")
case("E-no-rule", "Regular store, line without a tax rule → PRODUCT_TAX_MISSING",
     bill([line("A", 50000, None)]), "04 POS-TAX-011")
case("E-compo-inter", "Composition store, inter-state buyer → INTER_STATE_NOT_ALLOWED",
     bill([line("A", 50000, "GST_18")], scheme="composition", buyer="27"), "04 POS-TAX-008; 18 §6")
case("E-qty-zero", "qty 0 → INVALID_INPUT", bill([line("A", 50000, "GST_18", qty=0)]), "input")
case("E-fraction-paise", "Non-integer paise → INVALID_INPUT",
     bill([{"key": "A", "qty": 1, "unitPricePaise": 999.5, "mrpPaise": 100000, "rule": "GST_18"}]), "19 §4.1.5")
case("E-both-discounts", "Bill discount with percent and amount → INVALID_INPUT",
     bill([line("A", 50000, "GST_18")], bill_discount={"percent": 10, "amountPaise": 100}), "input")

# Generated: every slab edge ±1 paisa, both edges, every slab rule
for code in ("APPAREL_SLAB_2500", "FOOTWEAR_SLAB_2500", "APPAREL_SLAB_1000", "FOOTWEAR_SLAB_1000", "TEST_SLAB_3"):
    slabs = sorted(RULES[code]["slabs"], key=lambda s: s["ratePercent"])
    for i in range(len(slabs) - 1):
        limit, low, high = slabs[i]["upToPaise"], slabs[i]["ratePercent"], slabs[i + 1]["ratePercent"]
        for edge_name, rate in (("low", low), ("high", high)):
            edge = limit * (100 + rate) // 100  # exact for these whole-rupee limits
            for d in (-1, 0, 1):
                case(f"G-edge-{code}-{i}-{edge_name}{d:+d}",
                     f"{code} slab {i} {edge_name} edge ₹{edge / 100:.2f} {d:+d} paisa",
                     bill([line("A", edge + d, code)]), "04 §4 slab edges ±1 paisa")

# Generated: every fixed rate at awkward prices, intra and inter
for code in ("GST_0", "GST_3", "GST_5", "GST_12", "GST_18", "GST_28", "GST_40", "TEST_GST_28_CESS_12", "TEST_GST_0_25"):
    for price in (1, 3, 99, 101, 99999, 123457):
        case(f"G-rate-{code}-{price}", f"{code} at {price} paise", bill([line("A", price, code)]), "every rate")
    case(f"G-rate-{code}-inter", f"{code} inter-state", bill([line("A", 123457, code)], buyer="27"), "every rate")

# Generated: random carts (fixed seed, so the file is stable)
rng = random.Random(20261207)
RANDOM_RULES = ["GST_5", "GST_18", "GST_40", "EXEMPT", "APPAREL_SLAB_2500", "FOOTWEAR_SLAB_2500", "TEST_GST_28_CESS_12"]
for n in range(80):
    ls = []
    for k in range(rng.randint(1, 6)):
        unit = rng.choice([rng.randint(0, 500000), rng.randint(240000, 320000)])
        qty = rng.randint(1, 4)
        disc = rng.choice([0, 0, rng.randint(0, unit * qty)])
        mrp = unit + rng.choice([0, rng.randint(0, 50000)])
        ls.append(line(f"P{k}", unit, rng.choice(RANDOM_RULES), qty=qty, mrp=mrp, disc=disc))
    offers = None
    if len(ls) >= 2 and rng.random() < 0.3:
        keys = [l["key"] for l in ls[:2]]
        pool = sum(l["qty"] * l["unitPricePaise"] - l.get("lineDiscountPaise", 0) for l in ls[:2])
        offers = [{"code": "OFFER", "lineKeys": keys, "discountPaise": rng.randint(0, pool)}]
    bd = rng.choice([None, None, {"percent": rng.choice([5, 10, 12.5, 33.33])}, {"amountPaise": rng.randint(0, 20000)}])
    b = bill(ls, buyer=rng.choice([None, None, "29", "27"]), round_off=rng.choice(["none", "nearest_rupee"]),
             offers=offers, bill_discount=bd)
    try:
        compute(b)
    except EngineError:
        b.pop("billDiscount", None)  # keep random carts valid: errors have their own cases
    case(f"G-random-{n:03d}", f"random cart {n}", b, "04 §7 property")


def main():
    out_cases = []
    for c in CASES:
        c = dict(c)
        try:
            c["expected"] = compute(c["input"])
        except EngineError as e:
            c["expectedError"] = e.code
        out_cases.append(c)
    doc = {
        "about": "Canonical GST tax-engine fixtures (WP-02). Run by de_backend tests/tax_engine.test.js and by "
                 "dq_pos_core test/fixtures_test.dart; both must give exactly these paise. Generated by "
                 "tests/fixtures/tax_cases_oracle.py (independent Fraction-based oracle). Do not hand-edit.",
        "schemaVersion": 1,
        "engineVersion": ENGINE_VERSION,
        "conventions": {
            "money": "integer paise; prices are tax-inclusive",
            "line.rule": "a key into `rules` (null = no rule); the test passes the rule object to the engine",
            "expected": "the full engine output; compare every field",
            "expectedError": "the TaxEngineError code the engine must throw",
        },
        "rules": RULES,
        "cases": out_cases,
    }
    path = Path(__file__).with_name("tax_cases.json")
    path.write_text(json.dumps(doc, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    errors = sum(1 for c in out_cases if "expectedError" in c)
    print(f"wrote {path.name}: {len(out_cases)} cases ({errors} error cases)")


if __name__ == "__main__":
    main()
