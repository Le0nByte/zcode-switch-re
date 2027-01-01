import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { esc, toast, openPwModal, openConfirmModal, openProviderModal, openLoginModal, openMenu, closeMenu, installDelegation, dismissSplash } from "./ui.js";
import { ic } from "./icons.js";
import { init, t, has, lang, localeTag, stripErr } from "./i18n.js";
import { bindUpdateProgress, checkAppUpdate, confirmAndInstall } from "./update.js";
import { createRequestQueue } from "./request-queue.js";
import { createAutoClaimScheduler } from "./auto-claim-scheduler.js";
import { createScheduledClaim } from "./claim-schedule.js";
import { createClaimResultWaiter } from "./claim-result.js";
import { createClaimNotificationRound as createClaimNotificationRoundFactory } from "./claim-notifications.js";

const $app = document.getElementById("app");
const isMac = /Macintosh|MacIntel/.test(navigator.userAgent);
if (isMac) document.body.classList.add("mac");
let state = null;
let gw = null;
let renaming = null;
let busy = false;
let appVer = "";
let updateOffer = null;
let updateDismissed = false;
let updateBusy = false;
let updateDetail = "";
let acctQuota = {};
let claimable = {};
const request = createRequestQueue(3);
const quotaRequests = new Map();
const previewRequests = new Map();
const eligibilityRequests = new Map();
const claimFailures = {};
const observedPlans = new Map();
let claimAllRunning = false;
const REFRESH_CLAIM_COOLDOWN_MS = 60_000;
let refreshClaim = { running: false, done: 0, total: 0, cooldownUntil: 0 };
let refreshTicker = null;

// ── UI 状态（跨刷新保留：展开/筛选/搜索/排序/面板）─────────────────────────
const uiState = {
  search: "",
  filter: "all",       // all | usable | cooling | exhausted | error | expiring | tier:<code>
  sort: "recent",      // recent | richDesc | richAsc | expiry | gwHealth | name
  expanded: new Set(), // 账号 id
  gwOpen: false,       // 网关监控面板
};
let searchDebounce = null;

const AUTO_CLAIM_INTERVAL_MS = 10 * 60 * 1000;
const AUTO_CLAIM_WAIT_MS = 45_000;
const AUTO_CLAIM_PER_ACCOUNT_CAP = 5;
const AUTO_CLAIM_ACCT_GAP_MS = 5_000;
const RATE_LIMIT_BACKOFF_MS = [3_000, 8_000, 15_000];
const AUTO_ABORT_WAIT_MS = 90_000;
let autoClaimRunning = false;
let autoClaimCooldown = {};
let autoAbortRequested = false;
let claimActive = false;
let lastAutoRound = null;
let autoToggleBusy = false;
let activeLoginModal = null;
let currentLoginFlow = null;
let inFlightLoginId = 0;
let earlyDoneEvents = {};

function fmtNum(v) {
  if (v == null) return t("q.unknown");
  const n = Number(v);
  if (!isFinite(n)) return t("q.unknown");
  if (lang() === "zh") {
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + " 万";
    return n.toLocaleString(localeTag(), { maximumFractionDigits: 2 });
  }
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + "M";
  return n.toLocaleString(localeTag(), { maximumFractionDigits: 2 });
}
function idLabel(id) {
  if (!id) return null;
  return id.display_name || id.username || id.email || null;
}

async function refresh() {
  state = await invoke("get_state");
  if (state?.language) init(state.language);
  autoClaimScheduler.setEnabled(!!state?.auto_claim);
  configureScheduledClaim();
  if (!state?.auto_claim) autoAbortRequested = true;
  gw = await invoke("gateway_status").catch(() => null);
}

function uiLocked() {
  return renaming !== null;
}

async function guard(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } catch (e) {
    toast(stripErr(e), "err");
  } finally {
    busy = false;
  }
}

function logClaimEvent(event) {
  invoke("log_claim_event", { event }).catch(() => {});
}

function quotaPlanNames(data) {
  return (Array.isArray(data?.plans) ? data.plans : [])
    .map((plan) => String(plan?.name || plan?.tier || "").trim())
    .filter(Boolean);
}

function rememberObservedPlans(id, names) {
  let known = observedPlans.get(id);
  if (!known) {
    known = new Set();
    observedPlans.set(id, known);
  }
  for (const name of names) {
    const clean = String(name || "").trim();
    if (clean) known.add(clean);
  }
  return known;
}

function notifyExternalClaim(id, plans) {
  const names = plans.slice(0, 100);
  toast(t("m.claimExternalDetected", {
    name: accountName(id),
    plans: names.join(t("common.listSep")),
  }), "ok", t("m.claimExternalDetectedDetail"));
  invoke("notification_send_claim_summary", {
    summary: { successCount: names.length, planNames: names, claimedAt: Date.now() },
  }).catch((error) => toast(t("s.notifyFailed", { err: stripErr(error) }), "warn"));
  loadClaimPreview(id).then(() => { if (!uiLocked()) render(); });
}

