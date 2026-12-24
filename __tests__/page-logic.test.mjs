import { beforeEach, describe, it, expect } from "vitest";
import {
  fmtDollars, toCents, centsInput, fmtDate,
  periodFields, periodFromRow, paymentsFromRows, assessmentFromRow, periodsNewestFirst,
  indexPayments, addPaymentToIndex, removePaymentFromIndex,
  getSkippedMemberIds, billableMembers, rosterMembers, memberStatusInPeriod, unpaidCount, periodStats,
  collectedPct, remainingCents, toggledSkippedIds, closePeriodDescription,
  periodFormProblem, paymentFormProblem, assessmentFormProblem, savedAsFirstEntered,
  createPeriodRequest, updatePeriodRequest, createdPeriod, createdPeriodFromRow, createPaymentRequest,
  setAllocRuleField, allocRulesToSave, allocRulesIncomplete, setAllocationsRequest, insertAssessment,
  periodOpenedPayload, periodClosedPayload, paymentRecordedPayload,
} from "../src/logic.js";

// $120 dues for May, due the 15th. Ana paid in two halves, Ben paid $50, Cy
// nothing, Dee is excused, Eli has no email and Fay is a child.
let members, period, payments, index;
const TODAY = "2026-05-10";
beforeEach(() => {
  members = [
    { id: "ana", role: "adult", hasEmail: true },
    { id: "ben", role: "adult", hasEmail: true },
    { id: "cy", role: "adult", hasEmail: true },
    { id: "dee", role: "adult", hasEmail: true },
    { id: "eli", role: "adult", hasEmail: false },
    { id: "fay", role: "child", hasEmail: true },
  ];
  period = { id: "may", label: "May 2026", dueDate: "2026-05-15", amountDueCents: 12000, status: "open", skippedMemberIds: ["dee"] };
  payments = [
    { id: "p1", periodId: "may", memberId: "ana", amountCents: 6000 },
    { id: "p2", periodId: "may", memberId: "ben", amountCents: 5000 },
    { id: "p3", periodId: "may", memberId: "ana", amountCents: 6000 },
    { id: "p4", periodId: "april", memberId: "cy", amountCents: 12000 },
  ];
  index = indexPayments(payments);
});

describe("money and dates", () => {
  it("writes cents as dollars, and a missing or unreadable amount as a dash", () => {
    expect(fmtDollars(123456)).toBe("$1,234.56");
    expect(fmtDollars(5)).toBe("$0.05");
    expect(fmtDollars(0)).toBe("$0.00");
    expect(fmtDollars(-250)).toBe("-$2.50");
    for (const missing of [null, undefined, "", "abc"]) expect(fmtDollars(missing)).toBe("—");
  });

  it("reads typed dollars as whole cents, free of floating-point drift", () => {
    expect(toCents("12.34")).toBe(1234);
    expect(toCents("19.99")).toBe(1999); // 19.99 * 100 is 1998.9999…
    expect(toCents("0.29")).toBe(29);    // 0.29 * 100 is 28.9999…
    expect(toCents("0")).toBe(0);
    for (const blank of ["", "  ", null, undefined]) expect(toCents(blank), String(blank)).toBeNaN(); // not $0
    expect(toCents("abc")).toBeNaN();
    expect(toCents("Infinity")).toBeNaN();
  });

  it("fills an amount box with two decimals, and turns it back into the same cents", () => {
    expect(centsInput(1950)).toBe("19.50");
    expect(centsInput(null)).toBe("0.00");
    for (const cents of [1, 29, 1999, 123456]) expect(toCents(centsInput(cents))).toBe(cents);
  });

  it("writes a date month first, and no date as a dash", () => {
    expect(fmtDate("2026-05-15")).toBe("05/15/2026");
    expect(fmtDate(null)).toBe("—");
  });
});

