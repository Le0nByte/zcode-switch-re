import test from "node:test";
import assert from "node:assert/strict";
import { createClaimNotificationRound } from "../src/claim-notifications.js";
import { harness } from "./ui-harness.mjs";

const success = (planName, extra = {}) => ({
  ok: undefined,
  accountId: "private-account-id",
  accountName: "private-account-name",
  planName,
  serverTime: 1_700_000_000_000,
  ...extra,
});

test("round_uses_real_claim_outcome_without_ok_true", () => {
  const sent = [];
  const round = createClaimNotificationRound({ send: (summary) => sent.push(summary), now: () => 1_700_000_000_123 });
  round.add(success("Weekend"));
  round.flush();
  assert.deepEqual(sent, [{ successCount: 1, planNames: ["Weekend"], claimedAt: 1_700_000_000_123 }]);
});

test("round_omits_failures_and_invalid_receipts", () => {
  const sent = [];
  const round = createClaimNotificationRound({ send: (summary) => sent.push(summary) });
  round.add({ ok: false, planName: "Failed" });
  round.add({ ok: true, planName: "" });
  round.add({ planName: "   " });
  round.add({ planName: null });
  round.flush();
  assert.deepEqual(sent, []);
});

test("round_counts_same_account_multiple_plan_claims", () => {
  const sent = [];
  const round = createClaimNotificationRound({ send: (summary) => sent.push(summary), now: () => 99 });
  round.add(success("Weekend"));
  round.add(success("Monthly", { accountId: "private-account-id" }));
  round.flush();
  assert.equal(sent[0].successCount, 2);
  assert.deepEqual(sent[0].planNames, ["Weekend", "Monthly"]);
});

test("round_flushes_once_and_zero_success_does_not_send", () => {
  let count = 0;
  const empty = createClaimNotificationRound({ send: () => { count += 1; } });
  empty.flush();
  empty.flush();
  const round = createClaimNotificationRound({ send: () => { count += 1; } });
  round.add(success("Weekend"));
  round.flush();
  round.flush();
  assert.equal(count, 1);
});

test("send_throw_or_rejection_does_not_escape_flush", async () => {
  const errors = [];
  const round = createClaimNotificationRound({
    send: () => Promise.reject(new Error("provider details must not escape")),
    onError: (error) => errors.push(error.message),
  });
  round.add(success("Weekend"));
  assert.doesNotThrow(() => round.flush());
  await new Promise(setImmediate);
  assert.deepEqual(errors, ["provider details must not escape"]);
});

function mainFixture({ pendingStart = false, fastTimers = false, summaryReject = false, emitResult = true } = {}) {
  let fixture;
  let resolveStart;
  const calls = [];
  const planNames = { p1: "Weekend", p2: "Monthly" };
  const invoke = (command, args = {}) => {
    calls.push({ command, args });
    if (command === "claim_start") {
      if (emitResult) {
        const listener = fixture.listeners.get("claim://result");
        listener({ payload: {
          accountId: args.id,
          claimId: args.claimId,
          planName: planNames[args.planId] || args.planId,
          serverTime: 1_700_000_000_000,
        } });
      }
      if (pendingStart) return new Promise((resolve) => { resolveStart = resolve; });
      return Promise.resolve();
    }
    if (command === "notification_send_claim_summary") {
      return summaryReject ? Promise.reject(new Error("provider unavailable")) : Promise.resolve();
    }
    if (command === "claim_refresh") return Promise.resolve({ plans: [{ plan_id: "p1" }] });
    if (command === "claim_preview") return Promise.resolve([]);
    if (command === "get_account_quota") return Promise.resolve({});
    if (command === "gateway_status") return Promise.resolve({});
    return Promise.resolve({});
  };
  const extra = {
    createClaimNotificationRoundFactory: createClaimNotificationRound,
  };
  if (fastTimers) {
    extra.setTimeout = (fn, ms) => setTimeout(fn, ms >= 30_000 ? ms : 0);
    extra.clearTimeout = clearTimeout;
  }
  fixture = harness("main.js", invoke, extra);
  return { ...fixture, calls, releaseStart: () => resolveStart?.() };
}