function isRateLimited(message) {
  return /(?:HTTP\s*429\b|\b429\b|too many requests|rate.?limit)/i.test(String(message || ""));
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadAcctQuota(id, priority = true) {
  if (quotaRequests.has(id)) {
    if (priority) request(`quota:${id}`, () => {}, true);
    return quotaRequests.get(id);
  }
  const cur = acctQuota[id] || {};
  acctQuota[id] = { ...cur, busy: true };
  if (!uiLocked()) render();
  const work = request(`quota:${id}`, async () => {
  try {
    const data = await invoke("get_account_quota", { id });
    const names = quotaPlanNames(data);
    let known = observedPlans.get(id);
    let fresh = [];
    if (!known) {
      observedPlans.set(id, new Set(names));
    } else {
      fresh = names.filter((name) => !known.has(name));
      rememberObservedPlans(id, names);
    }
    acctQuota[id] = { data, err: null, busy: false };
    if (fresh.length && !claimActive && !claimAllRunning && !autoClaimRunning) {
      notifyExternalClaim(id, fresh);
    }
  } catch (e) {
    acctQuota[id] = { data: cur.data, err: stripErr(e), busy: false };
  }
  if (!uiLocked()) render();
  }, priority).finally(() => quotaRequests.delete(id));
  quotaRequests.set(id, work);
  return work;
}

function loadClaimPreview(id) {
  if (eligibilityRequests.has(id)) return eligibilityRequests.get(id);
  if (previewRequests.has(id)) return previewRequests.get(id);
  const cur = claimable[id] || {};
  claimable[id] = { plans: cur.plans || [], busy: true };
  const work = request(`preview:${id}`, async () => {
  try {
    const plans = await invoke("claim_preview", { id });
    claimable[id] = { plans: plans || [], err: null, busy: false };
  } catch (e) {
    claimable[id] = { plans: [], err: String(e), busy: false };
  }
  }, true).finally(() => previewRequests.delete(id));
  previewRequests.set(id, work);
  return work;
}

function refreshEligibility(id) {
  if (eligibilityRequests.has(id)) return eligibilityRequests.get(id);
  const previous = previewRequests.get(id);
  const work = Promise.resolve(previous).then(() => {
    claimable[id] = { ...(claimable[id] || {}), busy: true };
    if (!uiLocked()) render();
    return request(`eligibility:${id}`, async () => {
      try {
        const r = await invoke("claim_refresh", { id });
        claimable[id] = { plans: r.plans || [], err: r.activationError ? stripErr(r.activationError) : null, busy: false };
        return r;
      } catch (e) {
        claimable[id] = { plans: claimable[id]?.plans || [], err: stripErr(e), busy: false };
        throw e;
      }
    }, true);
  }).finally(() => eligibilityRequests.delete(id));
  eligibilityRequests.set(id, work);
  return work;
}

async function refreshEligibilityWithBackoff(id, detail) {
  for (let retries = 0; ; retries++) {
    try {
      return await refreshEligibility(id);
    } catch (e) {
      const message = stripErr(e);
      if (retries >= RATE_LIMIT_BACKOFF_MS.length || !isRateLimited(message)) throw e;
      detail.rateLimitRetries = (detail.rateLimitRetries || 0) + 1;
      detail.lastError = message.slice(0, 300);
      await pause(RATE_LIMIT_BACKOFF_MS[retries]);
    }
  }
}

let claimWaiter = null;
function createClaimNotificationRound() {
  return createClaimNotificationRoundImpl({
    send: (summary) => invoke("notification_send_claim_summary", { summary }),
    onError: (error) => toast(t("s.notifyFailed", { err: stripErr(error) }), "warn"),
  });
}

const createClaimNotificationRoundImpl = createClaimNotificationRoundFactory;

function waitForClaimResult(accountId, claimId, timeoutMs = 90000) {
  const waiter = createClaimResultWaiter({ accountId, claimId, timeoutMs });
  claimWaiter = waiter;
  waiter.promise.then(() => { if (claimWaiter === waiter) claimWaiter = null; });
  return waiter.promise;
}

async function performClaim(id, plan, auto = false, timeoutMs = 90000, onConfirmed = null) {
  const claimId = crypto.randomUUID();
  // Register before opening the WebView: setup can fail (or verification can
  // finish) before claim_start returns to this window.
  const result = waitForClaimResult(id, claimId, timeoutMs);
  if (onConfirmed) {
    result.then((outcome) => {
      if (outcome && outcome.ok !== false && typeof outcome.planName === "string" && outcome.planName.trim()) {
        onConfirmed(outcome);
      }
    });
  }
  try {
    await invoke("claim_start", { id, planId: plan.plan_id, auto, claimId });
  } catch (e) {
    if (claimWaiter?.claimId === claimId) claimWaiter.finish(null);
    throw e;
  }
  const outcome = await result;
  if (!outcome) await invoke("claim_cancel", { claimId }).catch(() => {});
  return outcome;
}

// Re-read the claim list after a claim changed the account's plans.
async function awaitClaimPreviewFresh(id) {
  await loadClaimPreview(id);
}

const accountName = (id) => (state?.accounts || []).find((a) => a.id === id)?.name || id;

function autoPillTitle(s) {
  const bits = [t("btn.autoClaimTitle")];
  if (s.scheduled_claim_enabled) {
    const weekday = new Intl.DateTimeFormat(localeTag(), { weekday: "short" })
      .format(new Date(2024, 0, 7 + (s.scheduled_claim_weekday ?? 5)));
    bits.push(t("m.schedPill", { time: `${weekday} ${s.scheduled_claim_time || "21:00"}` }));
  }
  if (autoClaimRunning) bits.push(t(s.auto_claim ? "m.autoClaimRound" : "m.autoClaimStopping"));
  if (lastAutoRound) {
    const d = new Date(lastAutoRound.at);
    const time = d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString(localeTag(), { hour12: false })
      : `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${d.toLocaleTimeString(localeTag(), { hour12: false })}`;
    bits.push(t("m.autoClaimLast", { time, claimed: lastAutoRound.claimed, skipped: lastAutoRound.skipped }));
    if (lastAutoRound.cooldownAll) bits.push(t("m.autoClaimCooldownAll"));
  }
  return esc(bits.join(" · "));
}

const actions = {
  async toggleKeepalive() {
    const enabled = !!state?.keepalive?.enabled;
    const apply = async () => {
      try { await invoke("set_keepalive", { enabled: !enabled }); await refresh(); render(); }
      catch (e) { toast(stripErr(e), "err"); }
    };
    if (enabled) return apply();
    openConfirmModal({
      title: t("k.enableTitle"), desc: esc(t("k.enableDesc")),
      yesLabel: t("k.enable"), onYes: apply,
    });
  },
  async refresh() { await refresh(); render(); },

  async backup() {
    await guard(async () => {
      const r = await invoke("create_account_backup");
      toast(t("m.backupCreated", { count: r.account_count }), "ok");
      await refresh(); render();
    });
  },

  async capture() {
    await guard(async () => {
      const r = await invoke("capture_current", { name: null });
      toast(t("m.toastSaved", { name: r.name }), "ok", t("m.toastSavedDetail"));
      await refresh(); render();
      enrollAccounts();
    });
  },

  async rename(id) {
    renaming = id; render();
    const input = document.querySelector(`.row[data-id="${id}"] .rename-input`);
    if (input) { input.focus(); input.select(); }
  },

  async doRename(id) {
    const input = document.querySelector(`.row[data-id="${id}"] .rename-input`);
    const name = (input?.value || "").trim();
    if (!name) return;
    window.__renameSaving = true;
    clearTimeout(window.__renameBlurTimer);
    await guard(async () => {
      const r = await invoke("rename_account", { id, name });
      toast(t("m.toastRenamed", { name: r.name }));
      renaming = null;
      await refresh(); render();
    }).finally(() => { window.__renameSaving = false; });
  },

  cancelRename() { renaming = null; render(); },

  deferCancelRename(id) {
    clearTimeout(window.__renameBlurTimer);
    window.__renameBlurTimer = setTimeout(() => {
      if (renaming === id && !window.__renameSaving) actions.cancelRename();
    }, 180);
  },

  async delete(id) {
    const a = state?.accounts.find((x) => x.id === id);
    if (!a) return;
    openConfirmModal({
      kind: "danger",
      icon: "x",
      title: t("m.deleteTitle", { name: a.name }),
      desc: t("m.deleteDesc"),
      yesLabel: t("common.delete"),
      onYes: () => actions.doDelete(id),
    });
  },

  async doDelete(id) {
    await guard(async () => {
      await invoke("delete_account", { id });
      toast(t("m.toastDeleted"));
      uiState.expanded.delete(id);
      await refresh(); render();
    });
  },

  askSwitch(id) {
    if (state.zcode_running && !state.hot_switch) {
      const a = state.accounts.find((x) => x.id === id);
      if (!a) return;
      openConfirmModal({
        kind: "warn",
        icon: "swap",
        title: t("m.switchTitle", { name: a.name }),
        desc: `<span class="warn-line">${t("m.switchDesc", { restart: t(state.launch_after_switch ? "m.switchRestartYes" : "m.switchRestartNo") })}</span>`,
        yesLabel: t("m.switchYes"),
        onYes: () => actions.doSwitch(id, true),
      });
    } else {
      actions.doSwitch(id, false);
    }
  },

  async doSwitch(id, force) {
    await guard(async () => {
      const restart = state.launch_after_switch;
      const r = await invoke("switch_to", { id, force, restart });
      if (r.already_active) {
        toast(t("m.toastAlready", { name: r.name }), "ok");
      } else {
        const bits = [];
        if (r.hot) bits.push(t("m.bitHot"));
        if (r.killed) bits.push(t("m.bitKilled"));
        if (r.preserved_as) bits.push(t("m.bitPreserved", { name: r.preserved_as }));
        if (r.launched) bits.push(t("m.bitLaunched"));
        if (r.config_stale) bits.push(t("m.bitConfigStale"));
        const probeBad = r.probe && r.probe.kind !== "entitled";
        if (probeBad) {
          bits.push(t(r.probe.kind === "no_entitlement" ? "m.bitProbeNoPlan" : "m.bitProbeAuthFailed"));
        }
        toast(t("m.toastSwitched", { name: r.name }), (r.config_stale || probeBad) ? "warn" : "ok", bits.join(t("common.listSep")));
      }
      await refresh(); render();
      pokeAccount(id);
    });
  },

  async updateFromLive(id) {
    await guard(async () => {
      const r = await invoke("update_account_from_live", { id });
      toast(t("m.toastSynced", { name: r.name }), "ok", t("m.toastSyncedDetail"));
      await refresh(); render();
    });
  },

  async exportOne(id) {
    await guard(async () => {
      const p = await invoke("export_pick_path", { id });
      if (!p.picked) { toast(t("m.exportCanceled")); return; }
      openPwModal({ mode: "export", id, path: p.path, name: p.name });
    });
  },

  async exportOnePlain(id) {
    await guard(async () => {
      const p = await invoke("export_zcode2api_pick_path", { id });
      if (!p.picked) { toast(t("m.exportCanceled")); return; }
      openConfirmModal({
        kind: "danger",
        icon: "alert",
        title: t("z2a.confirmTitleOne", { name: p.name }),
        desc: t("z2a.confirmDesc", { path: esc(p.path) }),
        yesLabel: t("z2a.confirmYes"),
        onYes: async () => {
          try {
            const r = await invoke("export_zcode2api_finalize", { path: p.path, id });
            toast(t("z2a.exportedToast", { path: r.path }), "ok", t("z2a.exportedToastDetail"));
          } catch (e) {
            toast(stripErr(e), "err");
          }
        },
      });
    });
  },

  async launch() {
    await guard(async () => {
      await invoke("launch_zcode");
      toast(t("m.launching"));
      setTimeout(() => actions.refresh(), 2500);
    });
  },

  askKill() {
    openConfirmModal({
      kind: "danger",
      icon: "power",
      title: t("m.killTitle"),
      yesLabel: t("m.killYes"),
      onYes: () => actions.doKill(),
    });
  },

  async doKill() {
    await guard(async () => {
      await invoke("kill_zcode");
      toast(t("m.toastKilled"));
      await refresh(); render();
    });
  },

  async toggleGatewayMain() {
    await guard(async () => {
      await invoke("gateway_set", { enabled: !state.gateway_enabled, port: null, key: null, regenerateKey: null, solverPython: null, solverScript: null });
      await refresh(); render();
      toast(gw?.running ? t("s.gwOnToast", { port: gw.port }) : t("s.gwOffToast"));
    });
  },

  async copyGwEndpoint(endpoint) {
    try {
      await navigator.clipboard.writeText(endpoint);
      toast(t("gw.copied"), "ok");
    } catch { toast(t("gw.copyFail"), "err"); }
  },

  async toggleGwPanel() { uiState.gwOpen = !uiState.gwOpen; render(); },

  async copyGwConfig() {
    const endpoint = gw?.running ? `http://127.0.0.1:${gw.port}` : "";
    if (!endpoint) return;
    const keyLine = state.gateway_key_set
      ? "<你在 Z·SWITCH Community 设置页设置的访问密钥>"
      : "<未设置：先在 Z·SWITCH Community 设置页生成访问密钥>";
    const cfg = [
      "# Anthropic 兼容（Claude Code 等）",
      `ANTHROPIC_BASE_URL=${endpoint}`,
      `ANTHROPIC_AUTH_TOKEN=${keyLine}`,
      "",
      "# OpenAI 兼容",
      `OPENAI_BASE_URL=${endpoint}/v1`,
      `OPENAI_API_KEY=${keyLine}`,
      "",
      `# ${t("gw.models")}: ${gwModels().join(", ")}`,
      `# ${t("gw.localOnly")}`,
    ].join("\n");
    try {
      await navigator.clipboard.writeText(cfg);
      toast(t("gw.cfgCopied"), "ok");
    } catch { toast(t("gw.copyFail"), "err"); }
  },

  async openSettings() {
    try { await invoke("open_settings"); }
    catch (e) { toast(stripErr(e), "err"); }
  },

  installUpdate() {
    if (!updateOffer?.available || updateBusy) return;
    confirmAndInstall(updateOffer, {
      onStart() {
        updateBusy = true;
        updateDetail = t("u.downloading");
        if (!uiLocked()) render();
      },
      onEnd() {
        updateBusy = false;
        updateDetail = "";
        if (!uiLocked()) render();
      },
    });
  },

  dismissUpdate() {
    updateDismissed = true;
    if (!uiLocked()) render();
  },

  // ── 列表控件（P1-06）─────────────────────────────────────────────────────
  setSearch(v) {
    uiState.search = v;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => renderPreserveFocus("acct-search"), 160);
  },
  setFilter(v) { uiState.filter = v; render(); },
  setSort(v) { uiState.sort = v; render(); },
  toggleExpand(id) {
    if (uiState.expanded.has(id)) uiState.expanded.delete(id);
    else uiState.expanded.add(id);
    render();
  },
  toggleToolbarMenu(anchorId) {
    const anchor = document.getElementById(anchorId);
    if (!anchor) return;
    const items = [];
    if ((state?.accounts.length || 0) > 0) {
      items.push({ label: t("btn.refreshClaim"), icon: "refresh", disabled: refreshClaim.running || claimAllRunning || Date.now() < refreshClaim.cooldownUntil, onclick: () => actions.refreshClaim() });
    }
    items.push({ label: t("m.backup"), icon: "export", onclick: () => actions.backup() });
    items.push("-");
    if (state?.zcode_running) {
      items.push({ label: t("btn.killZcode"), icon: "power", danger: true, onclick: () => actions.askKill() });
    } else {
      items.push({ label: t("btn.launchZcode"), icon: "play", disabled: !state?.zcode_path_ok, onclick: () => actions.launch() });
    }
    openMenu(items, anchor);
  },
  openAcctMenu(id, anchorId) {
    const anchor = document.getElementById(anchorId);
    if (!anchor) return;
    const a = state?.accounts.find((x) => x.id === id);
    if (!a) return;
    openMenu([
      { label: t("acct.menu.quota"), icon: "gauge", onclick: () => actions.acctQuota(id) },
      { label: t("acct.menu.rename"), icon: "pen", onclick: () => actions.rename(id) },
      { label: t("acct.menu.update"), icon: "refresh", onclick: () => actions.updateFromLive(id) },
      { label: t("acct.menu.export"), icon: "export", onclick: () => actions.exportOne(id) },
      { label: t("acct.menu.exportPlain"), icon: "lockOpen", onclick: () => actions.exportOnePlain(id) },
      "-",
      { label: t("acct.menu.delete"), icon: "x", danger: true, onclick: () => actions.delete(id) },
    ], anchor);
  },

  acctQuota(id) {
    const dueAt = quotaDue[id];
    loadAcctQuota(id).then(() => {
      if (quotaDue[id] === dueAt) scheduleNext(id);
    });
  },

  async addAccount() {
    let providers;
    try { providers = await invoke("oauth_providers"); }
    catch (e) { toast(stripErr(e), "err"); return; }
    openProviderModal({
      providers,
      onPick: async (id) => {
        const reqId = ++inFlightLoginId;
        if (activeLoginModal) {
          activeLoginModal.close(true);
          activeLoginModal = null;
        }
        if (currentLoginFlow) {
          const oldFlow = currentLoginFlow;
          currentLoginFlow = null;
          invoke("oauth_cancel", { flow: oldFlow }).catch(() => {});
        }
        earlyDoneEvents = {};

        try {
          const flowInfo = await invoke("oauth_begin", { provider: id });
          if (inFlightLoginId !== reqId) {
            if (flowInfo?.flow) invoke("oauth_cancel", { flow: flowInfo.flow }).catch(() => {});
            return;
          }
          const flow = flowInfo?.flow;
          const early = flow ? earlyDoneEvents[flow] : null;
          if (early) {
            earlyDoneEvents = {};
            handleOauthDone(early);
            return;
          }
          currentLoginFlow = flow;
          activeLoginModal = openLoginModal(flowInfo, {
            onCancel: () => {
              if (currentLoginFlow === flow) {
                currentLoginFlow = null;
              }
              activeLoginModal = null;
            },
          });

          // 选完 provider 立即用系统默认浏览器完成授权；不再创建内嵌登录 WebView。
          // 打开失败只提示，弹窗里的复制链接 / 手动回调仍可兜底。
          invoke("open_external", { url: flowInfo.authorize_url }).catch((e) => {
            if (inFlightLoginId === reqId) {
              toast(stripErr(e), "warn");
            }
          });
        } catch (e) {
          if (inFlightLoginId === reqId) {
            if (e !== "__superseded__" && e !== "__cancelled__") {
              toast(stripErr(e), "err");
            }
          }
        }
      },
    });
  },

  async claim(id) {
    if (claimActive || claimAllRunning || refreshClaim.running || autoClaimRunning) { toast(t("m.claimBusy"), "warn"); return; }
    const plans = claimable[id]?.plans || [];
    const plan = plans[0];
    if (!plan) { toast(t("m.noClaimable"), "warn"); return; }
    claimActive = true;
    try {
      const r = await performClaim(id, plan, false, 90000, (outcome) => {
        const round = createClaimNotificationRound();
        round.add(outcome);
        round.flush();
      });
      if (!r) {
        claimFailures[id] = t("m.claimTimeout");
        toast(t("m.claimTimeout"), "warn");
      }
    } catch (e) {
      claimFailures[id] = stripErr(e);
      toast(stripErr(e), "err");
    } finally {
      claimActive = false;
      if (!uiLocked()) render();
    }
  },

  async claimAll() {
    const ids = (state?.accounts || [])
      .map((a) => a.id)
      .filter((id) => (claimable[id]?.plans || []).length > 0);
    if (!ids.length) { toast(t("m.noClaimableAccounts"), "warn"); return; }
    if (claimActive || claimAllRunning || refreshClaim.running) return;
    claimAllRunning = true;
    claimActive = true;
    const round = createClaimNotificationRound();
    try {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const plan = claimable[id].plans[0];
        const name = state.accounts.find((a) => a.id === id)?.name || id;
        let r;
        try {
          r = await performClaim(id, plan, false, 120000, (outcome) => round.add(outcome));
        } catch (e) {
          toast(t("m.claimAccountErr", { name, err: stripErr(e) }), "err");
          continue;
        }
        if (!r) toast(t("m.claimAcctTimeout", { name }), "warn");
        if (i < ids.length - 1) await new Promise((res) => setTimeout(res, 1200));
      }
    } finally {
      round.flush();
      claimAllRunning = false;
      claimActive = false;
      if (!uiLocked()) render();
    }
  },

  async refreshClaim(onlyId) {
    const ids = (state?.accounts || []).map((a) => a.id).filter((id) => !onlyId || id === onlyId);
    if (!ids.length) return;
    const now = Date.now();
    if (refreshClaim.running || claimAllRunning || (claimActive && !autoClaimRunning)) return;
    if (!onlyId && now < refreshClaim.cooldownUntil) {
      toast(t("btn.refreshClaimCooldownTitle", { n: Math.ceil((refreshClaim.cooldownUntil - now) / 1000) }), "warn");
      return;
    }
    refreshClaim = { running: true, done: 0, total: ids.length, cooldownUntil: 0 };
    startRefreshTicker();
    if (autoClaimRunning) {
      autoAbortRequested = true;
      const deadline = Date.now() + AUTO_ABORT_WAIT_MS;
      while (autoClaimRunning && Date.now() < deadline) {
        await new Promise((res) => setTimeout(res, 300));
      }
      if (autoClaimRunning) {
        refreshClaim.running = false;
        refreshClaim.cooldownUntil = Date.now() + REFRESH_CLAIM_COOLDOWN_MS;
        toast(t("m.claimBusy"), "warn");
        setTimeout(stopRefreshTickerIfIdle, 1100);
        return;
      }
    }
    let okCount = 0;
    let failedCount = 0;
    try {
      await Promise.all(ids.map(async (id) => {
        try {
          const r = await refreshEligibility(id);
          if ((r.plans || []).length) okCount++;
          if (r.activationError) failedCount++;
        } catch (e) {
          failedCount++;
        } finally {
          refreshClaim.done++;
          if (!uiLocked()) render();
        }
      }));
    } finally {
      refreshClaim.running = false;
      refreshClaim.cooldownUntil = Date.now() + REFRESH_CLAIM_COOLDOWN_MS;
      autoClaimScheduler.request();
      if (!uiLocked()) render();
      setTimeout(stopRefreshTickerIfIdle, 1100);
    }
    toast(t("m.refreshClaimDone", { n: ids.length, k: okCount, failed: failedCount }), failedCount ? "warn" : "ok");
  },

  async toggleAutoClaim() {
    if (autoToggleBusy) return;
    const next = !state.auto_claim;
    if (next && (autoClaimRunning || claimActive || claimAllRunning || refreshClaim.running)) {
      toast(t("m.claimBusy"), "warn");
      return;
    }
    autoToggleBusy = true;
    if (!next) {
      autoAbortRequested = true;
      autoClaimScheduler.setEnabled(false);
    }
    try {
      await invoke("set_behavior", { autoClaim: next });
      await refresh();
      render();
      if (state.auto_claim) {
        toast(t("m.autoClaimOn"), "ok", t("m.autoClaimOnDetail"));
        autoClaimScheduler.request();
      } else {
        lastAutoRound = null;
      }
    } catch (e) {
      autoClaimScheduler.setEnabled(!!state?.auto_claim);
      toast(stripErr(e), "err");
    } finally { autoToggleBusy = false; }
  },
};