describe("stored rows", () => {
  const row = {
    id: "may", label: "May 2026", due_date: "2026-05-15", amount_due_cents: 12000, status: "locked",
    allocation_rules: '[{"fundId":"roof","basisPoints":10000}]', skipped_member_ids: '["dee"]',
    reconciliation: '{"totalExpectedCents":36000}', closed_at: "2026-06-01T10:00:00Z", closed_by_id: "ana",
    created_at: "2026-05-01T00:00:00Z",
  };

  it("reads a period with its rules, skipped members and reconciliation parsed", () => {
    expect(periodFromRow(row)).toEqual({
      id: "may", label: "May 2026", dueDate: "2026-05-15", amountDueCents: 12000, status: "locked",
      allocationRules: [{ fundId: "roof", basisPoints: 10000 }], skippedMemberIds: ["dee"],
      reconciliation: { totalExpectedCents: 36000 }, closedAt: "2026-06-01T10:00:00Z", closedById: "ana",
      createdAt: "2026-05-01T00:00:00Z",
    });
  });

  it("reads a bare period as open, owing nothing, with nobody skipped", () => {
    expect(periodFields({ label: "June" })).toEqual({
      label: "June", dueDate: null, amountDueCents: 0, status: "open", allocationRules: [], skippedMemberIds: [],
      reconciliation: null, closedAt: null, closedById: null,
    });
  });

  it("reads payments newest first whatever order they came in", () => {
    const pay = (id, recorded_at) => ({ id, period_id: "may", member_id: "ana", amount_cents: 6000, date: "2026-05-03", posting_status: "posted", recorded_by_id: "ben", recorded_at });
    const read = paymentsFromRows([pay("a", "2026-05-03T09:00:00Z"), pay("b", "2026-05-05T09:00:00Z"), pay("c", "2026-05-04T09:00:00Z")]);
    expect(read.map(p => p.id)).toEqual(["b", "c", "a"]);
    expect(read[2]).toEqual({ id: "a", periodId: "may", memberId: "ana", amountCents: 6000, date: "2026-05-03", postingStatus: "posted", recordedById: "ben", recordedAt: "2026-05-03T09:00:00Z" });
    expect(paymentsFromRows([{ id: "x" }])[0].amountCents).toBe(0);
    expect(paymentsFromRows(undefined)).toEqual([]);
  });

  it("reads an assessment, for everyone unless it names members", () => {
    expect(assessmentFromRow({ id: "a1", label: "Roof", amount_cents: 45000, due_date: "2026-07-01", member_ids: '["ana"]', created_at: "2026-05-01T00:00:00Z" }))
      .toEqual({ id: "a1", label: "Roof", amountCents: 45000, dueDate: "2026-07-01", memberIds: ["ana"], createdAt: "2026-05-01T00:00:00Z" });
    expect(assessmentFromRow({ id: "a2", label: "Pool" })).toMatchObject({ amountCents: 0, dueDate: null, memberIds: ["all"] });
  });

  it("lists periods newest first and leaves the list it was given alone", () => {
    const list = [{ id: "a", createdAt: "2026-03-01" }, { id: "b", createdAt: "2026-05-01" }, { id: "c", createdAt: "2026-04-01" }];
    expect(periodsNewestFirst(list).map(p => p.id)).toEqual(["b", "c", "a"]);
    expect(list.map(p => p.id)).toEqual(["a", "b", "c"]);
  });
});

describe("payment index", () => {
  const ids = (list) => list?.map(p => p.id);

  it("files each payment under its period and its member", () => {
    expect(ids(index.byPeriod.get("may"))).toEqual(["p1", "p2", "p3"]);
    expect(ids(index.byPeriod.get("april"))).toEqual(["p4"]);
    expect(ids(index.byPeriodMember.get("may").get("ana"))).toEqual(["p1", "p3"]);
    expect(ids(index.byPeriodMember.get("may").get("ben"))).toEqual(["p2"]);
    expect(index.byPeriodMember.get("may").has("cy")).toBe(false);
  });

  it("adds a payment beside those already there, and for a period with none", () => {
    addPaymentToIndex(index, { id: "p5", periodId: "may", memberId: "ben", amountCents: 7000 });
    addPaymentToIndex(index, { id: "p6", periodId: "june", memberId: "ben", amountCents: 100 });
    expect(ids(index.byPeriodMember.get("may").get("ben"))).toEqual(["p2", "p5"]);
    expect(ids(index.byPeriod.get("may"))).toEqual(["p1", "p2", "p3", "p5"]);
    expect(ids(index.byPeriod.get("june"))).toEqual(["p6"]);
  });

  it("takes one payment out of both lists and no other", () => {
    removePaymentFromIndex(index, "p3", "may", "ana");
    expect(ids(index.byPeriod.get("may"))).toEqual(["p1", "p2"]);
    expect(ids(index.byPeriodMember.get("may").get("ana"))).toEqual(["p1"]);
  });

  it("leaves everything in place for a payment it does not hold", () => {
    removePaymentFromIndex(index, "gone", "may", "ana");
    removePaymentFromIndex(index, "p1", "july", "ana");
    removePaymentFromIndex(index, "p4", "april", "zoe");
    expect(ids(index.byPeriod.get("may"))).toEqual(["p1", "p2", "p3"]);
    expect(ids(index.byPeriodMember.get("may").get("ana"))).toEqual(["p1", "p3"]);
  });
});

