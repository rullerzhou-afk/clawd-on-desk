"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { i18n, SUPPORTED_LANGS } = require("../src/i18n");

const ROOT = path.join(__dirname, "..");

function placeholders(value) {
  return Array.from(String(value).matchAll(/\{[^}]+\}/g), (m) => m[0]).sort();
}

function regexEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertLocaleObjectParity(locales, label) {
  const baseKeys = Object.keys(locales.en);
  for (const lang of SUPPORTED_LANGS) {
    assert.ok(locales[lang], `missing ${label} locale: ${lang}`);
    assert.deepStrictEqual(Object.keys(locales[lang]), baseKeys, `${label} locale keys/order mismatch: ${lang}`);
    for (const key of baseKeys) {
      assert.strictEqual(typeof locales[lang][key], typeof locales.en[key], `${label}.${lang}.${key} type mismatch`);
      if (typeof locales.en[key] === "string") {
        assert.deepStrictEqual(
          placeholders(locales[lang][key]),
          placeholders(locales.en[key]),
          `${label}.${lang}.${key} placeholder mismatch`
        );
      } else if (typeof locales.en[key] === "function") {
        assert.strictEqual(
          locales[lang][key].length,
          locales.en[key].length,
          `${label}.${lang}.${key} function arity mismatch`
        );
      }
    }
  }
}

function loadSettingsI18nStrings() {
  const source = fs.readFileSync(path.join(ROOT, "src", "settings-i18n.js"), "utf8");
  const context = {};
  context.globalThis = context;
  vm.runInNewContext(source, context);
  return context.ClawdSettingsI18n.STRINGS;
}

function loadBubbleStrings() {
  const source = fs.readFileSync(path.join(ROOT, "src", "bubble-renderer.js"), "utf8");
  const match = source.match(/const BUBBLE_STRINGS = (\{[\s\S]*?\n\});/);
  assert.ok(match, "bubble-renderer.js should define BUBBLE_STRINGS");
  const context = {};
  vm.runInNewContext(`result = ${match[1]};`, context);
  return context.result;
}

