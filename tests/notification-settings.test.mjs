import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

function loadSettings({ invokeImpl = async () => ({}), statuses = [], inputs = {} } = {}) {
  const calls = [];
  const app = { innerHTML: "" };
  const document = {
    getElementById: () => app,
    querySelector: (selector) => inputs[selector] || null,
    addEventListener() {},
  };
  const context = vm.createContext({
    console,
    document,
    window: {},
    navigator: { userAgent: "" },
    Intl,
    Date,
    URL,
    setTimeout,
    clearTimeout,
    invoke: async (name, args) => { calls.push({ name, args }); return invokeImpl(name, args); },
    emit: async () => {},
    listen: () => {},
    t: (key, data) => data ? `${key}:${JSON.stringify(data)}` : key,
    init() {}, lang: () => "zh", localeTag: () => "zh-CN", stripErr: String,
    esc: (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
    ic: () => "", toast() {}, openPwModal() {}, openMenu() {}, installDelegation() {}, dismissSplash() {}, confirm: () => true,
    nextOccurrence: () => Date.now() + 1000, parseTime: () => ({ hours: 21, minutes: 0 }),
    checkAppUpdate: async () => null, bindUpdateProgress() {}, confirmAndInstall() {},
  });
  let source = readFileSync(new URL("../src/settings.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "");
  source = source.slice(0, source.lastIndexOf("(async () => {"));
  vm.runInContext(source, context, { filename: "settings.js" });
  return { app, calls, context, statuses };
}

function baseState(notificationStatus = []) {
  return {
    accounts: [], language: "zh", launch_after_switch: true, close_to_tray: true, hot_switch: false,
    scheduled_claim_enabled: false, scheduled_claim_weekday: 5, scheduled_claim_time: "21:00",
    auth_proxy_on: false, auth_proxy_url: "", gateway_enabled: false, gateway_running: false,
    gateway_port: 8718, gateway_key_set: false, captcha_solver_python: "", captcha_solver_script: "",
    zcode_path: "", notification_status: notificationStatus,
  };
}

test("settings_render_three_independent_channels_and_correct_fields", () => {
  const status = [
    { channel: "dingtalk", enabled: false, configured: false, available: true },
    { channel: "pushplus", enabled: false, configured: false, available: true },
    { channel: "qq", enabled: false, configured: false, available: true },
  ];
  const { app, context } = loadSettings({ statuses: status });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; render()`, context);
  assert.match(app.innerHTML, /s\.notifyDingTalk/);
  assert.match(app.innerHTML, /s\.notifyPushPlus/);
  assert.match(app.innerHTML, /s\.notifyQq/);
  assert.match(app.innerHTML, /notify-dingtalk-webhook/);
  assert.match(app.innerHTML, /notify-pushplus-token/);
  assert.match(app.innerHTML, /notify-qq-app-id/);
  assert.match(app.innerHTML, /notify-qq-target/);
});

test("blank_secret_input_is_submitted_without_reading_back_saved_value", async () => {
  const status = [{ channel: "pushplus", enabled: false, configured: true, available: true }];
  const input = { value: "" };
  const { context, calls } = loadSettings({ statuses: status, inputs: { ".notify-pushplus-token": input } });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; actions.saveNotification('pushplus')`, context);
  await new Promise(setImmediate);
  const call = calls.find(({ name }) => name === "notification_save");
  assert.equal(call.args.channel, "pushplus");
  assert.equal(call.args.credentials.token, "");
  assert.equal(Object.values(call.args.credentials).some((value) => value === "saved-secret"), false);
});

test("test_button_calls_only_selected_provider_without_changing_enabled_state", async () => {
  const status = [{ channel: "qq", enabled: false, configured: true, available: true }];
  const { context, calls } = loadSettings({ statuses: status });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; actions.testNotification('qq')`, context);
  await new Promise(setImmediate);
  const notificationCalls = calls.filter(({ name }) => name === "notification_test");
  assert.equal(notificationCalls.length, 1);
  assert.equal(notificationCalls[0].args.channel, "qq");
});

test("notification_status_error_does_not_fill_secret_fields", () => {
  const { app, context } = loadSettings();
  vm.runInContext(`state = ${JSON.stringify(baseState([]))}; render()`, context);
  assert.doesNotMatch(app.innerHTML, /value=\"[^\"]*(secret|token|Webhook)/i);
});

test("configured_qq_preserves_saved_target_type_by_default", async () => {
  const status = [{ channel: "qq", enabled: false, configured: true, available: true }];
  const inputs = {
    ".notify-qq-app-id": { value: "" },
    ".notify-qq-app-secret": { value: "" },
    ".notify-qq-openid": { value: "" },
    ".notify-qq-target": { value: "" },
  };
  const { app, context, calls } = loadSettings({ statuses: status, inputs });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; render()`, context);
  assert.match(app.innerHTML, /<option value="" selected>s\.notifyQqKeepTarget<\/option>/);
  vm.runInContext("actions.saveNotification('qq')", context);
  await new Promise(setImmediate);
  const call = calls.find(({ name }) => name === "notification_save");
  assert.equal(call.args.credentials.targetKind, null);
});

test("unconfigured_qq_still_defaults_to_direct_message", async () => {
  const status = [{ channel: "qq", enabled: false, configured: false, available: true }];
  const { app, context } = loadSettings({ statuses: status });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; render()`, context);
  assert.match(app.innerHTML, /<select class="notify-qq-target"><option value="c2c">/);
  assert.doesNotMatch(app.innerHTML, /s\.notifyQqKeepTarget/);
});

test("configured_fields_show_saved_placeholder_without_secret_values", () => {
  const status = [{ channel: "pushplus", enabled: true, configured: true, available: true }];
  const { app, context } = loadSettings({ statuses: status });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; render()`, context);
  assert.match(app.innerHTML, /placeholder="s\.notifySavedPlaceholder"/);
  assert.doesNotMatch(app.innerHTML, /value="[^"]*(token|secret|webhook)/i);
});

