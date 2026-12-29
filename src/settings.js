import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { esc, toast, openPwModal, openConfirmModal, openMenu, installDelegation, dismissSplash } from "./ui.js";
import { ic } from "./icons.js";
import { init, t, lang, localeTag, stripErr } from "./i18n.js";
import { bindUpdateProgress, checkAppUpdate, confirmAndInstall } from "./update.js";
import { nextOccurrence, parseTime } from "./claim-schedule.js";

const $app = document.getElementById("app");
const isMac = /Macintosh|MacIntel/.test(navigator.userAgent);
if (isMac) document.body.classList.add("mac");
let state = null;
let autostart = false;
let busy = false;
let appVer = "";
let updateInfo = null;
let updatePhase = "checking";
let updateError = "";
let updateDetail = "";
let updateBusy = false;
let notificationStatus = [];

function updateStatusText() {
  if (updateDetail) return updateDetail;
  if (updatePhase === "checking") return t("s.updateChecking");
  if (updatePhase === "error") return updateError || t("s.updateFail");
  if (updateInfo?.available) {
    return updateInfo.prerelease ? t("u.foundPre", { ver: updateInfo.latest }) : t("u.found", { ver: updateInfo.latest });
  }
  if (updatePhase === "ready") return t("s.updateLatest", { ver: appVer || updateInfo?.current || "" });
  return t("s.updateChecking");
}

async function runCheck(manual) {
  updatePhase = "checking";
  updateError = "";
  updateDetail = "";
  render();
  try {
    updateInfo = await checkAppUpdate();
    updatePhase = "ready";
  } catch (e) {
    updateInfo = null;
    updatePhase = "error";
    updateError = stripErr(e);
    if (manual) toast(updateError, "err");
  }
  render();
}

async function refresh() {
  state = await invoke("get_state");
  autostart = await invoke("autostart_status").catch(() => false);
  notificationStatus = await invoke("notification_status").catch(() => []);
  if (!Array.isArray(notificationStatus)) notificationStatus = [];
  if (state?.language) init(state.language);
}

async function guard(fn, onError) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } catch (e) {
    toast(stripErr(e), "err");
    if (onError) await onError();
  } finally {
    busy = false;
  }
}

const NOTIFICATION_CHANNELS = ["dingtalk", "pushplus", "qq"];
const NOTIFICATION_FIELDS = {
  dingtalk: { webhookUrl: ".notify-dingtalk-webhook", signSecret: ".notify-dingtalk-secret" },
  pushplus: { token: ".notify-pushplus-token" },
  qq: { appId: ".notify-qq-app-id", appSecret: ".notify-qq-app-secret", targetOpenid: ".notify-qq-openid", targetKind: ".notify-qq-target" },
};

function readNotificationCredentials(channel) {
  const fields = NOTIFICATION_FIELDS[channel];
  if (!fields) return null;
  const credentials = Object.fromEntries(Object.entries(fields).map(([key, selector]) => [key, document.querySelector(selector)?.value || ""]));
  if (channel === "qq" && !credentials.targetKind) credentials.targetKind = null;
  return credentials;
}

function notificationStatusLabel(status = {}) {
  if (status.available === false) return t("s.notifyUnavailable");
  return status.configured ? t("s.notifyConfigured") : "";
}

function currentNotificationStatus(channel) {
  return (Array.isArray(notificationStatus) ? notificationStatus : []).find((item) => item.channel === channel) || {};
}

function syncNotificationCardDom(channel) {
  const status = currentNotificationStatus(channel);
  const badge = document.querySelector(`.notify-status-${channel}`);
  if (badge) badge.textContent = notificationStatusLabel(status);
  const toggle = document.querySelector(`.notify-toggle-${channel}`);
  if (toggle) {
    if (toggle.classList) toggle.classList.toggle("on", !!status.enabled);
    if (toggle.setAttribute) toggle.setAttribute("aria-checked", String(!!status.enabled));
  }
}

