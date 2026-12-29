import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { harness } from "./ui-harness.mjs";
import { zh } from "../src/locales/zh.js";
import { en } from "../src/locales/en.js";

const tick = () => new Promise(setImmediate);

function mainFixture({ handlers = {}, extra = {} } = {}) {
  const calls = [];
  const confirms = [];
  const pwCalls = [];
  const invoke = async (command, args = {}) => {
    calls.push({ command, args });
    if (handlers[command]) return handlers[command](args);
    if (command === "export_zcode2api_pick_path") {
      return { picked: true, path: "/tmp/account.json", name: "Acct" };
    }
    if (command === "export_zcode2api_finalize") {
      return { saved: true, path: args.path, count: 1 };
    }
    throw new Error(`unexpected invoke: ${command}`);
  };
  const fixture = harness("main.js", invoke, {
    openConfirmModal: (opts) => confirms.push(opts),
    openPwModal: (...args) => pwCalls.push(args),
    ...extra,
  });
  return { ...fixture, calls, confirms, pwCalls };
}

function setMainState(fixture, accounts = [{ id: "acct-1", name: "Acct" }]) {
  fixture.run(`state = { accounts: ${JSON.stringify(accounts)}, auto_claim: false, scheduled_claim_enabled: false, language: "en" };`);
}

test("menu_keeps_encrypted_and_adds_plain_export", () => {
  const menus = [];
  const fixture = mainFixture({
    extra: { openMenu: (items) => menus.push(items) },
  });
  setMainState(fixture);
  fixture.run('actions.openAcctMenu("acct-1", "menu-btn");');
  assert.equal(menus.length, 1);
  const labels = menus[0].filter((item) => typeof item === "object").map((item) => item.label);
  assert.ok(labels.includes("acct.menu.export"));
  assert.ok(labels.includes("acct.menu.exportPlain"));
});

test("single_plain_export_confirms_danger_then_finalizes_without_password_modal", async () => {
  const fixture = mainFixture();
  setMainState(fixture);
  await fixture.run('actions.exportOnePlain("acct-1")');
  await tick();
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].command, "export_zcode2api_pick_path");
  assert.equal(fixture.calls[0].args.id, "acct-1");
  assert.equal(fixture.confirms.length, 1);
  const confirm = fixture.confirms[0];
  assert.equal(confirm.kind, "danger");
  assert.match(confirm.title, /Acct/);
  assert.match(confirm.desc, /\/tmp\/account\.json/);
  assert.equal(fixture.pwCalls.length, 0);

  await confirm.onYes();
  await tick();
  assert.deepEqual(
    fixture.calls.map((c) => c.command),
    ["export_zcode2api_pick_path", "export_zcode2api_finalize"],
  );
  assert.equal(fixture.calls[1].command, "export_zcode2api_finalize");
  assert.equal(fixture.calls[1].args.path, "/tmp/account.json");
  assert.equal(fixture.calls[1].args.id, "acct-1");
  assert.ok(fixture.toasts.some((t) => t[0].startsWith("z2a.exportedToast") && t[1] === "ok"));
  assert.equal(fixture.pwCalls.length, 0);
});

test("single_plain_export_cancel_does_not_confirm_or_finalize", async () => {
  const fixture = mainFixture({
    handlers: { export_zcode2api_pick_path: () => ({ picked: false }) },
  });
  setMainState(fixture);
  await fixture.run('actions.exportOnePlain("acct-1")');
  await tick();
  assert.deepEqual(
    fixture.calls.map((c) => c.command),
    ["export_zcode2api_pick_path"],
  );
  assert.equal(fixture.confirms.length, 0);
  assert.equal(fixture.pwCalls.length, 0);
  assert.ok(fixture.toasts.some((t) => t[0] === "m.exportCanceled"));
});

test("single_plain_export_finalize_failure_toasts_error", async () => {
  const fixture = mainFixture({
    handlers: {
      export_zcode2api_finalize: () => Promise.reject("account conversion failed"),
    },
  });
  setMainState(fixture);
  await fixture.run('actions.exportOnePlain("acct-1")');
  await tick();
  await fixture.confirms[0].onYes();
  await tick();
  assert.ok(fixture.toasts.some((t) => t[0] === "account conversion failed" && t[1] === "err"));
  assert.equal(fixture.pwCalls.length, 0);
});

