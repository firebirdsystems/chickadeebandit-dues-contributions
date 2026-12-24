// Pure, browser-free logic for dues-contributions, extracted so it can be
// unit-tested. index.html imports from here; tests import from here directly.

/**
 * Whether `me` has Board access — managing periods, assessments, allocations,
 * and recording contributions for others. Mirrors the server-side
 * `write_privileged_only` policy gated by the configured Board group
 * (board_group_id).
 *
 * MUST match the hub's privileged resolution exactly: privileged IFF the board
 * group is configured, still exists, and the member is in it. There is NO "all
 * adults" fallback when the group is unset or dangling — the hub rejects every
 * privileged write in that state, so Board controls stay hidden here too
 * (otherwise every action would be a silent 403). See
 * __tests__/helpers/privileged-gate.mjs.
 *
 * @param {object|null} me
 * @param {Array}  groups
 * @param {string|null} boardGroupId
 */
export function canManageDues(me, groups, boardGroupId) {
  if (!me || !boardGroupId) return false;
  const g = groups.find(g => g.id === boardGroupId);
  return !!g && g.memberIds.includes(me.id);
}

/**
 * Today as "YYYY-MM-DD" on the DEVICE's calendar — the fallback for Node tests,
 * NOT what the app uses. The browser imports `hubToday` from the hub SDK under
 * this name, so due-date comparisons run on the household's calendar. It used
 * to be UTC, which named yesterday all evening west of Greenwich and showed a
 * payment as overdue a day early.
 */
export function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** JSON.parse that never throws — returns `fallback` for null/empty/invalid input. */
export function safeParse(v, fallback) {
  if (v == null || v === "") return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}

/**
 * Whether a household member is billable for dues: not a child, and with an
 * email on file.
 *
 * MUST mirror the hub's `eligibleFinanceMembers`, which applies this manifest's
 * own `managed_finance.billable_member_filter` (`exclude_roles: ["child"]`,
 * `require_email: true`) when it closes a period and writes the reconciliation.
 *
 * Read `hasEmail`, never `email`. `family.members` deliberately never projects
 * the address — it is contact PII, stripped by the space directory rules and
 * absent from `toFamilyContextMember` in every tenant. Testing `member.email`
 * (as this did until the hub grew `hasEmail`) made the predicate false for
 * everyone: the billable set was empty in every household, so the Member
 * Payments roster never rendered, the period stats read 0/0 and $0 expected,
 * and — the damaging one — `closePeriod`'s confirmation silently dropped its
 * "N member(s) have not fully paid" warning while the server recorded exactly
 * those members as overdue.
 *
 * @param {object|null} member  a `family.members` row
 */
export function isDuesEligibleMember(member) {
  return member?.role !== "child" && member?.hasEmail === true;
}

/**
 * Total of a period's allocation rules as a percentage: basisPoints/100, summed.
 * A fully-allocated period totals 100; the UI warns when it doesn't.
 *
 * @param {Array<{basisPoints?: number}>} rules
 */
export function allocTotal(rules) {
  return (rules ?? []).reduce((s, r) => s + Number(r.basisPoints || 0), 0) / 100;
}

/**
 * A member's dues status for one period. Pure decision core extracted from the
 * UI so the paid/partial/overdue/pending/skipped branching — and the late-date
 * comparison — is unit-tested rather than living untested inline.
 *
 * `skipped` wins over everything. Otherwise: paid once the total meets the
 * amount due; a partial payment is `overdue` past the due date else `partial`;
 * nothing paid is `overdue` past the due date else `pending`. A period with no
 * due date is never late.
 *
 * @param {object} args
 * @param {number} args.totalPaidCents  sum of the member's posted payments
 * @param {number} args.amountDueCents  the period's per-member amount due
 * @param {string|null} [args.dueDate]  ISO "YYYY-MM-DD", or null for no due date
 * @param {boolean} [args.skipped]      member is excused from this period
 * @param {string} args.today           ISO "YYYY-MM-DD" to compare dueDate against
 * @returns {{status: "skipped"|"paid"|"partial"|"overdue"|"pending", totalPaid: number}}
 */
export function memberDuesStatus({ totalPaidCents, amountDueCents, dueDate, skipped, today }) {
  const totalPaid = Number(totalPaidCents) || 0;
  if (skipped) return { status: "skipped", totalPaid };
  const due = Number(amountDueCents);
  const late = !!dueDate && String(today) > dueDate;
  if (totalPaid >= due) return { status: "paid", totalPaid };
  if (totalPaid > 0)    return { status: late ? "overdue" : "partial", totalPaid };
  return { status: late ? "overdue" : "pending", totalPaid };
}