async function resyncNotificationStatuses() {
  try {
    const statuses = await invoke("notification_status");
    if (Array.isArray(statuses)) notificationStatus = statuses;
  } catch {}
  NOTIFICATION_CHANNELS.forEach(syncNotificationCardDom);
}

const actions = {
  async refresh() { await refresh(); render(); },

  async openGitHub() {
    await invoke("open_external", { url: "https://github.com/7Dt3V5TmzAtfur/zcode-switch-community" });
  },

  async setLang(l) {
    if (l === lang()) return;
    await guard(async () => {
      await invoke("set_language", { lang: l });
      await refresh(); render();
    });
  },

  async toggleAutostart() {
    await guard(async () => {
      const v = await invoke("autostart_set", { enable: !autostart });
      autostart = v;
      toast(v ? t("s.autostartOnToast") : t("s.autostartOffToast"));
      render();
    });
  },

  async toggleBehavior(key) {
    await guard(async () => {
      await invoke("set_behavior", {
        launchAfterSwitch: key === "launch" ? !state.launch_after_switch : null,
        closeToTray: key === "tray" ? !state.close_to_tray : null,
        hotSwitch: key === "hot" ? !state.hot_switch : null,
      });
      await refresh(); render();
      toast(t("s.savedToast"));
    });
  },

  async toggleScheduledClaim() {
    await guard(async () => {
      await invoke("set_claim_schedule", {
        enabled: !state.scheduled_claim_enabled,
        weekday: null,
        time: null,
      });
      await refresh(); render();
      toast(state.scheduled_claim_enabled ? t("s.schedOn") : t("s.schedOff"));
    });
  },

  async saveSchedule() {
    const weekday = Number(document.querySelector(".sched-weekday")?.value);
    const time = (document.querySelector(".sched-time")?.value || "").trim();
    if (!parseTime(time)) { toast(t("s.schedInvalid"), "err"); return; }
    await guard(async () => {
      await invoke("set_claim_schedule", {
        enabled: state.scheduled_claim_enabled,
        weekday,
        time,
      });
      await refresh(); render();
      toast(t("s.schedSaved"));
    });
  },

  async claimNow() {
    await guard(async () => {
      await emit("scheduled-claim-now");
      toast(t("s.schedNowStarted"));
    });
  },

  async exportAll() {
    await guard(async () => {
      const p = await invoke("export_all_pick_path");
      if (!p.picked) { toast(t("m.exportCanceled")); return; }
      openPwModal({ mode: "exportAll", path: p.path, count: p.count, onDone: () => actions.refresh() });
    });
  },

  async exportAllPlain() {
    await guard(async () => {
      const p = await invoke("export_all_zcode2api_pick_path");
      if (!p.picked) { toast(t("m.exportCanceled")); return; }
      openConfirmModal({
        kind: "danger",
        icon: "alert",
        title: t("z2a.confirmTitleAll", { count: p.count }),
        desc: t("z2a.confirmDesc", { path: esc(p.path) }),
        yesLabel: t("z2a.confirmYes"),
        onYes: async () => {
          try {
            const r = await invoke("export_all_zcode2api_finalize", { path: p.path });
            toast(t("z2a.exportedAllToast", { count: r.count }), "ok", r.path);
          } catch (e) {
            toast(stripErr(e), "err");
          }
        },
      });
    });
  },

  async importFiles() {
    await guard(async () => {
      const p = await invoke("import_pick_files");
      if (!p.picked) return;
      const sealed = p.sealed || [];
      const preErrors = p.errors || [];
      if (sealed.length) {
        openPwModal({ mode: "import", files: sealed, preErrors, onDone: (rep) => actions.finishImport(rep) });
        return;
      }
      actions.finishImport({ added: [], skipped: [], errors: preErrors });
    });
  },

  finishImport(report) {
    if (report.added.length === 0 && report.skipped.length === 0) {
      toast(t("s.importNone"), "err", report.errors.join(t("common.listSep")) || undefined);
    } else {
      const parts = [];
      if (report.added.length) parts.push(t("s.importAdded", { count: report.added.length, names: report.added.join(t("common.listSep")) }));
      if (report.skipped.length) parts.push(t("s.importSkipped", { count: report.skipped.length }));
      if (report.errors.length) parts.push(t("s.importFailed", { count: report.errors.length }));
      toast(parts[0], report.errors.length ? "err" : "ok", parts.slice(1).join(t("common.listSep")));
    }
    refresh().then(render);
  },

  async browsePath() {
    await guard(async () => {
      const r = await invoke("pick_zcode_path");
      if (r.picked) {
        await invoke("set_zcode_path", { path: r.path });
        toast(t("s.pathUpdated"));
        await refresh(); render();
      }
    });
  },

  async savePath() {
    const input = document.querySelector(".settings input.zcode-path:not(.auth-proxy):not(.gw-port):not(.gw-key):not(.gw-solver-py):not(.gw-solver-sc)");
    if (!input) return;
    const v = input.value.trim();
    await guard(async () => {
      await invoke("set_zcode_path", { path: v });
      toast(v ? t("s.pathUpdated") : t("s.pathAuto"));
      await refresh(); render();
    });
  },

  async toggleAuthProxy() {
    const input = document.querySelector(".settings input.auth-proxy");
    const url = (input?.value || "").trim() || state.auth_proxy_url || null;
    await guard(async () => {
      await invoke("set_auth_proxy", { on: !state.auth_proxy_on, url });
      await refresh(); render();
      toast(state.auth_proxy_on ? t("s.proxyOnToast") : t("s.proxyOffToast"), "ok", t("s.proxyOnDetail"));
    });
  },

  async checkUpdate() { await runCheck(true); },

  installUpdate() {
    if (!updateInfo?.available || updateBusy) return;
    confirmAndInstall(updateInfo, {
      onStart() {
        updateBusy = true;
        updateDetail = t("u.downloading");
        render();
      },
      onEnd() {
        updateBusy = false;
        updateDetail = "";
        render();
      },
    });
  },

  async saveProxy() {
    const input = document.querySelector(".settings input.auth-proxy");
    if (!input) return;
    await guard(async () => {
      await invoke("set_auth_proxy", { on: state.auth_proxy_on, url: input.value.trim() });
      await refresh(); render();
      toast(t("s.proxySaved"), "ok",
        state.auth_proxy_on ? t("s.proxySavedOn") : t("s.proxySavedOff"));
    });
  },

  async toggleGateway() {
    await guard(async () => {
      const r = await invoke("gateway_set", { enabled: !state.gateway_enabled, port: null, key: null, regenerateKey: null, solverPython: null, solverScript: null });
      await refresh(); render();
      toast(r.running ? t("s.gwOnToast", { port: r.port }) : t("s.gwOffToast"), "ok",
        r.running ? (r.key_set ? t("s.gwKeyOk") : t("s.gwKeyMissing")) : undefined);
    });
  },

  async saveGatewayNet() {
    const portInput = document.querySelector(".settings input.gw-port")?.value || "";
    const port = parseInt(portInput, 10);
    const key = (document.querySelector(".settings input.gw-key")?.value || "").trim();
    await guard(async () => {
      const r = await invoke("gateway_set", {
        enabled: null,
        port: Number.isFinite(port) && port >= 1024 && port <= 65535 ? port : null,
        key: key || null, regenerateKey: null, solverPython: null, solverScript: null,
      });
      await refresh(); render();
      toast(t("s.gwSaved", { port: r.port }), "ok", r.running ? t("s.gwSavedRunning") : t("s.gwSavedStopped"));
    });
  },

  async genGatewayKey() {
    await guard(async () => {
      const r = await invoke("gateway_set", { enabled: null, port: null, key: null, regenerateKey: true, solverPython: null, solverScript: null });
      await refresh(); render();
      const input = document.querySelector(".settings input.gw-key");
      if (input && r.key) { input.value = r.key; input.classList.add("selectable"); }
      toast(t("s.gwKeyGen"), "ok");
    });
  },

  async copyGatewayKey() {
    const input = document.querySelector(".settings input.gw-key");
    const v = (input?.value || "").trim();
    if (!v) { toast(t("s.gwKeyEmptyCopy"), "warn"); return; }
    try {
      await navigator.clipboard.writeText(v);
      toast(t("s.gwKeyCopied"), "ok");
    } catch { toast(t("gw.copyFail"), "err"); }
  },

  async saveSolver() {
    const py = (document.querySelector(".settings input.gw-solver-py")?.value || "").trim();
    const sc = (document.querySelector(".settings input.gw-solver-sc")?.value || "").trim();
    await guard(async () => {
      await invoke("gateway_set", { enabled: null, port: null, key: null, regenerateKey: null, solverPython: py, solverScript: sc });
      await refresh(); render();
      toast(t("s.gwSolverSaved"));
    });
  },

  async saveNotification(channel) {
    const credentials = readNotificationCredentials(channel);
    if (!credentials) return;
    await guard(async () => {
      notificationStatus = await invoke("notification_save", { channel, credentials });
      syncNotificationCardDom(channel);
      toast(t("s.notifySaved"));
    }, resyncNotificationStatuses);
  },

  async toggleNotification(channel) {
    const current = !!currentNotificationStatus(channel).enabled;
    await guard(async () => {
      if (!current) {
        const credentials = readNotificationCredentials(channel);
        if (!credentials) return;
        await invoke("notification_save", { channel, credentials });
      }
      notificationStatus = await invoke("notification_set_enabled", { channel, enabled: !current });
      syncNotificationCardDom(channel);
    }, resyncNotificationStatuses);
  },

  async testNotification(channel) {
    await guard(async () => {
      await invoke("notification_test", { channel });
      toast(t("s.notifyTestSent"));
    });
  },

  async clearNotification(channel) {
    if (!confirm(t("s.notifyClearConfirm"))) return;
    await guard(async () => {
      notificationStatus = await invoke("notification_clear", { channel });
      for (const selector of Object.values(NOTIFICATION_FIELDS[channel] || {})) {
        const input = document.querySelector(selector);
        if (input) input.value = "";
      }
      toast(t("s.notifyCleared"));
      render();
    }, resyncNotificationStatuses);
  },
};

