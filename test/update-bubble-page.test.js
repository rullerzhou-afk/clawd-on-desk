"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { describe, it } = require("node:test");

const BUBBLE_HTML_PATH = path.join(__dirname, "..", "src", "update-bubble.html");

class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.disabled = false;
    this.offsetHeight = 200;
    this._text = "";
    this._innerHTML = "";
    this._classes = new Set();
    this._handlers = new Map();
    this.classList = {
      add: (...names) => { for (const name of names) this._classes.add(name); },
      remove: (...names) => { for (const name of names) this._classes.delete(name); },
      contains: (name) => this._classes.has(name),
      toggle: (name, force) => {
        const enabled = typeof force === "boolean" ? force : !this._classes.has(name);
        if (enabled) this._classes.add(name);
        else this._classes.delete(name);
      },
    };
  }

  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value); }

  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) {
    this._innerHTML = String(value);
    this.children = [];
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  addEventListener(type, handler) {
    const handlers = this._handlers.get(type) || [];
    handlers.push(handler);
    this._handlers.set(type, handlers);
  }

  click() {
    for (const handler of this._handlers.get("click") || []) handler();
  }

  querySelectorAll(selector) {
    if (selector !== "button") throw new Error(`Unsupported selector: ${selector}`);
    return this.children.filter((child) => child.tagName === "BUTTON");
  }

  querySelector(selector) {
    const match = /^\[data-action-id="([^"]+)"\]$/.exec(selector);
    if (!match) throw new Error(`Unsupported selector: ${selector}`);
    return this.children.find((child) => child.dataset.actionId === match[1]) || null;
  }
}

function loadBubblePage() {
  const html = fs.readFileSync(BUBBLE_HTML_PATH, "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(script, "the bubble page must keep its inline script");

  const elements = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) elements.set(id, new FakeElement());
  const callbacks = {};
  const reportedHeights = [];
  const window = {
    updateBubbleAPI: {
      onShow: (callback) => { callbacks.show = callback; },
      onHide: (callback) => { callbacks.hide = callback; },
      onProgress: (callback) => { callbacks.progress = callback; },
      onCopyResult: (callback) => { callbacks.copyResult = callback; },
      reportHeight: (height) => reportedHeights.push(height),
    },
  };

  vm.runInNewContext(script[1], {
    window,
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tagName) => new FakeElement(tagName),
    },
    requestAnimationFrame: (callback) => callback(),
  });

  return { el: (id) => elements.get(id), callbacks, reportedHeights };
}

function downloadingPayload(overrides = {}) {
  return {
    mode: "downloading",
    title: "Update Clawd",
    message: "Preparing update...",
    version: "1.5.0",
    progress: { percent: null },
    requireAction: true,
    defaultAction: "later",
    ...overrides,
  };
}

describe("update bubble download progress", () => {
  it("shows a progress bar that follows the reported percentage", () => {
    const page = loadBubblePage();
    const progress = page.el("progress");
    const fill = page.el("progressFill");

    page.callbacks.show(downloadingPayload());
    assert.ok(progress.classList.contains("visible"));
    assert.strictEqual(fill.style.width, "0%", "a preparing download starts empty");
    assert.strictEqual(page.el("modePill").dataset.mode, "downloading");

    page.callbacks.progress({ percent: 42, message: "42% downloaded" });
    assert.strictEqual(fill.style.width, "42%");
    assert.strictEqual(page.el("message").textContent, "42% downloaded");

    page.callbacks.progress({ percent: 100, message: "100% downloaded" });
    assert.strictEqual(fill.style.width, "100%");
    assert.strictEqual(page.el("message").textContent, "100% downloaded");
  });

  it("leaves the progress bar hidden for cards that carry no download progress", () => {
    const page = loadBubblePage();
    const progress = page.el("progress");
    const payloads = [
      downloadingPayload({ mode: "error", progress: undefined }),
      downloadingPayload({ mode: "ready", progress: undefined }),
      downloadingPayload({ mode: "checking", progress: undefined }),
      // A source update downloads without a percentage.
      downloadingPayload({ progress: undefined }),
      downloadingPayload({ progress: "42%" }),
    ];

    for (const payload of payloads) {
      page.callbacks.show(payload);
      assert.ok(!progress.classList.contains("visible"), `${payload.mode} card must not show a progress bar`);
      assert.strictEqual(page.el("progressFill").style.width, "0%");
    }
  });

  it("hides the progress bar when a later card replaces the download", () => {
    const page = loadBubblePage();
    const progress = page.el("progress");
    page.callbacks.show(downloadingPayload({ progress: { percent: 42 } }));
    assert.strictEqual(page.el("progressFill").style.width, "42%");

    page.callbacks.show(downloadingPayload({ mode: "ready", message: "Update ready", progress: undefined }));
    assert.ok(!progress.classList.contains("visible"));
    assert.strictEqual(page.el("progressFill").style.width, "0%");

    page.callbacks.progress({ percent: 60, message: "60% downloaded" });
    assert.strictEqual(page.el("message").textContent, "Update ready", "a stale progress event must not overwrite the ready card");
    assert.strictEqual(page.el("progressFill").style.width, "0%");
  });

  it("ignores progress while a card other than the download is shown", () => {
    const page = loadBubblePage();
    page.callbacks.show(downloadingPayload({ mode: "error", message: "Update failed", progress: undefined }));

    page.callbacks.progress({ percent: 60, message: "60% downloaded" });
    assert.strictEqual(page.el("message").textContent, "Update failed");
    assert.strictEqual(page.el("progressFill").style.width, "0%");
  });

  it("ignores progress on a download card that has no progress bar", () => {
    const page = loadBubblePage();
    // A source update downloads without a percentage.
    page.callbacks.show(downloadingPayload({ progress: undefined }));
    assert.ok(!page.el("progress").classList.contains("visible"));

    page.callbacks.progress({ percent: 42, message: "42% downloaded" });
    assert.strictEqual(page.el("message").textContent, "Preparing update...");
    assert.strictEqual(page.el("progressFill").style.width, "0%");
  });

  it("ignores progress on a card that is not a download even when it carries a progress bar", () => {
    const page = loadBubblePage();
    page.callbacks.show(downloadingPayload({ mode: "ready", message: "Update ready", progress: { percent: 10 } }));
    assert.ok(page.el("progress").classList.contains("visible"));
    assert.strictEqual(page.el("progressFill").style.width, "10%");

    page.callbacks.progress({ percent: 60, message: "60% downloaded" });
    assert.strictEqual(page.el("message").textContent, "Update ready");
    assert.strictEqual(page.el("progressFill").style.width, "10%");
  });

  it("reports the card height on show but not on progress", () => {
    const page = loadBubblePage();
    page.callbacks.show(downloadingPayload());
    assert.strictEqual(page.reportedHeights.length, 1);

    page.callbacks.progress({ percent: 42, message: "42% downloaded" });
    page.callbacks.progress({ percent: 100, message: "100% downloaded" });
    assert.strictEqual(page.reportedHeights.length, 1, "progress must not reflow the window");
  });
});