function startRefreshTicker() {
  if (refreshTicker) return;
  refreshTicker = setInterval(() => {
    if (!uiLocked()) render();
    stopRefreshTickerIfIdle();
  }, 1000);
}
function stopRefreshTickerIfIdle() {
  const cooling = Date.now() < refreshClaim.cooldownUntil;
  if (!refreshClaim.running && !cooling && refreshTicker) {
    clearInterval(refreshTicker); refreshTicker = null; if (!uiLocked()) render();
  }
}

function autoClaimCooldownFor(r) {
  const now = Date.now();
  if (r.code === 1005 && r.nextAt) return r.nextAt;
  if (Number.isFinite(r.code) && r.code >= 1000) return now + 60 * 60 * 1000;
  if (r.code === "interactive") return now + 60 * 60 * 1000;
  return now + AUTO_CLAIM_INTERVAL_MS;
}

async function autoClaimTick(options = {}) {
  const scheduled = !!options.scheduled;
  const attempt = Number(options.attempt) || 0;
  const active = () => scheduled || !!state?.auto_claim;
  const emptyResult = () => ({ claimed: 0, plans: 0, skipped: 0, needsManual: false });
  if (!active() || autoClaimRunning) return emptyResult();
  if (claimActive || claimAllRunning || refreshClaim.running) {
    if (scheduled) logClaimEvent({ scope: "scheduled", attempt, claimed: 0, plans: 0, skipped: 0, needsManual: false, busy: true, cooldown: [], accounts: [], errors: [] });
    return emptyResult();
  }
  const accounts = state.accounts || [];
  // A routine auto-claim round may have cooled an account down minutes before
  // the weekly slot. The scheduled slot gets its own clean attempt window.
  const cooldown = scheduled ? [] : accounts
    .filter((a) => (autoClaimCooldown[a.id] ?? 0) > Date.now())
    .map((a) => ({ account: a.name, until: autoClaimCooldown[a.id] }));
  const ids = accounts
    .map((a) => a.id)
    .filter((id) => scheduled || (autoClaimCooldown[id] ?? 0) <= Date.now());
  if (!ids.length) {
    if (accounts.some((a) => (claimable[a.id]?.plans || []).length > 0)) {
      lastAutoRound = { at: Date.now(), claimed: 0, skipped: 0, cooldownAll: true };
    }
    if (scheduled || cooldown.length) {
      logClaimEvent({ scope: scheduled ? "scheduled" : "auto", attempt, claimed: 0, plans: 0, skipped: 0, needsManual: false, cooldownAll: true, cooldown, accounts: [], errors: [] });
    }
    return emptyResult();
  }
  autoClaimRunning = true; claimActive = true; autoAbortRequested = false;
  const round = createClaimNotificationRound();
  let roundClaimed = 0, roundSkipped = 0, plansSeen = 0, roundNeedsManual = false;
  const roundErrors = [];
  const roundAccounts = [];
  if (!uiLocked()) render();
  try {
    for (const id of ids) {
      if (!active() || autoAbortRequested) break;
      if (!accounts.some((a) => a.id === id)) continue;
      let gotAny = false;
      const detail = { account: accountName(id), outcome: "no_plan", plans: [] };
      roundAccounts.push(detail);
      claimable[id] = { ...(claimable[id] || {}), busy: true };
      try {
        await refreshEligibilityWithBackoff(id, detail);
      } catch (e) {
        claimable[id] = { plans: [], err: String(e), busy: false };
        autoClaimCooldown[id] = Date.now() + AUTO_CLAIM_INTERVAL_MS;
        roundSkipped++;
        detail.outcome = "preview_error";
        detail.error = stripErr(e).slice(0, 300);
        roundErrors.push({ account: accountName(id), stage: "preview", error: detail.error });
        continue;
      }
      const plans = claimable[id]?.plans || [];
      plansSeen += plans.length;
      detail.plans = plans.slice(0, 5).map((p) => String(p.name || p.plan_id || "").trim()).filter(Boolean);
      if (plans.length) detail.outcome = "pending";
      if (!uiLocked()) render();
      let attempts = 0;
      let progressed = true;
      let claimRateRetries = 0;
      while (progressed && attempts < AUTO_CLAIM_PER_ACCOUNT_CAP) {
        if (autoAbortRequested || !active()) break;
        attempts++;
        progressed = false;
        const plan = claimable[id]?.plans?.[0];
        if (!plan) break;
        let r;
        try {
          r = await performClaim(id, plan, true, AUTO_CLAIM_WAIT_MS, (outcome) => round.add(outcome));
        } catch (e) {
          const message = stripErr(e);
          if (isRateLimited(message) && claimRateRetries < RATE_LIMIT_BACKOFF_MS.length) {
            detail.rateLimitRetries = (detail.rateLimitRetries || 0) + 1;
            detail.lastError = message.slice(0, 300);
            await pause(RATE_LIMIT_BACKOFF_MS[claimRateRetries]);
            claimRateRetries += 1;
            progressed = true;
            detail.outcome = "pending";
            continue;
          }
          autoClaimCooldown[id] = Date.now() + AUTO_CLAIM_INTERVAL_MS;
          detail.outcome = "claim_error";
          detail.error = message.slice(0, 300);
          roundErrors.push({ account: accountName(id), stage: "claim", error: detail.error });
          break;
        }
        if (!r) {
          autoClaimCooldown[id] = Date.now() + AUTO_CLAIM_INTERVAL_MS;
          detail.outcome = "claim_timeout";
          detail.error = "timeout";
          roundErrors.push({ account: accountName(id), stage: "claim", error: "timeout" });
          break;
        }
        if (r.ok === false) {
          const message = String(r.message ?? "");
          if ((r.code === 429 || isRateLimited(message)) && claimRateRetries < RATE_LIMIT_BACKOFF_MS.length) {
            detail.rateLimitRetries = (detail.rateLimitRetries || 0) + 1;
            detail.lastError = message.slice(0, 300);
            await pause(RATE_LIMIT_BACKOFF_MS[claimRateRetries]);
            claimRateRetries += 1;
            progressed = true;
            detail.outcome = "pending";
            continue;
          }
          if (r.code === "interactive") roundNeedsManual = true;
          autoClaimCooldown[id] = autoClaimCooldownFor(r);
          detail.outcome = r.code === "interactive" ? "manual_required" : "claim_failed";
          detail.code = r.code ?? null;
          detail.message = message.slice(0, 300);
          roundErrors.push({ account: accountName(id), stage: "claim", code: r.code ?? null, message: detail.message });
          break;
        }
        gotAny = true; roundClaimed++;
        detail.outcome = "claimed";
        detail.claimed = [...(detail.claimed || []), String(plan.name || plan.plan_id || "").trim()].filter(Boolean);
        await awaitClaimPreviewFresh(id);
        if (!uiLocked()) render();
        progressed = true;
        await new Promise((res) => setTimeout(res, 1200));
      }
      if (detail.outcome === "pending") detail.outcome = autoAbortRequested ? "aborted" : "not_claimed";
      if (!gotAny && (claimable[id]?.plans || []).length) roundSkipped++;
      await new Promise((res) => setTimeout(res, AUTO_CLAIM_ACCT_GAP_MS));
    }
  } finally {
    round.flush();
    autoClaimRunning = false; claimActive = false;
    if (state?.auto_claim || scheduled) lastAutoRound = { at: Date.now(), claimed: roundClaimed, skipped: roundSkipped, scheduled };
    if (!uiLocked()) render();
    logClaimEvent({
      scope: scheduled ? "scheduled" : "auto",
      attempt,
      claimed: roundClaimed,
      plans: plansSeen,
      skipped: roundSkipped,
      needsManual: roundNeedsManual,
      cooldown,
      accounts: roundAccounts,
      errors: roundErrors,
    });
  }
  return { claimed: roundClaimed, plans: plansSeen, skipped: roundSkipped, needsManual: roundNeedsManual };
}