const toggle = (on, onclickAttr, label, desc, disabled = false) => `
  <div class="tog-row${disabled ? " disabled" : ""}">
    <div class="tog-info"><div class="tog-label">${label}</div><div class="tog-desc">${desc}</div></div>
    <button class="toggle${on ? " on" : ""}" role="switch" aria-checked="${on}" aria-label="${label}" ${disabled ? "disabled" : `click="${onclickAttr}"`}>
      <span class="knob"></span>
    </button>
  </div>`;

const langSeg = (cur) => `
  <div class="tog-row">
    <div class="tog-info"><div class="tog-label">${t("s.langLabel")}</div></div>
    <div class="lang-seg" role="radiogroup" aria-label="${t("s.langLabel")}">
      <button class="lang-opt${cur === "zh" ? " on" : ""}" role="radio" aria-checked="${cur === "zh"}" click="actions.setLang('zh')">${t("s.langZh")}</button>
      <button class="lang-opt${cur === "en" ? " on" : ""}" role="radio" aria-checked="${cur === "en"}" click="actions.setLang('en')">${t("s.langEn")}</button>
    </div>
  </div>`;

const weekdayName = (day) => new Intl.DateTimeFormat(localeTag(), { weekday: "long" })
  .format(new Date(2024, 0, 7 + day)); // 2024-01-07 is Sunday