// ── Calendar hand-off ────────────────────────────────────────────────────────
// A period's due date is the one date in this app the whole organization needs
// on a shared calendar. Everything else the app knows about money — what a
// member owes, what they have paid, their balance — deliberately stays out of
// the event payload: `assessments` is `owner_or_visibility` and `payments` is
// `endpoint_only`, so per-member money is NOT scope-wide readable, while an
// automation payload lands wherever the household's rule sends it (including an
// external calendar through the ICS feed). Only the period's label and due date
// go out.

/**
 * Steady identity for the calendar entry a period's due date becomes.
 *
 * The event id is fresh on every publish, so it can only ever say "this is a
 * new event", never "this is the same period as last time". Without a stable
 * ref, editing a due date lands a SECOND calendar entry beside the stale first
 * one, and a retraction can never find what it made. Namespaced by app because
 * the key shares a column with every other publisher's.
 *
 * @param {string} periodId
 */
export function periodSourceRefId(periodId) {
  return `dues-contributions:${periodId}`;
}

/**
 * Whether a period should put its due date on the calendar at all.
 *
 * A locked period's deadline is spent — the money is reconciled and the period
 * is closed against edits — and a period with no usable due date has no day to
 * name. The date test is strict on purpose: the calendar's `create_event`
 * requires `event_date`, and an empty string counts as MISSING, so publishing
 * one fails the whole automation run with `missing required param`.
 *
 * @param {{status?: string, dueDate?: string|null}|null} period
 */
export function wantsDueDateEntry(period) {
  if (!period) return false;
  return period.status !== "locked"
    && /^\d{4}-\d{2}-\d{2}$/.test(String(period.dueDate ?? ""));
}

/**
 * Why an edit stopped a period from wanting a calendar entry, or null if it
 * still wants one (or never did).
 *
 * The TRANSITION is what matters, not the end state. Announcing is idempotent
 * — the calendar upserts on source_ref_id — so re-announcing is free, but a
 * retraction published on every save would burn an automation run per typo fix
 * to update zero rows, and rules are rate limited per day. So this returns null
 * unless the period *was* announcing and now is not.
 *
 * @param {object|null} prev
 * @param {object|null} next
 */
export function dueDateRetractionReason(prev, next) {
  if (!prev || !wantsDueDateEntry(prev) || wantsDueDateEntry(next)) return null;
  if (next?.status === "locked") return "closed";
  return "due_date_cleared";
}

/**
 * Whether an edit touched anything the calendar entry is *scheduled* from.
 *
 * Only fields that move the day, or that decide whether there is an entry at
 * all, belong here. `label` deliberately does NOT: it reaches the event as
 * cosmetic text (the review title), and the amount due never reaches it at all.
 * Re-announcing for a renamed period would publish a fresh event for a date
 * that has not moved — an automation run spent to rewrite the same row.
 *
 * @param {object|null} prev
 * @param {object} next
 */
export function dueDateInputsChanged(prev, next) {
  if (!prev) return true;
  return ["dueDate", "status"].some(k => String(prev[k] ?? "") !== String(next[k] ?? ""));
}

/** Title of the calendar entry a due date becomes. Label only — never money. */
export function periodReviewTitle(period) {
  return `${period?.label ?? "Dues"} dues due`;
}

/** Second line of that entry: what the day means, with no per-member figures. */
export function periodDueSummary(period) {
  return `Dues for ${period?.label ?? "this period"} are due. Record contributions in Dues & Contributions.`;
}

/**
 * "Retry after a lost response": a create whose outcome is unknown (no status,
 * a 400, a 5xx other than 507) may have been stored, so the page reads the row
 * back by its pinned id before showing anything.
 */
export function outcomeUnknown(e) {
  if (e?.forUser) return false;
  const s = e?.status;
  return !s || s === 400 || (s >= 500 && s !== 507);
}

/**
 * The line a payment create that did not land shows. `readFailed` is true when
 * the read-back by the pinned id itself failed: the outcome is still unknown,
 * so the page says to try again whatever the create answered. A 409 whose
 * read-back found nothing means the period is closed; a 404 means the period
 * is gone (the payment itself never existed).
 */