describe("who owes what", () => {
  it("bills adults with an email who are not skipped", () => {
    expect(billableMembers(members, period).map(m => m.id)).toEqual(["ana", "ben", "cy"]);
    expect(billableMembers(members, { id: "x" }).map(m => m.id)).toEqual(["ana", "ben", "cy", "dee"]);
  });

  it("takes a missing or unreadable skip list as nobody skipped", () => {
    expect(getSkippedMemberIds(null)).toEqual([]);
    expect(getSkippedMemberIds({ skippedMemberIds: "dee" })).toEqual([]);
    expect(getSkippedMemberIds(period)).toEqual(["dee"]);
  });

  it("shows the Board every dues member, skipped ones included", () => {
    expect(rosterMembers(members, period, { board: true, meId: "ana" }).map(m => m.id)).toEqual(["ana", "ben", "cy", "dee"]);
  });

  it("shows anyone else their own row only, and none when they are skipped or not billed", () => {
    const seen = (meId) => rosterMembers(members, period, { board: false, meId }).map(m => m.id);
    expect(seen("ben")).toEqual(["ben"]);
    expect(seen("dee")).toEqual([]);
    expect(seen("fay")).toEqual([]);
    expect(seen(undefined)).toEqual([]);
  });

  it("adds a member's payments up for that period alone", () => {
    const status = (id, today = TODAY) => memberStatusInPeriod(index, period, id, today);
    expect(status("ana")).toEqual({ status: "paid", totalPaid: 12000 });
    expect(status("ben")).toEqual({ status: "partial", totalPaid: 5000 });
    expect(status("cy")).toEqual({ status: "pending", totalPaid: 0 }); // paid April, not May
    expect(status("dee")).toEqual({ status: "skipped", totalPaid: 0 });
    expect(status("ben", "2026-05-16")).toEqual({ status: "overdue", totalPaid: 5000 });
    expect(memberStatusInPeriod(index, { ...period, id: "june" }, "ana", TODAY)).toEqual({ status: "pending", totalPaid: 0 });
  });

  it("does not call a member late on the due date itself", () => {
    expect(memberStatusInPeriod(index, period, "cy", "2026-05-15").status).toBe("pending");
  });

  it("counts everyone billed who still owes, for the warning before closing", () => {
    expect(unpaidCount(index, period, members, TODAY)).toBe(2);
    addPaymentToIndex(index, { id: "p5", periodId: "may", memberId: "ben", amountCents: 7000 });
    expect(unpaidCount(index, period, members, TODAY)).toBe(1);
  });

  it("totals what came in against what was billed", () => {
    expect(periodStats(index, period, members, TODAY)).toEqual({ paidCount: 1, totalMembers: 3, totalCollected: 17000, totalExpected: 36000 });
    expect(periodStats(index, { ...period, id: "june" }, members, TODAY)).toEqual({ paidCount: 0, totalMembers: 3, totalCollected: 0, totalExpected: 36000 });
  });

  it("gives collected as a whole percentage, at most 100, and 0 when nothing is expected", () => {
    expect(collectedPct({ totalCollected: 17000, totalExpected: 36000 })).toBe(47); // 47.2
    expect(collectedPct({ totalCollected: 40000, totalExpected: 36000 })).toBe(100);
    expect(collectedPct({ totalCollected: 500, totalExpected: 0 })).toBe(0);
  });

  it("offers what is left to pay, never less than nothing", () => {
    expect(remainingCents(period, 5000)).toBe(7000);
    expect(remainingCents(period, 15000)).toBe(0);
  });

  it("skips a member, or collects from them again, dropping anyone who has left", () => {
    const here = new Map(members.map(m => [m.id, m]));
    expect(toggledSkippedIds(period, "cy", here)).toEqual(["dee", "cy"]);
    expect(toggledSkippedIds(period, "dee", here)).toEqual([]);
    expect(toggledSkippedIds({ skippedMemberIds: ["left", "dee"] }, "cy", here)).toEqual(["dee", "cy"]);
    expect(period.skippedMemberIds).toEqual(["dee"]);
  });

  it("warns how many have not paid only when someone has not", () => {
    expect(closePeriodDescription(2)).toMatch(/^2 member\(s\) have not fully paid\. Closing locks the period/);
    expect(closePeriodDescription(0)).toMatch(/^Closing locks the period/);
  });
});