function loadSettings({ invokeImpl } = {}) {
  const calls = [];
  const confirms = [];
  const pwCalls = [];
  const toasts = [];
  const app = { innerHTML: "" };
  const document = {
    getElementById: () => app,
    querySelector: () => null,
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
    invoke: async (name, args) => {
      calls.push({ name, args });
      return invokeImpl ? invokeImpl(name, args) : {};
    },
    emit: async () => {},
    listen: () => {},
    t: (key, data) => (data ? `${key}:${JSON.stringify(data)}` : key),
    init() {},
    lang: () => "zh",
    localeTag: () => "zh-CN",
    stripErr: String,
    esc: (value) => String(value).replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
    ic: () => "",
    toast: (...args) => toasts.push(args),
    openPwModal: (...args) => pwCalls.push(args),
    openConfirmModal: (opts) => confirms.push(opts),
    openMenu() {},
    installDelegation() {},
    dismissSplash() {},
    confirm: () => true,
    nextOccurrence: () => Date.now() + 1000,
    parseTime: () => ({ hours: 21, minutes: 0 }),
    checkAppUpdate: async () => null,
    bindUpdateProgress() {},
    confirmAndInstall() {},
  });
  let source = readFileSync(new URL("../src/settings.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "");
  source = source.slice(0, source.lastIndexOf("(async () => {"));
  vm.runInContext(source, context, { filename: "settings.js" });
  return { app, context, calls, confirms, pwCalls, toasts };
}

function baseState() {
  return {
    accounts: [{ id: "a1", name: "A" }, { id: "a2", name: "B" }],
    language: "zh",
    launch_after_switch: true,
    close_to_tray: true,
    hot_switch: false,
    scheduled_claim_enabled: false,
    scheduled_claim_weekday: 5,
    scheduled_claim_time: "21:00",
    auth_proxy_on: false,
    auth_proxy_url: "",
    gateway_enabled: false,
    gateway_running: false,
    gateway_port: 8718,
    gateway_key_set: false,
    captcha_solver_python: "",
    captcha_solver_script: "",
    zcode_path: "",
    notification_status: [],
  };
}

test("settings_plain_export_button_and_danger_confirmation", async () => {
  const { app, context, calls, confirms, pwCalls, toasts } = loadSettings({
    invokeImpl: async (name, args) => {
      if (name === "export_all_zcode2api_pick_path") {
        return { picked: true, path: "/tmp/all.json", count: 2 };
      }
      if (name === "export_all_zcode2api_finalize") {
        return { saved: true, path: args.path, count: 2 };
      }
      throw new Error(`unexpected invoke: ${name}`);
    },
  });
  vm.runInContext(`state = ${JSON.stringify(baseState())}; render()`, context);
  assert.match(app.innerHTML, /actions\.exportAllPlain\(\)/);
  assert.match(app.innerHTML, /s\.exportAllPlainBtn/);
  assert.match(app.innerHTML, /actions\.exportAll\(\)/);

  await vm.runInContext("actions.exportAllPlain()", context);
  await tick();
  assert.deepEqual(calls.map((c) => c.name), ["export_all_zcode2api_pick_path"]);
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].kind, "danger");
  assert.match(confirms[0].title, /count/);
  assert.match(confirms[0].desc, /\/tmp\/all\.json/);
  assert.equal(pwCalls.length, 0);

  await confirms[0].onYes();
  await tick();
  assert.deepEqual(
    calls.map((c) => c.name),
    ["export_all_zcode2api_pick_path", "export_all_zcode2api_finalize"],
  );
  assert.equal(calls[1].name, "export_all_zcode2api_finalize");
  assert.equal(calls[1].args.path, "/tmp/all.json");
  assert.ok(toasts.some((t) => t[0].startsWith("z2a.exportedAllToast") && t[1] === "ok"));
  assert.equal(pwCalls.length, 0);
});

test("settings_plain_export_cancel_does_not_confirm_or_finalize", async () => {
  const { context, calls, confirms, toasts } = loadSettings({
    invokeImpl: async () => ({ picked: false }),
  });
  vm.runInContext(`state = ${JSON.stringify(baseState())};`, context);
  await vm.runInContext("actions.exportAllPlain()", context);
  await tick();
  assert.deepEqual(calls.map((c) => c.name), ["export_all_zcode2api_pick_path"]);
  assert.equal(confirms.length, 0);
  assert.ok(toasts.some((t) => t[0] === "m.exportCanceled"));
});

test("plain_export_copy_warns_about_plaintext_credentials", () => {
  for (const dict of [zh, en]) {
    for (const key of [
      "acct.menu.exportPlain",
      "s.exportAllPlainBtn",
      "z2a.confirmTitleOne",
      "z2a.confirmTitleAll",
      "z2a.confirmDesc",
      "z2a.confirmYes",
      "z2a.exportedToast",
      "z2a.exportedToastDetail",
      "z2a.exportedAllToast",
    ]) {
      assert.equal(typeof dict[key], "string", `missing ${key}`);
    }
    assert.match(dict["z2a.confirmDesc"], /\{path\}/);
    assert.match(dict["z2a.confirmDesc"], /zcode2api/i);
    assert.match(dict["acct.menu.exportPlain"], /zcode2api/i);
    assert.match(dict["s.exportAllPlainBtn"], /zcode2api/i);
  }
  assert.match(zh["z2a.confirmDesc"], /明文/);
  assert.match(zh["z2a.confirmDesc"], /凭据/);
  assert.match(zh["z2a.confirmDesc"], /删除/);
  assert.match(en["z2a.confirmDesc"], /plaintext/i);
  assert.match(en["z2a.confirmDesc"], /credential/i);
  assert.match(en["z2a.confirmDesc"], /delete/i);
});
