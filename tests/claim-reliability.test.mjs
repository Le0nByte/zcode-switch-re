import test from "node:test";
import assert from "node:assert/strict";
import { harness } from "./ui-harness.mjs";

const tick = () => new Promise(setImmediate);
const PLAN = { plan_id: "p1", name: "ZCODE NEW YEAR" };

function mainFixture({
  accounts = [{ id: "account-a", name: "Private A" }],
  autoClaim = true,
  refreshImpl,
  startImpl,
  quotaImpl,
  previewImpl,
} = {}) {
  const calls = [];
  let fixture;
  const invoke = async (command, args = {}) => {
    calls.push({ command, args });
    if (command === "claim_refresh") {
      return refreshImpl
        ? refreshImpl(args, calls)
        : { plans: [PLAN] };
    }
    if (command === "claim_preview") {
      return previewImpl ? previewImpl(args, calls) : [];
    }
    if (command === "claim_start") {
      if (startImpl) return startImpl(args, calls, fixture);
      const listener = fixture.listeners.get("claim://result");
      listener({
        payload: {
          accountId: args.id,
          claimId: args.claimId,
          planName: PLAN.name,
          serverTime: 1_700_000_000_000,
        },
      });
      return {};
    }
    if (command === "claim_cancel") return {};
    if (command === "log_claim_event") return {};
    if (command === "notification_send_claim_summary") return {};
    if (command === "get_account_quota") {
      return quotaImpl ? quotaImpl(args, calls) : {};
    }
    return {};
  };
  fixture = harness("main.js", invoke, {
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 30_000 ? ms : 0),
    clearTimeout,
  });
  fixture.calls = calls;
  fixture.run(`state = { accounts: ${JSON.stringify(accounts)}, auto_claim: ${!!autoClaim}, scheduled_claim_enabled: true, scheduled_claim_weekday: 4, scheduled_claim_time: "21:00", language: "en" };`);
  return fixture;
}

test("scheduled_claim_ignores_prior_auto_cooldown_and_claims", async () => {
  const fixture = mainFixture();
  fixture.run("autoClaimCooldown = { 'account-a': Date.now() + 60 * 60 * 1000 };");
  const result = await fixture.run("autoClaimTick({ scheduled: true, attempt: 0 })");
  assert.equal(result.claimed, 1);
  assert.equal(result.needsManual, false);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_refresh").length, 1);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_start").length, 1);
  const log = fixture.calls.find(({ command }) => command === "log_claim_event");
  assert.ok(log);
  assert.equal(log.args.event.scope, "scheduled");
  assert.equal(log.args.event.claimed, 1);
  assert.equal(log.args.event.needsManual, false);
  assert.equal(log.args.event.accounts[0].account, "Private A");
  assert.equal(log.args.event.accounts[0].outcome, "claimed");
  assert.deepEqual(Array.from(log.args.event.accounts[0].claimed), [PLAN.name]);
});

test("scheduled_retry_recovers_after_transient_preview_failure", async () => {
  let previewRound = 0;
  const fixture = mainFixture({
    refreshImpl: async () => {
      previewRound += 1;
      if (previewRound === 1) throw new Error("preview 请求失败 network error");
      return { plans: [PLAN] };
    },
  });
  const first = await fixture.run("autoClaimTick({ scheduled: true, attempt: 0 })");
  assert.equal(first.claimed, 0);
  assert.equal(first.needsManual, false);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_start").length, 0);
  const log1 = fixture.calls.filter(({ command }) => command === "log_claim_event").at(-1);
  assert.equal(log1.args.event.scope, "scheduled");
  assert.ok(log1.args.event.errors.some((e) => /network/.test(e.error || "")));
  assert.equal(log1.args.event.accounts[0].outcome, "preview_error");
  assert.ok(fixture.run("autoClaimCooldown['account-a'] > Date.now()"));

  const second = await fixture.run("autoClaimTick({ scheduled: true, attempt: 1 })");
  assert.equal(second.claimed, 1);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_refresh").length, 2);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_start").length, 1);
});

test("scheduled_round_marks_interactive_captcha_as_manual_needed", async () => {
  const fixture = mainFixture({
    startImpl: (args, _calls, f) => {
      const listener = f.listeners.get("captcha://interactive");
      listener({ payload: { claimId: args.claimId } });
      return {};
    },
  });
  const result = await fixture.run("scheduledClaimRound(0, { slot: 1, windowEnd: 2, finalAttempt: true })");
  assert.equal(result.claimed, 0);
  assert.equal(result.needsManual, true);
  assert.ok(fixture.toasts.some(([msg]) => String(msg).startsWith("m.schedClaimManual")));
  const log = fixture.calls.filter(({ command }) => command === "log_claim_event").at(-1);
  assert.equal(log.args.event.needsManual, true);
  assert.equal(log.args.event.errors[0].code, "interactive");
  assert.equal(log.args.event.accounts[0].outcome, "manual_required");
});

test("external_claim_detected_from_quota_refresh_shows_toast_and_notifies", async () => {
  let quotaCalls = 0;
  const fixture = mainFixture({
    quotaImpl: () => {
      quotaCalls += 1;
      if (quotaCalls === 1) return { source: "no_plan", plans: [] };
      return {
        source: "zcode.z.ai/billing",
        plans: [{ name: PLAN.name, expire: "2027-01-04 09:00" }],
      };
    },
  });
  await fixture.run('loadAcctQuota("account-a")');
  await tick();
  assert.equal(fixture.calls.filter(({ command }) => command === "notification_send_claim_summary").length, 0);

  await fixture.run('loadAcctQuota("account-a")');
  await tick();
  assert.ok(fixture.toasts.some(([msg]) => String(msg).startsWith("m.claimExternalDetected")));
  const pushes = fixture.calls.filter(({ command }) => command === "notification_send_claim_summary");
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].args.summary.successCount, 1);
  assert.deepEqual(Array.from(pushes[0].args.summary.planNames), [PLAN.name]);
  assert.equal(typeof pushes[0].args.summary.claimedAt, "number");
  assert.ok(!JSON.stringify(pushes[0].args).includes("Private A"));
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_preview").length, 1);
});