export function paymentFailureLine(e, { readFailed = false } = {}) {
  if (readFailed) return "Couldn’t record the payment — try again.";
  if (e?.status === 409) return "This period has been closed, so its payments can’t change.";
  if (e?.status === 404) return "This period has been removed.";
  return failureLine(e, { action: "record the payment", thing: "payment" });
}

/**
 * The line a failed write shows ("Refused, gone, or failed" in the app-template
 * guide): "try again" only when retrying can work. `action` and `thing` are the
 * app's own words. `found` is the caller's re-read after a write that changed
 * nothing: false = the row is gone, true = it is still there, null = the
 * re-read failed (say neither removed nor changed). A row still there after a
 * plain `WHERE id = ?` write means the row policy refused it; only a `guarded`
 * write (one with a state condition) can have been "changed by someone else".
 * Decided from the error's `status` / `code`, never from the hub's text.
 */
export function failureLine(e, { action, thing, found, guarded = false } = {}) {
  if (e?.forUser) return e.message;
  if (e?.code === "UNIQUE_CONSTRAINT" || /UNIQUE constraint failed/i.test(String(e?.message ?? ""))) return `That ${thing} already exists.`;
  if (e?.status === 403 || (found === true && !guarded)) return `You don’t have permission to ${action}.`;
  if (e?.status === 507) return "The household’s storage is full — free up space first.";
  if (found === null) return `Couldn’t ${action} — try again.`;
  if (found === false || (found === undefined && e?.status === 404)) return `This ${thing} has been removed.`;
  if (found === true || e?.status === 409) return `This ${thing} was changed by someone else — check it first.`;
  return `Couldn’t ${action} — try again.`;
}

/**
 * A reader for a table that may outgrow one answer. The hub refuses a read of
 * more than 5,000 rows or 2 MB (HTTP 413), and a refused read shows nothing at
 * all. `whole()` asks for everything at once, as the page always has; once that
 * is refused, `page(afterId, limit)` is asked for the rows in id order, a page
 * at a time, and from then on. A page that is itself too large is asked for
 * again at half the size. Paged rows come back in id order: sort them.
 */
export function makeRowReader(whole, page, size = 1000) {
  let fits = true;
  return async () => {
    if (fits) {
      try { return await whole(); } catch (err) {
        if (err?.status !== 413) throw err;
        fits = false;
      }
    }
    const rows = [];
    for (let after = ""; ;) {
      let got;
      try { got = await page(after, size); } catch (err) {
        if (err?.status !== 413 || size <= 1) throw err;
        size = Math.floor(size / 2);
        continue;
      }
      rows.push(...got);
      if (got.length < size) return rows;
      after = got[got.length - 1].id;
    }
  };
}

// ── Page logic ───────────────────────────────────────────────────────────────
// What index.html decides, writes and adds up, with the page's state passed in.