test("toggle_on_with_entered_fields_saves_then_enables", async () => {
  const channel = "pushplus";
  const status = [{ channel, enabled: false, configured: false, available: true }];
  const input = { value: "entered-token" };
  const saveStatus = [{ ...status[0], configured: true }];
  const enabledStatus = [{ ...status[0], configured: true, enabled: true }];
  const { context, calls } = loadSettings({
    statuses: status,
    inputs: { ".notify-pushplus-token": input },
    invokeImpl: async (name) => name === "notification_save" ? saveStatus : enabledStatus,
  });
  vm.runInContext(`notificationStatus = ${JSON.stringify(status)}; state = ${JSON.stringify(baseState(status))}; actions.toggleNotification('pushplus')`, context);
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(({ name }) => name), ["notification_save", "notification_set_enabled"]);
  assert.equal(calls[0].args.credentials.token, "entered-token");
  assert.equal(calls[1].args.enabled, true);
});

test("toggle_on_for_configured_channel_with_blank_fields_preserves_and_enables", async () => {
  const status = [{ channel: "dingtalk", enabled: false, configured: true, available: true }];
  const input = { value: "" };
  const { context, calls } = loadSettings({
    statuses: status,
    inputs: {
      ".notify-dingtalk-webhook": input,
      ".notify-dingtalk-secret": { value: "" },
    },
    invokeImpl: async (name) => name === "notification_save" ? status : [{ ...status[0], enabled: true }],
  });
  vm.runInContext(`notificationStatus = ${JSON.stringify(status)}; state = ${JSON.stringify(baseState(status))}; actions.toggleNotification('dingtalk')`, context);
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(({ name }) => name), ["notification_save", "notification_set_enabled"]);
  assert.equal(calls[0].args.credentials.webhookUrl, "");
  assert.equal(calls[1].args.enabled, true);
});

test("toggle_off_does_not_save_entered_form_values", async () => {
  const status = [{ channel: "pushplus", enabled: true, configured: true, available: true }];
  const input = { value: "draft-token" };
  const { context, calls } = loadSettings({
    statuses: status,
    inputs: { ".notify-pushplus-token": input },
    invokeImpl: async (name) => [{ ...status[0], enabled: name === "notification_set_enabled" ? false : true }],
  });
  vm.runInContext(`notificationStatus = ${JSON.stringify(status)}; state = ${JSON.stringify(baseState(status))}; actions.toggleNotification('pushplus')`, context);
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(({ name }) => name), ["notification_set_enabled"]);
  assert.equal(calls[0].args.enabled, false);
});

test("save_does_not_rerender_or_clear_entered_fields", async () => {
  const status = [{ channel: "pushplus", enabled: false, configured: true, available: true }];
  const input = { value: "typed-token" };
  const { app, context, calls } = loadSettings({
    statuses: status,
    inputs: { ".notify-pushplus-token": input },
    invokeImpl: async () => status,
  });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; actions.saveNotification('pushplus')`, context);
  await new Promise(setImmediate);
  assert.equal(calls[0].name, "notification_save");
  assert.equal(input.value, "typed-token");
  assert.equal(app.innerHTML, "");
});

test("toggle_on_failure_resyncs_statuses_without_clearing_entered_fields", async () => {
  const status = [{ channel: "pushplus", enabled: false, configured: false, available: true }];
  const input = { value: "typed-token" };
  const { context, calls } = loadSettings({
    statuses: status,
    inputs: { ".notify-pushplus-token": input },
    invokeImpl: async (name) => {
      if (name === "notification_save") throw new Error("invalid config");
      if (name === "notification_status") return status;
      return {};
    },
  });
  vm.runInContext(`notificationStatus = ${JSON.stringify(status)}; state = ${JSON.stringify(baseState(status))}; actions.toggleNotification('pushplus')`, context);
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(({ name }) => name), ["notification_save", "notification_status"]);
  assert.equal(input.value, "typed-token");
});

test("clear_removes_entered_fields_and_rerenders", async () => {
  const status = [{ channel: "pushplus", enabled: true, configured: true, available: true }];
  const cleared = [{ channel: "pushplus", enabled: false, configured: false, available: true }];
  const input = { value: "typed-token" };
  const { app, context, calls } = loadSettings({
    statuses: status,
    inputs: { ".notify-pushplus-token": input },
    invokeImpl: async (name) => name === "notification_clear" ? cleared : status,
  });
  vm.runInContext(`state = ${JSON.stringify(baseState(status))}; actions.clearNotification('pushplus')`, context);
  await new Promise(setImmediate);
  assert.equal(calls[0].name, "notification_clear");
  assert.equal(input.value, "");
  assert.notEqual(app.innerHTML, "");
});