test("internal_claim_quota_refresh_does_not_send_duplicate_external_notification", async () => {
  let quotaCalls = 0;
  const fixture = mainFixture({
    quotaImpl: () => {
      quotaCalls += 1;
      if (quotaCalls === 1) return { source: "no_plan", plans: [] };
      return {
        source: "zcode.z.ai/billing",
        plans: [{ name: PLAN.name, expire: "2027-01-04 09:00" }],
      };
    },
  });
  await fixture.run('loadAcctQuota("account-a")');
  await tick();
  const result = await fixture.run("autoClaimTick()");
  await tick();
  await tick();
  assert.equal(result.claimed, 1);
  const pushes = fixture.calls.filter(({ command }) => command === "notification_send_claim_summary");
  assert.equal(pushes.length, 1);
  assert.ok(!fixture.toasts.some(([msg]) => String(msg).startsWith("m.claimExternalDetected")));
});

test("rate_limit_detection_matches_http_429_only", () => {
  const fixture = mainFixture();
  assert.equal(fixture.run('isRateLimited("preview 请求失败 HTTP 429: ")'), true);
  assert.equal(fixture.run('isRateLimited("领取请求失败 HTTP 429: Too Many Requests")'), true);
  assert.equal(fixture.run('isRateLimited("代码 1005 今日额度已用完")'), false);
  assert.equal(fixture.run('isRateLimited("account 14290 not found")'), false);
});

test("auto_claim_retries_preview_429_with_backoff_and_claims", async () => {
  let previewCalls = 0;
  const fixture = mainFixture({
    refreshImpl: async () => {
      previewCalls += 1;
      if (previewCalls === 1) throw new Error("preview 请求失败 HTTP 429: ");
      return { plans: [PLAN] };
    },
  });
  const result = await fixture.run("autoClaimTick()");
  assert.equal(result.claimed, 1);
  assert.equal(previewCalls, 2);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_refresh").length, 2);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_start").length, 1);
  const log = fixture.calls.filter(({ command }) => command === "log_claim_event").at(-1);
  assert.equal(log.args.event.accounts[0].outcome, "claimed");
  assert.equal(log.args.event.accounts[0].rateLimitRetries, 1);
  assert.equal(log.args.event.errors.length, 0);
});

test("auto_claim_retries_claim_submission_429_then_succeeds", async () => {
  let startCalls = 0;
  const fixture = mainFixture({
    startImpl: (args, _calls, f) => {
      startCalls += 1;
      const listener = f.listeners.get("claim://result");
      if (startCalls === 1) {
        listener({
          payload: {
            accountId: args.id,
            claimId: args.claimId,
            ok: false,
            code: -1,
            message: "领取请求失败 HTTP 429: ",
          },
        });
      } else {
        listener({
          payload: {
            accountId: args.id,
            claimId: args.claimId,
            planName: PLAN.name,
            serverTime: 1_700_000_000_000,
          },
        });
      }
      return {};
    },
  });
  const result = await fixture.run("autoClaimTick()");
  assert.equal(result.claimed, 1);
  assert.equal(startCalls, 2);
  assert.equal(fixture.calls.filter(({ command }) => command === "claim_start").length, 2);
  const log = fixture.calls.filter(({ command }) => command === "log_claim_event").at(-1);
  assert.equal(log.args.event.accounts[0].outcome, "claimed");
  assert.equal(log.args.event.accounts[0].rateLimitRetries, 1);
  assert.equal(fixture.calls.filter(({ command }) => command === "notification_send_claim_summary").length, 1);
});

test("auto_claim_exhausted_preview_429_logs_retries_and_error", async () => {
  let previewCalls = 0;
  const fixture = mainFixture({
    refreshImpl: async () => {
      previewCalls += 1;
      throw new Error("preview 请求失败 HTTP 429: ");
    },
  });
  const result = await fixture.run("autoClaimTick()");
  assert.equal(result.claimed, 0);
  assert.equal(previewCalls, 4);
  const log = fixture.calls.filter(({ command }) => command === "log_claim_event").at(-1);
  assert.equal(log.args.event.accounts[0].outcome, "preview_error");
  assert.equal(log.args.event.accounts[0].rateLimitRetries, 3);
  assert.ok(log.args.event.errors.some((e) => /429/.test(e.error || "")));
  assert.ok(fixture.run("autoClaimCooldown['account-a'] > Date.now()"));
});

test("initial_quota_baseline_with_existing_plan_does_not_notify_external_claim", async () => {
  const fixture = mainFixture({
    quotaImpl: () => ({
      source: "zcode.z.ai/billing",
      plans: [{ name: PLAN.name, expire: "2027-01-04 09:00" }],
    }),
  });
  await fixture.run('loadAcctQuota("account-a")');
  await tick();
  assert.equal(fixture.calls.filter(({ command }) => command === "notification_send_claim_summary").length, 0);
  assert.ok(!fixture.toasts.some(([msg]) => String(msg).startsWith("m.claimExternalDetected")));
});