let scheduledFinalWarnSlot = null;
async function scheduledClaimRound(attempt = 0, ctx = {}) {
  if (attempt === 0) toast(t("m.schedClaimStart"), "ok", t("m.schedClaimStartDetail"));
  const result = await autoClaimTick({ scheduled: true, attempt });
  const manual = result?.needsManual === true
    || (result?.needsManual === undefined && Number(result?.plans) > 0);
  if (Number(result?.claimed) > 0) toast(t("m.schedClaimDone", { n: result.claimed }), "ok");
  else if (manual) toast(t("m.schedClaimManual"), "warn");
  else if (ctx?.finalAttempt && scheduledFinalWarnSlot !== ctx?.slot) {
    scheduledFinalWarnSlot = ctx?.slot;
    toast(t("m.schedClaimNoResult"), "warn");
  }
  return result;
}

const scheduledClaimScheduler = createScheduledClaim({
  runRound: scheduledClaimRound,
  isBusy: () => busy || autoToggleBusy || claimActive || claimAllRunning || refreshClaim.running || autoClaimRunning,
  onError: (e) => toast(stripErr(e), "err"),
});

function configureScheduledClaim() {
  scheduledClaimScheduler.configure({
    enabled: !!state?.scheduled_claim_enabled,
    weekday: state?.scheduled_claim_weekday ?? 5,
    time: state?.scheduled_claim_time || "21:00",
  });
}

const autoClaimScheduler = createAutoClaimScheduler({
  runRound: autoClaimTick,
  isBusy: () => busy || autoToggleBusy || claimActive || claimAllRunning || refreshClaim.running || autoClaimRunning,
  intervalMs: AUTO_CLAIM_INTERVAL_MS,
  onError: (e) => toast(stripErr(e), "err"),
});


// ── 额度条（未知额度显示中性空条 "--"，不再冒充满额）────────────────
function quotaMeterHtml(pct) {
  const used = pct == null ? null : Math.min(100, Math.max(0, pct));
  const cls = used != null && used >= 90 ? " danger" : used != null && used >= 70 ? " warn" : "";
  const rem = used == null ? null : 100 - used;
  const txt = rem == null ? "--" : rem.toFixed(0) + "%";
  return `<div class="q-meter${cls}"><span class="q-meter-pct">${txt}</span><div class="qbar"><div class="qbar-fill" style="width:${rem == null ? 0 : rem}%"></div></div></div>`;
}

function itemKind(it) {
  if (it.kind) return it.kind;
  if (it.name.includes("提示次数")) return "prompt_count";
  if (it.name.includes("使用时长")) return "duration";
  return "raw";
}
function windowLabel(it) {
  if (it.window) {
    if (it.window.startsWith("hours:")) return t("q.win.hours", { n: it.window.slice(6) });
    return has(`q.win.${it.window}`) ? t(`q.win.${it.window}`) : it.window;
  }
  const m = it.name.match(/[（(]每\s*([^）)]+)[）)]/);
  if (m) return "每" + m[1].replace(/^每/, "");
  if (itemKind(it) === "duration") return t("q.monthlyShort");
  if (itemKind(it) === "prompt_count") return t("q.countShort");
  return it.name;
}
function resetLabel(it) {
  if (it.reset) return t("q.resets", { time: it.reset });
  return it.period_end || "";
}

function winRowHtml(it, cls = "") {
  return `
  <div class="q-win${cls}">
    <span class="q-win-label" title="${esc(windowLabel(it))}">${esc(windowLabel(it))}</span>
    ${quotaMeterHtml(it.percent_used)}
    <span class="q-win-reset" title="${esc(resetLabel(it))}">${it.reset || it.period_end ? esc(resetLabel(it)) : ""}</span>
  </div>`;
}