const weekdayOptions = (selected) => [0, 1, 2, 3, 4, 5, 6]
  .map((day) => `<option value="${day}"${day === selected ? " selected" : ""}>${weekdayName(day)}</option>`)
  .join("");

function schedHint(s) {
  if (!s.scheduled_claim_enabled) return t("s.schedOffHint");
  const at = nextOccurrence(Date.now(), s.scheduled_claim_weekday ?? 5, s.scheduled_claim_time || "21:00");
  if (at == null) return t("s.schedInvalid");
  const when = new Date(at).toLocaleString(localeTag(), {
    weekday: "short", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
  return t("s.schedNext", { time: when });
}

function notificationCard(channel, status = {}) {
  const labels = {
    dingtalk: ["s.notifyDingTalk", "s.notifyDingTalkDesc"],
    pushplus: ["s.notifyPushPlus", "s.notifyPushPlusDesc"],
    qq: ["s.notifyQq", "s.notifyQqDesc"],
  }[channel];
  if (!labels) return "";
  const field = (className, type, label, placeholder = "") => {
    const placeholderText = status.configured
      ? t("s.notifySavedPlaceholder")
      : placeholder ? t(placeholder) : "";
    return `<label class="notify-field"><span>${t(label)}</span><input class="${className}" type="${type}" autocomplete="off" placeholder="${placeholderText}"></label>`;
  };
  const fields = channel === "dingtalk"
    ? `${field("notify-dingtalk-webhook", "url", "s.notifyDingTalkWebhook")}\n${field("notify-dingtalk-secret", "password", "s.notifyDingTalkSecret")}`
    : channel === "pushplus"
      ? field("notify-pushplus-token", "password", "s.notifyPushPlusToken")
      : `${field("notify-qq-app-id", "text", "s.notifyQqAppId")}\n${field("notify-qq-app-secret", "password", "s.notifyQqAppSecret")}\n${field("notify-qq-openid", "text", "s.notifyQqOpenId", "s.notifyQqOpenIdHint")}\n<label class="notify-field"><span>${t("s.notifyQqTarget")}</span><select class="notify-qq-target">${status.configured ? `<option value="" selected>${t("s.notifyQqKeepTarget")}</option>` : ""}<option value="c2c">${t("s.notifyQqC2c")}</option><option value="group">${t("s.notifyQqGroup")}</option></select></label>`;
  return `<div class="notify-card" data-notify-channel="${channel}">
    <div class="notify-head"><div><div class="tog-label">${t(labels[0])}</div><div class="tog-desc">${t(labels[1])}</div></div>
      <button class="toggle notify-toggle-${channel}${status.enabled ? " on" : ""}" role="switch" aria-checked="${!!status.enabled}" click="actions.toggleNotification('${channel}')"><span class="knob"></span></button></div>
    <div class="notify-status notify-status-${channel}">${notificationStatusLabel(status)}</div>
    ${fields}
    <div class="notify-actions"><button class="btn-ghost" click="actions.saveNotification('${channel}')">${t("s.notifySave")}</button><button class="btn-ghost" click="actions.testNotification('${channel}')">${t("s.notifyTest")}</button><button class="btn-ghost" click="actions.clearNotification('${channel}')">${t("s.notifyClear")}</button></div>
    <div class="hint">${t("s.notifyTestHint")}</div>
  </div>`;
}

function render() {
  if (!state) {
    $app.innerHTML = `<div class="loading">${t("q.loading")}</div>`;
    return;
  }
  const s = state;
  document.title = `Z·SWITCH Community ${t("s.title")}`;
  // 与后端 store.rs 默认端口一致（阶段 5.3：8718）
  const portValue = String(s.gateway_port || 8718);
  $app.innerHTML = `
    <div class="tb-drag" data-tauri-drag-region></div>
    <header class="settings-head">
      <h1>${t("s.title")}</h1>
      ${appVer ? `<span class="ver">v${esc(appVer)}</span>` : ""}
    </header>
    <section class="settings open">
      <div class="set-group">${langSeg(s.language || "zh")}</div>
      <div class="set-label">${t("s.behaviorLabel")}</div>
      <div class="set-group">
        ${toggle(autostart, "actions.toggleAutostart()", t("s.autostart"), t("s.autostartDesc"))}
        ${toggle(s.launch_after_switch, "actions.toggleBehavior('launch')", t("s.launchAfter"), t("s.launchAfterDesc"))}
        ${toggle(s.close_to_tray, "actions.toggleBehavior('tray')", t("s.closeTray"), t("s.closeTrayDesc"))}
        ${toggle(s.hot_switch, "actions.toggleBehavior('hot')", t("s.hotSwitch"), t("s.hotSwitchDesc"))}
      </div>
      <div class="set-label">${t("s.schedLabel")}</div>
      <div class="set-group">
        ${toggle(s.scheduled_claim_enabled, "actions.toggleScheduledClaim()", t("s.schedToggle"), t("s.schedDesc"))}
        <div class="path-line sched-line">
          <select class="sched-weekday" aria-label="${t("s.schedWeekday")}" ${s.scheduled_claim_enabled ? "" : "disabled"}>
            ${weekdayOptions(s.scheduled_claim_weekday ?? 5)}
          </select>
          <input class="sched-time" type="time" value="${esc(s.scheduled_claim_time || "21:00")}"
            aria-label="${t("s.schedTime")}" ${s.scheduled_claim_enabled ? "" : "disabled"} />
          <span class="sched-actions">
            <button class="btn-ghost" click="actions.saveSchedule()" ${s.scheduled_claim_enabled ? "" : "disabled"}>${t("common.save")}</button>
            <button class="btn-ghost" click="actions.claimNow()">${t("s.schedNow")}</button>
          </span>
        </div>
        <div class="hint">${esc(schedHint(s))}</div>
      </div>
      <div class="set-label">${t("s.notifyLabel")}</div>
      <div class="set-group notify-group">
        <div class="hint">${t("s.notifyDesc")}</div>
        ${["dingtalk", "pushplus", "qq"].map((channel) => notificationCard(channel, (notificationStatus.length ? notificationStatus : (s.notification_status || [])).find((item) => item.channel === channel) || {})).join("")}
      </div>
      <div class="set-label">${t("s.authLabel")}</div>
      <div class="set-group">
        ${toggle(s.auth_proxy_on, "actions.toggleAuthProxy()", t("s.proxyToggle"), t("s.proxyToggleDesc"))}
        <div class="path-line">
          <input class="zcode-path auth-proxy selectable" type="text" value="${esc(s.auth_proxy_url || "")}"
            placeholder="${t("s.proxyPh")}" keydown="onProxyKey(event)">
          <button class="btn-ghost" click="actions.saveProxy()">${t("common.save")}</button>
        </div>
      </div>
      <div class="set-label">${t("s.gwLabel")}</div>
      <div class="set-group">
        ${toggle(s.gateway_enabled, "actions.toggleGateway()", t("s.gwToggle"), t("s.gwToggleDesc"))}
        <div class="gw-srv-line">
          <span class="status-dot ${s.gateway_enabled ? (s.gateway_running ? "run" : "warn") : "off"}"></span>
          <span>${s.gateway_running ? esc(t("ov.gwOn", { port: s.gateway_port })) : esc(t("ov.gwDisabled"))}</span>
        </div>
        <div class="path-line">
          <input class="zcode-path gw-port" type="text" inputmode="numeric" value="${esc(portValue)}"
            title="${t("s.gwHint")}" keydown="onGatewayKey(event)">
          <input class="zcode-path gw-key" type="text" value="" placeholder="${s.gateway_key_set ? t("s.gwKeySetPh") : t("s.gwKeyEmptyPh")}" keydown="onGatewayKey(event)">
          <span class="gw-actions">
            <button class="btn-ghost" click="actions.genGatewayKey()">${t("s.gwGenKey")}</button>
            <button class="btn-ghost" click="actions.copyGatewayKey()" title="${t("s.gwKeyCopied")}">${ic("copy", 14)}</button>
            <button class="btn-ghost" click="actions.saveGatewayNet()">${t("common.save")}</button>
          </span>
        </div>
        <div class="hint">${t("s.gwHint")}</div>
        <div class="path-line">
          <input class="zcode-path gw-solver-py" type="text" value="${esc(s.captcha_solver_python || "")}" placeholder="${t("s.gwSolverPyPh")}">
          <input class="zcode-path gw-solver-sc" type="text" value="${esc(s.captcha_solver_script || "")}" placeholder="${t("s.gwSolverScPh")}">
          <button class="btn-ghost" click="actions.saveSolver()">${t("common.save")}</button>
        </div>
        <div class="hint">${t("s.gwSolverHint")}</div>
      </div>
      <div class="set-label">${t("s.libLabel")}</div>
      <div class="set-group">
        <div class="lib-row">
          <button class="btn-ghost has-ic" click="actions.importFiles()">${ic("import", 14)} ${t("s.importBtn")}</button>
          <button class="btn-ghost has-ic" click="actions.exportAll()" ${s.accounts.length ? "" : "disabled"}>${ic("exportAll", 14)} ${t("s.exportAllBtn")}</button>
          <button class="btn-ghost has-ic" click="actions.exportAllPlain()" ${s.accounts.length ? "" : "disabled"}>${ic("lockOpen", 14)} ${t("s.exportAllPlainBtn")}</button>
        </div>
      </div>
      <div class="set-label">${t("s.updateLabel")}</div>
      <div class="set-group">
        <div class="upd-box">
          <div class="upd-status">${esc(updateStatusText())}</div>
          ${updateInfo?.available && updateInfo.notes ? `<div class="upd-notes">${esc(updateInfo.notes)}</div>` : ""}
          <div class="upd-actions">
            <button class="btn-ghost" data-update-act click="actions.checkUpdate()" ${updatePhase === "checking" || updateBusy ? "disabled" : ""}>${t("s.updateCheck")}</button>
            ${updateInfo?.available ? `<button class="btn-primary" data-update-act click="actions.installUpdate()" ${updateBusy ? "disabled" : ""}>${updateInfo.installable ? t("s.updateInstall") : t("s.updateOpen")}</button>` : ""}
          </div>
        </div>
      </div>
      <div class="set-label">${t("s.pathLabel")}</div>
      <div class="set-group">
        <div class="path-line">
          <input class="zcode-path selectable" type="text" value="${esc(s.zcode_path)}" placeholder="C:\\Program Files\\ZCode\\ZCode.exe" keydown="onPathKey(event)">
          <button class="btn-ghost" click="actions.browsePath()">${t("s.browse")}</button>
          <button class="btn-ghost" click="actions.savePath()">${t("common.save")}</button>
        </div>
      </div>
      <div class="hint">${t("s.hint")}</div>
      <div class="gh-row"><button class="gh-link" click="actions.openGitHub()">${t("s.githubLink")}</button></div>
    </section>`;
}

window.actions = actions;
window.onPathKey = (e) => { if (e.key === "Enter") actions.savePath(); };
window.onProxyKey = (e) => { if (e.key === "Enter") actions.saveProxy(); };
window.onGatewayKey = (e) => { if (e.key === "Enter") actions.saveGatewayNet(); };
installDelegation();

listen("state-changed", () => {
  refresh().then(render).catch(() => {});
});

bindUpdateProgress((text) => {
  updateDetail = text;
  const el = document.querySelector(".upd-status");
  if (el) el.textContent = text;
});

(async () => {
  try {
    appVer = await invoke("app_version").catch(() => "");
    await refresh();
    render();
    dismissSplash();
    runCheck(false);
  } catch (e) {
    $app.innerHTML = `<div class="loading" style="color:var(--red)">${t("common.loadFail", { e: esc(String(e)) })}</div>`;
    dismissSplash();
  }
})();