describe("forms", () => {
  it("lets a period be free, and not negative, fractional or unnamed", () => {
    expect(periodFormProblem({ label: "May", amountCents: 0 })).toBe(null);
    expect(periodFormProblem({ label: "May", amountCents: 12000 })).toBe(null);
    expect(periodFormProblem({ label: "", amountCents: NaN })).toBe("label");
    expect(periodFormProblem({ label: "May", amountCents: -1 })).toBe("amount");
    expect(periodFormProblem({ label: "May", amountCents: NaN })).toBe("amount");
  });

  it("needs a payment to be more than nothing, and dated", () => {
    expect(paymentFormProblem({ amountCents: 1, date: "2026-05-03" })).toBe(null);
    expect(paymentFormProblem({ amountCents: 0, date: "2026-05-03" })).toBe("amount");
    expect(paymentFormProblem({ amountCents: NaN, date: "" })).toBe("amount");
    expect(paymentFormProblem({ amountCents: 1, date: "" })).toBe("date");
  });

  it("needs an assessment to be named and more than nothing", () => {
    expect(assessmentFormProblem({ label: "Roof", amountCents: 1 })).toBe(null);
    expect(assessmentFormProblem({ label: "", amountCents: 1 })).toBe("label");
    expect(assessmentFormProblem({ label: "Roof", amountCents: 0 })).toBe("amount");
    expect(assessmentFormProblem({ label: "Roof", amountCents: NaN })).toBe("amount");
  });

  it("notices any detail changed since the first try that was stored", () => {
    const form = { label: "May", amountCents: 12000, due: "2026-05-15" };
    const stored = { label: "May", amountDueCents: 12000, dueDate: "2026-05-15" };
    const differs = (change, f = form) => savedAsFirstEntered({ ...stored, ...change }, f, "amountDueCents");
    expect(differs({})).toBe(false);
    expect(differs({ label: "Mai" })).toBe(true);
    expect(differs({ amountDueCents: 100 })).toBe(true);
    expect(differs({ dueDate: null })).toBe(true);
    expect(differs({ dueDate: null }, { ...form, due: "" })).toBe(false); // an empty date box is no due date
    expect(savedAsFirstEntered({ label: "May", amountCents: 12000, dueDate: "2026-05-15" }, form, "amountCents")).toBe(false);
  });
});

describe("what is sent and stored", () => {
  const form = { label: "May 2026", amountCents: 12000, due: "2026-05-15" };

  it("creates a period, sending an empty date box as no due date", () => {
    expect(createPeriodRequest("may", form)).toEqual({ action: "create", id: "may", label: "May 2026", due_date: "2026-05-15", amount_due_cents: 12000 });
    expect(createPeriodRequest("may", { ...form, due: "" }).due_date).toBe(null);
  });

  it("updates a period the same way", () => {
    expect(updatePeriodRequest("may", form)).toEqual({ action: "update", id: "may", label: "May 2026", due_date: "2026-05-15", amount_due_cents: 12000 });
    expect(updatePeriodRequest("may", { ...form, due: "" }).due_date).toBe(null);
  });

  it("holds a new period open with no rules and nobody skipped", () => {
    expect(createdPeriod("may", form, "2026-05-01T00:00:00Z")).toEqual({
      id: "may", label: "May 2026", dueDate: "2026-05-15", amountDueCents: 12000, status: "open",
      allocationRules: [], skippedMemberIds: [], reconciliation: null, createdAt: "2026-05-01T00:00:00Z",
    });
    expect(createdPeriod("may", { ...form, due: "" }, "x").dueDate).toBe(null);
  });

  it("holds a period an earlier try stored as it was stored", () => {
    expect(createdPeriodFromRow("may", {
      label: "Mai", due_date: "2026-05-20", amount_due_cents: 500, status: "closing",
      allocation_rules: '[{"fundId":"roof","basisPoints":10000}]', skipped_member_ids: '["dee"]', created_at: "2026-05-01T00:00:00Z",
    })).toEqual({
      id: "may", label: "Mai", dueDate: "2026-05-20", amountDueCents: 500, status: "closing",
      allocationRules: [{ fundId: "roof", basisPoints: 10000 }], skippedMemberIds: ["dee"], reconciliation: null, createdAt: "2026-05-01T00:00:00Z",
    });
    expect(createdPeriodFromRow("may", { label: "Mai" })).toMatchObject({ dueDate: null, amountDueCents: 0, status: "open", allocationRules: [], skippedMemberIds: [] });
  });

  it("sends a payment with its period, payer, cents and date", () => {
    expect(createPaymentRequest({ id: "p9", periodId: "may", memberId: "cy", amountCents: 12000, date: "2026-05-09", postingStatus: "pending" }))
      .toEqual({ action: "create", id: "p9", period_id: "may", member_id: "cy", amount_cents: 12000, date: "2026-05-09" });
  });

  it("stores an assessment for everyone, one bound value per placeholder", () => {
    const { sql, params } = insertAssessment({ id: "a1", label: "Roof", amountCents: 45000, dueDate: null, createdAt: "2026-05-01T00:00:00Z" });
    expect(sql).toBe("INSERT INTO app_dues_contributions__assessments (id, label, amount_cents, due_date, member_ids, visibility, created_by, created_at) VALUES (?,?,?,?,'[\"all\"]','everyone',?,?)");
    expect(params).toEqual(["a1", "Roof", 45000, null, "", "2026-05-01T00:00:00Z"]);
  });
});