function fmtTokens(n) {
  if (n == null) return "";
  if (lang() === "zh") {
    if (n >= 1e8) return (n / 1e8).toFixed(n % 1e8 === 0 ? 0 : 1) + "亿";
    if (n >= 1e6) return (n / 1e6).toFixed(n % 1e6 === 0 ? 0 : 1) + "M";
    if (n >= 1e3) return Math.round(n / 1e3) + "K";
    return String(Math.round(n));
  }
  if (n >= 1e9) return (n / 1e9).toFixed(n % 1e9 === 0 ? 0 : 1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(n % 1e6 === 0 ? 0 : 1) + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "K";
  return String(Math.round(n));
}
function balRowHtml(it) {
  const rem = it.total != null && it.remaining != null ? `${fmtTokens(it.remaining)}/${fmtTokens(it.total)}` : "";
  // Keep the full model name (e.g. GLM-5.4) — stripping "GLM-" made the row
  // read like a bare "5.4" with no context.
  const label = it.name;
  return `
  <div class="q-win mini">
    <span class="q-win-label" title="${esc(it.name)}">${esc(label)}</span>
    ${quotaMeterHtml(it.percent_used)}
    <span class="q-win-reset">${esc(rem)}</span>
  </div>`;
}

// P1-07：套餐徽章按展示名去重，不截断有效套餐信息
function tierChipHtml(tier, code) {
  const c = String(code || "").toLowerCase();
  const s = String(tier || "").toLowerCase();
  let label, cls;
  if (c === "max" || (!c && s.includes("max"))) { label = "Max"; cls = "max"; }
  else if (c === "pro" || (!c && s.includes("pro"))) { label = "Pro"; cls = "pro"; }
  else if (c === "lite" || (!c && s.includes("lite"))) { label = "Lite"; cls = "lite"; }
  else if (c === "start") { label = "Start"; cls = "trial"; }
  else if (c === "trial" || (!c && (s.includes("trial") || String(tier || "").includes("体验")))) { label = t("q.trial"); cls = "trial"; }
  else { label = tier; cls = "other"; }
  return { label, cls, html: `<span class="tier-b ${cls}">${esc(label)}</span>` };
}
function tierBadgeFor(id) {
  const q = acctQuota[id];
  if (!q?.data) return "";
  const plans = q.data.plans || [];
  const pairs = plans.map((p) => [p.tier, p.tier_code]);
  const list = pairs.length ? pairs : q.data.plan_tier ? [[q.data.plan_tier, null]] : [];
  if (!list.length) return `<span class="tier-b free">Free</span>`;
  const seen = new Set();
  const chips = [];
  for (const [tier, code] of list) {
    const chip = tierChipHtml(tier, code);
    if (seen.has(chip.label)) continue;
    seen.add(chip.label);
    chips.push(chip.html);
  }
  return chips.join("");
}

function grantLabel(plan) {
  const items = plan.grant_items || [];
  if (items.length) {
    const g = items[0];
    return t("q.grant", {
      name: g.name,
      amount: fmtTokens(g.units),
      period: t(`q.period.${g.period}`, {}) === `q.period.${g.period}` ? g.period : t(`q.period.${g.period}`, {}),
    });
  }
  return (plan.grants || [])[0] || "";
}
function claimStripHtml(id) {
  const c = claimable[id];
  const plan = c?.plans?.[0];
  const failure = claimFailures[id] || c?.err;
  const disabled = claimAllRunning || refreshClaim.running || claimActive || autoClaimRunning || c?.busy;
  // Preview/eligibility errors get the localized "preview failed" wording;
  // claim failures keep their own message so the retry button reads correctly.
  const shortFailure = failure && failure.length > 65 ? failure.slice(0, 65) + "…" : failure;
  const error = failure ? `<div class="claim-strip claim-error" title="${esc(failure)}">
    <span class="claim-name">${esc(claimFailures[id] ? failure : t("q.claimPreviewFailed", { err: shortFailure }))}</span>
    <button class="btn-claim" click="actions.${claimFailures[id] && plan ? "claim" : "refreshClaim"}('${id}')" ${disabled ? "disabled" : ""}>${t("btn.retry")}</button>
  </div>` : "";
  if (!plan) return error;
  const grants = grantLabel(plan);
  const label = plan.name || plan.plan_id;
  return error + `
  <div class="claim-strip" title="${esc(plan.description || label)}">
    <span class="claim-name">${esc(label)}</span>
    ${grants ? `<span class="claim-grants">${esc(grants)}</span>` : ""}
    <button class="btn-claim" click="actions.claim('${id}')" ${disabled ? "disabled" : ""}>${t("btn.claim")}</button>
  </div>`;
}

function slotRowsHtml(items, tierCode) {
  const list = (items || []).filter((it) => !(
    tierCode === "lite" && itemKind(it) === "duration" && it.window === "monthly"
  ));
  const isWin = (it) => itemKind(it) !== "raw";
  const wins = list.filter(isWin);
  const best = new Map();
  for (const it of list) {
    if (isWin(it)) continue;
    const cur = best.get(it.name);
    if (!cur || (it.total || 0) > (cur.total || 0)) best.set(it.name, it);
  }
  const pools = [...best.values()].sort((a, b) => (b.total || 0) - (a.total || 0));
  return [
    ...wins.map((it) => winRowHtml(it, " mini")),
    ...pools.map(balRowHtml),
  ].join("");
}

function expireInfo(s) {
  if (!s) return null;
  const hasTime = s.length >= 16;
  const ms = new Date(hasTime ? s.replace(" ", "T") : s + "T23:59:59") - Date.now();
  if (isNaN(ms)) return { text: s, soon: false, warn: false };
  const soon = ms <= 5 * 86400000;
  const warn = ms <= 7 * 86400000;
  return { text: soon && hasTime ? s : s.slice(0, 10), soon, warn };
}

function planGroupHtml(p) {
  const label = p.tier_code === "other" && !p.pid ? t("q.other") : (p.name || p.tier || "");
  const exp = expireInfo(p.expire);
  return `
  <div class="plan-grp">
    <div class="pg-head">
      ${p.tier ? tierChipHtml(p.tier, p.tier_code).html : ""}
      <span class="pg-name" title="${esc(label)}">${esc(label)}</span>
      ${exp ? `<span class="pg-exp${exp.warn ? " warn-line" : ""}" title="${esc(t("q.validUntil", { date: exp.text }))}">${esc(t("q.validUntilShort", { date: exp.text }))}</span>` : ""}
    </div>
    ${slotRowsHtml(p.items, p.tier_code)}
    ${(p.pending_grants || []).map((g) => `<div class="pg-pending"><span>${esc(g.name)} · ${esc(fmtTokens(g.units))} ${esc(g.unit)}</span><span>${esc(t("q.pendingGrant", { time: g.effective_at }))}</span></div>`).join("")}
    ${!(p.items || []).length && !(p.pending_grants || []).length ? `<span class="aq-loading">${t("q.awaitingBalance")}</span>` : ""}
  </div>`;
}

// ── 网关状态（P1-08 状态色统一：绿=可用，橙=冷却/耗尽，红=失效，灰=停用）────
const GW_STATUS_KEY = { active: "gw.status.active", cooling: "gw.status.cooling", exhausted: "gw.status.exhausted", invalid: "gw.status.invalid", disabled: "gw.status.disabled" };
const GW_STATUS_DOT = { active: "run", cooling: "warn", exhausted: "warn", invalid: "err", disabled: "dim" };

function gwStatusMeta(acc) {
  const cls = GW_STATUS_DOT[acc.status] || "dim";
  const cooling = acc.cooling_until > 0 && acc.status === "cooling"
    ? ` · ${t("gw.coolingLeft", { s: Math.max(1, Math.ceil((acc.cooling_until - Date.now()) / 1000)) })}`
    : "";
  const err = acc.last_error && acc.status !== "active"
    ? ` · <span class="gw-err selectable" title="${esc(acc.last_error)}">${esc(acc.last_error.slice(0, 34))}${acc.last_error.length > 34 ? "…" : ""}</span>`
    : "";
  return `<span class="status-dot ${cls}"></span><span>${esc(t(GW_STATUS_KEY[acc.status] || "gw.status.active"))}${esc(cooling)}</span>${err}`;
}

function gwSlotHtml(acc, enabled) {
  if (!enabled || !acc) return "";
  return `<div class="row-gw-line">
    ${gwStatusMeta(acc)}
    <span class="gw-sep">·</span>
    <span>${t("gw.remaining", { n: fmtNum(acc.remaining || 0) })}</span>
    <span class="gw-sep">·</span>
    <span>${t("gw.inflight", { n: acc.inflight })}</span>
    <span class="gw-sep">·</span>
    <span>${t("gw.okfail", { ok: acc.use_count, fail: acc.fail_count })}</span>
  </div>`;
}

// ── 账号卡片区（P1-04 两级信息 + P1-06 过滤排序）────────────────────────────

const ACCT_TIER_FILTERS = ["Free", "Start", "Lite", "Pro", "Max"];

function gwById() {
  const map = {};
  (gw?.accounts || []).forEach((r) => { map[r.id] = r; });
  return map;
}

function acctStateOf(a, gwacc) {
  // 口径：网关运行时以真实调度状态为准；否则按账号健康标签
  // （未运行时 status_view 仍会返回持久化池快照，未调度过的账号默认 active，
  //   不能当作真实调度状态）
  if (gw?.running && gwacc) return gwacc.status;
  if (a.jwt_expired) return "invalid";
  if (a.has_user_info === false) return "invalid";
  if (!a.has_config) return "issues";
  return "usable";
}

const ACCT_STATE_KEY = { usable: "acct.state.usable", cooling: "acct.state.cooling", exhausted: "acct.state.exhausted", invalid: "acct.state.invalid", disabled: "acct.state.disabled", issues: "acct.state.issues" };
const ACCT_STATE_DOT = { usable: "run", cooling: "warn", exhausted: "warn", invalid: "err", disabled: "dim", issues: "warn" };

function primaryQuotaSummary(id, gwacc, enabled) {
  // 主额度摘要：网关开启且有数据 → 网关剩余；额度加载后 → 主套餐剩余百分比；
  // 都没有 → 不显示（未知不冒充可用）
  if (enabled && gwacc && gwacc.quota_at > 0) {
    return `<span class="pq-item" title="${t("gw.remaining", { n: fmtNum(gwacc.remaining || 0) })}">${t("gw.remaining", { n: fmtNum(gwacc.remaining || 0) })}</span>`;
  }
  const q = acctQuota[id];
  if (q?.data) {
    const plans = q.data.plans || [];
    const items = plans.length ? (plans[0].items || []) : (q.data.items || []);
    const win = items.find((it) => itemKind(it) !== "raw") || items[0];
    if (win && win.percent_used != null) {
      return `<span class="pq-item">${esc(windowLabel(win))} ${(100 - Math.min(100, Math.max(0, win.percent_used))).toFixed(0)}%</span>`;
    }
  }
  return "";
}

function matchesFilter(a, gwacc, filter) {
  if (filter === "all") return true;
  if (filter.startsWith("tier:")) {
    const tier = filter.slice(5).toLowerCase();
    const q = acctQuota[a.id];
    const tiers = (q?.data?.plans || []).map((p) => String(p.tier_code || p.tier || "").toLowerCase());
    const pt = String(q?.data?.plan_tier || "").toLowerCase();
    return tiers.some((x) => x.includes(tier)) || (tiers.length === 0 && pt.includes(tier));
  }
  const st = acctStateOf(a, gwacc);
  switch (filter) {
    case "usable": return st === "usable" || st === "active";
    case "cooling": return st === "cooling";
    case "exhausted": return st === "exhausted";
    case "error": return st === "invalid" || st === "disabled";
    case "expiring": {
      const q = acctQuota[a.id];
      const exp = expireInfo(q?.data?.plan_expire);
      return !!(exp && (exp.warn || exp.soon));
    }
    default: return true;
  }
}

function sortAccounts(list, gwmap) {
  const arr = [...list];
  const rank = { active: 0, usable: 0, cooling: 1, exhausted: 2, invalid: 3, disabled: 4, issues: 3 };
  const rem = (id) => {
    const g = gwmap[id];
    if (g && g.quota_at > 0) return g.remaining ?? 0;
    return null; // 未知
  };
  const lastUsed = (id) => gwmap[id]?.last_used_at || 0;
  const expireMs = (a) => {
    const q = acctQuota[a.id];
    const exp = expireInfo(q?.data?.plan_expire);
    if (!exp) return Infinity;
    const ms = new Date(exp.text.replace(" ", "T").length >= 16 ? exp.text.replace(" ", "T") : exp.text + "T23:59:59") - Date.now();
    return isNaN(ms) ? Infinity : ms;
  };
  switch (uiState.sort) {
    case "recent":
      arr.sort((a, b) => lastUsed(b.id) - lastUsed(a.id));
      break;
    case "richDesc":
      arr.sort((a, b) => (rem(b.id) ?? -1) - (rem(a.id) ?? -1));
      break;
    case "richAsc":
      arr.sort((a, b) => (rem(a.id) ?? Infinity) - (rem(b.id) ?? Infinity));
      break;
    case "expiry":
      arr.sort((a, b) => expireMs(a) - expireMs(b));
      break;
    case "gwHealth":
      arr.sort((a, b) => (rank[acctStateOf(a, gwmap[a.id])] ?? 9) - (rank[acctStateOf(b, gwmap[b.id])] ?? 9));
      break;
    case "name":
      arr.sort((a, b) => a.name.localeCompare(b.name, localeTag()));
      break;
  }
  return arr;
}

function visibleAccounts() {
  const gwmap = gwById();
  const kw = uiState.search.trim().toLowerCase();
  return sortAccounts(
    (state?.accounts || []).filter((a) => {
      if (!matchesFilter(a, gwmap[a.id], uiState.filter)) return false;
      if (!kw) return true;
      const hay = [a.name, a.identity?.username, a.identity?.email].filter(Boolean).join("\n").toLowerCase();
      return hay.includes(kw);
    }),
    gwmap
  );
}

function acctQuotaSlot(id) {
  const strip = claimStripHtml(id);
  const q = acctQuota[id];
  let inner = "";
  if (q?.busy) {
    inner = `<span class="aq-loading">${t("q.loading")}</span>`;
  } else if (q?.err) {
    const msg = q.err.length > 46 ? q.err.slice(0, 46) + "…" : q.err;
    inner = `<span class="aq-err selectable" title="${esc(q.err)}">${esc(msg)}</span>`;
  } else if (q?.data) {
    const plans = q.data.plans || [];
    if (plans.length) {
      // 展开区始终显示套餐头（套餐名/等级/有效期）+ 完整额度条；
      // 单套餐账号此前只渲染一行 mini 条，容易被误以为“额度区很小”。
      inner = plans.map(planGroupHtml).join("");
    } else {
      const items = q.data.items || [];
      inner = slotRowsHtml(items, null);
    }
    if (!inner) inner = `<span class="aq-loading">${t("q.noActivePlan")}</span>`;
  }
  if (!strip && !inner) return `<div class="row-quota-slot"></div>`;
  return `<div class="row-quota-slot">${strip}${inner}</div>`;
}

function gwDetailGrid(id, acc, enabled) {
  if (!enabled || !acc) return "";
  // label 用不带数字的短词（{n} 留空 trim），数值统一放 <b>，避免重复
  const label = (k) => t(k, { n: "" }).trim();
  const cell = (label, val, cls = "") => `<div class="cell${cls}">${esc(label)}<b>${val}</b></div>`;
  return `<div class="gw-detail-grid">
    ${cell(label("gw.okN"), acc.use_count, "ok")}
    ${cell(label("gw.failN"), acc.fail_count, acc.fail_count > 0 ? "err" : "")}
    ${cell(label("gw.inflightN"), acc.inflight)}
    ${cell(t("gw.remaining", { n: "" }).trim(), acc.quota_at > 0 ? fmtNum(acc.remaining) : t("q.unknown"))}
    ${acc.last_error && acc.status !== "active" ? `<div class="cell err selectable" title="${esc(acc.last_error)}">${t("acct.state.issues")}<b>${esc(acc.last_error.slice(0, 24))}</b></div>` : ""}
  </div>`;
}

function acctRowHtml(a, gwmap, isActive) {
  const gwacc = gwmap[a.id];
  const expanded = uiState.expanded.has(a.id);
  const st = acctStateOf(a, gwacc);
  const stDot = ACCT_STATE_DOT[st] || "dim";
  const ident = [a.identity?.username, a.identity?.email].filter(Boolean).join(" · ");
  const q = acctQuota[a.id];
  let meta = "";
  if (!a.has_config) meta += `<span class="no-cfg">${t("q.noCfg")}</span>`;
  const exp = expireInfo(q?.data?.plan_expire);
  if (exp) {
    meta += `${meta ? " · " : ""}<span class="${exp.warn ? "warn-line" : ""}">${esc(t("q.validUntil", { date: exp.text }))}</span>`;
  }
  if (ident) meta += `${meta ? " · " : ""}<span class="selectable" title="${esc(ident)}">${esc(ident)}</span>`;

  if (renaming === a.id) {
    return `
    <div class="row${isActive ? " active" : ""}" data-id="${a.id}">
      <div class="row-top">
        <div class="row-main">
          <input class="rename-input" value="${esc(a.name)}" maxlength="40"
            keydown="onRenameKey(event,'${a.id}')" blur="actions.deferCancelRename('${a.id}')">
          <div class="row-meta">${t("btn.renameMeta")}</div>
        </div>
        <div class="row-actions">
          <button class="btn-ghost" style="padding:4px 10px" click="actions.doRename('${a.id}')">${t("common.save")}</button>
          <button class="btn-ghost" style="padding:4px 10px" click="actions.cancelRename()">${t("common.cancel")}</button>
        </div>
      </div>
    </div>`;
  }

  const pq = primaryQuotaSummary(a.id, gwacc, !!state.gateway_enabled);
  return `
  <div class="row${isActive ? " active" : ""}${expanded ? " expanded" : ""}" data-id="${a.id}">
    <div class="row-top">
      <div class="row-main">
        <div class="row-name"><span class="row-name-text" title="${esc(a.name)}">${esc(a.name)}</span>${tierBadgeFor(a.id)}${a.has_user_info === false ? `<span class="tag-relogin" title="${esc(t("btn.reloginTitle"))}">${t("btn.relogin")}</span>` : ""}${a.jwt_expired ? `<span class="tag-relogin" title="${esc(t("btn.jwtExpiredTitle"))}">${t("btn.jwtExpired")}</span>` : ""}</div>
        <div class="row-meta"><span class="status-dot ${stDot}" title="${esc(t(ACCT_STATE_KEY[st] || "acct.state.usable"))}"></span><span class="row-state">${esc(t(ACCT_STATE_KEY[st] || "acct.state.usable"))}</span>${meta || pq ? `<span class="meta-dot">·</span><span class="row-meta-text">${meta}${meta && pq ? `<span class="meta-dot">·</span>` : ""}${pq}</span>` : ""}</div>
      </div>
      <div class="row-actions">
        <button class="icon-btn chev-btn" title="${expanded ? t("acct.collapse") : t("acct.expand")}"
          aria-label="${expanded ? t("acct.collapse") : t("acct.expand")}" aria-expanded="${expanded}"
          click="actions.toggleExpand('${a.id}')">${ic("chev", 15)}</button>
        <button class="btn-more" id="more-${esc(a.id)}" title="${t("acct.more")}" aria-label="${t("acct.more")}"
          aria-haspopup="menu" click="actions.openAcctMenu('${a.id}','more-${esc(a.id)}')">⋯</button>
        <button class="btn-switch" click="actions.askSwitch('${a.id}')" ${isActive ? "disabled" : ""}>
          ${isActive ? t("btn.selected") : t("btn.switch")}
        </button>
      </div>
    </div>
    ${expanded ? `
    <div class="row-detail">
      ${acctQuotaSlot(a.id)}
      ${gwSlotHtml(gwacc, !!state.gateway_enabled)}
      ${gwDetailGrid(a.id, gwacc, !!state.gateway_enabled)}
    </div>` : ""}
  </div>`;
}

// ── 概览条（P1-03）──────────────────────────────────────────────────────────

function overviewHtml() {
  const s = state;
  const gwmap = gwById();
  const counts = { usable: 0, cooling: 0, bad: 0 };
  for (const a of s.accounts) {
    const st = acctStateOf(a, gwmap[a.id]);
    if (st === "usable" || st === "active") counts.usable++;
    else if (st === "cooling") counts.cooling++;
    else counts.bad++;
  }
  const ov = (num, label, cls = "") =>
    `<div class="ov-item ${cls}" role="group" aria-label="${esc(label)}">
       <span class="ov-num">${num}</span>
       <span class="ov-label">${esc(label)}</span>
     </div>`;
  return `<div class="ov-strip" aria-label="${t("ov.title")}">
    ${ov(s.accounts.length, t("ov.total"))}
    ${ov(counts.usable, t("ov.available"), "ok")}
    ${ov(counts.cooling, t("ov.cooling"), counts.cooling ? "warn" : "")}
    ${ov(counts.bad, t("ov.bad"), counts.bad ? "err" : "")}
  </div>`;
}

// ── 网关监控面板（P1-09 / 6.1-6.5）──────────────────────────────────────────

function gwModels() {
  return (gw?.models) || ["GLM-5.4", "GLM-5.3-Flash", "GLM-5.3"];
}

function fmtUptime(secs) {
  if (!secs || secs <= 0) return "-";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return t("gw.uptimeFmt", { d, h, m });
}

function gwPanelHtml(s) {
  const running = !!gw?.running;
  const open = uiState.gwOpen;
  const head = `
  <div class="gw-panel-head" role="button" tabindex="0" aria-expanded="${open}" aria-label="${t("gw.togglePanel")}"
    click="actions.toggleGwPanel()" keydown="onGwPanelKey(event)">
    <span class="status-dot ${running ? "run" : s.gateway_enabled ? "warn" : "off"}"></span>
    <h2>${t("gw.panelTitle")}</h2>
    <span class="ov-num sm">${esc(!s.gateway_enabled ? t("ov.gwDisabled") : running ? t("ov.gwOn", { port: gw.port }) : t("ov.gwOff"))}</span>
    <button class="gw-head-toggle" role="switch" aria-checked="${s.gateway_enabled}" aria-label="${t("gw.pillLabel")}"
      title="${t("gw.pillToggleTitle")}" click="actions.toggleGatewayMain()">
      <span class="toggle${s.gateway_enabled ? " on" : ""}" aria-hidden="true"><span class="knob"></span></span>
    </button>
    ${running ? `<button class="icon-btn" title="${t("gw.copyTip")}" aria-label="${t("gw.copyTip")}"
      click="actions.copyGwEndpoint('http://127.0.0.1:${gw.port}')">${ic("copy", 15)}</button>` : ""}
    <span class="chev${open ? " open" : ""}">${ic("chev", 15)}</span>
  </div>`;
  if (!open) return `<section class="gw-panel">${head}</section>`;
  if (!running) {
    return `<section class="gw-panel">${head}
      <div class="gw-panel-body"><div class="gw-reqs"><div class="r-title">${t("gw.off")}</div></div></div>
    </section>`;
  }
  const reqs = (gw?.recent_requests || []).filter((r) => r.event !== "try");
  const reqRows = reqs.length ? reqs.slice(0, 12).map((r) => {
    const evCls = r.event === "ok" ? "ev-ok" : r.event === "fail" || r.event === "pass" ? "ev-fail" : "ev-try";
    const evLabel = r.event === "ok" ? "OK" : r.event === "fail" ? "FAIL" : r.event === "pass" ? "PASS" : esc(r.event || "");
    const acct = r.account ? accountName(r.account) : "";
    const dur = r.t_total != null ? `${r.t_total}ms` : r.t_first != null ? `first ${r.t_first}ms` : "";
    return `<div class="gw-req-row">
      <span class="${evCls}">${evLabel}</span>
      <span class="req-model" title="${esc(r.endpoint || "")} ${esc(r.model || "")}">${esc(r.model || r.endpoint || "")}</span>
      <span title="${esc(acct)}">${esc(acct.slice(0, 16))}${acct.length > 16 ? "…" : ""}</span>
      ${r.status ? `<span>${r.status}</span>` : ""}
      <span class="req-rest">${esc(r.ts || "")}${dur ? ` · ${dur}` : ""}</span>
    </div>`;
  }).join("") : `<div class="gw-req-row"><span class="ev-try">${t("gw.noRecent")}</span></div>`;

  const keyLine = s.gateway_key_set ? t("gw.keyMasked") : t("gw.keyEmpty");
  const cfg = [
    `# ${t("gw.cfgTitle")}`,
    `${t("gw.baseUrl")} (Anthropic): http://127.0.0.1:${gw.port}`,
    `${t("gw.baseUrl")} (OpenAI): http://127.0.0.1:${gw.port}/v1`,
    `${t("gw.apiKeyLabel")}: ${keyLine}`,
    `${t("gw.models")}: ${gwModels().join(", ")}`,
  ].join("\n");

  return `<section class="gw-panel">${head}
  <div class="gw-panel-body">
    <div class="gw-metrics">
      <span class="m"><b>${esc(t("ov.gwOn", { port: gw.port }))}</b></span>
      <span class="m">${t("gw.uptime", { t: fmtUptime(gw?.uptime_secs) })}</span>
      <span class="m">${t("gw.pool", { n: (gw?.accounts || []).length })}</span>
      <span class="m ok">${t("gw.schedulable", { n: gw?.schedulable ?? 0 })}</span>
      <span class="m ${gw?.cooling ? "warn" : ""}">${t("gw.coolingN", { n: gw?.cooling ?? 0 })}</span>
      <span class="m ${gw?.exhausted ? "err" : ""}">${t("gw.exhaustedN", { n: gw?.exhausted ?? 0 })}</span>
      <span class="m">${t("gw.inflightN", { n: gw?.inflight ?? 0 })}</span>
      <span class="m ok">${t("gw.okN", { n: (gw?.accounts || []).reduce((s2, a) => s2 + (a.use_count || 0), 0) })}</span>
      <span class="m err">${t("gw.failN", { n: (gw?.accounts || []).reduce((s2, a) => s2 + (a.fail_count || 0), 0) })}</span>
    </div>
    <div class="gw-reqs">
      <div class="r-title">${t("gw.recentTitle")}</div>
      ${reqRows}
    </div>
    <div class="gw-cfg">
      <div class="r-title">${t("gw.cfgTitle")}
        <button class="cfg-copy" click="actions.copyGwConfig()">${t("gw.cfgCopy")}</button>
      </div>
      <pre class="selectable">${esc(cfg)}</pre>
      <div class="local-note">${t("gw.localOnly")}</div>
    </div>
  </div>
</section>`;
}

// ── 滚动与焦点保持（P1-10）──────────────────────────────────────────────────

function captureScroll() {
  const scroller = $app.querySelector(".main-scroll");
  if (!scroller || scroller.scrollTop === 0) return null;
  const top = scroller.getBoundingClientRect().top;
  for (const row of scroller.querySelectorAll(".row[data-id]")) {
    if (row.getBoundingClientRect().bottom > top) {
      return { id: row.dataset.id, offset: row.getBoundingClientRect().top - top, scrollTop: scroller.scrollTop };
    }
  }
  return null;
}
function restoreScroll(cap) {
  if (!cap) return;
  const scroller = $app.querySelector(".main-scroll");
  if (!scroller) return;
  const row = scroller.querySelector(`.row[data-id="${CSS.escape(cap.id)}"]`);
  if (row) {
    const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop = delta - cap.offset;
  } else {
    scroller.scrollTop = cap.scrollTop;
  }
}

function updateBanner() {
  if (!updateOffer?.available || updateDismissed) return "";
  const label = updateOffer.prerelease ? t("u.foundPre", { ver: updateOffer.latest }) : t("u.found", { ver: updateOffer.latest });
  const btn = updateOffer.installable ? t("u.install") : t("u.openPage");
  return `<div class="update-banner" role="status">
    <span class="banner-text">${esc(updateDetail || label)}</span>
    <button class="btn-primary" data-update-act click="actions.installUpdate()" ${updateBusy ? "disabled" : ""}>${esc(btn)}</button>
    <button class="btn-ghost" click="actions.dismissUpdate()">${esc(t("u.later"))}</button>
  </div>`;
}


function renderPreserveFocus(focusSel) {
  render();
  const el = document.querySelector(focusSel);
  if (el) {
    el.focus();
    const len = el.value?.length ?? 0;
    try { el.setSelectionRange(len, len); } catch { /* 非文本输入忽略 */ }
  }
}

// ── 主渲染 ──────────────────────────────────────────────────────────────────

function render() {
  const scrollCap = captureScroll();
  if (!state) {
    $app.innerHTML = `<div class="loading">${t("q.loading")}</div>`;
    return;
  }
  const s = state;
  const gwmap = gwById();
  const active = s.accounts.find((a) => a.is_active) || null;
  const unsaved = s.live_logged_in && !active;

  const dotCls = s.zcode_running ? "run" : s.live_logged_in ? "" : "off";
  const statusText = s.zcode_running
    ? t("m.status.running")
    : s.live_logged_in
      ? unsaved ? t("m.status.unsaved") : t("m.status.safe")
      : t("m.status.loggedOut");

  const rows = visibleAccounts().map((a) => acctRowHtml(a, gwmap, a.is_active)).join("");

  const filtered = uiState.search.trim() || uiState.filter !== "all";
  const listHtml = s.accounts.length === 0
    ? `<div class="empty">
         ${t("m.emptyTitle")}<br>
         ${t("m.emptyBody")}
       </div>`
    : rows || `<div class="empty"><div class="glyph">${ic("empty", 30)}</div>${t("acct.noMatch")}</div>`;

  const claimableCount = s.accounts.filter((a) => (claimable[a.id]?.plans || []).length > 0).length;
  const accountIssues = (s.account_issues || []).map((issue) =>
    `<li>${esc(issue.file)} — ${esc(issue.error)}</li>`
  ).join("");

  const filterOpts = [
    ["all", t("acct.filter.all")],
    ["usable", t("acct.filter.usable")],
    ["cooling", t("acct.filter.cooling")],
    ["exhausted", t("acct.filter.exhausted")],
    ["error", t("acct.filter.error")],
    ["expiring", t("acct.filter.expiring")],
    ...ACCT_TIER_FILTERS.map((tier) => [`tier:${tier.toLowerCase()}`, t("acct.filter.tierOpt", { tier })]),
  ].map(([v, label]) => `<option value="${v}" ${uiState.filter === v ? "selected" : ""}>${esc(label)}</option>`).join("");

  const sortOpts = [
    ["recent", t("acct.sort.recent")],
    ["richDesc", t("acct.sort.richDesc")],
    ["richAsc", t("acct.sort.richAsc")],
    ["expiry", t("acct.sort.expiry")],
    ["gwHealth", t("acct.sort.gwHealth")],
    ["name", t("acct.sort.name")],
  ].map(([v, label]) => `<option value="${v}" ${uiState.sort === v ? "selected" : ""}>${esc(label)}</option>`).join("");

  const countText = s.accounts.length === 1
    ? t("m.signedInOne", { count: s.accounts.length })
    : t("m.signedInOther", { count: s.accounts.length });
  $app.innerHTML = `
    <header class="topbar" data-tauri-drag-region>
      <div class="wordmark"><span class="wm-long">Z·SWITCH Community</span><span class="wm-short">Z·SWITCH</span>${appVer ? ` <span class="ver">v${esc(appVer)}</span>` : ""}</div>
      <div class="top-status${unsaved ? " unsaved" : ""}${dotCls === "off" ? " off" : ""}">
        <span class="status-dot ${dotCls}"></span>
        <span class="status-text">${esc(statusText)}</span>
      </div>
      <span class="acct-count">${esc(countText)}</span>
      <button class="btn-ghost tb-gear topbar-gear has-ic" click="actions.openSettings()"
        aria-label="${t("common.settings")}" title="${t("common.settings")}">${ic("sliders", 16)}</button>
    </header>
    <div class="main-scroll">
    ${updateBanner()}

    <section class="toolbar">
      <div class="tb-group">
        <button class="btn-primary has-ic${unsaved ? " attention" : ""}" click="actions.capture()" ${!s.live_logged_in || active ? "disabled" : ""}
          title="${active ? esc(t("m.saveLoginDisabledTitle", { name: active.name })) : ""}">
          ${ic("capture", 16)} ${t("btn.saveLogin")}
        </button>
        <button class="btn-ghost has-ic" click="actions.addAccount()" title="${t("btn.addAccountTitle")}">${ic("userPlus", 16)} ${t("btn.addAccount")}</button>
        ${s.keepalive?.supported ? `<button class="tog-inline${s.keepalive.enabled ? " on" : ""}" role="switch" aria-checked="${s.keepalive.enabled}" aria-label="${t("k.label")}" title="${esc(t("k.title"))}" click="actions.toggleKeepalive()">
        <span class="toggle${s.keepalive.enabled ? " on" : ""}" aria-hidden="true"><span class="knob"></span></span>${t("k.label")}
      </button>` : ""}
      </div>
      <div class="tb-group">
        ${claimableCount > 0
          ? `<button class="btn-ghost has-ic claim-all" click="actions.claimAll()" ${claimAllRunning || refreshClaim.running || autoClaimRunning ? "disabled" : ""}
              title="${t("btn.claimAllTitle")}">${ic("gift", 16)} ${t("btn.claimAll")}${claimableCount > 1 ? ` (${claimableCount})` : ""}</button>`
          : ""}
        <button class="tog-inline${s.auto_claim ? " on" : ""}${autoClaimRunning ? " running" : ""}"
          role="switch" aria-checked="${s.auto_claim}" aria-label="${t("btn.autoClaim")}"
          title="${autoPillTitle(s)}"
          click="actions.toggleAutoClaim()">
          <span class="toggle${s.auto_claim ? " on" : ""}" aria-hidden="true"><span class="knob"></span></span>
          ${t("btn.autoClaim")}
        </button>
        <button class="btn-ghost has-ic" id="tb-more" aria-haspopup="menu" click="actions.toggleToolbarMenu('tb-more')"
          title="${t("tb.moreTitle")}">${ic("sliders", 15)} ${t("tb.more")}${refreshClaim.running ? ` <span class="tb-more-badge">${refreshClaim.done}/${refreshClaim.total}</span>` : ""}</button>
      </div>
    </section>

    ${s.keepalive?.supported && (s.keepalive.enabled || s.keepalive.reason) ? `<div class="keepalive-status" role="status">
      <span>${esc(t(`k.phase.${s.keepalive.phase}`))}</span>
      ${s.keepalive.pending ? `<span>${esc(t("k.pending", { n: s.keepalive.pending }))}</span>` : ""}
      ${s.keepalive.recovered ? `<span>${esc(t("k.recovered", { n: s.keepalive.recovered }))}</span>` : ""}
      ${s.keepalive.next_retry_at ? `<span>${esc(t("k.retry", { n: Math.max(0, Math.ceil((s.keepalive.next_retry_at - Date.now()) / 1000)) }))}</span>` : ""}
      ${s.keepalive.reason ? `<span>${esc(t(`k.reason.${s.keepalive.reason}`))}</span>` : ""}
    </div>` : ""}
    ${accountIssues ? `
      <div class="account-data-warning" role="alert">
        <strong>${esc(t("m.accountDataWarning"))}</strong>
        <ul>${accountIssues}</ul>
      </div>` : ""}
    ${s.backup_count === 0 ? `<div class="account-data-warning" role="status">${esc(t("m.noBackups"))}</div>` : ""}

    ${overviewHtml()}
    ${gwPanelHtml(s)}

    <div class="acct-controls">
      <input class="search" id="acct-search" type="search" placeholder="${t("acct.searchPh")}"
        value="${esc(uiState.search)}" input="actions.setSearch(this.value)" aria-label="${t("acct.searchPh")}">
      <select id="acct-filter" aria-label="${t("acct.filter.all")}" change="actions.setFilter(this.value)">${filterOpts}</select>
      <select id="acct-sort" aria-label="${t("acct.sort.recent")}" change="actions.setSort(this.value)">${sortOpts}</select>
    </div>

    <div class="section-head">
      <h2>${t("m.accounts")}</h2>
      <span class="count">${filtered
        ? `${t("m.count", { count: visibleAccounts().length })} / ${s.accounts.length}`
        : t("m.count", { count: s.accounts.length })}</span>
    </div>

      <main class="list">${listHtml}</main>
    </div>
  `;
  restoreScroll(scrollCap);
}

window.actions = actions;
window.onRenameKey = (e, id) => {
  if (e.key === "Enter") actions.doRename(id);
  if (e.key === "Escape") actions.cancelRename();
};
window.onGwPanelKey = (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); actions.toggleGwPanel(); }
};
installDelegation();