// ── Money and dates ──────────────────────────────────────────────────────────
export function fmtDollars(cents) {
  if (cents == null || cents === "") return "—";
  const n = Number(cents);
  if (!Number.isFinite(n)) return "—";
  return (n / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}
/** Dollars typed into a form as whole cents; NaN for an empty box, which is not $0. */
export function toCents(value) {
  const amount = String(value ?? "").trim() === "" ? NaN : Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : NaN;
}
export function centsInput(cents) { return (Number(cents ?? 0) / 100).toFixed(2); }
export function fmtDate(iso) {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${m}/${d}/${y}`;
}

// ── Stored rows as the page holds them ───────────────────────────────────────
/** Everything about a period that can change after it was created. */
export function periodFields(row) {
  return {
    label: row.label, dueDate: row.due_date ?? null, amountDueCents: row.amount_due_cents ?? 0,
    status: row.status ?? "open",
    allocationRules: safeParse(row.allocation_rules, []),
    skippedMemberIds: safeParse(row.skipped_member_ids, []),
    reconciliation: safeParse(row.reconciliation, null),
    closedAt: row.closed_at ?? null, closedById: row.closed_by_id ?? null,
  };
}

export function periodFromRow(r) {
  return { id: r.id, ...periodFields(r), createdAt: r.created_at };
}

/** Newest first here too: payments read a page at a time come in id order. */
export function paymentsFromRows(rows) {
  return (rows ?? []).map(r => ({
    id: r.id, periodId: r.period_id, memberId: r.member_id, amountCents: r.amount_cents ?? 0,
    date: r.date, postingStatus: r.posting_status, recordedById: r.recorded_by_id, recordedAt: r.recorded_at,
  })).sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)));
}

export function assessmentFromRow(r) {
  return {
    id: r.id, label: r.label, amountCents: r.amount_cents ?? 0, dueDate: r.due_date ?? null,
    memberIds: safeParse(r.member_ids, ["all"]), createdAt: r.created_at,
  };
}

/** Periods newest first: the order of the picker, whose first is opened. */
export function periodsNewestFirst(periods) {
  return [...periods].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// ── Payment index ────────────────────────────────────────────────────────────
/** periodId → Payment[], and periodId → Map(memberId → Payment[]). */
export function indexPayments(payments) {
  const index = { byPeriod: new Map(), byPeriodMember: new Map() };
  for (const p of payments) addPaymentToIndex(index, p);
  return index;
}

export function addPaymentToIndex({ byPeriod, byPeriodMember }, payment) {
  const { periodId, memberId } = payment;
  if (!byPeriod.has(periodId)) byPeriod.set(periodId, []);
  byPeriod.get(periodId).push(payment);
  if (!byPeriodMember.has(periodId)) byPeriodMember.set(periodId, new Map());
  const byMember = byPeriodMember.get(periodId);
  if (!byMember.has(memberId)) byMember.set(memberId, []);
  byMember.get(memberId).push(payment);
}

export function removePaymentFromIndex({ byPeriod, byPeriodMember }, paymentId, periodId, memberId) {
  const periodList = byPeriod.get(periodId);
  if (periodList) {
    const i = periodList.findIndex(p => p.id === paymentId);
    if (i !== -1) periodList.splice(i, 1);
  }
  const memberList = byPeriodMember.get(periodId)?.get(memberId);
  if (memberList) {
    const i = memberList.findIndex(p => p.id === paymentId);
    if (i !== -1) memberList.splice(i, 1);
  }
}

// ── Who owes what ────────────────────────────────────────────────────────────
export function getSkippedMemberIds(period) {
  return Array.isArray(period?.skippedMemberIds) ? period.skippedMemberIds : [];
}

export function billableMembers(members, period) {
  const skipped = new Set(getSkippedMemberIds(period));
  return members.filter(isDuesEligibleMember).filter(m => !skipped.has(m.id));
}

/** The members whose rows are drawn: all for the Board, otherwise your own unless you are skipped. */
export function rosterMembers(members, period, { board, meId }) {
  const duesMembers = members.filter(isDuesEligibleMember);
  return board
    ? duesMembers
    : duesMembers.filter(m => m.id === meId && !getSkippedMemberIds(period).includes(m.id));
}

export function memberStatusInPeriod(index, period, memberId, today) {
  const pmts = index.byPeriodMember.get(period.id)?.get(memberId) ?? [];
  const totalPaid = pmts.reduce((s, p) => s + Number(p.amountCents), 0);
  return memberDuesStatus({
    totalPaidCents: totalPaid,
    amountDueCents: period.amountDueCents,
    dueDate: period.dueDate,
    skipped: getSkippedMemberIds(period).includes(memberId),
    today,
  });
}

/** Billable members who have not paid a period in full: what closing it warns about. */
export function unpaidCount(index, period, members, today) {
  return billableMembers(members, period)
    .filter(m => memberStatusInPeriod(index, period, m.id, today).status !== "paid").length;
}

export function periodStats(index, period, members, today) {
  const pmts = index.byPeriod.get(period.id) ?? [];
  const billable = billableMembers(members, period);
  const paidCount      = billable.filter(m => memberStatusInPeriod(index, period, m.id, today).status === "paid").length;
  const totalCollected = pmts.reduce((s, p) => s + Number(p.amountCents), 0);
  const totalExpected  = billable.length * Number(period.amountDueCents);
  return { paidCount, totalMembers: billable.length, totalCollected, totalExpected };
}

export function collectedPct(stats) {
  return stats.totalExpected > 0 ? Math.min(100, Math.round(100 * stats.totalCollected / stats.totalExpected)) : 0;
}

/** What a member still owes: the amount a new payment starts from. */
export function remainingCents(period, totalPaid) {
  return Math.max(0, Number(period.amountDueCents) - totalPaid);
}

/** The skip list with one member added or taken off, leaving out anyone no longer in the household. */
export function toggledSkippedIds(period, memberId, membersMap) {
  const skipped = new Set(getSkippedMemberIds(period));
  if (skipped.has(memberId)) skipped.delete(memberId);
  else skipped.add(memberId);
  return [...skipped].filter(id => membersMap.has(id));
}

export function closePeriodDescription(overdueCount) {
  return `${overdueCount > 0 ? `${overdueCount} member(s) have not fully paid. ` : ""}Closing locks the period against further edits. Reserve fund entries have already been posted as payments were recorded.`;
}

// ── What the forms hold ──────────────────────────────────────────────────────
/** The first field of a form that stops it being saved, or null. */
export function periodFormProblem({ label, amountCents }) {
  if (!label) return "label";
  if (!Number.isInteger(amountCents) || amountCents < 0) return "amount";
  return null;
}
export function paymentFormProblem({ amountCents, date }) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) return "amount";
  if (!date) return "date";
  return null;
}
export function assessmentFormProblem({ label, amountCents }) {
  if (!label) return "label";
  if (!Number.isInteger(amountCents) || amountCents <= 0) return "amount";
  return null;
}

/** Whether a period or assessment stored by an earlier try differs from what the form holds now. */
export function savedAsFirstEntered(created, { label, amountCents, due }, amountKey) {
  return created.label !== label || created.dueDate !== (due || null) || Number(created[amountKey]) !== amountCents;
}

// ── What is sent and stored ──────────────────────────────────────────────────
export function createPeriodRequest(id, { label, amountCents, due }) {
  return { action: "create", id, label, due_date: due || null, amount_due_cents: amountCents };
}
export function updatePeriodRequest(id, { label, amountCents, due }) {
  return { action: "update", id, label, amount_due_cents: amountCents, due_date: due || null };
}

/** A period just created, from the hub's answer. */
export function createdPeriod(id, { label, amountCents, due }, createdAt) {
  return {
    id, label, dueDate: due || null, amountDueCents: amountCents,
    status: "open", allocationRules: [], skippedMemberIds: [], reconciliation: null, createdAt,
  };
}

/** The same, from the row an earlier try stored. */
export function createdPeriodFromRow(id, stored) {
  return {
    id, label: stored.label, dueDate: stored.due_date ?? null, amountDueCents: stored.amount_due_cents ?? 0,
    status: stored.status ?? "open", allocationRules: safeParse(stored.allocation_rules, []),
    skippedMemberIds: safeParse(stored.skipped_member_ids, []), reconciliation: null, createdAt: stored.created_at,
  };
}

export function createPaymentRequest(payment) {
  return {
    action: "create", id: payment.id, period_id: payment.periodId,
    member_id: payment.memberId, amount_cents: payment.amountCents, date: payment.date,
  };
}

/** One allocation rule with a field set from its input; a percentage is kept as basis points. */
export function setAllocRuleField(rule, field, value) {
  rule[field] = field === "basisPoints" ? Math.round(Number(value) * 100) : value;
}

/** The rules worth storing: those naming a fund and a share of the payment. */
export function allocRulesToSave(rules) {
  return (rules ?? []).filter(r => r.fundId && r.basisPoints > 0);
}
/** Rules may be left empty; otherwise they must share out all of every payment. */
export function allocRulesIncomplete(rules) {
  return !!rules.length && allocTotal(rules) !== 100;
}
export function setAllocationsRequest(periodId, rules) {
  return {
    action: "set_allocations", id: periodId,
    allocation_rules: rules.map(r => ({ fund_id: r.fundId, basis_points: r.basisPoints })),
  };
}

export function insertAssessment({ id, label, amountCents, dueDate, createdAt }) {
  return {
    sql: "INSERT INTO app_dues_contributions__assessments (id, label, amount_cents, due_date, member_ids, visibility, created_by, created_at) VALUES (?,?,?,?,'[\"all\"]','everyone',?,?)",
    params: [id, label, amountCents, dueDate, "", createdAt],
  };
}

// ── Event payloads ───────────────────────────────────────────────────────────
export function periodOpenedPayload(period) {
  return {
    source_ref_id: periodSourceRefId(period.id),
    label: period.label,
    due_date: period.dueDate,
    review_title: periodReviewTitle(period),
    summary: periodDueSummary(period),
  };
}
export function periodClosedPayload(period, reason, extra = {}) {
  return {
    source_ref_id: periodSourceRefId(period.id),
    label: period.label,
    due_date: period.dueDate ?? null,
    reason,
    ...extra,
  };
}
export function paymentRecordedPayload(payment, period) {
  return {
    period_id: payment.periodId,
    period_label: period.label,
    member_id: payment.memberId,
    amount_cents: payment.amountCents,
    date: payment.date,
  };
}