// Renderers outside the settings window resolve t() against src/i18n.js, and t() falls
// back to returning the key itself, so a string filed under settings-i18n.js by mistake
// renders its own name into the UI instead of failing loudly.
function runtimeDictRenderers() {
  const dir = path.join(ROOT, "src");
  const renderers = new Set();
  for (const html of fs.readdirSync(dir).filter((f) => f.endsWith(".html"))) {
    const markup = fs.readFileSync(path.join(dir, html), "utf8");
    const scripts = Array.from(markup.matchAll(/<script[^>]+src="\.?\/?([^"]+\.js)"/g), (m) => m[1]);
    if (scripts.includes("settings-i18n.js")) continue;
    for (const script of scripts) {
      const file = path.join(dir, script);
      if (!fs.existsSync(file)) continue;
      const source = fs.readFileSync(file, "utf8");
      if (/function t\(key\)/.test(source) && /getI18n\(/.test(source)) renderers.add(script);
    }
  }
  return Array.from(renderers);
}

describe("i18n locales", () => {
  it("lists all selectable languages in supported languages", () => {
    assert.deepStrictEqual(SUPPORTED_LANGS, ["en", "zh", "zh-TW", "ko", "ja", "pt-BR", "es"]);
  });

  it("keeps all locale keysets aligned with English", () => {
    assertLocaleObjectParity(i18n, "runtime");
  });

  it("localizes optional Codex hook review notices in every runtime locale", () => {
    for (const lang of SUPPORTED_LANGS) {
      for (const key of ["codexHookHealthOptionalNudgeTitle", "codexHookHealthOptionalNudgeBody"]) {
        assert.strictEqual(typeof i18n[lang][key], "string", `${lang}.${key}`);
        assert.ok(i18n[lang][key].length > 0, `${lang}.${key}`);
      }
      assert.match(i18n[lang].codexHookHealthOptionalNudgeBody, /\/hooks/);
      // Untrusted Interrupt/SessionEnd hooks leave finished chats in the HUD (#1254).
      assert.match(i18n[lang].codexHookHealthOptionalNudgeBody, /HUD/);
    }
  });

  it("localizes structured Codex plan progress in every runtime locale", () => {
    for (const lang of SUPPORTED_LANGS) {
      assert.deepStrictEqual(placeholders(i18n[lang].codexPlanProgress), ["{completed}", "{percent}", "{total}"], lang);
      assert.ok(i18n[lang].codexPlanProgress.trim(), lang);
    }
  });

  it("localizes the DSH desktop open action in every supported language", () => {
    assert.deepStrictEqual(
      Object.fromEntries(SUPPORTED_LANGS.map((lang) => [lang, i18n[lang].dashboardOpenDshDesktop])),
      {
        en: "Open DeepSeek Harness",
        zh: "打开 DeepSeek Harness",
        "zh-TW": "開啟 DeepSeek Harness",
        ko: "DeepSeek Harness 열기",
        ja: "DeepSeek Harness を開く",
        "pt-BR": "Abrir o DeepSeek Harness",
        es: "Abrir DeepSeek Harness",
      }
    );
  });

  it("localizes the completion-source badge tooltip in every supported language", () => {
    assert.strictEqual(i18n.en.sessionStatusBadgeDoneAgentTooltip, "{agent} finished. Open the Dashboard");
    assert.strictEqual(i18n.zh.sessionStatusBadgeDoneAgentTooltip, "{agent} 已完成，点击打开会话面板");
    for (const lang of SUPPORTED_LANGS) {
      const value = i18n[lang].sessionStatusBadgeDoneAgentTooltip;
      assert.strictEqual(typeof value, "string", `${lang}.sessionStatusBadgeDoneAgentTooltip`);
      assert.deepStrictEqual(placeholders(value), ["{agent}"], lang);
      assert.ok(value.trim(), `${lang}.sessionStatusBadgeDoneAgentTooltip must not be empty`);
    }
  });

  it("localizes manual-unread controls and badge tooltips in every supported language", () => {
    assert.strictEqual(i18n.en.sessionMarkUnread, "Mark unread");
    assert.strictEqual(i18n.zh.sessionMarkUnread, "标为未读");
    assert.strictEqual(i18n.en.sessionClearUnread, "Clear unread");
    assert.strictEqual(i18n.zh.sessionClearUnread, "取消未读");
    for (const lang of SUPPORTED_LANGS) {
      for (const key of [
        "sessionMarkUnread",
        "sessionMarkUnreadTitle",
        "sessionClearUnread",
        "sessionClearUnreadTitle",
        "sessionUnreadBadge",
        "sessionStatusBadgeUnreadTooltip",
        "sessionStatusBadgeUnreadAgentTooltip",
      ]) {
        const value = i18n[lang][key];
        assert.strictEqual(typeof value, "string", `${lang}.${key}`);
        assert.ok(value.trim(), `${lang}.${key} must not be empty`);
      }
      assert.deepStrictEqual(placeholders(i18n[lang].sessionStatusBadgeUnreadAgentTooltip), ["{agent}"], lang);
    }
  });

  it("keeps native startup health notices in the runtime dictionary", () => {
    const keys = [
      "feishuApprovalMigrationNudgeTitle",
      "feishuApprovalMigrationNudgeBody",
      "prefsReadFailureNudgeTitle",
      "prefsReadFailureNudgeBody",
      "prefsRecoveredNudgeTitle",
      "prefsRecoveredNudgeBody",
    ];
    for (const lang of SUPPORTED_LANGS) {
      for (const key of keys) {
        assert.strictEqual(typeof i18n[lang][key], "string", `${lang}.${key} should exist`);
        assert.notStrictEqual(i18n[lang][key], key, `${lang}.${key} must not render as its key`);
      }
    }
  });

  it("uses the requested Simplified Chinese desktop-pet recovery wording", () => {
    assert.strictEqual(i18n.zh.bringPetToPrimaryDisplay, "将桌宠拉回主屏");
  });

  it("localizes packaged update download progress in every supported language", () => {
    const settingsStrings = loadSettingsI18nStrings();
    const percentKeys = {
      runtime: ["updateDownloadingPercent", "updateDownloadProgress"],
      settings: ["aboutDownloadingUpdate"],
    };
    for (const lang of SUPPORTED_LANGS) {
      const preparing = i18n[lang].updatePreparing;
      assert.strictEqual(typeof preparing, "string", `${lang}.updatePreparing should exist`);
      assert.notStrictEqual(preparing, "updatePreparing", `${lang}.updatePreparing must not render as its key`);
      assert.ok(!preparing.includes("{percent}"), `${lang}.updatePreparing has no percentage to show`);

      for (const key of percentKeys.runtime) {
        assert.strictEqual(typeof i18n[lang][key], "string", `${lang}.${key} should exist`);
        assert.notStrictEqual(i18n[lang][key], key, `${lang}.${key} must not render as its key`);
        assert.deepStrictEqual(placeholders(i18n[lang][key]), ["{percent}"], `${lang}.${key}`);
      }
      for (const key of percentKeys.settings) {
        assert.strictEqual(typeof settingsStrings[lang][key], "string", `Settings ${lang}.${key} should exist`);
        assert.deepStrictEqual(placeholders(settingsStrings[lang][key]), ["{percent}"], `Settings ${lang}.${key}`);
      }
    }
  });

  it("localizes idle behavior choices and descriptions in every Settings locale", () => {
    const strings = loadSettingsI18nStrings();
    const keys = ["rowIdleBehavior", "idleBehaviorNone", "idleBehaviorRoam", "idleBehaviorActivities",
      "idleBehaviorNoneDesc", "idleBehaviorRoamDesc", "idleBehaviorActivitiesDesc"];
    for (const lang of SUPPORTED_LANGS) {
      for (const key of keys) {
        assert.strictEqual(typeof strings[lang][key], "string", `${lang}.${key}`);
        assert.ok(strings[lang][key].trim(), `${lang}.${key}`);
      }
      for (const key of ["rowFreeRoam", "rowFreeRoamDesc", "rowIdleActivities", "rowIdleActivitiesDesc"]) {
        assert.strictEqual(Object.hasOwn(strings[lang], key), false, `${lang}.${key} is obsolete`);
      }
    }
    assert.deepStrictEqual(keys.map((key) => strings.zh[key]), [
      "空闲时", "原地待机", "自由漫步", "小动作", "只在原地待机、东张西望和打盹。",
      "空闲时在桌面上自由走动，移动鼠标即停止。", "没有 Agent 在运行时，偶尔播放主题里的其他动画。",
    ]);
    assert.deepStrictEqual(keys.slice(0, 4).map((key) => strings.en[key]),
      ["When idle", "Stay put", "Free roam", "Idle activities"]);
  });

  it("keeps Settings locale keysets aligned with English", () => {
    assertLocaleObjectParity(loadSettingsI18nStrings(), "settings");
  });

  it("remote ssh deploy log: every locale labels all deployment steps", () => {
    const strings = loadSettingsI18nStrings();
    const steps = [
      "verify", "mkdir", "check-node", "scp", "host-prefix",
      "install-claude", "install-codex", "install-copilot", "hermes-files",
      "install-hermes", "install-codebuddy", "remote-shell",
      "claude-permission", "cli-probe", "codex-monitor", "connect", "deployment-stamp",
      "dsh-files", "hook-files", "identity", "identity-commit", "install-dsh",
      "isolated-artifacts", "isolated-wrappers", "layout", "legacy-monitor",
      "lock", "lock-release", "preflight", "secure-marker",
    ];
    for (const lang of SUPPORTED_LANGS) {
      for (const step of steps) {
        const key = `remoteSshStep_${step}`;
        assert.strictEqual(typeof strings[lang][key], "string", `${lang}.${key}`);
        assert.ok(strings[lang][key].trim(), `${lang}.${key} must not be empty`);
        assert.notStrictEqual(strings[lang][key], key, `${lang}.${key} must be translated`);
      }
    }
  });

  it("remote ssh deploy log: literal source steps have English labels", () => {
    const strings = loadSettingsI18nStrings();
    const srcDir = path.join(ROOT, "src");
    const steps = new Set();
    for (const file of fs.readdirSync(srcDir).filter((name) => /^remote-ssh-.*\.js$/.test(name))) {
      const source = fs.readFileSync(path.join(srcDir, file), "utf8");
      // Cover literal progress("step", ...) calls and step: "step" fields.
      // Dynamic names (including tuple-driven steps) are not covered.
      const patterns = [/\b(?:progress\s*\(\s*|step\s*:\s*)["']([^"'\r\n]+)["']/g];
      // Only the deploy module's fail(step, ...) emits progress; transport's
      // fail(reason, ...) reports inspection error codes, not step names.
      if (file === "remote-ssh-deploy.js") patterns.push(/\bfail\s*\(\s*["']([^"'\r\n]+)["']/g);
      for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) steps.add(match[1]);
      }
    }
    assert.ok(steps.size > 0, "should find literal Remote SSH steps");
    for (const step of steps) {
      const key = `remoteSshStep_${step}`;
      assert.strictEqual(typeof strings.en[key], "string", `${key} must label a source step`);
      assert.ok(strings.en[key].trim(), `${key} must not be empty`);
    }
  });

  it("DSH remote: every Settings locale explains deployment errors and next steps", () => {
    const strings = loadSettingsI18nStrings();
    const keys = [
      "remoteSshErrDshAssetUploadFailed", "remoteSshErrDshBridgeOwnershipConflict",
      "remoteSshErrDshDesktopAmbiguous", "remoteSshErrDshDesktopUnreadable",
      "remoteSshErrDshHomeAmbiguous", "remoteSshErrDshHomeChanged",
      "remoteSshErrDshInspectionRequired", "remoteSshErrDshInstallFailed",
      "remoteSshErrDshInstallerResultUnknown", "remoteSshErrDshLocalMigrationRequired",
      "remoteSshErrDshProfileUnreadable", "remoteSshErrDshReadbackFailed",
      "remoteSshErrDshVersionUnsupported", "remoteSshErrWindowsDshCleanupIncomplete",
      "remoteSshErrWindowsDshDesktopSessionRequired", "remoteSshWarnDshDiscoveryIncomplete",
      "remoteSshDshBridgeInstalled", "remoteSshDshRestartRequired",
      "remoteSshDshBridgeInstalledRestartRequired",
    ];
    for (const key of keys) {
      assert.strictEqual(new Set(SUPPORTED_LANGS.map((lang) => strings[lang][key])).size,
        SUPPORTED_LANGS.length, key);
      for (const lang of SUPPORTED_LANGS) {
        const locale = strings[lang];
        assert.strictEqual(typeof locale[key], "string", `${lang}.${key}`);
        assert.ok(locale[key].trim(), `${lang}.${key}`);
        assert.doesNotMatch(locale[key], /generation|manifest|junction/i, `${lang}.${key}`);
      }
    }
    for (const lang of SUPPORTED_LANGS) {
      const locale = strings[lang];
      assert.ok(locale.remoteSshErrWindowsDshCleanupIncomplete.includes(locale.remoteSshDeploy), lang);
      assert.ok(locale.remoteSshErrDshInspectionRequired.includes(locale.remoteSshDeploy), lang);
      assert.match(locale.remoteSshErrDshInspectionRequired, /--remote-clear-latch/, lang);
    }
  });

  // A hint that tells people to press a button is only useful if it shows that button's own
  // name. The English text decides which hints name a button.
  it("Settings hints name buttons by the label each locale shows", () => {
    const strings = loadSettingsI18nStrings();
    const en = strings.en;
    const count = (text, part) => text.split(part).length - 1;
    const hintsNaming = (name) => Object.keys(en).filter((key) => (
      typeof en[key] === "string" && en[key] !== name && en[key].includes(name)
    ));

    const deployHints = hintsNaming(en.remoteSshDeploy);
    const fixHints = hintsNaming(`Doctor → ${en.doctorFix}`);
    assert.ok(deployHints.includes("remoteSshProbeNodeMissing"), "English should name the full button too");
    assert.ok(fixHints.length > 0);
    for (const lang of SUPPORTED_LANGS) {
      const locale = strings[lang];
      for (const key of deployHints) {
        // Counted, because one hint can name the button twice and get only one of them right.
        const expected = count(en[key], en.remoteSshDeploy);
        assert.ok(
          count(locale[key], locale.remoteSshDeploy) >= expected,
          `settings.${lang}.${key} should name the "${locale.remoteSshDeploy}" button`,
        );
      }
      for (const key of fixHints) {
        // Only the text after "Doctor" counts: "repair" also appears earlier as a plain word.
        const [, afterDoctor = ""] = locale[key].split("Doctor");
        assert.ok(
          afterDoctor.includes(locale.doctorFix),
          `settings.${lang}.${key} should name the Doctor "${locale.doctorFix}" button`,
        );
      }
      assert.ok(locale.remoteSshConnectWarnNoDeploy.includes(locale.remoteSshConnect), lang);
      if (lang === "en") continue;
      for (const key of [...deployHints, ...fixHints]) {
        assert.doesNotMatch(
          locale[key],
          /Deploy \/ Repair Hooks|→ Fix\b|\bConnect\b/,
          `settings.${lang}.${key} still names a button in English`,
        );
      }
    }
  });

  // Doctor has no Fix button for hooks that only wait for approval in Codex.
  it("sends unapproved Codex hooks to /hooks, not to Doctor", () => {
    const strings = loadSettingsI18nStrings();
    for (const lang of SUPPORTED_LANGS) {
      assert.match(strings[lang].codexHookHealthReasonNeedsReview, /\/hooks/, lang);
      assert.doesNotMatch(strings[lang].codexHookHealthReasonNeedsReview, /Doctor/, lang);
    }
  });

  it("localizes DSH generation changes using the visible integration action names", () => {
    const strings = loadSettingsI18nStrings();
    for (const lang of SUPPORTED_LANGS) {
      const locale = strings[lang];
      assert.strictEqual(typeof locale.dshNoticeGenerationConflict, "string", lang);
      assert.ok(locale.dshNoticeGenerationConflict.includes(locale.agentIntegrationUninstall), lang);
      assert.ok(locale.dshNoticeGenerationConflict.includes(locale.agentIntegrationInstall), lang);
      assert.match(locale.dshNoticeGenerationConflict, /dsh web/, lang);
      assert.doesNotMatch(locale.dshNoticeGenerationConflict, /Doctor|\{message\}/, lang);
    }
  });

  it("describes Codex CLI queue delivery in every Settings locale", () => {
    const strings = loadSettingsI18nStrings();
    for (const lang of SUPPORTED_LANGS) {
      assert.match(
        strings[lang].telegramApprovalDirectSendDesc,
        /Codex Desktop.*Codex CLI/,
        `settings.${lang}.telegramApprovalDirectSendDesc should name both queue routes`,
      );
    }
  });

  it("localizes every Feishu provenance, lookup lifecycle, and persistence outcome", () => {
    const strings = loadSettingsI18nStrings();
    const keys = [
      "feishuApprovalApproverReconfirmationWarning",
      "feishuApprovalPersistenceFailed",
      "feishuApprovalLookupCancel",
      "feishuApprovalLookupCancelling",
      "feishuApprovalLookupCancelFailed",
      "feishuApprovalApproverNotConfigured",
      "feishuApprovalLookupUnsavedCredentials",
      "feishuApprovalLookupInvalidAppId",
      "feishuApprovalLookupCredentialProvenanceUnknown",
      "feishuApprovalLookupCredentialPlatformMismatch",
      "feishuApprovalLookupApproverProvenanceUnknown",
      "feishuApprovalLookupApproverBindingIncomplete",
      "feishuApprovalLookupApproverPlatformMismatch",
      "feishuApprovalLookupApproverAppMismatch",
      "feishuApprovalLookupRequiresOpenId",
      "feishuApprovalLookupCancelled",
      "feishuApprovalLookupSuperseded",
      "feishuApprovalLookupCredentialsChanged",
    ];
    for (const lang of SUPPORTED_LANGS) {
      for (const key of keys) {
        assert.equal(typeof strings[lang][key], "string", `${lang}.${key} must exist`);
        assert.notEqual(strings[lang][key].trim(), "", `${lang}.${key} must not be empty`);
      }
    }
  });

  // #895: the Agents-tab catalog also holds agents the detector never examined —
  // claude-code and codex are skipped outright — so a title that asserts "not
  // detected" is a claim Clawd cannot make. A user with Codex genuinely
  // installed saw it filed under 未检测到 and concluded detection was broken.
  // Asserted against the real bundle: the renderer suite stubs its own inline
  // ClawdSettingsI18n, so a regression here would otherwise stay invisible.
  it("keeps the Agents catalog title free of detection claims in every locale", () => {
    const strings = loadSettingsI18nStrings();
    assert.deepStrictEqual(
      Object.fromEntries(SUPPORTED_LANGS.map((lang) => [lang, strings[lang].agentSectionUnavailable])),
      {
        en: "More supported tools",
        zh: "其他支持的工具",
        "zh-TW": "其他支援的工具",
        ko: "지원되는 기타 도구",
        ja: "その他の対応ツール",
        "pt-BR": "Outras ferramentas compatíveis",
        es: "Otras herramientas compatibles",
      }
    );
    // The sibling section IS a detection claim and must keep saying so.
    for (const lang of SUPPORTED_LANGS) {
      assert.notStrictEqual(
        strings[lang].agentSectionUnavailable,
        strings[lang].agentSectionRecommended,
        `${lang}: catalog and detected-locally titles must stay distinct`
      );
    }
  });

  it("distinguishes missing approver configuration in every Settings locale", () => {
    const strings = loadSettingsI18nStrings();
    assert.deepStrictEqual(
      Object.fromEntries(SUPPORTED_LANGS.map((lang) => [lang, strings[lang].feishuApprovalApproverNotConfigured])),
      {
        en: "No approver is configured yet.",
        zh: "尚未配置审批人。",
        "zh-TW": "尚未設定審批人。",
        ko: "아직 승인자가 설정되지 않았습니다.",
        ja: "承認者がまだ設定されていません。",
        "pt-BR": "Nenhum aprovador foi configurado ainda.",
        es: "Todavía no se configuró ningún aprobador.",
      },
    );
  });

  it("provides non-empty macOS menu bar and Dock recovery strings in every Settings locale", () => {
    const settings = loadSettingsI18nStrings();
    const keys = [
      "rowShowInMenuBar",
      "rowShowInMenuBarDesc",
      "rowShowInDock",
      "rowShowInDockDesc",
    ];
    for (const lang of SUPPORTED_LANGS) {
      for (const key of keys) {
        assert.strictEqual(typeof settings[lang][key], "string", `settings.${lang}.${key} should be a string`);
        assert.ok(settings[lang][key].trim(), `settings.${lang}.${key} should not be empty`);
      }
    }
  });

  it("localizes the unconfigured Feishu credential draft Clear action", () => {
    const strings = loadSettingsI18nStrings();
    assert.deepStrictEqual(
      Object.fromEntries(SUPPORTED_LANGS.map((lang) => [lang, strings[lang].feishuApprovalClearSecretsDraft])),
      {
        en: "Clear",
        zh: "清空",
        "zh-TW": "清除",
        ko: "지우기",
        ja: "クリア",
        "pt-BR": "Limpar",
        es: "Borrar",
      },
    );
  });

  it("uses exact credential replacement confirmation copy in every Settings locale", () => {
    const strings = loadSettingsI18nStrings();
    const expected = {
      en: {
        feishuApprovalSecretsReplaceHintHtml: "For the same App, blank Verification Token and Encrypt Key fields keep their saved values. Replacing the App clears those blank fields after confirmation.",
        feishuApprovalCredentialsReplaceConfirmTitle: "Replace the saved app credentials?",
        feishuApprovalCredentialsReplaceConfirmDetail: "This changes the saved App identity. Blank Verification Token and Encrypt Key fields will be cleared. Continue?",
        feishuApprovalCredentialsReplaceConfirmAction: "Replace credentials",
      },
      zh: {
        feishuApprovalSecretsReplaceHintHtml: "同一应用下，Verification Token 和 Encrypt Key 留空会保留已保存值；更换应用时，确认后会清除留空字段。",
        feishuApprovalCredentialsReplaceConfirmTitle: "替换已保存的应用凭证？",
        feishuApprovalCredentialsReplaceConfirmDetail: "这会更改已保存的应用身份。留空的 Verification Token 和 Encrypt Key 将被清除。是否继续？",
        feishuApprovalCredentialsReplaceConfirmAction: "替换凭证",
      },
      "zh-TW": {
        feishuApprovalSecretsReplaceHintHtml: "同一應用下，Verification Token 和 Encrypt Key 留空會保留已儲存值；更換應用時，確認後會清除留空欄位。",
        feishuApprovalCredentialsReplaceConfirmTitle: "取代已儲存的應用憑證？",
        feishuApprovalCredentialsReplaceConfirmDetail: "這會變更已儲存的應用身分。留空的 Verification Token 和 Encrypt Key 將被清除。是否繼續？",
        feishuApprovalCredentialsReplaceConfirmAction: "取代憑證",
      },
      ko: {
        feishuApprovalSecretsReplaceHintHtml: "같은 앱에서는 Verification Token 및 Encrypt Key를 비워 두면 저장된 값을 유지합니다. 앱을 교체하면 확인 후 비워 둔 필드가 지워집니다.",
        feishuApprovalCredentialsReplaceConfirmTitle: "저장된 앱 자격 증명을 교체할까요?",
        feishuApprovalCredentialsReplaceConfirmDetail: "저장된 앱의 식별 정보가 변경됩니다. 비워 둔 Verification Token 및 Encrypt Key 필드는 삭제됩니다. 계속할까요?",
        feishuApprovalCredentialsReplaceConfirmAction: "자격 증명 교체",
      },
      ja: {
        feishuApprovalSecretsReplaceHintHtml: "同じアプリでは、Verification Token と Encrypt Key を空欄にすると保存済みの値が維持されます。アプリを置き換える場合は、確認後に空欄の項目が消去されます。",
        feishuApprovalCredentialsReplaceConfirmTitle: "保存済みのアプリ認証情報を置き換えますか？",
        feishuApprovalCredentialsReplaceConfirmDetail: "保存済みのアプリの識別情報が変更されます。空欄の Verification Token と Encrypt Key は消去されます。続行しますか？",
        feishuApprovalCredentialsReplaceConfirmAction: "認証情報を置き換える",
      },
      "pt-BR": {
        feishuApprovalSecretsReplaceHintHtml: "No mesmo app, deixar o Verification Token e a Encrypt Key em branco mantém os valores salvos. Ao substituir o app, esses campos em branco serão limpos após a confirmação.",
        feishuApprovalCredentialsReplaceConfirmTitle: "Substituir as credenciais salvas do app?",
        feishuApprovalCredentialsReplaceConfirmDetail: "Isso altera a identidade salva do app. Os campos Verification Token e Encrypt Key deixados em branco serão limpos. Deseja continuar?",
        feishuApprovalCredentialsReplaceConfirmAction: "Substituir credenciais",
      },
      es: {
        feishuApprovalSecretsReplaceHintHtml: "Para la misma aplicación, dejar vacíos Verification Token y Encrypt Key conserva los valores guardados. Al reemplazar la aplicación, esos campos vacíos se borrarán después de la confirmación.",
        feishuApprovalCredentialsReplaceConfirmTitle: "¿Reemplazar las credenciales guardadas de la aplicación?",
        feishuApprovalCredentialsReplaceConfirmDetail: "Esto cambia la identidad guardada de la aplicación. Se borrarán los campos Verification Token y Encrypt Key que estén vacíos. ¿Continuar?",
        feishuApprovalCredentialsReplaceConfirmAction: "Reemplazar credenciales",
      },
    };
    for (const lang of SUPPORTED_LANGS) {
      assert.deepStrictEqual(
        Object.fromEntries(Object.keys(expected[lang]).map((key) => [key, strings[lang][key]])),
        expected[lang],
        lang,
      );
    }
  });

  it("keeps Step 2 Feishu approver copy email-first in every locale", () => {
    const strings = loadSettingsI18nStrings();
    const expected = {
      en: {
        label: "{brand} approver email or user ID",
        hint: "Enter an email to look up open_id automatically; or pick a type and paste an ID.",
      },
      zh: {
        label: "审批人（{brand}邮箱或用户 ID）",
        hint: "填邮箱会自动查 open_id；也可以选类型直接贴 ID。",
      },
      "zh-TW": {
        label: "審批人（{brand}電子郵件或使用者 ID）",
        hint: "填電子郵件會自動查詢 open_id；也可以選類型直接貼上 ID。",
      },
      ko: {
        label: "승인자 ({brand} 이메일 또는 사용자 ID)",
        hint: "이메일을 입력하면 open_id를 자동으로 조회합니다. 또는 유형을 선택해 ID를 바로 붙여넣으세요.",
      },
      ja: {
        label: "承認者（{brand} のメールアドレスまたはユーザー ID）",
        hint: "メールアドレスを入力すると open_id を自動検索します。または種類を選んで ID を貼り付けてください。",
      },
      "pt-BR": {
        label: "Aprovador ({brand} e-mail ou user ID)",
        hint: "Digite um e-mail para consultar o open_id automaticamente; ou escolha um tipo e cole um ID.",
      },
      es: {
        label: "Aprobador (correo o ID de usuario de {brand})",
        hint: "Introduce un correo para buscar el open_id automáticamente; o elige un tipo y pega un ID.",
      },
    };

    for (const [lang, values] of Object.entries(expected)) {
      assert.equal(strings[lang].feishuApprovalApproverLabel, values.label, `${lang} label`);
      assert.equal(strings[lang].feishuApprovalApproverHintHtml, values.hint, `${lang} hint`);
    }
  });

  it("keeps permission bubble locale keysets aligned with English", () => {
    assertLocaleObjectParity(loadBubbleStrings(), "bubble");
  });

  it("keeps main-process Settings dialog strings available for every supported language", () => {
    const settingsIpcSource = fs.readFileSync(path.join(ROOT, "src", "settings-ipc.js"), "utf8");
    const animationOverridesSource = fs.readFileSync(
      path.join(ROOT, "src", "settings-animation-overrides-main.js"),
      "utf8"
    );
    for (const [name, source] of [
      ["SOUND_OVERRIDE_DIALOG_STRINGS", settingsIpcSource],
      ["ANIMATION_OVERRIDES_EXPORT_DIALOG_STRINGS", animationOverridesSource],
      ["REMOVE_THEME_DIALOG_STRINGS", settingsIpcSource],
    ]) {
      const start = source.indexOf(`const ${name} = {`);
      assert.notStrictEqual(start, -1, `missing ${name}`);
      const end = source.indexOf("\n};", start);
      assert.notStrictEqual(end, -1, `unterminated ${name}`);
      const block = source.slice(start, end);
      for (const lang of SUPPORTED_LANGS) {
        const escapedLang = regexEscape(lang);
        assert.match(block, new RegExp(`\\n\\s*(?:"${escapedLang}"|${escapedLang}):`), `${name} missing ${lang}`);
      }
    }
  });

  it("keeps every renderer t(\"key\") literal resolvable in the runtime locale", () => {
    const renderers = runtimeDictRenderers();
    for (const known of ["session-hud-renderer.js", "dashboard-renderer.js"]) {
      assert.ok(renderers.includes(known), `renderer discovery missed ${known}`);
    }
    for (const file of renderers) {
      const source = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
      // the lookbehind drops method calls like obj.t("x")
      const keys = new Set(
        Array.from(source.matchAll(/(?<![\w$.])t\(\s*"([A-Za-z0-9_]+)"\s*\)/g), (m) => m[1])
      );
      // a key picked by a ternary reaches t() as t(tipKey), never as a literal, so pull the
      // strings out of any *Key identifier that t() is actually called with
      for (const [, ident, rhs] of source.matchAll(/\b(\w+Key)\b\s*=\s*([^;]+);/g)) {
        if (!new RegExp(`(?<![\\w$.])t\\(\\s*${ident}\\s*\\)`).test(source)) continue;
        for (const [, key] of rhs.matchAll(/"([A-Za-z0-9_]+)"/g)) keys.add(key);
      }
      assert.ok(keys.size, `${file} should call t() with literal keys`);
      for (const key of keys) {
        assert.ok(key in i18n.en, `${file}: i18n key "${key}" is missing from src/i18n.js`);
      }
    }
  });

  // Keys reached through a lookup table (t(entry.key)) are invisible to the scan above, so
  // rather than trace dataflow, treat any Settings-only key name appearing in a runtime
  // renderer as misfiled. Keys resolved purely at runtime from main-process payloads never
  // appear as literals here, so they stay out of scope.
  it("keeps renderers clear of keys that only exist in the Settings locale", () => {
    const settings = loadSettingsI18nStrings();
    for (const file of runtimeDictRenderers()) {
      const source = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
      const literals = new Set(Array.from(source.matchAll(/"([A-Za-z][A-Za-z0-9_]{2,})"/g), (m) => m[1]));
      for (const literal of literals) {
        if (literal in settings.en && !(literal in i18n.en)) {
          assert.fail(`${file}: "${literal}" resolves only in settings-i18n.js, which this window never loads`);
        }
      }
    }
  });

  // Parity passes on "1 ativas" — the key and the placeholder are both there,
  // only the grammar is wrong. Portuguese inflects for number, so these pin the
  // rendered text at 1 and at N.
  it("inflects pt-BR count strings whose locale entry is a function", () => {
    const pt = loadSettingsI18nStrings()["pt-BR"];

    assert.strictEqual(pt.doctorAgentSummaryAttention(1), "1 precisa de atenção");
    assert.strictEqual(pt.doctorAgentSummaryAttention(4), "4 precisam de atenção");
    assert.strictEqual(pt.doctorAgentSummarySkipped(1), "1 ignorado");
    assert.strictEqual(pt.doctorAgentSummarySkipped(4), "4 ignorados");

    const oneOfEach = pt.toastCodexPetsRefreshOk(1, 1, 1, 1, 1, false);
    assert.match(oneOfEach, /1 novo, 1 atualizado, 1 sem mudança, 1 removido, 1 inválido/);
    const manyOfEach = pt.toastCodexPetsRefreshOk(2, 2, 2, 2, 2, false);
    assert.match(manyOfEach, /2 novos, 2 atualizados, 2 sem mudança, 2 removidos, 2 inválidos/);

    assert.match(pt.toastAnimOverridesExportOk(1, "/tmp/o.json"), /\b1 tema\b/);
    assert.match(pt.toastAnimOverridesExportOk(2, "/tmp/o.json"), /\b2 temas\b/);
    assert.match(pt.toastAnimOverridesImportOk(1), /\b1 tema\b/);
    assert.match(pt.toastAnimOverridesImportOk(2), /\b2 temas\b/);
  });

  it("keeps pt-BR count strings number-invariant where the locale entry is a plain string", () => {
    const settings = loadSettingsI18nStrings()["pt-BR"];
    const runtime = i18n["pt-BR"];

    // [template, placeholder, rendered at 1, rendered at 4]
    const cases = [
      [runtime.dashboardCount, "{n}", "1 em atividade", "4 em atividade"],
      [runtime.sessionHudActive, "{n}", "1 em atividade", "4 em atividade"],
      [runtime.sessionHudOtherActive, "{n}", "mais 1 em atividade", "mais 4 em atividade"],
      [settings.doctorIssueCount, "{count}", "1 problema(s)", "4 problema(s)"],
    ];
    for (const [template, placeholder, one, many] of cases) {
      assert.strictEqual(template.replace(placeholder, "1"), one);
      assert.strictEqual(template.replace(placeholder, "4"), many);
    }

    // Counted toasts: the participle must not commit to a number.
    for (const [template, tokens] of [
      [settings.toastAgentInstallHintPartial, ["{success}", "{failed}"]],
      [settings.toastAgentCleanupHintPartial, ["{success}", "{failed}"]],
      [settings.toastAgentInstallHintPartialSkipped, ["{success}"]],
    ]) {
      let rendered = template;
      for (const token of tokens) rendered = rendered.replace(token, "1");
      assert.match(rendered, /\(s\)/, `expected invariant wording at a count of 1: ${rendered}`);
    }

    // Appended after a name list that can hold a single agent.
    assert.strictEqual(settings.doctorAgentSummaryNeedsAttention, "precisa(m) de atenção");
  });

  it("keeps Spanish runtime count strings grammatical at one and many", () => {
    const es = i18n.es;
    const cases = [
      [es.dashboardCount, "1 en actividad", "4 en actividad"],
      [es.sessionHudActive, "1 en actividad", "4 en actividad"],
      [es.sessionHudOtherActive, "1 más en actividad", "4 más en actividad"],
    ];
    for (const [template, one, many] of cases) {
      assert.strictEqual(template.replace("{n}", "1"), one);
      assert.strictEqual(template.replace("{n}", "4"), many);
    }
  });

  it("inflects Spanish Settings count strings", () => {
    const es = loadSettingsI18nStrings().es;
    assert.strictEqual(es.doctorAgentSummaryAttention(1), "1 requiere atención");
    assert.strictEqual(es.doctorAgentSummaryAttention(4), "4 requieren atención");
    assert.strictEqual(es.doctorAgentSummarySkipped(1), "1 omitido");
    assert.strictEqual(es.doctorAgentSummarySkipped(4), "4 omitidos");

    const oneOfEach = es.toastCodexPetsRefreshOk(1, 1, 1, 1, 1, false);
    assert.match(oneOfEach, /1 nuevo, 1 actualizado, 1 sin cambios, 1 eliminado, 1 inválido/);
    const manyOfEach = es.toastCodexPetsRefreshOk(2, 2, 2, 2, 2, false);
    assert.match(manyOfEach, /2 nuevos, 2 actualizados, 2 sin cambios, 2 eliminados, 2 inválidos/);
  });

  it("keeps Spanish plain count strings number-invariant", () => {
    const es = loadSettingsI18nStrings().es;
    assert.strictEqual(es.doctorIssueCount.replace("{count}", "1"), "Problemas: 1");
    assert.strictEqual(es.doctorIssueCount.replace("{count}", "4"), "Problemas: 4");

    for (const [template, one, many] of [
      [es.toastAgentInstallHintPartialSkipped, "Instalaciones completadas: 1.", "Instalaciones completadas: 4."],
      [es.toastAgentInstallHintPartial, "Instalaciones completadas: 1; con error: 1.", "Instalaciones completadas: 4; con error: 4."],
      [es.toastAgentCleanupHintPartial, "Eliminaciones completadas: 1; con error: 1.", "Eliminaciones completadas: 4; con error: 4."],
    ]) {
      const render = (count) => template
        .replace("{success}", String(count))
        .replace("{failed}", String(count));
      assert.match(render(1), new RegExp(`^${regexEscape(one)}`));
      assert.match(render(4), new RegExp(`^${regexEscape(many)}`));
    }

    assert.strictEqual(
      es.toastAgentInstallHintPartialSkipped
        .replace("{success}", "1")
        .replace("{agents}", "Codex y Kimi Code"),
      "Instalaciones completadas: 1. No se encontró instalación local de Codex y Kimi Code."
    );
  });

  it("keeps Spanish Settings copy aligned with product semantics changed since the original locale contribution", () => {
    const es = loadSettingsI18nStrings().es;
    const expected = {
      sidebarAnimOverrides: "Animación y sonido",
      sidebarRemoteSsh: "Hosts SSH",
      permissionsChannelsIntro: "Los globos locales de permiso siguen apareciendo; al conectar un canal, la misma solicitud también se envía allí y gana la primera respuesta. Los secretos se guardan en este equipo, fuera de las preferencias.",
      telegramApprovalCardStarting: "Conectando con la aprobación nativa de Telegram…",
      telegramApprovalCardFailed: "La verificación nativa de Telegram falló. Corrige la configuración o vuelve a intentarlo.",
      telegramApprovalCompletionOutput: "Notificación de finalización",
      telegramApprovalCompletionOutputDesc: "Envía un mensaje a Telegram cuando termine una tarea. «Incluir respuesta completa» también envía la última respuesta del asistente, que puede contener código, rutas u otra información sensible.",
      telegramApprovalCompletionOutput_off: "Solo aviso",
      telegramApprovalCompletionOutput_full: "Incluir respuesta completa",
      telegramApprovalCompletionOutputFullConfirm: "Clawd incluirá la respuesta final completa del asistente en las notificaciones de finalización de Telegram. Las respuestas pueden contener código, contenido de archivos, rutas u otra información sensible.",
      remoteSshTitle: "Hosts SSH",
      remoteSshFieldAutoStartCodex: "Iniciar la supervisión de respaldo de Codex al conectar",
      remoteSshConnectWarnNoDeploy: "Los hooks no están desplegados para este destino. Ejecuta primero Desplegar / Reparar hooks; Conectar permanecerá desactivado hasta que el despliegue esté listo.",
      agentsSubtitle: "Una vez conectada, la mascota sigue el trabajo de la herramienta y muestra sus aprobaciones. Expande una tarjeta para ajustarla.",
      shortcutLabelPetReveal: "Clic en la mascota: Mostrar superposiciones de la mascota",
      bubbleNotificationDesc: "El interruptor controla los avisos pasivos de Codex / Kimi Code. Los segundos fijan el límite máximo de cierre automático; estados de sesión posteriores pueden descartarlo antes. 0 los oculta.",
      langChinese: "简体中文",
      langTraditionalChinese: "繁體中文",
      themeSubtitle: "Elige y personaliza tu mascota de escritorio.",
      animOverridesTitle: "Animación y sonido",
    };
    for (const [key, value] of Object.entries(expected)) {
      assert.strictEqual(es[key], value, key);
    }

    assert.ok(es.remoteSshErrForwardFailed.startsWith("El puerto remoto no está disponible. Inténtalo de nuevo más tarde. Si cambias el puerto de reenvío remoto (23333-23337), ejecuta Desplegar / Reparar hooks antes de conectarte."));
    assert.ok(es.remoteSshErrForwardFailed.endsWith(es.remoteSshGatewayHelp));
    assert.match(es.remoteSshGatewayHelp, /selecciona.*guarda.*ejecuta/);
    assert.strictEqual(es.remoteSshDeploy, "Desplegar / Reparar hooks");
    for (const key of [
      "remoteSshRuntimeModeChanged",
      "remoteSshForceRevokeAllConfirm",
      "remoteSshForceRevokeSuccess",
      "remoteSshErrSecureIdentityMissing",
      "remoteSshErrDeploymentRequired",
    ]) {
      assert.match(es[key], /Desplegar \/ Reparar hooks/, `${key} should name the visible action exactly`);
      assert.doesNotMatch(es[key], /Instalar \/ reparar hooks/, `${key} should not name a missing action`);
    }
  });

  it("keeps Codex Pet main dialog strings available for every supported language", () => {
    const source = fs.readFileSync(path.join(ROOT, "src", "codex-pet-main.js"), "utf8");
    for (const name of ["getImportDialogStrings", "getRemovalDialogStrings"]) {
      const start = source.indexOf(`function ${name}()`);
      assert.notStrictEqual(start, -1, `missing ${name}`);
      const end = source.indexOf("\n  async function", start);
      assert.notStrictEqual(end, -1, `unterminated ${name}`);
      const block = source.slice(start, end);
      for (const lang of SUPPORTED_LANGS) {
        const escapedLang = regexEscape(lang);
        assert.match(block, new RegExp(`\\n\\s*(?:"${escapedLang}"|${escapedLang}):`), `${name} missing ${lang}`);
      }
    }
  });

  it("explains selected quota providers without data in every supported language", () => {
    const strings = loadSettingsI18nStrings();
    for (const lang of SUPPORTED_LANGS) {
      const text = strings[lang].quotaRingProviderNoData;
      assert.strictEqual(typeof text, "string", lang);
      assert.ok(text.trim(), lang);
    }
    assert.strictEqual(strings.zh.quotaRingProviderNoData, "当前没有额度数据。");
  });

});