listen("tray-action", (ev) => {
  const p = ev.payload || {};
  if (p.action === "capture" && p.ok) toast(t("m.toastSaved", { name: p.result.name }));
  else if (!p.ok && p.error) toast(p.error, "err");
  refresh().then(() => { if (!uiLocked()) { render(); enrollAccounts(); } }).catch(() => {});
});

listen("claim://result", (ev) => {
  const p = ev.payload || {};
  if (!claimWaiter?.accept(p)) return;
  if (p.ok === false) {
    claimFailures[p.accountId] = p.message || t("m.unknownErr");
    let msg = p.message || t("m.unknownErr");
    if (p.code === 1005 && p.nextAt) {
      msg += t("m.claimNextAt", { time: new Date(p.nextAt).toLocaleString(localeTag(), { hour12: false }) });
    }
    toast(t("m.claimFailed", { name: p.accountName, msg }), "err");
  } else {
    delete claimFailures[p.accountId];
    if (p.planName) rememberObservedPlans(p.accountId, [p.planName]);
    const bits = [];
    const now = p.serverTime || Date.now();
    if (p.startsAt && p.startsAt > now) bits.push(t("m.claimStartsAt", { time: new Date(p.startsAt).toLocaleString(localeTag(), { hour12: false }) }));
    if (p.endsAt) bits.push(t("m.claimEndsAt", { time: new Date(p.endsAt).toLocaleString(localeTag(), { hour12: false }) }));
    toast(t("m.claimOk", { name: p.accountName, plan: p.planName }), "ok", bits.join(t("common.listSep")));
  }
  if (p.accountId) {
    loadAcctQuota(p.accountId);
    if (!autoClaimRunning) {
      loadClaimPreview(p.accountId).then(() => { if (!uiLocked()) render(); });
    }
    scheduleNext(p.accountId);
  }
});