function setMainState(fixture, accounts, claimable) {
  fixture.run(`state = { accounts: ${JSON.stringify(accounts)}, auto_claim: true, scheduled_claim_enabled: false, language: "en" }; claimable = ${JSON.stringify(claimable)};`);
}

test("single_claim_notifies_before_claim_start_rpc_resolves", async () => {
  const fixture = mainFixture({ pendingStart: true });
  setMainState(fixture, [{ id: "account-a", name: "Private account" }], {
    "account-a": { plans: [{ plan_id: "p1" }] },
  });
  const action = fixture.run("actions.claim('account-a')");
  await new Promise(setImmediate);
  const pushes = fixture.calls.filter(({ command }) => command === "notification_send_claim_summary");
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].args.summary.successCount, 1);
  assert.deepEqual(pushes[0].args.summary.planNames, ["Weekend"]);
  assert.equal(typeof pushes[0].args.summary.claimedAt, "number");
  fixture.releaseStart();
  await action;
});

test("stale_wrong_account_and_late_timeout_results_do_not_notify", async () => {
  const fixture = mainFixture({ emitResult: false });
  const promise = fixture.run("performClaim('account-a', { plan_id: 'p1' }, false, 50, (outcome) => { const r = createClaimNotificationRound(); r.add(outcome); r.flush(); })");
  await new Promise(setImmediate);
  for (const timer of [...fixture.timers.values()]) timer.fn();
  assert.equal(await promise, null);
  const listener = fixture.listeners.get("claim://result");
  const claimId = fixture.calls.find(({ command }) => command === "claim_start").args.claimId;
  listener({ payload: { accountId: "account-b", claimId, planName: "Weekend" } });
  listener({ payload: { accountId: "account-a", claimId, planName: "Weekend" } });
  assert.equal(fixture.calls.filter(({ command }) => command === "notification_send_claim_summary").length, 0);
});

test("claim_all_sends_one_success_only_summary", async () => {
  const fixture = mainFixture({ fastTimers: true });
  setMainState(fixture, [
    { id: "account-a", name: "Private A" },
    { id: "account-b", name: "Private B" },
  ], {
    "account-a": { plans: [{ plan_id: "p1" }] },
    "account-b": { plans: [{ plan_id: "p2" }] },
  });
  await fixture.run("actions.claimAll()");
  const pushes = fixture.calls.filter(({ command }) => command === "notification_send_claim_summary");
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0].args.summary.planNames, ["Weekend", "Monthly"]);
  assert.equal(pushes[0].args.summary.successCount, 2);
});

test("auto_and_scheduled_round_do_not_double_send", async () => {
  const autoFixture = mainFixture({ fastTimers: true });
  setMainState(autoFixture, [{ id: "account-a", name: "Private A" }], {
    "account-a": { plans: [{ plan_id: "p1" }] },
  });
  await autoFixture.run("autoClaimTick()");
  assert.equal(autoFixture.calls.filter(({ command }) => command === "notification_send_claim_summary").length, 1);

  const scheduledFixture = mainFixture({ fastTimers: true });
  setMainState(scheduledFixture, [{ id: "account-a", name: "Private A" }], {
    "account-a": { plans: [{ plan_id: "p1" }] },
  });
  await scheduledFixture.run("scheduledClaimRound()");
  assert.equal(scheduledFixture.calls.filter(({ command }) => command === "notification_send_claim_summary").length, 1);
});

test("notification_rejection_does_not_block_next_account_or_unlock_cleanup", async () => {
  const fixture = mainFixture({ fastTimers: true, summaryReject: true });
  setMainState(fixture, [
    { id: "account-a", name: "Private A" },
    { id: "account-b", name: "Private B" },
  ], {
    "account-a": { plans: [{ plan_id: "p1" }] },
    "account-b": { plans: [{ plan_id: "p2" }] },
  });
  await fixture.run("actions.claimAll()");
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_start").length, 2);
  assert.equal(fixture.run("claimAllRunning"), false);
  assert.equal(fixture.run("claimActive"), false);
});