describe("allocation rules", () => {
  it("keeps a typed percentage as basis points, and a fund as its id", () => {
    const rule = { fundId: "roof", basisPoints: 0 };
    setAllocRuleField(rule, "basisPoints", "33.33");
    expect(rule).toEqual({ fundId: "roof", basisPoints: 3333 });
    setAllocRuleField(rule, "fundId", "pool");
    expect(rule).toEqual({ fundId: "pool", basisPoints: 3333 });
  });

  it("drops rules with no fund or no share", () => {
    const roof = { fundId: "roof", basisPoints: 1 };
    expect(allocRulesToSave([roof, { fundId: "", basisPoints: 5000 }, { fundId: "pool", basisPoints: 0 }])).toEqual([roof]);
    expect(allocRulesToSave(null)).toEqual([]);
  });

  it("refuses to share out more or less than the whole payment, but allows no rules at all", () => {
    expect(allocRulesIncomplete([])).toBe(false);
    expect(allocRulesIncomplete([{ basisPoints: 3333 }, { basisPoints: 6667 }])).toBe(false);
    expect(allocRulesIncomplete([{ basisPoints: 9999 }])).toBe(true);
    expect(allocRulesIncomplete([{ basisPoints: 10001 }])).toBe(true);
  });

  it("sends each rule under the hub's names", () => {
    expect(setAllocationsRequest("may", [{ fundId: "roof", basisPoints: 6000 }, { fundId: "pool", basisPoints: 4000 }])).toEqual({
      action: "set_allocations", id: "may",
      allocation_rules: [{ fund_id: "roof", basis_points: 6000 }, { fund_id: "pool", basis_points: 4000 }],
    });
  });
});

describe("event payloads", () => {
  it("announces a due date under the reference its retraction looks for", () => {
    expect(periodOpenedPayload(period)).toEqual({
      source_ref_id: "dues-contributions:may", label: "May 2026", due_date: "2026-05-15",
      review_title: "May 2026 dues due",
      summary: "Dues for May 2026 are due. Record contributions in Dues & Contributions.",
    });
    expect(periodClosedPayload(period, "deleted")).toEqual({
      source_ref_id: "dues-contributions:may", label: "May 2026", due_date: "2026-05-15", reason: "deleted",
    });
  });

  it("carries when a period closed, and null for a due date it no longer has", () => {
    expect(periodClosedPayload({ ...period, dueDate: undefined }, "closed", { closed_at: "2026-06-01T10:00:00Z" })).toEqual({
      source_ref_id: "dues-contributions:may", label: "May 2026", due_date: null, reason: "closed", closed_at: "2026-06-01T10:00:00Z",
    });
  });

  it("reports a payment with its period's label", () => {
    expect(paymentRecordedPayload({ id: "p1", periodId: "may", memberId: "ana", amountCents: 6000, date: "2026-05-03" }, period))
      .toEqual({ period_id: "may", period_label: "May 2026", member_id: "ana", amount_cents: 6000, date: "2026-05-03" });
  });
});