listen("claim://cancelled", (ev) => {
  const p = ev.payload || {};
  if (!claimWaiter?.accept({ ...p, ok: false, code: "cancelled" })) return;
  claimFailures[p.accountId] = t("m.claimCancelled");
  toast(t("m.claimCancelled"), "warn");
});

listen("captcha://failed", async (ev) => {
  const p = ev.payload || {};
  if (!claimWaiter || claimWaiter.claimId !== p.claimId) return;
  claimFailures[claimWaiter.accountId] = p.message || t("c.cfgFail");
  if (!autoClaimRunning && !claimAllRunning && !p.terminal) { if (!uiLocked()) render(); return; }
  const waiter = claimWaiter;
  await invoke("claim_cancel", { claimId: waiter.claimId }).catch(() => {});
  waiter.finish({ ok: false, code: "setup", message: p.message });
});

listen("captcha://interactive", (ev) => {
  if (!autoClaimRunning || !claimWaiter || claimWaiter.claimId !== ev.payload?.claimId) return;
  const waiter = claimWaiter;
  const id = waiter.accountId;
  autoClaimCooldown[id] = Date.now() + 60 * 60 * 1000;
  claimFailures[id] = t("c.interactive");
  waiter.finish({ ok: false, code: "interactive" });
  invoke("claim_cancel", { claimId: waiter.claimId }).catch(() => {});
  toast(t("m.autoClaimInteractive", { name: accountName(id) }), "warn", t("m.autoClaimInteractiveDetail"));
});

function handleOauthDone(p) {
  if (p.ok === false) {
    if (p.soft) {
      toast(t("m.oauthSoft", { err: p.error || t("m.unknownErr") }), "warn", t("m.oauthSoftDetail"));
      return;
    }
    toast(t("m.oauthFail", { err: p.error || t("m.unknownErr") }), "err");
    return;
  }
  if (p.duplicate) {
    toast(t("m.oauthDup", { name: p.name }), "warn", t("m.oauthDupDetail"));
    return;
  }
  toast(t("m.oauthOk", { name: p.name }), "ok", t("m.oauthOkDetail"));
  refresh().then(() => { if (!uiLocked()) { render(); enrollAccounts(); } }).catch(() => {});
}

listen("oauth://done", (ev) => {
  const p = ev.payload || {};
  const flow = p.flow;

  if (activeLoginModal) {
    if (flow && activeLoginModal.flow !== flow) {
      return;
    }
    if (p.ok) {
      activeLoginModal.close(false);
      activeLoginModal = null;
      currentLoginFlow = null;
    } else if (p.soft) {
      activeLoginModal.setError?.(p.error);
    } else {
      activeLoginModal.close(false);
      activeLoginModal = null;
      currentLoginFlow = null;
    }
    handleOauthDone(p);
    return;
  }

  // If an oauth_begin is in flight, record as early event for matching flow:
  if (inFlightLoginId > 0 && flow) {
    earlyDoneEvents[flow] = p;
    return;
  }
});

listen("state-changed", () => {
  refresh().then(() => { if (!uiLocked()) render(); }).catch(() => {});
});

listen("scheduled-claim-now", () => {
  void scheduledClaimScheduler.runNow();
});

const SWEEP_PERIOD = 5 * 60 * 1000;
const SWEEP_JITTER = 0.2;
const TICK_MS = 8000;
let quotaDue = {};
let ticking = false;

function scheduleNext(id, base = Date.now()) {
  const jitter = 1 + (Math.random() * 2 - 1) * SWEEP_JITTER;
  quotaDue[id] = base + Math.round(SWEEP_PERIOD * jitter);
}
function enrollAccounts() {
  const live = new Set((state?.accounts || []).map((a) => a.id));
  for (const id of live) if (!(id in quotaDue)) quotaDue[id] = Date.now();
  for (const id of Object.keys(quotaDue)) if (!live.has(id)) delete quotaDue[id];
}
function pokeAccount(id) { if (id) quotaDue[id] = Date.now(); }

async function sweepTick() {
  if (ticking) return;
  enrollAccounts();
  const now = Date.now();
  const due = (state?.accounts || []).filter(
    (a) => (quotaDue[a.id] ?? Infinity) <= now && !acctQuota[a.id]?.busy && !claimable[a.id]?.busy,
  );
  if (!due.length) return;
  ticking = true;
  try {
    await Promise.all(due.map(async ({ id }) => {
      const dueAt = quotaDue[id];
      await loadAcctQuota(id, false);
      if (quotaDue[id] === dueAt) scheduleNext(id);
    }));
  } finally {
    ticking = false;
  }
}

(async () => {
  try {
    appVer = await invoke("app_version").catch(() => "");
    await refresh();
    render();
    bindUpdateProgress((text) => {
      updateDetail = text;
      const el = document.querySelector(".update-banner .banner-text");
      if (el) el.textContent = text;
    });
    checkAppUpdate().then((info) => {
      if (info?.available) {
        updateOffer = info;
        if (!uiLocked()) render();
      }
    }).catch(() => {});
    await invoke("reveal_main", { ready: true });
    setTimeout(dismissSplash, 350);
    enrollAccounts();
    sweepTick();
    setInterval(() => {
      invoke("get_state").then((s) => {
        state = s;
        if (s?.language) init(s.language);
        autoClaimScheduler.setEnabled(!!s?.auto_claim);
        configureScheduledClaim();
        if (!s?.auto_claim) autoAbortRequested = true;
        enrollAccounts();
        if (!uiLocked()) render();
      }).catch(() => {});
      invoke("gateway_status").then((v) => { gw = v; if (!uiLocked()) render(); }).catch(() => {});
    }, 5000);
    setInterval(sweepTick, TICK_MS);
  } catch (e) {
    $app.innerHTML = `<div class="loading" style="color:var(--red)">${t("common.loadFail", { e: esc(stripErr(e)) })}</div>`;
    invoke("reveal_main", { ready: false }).catch(() => {});
    dismissSplash();
  }
})();
