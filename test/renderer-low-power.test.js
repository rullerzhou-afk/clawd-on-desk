"use strict";

const { beforeEach, describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const RENDERER = path.join(__dirname, "..", "src", "renderer.js");
const RENDERER_BASE_URL = "file:///clawd/src/index.html";
const ACCESSORY_LAYOUT = path.join(__dirname, "..", "src", "pet-accessory-layout.js");
const ACCESSORY_MIRROR = path.join(__dirname, "..", "src", "pet-accessory-mirror.js");
const ACCESSORY_DESCRIPTOR = path.join(__dirname, "..", "src", "pet-accessory-descriptor.js");
const PRELOAD = path.join(__dirname, "..", "src", "preload.js");
const MAIN = path.join(__dirname, "..", "src", "main.js");

function readNormalized(filePath) {
  return fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
}

function matchSource(source, pattern, message) {
  const match = source.match(pattern);
  assert.ok(match, message || `missing pattern ${pattern}`);
  return match;
}

// PR #751 Codex review #12 (rework batch B-8, §6.6): loads the REAL
// src/preload.js against a minimal mocked electron module (same
// require.cache-swap technique as test/mini.test.js's loadMiniWithElectron),
// so its own onViewportOffset/onViewportOffsetX normalization can be
// exercised directly — createRendererHarness() below's electronAPI is a
// hand-written Proxy that stores the renderer's callback straight into
// electronHandlers, never touching preload.js's real ipcRenderer.on(...)
// wrapping at all, so it cannot prove anything about THIS boundary.
function loadPreloadWithElectron({
  preloadPath: preloadRequirePath = "../src/preload",
  syncResponses = {},
  withSendSync = true,
} = {}) {
  const electronPath = require.resolve("electron");
  const preloadPath = require.resolve(preloadRequirePath);
  const previousElectron = Object.prototype.hasOwnProperty.call(require.cache, electronPath)
    ? require.cache[electronPath]
    : null;
  const previousPreload = Object.prototype.hasOwnProperty.call(require.cache, preloadPath)
    ? require.cache[preloadPath]
    : null;

  const ipcListeners = new Map();
  const sentToMain = [];
  const sendSyncCalls = [];
  const exposed = {};
  const ipcRenderer = {
    on: (event, handler) => { ipcListeners.set(event, handler); },
    send: (channel, ...args) => { sentToMain.push({ channel, args }); },
  };
  if (withSendSync) {
    ipcRenderer.sendSync = (channel) => {
      sendSyncCalls.push(channel);
      return Object.prototype.hasOwnProperty.call(syncResponses, channel)
        ? syncResponses[channel]
        : null;
    };
  }

  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      contextBridge: {
        exposeInMainWorld: (name, api) => { exposed[name] = api; },
      },
      ipcRenderer,
      webUtils: { getPathForFile: () => "" },
    },
  };
  delete require.cache[preloadPath];
  require(preloadRequirePath); // runs the preload's top-level exposeInMainWorld call

  return {
    exposed,
    electronAPI: exposed.electronAPI,
    themeConfig: exposed.themeConfig,
    hitThemeConfig: exposed.hitThemeConfig,
    hitPlatform: exposed.hitPlatform,
    sentToMain,
    sendSyncCalls,
    // Simulates main.js's ipcRenderer send arriving at whatever handler
    // preload.js registered for `event` via ipcRenderer.on(event, ...).
    emitFromMain: (event, ...args) => {
      const handler = ipcListeners.get(event);
      if (handler) handler(null, ...args);
    },
    restore() {
      if (previousElectron) require.cache[electronPath] = previousElectron;
      else delete require.cache[electronPath];
      if (previousPreload) require.cache[preloadPath] = previousPreload;
      else delete require.cache[preloadPath];
    },
  };
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.localName = tagName.toLowerCase();
    this.style = {
      setProperty(name, value) { this[name] = String(value); },
      removeProperty(name) { delete this[name]; },
      getPropertyValue(name) { return this[name] || ""; },
    };
    this.attributes = new Map();
    this.attributeSetCalls = [];
    this.children = [];
    this.parentNode = null;
    this.isConnected = false;
    this.className = "";
    this.id = "";
    this.data = "";
    this.src = "";
    this.contentDocument = null;
    this.contentWindow = {};
    this.listeners = new Map();
    this.offsetLeft = 0;
    this.offsetTop = 0;
    this.offsetWidth = 220;
    this._offsetHeight = 220;
    this.clientWidth = 220;
    this.clientHeight = 220;
    this.classList = {
      toggle: (name, force) => {
        const names = new Set(String(this.className).split(/\s+/).filter(Boolean));
        const enabled = force === undefined ? !names.has(name) : !!force;
        if (enabled) names.add(name);
        else names.delete(name);
        this.className = [...names].join(" ");
        return enabled;
      },
      contains: (name) => String(this.className).split(/\s+/).includes(name),
      add: (...namesToAdd) => {
        const names = new Set(String(this.className).split(/\s+/).filter(Boolean));
        namesToAdd.forEach((name) => names.add(name));
        this.className = [...names].join(" ");
      },
      remove: (...namesToRemove) => {
        const names = new Set(String(this.className).split(/\s+/).filter(Boolean));
        namesToRemove.forEach((name) => names.delete(name));
        this.className = [...names].join(" ");
      },
    };
  }

  get offsetHeight() {
    return this._offsetHeight;
  }

  set offsetHeight(value) {
    this._offsetHeight = value;
  }

  setAttribute(name, value) {
    this.attributeSetCalls.push([name, String(value)]);
    this.attributes.set(name, String(value));
    if (name === "data") this.data = String(value);
    if (name === "src") this.src = String(value);
  }

  getAttribute(name) {
    if (name === "data") return this.data || this.attributes.get(name) || "";
    if (name === "src") return this.src || this.attributes.get(name) || "";
    return this.attributes.get(name) || "";
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  getBoundingClientRect() {
    return { x: this.offsetLeft, y: this.offsetTop, width: this.offsetWidth, height: this.offsetHeight };
  }

  appendChild(child) {
    child.parentNode = this;
    child.offsetParent = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }

  remove() {
    this.isConnected = false;
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
      this.parentNode = null;
    }
  }

  addEventListener(event, callback) {
    this.listeners.set(event, callback);
  }

  querySelectorAll(selector = "object, img.clawd-img") {
    const descendants = [];
    const visit = (node) => {
      for (const child of node.children) {
        descendants.push(child);
        visit(child);
      }
    };
    visit(this);
    return descendants.filter((child) => {
      if (selector.includes("object.clawd-object")
          && child.tagName === "OBJECT"
          && child.classList.contains("clawd-object")) return true;
      if (selector.includes("object") && !selector.includes("object.clawd-object")
          && child.tagName === "OBJECT") return true;
      if (selector.includes("img.clawd-img")
          && child.tagName === "IMG"
          && child.classList.contains("clawd-img")) return true;
      if (selector.split(",").some((name) => name.trim() === child.localName)) return true;
      return false;
    });
  }
}

function createRendererHarness(options = {}) {
  const timers = [];
  let now = 0;
  const audioInstances = [];
  const electronCalls = [];
  const warnings = [];
  const electronHandlers = {};
  const container = new FakeElement("div");
  container.id = "pet-container";
  container.isConnected = true;
  const facingStage = new FakeElement("div");
  facingStage.id = "pet-facing-stage";
  const motionStage = new FakeElement("div");
  motionStage.id = "pet-motion-stage";
  const assetDirectionStage = new FakeElement("div");
  assetDirectionStage.id = "pet-asset-direction-stage";
  const mediaLayer = new FakeElement("div");
  mediaLayer.id = "pet-media-layer";
  const accessoryLayer = new FakeElement("div");
  accessoryLayer.id = "pet-accessory-layer";
  const accessory = new FakeElement("img");
  accessory.id = "clawd-accessory";
  accessory.className = "clawd-accessory";
  const mouthAccessoryLayer = new FakeElement("div");
  mouthAccessoryLayer.id = "pet-mouth-accessory-layer";
  const mouthAccessory = new FakeElement("object");
  mouthAccessory.id = "clawd-mouth-accessory";
  mouthAccessory.className = "clawd-accessory";
  const ballsLayer = new FakeElement("div");
  ballsLayer.id = "pet-balls-layer";
  ballsLayer.style.display = "none";
  const balls = new FakeElement("object");
  balls.id = "clawd-balls";
  balls.className = "clawd-balls-object";
  const ballsDataWrites = [];
  let ballsData = "";
  Object.defineProperty(balls, "data", {
    get: () => ballsData,
    set(value) {
      ballsData = value;
      ballsDataWrites.push(value);
    },
  });
  const effectStage = new FakeElement("div");
  effectStage.id = "pet-effect-stage";
  const particleLayer = new FakeElement("div");
  particleLayer.id = "pet-particle-layer";
  const clawd = new FakeElement("object");
  clawd.id = "clawd";
  clawd.className = "clawd-object";
  clawd.offsetLeft = -99;
  clawd.offsetTop = -55;
  clawd.clientWidth = 418;
  clawd.clientHeight = 286;
  clawd.offsetWidth = 418;
  clawd.offsetHeight = 286;
  // index.html ships the object tag without data; tests that don't care get a
  // pre-displayed file so the initial-frame swap stays out of their way.
  clawd.data = Object.prototype.hasOwnProperty.call(options, "initialObjectData")
    ? options.initialObjectData
    : "../assets/svg/current.svg";
  clawd.style.opacity = "0";
  container.appendChild(facingStage);
  facingStage.appendChild(motionStage);
  motionStage.appendChild(assetDirectionStage);
  assetDirectionStage.appendChild(mediaLayer);
  assetDirectionStage.appendChild(accessoryLayer);
  assetDirectionStage.appendChild(mouthAccessoryLayer);
  assetDirectionStage.appendChild(ballsLayer);
  ballsLayer.appendChild(balls);
  mediaLayer.appendChild(clawd);
  accessoryLayer.appendChild(accessory);
  mouthAccessoryLayer.appendChild(mouthAccessory);
  container.appendChild(effectStage);
  effectStage.appendChild(particleLayer);

  const elementsById = new Map([
    ["pet-container", container],
    ["pet-facing-stage", facingStage],
    ["pet-motion-stage", motionStage],
    ["pet-asset-direction-stage", assetDirectionStage],
    ["pet-media-layer", mediaLayer],
    ["pet-accessory-layer", accessoryLayer],
    ["pet-mouth-accessory-layer", mouthAccessoryLayer],
    ["pet-balls-layer", ballsLayer],
    ["pet-effect-stage", effectStage],
    ["pet-particle-layer", particleLayer],
    ["clawd", clawd],
    ["clawd-accessory", accessory],
    ["clawd-mouth-accessory", mouthAccessory],
    ["clawd-balls", balls],
  ]);
  const documentListeners = new Map();

  const document = {
    baseURI: RENDERER_BASE_URL,
    hidden: false,
    documentElement: new FakeElement("html"),
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    querySelector(selector) {
      if (selector !== "#pet-media-layer > object#clawd") return null;
      return mediaLayer.children.find((child) => child.tagName === "OBJECT" && child.id === "clawd") || null;
    },
    createElement(tagName) {
      return new FakeElement(tagName);
    },
    addEventListener(event, callback) {
      documentListeners.set(event, callback);
    },
  };
  const electronAPI = new Proxy({}, {
    get(_target, prop) {
      const name = String(prop);
      if (name === "isMac") return options.isMac === true;
      if (name.startsWith("on")) {
        return (callback) => { electronHandlers[name] = callback; };
      }
      return (...args) => { electronCalls.push({ name, args }); };
    },
  });
  const windowListeners = new Map();
  const mediaQueries = [];
  const getComputedStyle = (el) => ({
    opacity: el.style.opacity || "1",
    transform: el.style.transform || "none",
    visibility: document.documentElement.classList.contains("pet-hidden")
      ? "hidden"
      : el.style.visibility || "visible",
    display: el.style.display || "block",
  });
  const context = {
    document,
    getComputedStyle,
    URL,
    window: {
      themeConfig: {
        assetsPath: "../assets/svg",
        eyeTracking: { states: ["idle"] },
        petTintSupported: true,
        // Matches the pre-displayed file above, so tests that don't care about
        // the #509 idle choice keep resting on the "follow" sprite.
        idleFollowSvg: "current.svg",
        ...(options.themeConfig || {}),
      },
      electronAPI,
      devicePixelRatio: options.devicePixelRatio ?? 1,
      matchMedia: options.withoutMatchMedia ? undefined : (query) => {
        const mediaQuery = { query, listeners: [] };
        mediaQueries.push(mediaQuery);
        return {
          addEventListener(event, callback, listenerOptions) {
            assert.strictEqual(event, "change");
            mediaQuery.listeners.push({ callback, once: listenerOptions && listenerOptions.once });
          },
        };
      },
      getComputedStyle,
      addEventListener(event, callback) {
        windowListeners.set(event, callback);
      },
    },
    console: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
    performance: { now: () => now },
    setInterval(callback, ms) {
      const timer = { callback, ms, cleared: false, interval: true };
      timers.push(timer);
      return timer;
    },
    clearInterval(timer) {
      if (timer) timer.cleared = true;
    },
    setTimeout(callback, ms) {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    requestAnimationFrame(callback) {
      const timer = context.setTimeout(callback, 16);
      timer.raf = true;
      return timer;
    },
    cancelAnimationFrame(timer) {
      context.clearTimeout(timer);
    },
    Audio: function FakeAudio(url) {
      this.url = url;
      this.volume = 1;
      this.currentTime = 0;
      this.loadCalls = 0;
      this.playCalls = 0;
      this.pauseCalls = 0;
      this.load = () => { this.loadCalls++; };
      this.play = () => { this.playCalls++; return Promise.resolve(); };
      this.pause = () => { this.pauseCalls++; };
      audioInstances.push(this);
    },
  };
  // The VM has no navigator unless a test supplies one (a fake BatteryManager
  // source for the deep-sleep-on-AC switch, #1449).
  if (options.navigator) context.navigator = options.navigator;
  context.globalThis = context;

const source = `${readNormalized(ACCESSORY_LAYOUT)}
${readNormalized(ACCESSORY_MIRROR)}
${readNormalized(ACCESSORY_DESCRIPTOR)}
${readNormalized(RENDERER)}
globalThis.__rendererTest = {
  initWithConfig,
  swapToFile,
  withoutAccessoryLayoutRefresh(callback) {
    const refresh = refreshAccessoryLayout;
    refreshAccessoryLayout = () => {};
    try { return callback(); } finally { refreshAccessoryLayout = refresh; }
  },
  startDragReaction,
  endDragReaction,
  cancelReaction,
  normalizeDragDirection,
  applyDirectionalDragToObject,
  applyCodexPetVisualToObject,
  applyDiscreteSampling,
  computeDiscreteSamplingTiming,
  pauseCurrentSvgForLowPower,
  setLowPowerSvgPaused,
  scheduleLowPowerIdlePause,
  shouldPauseForLowPower,
  shouldPauseAnimationsForState,
  resolveLowPowerStaticImageOverride,
  getLowPowerAnimationBoundaryDelayMs,
  recoverFromSystemWake,
  attachEyeTracking,
  isEyeTrackingReady,
  setLowPowerIdleMode,
  setDeepSleepAnimationOnAc,
  setCurrentState(value) { currentState = value; },
  setLayeredTrackingForTest(document) {
    _trackingLayers = { test: { wrappers: [], maxOffset: 1, ease: 1, x: 0, y: 0 } };
    _layeredTrackingObj = clawdEl;
    _layeredTrackingDocument = document;
  },
  getPetMediaElements,
  normalizePetTintPayload,
  applyPetTintToAllMedia,
  normalizeAccessoryPayload,
  refreshAccessoryLayout,
  setAccessorySvgLowPowerPaused,
  clearAccessoryRuntime,
  cancelAccessoryFollow,
  hideAccessory,
  accessoryFollowTick,
  applyEyeMove,
  getAssetUrl,
  setBodyTargetForTest(value) { bodyTarget = value; },
  setUseLayeredTrackingForTest(value) { _useLayeredTracking = value; },
  setPendingSystemWakeId(value) { pendingSystemWakeId = value; },
  get pendingNext() { return pendingNext; },
  get pendingSvgFile() { return pendingSvgFile; },
  get activeSwapToken() { return activeSwapToken; },
  get clawdEl() { return clawdEl; },
  get currentDisplayedState() { return currentDisplayedState; },
  get currentDisplayedSvg() { return currentDisplayedSvg; },
  get currentDisplayedAssetUrl() { return currentDisplayedAssetUrl; },
  get currentDragSvg() { return currentDragSvg; },
  get currentDragDirection() { return currentDragDirection; },
  get isDragReacting() { return isDragReacting; },
  get isReacting() { return isReacting; },
  get accessoryAssetLoadTimer() { return _accessorySlots.head.assetLoadTimer; },
  get accessoryAssetSettled() { return _accessorySlots.head.assetSettled; },
  get accessorySlots() { return _accessorySlots; },
  get jugglingFrontCallbacks() { return [jugglingFront.timer, jugglingFront.raf]; },
  get lastAccessoryGeneration() { return _lastAccessoryGeneration; },
  get lowPowerSvgPaused() { return lowPowerSvgPaused; },
  get powerSourceOnAc() { return powerSourceOnAc; },
  get deepSleepPlaybackAllowed() { return deepSleepPlaybackAllowed; },
  get eyeTarget() { return eyeTarget; },
};`;
  vm.runInNewContext(source, context);

  return {
    context,
    container,
    facingStage,
    mediaLayer,
    accessoryLayer,
    assetDirectionStage,
    accessory,
    mouthAccessory,
    ballsLayer,
    balls,
    ballsDataWrites,
    particleLayer,
    clawd,
    timers,
    audioInstances,
    electronCalls,
    warnings,
    electronHandlers,
    api: context.__rendererTest,
    activeTimers: () => timers.filter((timer) => !timer.cleared),
    advanceTime(ms) { now += ms; },
    documentListeners,
    windowListeners,
    mediaQueries,
    changeDisplayScale(scale) {
      context.window.devicePixelRatio = scale;
      // Only queries whose old resolution stopped matching emit a change.
      for (const mediaQuery of [...mediaQueries]) {
        if (mediaQuery.query === `(resolution: ${scale}dppx)`) continue;
        for (const listener of [...mediaQuery.listeners]) {
          if (listener.once) mediaQuery.listeners.splice(mediaQuery.listeners.indexOf(listener), 1);
          listener.callback();
        }
      }
    },
  };
}

function drainActiveTimers(harness, predicate, limit = 100) {
  let count = 0;
  while (count < limit) {
    const timer = harness.activeTimers().find(predicate);
    if (!timer) return count;
    timer.cleared = true;
    timer.callback();
    count++;
  }
  return count;
}

function attachFakeSvgDocument(objectEl, { withEyes = false, animations = null, withSmil = false } = {}) {
  const root = new FakeElement("svg");
  const elements = new Map();
  const svgDoc = {
    defaultView: {},
    documentElement: root,
    createElementNS(_namespace, tagName) {
      const element = new FakeElement(tagName);
      element.ownerDocument = svgDoc;
      return element;
    },
    getElementById(id) {
      if (elements.has(id)) return elements.get(id);
      return root.children.find((child) => child.id === id) || null;
    },
  };
  root.ownerDocument = svgDoc;
  root.pauseCalls = 0;
  root.unpauseCalls = 0;
  root.paused = false;
  root.smilTime = 0;
  root.setTimeCalls = [];
  root.pauseAnimations = () => { root.pauseCalls++; root.paused = true; };
  root.unpauseAnimations = () => { root.unpauseCalls++; root.paused = false; };
  root.getCurrentTime = () => Math.fround(root.smilTime);
  root.setCurrentTime = (time) => {
    root.setTimeCalls.push(time);
    root.smilTime = Math.fround(time);
  };
  if (withSmil) root.appendChild(new FakeElement("animate"));
  if (animations) {
    svgDoc.getAnimations = () => animations;
  }
  if (withEyes) {
    const eyes = new FakeElement("g");
    eyes.id = "eyes-js";
    eyes.ownerDocument = svgDoc;
    elements.set("eyes-js", eyes);
  }
  objectEl.contentDocument = svgDoc;
  return { root, svgDoc, elements };
}

function attachDirectionalSvgDocument(objectEl, direction = "right") {
  const attached = attachFakeSvgDocument(objectEl);
  attached.root.setAttribute("data-clawd-drag-directional", "v1");
  attached.root.setAttribute("data-clawd-drag-direction", direction);
  attached.root.attributeSetCalls.length = 0;
  return attached;
}

function attachUniversalCodexPetDocument(objectEl, visual = "idle-loop") {
  const attached = attachDirectionalSvgDocument(objectEl);
  const animation = {
    currentTime: 250,
    playCalls: 0,
    play() { this.playCalls += 1; },
  };
  attached.root.setAttribute("data-clawd-codex-pet-visuals", "v1");
  attached.root.setAttribute("data-clawd-codex-pet-visual", visual);
  attached.root.getAnimations = () => [animation];
  attached.root.attributeSetCalls.length = 0;
  return { ...attached, animation };
}

describe("renderer directional drag reactions (#620)", () => {
  function makeDirectionalHarness(overrides = {}) {
    return createRendererHarness({
      themeConfig: {
        dragSvg: "neutral.svg",
        dragSvgs: {
          left: "drag-directional.svg",
          right: "drag-directional.svg",
        },
        rendering: { svgChannel: "object" },
        ...overrides,
      },
    });
  }

  function makeUniversalCodexPetHarness(overrides = {}) {
    return createRendererHarness({
      themeConfig: {
        dragSvg: "codex-pet-running-loop.svg",
        dragSvgs: {
          left: "codex-pet-drag-directional-loop.svg",
          right: "codex-pet-drag-directional-loop.svg",
        },
        rendering: { svgChannel: "object" },
        ...overrides,
      },
    });
  }

  function commitUniversalCodexPet(harness, file, visual, state = "idle") {
    harness.api.swapToFile(file, state, true);
    const pending = harness.api.pendingNext;
    const attached = attachUniversalCodexPetDocument(pending, visual);
    pending.listeners.get("load")();
    return { objectEl: pending, ...attached };
  }

  describe("drag release recovery", () => {
    function loadPending(harness) {
      const next = harness.api.pendingNext;
      if (next.tagName === "OBJECT") attachDirectionalSvgDocument(next);
      next.listeners.get("load")();
    }

    function dragging() {
      const h = makeDirectionalHarness({ idleFollowSvg: "rest.svg" });
      h.electronHandlers.onStateChange("working", "work.svg");
      loadPending(h);
      h.electronHandlers.onStartDragReaction("left");
      loadPending(h);
      return h;
    }

    function runReleaseTimer(h) {
      const timer = h.activeTimers().find(t => t.ms === 250);
      assert.ok(timer, "expected a bounded release check");
      timer.cleared = true;
      timer.callback();
    }

    function runReleaseChecks(h, count) {
      for (let i = 0; i < count; i++) {
        const timer = h.activeTimers().find(t => t.ms === 250);
        if (!timer) return i;
        timer.cleared = true;
        timer.callback();
      }
      return count;
    }

    function failBothChannels(h) {
      h.api.pendingNext.listeners.get("error")();
      h.api.pendingNext.listeners.get("error")();
      assert.strictEqual(h.api.pendingNext, null, "both channels gave up");
    }

    const fallbackRequests = (h) => h.electronCalls
      .filter((call) => call.name === "requestReleasedPoseFallback")
      .map((call) => call.args[0]);

    it("asks main to request the file each fallback stage draws", () => {
      // The fallback swaps without a visual request, so main's projection would
      // keep the drag pose's hit box. Main's request for the drawn file joins
      // the swap that is already loading and settles normally.
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      h.electronHandlers.onStateChange("thinking", "think.svg");
      failBothChannels(h);
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingSvgFile, "think.svg");
      assert.deepStrictEqual(fallbackRequests(h), ["think.svg"]);
      h.electronHandlers.onStateChange({
        themeId: null, logicalState: "working", displayState: "thinking", file: "think.svg",
        source: "state", visualGeneration: 41,
      });
      assert.strictEqual(h.api.pendingNext.__clawdVisualRequest?.visualGeneration, 41);

      failBothChannels(h);
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingSvgFile, "rest.svg");
      assert.deepStrictEqual(fallbackRequests(h), ["think.svg", "rest.svg"]);
      h.electronHandlers.onStateChange({
        themeId: null, logicalState: "working", displayState: "idle", file: "rest.svg",
        source: "state", visualGeneration: 42,
      });
      loadPending(h);
      assert.strictEqual(h.api.currentDisplayedState, "idle");
      const settled = h.electronCalls.filter((call) => call.name === "notifyPetVisualSettled").at(-1).args[0];
      assert.strictEqual(settled.visualGeneration, 42);
      assert.strictEqual(settled.outcome, "swapped");
      assert.strictEqual(settled.actualFile, "rest.svg");
    });

    it("leaves the drag pose even when main does not request the fallback file", () => {
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      runReleaseTimer(h);
      loadPending(h);
      assert.strictEqual(h.api.currentDisplayedState, "working");
      assert.deepStrictEqual(fallbackRequests(h), ["work.svg"]);
    });

    it("gives each fallback stage its own wait budget", () => {
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      h.electronHandlers.onStateChange("thinking", "think.svg");
      // The state reply spends nearly all of one budget before it fails.
      runReleaseChecks(h, 30);
      failBothChannels(h);
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingSvgFile, "think.svg", "the first fallback starts");
      // Its own load then outlasts what a shared budget had left.
      runReleaseChecks(h, 10);
      failBothChannels(h);
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingSvgFile, "rest.svg", "the initial idle still gets its turn");
    });

    it("still recovers when the same drag file is re-rendered as a new element", () => {
      // An accessory change or a display-scale reload re-renders the released
      // drag file through the other media channel while the reply is missing.
      const h = makeDirectionalHarness({ idleFollowSvg: "rest.svg", rendering: { svgChannel: "img" } });
      h.electronHandlers.onStateChange("working", "work.svg");
      loadPending(h);
      h.electronHandlers.onStartDragReaction("left");
      loadPending(h);
      assert.strictEqual(h.api.clawdEl.tagName, "IMG");
      h.electronHandlers.onEndDragReaction();
      h.api.swapToFile("drag-directional.svg", h.api.currentDisplayedState, true);
      loadPending(h);
      assert.strictEqual(h.api.clawdEl.tagName, "OBJECT");
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingSvgFile, "work.svg");
    });

    it("never replaces a newer, different pose drawn after the release", () => {
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      h.api.swapToFile("other.svg", null, true);
      loadPending(h);
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingSvgFile, null);
      assert.strictEqual(h.api.currentDisplayedSvg, "other.svg");
    });

    it("keeps a same-file state load that is in flight when the drag ends", () => {
      // A Kimi permission pulse reloads the displayed drag file under the
      // current state. That load is a state reply, not a late drag load.
      const h = dragging();
      h.electronHandlers.onKimiPermissionPulse();
      const pending = h.api.pendingNext;
      assert.strictEqual(h.api.pendingSvgFile, "drag-directional.svg");
      assert.strictEqual(pending.__clawdPendingState, "working");
      h.electronHandlers.onEndDragReaction();
      assert.strictEqual(h.api.pendingNext, pending, "the state load is not cancelled");
      loadPending(h);
      assert.strictEqual(h.api.currentDisplayedState, "working");
    });

    it("marks the drag's resume so main can tell it from a click reaction's", () => {
      const h = dragging();
      const resumes = () => h.electronCalls.filter((call) => call.name === "resumeFromReaction").map((call) => call.args);
      h.electronHandlers.onEndDragReaction();
      assert.deepStrictEqual(resumes(), [[true]]);
      h.electronHandlers.onPlayClickReaction("tap.svg", 1000);
      const reactionTimer = h.activeTimers().find((timer) => timer.ms === 1000);
      reactionTimer.cleared = true;
      reactionTimer.callback();
      assert.deepStrictEqual(resumes(), [[true], []]);
    });

    it("keeps one release check when a new drag starts and ends before the first fires", () => {
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      assert.strictEqual(h.activeTimers().filter(t => t.ms === 250).length, 1);
      h.electronHandlers.onStartDragReaction("right");
      loadPending(h);
      h.electronHandlers.onEndDragReaction();
      assert.strictEqual(h.activeTimers().filter(t => t.ms === 250).length, 1);
    });

    it("discards a late drag load without replacing the previous pose", () => {
      const h = makeDirectionalHarness();
      const previous = h.api.clawdEl;
      h.electronHandlers.onStartDragReaction("left");
      const late = h.api.pendingNext;
      attachDirectionalSvgDocument(late);
      h.electronHandlers.onEndDragReaction();
      late.listeners.get("load")();
      assert.strictEqual(h.api.clawdEl, previous);
      assert.strictEqual(h.api.pendingNext, null);
      assert.strictEqual(h.electronCalls.filter(c => c.name === "resumeFromReaction").length, 1);
    });

    it("does not commit a released image-channel drag when its load is late", () => {
      const h = makeDirectionalHarness({ rendering: { svgChannel: "img" } });
      const previous = h.api.clawdEl;
      h.electronHandlers.onStartDragReaction("right");
      const image = h.api.pendingNext;
      assert.strictEqual(image.tagName, "IMG");
      h.electronHandlers.onEndDragReaction();
      image.listeners.get("load")();
      assert.equal(h.api.pendingNext, null);
      assert.equal(h.api.clawdEl, previous);
    });

    it("returns to the last working pose if no state reply arrives", () => {
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      h.electronHandlers.onEndDragReaction();
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingSvgFile, "work.svg");
      loadPending(h);
      assert.strictEqual(h.api.currentDisplayedState, "working");
      assert.strictEqual(h.electronCalls.filter(c => c.name === "resumeFromReaction").length, 1);
    });

    it("keeps a slow state reply, then recovers if both channels fail", () => {
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      h.electronHandlers.onStateChange("thinking", "think.svg");
      const pending = h.api.pendingNext;
      runReleaseTimer(h);
      assert.strictEqual(h.api.pendingNext, pending);
      for (let i = 0; i < 2; i++) {
        h.api.pendingNext.listeners.get("error")();
        h.api.pendingNext.listeners.get("error")();
        runReleaseTimer(h);
        assert.strictEqual(h.api.pendingSvgFile, i === 0 ? "think.svg" : "rest.svg");
      }
      loadPending(h);
      assert.strictEqual(h.api.currentDisplayedState, "idle");
    });

    it("does not supersede a new drag, click, theme or a committed state", () => {
      for (const action of ["drag", "click", "theme", "state"]) {
        const h = dragging();
        h.electronHandlers.onEndDragReaction();
        if (action === "drag") h.electronHandlers.onStartDragReaction("right");
        if (action === "click") h.electronHandlers.onPlayClickReaction("tap.svg", 1000);
        if (action === "theme") h.electronHandlers.onThemeConfig({ assetsPath: "new" });
        if (action === "state") {
          h.electronHandlers.onStateChange("working", "drag-directional.svg");
          if (h.api.pendingNext) loadPending(h);
        }
        const next = h.api.pendingNext;
        const token = h.api.activeSwapToken;
        drainActiveTimers(h, t => t.ms === 250);
        assert.strictEqual(h.api.pendingNext, next, action);
        assert.strictEqual(h.api.activeSwapToken, token, action);
      }
    });

    it("gives up after a bounded wait without cancelling a newer load", () => {
      const h = dragging();
      h.electronHandlers.onEndDragReaction();
      h.electronHandlers.onStateChange("working", "new.svg");
      const next = h.api.pendingNext;
      const checks = drainActiveTimers(h, t => t.ms === 250);
      assert.ok(checks > 0 && checks < 50);
      assert.strictEqual(h.api.pendingNext, next);
    });
  });

  it("keeps drag, release, and mid-drag state changes in one Codex Pet document", () => {
    const harness = makeUniversalCodexPetHarness();
    const attached = commitUniversalCodexPet(
      harness,
      "codex-pet-idle-loop.svg",
      "idle-loop"
    );
    const objectEl = attached.objectEl;
    const token = harness.api.activeSwapToken;

    harness.electronHandlers.onStartDragReaction("left");
    assert.strictEqual(harness.api.clawdEl, objectEl);
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(attached.root.getAttribute("data-clawd-codex-pet-visual"), "drag-directional");
    assert.strictEqual(attached.root.getAttribute("data-clawd-drag-direction"), "left");

    harness.electronHandlers.onStateChange("working", "codex-pet-running-loop.svg");
    assert.strictEqual(harness.api.clawdEl, objectEl);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(harness.api.isDragReacting, false);
    assert.strictEqual(attached.root.getAttribute("data-clawd-codex-pet-visual"), "running-loop");

    harness.electronHandlers.onStartDragReaction("right");
    assert.strictEqual(harness.api.clawdEl, objectEl);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(attached.root.getAttribute("data-clawd-codex-pet-visual"), "drag-directional");
    assert.strictEqual(attached.root.getAttribute("data-clawd-drag-direction"), "right");

    harness.electronHandlers.onEndDragReaction();
    harness.electronHandlers.onStateChange("idle", "codex-pet-idle-loop.svg");
    assert.strictEqual(harness.api.clawdEl, objectEl);
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(harness.api.currentDisplayedSvg, "codex-pet-idle-loop.svg");
    assert.strictEqual(attached.root.getAttribute("data-clawd-codex-pet-visual"), "idle-loop");
    assert.strictEqual(attached.root.hasAttribute("data-clawd-drag-direction"), false);
    assert.strictEqual(harness.mediaLayer.querySelectorAll("object.clawd-object, img.clawd-img").length, 1);
  });

  it("keeps the last facing until the drag visual changes, even across a quick redrag (#1433)", () => {
    const harness = makeUniversalCodexPetHarness();
    const { root, objectEl } = commitUniversalCodexPet(harness, "codex-pet-idle-loop.svg", "idle-loop");
    const { onStartDragReaction, onEndDragReaction, onStateChange } = harness.electronHandlers;

    onStartDragReaction("left");
    onEndDragReaction();
    // Main has not sent the next visual yet. Removing left here shows the right row.
    assert.strictEqual(harness.api.isDragReacting, false);
    assert.strictEqual(harness.api.currentDragDirection, null);
    assert.strictEqual(root.getAttribute("data-clawd-codex-pet-visual"), "drag-directional");
    assert.strictEqual(root.getAttribute("data-clawd-drag-direction"), "left");

    onStartDragReaction("right");
    onEndDragReaction();
    assert.strictEqual(root.getAttribute("data-clawd-drag-direction"), "right");
    onStateChange("working", "codex-pet-running-loop.svg");
    assert.strictEqual(harness.api.clawdEl, objectEl);
    assert.strictEqual(root.getAttribute("data-clawd-codex-pet-visual"), "running-loop");
    assert.strictEqual(root.hasAttribute("data-clawd-drag-direction"), false);
    assert.strictEqual(root.getAttribute("data-clawd-drag-directional"), "v1");
  });

  it("does not reuse a left drag for a directionless Codex Pet preview after idle (#1433)", () => {
    const harness = makeUniversalCodexPetHarness();
    const { root, objectEl } = commitUniversalCodexPet(harness, "codex-pet-idle-loop.svg", "idle-loop");
    harness.electronHandlers.onStartDragReaction("left");
    harness.electronHandlers.onEndDragReaction();
    harness.electronHandlers.onStateChange("idle", "codex-pet-idle-loop.svg");
    harness.electronHandlers.onPlayClickReaction("codex-pet-drag-directional-loop.svg", 1000, { settingsPreview: true });

    assert.strictEqual(harness.api.clawdEl, objectEl);
    assert.strictEqual(root.getAttribute("data-clawd-codex-pet-visual"), "drag-directional");
    assert.notStrictEqual(root.getAttribute("data-clawd-drag-direction"), "left");
  });

  it("restarts an already selected universal one-shot without replacing its object", () => {
    const harness = makeUniversalCodexPetHarness();
    const attached = commitUniversalCodexPet(
      harness,
      "codex-pet-idle-loop.svg",
      "idle-loop"
    );
    const token = harness.api.activeSwapToken;

    harness.api.swapToFile("codex-pet-waving-once.svg", null, true);
    assert.strictEqual(attached.root.getAttribute("data-clawd-codex-pet-visual"), "waving-once");
    assert.strictEqual(attached.animation.playCalls, 0);
    attached.animation.currentTime = 640;

    harness.api.swapToFile("codex-pet-waving-once.svg", null, true);
    assert.strictEqual(harness.api.clawdEl, attached.objectEl);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(attached.animation.currentTime, 0);
    assert.strictEqual(attached.animation.playCalls, 0);
  });

  it("does not reuse a universal document after the theme asset directory changes", () => {
    const harness = makeUniversalCodexPetHarness();
    const attached = commitUniversalCodexPet(
      harness,
      "codex-pet-idle-loop.svg",
      "idle-loop"
    );
    const token = harness.api.activeSwapToken;

    harness.api.initWithConfig({
      assetsPath: "../other-theme-assets",
      dragSvg: "codex-pet-running-loop.svg",
      dragSvgs: {
        left: "codex-pet-drag-directional-loop.svg",
        right: "codex-pet-drag-directional-loop.svg",
      },
      rendering: { svgChannel: "object" },
      eyeTracking: { states: [] },
    });
    harness.api.swapToFile("codex-pet-running-loop.svg", "working", true);

    assert.strictEqual(attached.root.getAttribute("data-clawd-codex-pet-visual"), "idle-loop");
    assert.notStrictEqual(harness.api.pendingNext, attached.objectEl);
    assert.strictEqual(harness.api.activeSwapToken, token + 1);
  });

  it("honors an explicit document reload for a universal Codex Pet wrapper", () => {
    const harness = makeUniversalCodexPetHarness();
    const attached = commitUniversalCodexPet(
      harness,
      "codex-pet-idle-loop.svg",
      "idle-loop"
    );
    const token = harness.api.activeSwapToken;

    harness.api.swapToFile("codex-pet-idle-loop.svg", "idle", true, {
      forceDocumentReload: true,
    });

    assert.strictEqual(attached.root.getAttribute("data-clawd-codex-pet-visual"), "idle-loop");
    assert.notStrictEqual(harness.api.pendingNext, attached.objectEl);
    assert.strictEqual(harness.api.activeSwapToken, token + 1);
  });

  it("warns once and falls back to a media swap when the universal marker is unavailable", () => {
    const harness = makeUniversalCodexPetHarness();
    harness.api.swapToFile("codex-pet-idle-loop.svg", "idle", true);
    const first = harness.api.pendingNext;
    attachDirectionalSvgDocument(first);
    first.listeners.get("load")();

    harness.api.swapToFile("codex-pet-running-loop.svg", "working", true);
    harness.api.cancelReaction();
    harness.api.swapToFile("codex-pet-review-loop.svg", "thinking", true);

    assert.deepStrictEqual(harness.warnings, [
      "Clawd: Codex Pet visual bridge unavailable (v1 marker missing); using a normal media swap.",
    ]);
    assert.strictEqual(harness.api.pendingSvgFile, "codex-pet-review-loop.svg");
  });

  it("commits the latest pending direction and reuses one object for later reversals", () => {
    const harness = makeDirectionalHarness();
    harness.electronHandlers.onStartDragReaction("left");
    const pending = harness.api.pendingNext;
    const token = harness.api.activeSwapToken;
    const { root } = attachDirectionalSvgDocument(pending);

    harness.electronHandlers.onStartDragReaction("right");
    assert.strictEqual(harness.api.pendingNext, pending);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(root.getAttribute("data-clawd-drag-direction"), "right");

    pending.listeners.get("load")();
    assert.strictEqual(harness.api.clawdEl, pending);
    assert.strictEqual(harness.api.currentDragSvg, "drag-directional.svg");
    assert.strictEqual(harness.api.currentDragDirection, "right");
    const displayedUrl = harness.api.currentDisplayedAssetUrl;

    harness.electronHandlers.onStartDragReaction("left");
    assert.strictEqual(harness.api.clawdEl, pending);
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(harness.api.currentDisplayedAssetUrl, displayedUrl);
    assert.strictEqual(root.getAttribute("data-clawd-drag-direction"), "left");
    assert.strictEqual(harness.mediaLayer.querySelectorAll("object.clawd-object, img.clawd-img").length, 1);

    const directionWrites = root.attributeSetCalls.length;
    harness.electronHandlers.onStartDragReaction("left");
    assert.strictEqual(root.attributeSetCalls.length, directionWrites);
  });

  it("keeps ordinary themes with distinct directional files on the media-swap path", () => {
    const harness = makeDirectionalHarness({
      dragSvgs: { left: "left.svg", right: "right.svg" },
    });
    harness.electronHandlers.onStartDragReaction("left");
    const first = harness.api.pendingNext;
    const firstToken = harness.api.activeSwapToken;

    harness.electronHandlers.onStartDragReaction("right");
    assert.notStrictEqual(harness.api.pendingNext, first);
    assert.strictEqual(first.isConnected, false);
    assert.strictEqual(harness.api.pendingSvgFile, "right.svg");
    assert.strictEqual(harness.api.activeSwapToken, firstToken + 1);
  });

  it("bounds marker and contentDocument failures without replacing the active object", () => {
    const harness = makeDirectionalHarness();
    harness.electronHandlers.onStartDragReaction("right");
    const pending = harness.api.pendingNext;
    const { root } = attachFakeSvgDocument(pending);
    pending.listeners.get("load")();
    const token = harness.api.activeSwapToken;

    assert.doesNotThrow(() => harness.electronHandlers.onStartDragReaction("left"));
    assert.strictEqual(root.getAttribute("data-clawd-drag-direction"), "");
    assert.strictEqual(harness.api.clawdEl, pending);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.deepStrictEqual(harness.warnings, [
      "Clawd: directional drag bridge unavailable (v1 marker missing); keeping the fallback direction.",
    ]);

    // The same failure category is logged once per renderer lifecycle.
    harness.electronHandlers.onStartDragReaction("right");
    harness.electronHandlers.onStartDragReaction("left");
    assert.strictEqual(harness.warnings.length, 1);

    Object.defineProperty(pending, "contentDocument", {
      configurable: true,
      get() { throw new Error("cross-origin"); },
    });
    assert.doesNotThrow(() => harness.electronHandlers.onStartDragReaction("right"));
    assert.strictEqual(harness.api.clawdEl, pending);
    assert.strictEqual(harness.api.activeSwapToken, token);
    assert.strictEqual(harness.warnings.length, 2);
    assert.match(harness.warnings[1], /contentDocument access denied/);
  });

  it("warns once when a shared directional wrapper is forced onto the image channel", () => {
    const harness = makeDirectionalHarness({ rendering: { svgChannel: "auto" } });
    harness.electronHandlers.onStartDragReaction("right");
    const pending = harness.api.pendingNext;
    assert.strictEqual(pending.tagName, "IMG");
    pending.listeners.get("load")();

    harness.electronHandlers.onStartDragReaction("left");
    harness.electronHandlers.onStartDragReaction("right");

    assert.deepStrictEqual(harness.warnings, [
      "Clawd: directional drag bridge unavailable (non-object media channel); keeping the fallback direction.",
    ]);
  });

  it("clears drag identity on cancel so a restart performs a full swap", () => {
    const harness = makeDirectionalHarness();
    harness.electronHandlers.onStartDragReaction("left");
    const first = harness.api.pendingNext;
    attachDirectionalSvgDocument(first);
    first.listeners.get("load")();
    const firstToken = harness.api.activeSwapToken;

    harness.api.cancelReaction();
    assert.strictEqual(harness.api.isDragReacting, false);
    assert.strictEqual(harness.api.currentDragSvg, null);
    assert.strictEqual(harness.api.currentDragDirection, null);

    harness.api.startDragReaction("left");
    assert.strictEqual(harness.api.isDragReacting, true);
    assert.strictEqual(harness.api.currentDragSvg, "drag-directional.svg");
    assert.strictEqual(harness.api.pendingSvgFile, "drag-directional.svg");
    assert.notStrictEqual(harness.api.pendingNext, first);
    assert.strictEqual(harness.api.activeSwapToken, firstToken + 1);
  });

  it("normalizes the directional bridge to the left/right wire enum", () => {
    const harness = makeDirectionalHarness();
    assert.strictEqual(harness.api.normalizeDragDirection("left"), "left");
    assert.strictEqual(harness.api.normalizeDragDirection("right"), "right");
    assert.strictEqual(harness.api.normalizeDragDirection("up"), null);
    assert.strictEqual(harness.api.normalizeDragDirection(null), null);
  });

  it("fully clears drag reaction state when theme config is re-initialized", () => {
    const harness = makeDirectionalHarness();
    harness.electronHandlers.onStartDragReaction("left");
    assert.strictEqual(harness.api.isDragReacting, true);

    harness.api.initWithConfig({
      dragSvg: "new-neutral.svg",
      dragSvgs: { left: "new-left.svg", right: "new-right.svg" },
      eyeTracking: { states: [] },
    });

    assert.strictEqual(harness.api.isDragReacting, false);
    assert.strictEqual(harness.api.currentDragSvg, null);
    assert.strictEqual(harness.api.currentDragDirection, null);
  });

  it("uses one neutral-to-directional swap for a vertical drag that later moves horizontally", () => {
    const harness = makeDirectionalHarness();
    harness.electronHandlers.onStartDragReaction(null);
    const neutralPending = harness.api.pendingNext;
    attachFakeSvgDocument(neutralPending);
    neutralPending.listeners.get("load")();
    const neutralToken = harness.api.activeSwapToken;

    harness.electronHandlers.onStartDragReaction("right");

    assert.strictEqual(harness.api.activeSwapToken, neutralToken + 1);
    assert.strictEqual(harness.api.pendingSvgFile, "drag-directional.svg");
  });

  it("does not apply a stale drag direction when a pending object loads after cancel", () => {
    const harness = makeDirectionalHarness();
    harness.electronHandlers.onStartDragReaction("left");
    const pending = harness.api.pendingNext;
    const { root } = attachDirectionalSvgDocument(pending);

    harness.api.cancelReaction();
    pending.listeners.get("load")();

    assert.deepStrictEqual(root.attributeSetCalls, []);
    assert.strictEqual(root.getAttribute("data-clawd-drag-direction"), "right");
  });

  it("pauses cursor polling once across repeated same-document reversals and resumes once at drag end", () => {
    const harness = makeDirectionalHarness();
    harness.electronHandlers.onStartDragReaction("right");
    const pending = harness.api.pendingNext;
    attachDirectionalSvgDocument(pending);
    pending.listeners.get("load")();

    for (let index = 0; index < 20; index += 1) {
      harness.electronHandlers.onStartDragReaction(index % 2 === 0 ? "left" : "right");
    }
    harness.electronHandlers.onEndDragReaction();

    assert.strictEqual(harness.electronCalls.filter((call) => call.name === "pauseCursorPolling").length, 1);
    assert.strictEqual(harness.electronCalls.filter((call) => call.name === "resumeFromReaction").length, 1);
  });

  it("preserves the legacy second-argument direction on same-file main re-sends", () => {
    const harness = makeDirectionalHarness();
    const request = {
      themeId: "codex-pet",
      logicalState: "idle",
      displayState: "idle",
      file: "drag-directional.svg",
      source: "reaction",
      visualGeneration: 91,
    };
    harness.electronHandlers.onStartDragReaction(request, "left");
    const pending = harness.api.pendingNext;
    const { root } = attachDirectionalSvgDocument(pending);
    pending.listeners.get("load")();

    harness.electronHandlers.onStartDragReaction(null, "right");

    assert.strictEqual(harness.api.currentDragDirection, "right");
    assert.strictEqual(root.getAttribute("data-clawd-drag-direction"), "right");
  });

  it("retargets a pending same-file drag request to the newest generation", () => {
    const harness = makeDirectionalHarness();
    const request = (visualGeneration) => ({
      themeId: "codex-pet",
      logicalState: "idle",
      displayState: "idle",
      file: "drag-directional.svg",
      source: "reaction",
      visualGeneration,
    });
    harness.electronHandlers.onStartDragReaction(request(92), "left");
    const pending = harness.api.pendingNext;
    harness.electronHandlers.onStartDragReaction(request(93), "right");
    assert.strictEqual(harness.api.pendingNext, pending);
    attachDirectionalSvgDocument(pending);
    pending.listeners.get("load")();

    const settlements = harness.electronCalls
      .filter((call) => call.name === "notifyPetVisualSettled")
      .map((call) => call.args[0]);
    assert.deepStrictEqual(settlements.map((entry) => entry.visualGeneration), [93]);
  });
});

describe("renderer discrete animation sampling", () => {
  class FakeAnimation {
    constructor({
      duration,
      delay = 0,
      iterations = Infinity,
      playState = "running",
      startTime = 0,
      playbackRate = 1,
      iterationStart = 0,
    } = {}) {
      this.calls = [];
      this.playState = playState;
      this.playbackRate = playbackRate;
      this.startTime = startTime;
      this.currentTime = 0;
      this.ready = Promise.resolve();
      this.effect = {
        // iterationStart belongs to EffectTiming, not to Animation.
        getComputedTiming: () => ({ duration, delay, iterations, iterationStart }),
        updateTiming: (timing) => { this.calls.push(timing); },
      };
    }
  }
  class FakeCSSAnimation extends FakeAnimation {}
  class FakeCSSTransition extends FakeAnimation {}

  function makeAnimation(duration, options = {}) {
    return new FakeCSSAnimation({ duration, ...options });
  }

  function approx(actual, expected, epsilon = 0.01) {
    assert.ok(
      Math.abs(actual - expected) <= epsilon,
      `expected ${actual} to be within ${epsilon} of ${expected}`
    );
  }

  function attachAnimationDocument(objectEl, animations, options = {}) {
    objectEl.contentWindow.CSSAnimation = FakeCSSAnimation;
    objectEl.contentWindow.CSSTransition = FakeCSSTransition;
    return attachFakeSvgDocument(objectEl, { animations, ...options });
  }

  function commitObject(harness, file, animations) {
    harness.api.swapToFile(file, "working", true);
    const pending = harness.api.pendingNext;
    attachAnimationDocument(pending, animations);
    pending.listeners.get("load")();
    return pending;
  }

  // The real load callback can fire before the nested SVG document is reachable;
  // commit the OBJECT with no contentDocument so the sampler has to wait.
  function commitObjectWithoutDocument(harness, file) {
    harness.api.swapToFile(file, "working", true);
    const pending = harness.api.pendingNext;
    pending.contentWindow.CSSAnimation = FakeCSSAnimation;
    pending.contentWindow.CSSTransition = FakeCSSTransition;
    pending.listeners.get("load")();
    return pending;
  }

  function samplingHarness(files, transitions, options = {}) {
    return createRendererHarness({
      ...options,
      themeConfig: {
        rendering: {
          objectChannelFiles: files,
          discreteSampling: Object.fromEntries(files.map((file) => [file, 24])),
        },
        ...(transitions ? { transitions } : {}),
        ...options.themeConfig,
      },
    });
  }

  it("snaps a loop onto the shared grid while leaving a finite entrance alone", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const loop = makeAnimation(12000);
    const entrance = makeAnimation(1000, { iterations: 1 });
    commitObject(harness, "sweeping.svg", [loop, entrance]);
    assert.deepStrictEqual({ ...loop.calls[0] }, { duration: 12000, delay: 0, easing: "steps(288, end)" });
    assert.deepStrictEqual(entrance.calls, [], "one-shot animations keep their arrival timing");
  });

  it("snaps period and delay onto the sampling grid", () => {
    const { api } = samplingHarness(["sweeping.svg"]);
    const snap = (durationMs, delayMs = 0) => api.computeDiscreteSamplingTiming({ durationMs, delayMs }, 24);

    const long = snap(3200);
    assert.strictEqual(long.steps, 77);
    approx(long.durationMs, 3208.33);
    approx(long.delayMs, 0);

    const short = snap(150);
    assert.strictEqual(short.steps, 4);
    approx(short.durationMs, 166.67);

    const exact = snap(12000);
    assert.strictEqual(exact.steps, 288);
    approx(exact.durationMs, 12000);

    approx(snap(12000, -400).delayMs, -416.67);

    const tiny = snap(1);
    assert.strictEqual(tiny.steps, 1);
    approx(tiny.durationMs, 41.67);
  });

  it("aligns animations with different periods onto one start time", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const fast = makeAnimation(500, { startTime: 120 });
    const slow = makeAnimation(3200, { startTime: 40 });
    commitObject(harness, "sweeping.svg", [fast, slow]);

    assert.strictEqual(fast.startTime, 40);
    assert.strictEqual(slow.startTime, 40);

    const gridMs = 1000 / 24;
    for (const animation of [fast, slow]) {
      const { duration } = animation.calls[0];
      approx(duration, Math.round(duration / gridMs) * gridMs);
    }
  });

  it("skips transitions, paused, finished, finite and sped-up animations", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const transition = new FakeCSSTransition({ duration: 12000, startTime: 7 });
    const paused = makeAnimation(12000, { playState: "paused", startTime: 7 });
    const finished = makeAnimation(12000, { playState: "finished", startTime: 7 });
    const finite = makeAnimation(12000, { iterations: 3, startTime: 7 });
    const spedUp = makeAnimation(12000, { playbackRate: 2, startTime: 7 });
    const eligible = makeAnimation(12000, { startTime: 0 });
    commitObject(harness, "sweeping.svg", [transition, paused, finished, finite, spedUp, eligible]);

    for (const animation of [transition, paused, finished, finite, spedUp]) {
      assert.deepStrictEqual(animation.calls, []);
      assert.strictEqual(animation.startTime, 7, "the sampler leaves ineligible timelines alone");
    }
    assert.strictEqual(eligible.calls.length, 1);
  });

  it("skips an animation whose non-zero iterationStart only exists in computed timing", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const offset = makeAnimation(12000, { iterationStart: 0.5 });
    assert.strictEqual(offset.iterationStart, undefined, "Animation itself has no iterationStart");
    assert.strictEqual(offset.effect.getComputedTiming().iterationStart, 0.5);

    commitObject(harness, "sweeping.svg", [offset]);

    assert.deepStrictEqual(offset.calls, []);
    assert.strictEqual(offset.startTime, 0);
  });

  it("aligns a document only once", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const animation = makeAnimation(3200, { startTime: 50 });
    const objectEl = commitObject(harness, "sweeping.svg", [animation]);
    assert.strictEqual(animation.calls.length, 1);
    const sampledTiming = { ...animation.calls[0] };

    harness.api.applyDiscreteSampling(objectEl, "sweeping.svg");

    assert.strictEqual(animation.calls.length, 1, "a second pass never rewrites the same document");
    assert.deepStrictEqual({ ...animation.calls[0] }, sampledTiming);
    assert.strictEqual(animation.startTime, 50);
  });

  it("waits for ready before aligning a pending animation", async () => {
    const harness = samplingHarness(["sweeping.svg"]);
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const pending = makeAnimation(3200, { startTime: null });
    pending.ready = ready;
    const running = makeAnimation(3200, { startTime: 120 });
    commitObject(harness, "sweeping.svg", [pending, running]);

    assert.strictEqual(pending.calls.length, 1, "timing does not need to wait for ready");
    assert.strictEqual(pending.startTime, null, "the start time does wait for ready");
    assert.strictEqual(running.startTime, 120);

    pending.startTime = 130;
    resolveReady();
    await ready;
    await Promise.resolve();
    assert.strictEqual(pending.startTime, 120, "both animations share the earliest start time");
  });

  it("does not resume a paused animation when its ready resolves", async () => {
    const harness = samplingHarness(["sweeping.svg"]);
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const pending = makeAnimation(3200, { startTime: null });
    pending.ready = ready;
    const running = makeAnimation(3200, { startTime: 120 });
    commitObject(harness, "sweeping.svg", [pending, running]);

    pending.playState = "paused";
    resolveReady();
    await ready;
    await Promise.resolve();

    assert.strictEqual(pending.startTime, null, "a paused animation keeps its hold time");
    assert.strictEqual(running.startTime, 120);
  });

  it("ignores a pending animation whose document was replaced", async () => {
    const harness = samplingHarness(["sweeping.svg"]);
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const pending = makeAnimation(3200, { startTime: null });
    pending.ready = ready;
    const running = makeAnimation(3200, { startTime: 120 });
    const objectEl = commitObject(harness, "sweeping.svg", [pending, running]);

    // Same OBJECT element, but a new document (system-wake reload shape).
    attachFakeSvgDocument(objectEl, { animations: [] });

    resolveReady();
    await ready;
    await Promise.resolve();

    assert.strictEqual(pending.startTime, null, "the retired document's animation is not touched");
    assert.strictEqual(running.startTime, 120);
  });

  it("lets the first resolved animation establish the shared start time", async () => {
    const harness = samplingHarness(["sweeping.svg"]);
    let resolveFirst;
    let resolveSecond;
    const first = makeAnimation(3200, { startTime: null });
    const second = makeAnimation(3200, { startTime: null });
    first.ready = new Promise((resolve) => { resolveFirst = resolve; });
    second.ready = new Promise((resolve) => { resolveSecond = resolve; });
    commitObject(harness, "sweeping.svg", [first, second]);

    first.startTime = 40;
    resolveFirst();
    await first.ready;
    await Promise.resolve();
    assert.strictEqual(first.startTime, 40);

    second.startTime = 60;
    resolveSecond();
    await second.ready;
    await Promise.resolve();

    assert.strictEqual(first.startTime, 40);
    assert.strictEqual(second.startTime, 40, "the later animation adopts the first shared origin");
  });

  it("skips animations that lack a finite positive duration", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          objectChannelFiles: ["sweeping.svg"],
          discreteSampling: { "sweeping.svg": 24 },
        },
      },
    });
    const automatic = makeAnimation("auto");
    const zero = makeAnimation(0);
    commitObject(harness, "sweeping.svg", [automatic, zero]);
    assert.deepStrictEqual(automatic.calls, []);
    assert.deepStrictEqual(zero.calls, []);
  });

  it("leaves undeclared files and img playbacks untouched", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          objectChannelFiles: ["sweeping.svg", "other.svg"],
          discreteSampling: { "sweeping.svg": 24 },
        },
      },
    });
    const undeclared = makeAnimation(12000);
    commitObject(harness, "other.svg", [undeclared]);
    assert.deepStrictEqual(undeclared.calls, []);

    const imgAnimation = makeAnimation(12000);
    harness.api.swapToFile("plain.svg", "working", false);
    const img = harness.api.pendingNext;
    assert.strictEqual(img.tagName, "IMG");
    attachFakeSvgDocument(img, { animations: [imgAnimation] });
    img.listeners.get("load")();
    assert.deepStrictEqual(imgAnimation.calls, [], "the img channel exposes no contentDocument to sample");
  });

  it("reapplies the cap when the same file is committed as a fresh document", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          objectChannelFiles: ["sweeping.svg"],
          discreteSampling: { "sweeping.svg": 24 },
        },
      },
    });
    const first = makeAnimation(12000);
    commitObject(harness, "sweeping.svg", [first]);
    assert.deepStrictEqual(first.calls.map((call) => call.easing), ["steps(288, end)"]);

    const second = makeAnimation(12000);
    harness.api.swapToFile("sweeping.svg", "working", true, { forceDocumentReload: true });
    const pending = harness.api.pendingNext;
    attachAnimationDocument(pending, [second]);
    pending.listeners.get("load")();
    assert.deepStrictEqual(second.calls.map((call) => call.easing), ["steps(288, end)"]);
  });

  it("keeps low-power pause working on a sampled object document", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          objectChannelFiles: ["sleeping.svg"],
          discreteSampling: { "sleeping.svg": 24 },
        },
      },
    });
    const animation = makeAnimation(12000);
    const objectEl = commitObject(harness, "sleeping.svg", [animation]);
    harness.api.setCurrentState("sleeping");
    harness.api.setLowPowerIdleMode(true);
    harness.api.pauseCurrentSvgForLowPower();

    assert.equal(harness.api.lowPowerSvgPaused, true);
    assert.ok(objectEl.contentDocument.getElementById("clawd-low-power-pause-svg"));
  });

  it("samples an object once its document arrives after the load callback", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const animation = makeAnimation(12000);
    const objectEl = commitObjectWithoutDocument(harness, "sweeping.svg");
    assert.deepStrictEqual(animation.calls, [], "no document yet, so nothing was sampled");

    attachFakeSvgDocument(objectEl, { animations: [animation] });
    drainActiveTimers(harness, (timer) => timer.ms === 16);
    assert.deepStrictEqual(animation.calls.map((call) => call.easing), ["steps(288, end)"]);
  });

  it("stops quietly after the retry budget when the document never arrives", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const animation = makeAnimation(12000);
    const objectEl = commitObjectWithoutDocument(harness, "sweeping.svg");
    assert.ok(objectEl, "the object was committed even without a document");

    const drained = drainActiveTimers(harness, (timer) => timer.ms === 16, 200);
    assert.strictEqual(drained, 60, "after the synchronous first attempt the retry budget is bounded to 60 retries");
    assert.deepStrictEqual(animation.calls, []);
    assert.strictEqual(
      harness.warnings.filter((warning) => warning.includes("discrete sampling")).length,
      1,
      "the exhausted retry warns at most once",
    );
  });

  it("does not sample a superseded object whose document arrives late", () => {
    const harness = samplingHarness(["sweeping.svg", "fallback.svg"]);
    const supersededAnimation = makeAnimation(12000);
    const supersededObject = commitObjectWithoutDocument(harness, "sweeping.svg");

    const fallbackAnimation = makeAnimation(12000);
    commitObject(harness, "fallback.svg", [fallbackAnimation]);
    assert.deepStrictEqual(fallbackAnimation.calls.map((call) => call.easing), ["steps(288, end)"]);

    attachFakeSvgDocument(supersededObject, { animations: [supersededAnimation] });
    drainActiveTimers(harness, (timer) => timer.ms === 16);
    assert.deepStrictEqual(supersededAnimation.calls, [], "the retired object is never sampled");
  });

  it("keeps sampling a displayed object when a newer swap fails", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const animation = makeAnimation(12000);
    const objectEl = commitObjectWithoutDocument(harness, "sweeping.svg");

    // A click reaction / cue starts a newer IMG swap for another file...
    harness.api.swapToFile("reaction.svg", "working", false);
    const pendingImg = harness.api.pendingNext;
    assert.strictEqual(pendingImg.tagName, "IMG");
    // ...and that newer swap fails, so the old object keeps displaying.
    pendingImg.listeners.get("error")();
    assert.strictEqual(harness.api.clawdEl, objectEl, "the failed swap left the old object on screen");
    assert.strictEqual(harness.api.pendingNext, null);

    attachFakeSvgDocument(objectEl, { animations: [animation] });
    drainActiveTimers(harness, (timer) => timer.ms === 16);
    assert.deepStrictEqual(
      animation.calls.map((call) => call.easing),
      ["steps(288, end)"],
      "the still-displayed object finishes its pending sampling",
    );
  });

  it("resumes the displayed object's sampling when a pending swap is cancelled", () => {
    const harness = samplingHarness(["sweeping.svg", "fallback.svg"]);
    const animation = makeAnimation(12000);
    const objectEl = commitObjectWithoutDocument(harness, "sweeping.svg");

    // A newer OBJECT is pending but not yet loaded when the cue returns to A.
    harness.api.swapToFile("fallback.svg", "working", true);
    const pendingObject = harness.api.pendingNext;
    assert.strictEqual(pendingObject.tagName, "OBJECT");

    harness.electronHandlers.onStateChange("working", "sweeping.svg");
    assert.strictEqual(harness.api.clawdEl, objectEl, "the displayed object is unchanged");
    assert.strictEqual(harness.api.pendingNext, null, "the pending swap was cancelled");

    attachFakeSvgDocument(objectEl, { animations: [animation] });
    drainActiveTimers(harness, (timer) => timer.ms === 16);
    assert.deepStrictEqual(animation.calls.map((call) => call.easing), ["steps(288, end)"]);
  });

  it("stops retrying once the committed object is detached from the DOM", () => {
    const harness = samplingHarness(["sweeping.svg"]);
    const animation = makeAnimation(12000);
    const objectEl = commitObjectWithoutDocument(harness, "sweeping.svg");

    objectEl.remove();
    assert.strictEqual(objectEl.isConnected, false);

    const drained = drainActiveTimers(harness, (timer) => timer.ms === 16, 200);
    assert.ok(drained < 60, `a detached object stops early, drained ${drained} retries`);
    assert.deepStrictEqual(animation.calls, []);
    assert.strictEqual(
      harness.warnings.filter((warning) => warning.includes("discrete sampling")).length,
      0,
      "a detached object never exhausts the retry budget",
    );
  });

  it("does not sample a fading-out object replaced by a fresh document of the same file", () => {
    const harness = samplingHarness(["sweeping.svg"], { "sweeping.svg": { out: 500 } });
    const retiredAnimation = makeAnimation(12000);
    const objectEl = commitObjectWithoutDocument(harness, "sweeping.svg");

    // Re-entering the same file with a forced reload commits a second, distinct
    // OBJECT while the first is still fading out (its 500ms removal is pending).
    harness.api.swapToFile("sweeping.svg", "working", true, { forceDocumentReload: true });
    const freshObject = harness.api.pendingNext;
    assert.notStrictEqual(freshObject, objectEl);
    const freshAnimation = makeAnimation(12000);
    attachAnimationDocument(freshObject, [freshAnimation]);
    freshObject.listeners.get("load")();

    assert.strictEqual(harness.api.clawdEl, freshObject);
    assert.strictEqual(objectEl.isConnected, true, "the old object is still fading out");
    assert.deepStrictEqual(freshAnimation.calls.map((call) => call.easing), ["steps(288, end)"]);

    // The retired element's document arrives while it is still connected, but it
    // is no longer the displayed object, so its retry must retire by identity.
    attachFakeSvgDocument(objectEl, { animations: [retiredAnimation] });
    drainActiveTimers(harness, (timer) => timer.ms === 16);
    assert.deepStrictEqual(retiredAnimation.calls, []);
    assert.deepStrictEqual(freshAnimation.calls.map((call) => call.easing), ["steps(288, end)"]);
    assert.strictEqual(objectEl.isConnected, true, "the 500ms fade timer was not advanced");
  });

  describe("accessory follow sampling", () => {
    const stepMs = 1000 / 24;

    function followHarness({ sampled = true, animations = [makeAnimation(12000)] } = {}) {
      const descriptor = {
        staticFrame: { cx: 50, baseY: 40, width: 20 },
        followTarget: { id: "anchor", frame: { cx: 8, baseY: 6, width: 4 } },
      };
      const harness = createRendererHarness({
        initialObjectData: "",
        themeConfig: {
          idleFollowSvg: "follow.svg",
          eyeTracking: { states: [] },
          viewBox: { x: 0, y: 0, width: 100, height: 100 },
          rendering: { objectChannelFiles: ["follow.svg"], discreteSampling: sampled ? { "follow.svg": 24 } : {} },
          accessorySupported: true,
          accessoryPayload: { id: "cowboy-hat", assetFile: "cowboy-hat.svg", aspect: 16 / 7, widthScale: 1, offsetY: 0 },
          accessoryAttachments: { files: { "follow.svg": descriptor } },
        },
      });
      const objectEl = harness.api.pendingNext;
      const attached = attachAnimationDocument(objectEl, animations, { withEyes: true });
      let reads = 0;
      attached.elements.set("anchor", { getCTM() { reads++; return { a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }; } });
      objectEl.listeners.get("load")();
      harness.accessory.onload();
      return { ...harness, ...attached, objectEl, animations, slot: harness.api.accessorySlots.head, reads: () => reads };
    }

    function fire(timer) {
      assert.ok(timer && !timer.cleared, "expected a queued callback");
      timer.cleared = true;
      timer.callback();
    }

    it("reads on the first frame then waits for each next grid point", () => {
      const harness = followHarness();
      harness.animations[0].currentTime = 10;
      assert.ok(harness.slot.raf, "the first read stays immediate");
      assert.strictEqual(harness.slot.followTimer, null);
      const before = harness.reads();
      fire(harness.slot.raf);
      assert.strictEqual(harness.reads(), before + 1);
      assert.strictEqual(harness.slot.raf, null);
      approx(harness.slot.followTimer.ms, stepMs - 10);
      assert.strictEqual(harness.activeTimers().filter((timer) => timer.raf || timer === harness.slot.followTimer).length, 1);
      fire(harness.slot.followTimer);
      assert.strictEqual(harness.slot.followTimer, null);
      assert.ok(harness.slot.raf);
      harness.animations[0].currentTime = stepMs + 2;
      fire(harness.slot.raf);
      approx(harness.slot.followTimer.ms, stepMs - 2);
      assert.strictEqual(harness.slot.raf, null);
    });

    it("keeps unlisted and unrecorded documents on every frame", () => {
      for (const unrecorded of [false, true]) {
        const harness = followHarness({ sampled: unrecorded });
        if (unrecorded) {
          // The object is unchanged but this replacement document was never sampled.
          const fresh = attachAnimationDocument(harness.objectEl, [makeAnimation(12000)]);
          fresh.elements.set("anchor", { getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }) });
        }
        for (let i = 0; i < 3; i++) {
          fire(harness.slot.raf);
          assert.ok(harness.slot.raf);
          assert.strictEqual(harness.slot.followTimer, null);
        }
      }
    });

    it("keeps initially paused animations on every frame and finishes one-shots onto the grid", () => {
      const paused = makeAnimation(12000, { playState: "paused" });
      const pausedHarness = followHarness({ animations: [makeAnimation(12000), paused] });
      fire(pausedHarness.slot.raf);
      assert.ok(pausedHarness.slot.raf);
      assert.strictEqual(pausedHarness.slot.followTimer, null);
      paused.playState = "finished";
      fire(pausedHarness.slot.raf);
      assert.ok(pausedHarness.slot.raf, "an unsampleable document never acquires a cadence later");

      const entrance = makeAnimation(3800, { iterations: 1 });
      const harness = followHarness({ animations: [makeAnimation(12000), entrance] });
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      entrance.playState = "finished";
      harness.animations[0].currentTime = 10;
      fire(harness.slot.raf);
      assert.strictEqual(harness.slot.raf, null);
      approx(harness.slot.followTimer.ms, stepMs - 10);
      assert.deepStrictEqual(entrance.calls, [], "a one-shot keeps its arrival timing");
    });

    it("goes to the grid only after every one-shot animation finishes", () => {
      const first = makeAnimation(300, { iterations: 1 });
      const second = makeAnimation(300, { iterations: 1 });
      const harness = followHarness({ animations: [makeAnimation(12000), first, second] });
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      first.playState = "finished";
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf, "the second one-shot still moves the document");
      assert.strictEqual(harness.slot.followTimer, null);
      second.playState = "finished";
      harness.animations[0].currentTime = 10;
      fire(harness.slot.raf);
      assert.strictEqual(harness.slot.raf, null);
      approx(harness.slot.followTimer.ms, stepMs - 10);
      assert.deepStrictEqual(first.calls, [], "a one-shot keeps its arrival timing");
      assert.deepStrictEqual(second.calls, [], "a one-shot keeps its arrival timing");
    });

    it("stays on every frame while an initially paused loop is unsampleable", () => {
      const entrance = makeAnimation(300, { iterations: 1 });
      const pausedLoop = makeAnimation(12000, { playState: "paused" });
      const harness = followHarness({ animations: [makeAnimation(12000), entrance, pausedLoop] });
      fire(harness.slot.raf);
      entrance.playState = "finished";
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
    });

    it("stays on every frame for an initially paused one-shot that may start later", () => {
      const entrance = makeAnimation(300, { iterations: 1, playState: "paused" });
      const harness = followHarness({ animations: [makeAnimation(12000), entrance] });
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      entrance.playState = "finished";
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf, "an initially paused animation is never counted as a finished one-shot");
      assert.strictEqual(harness.slot.followTimer, null);
    });

    it("stays on every frame for a non-unit playback rate", () => {
      const fast = makeAnimation(12000, { playbackRate: 2 });
      const harness = followHarness({ animations: [makeAnimation(12000), fast] });
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      fast.playState = "finished";
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf, "an unsampleable animation never acquires a cadence later");
      assert.strictEqual(harness.slot.followTimer, null);
    });

    it("ignores a finished one-shot that stays on the body target", () => {
      const entrance = makeAnimation(300, { iterations: 1 });
      const harness = followHarness({ animations: [makeAnimation(12000), entrance] });
      const body = new FakeElement("g");
      body.ownerDocument = harness.svgDoc;
      body.getAnimations = () => [entrance];
      harness.api.setBodyTargetForTest(body);
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      entrance.playState = "finished";
      harness.animations[0].currentTime = 10;
      fire(harness.slot.raf);
      assert.strictEqual(harness.slot.raf, null);
      approx(harness.slot.followTimer.ms, stepMs - 10);
    });

    it("follows the grid when a one-shot finished before alignment", () => {
      const entrance = makeAnimation(300, { iterations: 1, playState: "finished" });
      const harness = followHarness({ animations: [makeAnimation(12000), entrance] });
      harness.animations[0].currentTime = 10;
      fire(harness.slot.raf);
      assert.strictEqual(harness.slot.raf, null);
      approx(harness.slot.followTimer.ms, stepMs - 10);
      assert.deepStrictEqual(entrance.calls, [], "a one-shot keeps its arrival timing");
    });

    it("stays on every frame when the document has only a one-shot", () => {
      const entrance = makeAnimation(300, { iterations: 1 });
      const harness = followHarness({ animations: [entrance] });
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      entrance.playState = "finished";
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
    });

    it("tracks body transitions every frame and returns to the grid when they end", () => {
      const harness = followHarness();
      const body = new FakeElement("g");
      body.ownerDocument = harness.svgDoc;
      let transitions = [{}];
      body.getAnimations = () => transitions;
      harness.api.setBodyTargetForTest(body);
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      transitions = [];
      fire(harness.slot.raf);
      assert.ok(harness.slot.followTimer);
      fire(harness.slot.followTimer);
      body.ownerDocument = {};
      transitions = [{}];
      fire(harness.slot.raf);
      assert.ok(harness.slot.followTimer, "a body from another document must not suppress sampling");
    });

    it("uses the grid without a body target and every frame for layered tracking", () => {
      const harness = followHarness();
      harness.api.setUseLayeredTrackingForTest(true);
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      harness.api.setUseLayeredTrackingForTest(false);
      fire(harness.slot.raf);
      assert.ok(harness.slot.followTimer);
    });

    it("wakes a waiting timer once when applying an eye move", () => {
      const harness = followHarness();
      fire(harness.slot.raf);
      const timer = harness.slot.followTimer;
      harness.api.applyEyeMove(2, 1);
      assert.strictEqual(timer.cleared, true);
      assert.strictEqual(harness.slot.followTimer, null);
      const frame = harness.slot.raf;
      assert.ok(frame);
      harness.api.applyEyeMove(3, 1);
      assert.strictEqual(harness.slot.raf, frame);
      assert.strictEqual(harness.activeTimers().filter((entry) => entry.raf).length, 1);
      fire(frame);
      const nextTimer = harness.slot.followTimer;
      harness.api.attachEyeTracking(harness.objectEl);
      assert.strictEqual(nextTimer.cleared, true, "attachment also applies the last eye move");
      assert.ok(harness.slot.raf);
      harness.api.cancelAccessoryFollow("head");
      harness.api.applyEyeMove(0, 0);
      assert.strictEqual(harness.slot.raf, null, "a stopped slot stays stopped");
    });

    it("retries shortly when the frame still observes time before the grid point", () => {
      const harness = followHarness();
      harness.animations[0].currentTime = stepMs - 0.2;
      fire(harness.slot.raf);
      approx(harness.slot.followTimer.ms, 0.2);
      fire(harness.slot.followTimer);
      fire(harness.slot.raf);
      approx(harness.slot.followTimer.ms, 0.2);
    });

    it("falls back while the representative is paused or lacks a start and rereads its resumed time", () => {
      for (const unavailable of ["paused", "start"]) {
        const harness = followHarness();
        const animation = harness.animations[0];
        if (unavailable === "paused") animation.playState = "paused";
        else animation.startTime = null;
        fire(harness.slot.raf);
        assert.ok(harness.slot.raf);
        assert.strictEqual(harness.slot.followTimer, null);
        animation.playState = "running";
        animation.startTime = 400;
        animation.currentTime = stepMs * 4 + 7;
        fire(harness.slot.raf);
        approx(harness.slot.followTimer.ms, stepMs - 7);
      }
    });

    it("does not enumerate document animations while following and uses a replacement representative", () => {
      const harness = followHarness();
      harness.svgDoc.getAnimations = () => { throw new Error("follow must not enumerate animations"); };
      harness.animations[0].currentTime = 9;
      fire(harness.slot.raf);
      approx(harness.slot.followTimer.ms, stepMs - 9);
      const freshAnimation = makeAnimation(12000);
      freshAnimation.currentTime = 23;
      const fresh = attachAnimationDocument(harness.objectEl, [freshAnimation]);
      fresh.elements.set("anchor", { getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }) });
      harness.api.applyDiscreteSampling(harness.objectEl, "follow.svg");
      fresh.svgDoc.getAnimations = () => { throw new Error("follow must use the sampled representative"); };
      fire(harness.slot.followTimer);
      fire(harness.slot.raf);
      approx(harness.slot.followTimer.ms, stepMs - 23);
    });

    it("falls back when the document cannot be read", () => {
      const harness = followHarness();
      // Geometry can be read first; a later nested-document access can fail.
      let accesses = 0;
      Object.defineProperty(harness.objectEl, "contentDocument", { get() {
        if (++accesses === 1) return harness.svgDoc;
        throw new Error("document unavailable");
      } });
      fire(harness.slot.raf);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
    });

    it("clears waiting follow timers on refresh, hide, page hiding and low power", () => {
      for (const action of ["cancel", "refresh", "hide", "petHidden", "documentHidden", "lowPower"]) {
        const harness = followHarness();
        fire(harness.slot.raf);
        const timer = harness.slot.followTimer;
        assert.ok(timer);
        const before = harness.reads();
        if (action === "cancel") harness.api.cancelAccessoryFollow("head");
        if (action === "refresh") harness.api.refreshAccessoryLayout("head");
        if (action === "hide") harness.api.hideAccessory("head");
        if (action === "petHidden") harness.electronHandlers.onPetHiddenChange(true);
        if (action === "documentHidden") {
          harness.context.document.hidden = true;
          harness.documentListeners.get("visibilitychange")();
        }
        if (action === "lowPower") harness.api.setLowPowerSvgPaused(true);
        assert.strictEqual(timer.cleared, true, action);
        assert.strictEqual(harness.slot.followTimer, null, action);
        assert.strictEqual(harness.activeTimers().includes(timer), false);
        assert.strictEqual(drainActiveTimers(harness, (entry) => entry === timer), 0, "a canceled timeout cannot queue another frame");
        if (action === "refresh") {
          assert.strictEqual(harness.reads(), before + 1);
          assert.strictEqual(harness.activeTimers().filter((entry) => entry.raf).length, 1);
        } else {
          assert.strictEqual(harness.slot.raf, null, action);
          assert.strictEqual(harness.reads(), before, action);
        }
      }
    });

    it("refreshes a mismatched key without running two follow loops", () => {
      const harness = followHarness();
      const frame = harness.slot.raf;
      harness.slot.followKey = "stale";
      fire(frame);
      assert.ok(harness.slot.raf);
      assert.strictEqual(harness.slot.followTimer, null);
      assert.strictEqual(harness.activeTimers().filter((entry) => entry.raf).length, 1);
      fire(harness.slot.raf);
      assert.strictEqual(harness.slot.raf, null);
      assert.ok(harness.slot.followTimer);
    });
  });

  describe("display scale compositor", () => {
    const FILE = "sweeping.svg";

    function scaleHarness(scale = 1.5, themeConfig = {}) {
      return samplingHarness([FILE, "other.svg"], null, {
        devicePixelRatio: scale,
        themeConfig: { idleFollowSvg: FILE, eyeTrackingStates: ["idle", "dozing"], ...themeConfig },
      });
    }

    function attachScaleDocument(objectEl, options = {}) {
      const animation = makeAnimation(12000);
      const retiredAnimation = makeAnimation(12000);
      const attached = attachAnimationDocument(objectEl, [retiredAnimation], { withEyes: true });
      const { root, svgDoc, elements } = attached;
      root.localName = options.localName || "svg";
      if (options.viewBox !== false) root.setAttribute("viewBox", "0 0 100 100");
      root.style.zoom = "";
      root.style.display = options.display || "";
      const calls = [];
      root.style = new Proxy(root.style, {
        set(target, key, value) {
          if (key === "zoom" || key === "display") calls.push(`${key}:${value}`);
          target[key] = value;
          return true;
        },
      });
      let animations = [retiredAnimation];
      root.getBoundingClientRect = () => {
        calls.push("geometry");
        // Rebuilding layout replaces the animation objects; sampling the old
        // list would leave the animations actually on screen untouched.
        animations = [animation];
        return { width: 220, height: 220 };
      };
      svgDoc.getAnimations = () => { calls.push("animations"); return animations; };
      const pageMatrix = { a: 2, b: 0.2, c: -0.1, d: 2, e: 10, f: 12 };
      elements.set("body", {
        getCTM() {
          const zoom = Number(root.style.zoom) || 1;
          return Object.fromEntries(Object.entries(pageMatrix).map(([key, value]) => [key, value / zoom]));
        },
      });
      return { ...attached, calls, animation, retiredAnimation };
    }

    function commitScaleObject(harness, file = FILE, state = "idle", options = {}) {
      harness.api.setCurrentState(state);
      harness.api.swapToFile(file, state, true);
      const objectEl = harness.api.pendingNext;
      const attached = attachScaleDocument(objectEl, options);
      objectEl.listeners.get("load")();
      return { objectEl, ...attached };
    }

    function fireTimer(harness, ms) {
      const timer = harness.activeTimers().find((entry) => entry.ms === ms);
      assert.ok(timer, `expected an active ${ms}ms timer`);
      timer.cleared = true;
      timer.callback();
      return timer;
    }

    function finishReload(harness) {
      const objectEl = harness.api.pendingNext;
      assert.ok(objectEl, "a new document is loading");
      const attached = attachScaleDocument(objectEl);
      objectEl.listeners.get("load")();
      return { objectEl, ...attached };
    }

    function followConfig() {
      return {
        viewBox: { x: 0, y: 0, width: 100, height: 100 },
        accessorySupported: true,
        accessoryPayload: { id: "cowboy-hat", assetFile: "cowboy-hat.svg", aspect: 16 / 7, widthScale: 1, offsetY: 0 },
        accessoryAttachments: {
          files: {
            [FILE]: {
              staticFrame: { cx: 50, baseY: 40, width: 20 },
              followTarget: { id: "body", frame: { cx: 8, baseY: 6, width: 4 } },
            },
          },
        },
      };
    }

    it("leaves a 100% document's zoom and layout untouched", () => {
      const harness = scaleHarness(1);
      const attached = commitScaleObject(harness);
      assert.strictEqual(attached.root.style.zoom, "");
      assert.deepStrictEqual(attached.calls, ["animations"]);
      assert.strictEqual(attached.retiredAnimation.calls.length, 1);
    });

    it("rebuilds layout before reading and sampling fresh animations at 150%", () => {
      const harness = scaleHarness();
      const attached = commitScaleObject(harness);
      assert.strictEqual(attached.root.style.zoom, String(1 / 1.5));
      assert.deepStrictEqual(attached.calls, [
        `zoom:${1 / 1.5}`, "display:none", "geometry", "display:", "animations",
      ]);
      assert.deepStrictEqual(attached.animation.calls.map((timing) => timing.easing), ["steps(288, end)"]);
      assert.deepStrictEqual(attached.retiredAnimation.calls, []);
      harness.api.applyDiscreteSampling(attached.objectEl, FILE);
      assert.strictEqual(attached.calls.length, 5, "a document is rebuilt and sampled only once");
    });

    it("restores an existing inline display value", () => {
      const attached = commitScaleObject(scaleHarness(), FILE, "idle", { display: "inline" });
      assert.strictEqual(attached.root.style.display, "inline");
      assert.deepStrictEqual(attached.calls.slice(1, 4), ["display:none", "geometry", "display:inline"]);
    });

    it("skips unlisted objects, missing viewBox, non-SVG roots and images", () => {
      const harness = scaleHarness();
      const unlisted = commitScaleObject(harness, "unlisted.svg");
      assert.deepStrictEqual(unlisted.calls, []);
      for (const options of [{ viewBox: false }, { localName: "html" }]) {
        const attached = commitScaleObject(harness, FILE, "idle", options);
        assert.strictEqual(attached.root.style.zoom, "");
        assert.deepStrictEqual(attached.calls, ["animations"]);
        assert.strictEqual(attached.retiredAnimation.calls.length, 1, "sampling still runs without scale cancellation");
      }
      harness.api.swapToFile(FILE, "working", false);
      const img = harness.api.pendingNext;
      const imageDoc = attachScaleDocument(img);
      img.listeners.get("load")();
      assert.strictEqual(harness.api.clawdEl.tagName, "IMG");
      assert.deepStrictEqual(imageDoc.calls, []);
    });

    it("waits for a late contentDocument and writes zoom once", () => {
      const harness = scaleHarness();
      const objectEl = commitObjectWithoutDocument(harness, FILE);
      const attached = attachScaleDocument(objectEl);
      fireTimer(harness, 16);
      harness.api.applyDiscreteSampling(objectEl, FILE);
      assert.deepStrictEqual(attached.calls, [
        `zoom:${1 / 1.5}`, "display:none", "geometry", "display:", "animations",
      ]);
      assert.strictEqual(attached.animation.calls.length, 1);
    });

    it("applies zoom, rebuilds layout and samples on the three-second no-load fallback", () => {
      const harness = scaleHarness();
      harness.api.swapToFile(FILE, "idle", true);
      const pending = harness.api.pendingNext;
      const attached = attachScaleDocument(pending);
      assert.deepStrictEqual(attached.calls, []);
      fireTimer(harness, 3000);
      assert.strictEqual(harness.api.pendingNext, null);
      assert.strictEqual(harness.api.clawdEl, pending);
      assert.strictEqual(harness.api.currentDisplayedSvg, FILE);
      assert.strictEqual(attached.root.style.zoom, String(1 / 1.5));
      assert.deepStrictEqual(attached.calls, [
        `zoom:${1 / 1.5}`, "display:none", "geometry", "display:", "animations",
      ]);
      assert.deepStrictEqual(attached.animation.calls.map((timing) => timing.easing), ["steps(288, end)"]);
      assert.deepStrictEqual(attached.retiredAnimation.calls, []);
    });

    it("preserves all accessory matrix components before and after zoom", () => {
      for (const scale of [1, 1.5]) {
        const harness = scaleHarness(scale, followConfig());
        harness.accessory.onload();
        const attached = commitScaleObject(harness);
        const committedMatrix = { ...harness.api.accessorySlots.head.lastLayout.matrix };
        fireTimer(harness, 16);
        assert.deepStrictEqual({ ...harness.api.accessorySlots.head.lastLayout.matrix }, committedMatrix);
        // A display change before reload must keep using this document's zoom.
        harness.context.window.devicePixelRatio = 2;
        fireTimer(harness, 1000 / 24);
        fireTimer(harness, 16);
        assert.deepStrictEqual({ ...harness.api.accessorySlots.head.lastLayout.matrix }, committedMatrix);
        assert.strictEqual(attached.root.style.zoom, scale === 1 ? "" : String(1 / scale));
      }
      const harness = scaleHarness(1.5, followConfig());
      harness.accessory.onload();
      const attached = commitScaleObject(harness, FILE, "idle", { viewBox: false });
      const matrix = { ...harness.api.accessorySlots.head.lastLayout.matrix };
      fireTimer(harness, 16);
      assert.deepStrictEqual({ ...harness.api.accessorySlots.head.lastLayout.matrix }, matrix);
      assert.strictEqual(attached.root.style.zoom, "", "a document without a zoom entry keeps its CTM");
    });

    it("reloads the same file and non-idle displayed state after settling, detaching eyes first", () => {
      const harness = scaleHarness(1.5, { eyeTrackingStates: ["mini-idle"] });
      const old = commitScaleObject(harness, FILE, "mini-idle");
      harness.api.setCurrentState("working");
      assert.ok(harness.api.eyeTarget);
      harness.changeDisplayScale(2);
      assert.strictEqual(harness.api.pendingNext, null, "wait for display changes to settle");
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.eyeTarget, null, "the old document's eyes are detached before loading");
      assert.strictEqual(harness.api.pendingSvgFile, FILE);
      assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
      assert.strictEqual(harness.api.pendingNext.__clawdPendingState, "mini-idle");
      assert.notStrictEqual(harness.api.pendingNext, old.objectEl);
      const fresh = finishReload(harness);
      assert.strictEqual(fresh.root.style.zoom, "0.5");
      assert.strictEqual(harness.api.currentDisplayedState, "mini-idle");
      harness.changeDisplayScale(1);
      fireTimer(harness, 400);
      const unscaled = finishReload(harness);
      assert.strictEqual(unscaled.root.style.zoom, "");
      assert.deepStrictEqual(unscaled.calls, ["animations"]);
    });

    it("reloads hidden documents without clearing the hidden class", () => {
      const harness = scaleHarness();
      const old = commitScaleObject(harness);
      harness.electronHandlers.onPetHiddenChange(true);
      assert.ok(harness.context.document.documentElement.classList.contains("pet-hidden"));
      harness.changeDisplayScale(2);
      fireTimer(harness, 400);
      const fresh = finishReload(harness);
      assert.notStrictEqual(fresh.objectEl, old.objectEl);
      assert.strictEqual(fresh.root.style.zoom, "0.5");
      assert.ok(harness.context.document.documentElement.classList.contains("pet-hidden"));
    });

    it("debounces bursts and skips a scale that returns to the document's zoom", () => {
      const harness = scaleHarness();
      commitScaleObject(harness);
      const token = harness.api.activeSwapToken;
      harness.changeDisplayScale(1.25);
      harness.changeDisplayScale(2);
      harness.changeDisplayScale(1.75);
      assert.strictEqual(harness.api.pendingNext, null);
      assert.strictEqual(harness.activeTimers().filter((timer) => timer.ms === 400).length, 1);
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.activeSwapToken, token + 1);
      const fresh = finishReload(harness);
      harness.changeDisplayScale(2);
      harness.changeDisplayScale(1.75);
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.clawdEl, fresh.objectEl);
      assert.strictEqual(harness.api.pendingNext, null);
      assert.strictEqual(harness.api.activeSwapToken, token + 1);
    });

    it("does not reload images, unlisted files or already matching documents", () => {
      for (const channel of ["image", "unlisted", "matching", "100%"]) {
        const harness = scaleHarness(channel === "100%" ? 1 : 1.5);
        if (channel === "image") {
          harness.api.swapToFile(FILE, "idle", false);
          harness.api.pendingNext.listeners.get("load")();
        } else {
          commitScaleObject(harness, channel === "unlisted" ? "unlisted.svg" : FILE);
        }
        const token = harness.api.activeSwapToken;
        // One change away and back still produces a change notification.
        harness.changeDisplayScale(2);
        if (channel === "matching") harness.changeDisplayScale(1.5);
        if (channel === "100%") harness.changeDisplayScale(1);
        fireTimer(harness, 400);
        assert.strictEqual(harness.api.pendingNext, null, channel);
        assert.strictEqual(harness.api.activeSwapToken, token, channel);
      }
    });

    it("rechecks a pending swap after it commits or is cancelled", () => {
      for (const cancelled of [false, true]) {
        const harness = scaleHarness();
        commitScaleObject(harness);
        harness.api.swapToFile("other.svg", "idle", true);
        const pending = harness.api.pendingNext;
        harness.changeDisplayScale(2);
        fireTimer(harness, 400);
        assert.strictEqual(harness.api.pendingNext, pending, "a pending swap owns the next document");
        if (cancelled) {
          harness.electronHandlers.onStateChange("idle", FILE);
          assert.strictEqual(harness.api.pendingNext, null);
          fireTimer(harness, 400);
          assert.strictEqual(harness.api.pendingSvgFile, FILE, "the unchanged old document still needs a reload");
        } else {
          attachScaleDocument(pending);
          pending.listeners.get("load")();
          const token = harness.api.activeSwapToken;
          fireTimer(harness, 400);
          assert.strictEqual(harness.api.pendingNext, null, "the committed document already has the new zoom");
          assert.strictEqual(harness.api.activeSwapToken, token);
        }
      }
    });

    it("uses the latest scale when an accessory waiter commits without another reload", () => {
      const harness = scaleHarness(1.5, followConfig());
      harness.api.swapToFile(FILE, "idle", true);
      const pending = harness.api.pendingNext;
      const attached = attachScaleDocument(pending);
      pending.listeners.get("load")();
      assert.strictEqual(harness.api.pendingNext, pending);
      assert.strictEqual(pending.__clawdWaitingForAccessory, true);
      assert.deepStrictEqual(attached.calls, [], "the waiting document has not been sampled");
      harness.changeDisplayScale(2);
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.pendingNext, pending);
      harness.accessory.onload();
      assert.strictEqual(harness.api.pendingNext, null);
      assert.strictEqual(harness.api.clawdEl, pending);
      assert.strictEqual(attached.root.style.zoom, "0.5");
      assert.strictEqual(attached.animation.calls.length, 1);
      const token = harness.api.activeSwapToken;
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.pendingNext, null);
      assert.strictEqual(harness.api.clawdEl, pending);
      assert.strictEqual(harness.api.activeSwapToken, token, "the committed zoom already matches the scale");
    });

    it("waits for system wake completion even after its object committed", () => {
      const harness = scaleHarness();
      commitScaleObject(harness);
      // Wake readiness can still be pending after pendingNext has been cleared.
      harness.api.setPendingSystemWakeId("wake");
      harness.changeDisplayScale(2);
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.pendingNext, null);
      harness.api.setPendingSystemWakeId(null);
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.pendingSvgFile, FILE);
    });

    it("resumes low-power documents and accessory following before pausing the fresh document", () => {
      const harness = scaleHarness(1.5, followConfig());
      harness.accessory.onload();
      const old = commitScaleObject(harness);
      harness.api.setLowPowerIdleMode(true);
      fireTimer(harness, 5000);
      assert.strictEqual(harness.api.lowPowerSvgPaused, true);
      assert.ok(old.svgDoc.getElementById("clawd-low-power-pause-svg"));
      assert.strictEqual(harness.api.accessorySlots.head.raf, null);
      harness.changeDisplayScale(2);
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.lowPowerSvgPaused, false);
      assert.strictEqual(old.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
      assert.ok(harness.api.accessorySlots.head.raf, "following resumes while loading");
      const fresh = finishReload(harness);
      assert.strictEqual(fresh.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
      assert.ok(harness.api.accessorySlots.head.raf);
      fireTimer(harness, 5000);
      assert.ok(fresh.svgDoc.getElementById("clawd-low-power-pause-svg"));
      assert.strictEqual(harness.api.accessorySlots.head.raf, null);
      assert.deepStrictEqual(
        harness.electronCalls.filter((call) => call.name === "setLowPowerIdlePaused").map((call) => call.args[0]),
        [true, false, true],
      );
    });

    it("keeps the old object, eyes and a fresh low-power timer when reload fails", () => {
      const harness = scaleHarness();
      const old = commitScaleObject(harness);
      harness.api.setLowPowerIdleMode(true);
      const oldTimer = harness.activeTimers().find((timer) => timer.ms === 5000);
      harness.changeDisplayScale(2);
      fireTimer(harness, 400);
      const pending = harness.api.pendingNext;
      pending.listeners.get("error")();
      assert.strictEqual(harness.api.pendingNext, null, "failed scale reload never falls back to an image");
      assert.strictEqual(harness.api.clawdEl, old.objectEl);
      assert.strictEqual(harness.api.eyeTarget, old.elements.get("eyes-js"));
      assert.strictEqual(oldTimer.cleared, true);
      fireTimer(harness, 5000);
      assert.strictEqual(harness.api.lowPowerSvgPaused, true);
      assert.ok(old.svgDoc.getElementById("clawd-low-power-pause-svg"));
    });

    it("superseded reloads leave eyes detached and recheck the winning document", () => {
      const harness = scaleHarness();
      const old = commitScaleObject(harness);
      harness.changeDisplayScale(2);
      fireTimer(harness, 400);
      harness.api.swapToFile("other.svg", "dozing", true);
      assert.strictEqual(harness.api.eyeTarget, null, "superseding does not reattach the old eyes");
      const fresh = finishReload(harness);
      assert.notStrictEqual(fresh.objectEl, old.objectEl);
      assert.strictEqual(harness.api.eyeTarget, fresh.elements.get("eyes-js"));
      const token = harness.api.activeSwapToken;
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.pendingNext, null);
      assert.strictEqual(harness.api.activeSwapToken, token);
    });

    it("retries a superseded reload when state returns to the displayed file", () => {
      const harness = scaleHarness();
      const old = commitScaleObject(harness);
      harness.changeDisplayScale(2);
      fireTimer(harness, 400);
      harness.api.swapToFile("other.svg", "idle", true);
      assert.strictEqual(harness.api.eyeTarget, null);
      harness.electronHandlers.onStateChange("idle", FILE);
      assert.strictEqual(harness.api.clawdEl, old.objectEl);
      assert.strictEqual(harness.api.pendingNext, null);
      fireTimer(harness, 400);
      assert.strictEqual(harness.api.pendingSvgFile, FILE);
      assert.strictEqual(finishReload(harness).root.style.zoom, "0.5");
    });

    it("rebuilds resolution queries and responds to a second change", () => {
      const harness = scaleHarness(1);
      commitScaleObject(harness);
      assert.deepStrictEqual(harness.mediaQueries.map((query) => query.query), ["(resolution: 1dppx)"]);
      harness.changeDisplayScale(1.5);
      assert.strictEqual(harness.mediaQueries.at(-1).query, "(resolution: 1.5dppx)");
      fireTimer(harness, 400);
      finishReload(harness);
      harness.changeDisplayScale(2);
      assert.strictEqual(harness.mediaQueries.at(-1).query, "(resolution: 2dppx)");
      fireTimer(harness, 400);
      assert.strictEqual(finishReload(harness).root.style.zoom, "0.5");
    });

    it("boots without matchMedia", () => {
      const harness = samplingHarness([FILE], null, { withoutMatchMedia: true });
      const attached = commitScaleObject(harness);
      assert.strictEqual(harness.api.clawdEl, attached.objectEl);
      assert.strictEqual(harness.mediaQueries.length, 0);
    });
  });
});

describe("renderer displayed-visual settlement", () => {
  function visualRequest(generation, file, displayState = "working") {
    return {
      themeId: "clawd",
      logicalState: displayState,
      displayState,
      file,
      source: "state",
      visualGeneration: generation,
    };
  }

  function settlements(harness) {
    return harness.electronCalls
      .filter((call) => call.name === "notifyPetVisualSettled")
      .map((call) => call.args[0]);
  }

  it("ACKs a verified img swap and an already-displayed request exactly once each", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onStateChange(visualRequest(1, "working.svg"));
    harness.api.pendingNext.listeners.get("load")();
    harness.electronHandlers.onStateChange(visualRequest(2, "working.svg"));

    assert.deepStrictEqual(settlements(harness).map((entry) => ({
      generation: entry.visualGeneration,
      outcome: entry.outcome,
      actualFile: entry.actualFile,
      verified: entry.verified,
    })), [
      { generation: 1, outcome: "swapped", actualFile: "working.svg", verified: true },
      { generation: 2, outcome: "already-displayed", actualFile: "working.svg", verified: true },
    ]);
  });

  it("retargets a same-file pending swap to the latest generation", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onStateChange(visualRequest(10, "working.svg"));
    const pending = harness.api.pendingNext;
    harness.electronHandlers.onStateChange(visualRequest(11, "working.svg"));
    pending.listeners.get("load")();

    assert.deepStrictEqual(settlements(harness).map((entry) => entry.visualGeneration), [11]);
  });

  for (const objectChannel of [false, true]) {
    it(`replays the displayed compaction SVG through the ${objectChannel ? "object" : "img"} channel`, () => {
      const harness = createRendererHarness({
        themeConfig: objectChannel ? { rendering: { objectChannelFiles: ["sweeping.svg"] } } : {},
      });
      harness.electronHandlers.onStateChange(visualRequest(12, "sweeping.svg", "sweeping"));
      const first = harness.api.pendingNext;
      first.listeners.get("load")();
      harness.electronHandlers.onStateChange({
        ...visualRequest(13, "sweeping.svg", "sweeping"), restartAnimation: true,
      });
      const replay = harness.api.pendingNext;
      assert.ok(replay, "completion must load a fresh animation timeline");
      assert.notStrictEqual(replay, first);
      assert.notStrictEqual(objectChannel ? replay.data : replay.src, objectChannel ? first.data : first.src);
      assert.strictEqual(replay.tagName, objectChannel ? "OBJECT" : "IMG");
      replay.listeners.get("load")();
      assert.deepStrictEqual(settlements(harness).map(entry => entry.outcome), ["swapped", "swapped"]);
    });
  }

  it("reports an object-to-img recovery as a verified fallback", () => {
    const harness = createRendererHarness({
      themeConfig: { trustedScriptedSvgFiles: ["scripted.svg"] },
    });
    harness.electronHandlers.onStateChange(visualRequest(20, "scripted.svg"));
    const objectPending = harness.api.pendingNext;
    assert.strictEqual(objectPending.tagName, "OBJECT");
    objectPending.listeners.get("error")();
    const imagePending = harness.api.pendingNext;
    assert.strictEqual(imagePending.tagName, "IMG");
    imagePending.listeners.get("load")();

    assert.deepStrictEqual(settlements(harness).map((entry) => ({
      generation: entry.visualGeneration,
      outcome: entry.outcome,
      channel: entry.channel,
      verified: entry.verified,
    })), [
      { generation: 20, outcome: "fallback", channel: "img", verified: true },
    ]);
  });

  it("selects the document-backed channel only for configured SVG basenames", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          svgChannel: "auto",
          objectChannelFiles: ["bender.svg"],
        },
      },
    });

    harness.electronHandlers.onStateChange(visualRequest(21, "bender.svg", "working"));
    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    assert.match(harness.api.pendingNext.data, /bender\.svg\?_t=/);
    harness.api.pendingNext.listeners.get("load")();

    harness.electronHandlers.onStateChange(visualRequest(22, "ordinary.svg", "working"));
    assert.strictEqual(harness.api.pendingNext.tagName, "IMG");
    assert.match(harness.api.pendingNext.src, /ordinary\.svg\?_t=/);
  });

  it("never claims an errored img request was displayed", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onStateChange(visualRequest(30, "broken.svg"));
    harness.api.pendingNext.listeners.get("error")();

    assert.deepStrictEqual(settlements(harness).map((entry) => ({
      generation: entry.visualGeneration,
      outcome: entry.outcome,
      verified: entry.verified,
    })), [
      { generation: 30, outcome: "failed", verified: false },
    ]);
    assert.strictEqual(harness.api.currentDisplayedSvg, "current.svg");
  });

  it("keeps a pending notification request intact across the immediate Kimi media pulse", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onStateChange(visualRequest(31, "working.svg"));
    const pending = harness.api.pendingNext;
    assert.ok(pending);

    harness.electronHandlers.onKimiPermissionPulse();
    assert.strictEqual(harness.api.pendingNext, pending);
    pending.listeners.get("load")();

    assert.deepStrictEqual(settlements(harness).map((entry) => ({
      generation: entry.visualGeneration,
      outcome: entry.outcome,
      verified: entry.verified,
    })), [
      { generation: 31, outcome: "swapped", verified: true },
    ]);
  });

  it("cancels an older different-file pending swap before ACKing the displayed visual", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onStateChange(visualRequest(39, "notification.svg", "notification"));
    harness.api.pendingNext.listeners.get("load")();

    harness.electronHandlers.onStateChange(visualRequest(40, "working.svg"));
    const staleWorking = harness.api.pendingNext;
    harness.electronHandlers.onStateChange(visualRequest(41, "notification.svg", "notification"));

    assert.strictEqual(harness.api.pendingNext, null);
    harness.electronHandlers.onKimiPermissionPulse();
    const notificationPulse = harness.api.pendingNext;
    assert.ok(notificationPulse);
    staleWorking.listeners.get("load")();
    assert.strictEqual(harness.api.pendingNext, notificationPulse);
    assert.strictEqual(harness.api.currentDisplayedSvg, "notification.svg");
    notificationPulse.listeners.get("load")();

    assert.deepStrictEqual(settlements(harness).map((entry) => ({
      generation: entry.visualGeneration,
      outcome: entry.outcome,
      actualFile: entry.actualFile,
    })), [
      { generation: 39, outcome: "swapped", actualFile: "notification.svg" },
      { generation: 40, outcome: "failed", actualFile: "notification.svg" },
      { generation: 41, outcome: "already-displayed", actualFile: "notification.svg" },
    ]);
    assert.strictEqual(harness.api.currentDisplayedSvg, "notification.svg");
  });

  it("ignores a malformed object request instead of constructing an undefined asset URL", () => {
    const harness = createRendererHarness();
    const displayed = harness.api.clawdEl;

    harness.electronHandlers.onStateChange({
      themeId: "clawd",
      logicalState: "working",
      displayState: "working",
      source: "state",
    });

    assert.strictEqual(harness.api.clawdEl, displayed);
    assert.strictEqual(harness.api.pendingNext, null);
    assert.ok(harness.warnings.some((warning) => warning.includes("malformed visual request")));
  });

  it("preload forwards only the bounded settlement contract", () => {
    const loader = loadPreloadWithElectron();
    try {
      loader.electronAPI.notifyPetVisualSettled({
        themeId: "clawd",
        displayState: "idle",
        requestedFile: "idle.svg",
        actualFile: "idle.svg",
        channel: "img",
        verified: true,
        visualGeneration: 4,
        outcome: "swapped",
        injected: "drop-me",
      });
      const sent = loader.sentToMain.find((entry) => entry.channel === "pet-visual-settled");
      assert.ok(sent);
      assert.strictEqual(sent.args[0].injected, undefined);
      assert.deepStrictEqual(sent.args[0], {
        themeId: "clawd",
        displayState: "idle",
        requestedFile: "idle.svg",
        actualFile: "idle.svg",
        channel: "img",
        verified: true,
        visualGeneration: 4,
        outcome: "swapped",
      });
    } finally {
      loader.restore();
    }
  });
});

describe("renderer test-result reactions", () => {
  it("replaces pass bursts instead of accumulating confetti nodes", () => {
    const harness = createRendererHarness();

    harness.electronHandlers.onPlayTestReaction("pass");
    assert.strictEqual(harness.particleLayer.children.length, 18);
    assert.ok(harness.particleLayer.children.every((node) => node.className === "clawd-test-confetti"));
    const firstBurst = [...harness.particleLayer.children];

    harness.electronHandlers.onPlayTestReaction("pass");
    assert.strictEqual(harness.particleLayer.children.length, 18);
    assert.ok(firstBurst.every((node) => node.isConnected === false));
    assert.strictEqual(
      harness.activeTimers().filter((timer) => timer.ms >= 1500 && timer.ms <= 1700).length,
      18
    );
  });

  it("clears confetti, shakes only the facing layer, and cleans up after 650ms", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onPlayTestReaction("pass");

    harness.electronHandlers.onPlayTestReaction("fail");
    assert.strictEqual(harness.particleLayer.children.length, 0);
    assert.strictEqual(harness.facingStage.classList.contains("clawd-test-shake"), true);
    assert.strictEqual(harness.container.classList.contains("clawd-test-shake"), false);

    const shakeTimer = harness.activeTimers().find((timer) => timer.ms === 650);
    assert.ok(shakeTimer);
    shakeTimer.cleared = true;
    shakeTimer.callback();
    assert.strictEqual(harness.facingStage.classList.contains("clawd-test-shake"), false);
  });

  it("suppresses new reactions and clears an active one when DND turns on", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onPlayTestReaction("pass");
    assert.strictEqual(harness.particleLayer.children.length, 18);

    harness.electronHandlers.onDndChange(true);
    assert.strictEqual(harness.particleLayer.children.length, 0);
    harness.electronHandlers.onPlayTestReaction("fail");
    assert.strictEqual(harness.facingStage.classList.contains("clawd-test-shake"), false);
  });

  it("keeps mini mirroring and viewport translation independent from failure shake", () => {
    const css = readNormalized(path.join(__dirname, "..", "src", "styles.css"));
    assert.match(css, /#pet-facing-stage\.clawd-test-shake\s*\{[^}]*animation:/);
    assert.match(css, /@keyframes clawd-test-shake\s*\{[\s\S]*translate:[\s\S]*rotate:/);
    assert.ok(!/#pet-container\.clawd-test-shake/.test(css));
    assert.match(css, /#pet-container\.mini-left #pet-facing-stage\s*\{[^}]*scale:\s*-1 1;/);
  });

  it("preload forwards only pass/fail wire values", () => {
    const harness = loadPreloadWithElectron();
    try {
      const seen = [];
      harness.electronAPI.onPlayTestReaction((result) => seen.push(result));
      harness.emitFromMain("play-test-reaction", "pass");
      harness.emitFromMain("play-test-reaction", "unexpected");
      harness.emitFromMain("play-test-reaction", "fail");
      assert.deepStrictEqual(seen, ["pass", "fail"]);
    } finally {
      harness.restore();
    }
  });
});

describe("hidden pet page", () => {
  it("hidden pet page: sets the html class idempotently from hidden notifications", () => {
    const harness = createRendererHarness();
    const root = harness.context.document.documentElement;
    for (const hidden of [true, true, false, false]) {
      harness.electronHandlers.onPetHiddenChange(hidden);
      assert.strictEqual(root.classList.contains("pet-hidden"), hidden);
    }
  });

  it("hidden pet page: leaves low-power pause feedback and SVG styles alone", () => {
    const harness = createRendererHarness();
    const svg = attachFakeSvgDocument(harness.clawd);
    const scriptedPauses = [];
    harness.clawd.contentWindow.__clawdSetLowPowerPaused = (paused) => scriptedPauses.push(paused);
    harness.api.setCurrentState("idle");

    harness.electronHandlers.onPetHiddenChange(true);
    harness.electronHandlers.onPetHiddenChange(false);

    assert.strictEqual(harness.electronCalls.some((call) => call.name === "setLowPowerIdlePaused"), false);
    assert.strictEqual(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
    assert.strictEqual(svg.root.pauseCalls, 0);
    assert.strictEqual(svg.root.unpauseCalls, 0);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false);
    assert.deepStrictEqual(scriptedPauses, []);
  });

  it("hidden pet page: preload forwards pet-hidden-change to the callback", () => {
    const harness = loadPreloadWithElectron();
    try {
      const seen = [];
      harness.electronAPI.onPetHiddenChange((hidden) => seen.push(hidden));
      harness.emitFromMain("pet-hidden-change", true);
      harness.emitFromMain("pet-hidden-change", false);
      assert.deepStrictEqual(seen, [true, false]);
    } finally {
      harness.restore();
    }
  });

  it("hidden pet page: loaded CSS hides the html root and all descendants with important priority", () => {
    const css = readNormalized(path.join(__dirname, "..", "src", "styles.css"));
    assert.match(css, /html\.pet-hidden\s*,\s*html\.pet-hidden\s+\*\s*\{\s*visibility:\s*hidden\s*!important\s*;\s*\}/);
    const html = readNormalized(path.join(__dirname, "..", "src", "index.html"));
    assert.match(html, /<link\b[^>]*rel="stylesheet"[^>]*href="styles\.css"[^>]*>/);
  });
});

describe("renderer low-power idle mode", () => {
  it("keeps collapsing and sleeping in the renderer pause policy and tick pause set", () => {
    const rendererSource = readNormalized(RENDERER);
    const tickSource = readNormalized(path.join(__dirname, "..", "src", "tick.js"));
    const expected = '["idle", "mini-idle", "dozing", "collapsing", "sleeping"]';

    assert.ok(rendererSource.includes('DEEP_SLEEP_PAUSE_STATES = new Set(["collapsing", "sleeping"])'));
    assert.ok(rendererSource.includes('LOW_POWER_OPTIONAL_PAUSE_STATES = new Set(["idle", "mini-idle", "dozing"])'));
    assert.doesNotMatch(rendererSource, /LOW_POWER_PAUSE_STATES\s*=\s*new Set/);
    assert.ok(tickSource.includes(`LOW_POWER_PAUSE_STATES = new Set(${expected})`));
  });

  it("pauses collapsing and sleeping SVG animations at a stable currentTime", () => {
    for (const state of ["collapsing", "sleeping"]) {
      const harness = createRendererHarness();
      const svg = attachFakeSvgDocument(harness.clawd);
      let paused = false;
      let time = 120;
      const animation = {
        playState: "running",
        get currentTime() {
          return paused ? time : (time += 10);
        },
      };
      svg.root.getAnimations = () => [animation];
      const pause = svg.root.pauseAnimations;
      svg.root.pauseAnimations = () => {
        paused = true;
        pause();
      };

      harness.api.setCurrentState(state);
      harness.api.setLowPowerIdleMode(true);
      harness.api.pauseCurrentSvgForLowPower();

      const firstTime = animation.currentTime;
      const secondTime = animation.currentTime;
      assert.equal(firstTime, secondTime, `${state} animation currentTime must stop`);
      assert.ok(svg.svgDoc.getElementById("clawd-low-power-pause-svg"));
      assert.equal(harness.api.lowPowerSvgPaused, true);
    }
  });

  it("pauses collapsing and sleeping even when low-power idle mode is off", () => {
    for (const state of ["collapsing", "sleeping"]) {
      const harness = createRendererHarness();
      const svg = attachFakeSvgDocument(harness.clawd);
      harness.api.setCurrentState(state);
      harness.api.scheduleLowPowerIdlePause();

      const timer = harness.activeTimers().find((candidate) => candidate.ms === 5000);
      assert.ok(timer, `${state} should schedule a pause`);
      timer.cleared = true;
      timer.callback();

      assert.equal(harness.api.lowPowerSvgPaused, true, `${state} should pause`);
      assert.ok(svg.svgDoc.getElementById("clawd-low-power-pause-svg"));
    }
  });

  it("keeps optional idle states playing when low-power idle mode is off", () => {
    for (const state of ["idle", "mini-idle", "dozing"]) {
      const harness = createRendererHarness();
      const svg = attachFakeSvgDocument(harness.clawd);
      harness.api.setCurrentState(state);
      harness.api.scheduleLowPowerIdlePause();

      assert.equal(
        harness.activeTimers().some((candidate) => candidate.ms === 5000),
        false,
        `${state} should not schedule a pause`
      );
      assert.equal(harness.api.lowPowerSvgPaused, false);
      assert.equal(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
    }
  });

  it("keeps deep sleep paused and resumes idle when low-power mode is turned off", () => {
    const sleepingHarness = createRendererHarness();
    const sleepingSvg = attachFakeSvgDocument(sleepingHarness.clawd);
    sleepingHarness.api.setCurrentState("sleeping");
    sleepingHarness.api.setLowPowerIdleMode(true);
    const sleepingTimer = sleepingHarness.activeTimers().find((timer) => timer.ms === 5000);
    sleepingTimer.cleared = true;
    sleepingTimer.callback();
    assert.equal(sleepingHarness.api.lowPowerSvgPaused, true);

    sleepingHarness.api.setLowPowerIdleMode(false);
    assert.equal(sleepingHarness.api.lowPowerSvgPaused, true, "deep sleep stays paused");
    const rescheduled = sleepingHarness.activeTimers().find((timer) => timer.ms === 5000);
    assert.ok(rescheduled, "deep sleep should stay on the pause schedule");
    rescheduled.cleared = true;
    rescheduled.callback();
    assert.equal(sleepingHarness.api.lowPowerSvgPaused, true);
    assert.ok(sleepingSvg.svgDoc.getElementById("clawd-low-power-pause-svg"));

    const idleHarness = createRendererHarness();
    const idleSvg = attachFakeSvgDocument(idleHarness.clawd);
    idleHarness.api.setCurrentState("idle");
    idleHarness.api.setLowPowerIdleMode(true);
    const idleTimer = idleHarness.activeTimers().find((timer) => timer.ms === 5000);
    idleTimer.cleared = true;
    idleTimer.callback();
    assert.equal(idleHarness.api.lowPowerSvgPaused, true);

    idleHarness.api.setLowPowerIdleMode(false);
    assert.equal(idleHarness.api.lowPowerSvgPaused, false);
    assert.equal(idleSvg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
  });

  it("re-pauses deep sleep after a system wake even when low-power mode is off", () => {
    const harness = createRendererHarness();
    const svg = attachFakeSvgDocument(harness.clawd);
    harness.api.setCurrentState("sleeping");
    harness.api.scheduleLowPowerIdlePause();
    const timer = harness.activeTimers().find((candidate) => candidate.ms === 5000);
    timer.cleared = true;
    timer.callback();
    assert.equal(harness.api.lowPowerSvgPaused, true);

    harness.electronHandlers.onSystemWake({ id: "wake-deep-off", trigger: "resume", attempt: 0 });
    assert.equal(harness.api.lowPowerSvgPaused, false);
    assert.equal(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);

    const rescheduled = harness.activeTimers().find((candidate) => candidate.ms === 5000);
    assert.ok(rescheduled, "wake should restart the grace period");
    rescheduled.cleared = true;
    rescheduled.callback();
    assert.equal(harness.api.lowPowerSvgPaused, true);
  });

  it("does not pause during a reaction and re-pauses when the state is re-sent", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd);
    harness.api.setCurrentState("sleeping");

    harness.electronHandlers.onPlayClickReaction("wave.svg", 1000);
    assert.equal(harness.api.isReacting, true);
    assert.equal(harness.api.shouldPauseForLowPower(), false);
    harness.api.scheduleLowPowerIdlePause();
    assert.equal(harness.activeTimers().some((timer) => timer.ms === 5000), false);
    assert.equal(harness.api.lowPowerSvgPaused, false);

    const reactionTimer = harness.activeTimers().find((timer) => timer.ms === 1000);
    assert.ok(reactionTimer);
    reactionTimer.cleared = true;
    reactionTimer.callback();
    assert.equal(harness.api.isReacting, false);

    // main's resume-from-reaction handler re-sends the current state, which is
    // what puts deep sleep back on the pause schedule.
    harness.electronHandlers.onStateChange("sleeping", "sleep.svg");
    const pauseTimer = harness.activeTimers().find((timer) => timer.ms === 5000);
    assert.ok(pauseTimer);
    pauseTimer.cleared = true;
    pauseTimer.callback();
    assert.equal(harness.api.lowPowerSvgPaused, true);
  });

  it("uses the deep-sleep static image override regardless of the low-power switch", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          lowPowerStaticImageOverrides: {
            sleeping: { from: "sleep.svg", to: "sleep-static.png" },
            idle: { from: "idle.svg", to: "idle-static.png" },
          },
        },
      },
    });

    assert.equal(harness.api.resolveLowPowerStaticImageOverride("sleeping", "sleep.svg"), "sleep-static.png");
    assert.equal(harness.api.resolveLowPowerStaticImageOverride("idle", "idle.svg"), null);

    harness.api.setLowPowerIdleMode(true);
    assert.equal(harness.api.resolveLowPowerStaticImageOverride("idle", "idle.svg"), "idle-static.png");
  });

  it("counts animation delay when waiting for a low-power boundary", () => {
    const harness = createRendererHarness();
    const animation = (timing) => ({
      playState: "running",
      effect: {
        getComputedTiming: () => timing,
        getTiming: () => ({ direction: timing.direction }),
      },
    });

    const delayedFinite = animation({
      localTime: 5000,
      endTime: 13000,
      activeDuration: 7000,
      delay: 6000,
      duration: 7000,
      direction: "normal",
    });
    assert.equal(
      harness.api.getLowPowerAnimationBoundaryDelayMs({ getAnimations: () => [delayedFinite] }),
      8000
    );

    const delayedLoop = animation({
      localTime: 1000,
      endTime: Infinity,
      activeDuration: Infinity,
      delay: 3000,
      duration: 2000,
      direction: "normal",
    });
    assert.equal(
      harness.api.getLowPowerAnimationBoundaryDelayMs({ getAnimations: () => [delayedLoop] }),
      2000
    );
  });

  it("waits for the animation boundary after the low-power grace period", () => {
    const harness = createRendererHarness();
    const svg = attachFakeSvgDocument(harness.clawd);
    const animation = {
      playState: "running",
      effect: {
        getComputedTiming: () => ({
          localTime: 1000,
          endTime: Infinity,
          activeDuration: Infinity,
          delay: 0,
          duration: 4500,
          direction: "normal",
        }),
        getTiming: () => ({ direction: "normal" }),
      },
    };
    svg.root.getAnimations = () => [animation];

    harness.api.setCurrentState("sleeping");
    harness.api.scheduleLowPowerIdlePause();

    const graceTimer = harness.activeTimers().find((timer) => timer.ms === 5000);
    assert.ok(graceTimer, "the 5s grace period should be scheduled");
    graceTimer.cleared = true;
    graceTimer.callback();

    assert.equal(harness.api.lowPowerSvgPaused, false);
    assert.equal(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);

    const boundaryTimer = harness.activeTimers().find((timer) => timer.ms === 3500);
    assert.ok(boundaryTimer, "the loop boundary should be awaited");
    boundaryTimer.cleared = true;
    boundaryTimer.callback();

    assert.equal(harness.api.lowPowerSvgPaused, true);
    assert.ok(svg.svgDoc.getElementById("clawd-low-power-pause-svg"));
  });

  it("waits for an animation boundary before pausing the current SVG", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("function getLowPowerAnimationBoundaryDelayMs(root)"));
    assert.ok(source.includes("root.getAnimations({ subtree: true })"));
    assert.ok(source.includes("pauseCurrentSvgForLowPower({ waitForBoundary: true })"));
    assert.ok(source.includes("LOW_POWER_BOUNDARY_EPSILON_MS"));
  });

  it("keeps the disabled-mode eye-move path cheap", () => {
    const source = fs.readFileSync(RENDERER, "utf8");

    assert.ok(source.includes("if (!shouldPauseForLowPower() && !lowPowerSvgPaused) return;"));
    assert.ok(!source.includes("if (lowPowerIdleMode) noteLowPowerActivity();"));
  });

  it("resumes a low-power-paused eye target when the mouse moves", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);
    harness.api.attachEyeTracking(harness.clawd);
    harness.api.pauseCurrentSvgForLowPower();
    assert.equal(harness.api.lowPowerSvgPaused, true);

    harness.electronHandlers.onEyeMove(2, -1);

    assert.equal(harness.api.lowPowerSvgPaused, false);
    assert.equal(harness.api.eyeTarget.getAttribute("transform"), "translate(2, -1)");
    const firstActivityTimer = harness.activeTimers().find((timer) => timer.ms === 5000 && !timer.cleared);
    assert.ok(firstActivityTimer);

    harness.electronHandlers.onEyeMove(3, -1);

    assert.equal(firstActivityTimer.cleared, true);
    assert.ok(harness.activeTimers().some((timer) => timer.ms === 5000 && !timer.cleared));
  });

  it("suppresses passive tracking while low-power paused and cancels layered RAF", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("function shouldSuppressPassiveTrackingForLowPower()"));
    assert.ok(source.includes("return lowPowerSvgPaused && shouldPauseForLowPower();"));
    assert.ok(source.includes("function _cancelLayerAnimLoop()"));
    assert.ok(source.includes("for (const slotName of ACCESSORY_SLOT_NAMES) cancelAccessoryFollow(slotName);"));
    assert.ok(source.includes("else {\n    refreshAccessoryLayout();\n  }"));
    assert.ok(source.includes("if (shouldSuppressPassiveTrackingForLowPower()) { _layerAnimFrame = null; return; }"));
    assert.ok(source.includes("if (shouldSuppressPassiveTrackingForLowPower()) {\n    _cancelLayerAnimLoop();\n    return;\n  }"));
    assert.ok(source.includes("if (shouldSuppressPassiveTrackingForLowPower()) return;\n  if (!shouldUseCloudlingPointerBridge"));
  });

  it("notifies main only when the low-power paused state changes", () => {
    const source = readNormalized(RENDERER);
    const preload = readNormalized(PRELOAD);

    assert.ok(source.includes("function setLowPowerSvgPaused(paused)"));
    assert.ok(source.includes("if (lowPowerSvgPaused === next) return;"));
    assert.ok(source.includes("window.electronAPI.setLowPowerIdlePaused(next);"));
    assert.ok(preload.includes('setLowPowerIdlePaused: (paused) => ipcRenderer.send("low-power-idle-paused", !!paused)'));
  });

  it("relays low-power pauses to trusted scripted SVG runtimes", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("function setCurrentScriptedSvgLowPowerPaused(paused)"));
    assert.ok(source.includes("target.contentWindow.__clawdSetLowPowerPaused"));
    assert.ok(source.includes("setCurrentScriptedSvgLowPowerPaused(true);"));
    assert.ok(source.includes("setCurrentScriptedSvgLowPowerPaused(false);"));
  });

  it("resets main's paused mirror on renderer reload/crash and boosts eye resend on resume", () => {
    const source = readNormalized(MAIN);

    assert.ok(source.includes("function setLowPowerIdlePaused(value)"));
    assert.ok(source.includes("if (!next) setForceEyeResend(true);"));
    assert.ok(source.includes('win.webContents.on("did-start-loading", () => {'));
    assert.ok(source.includes('win.webContents.on("render-process-gone", (_event, details) => {'));
    assert.ok(source.includes("setLowPowerIdlePaused(false);"));
  });

  it("unpauses the current SVG and reattaches eye tracking after system wake", () => {
    const harness = createRendererHarness();
    const svg = attachFakeSvgDocument(harness.clawd, { withEyes: true });
    const scriptedPauseCalls = [];
    harness.clawd.contentWindow.__clawdSetLowPowerPaused = (paused) => scriptedPauseCalls.push(paused);
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);
    harness.api.pauseCurrentSvgForLowPower();

    assert.equal(harness.api.lowPowerSvgPaused, true);
    assert.ok(svg.svgDoc.getElementById("clawd-low-power-pause-svg"));

    harness.electronHandlers.onSystemWake({ id: "wake-test-1", trigger: "resume", attempt: 0 });
    const replacementObject = harness.api.pendingNext;
    assert.ok(replacementObject);
    attachFakeSvgDocument(replacementObject, { withEyes: true });
    replacementObject.listeners.get("load")();

    assert.equal(harness.api.lowPowerSvgPaused, false);
    assert.equal(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
    assert.equal(svg.root.unpauseCalls, 1);
    assert.deepEqual(scriptedPauseCalls, [true, false]);
    assert.ok(harness.api.eyeTarget);
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.deepEqual(report.args[0], {
      id: "wake-test-1",
      result: "resumed",
      lowPowerWasPaused: true,
      pauseStyleRemoved: true,
      eyeTrackingReady: true,
      eyeTargetWasCurrentDocument: false,
      objectReloaded: true,
      eyeTargetRebound: true,
    });
  });

  it("waits for async eye attach before reporting wake recovery", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake({ id: "wake-async-1", trigger: "resume", attempt: 0 });
    const replacementObject = harness.api.pendingNext;
    assert.ok(replacementObject);

    replacementObject.listeners.get("load")();
    assert.equal(
      harness.electronCalls.filter((call) => call.name === "reportSystemWakeStatus").length,
      0
    );

    const freshSvg = attachFakeSvgDocument(replacementObject, { withEyes: true });
    drainActiveTimers(harness, (timer) => timer.ms === 16 && !timer.cleared);

    assert.strictEqual(harness.api.eyeTarget.ownerDocument, freshSvg.svgDoc);
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.deepEqual(report.args[0], {
      id: "wake-async-1",
      result: "resumed",
      lowPowerWasPaused: false,
      pauseStyleRemoved: true,
      eyeTrackingReady: true,
      eyeTargetWasCurrentDocument: false,
      objectReloaded: true,
      eyeTargetRebound: true,
    });
  });

  it("removes a residual pause style even when the renderer mirror is already false", () => {
    const harness = createRendererHarness();
    const svg = attachFakeSvgDocument(harness.clawd);
    const style = svg.svgDoc.createElementNS("http://www.w3.org/2000/svg", "style");
    style.id = "clawd-low-power-pause-svg";
    svg.root.appendChild(style);

    assert.equal(harness.api.lowPowerSvgPaused, false);
    harness.electronHandlers.onSystemWake({ id: "wake-test-2", trigger: "resume", attempt: 0 });

    assert.equal(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
    // Recovery resumes explicitly and then re-runs the policy, which resumes
    // again when the current state has no mandatory pause.
    assert.ok(svg.root.unpauseCalls >= 1);
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.equal(report.args[0].lowPowerWasPaused, true);
    assert.equal(report.args[0].pauseStyleRemoved, true);
  });

  it("replies to duplicate wake ids without running recovery twice", () => {
    const harness = createRendererHarness();
    const svg = attachFakeSvgDocument(harness.clawd, { withEyes: true });
    const payload = { id: "wake-test-3", trigger: "resume", attempt: 0 };
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake(payload);
    const replacementObject = harness.api.pendingNext;
    const swapToken = harness.api.activeSwapToken;
    harness.electronHandlers.onSystemWake({ ...payload, attempt: 1 });

    assert.equal(svg.root.unpauseCalls, 1);
    assert.strictEqual(harness.api.pendingNext, replacementObject);
    assert.equal(harness.api.activeSwapToken, swapToken);
    assert.equal(
      harness.electronCalls.filter((call) => call.name === "reportSystemWakeStatus").length,
      0
    );

    attachFakeSvgDocument(replacementObject, { withEyes: true });
    replacementObject.listeners.get("load")();
    harness.electronHandlers.onSystemWake({ ...payload, attempt: 2 });
    assert.equal(
      harness.electronCalls.filter((call) => call.name === "reportSystemWakeStatus").length,
      2
    );
  });

  it("replays only the latest wake id after an object reload finishes", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake({ id: "wake-first", trigger: "resume", attempt: 0 });
    const firstObject = harness.api.pendingNext;
    const firstSwapToken = harness.api.activeSwapToken;

    harness.electronHandlers.onSystemWake({ id: "wake-second", trigger: "unlock-screen", attempt: 0 });
    harness.electronHandlers.onSystemWake({ id: "wake-third", trigger: "resume", attempt: 0 });
    assert.strictEqual(harness.api.pendingNext, firstObject);
    assert.equal(harness.api.activeSwapToken, firstSwapToken);

    attachFakeSvgDocument(firstObject, { withEyes: true });
    firstObject.listeners.get("load")();
    const replayTimer = harness.activeTimers().find((timer) => timer.ms === 0);
    assert.ok(replayTimer, "latest queued wake should be replayed after cleanup");
    replayTimer.callback();

    assert.notStrictEqual(harness.api.pendingNext, firstObject);
    assert.equal(harness.api.activeSwapToken, firstSwapToken + 1);
    const replayObject = harness.api.pendingNext;
    attachFakeSvgDocument(replayObject, { withEyes: true });
    replayObject.listeners.get("load")();

    const reportedIds = harness.electronCalls
      .filter((call) => call.name === "reportSystemWakeStatus")
      .map((call) => call.args[0].id);
    assert.deepEqual(reportedIds, ["wake-first", "wake-third"]);
  });

  it("settles an in-flight wake when a state change supersedes its object reload", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake({ id: "wake-state-1", trigger: "resume", attempt: 0 });
    const wakeObject = harness.api.pendingNext;
    harness.electronHandlers.onStateChange("working", "working.svg");

    assert.equal(wakeObject.isConnected, false);
    const firstReport = harness.electronCalls.find((call) => (
      call.name === "reportSystemWakeStatus" && call.args[0].id === "wake-state-1"
    ));
    assert.ok(firstReport, "superseded wake must report instead of timing out");

    harness.electronHandlers.onSystemWake({ id: "wake-state-2", trigger: "resume", attempt: 0 });
    const secondReport = harness.electronCalls.find((call) => (
      call.name === "reportSystemWakeStatus" && call.args[0].id === "wake-state-2"
    ));
    assert.ok(secondReport, "a superseded wake must not block later wake ids");
  });

  it("rebuilds a stale eye-tracking object whose old document still looks alive", () => {
    const harness = createRendererHarness();
    const originalSvg = attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);
    harness.api.attachEyeTracking(harness.clawd);
    assert.strictEqual(harness.api.eyeTarget.ownerDocument, originalSvg.svgDoc);

    const replacementDocument = attachFakeSvgDocument(harness.clawd, { withEyes: true });
    assert.notStrictEqual(harness.api.eyeTarget.ownerDocument, replacementDocument.svgDoc);
    assert.ok(harness.api.eyeTarget.ownerDocument.defaultView, "old document still passes the legacy ready check");

    harness.electronHandlers.onSystemWake({ id: "wake-stale-2", trigger: "resume", attempt: 0 });
    const replacementObject = harness.api.pendingNext;
    assert.ok(replacementObject, "wake should start a fresh object-channel swap");
    assert.equal(replacementObject.tagName, "OBJECT");
    assert.match(replacementObject.data, /[?&]_t=\d+-\d+$/);

    const freshSvg = attachFakeSvgDocument(replacementObject, { withEyes: true });
    replacementObject.listeners.get("load")();

    assert.strictEqual(harness.api.clawdEl, replacementObject);
    assert.strictEqual(harness.api.eyeTarget.ownerDocument, freshSvg.svgDoc);
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.equal(report.args[0].eyeTargetWasCurrentDocument, false);
    assert.equal(report.args[0].objectReloaded, true);
    assert.equal(report.args[0].eyeTargetRebound, true);
  });

  it("retries a wake object reload once before reporting success", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake({ id: "wake-retry-1", trigger: "resume", attempt: 0 });
    const firstObject = harness.api.pendingNext;
    const firstSwapToken = harness.api.activeSwapToken;
    drainActiveTimers(harness, (timer) => timer.ms === 3000 && !timer.cleared, 1);

    assert.equal(firstObject.isConnected, false);
    assert.equal(
      harness.electronCalls.filter((call) => call.name === "reportSystemWakeStatus").length,
      0
    );
    const retryObject = harness.api.pendingNext;
    assert.ok(retryObject);
    assert.notStrictEqual(retryObject, firstObject);
    assert.equal(harness.api.activeSwapToken, firstSwapToken + 1);
    assert.equal(harness.mediaLayer.children.some((element) => element.tagName === "IMG"), false);

    attachFakeSvgDocument(retryObject, { withEyes: true });
    retryObject.listeners.get("load")();

    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.equal(report.args[0].result, "resumed");
    assert.equal(report.args[0].objectReloaded, true);
    assert.equal(report.args[0].eyeTrackingReady, true);
  });

  it("keeps the old object and reports an error after the wake reload retry cannot load", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake({ id: "wake-fail-1", trigger: "resume", attempt: 0 });
    const failedObject = harness.api.pendingNext;
    drainActiveTimers(harness, (timer) => timer.ms === 3000 && !timer.cleared, 1);
    const retryObject = harness.api.pendingNext;
    assert.ok(retryObject);
    assert.notStrictEqual(retryObject, failedObject);
    drainActiveTimers(harness, (timer) => timer.ms === 3000 && !timer.cleared, 1);

    assert.strictEqual(harness.api.clawdEl, harness.clawd);
    assert.equal(harness.api.pendingNext, null);
    assert.equal(harness.mediaLayer.children.some((element) => element.tagName === "IMG"), false);
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.equal(report.args[0].result, "error");
    assert.equal(report.args[0].objectReloaded, false);
    assert.equal(report.args[0].eyeTrackingReady, true);
    assert.strictEqual(harness.api.eyeTarget.ownerDocument, harness.clawd.contentDocument);
    assert.equal(failedObject.isConnected, false);
    assert.equal(retryObject.isConnected, false);
  });

  it("does not rebuild an eye object when low-power mode is disabled", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.attachEyeTracking(harness.clawd);

    harness.electronHandlers.onSystemWake({ id: "wake-disabled-1", trigger: "resume", attempt: 0 });

    assert.equal(harness.api.pendingNext, null);
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.equal(report.args[0].objectReloaded, false);
    assert.equal(report.args[0].eyeTrackingReady, true);
  });

  it("does not rebuild the object for a non-eye state", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd);
    harness.api.setCurrentState("sleeping");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake({ id: "wake-sleeping-1", trigger: "resume", attempt: 0 });

    assert.equal(harness.api.pendingNext, null);
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.equal(report.args[0].objectReloaded, false);
    assert.equal(report.args[0].eyeTrackingReady, true);
  });

  it("invalidates layered tracking when the object document changes", () => {
    const harness = createRendererHarness();
    const originalSvg = attachFakeSvgDocument(harness.clawd);
    harness.api.setLayeredTrackingForTest(originalSvg.svgDoc);
    assert.equal(harness.api.isEyeTrackingReady(), true);

    attachFakeSvgDocument(harness.clawd);

    assert.equal(harness.api.isEyeTrackingReady(), false);
  });

  it("reattaches a stale single eye target before applying the next eye move", () => {
    const harness = createRendererHarness();
    attachFakeSvgDocument(harness.clawd, { withEyes: true });
    harness.api.setCurrentState("idle");
    harness.api.attachEyeTracking(harness.clawd);
    const replacementSvg = attachFakeSvgDocument(harness.clawd, { withEyes: true });

    harness.electronHandlers.onEyeMove(2, -1);

    assert.strictEqual(harness.api.eyeTarget.ownerDocument, replacementSvg.svgDoc);
    assert.equal(harness.api.eyeTarget.getAttribute("transform"), "translate(2, -1)");
  });

  it("exposes the bounded wake IPC bridge through preload", () => {
    const preload = readNormalized(PRELOAD);
    assert.ok(preload.includes('onSystemWake: (cb) => ipcRenderer.on("system-wake"'));
    assert.ok(preload.includes('reportSystemWakeStatus: (payload) => ipcRenderer.send("system-wake-status", payload)'));
  });
});

describe("renderer deep sleep on AC (#1449)", () => {
  const CLOUDLING_SVG = "cloudling-sleeping.svg";
  const CLOUDLING_STATIC = "cloudling-sleeping-static.png";

  // A stand-in for Blink's BatteryManager: one object whose `charging` is the
  // last value it received, with chargingchange fired after it updates.
  function createFakeBattery(charging) {
    const listeners = [];
    return {
      charging,
      listeners,
      addEventListener(type, callback) {
        if (type === "chargingchange") listeners.push(callback);
      },
      setCharging(value) {
        this.charging = value;
        for (const callback of [...listeners]) callback();
      },
    };
  }

  // With `firstRead`, the first call returns firstRead(); later calls follow `mode`.
  function createBatteryNavigator(battery, mode = "resolve", { firstRead = null } = {}) {
    const nav = {
      calls: 0,
      resolve: null,
      getBattery() {
        nav.calls += 1;
        if (nav.calls === 1 && firstRead) return firstRead();
        if (mode === "reject") return Promise.reject(new Error("NotAllowedError"));
        if (mode === "throw") throw new Error("SecurityError");
        if (mode === "pending") {
          return new Promise((resolve) => { nav.resolve = () => resolve(battery); });
        }
        return Promise.resolve(battery);
      },
    };
    return nav;
  }

  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  function graceTimers(harness) {
    return harness.activeTimers().filter((timer) => timer.ms === 5000);
  }

  function fireGrace(harness) {
    const timers = graceTimers(harness);
    assert.strictEqual(timers.length, 1, "exactly one pause grace timer should be pending");
    timers[0].cleared = true;
    timers[0].callback();
  }

  function powerWarnings(harness) {
    return harness.warnings.filter((warning) => warning.includes("power source unavailable"));
  }

  async function createSleepingClawd({ charging = true, mode = "resolve", enable = true } = {}) {
    const battery = createFakeBattery(charging);
    const nav = createBatteryNavigator(battery, mode);
    const harness = createRendererHarness({ navigator: nav });
    const svg = attachFakeSvgDocument(harness.clawd);
    harness.api.setCurrentState("sleeping");
    harness.api.scheduleLowPowerIdlePause();
    if (enable) {
      harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
      await flushMicrotasks();
    }
    return { battery, nav, harness, svg };
  }

  function cloudlingRequest(generation) {
    return {
      themeId: "cloudling",
      logicalState: "sleeping",
      displayState: "sleeping",
      file: CLOUDLING_SVG,
      source: "state",
      visualGeneration: generation,
    };
  }

  // `dragSvg` is the shape main sends after the user swaps the drag animation
  // in Settings: the new file only, no left/right files.
  async function createSleepingCloudling({ charging = false, dragSvg = null } = {}) {
    const battery = createFakeBattery(charging);
    const nav = createBatteryNavigator(battery);
    const harness = createRendererHarness({
      navigator: nav,
      themeConfig: {
        ...(dragSvg ? { dragSvg, dragSvgs: { left: null, right: null } } : {}),
        rendering: {
          objectChannelFiles: [CLOUDLING_SVG],
          lowPowerStaticImageOverrides: {
            sleeping: { from: CLOUDLING_SVG, to: CLOUDLING_STATIC },
          },
        },
      },
    });
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    await flushMicrotasks();
    harness.electronHandlers.onStateChange(cloudlingRequest(1));
    harness.api.pendingNext.listeners.get("load")();
    return { battery, nav, harness };
  }

  function refreshRequests(harness) {
    return harness.electronCalls
      .filter((call) => call.name === "requestLowPowerVisualRefresh")
      // Built inside the VM realm; compare as plain data.
      .map((call) => JSON.parse(JSON.stringify(call.args[0])));
  }

  function lastSettlement(harness) {
    const settled = harness.electronCalls.filter((call) => call.name === "notifyPetVisualSettled");
    return settled.length ? settled[settled.length - 1].args[0] : null;
  }

  it("does not read the power source while the switch is off", async () => {
    const { nav, harness } = await createSleepingClawd({ enable: false });
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(false);
    harness.electronHandlers.onPetHiddenChange(true);
    harness.electronHandlers.onPetHiddenChange(false);
    harness.electronHandlers.onSystemWake({ id: "wake-off", trigger: "resume", attempt: 0 });
    await flushMicrotasks();

    assert.strictEqual(nav.calls, 0);
    assert.strictEqual(harness.api.shouldPauseForLowPower(), true);
  });

  it("keeps deep sleep paused until the first power reading arrives", async () => {
    const { nav, harness, svg } = await createSleepingClawd({ mode: "pending", enable: false });
    fireGrace(harness);
    assert.strictEqual(harness.api.lowPowerSvgPaused, true);

    harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    await flushMicrotasks();
    assert.strictEqual(nav.calls, 1);
    assert.strictEqual(harness.api.powerSourceOnAc, null);
    assert.strictEqual(harness.api.lowPowerSvgPaused, true, "no reading yet counts as paused");
    assert.ok(svg.svgDoc.getElementById("clawd-low-power-pause-svg"));

    nav.resolve();
    await flushMicrotasks();
    assert.strictEqual(harness.api.powerSourceOnAc, true);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false);
    assert.strictEqual(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
    assert.strictEqual(graceTimers(harness).length, 0);
  });

  for (const [label, navigatorFor] of [
    ["navigator is missing", () => undefined],
    ["getBattery is missing", () => ({})],
    ["getBattery rejects", (battery) => createBatteryNavigator(battery, "reject")],
    ["getBattery throws", (battery) => createBatteryNavigator(battery, "throw")],
  ]) {
    it(`stays paused and logs once when ${label}`, async () => {
      const battery = createFakeBattery(true);
      const harness = createRendererHarness({ navigator: navigatorFor(battery) });
      attachFakeSvgDocument(harness.clawd);
      harness.api.setCurrentState("sleeping");
      harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
      await flushMicrotasks();
      harness.electronHandlers.onDeepSleepAnimationOnAcChange(false);
      // This reads again and fails the same way; the log still holds one line.
      harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
      await flushMicrotasks();

      assert.strictEqual(harness.api.powerSourceOnAc, null);
      harness.api.scheduleLowPowerIdlePause();
      fireGrace(harness);
      assert.strictEqual(harness.api.lowPowerSvgPaused, true);
      assert.strictEqual(powerWarnings(harness).length, 1);
    });
  }

  for (const [label, firstRead] of [
    ["rejects", () => Promise.reject(new Error("NotAllowedError"))],
    ["resolves an object without addEventListener", () => Promise.resolve({})],
  ]) {
    it(`reads again when the switch is turned back on after the first read ${label}`, async () => {
      const battery = createFakeBattery(true);
      const nav = createBatteryNavigator(battery, "resolve", { firstRead });
      const harness = createRendererHarness({ navigator: nav });
      attachFakeSvgDocument(harness.clawd);
      harness.api.setCurrentState("sleeping");
      harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
      await flushMicrotasks();
      assert.strictEqual(harness.api.powerSourceOnAc, null);

      harness.electronHandlers.onDeepSleepAnimationOnAcChange(false);
      harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
      await flushMicrotasks();

      assert.strictEqual(nav.calls, 2);
      assert.strictEqual(harness.api.powerSourceOnAc, true);
      assert.strictEqual(harness.api.shouldPauseForLowPower(), false);
      assert.strictEqual(powerWarnings(harness).length, 1);
    });
  }

  it("reads again when getBattery appears after the first read found none", async () => {
    const battery = createFakeBattery(true);
    const nav = {};
    const harness = createRendererHarness({ navigator: nav });
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(false);
    nav.getBattery = () => Promise.resolve(battery);
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    await flushMicrotasks();

    assert.strictEqual(harness.api.powerSourceOnAc, true);
    assert.strictEqual(powerWarnings(harness).length, 1);
  });

  it("logs a read that never answers, and still takes a late answer", async () => {
    const battery = createFakeBattery(true);
    const nav = createBatteryNavigator(battery, "pending");
    const harness = createRendererHarness({ navigator: nav });
    attachFakeSvgDocument(harness.clawd);
    harness.api.setCurrentState("sleeping");
    const before = harness.timers.length;
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    const readTimeout = harness.timers.slice(before).find((timer) => !timer.cleared);
    assert.ok(readTimeout, "the read should arm a timeout");
    readTimeout.cleared = true;
    readTimeout.callback();
    assert.strictEqual(powerWarnings(harness).length, 1);
    assert.strictEqual(harness.api.shouldPauseForLowPower(), true);

    // A timeout is not a failure: that read is still pending, so a second
    // switch-on must not start another one.
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(false);
    harness.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    assert.strictEqual(nav.calls, 1);

    nav.resolve();
    await flushMicrotasks();
    assert.strictEqual(harness.api.powerSourceOnAc, true);
    assert.strictEqual(harness.api.shouldPauseForLowPower(), false);
    assert.strictEqual(powerWarnings(harness).length, 1);
  });

  it("counts charging=true as on AC and anything else as not", async () => {
    const { battery, harness } = await createSleepingClawd({ charging: true });
    assert.strictEqual(harness.api.powerSourceOnAc, true);
    battery.setCharging(false);
    assert.strictEqual(harness.api.powerSourceOnAc, false);
    battery.setCharging(undefined);
    assert.strictEqual(harness.api.powerSourceOnAc, null);
    assert.strictEqual(harness.api.shouldPauseForLowPower(), true);
  });

  it("plugging in resumes at once and cancels the pending pause", async () => {
    const { battery, harness, svg } = await createSleepingClawd({ charging: false });
    const grace = graceTimers(harness)[0];
    assert.ok(grace, "on battery, deep sleep waits out the grace period");

    battery.setCharging(true);
    assert.strictEqual(grace.cleared, true, "the old pause timer must be cancelled");
    assert.strictEqual(graceTimers(harness).length, 0);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false);

    // Already paused (grace elapsed) before the charger goes in.
    battery.setCharging(false);
    fireGrace(harness);
    assert.strictEqual(harness.api.lowPowerSvgPaused, true);
    const unpausesBefore = svg.root.unpauseCalls;
    battery.setCharging(true);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false);
    assert.strictEqual(svg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
    assert.ok(svg.root.unpauseCalls > unpausesBefore);
    assert.strictEqual(graceTimers(harness).length, 0);
  });

  it("unplugging sends the current pose down the normal pause path", async () => {
    const { battery, harness, svg } = await createSleepingClawd({ charging: true });
    assert.strictEqual(graceTimers(harness).length, 0);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false);

    battery.setCharging(false);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false, "unplugging waits out the grace period");
    fireGrace(harness);
    assert.strictEqual(harness.api.lowPowerSvgPaused, true);
    assert.ok(svg.svgDoc.getElementById("clawd-low-power-pause-svg"));
    assert.deepStrictEqual(
      harness.electronCalls.filter((call) => call.name === "setLowPowerIdlePaused").map((call) => call.args[0]),
      [true]
    );
  });

  it("turning the switch off on AC pauses deep sleep again", async () => {
    const { harness } = await createSleepingClawd({ charging: true });
    assert.strictEqual(harness.api.lowPowerSvgPaused, false);

    harness.electronHandlers.onDeepSleepAnimationOnAcChange(false);
    fireGrace(harness);
    assert.strictEqual(harness.api.lowPowerSvgPaused, true);
  });

  it("only applies to collapsing and sleeping", async () => {
    const { harness } = await createSleepingClawd({ charging: true });
    assert.strictEqual(harness.api.shouldPauseAnimationsForState("collapsing"), false);
    assert.strictEqual(harness.api.shouldPauseAnimationsForState("sleeping"), false);
    assert.strictEqual(harness.api.shouldPauseAnimationsForState("mini-sleep"), false);
    harness.api.setLowPowerIdleMode(true);
    for (const state of ["idle", "mini-idle", "dozing"]) {
      assert.strictEqual(harness.api.shouldPauseAnimationsForState(state), true, state);
    }
  });

  it("keeps deep sleep paused while the pet is hidden", async () => {
    const { battery, harness } = await createSleepingClawd({ charging: true });
    harness.electronHandlers.onPetHiddenChange(true);
    fireGrace(harness);
    assert.strictEqual(harness.api.lowPowerSvgPaused, true);

    // Power changes while hidden do not let it play.
    battery.setCharging(false);
    battery.setCharging(true);
    assert.strictEqual(harness.api.shouldPauseForLowPower(), true);

    harness.electronHandlers.onPetHiddenChange(false);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false);
    assert.strictEqual(graceTimers(harness).length, 0);
  });

  it("showing the pet again uses the latest power reading", async () => {
    const { battery, harness } = await createSleepingClawd({ charging: true });
    harness.electronHandlers.onPetHiddenChange(true);
    fireGrace(harness);
    // The charger went out while hidden and no event has arrived yet.
    battery.charging = false;
    harness.electronHandlers.onPetHiddenChange(false);
    assert.strictEqual(harness.api.powerSourceOnAc, false);
    assert.strictEqual(harness.api.lowPowerSvgPaused, true);
  });

  it("swaps Cloudling's static sleep image in both directions through main", async () => {
    const { battery, harness } = await createSleepingCloudling({ charging: false });
    assert.strictEqual(harness.api.clawdEl.tagName, "IMG");
    assert.strictEqual(harness.api.currentDisplayedSvg, CLOUDLING_STATIC);
    assert.deepStrictEqual(refreshRequests(harness), []);

    battery.setCharging(true);
    assert.deepStrictEqual(refreshRequests(harness), [{ state: "sleeping", file: CLOUDLING_SVG }]);
    assert.strictEqual(harness.api.currentDisplayedSvg, CLOUDLING_STATIC, "the renderer waits for main");

    harness.electronHandlers.onStateChange(cloudlingRequest(2));
    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.api.clawdEl.tagName, "OBJECT");
    assert.strictEqual(harness.api.currentDisplayedSvg, CLOUDLING_SVG);
    assert.strictEqual(lastSettlement(harness).visualGeneration, 2);
    assert.strictEqual(lastSettlement(harness).actualFile, CLOUDLING_SVG);

    // A repeated event with no change asks for nothing.
    battery.setCharging(true);
    assert.strictEqual(refreshRequests(harness).length, 1);

    battery.setCharging(false);
    assert.deepStrictEqual(refreshRequests(harness)[1], { state: "sleeping", file: CLOUDLING_SVG });
    harness.electronHandlers.onStateChange(cloudlingRequest(3));
    assert.strictEqual(harness.api.pendingNext.tagName, "IMG");
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.api.currentDisplayedSvg, CLOUDLING_STATIC);
    assert.strictEqual(lastSettlement(harness).visualGeneration, 3);
    assert.strictEqual(lastSettlement(harness).actualFile, CLOUDLING_STATIC);
    assert.strictEqual(lastSettlement(harness).channel, "img");
  });

  it("does not ask for a swap the pending load already covers", async () => {
    const { battery, harness } = await createSleepingCloudling({ charging: false });
    battery.setCharging(true);
    assert.strictEqual(refreshRequests(harness).length, 1);
    harness.electronHandlers.onStateChange(cloudlingRequest(2));
    assert.strictEqual(harness.api.pendingSvgFile, CLOUDLING_SVG);

    // The charger goes out before the SVG loads: the static image is wanted
    // and nothing pending shows it, so main is asked again.
    battery.setCharging(false);
    assert.strictEqual(refreshRequests(harness).length, 2);

    // Back on AC while the SVG is still loading: it is the wanted asset, so
    // main is not asked a third time.
    battery.setCharging(true);
    assert.strictEqual(refreshRequests(harness).length, 2);
  });

  it("puts Cloudling's static image back while the pet is hidden", async () => {
    const { harness } = await createSleepingCloudling({ charging: true });
    assert.strictEqual(harness.api.currentDisplayedSvg, CLOUDLING_SVG);

    harness.electronHandlers.onPetHiddenChange(true);
    assert.strictEqual(refreshRequests(harness).length, 1);
    harness.electronHandlers.onStateChange(cloudlingRequest(2));
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.api.currentDisplayedSvg, CLOUDLING_STATIC);

    harness.electronHandlers.onPetHiddenChange(false);
    assert.strictEqual(refreshRequests(harness).length, 2);
    harness.electronHandlers.onStateChange(cloudlingRequest(3));
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.api.currentDisplayedSvg, CLOUDLING_SVG);
  });

  it("does not interrupt a reaction; the state re-sent after it picks the asset", async () => {
    const { battery, harness } = await createSleepingCloudling({ charging: false });
    harness.electronHandlers.onPlayClickReaction("cloudling-poke.svg", 1000);
    assert.strictEqual(harness.api.isReacting, true);

    battery.setCharging(true);
    assert.deepStrictEqual(refreshRequests(harness), []);
    assert.strictEqual(harness.api.isReacting, true);

    const reactionTimer = harness.activeTimers().find((timer) => timer.ms === 1000);
    reactionTimer.cleared = true;
    reactionTimer.callback();
    assert.strictEqual(harness.api.isReacting, false);
    assert.ok(harness.electronCalls.some((call) => call.name === "resumeFromReaction"));

    // main answers resume-from-reaction with the current state.
    harness.electronHandlers.onStateChange(cloudlingRequest(2));
    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    assert.strictEqual(harness.api.pendingSvgFile, CLOUDLING_SVG);
    assert.deepStrictEqual(refreshRequests(harness), []);
  });

  it("does not interrupt a settings preview of the deep-sleep asset itself", async () => {
    const { battery, harness } = await createSleepingCloudling({ charging: true });
    harness.electronHandlers.onPlayClickReaction(CLOUDLING_SVG, 1000, { settingsPreview: true });
    assert.strictEqual(harness.api.isReacting, true);

    battery.setCharging(false);
    assert.deepStrictEqual(refreshRequests(harness), []);
    assert.strictEqual(harness.api.isReacting, true);
  });

  it("does not interrupt a drag that shows the deep-sleep asset", async () => {
    const { battery, harness } = await createSleepingCloudling({ charging: true, dragSvg: CLOUDLING_SVG });
    harness.electronHandlers.onStartDragReaction("left");
    assert.strictEqual(harness.api.isDragReacting, true);

    battery.setCharging(false);
    assert.deepStrictEqual(refreshRequests(harness), []);
    assert.strictEqual(harness.api.isDragReacting, true);
  });

  it("re-reads on wake when the cache is already fresh", async () => {
    for (const [before, after] of [[false, true], [true, false]]) {
      const { battery, harness } = await createSleepingClawd({ charging: before });
      if (!before) fireGrace(harness);
      // The charger changed while the system slept; Blink updated its cache
      // but the event has not been delivered.
      battery.charging = after;
      harness.electronHandlers.onSystemWake({ id: `wake-fresh-${after}`, trigger: "resume", attempt: 0 });

      assert.strictEqual(harness.api.powerSourceOnAc, after);
      assert.strictEqual(harness.api.lowPowerSvgPaused, false, "wake always resumes first");
      assert.strictEqual(graceTimers(harness).length, after ? 0 : 1);
    }
  });

  it("re-reads on wake without waiting, then follows the late event", async () => {
    for (const [before, after] of [[false, true], [true, false]]) {
      const { battery, harness } = await createSleepingClawd({ charging: before });
      if (!before) fireGrace(harness);
      harness.electronHandlers.onSystemWake({ id: `wake-stale-${after}`, trigger: "resume", attempt: 0 });
      // Still the pre-sleep value: the wake path used it and did not block.
      assert.strictEqual(harness.api.powerSourceOnAc, before);
      assert.strictEqual(graceTimers(harness).length, before ? 0 : 1);

      battery.setCharging(after);
      assert.strictEqual(harness.api.powerSourceOnAc, after);
      assert.strictEqual(graceTimers(harness).length, after ? 0 : 1);
      if (!after) {
        fireGrace(harness);
        assert.strictEqual(harness.api.lowPowerSvgPaused, true);
      } else {
        assert.strictEqual(harness.api.lowPowerSvgPaused, false);
      }
    }
  });

  it("subscribes again after a renderer reload", async () => {
    const battery = createFakeBattery(true);
    const first = createRendererHarness({ navigator: createBatteryNavigator(battery) });
    first.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    await flushMicrotasks();
    assert.strictEqual(battery.listeners.length, 1);

    // A reloaded page starts from scratch: no reading, so deep sleep pauses.
    const nav = createBatteryNavigator(battery);
    const reloaded = createRendererHarness({ navigator: nav });
    attachFakeSvgDocument(reloaded.clawd);
    reloaded.api.setCurrentState("sleeping");
    reloaded.api.scheduleLowPowerIdlePause();
    assert.strictEqual(nav.calls, 0);
    assert.strictEqual(graceTimers(reloaded).length, 1);

    // syncRendererStateAfterLoad re-sends the switch.
    reloaded.electronHandlers.onDeepSleepAnimationOnAcChange(true);
    await flushMicrotasks();
    assert.strictEqual(nav.calls, 1);
    assert.strictEqual(battery.listeners.length, 2);
    assert.strictEqual(graceTimers(reloaded).length, 0);
    assert.strictEqual(reloaded.api.lowPowerSvgPaused, false);

    const main = readNormalized(MAIN);
    const sync = matchSource(main, /function syncRendererStateAfterLoad\([\s\S]*?\n}\n/);
    assert.match(sync[0], /sendToRenderer\("deep-sleep-animation-on-ac-change", _settingsController\.get\("deepSleepAnimationOnAc"\) === true\)/);
  });

  it("preload forwards the switch and sends a sanitized refresh request", () => {
    const harness = loadPreloadWithElectron();
    try {
      const seen = [];
      harness.electronAPI.onDeepSleepAnimationOnAcChange((enabled) => seen.push(enabled));
      harness.emitFromMain("deep-sleep-animation-on-ac-change", true);
      harness.emitFromMain("deep-sleep-animation-on-ac-change", false);
      assert.deepStrictEqual(seen, [true, false]);

      harness.electronAPI.requestLowPowerVisualRefresh({ state: "sleeping", file: CLOUDLING_SVG, extra: 1 });
      harness.electronAPI.requestLowPowerVisualRefresh(null);
      assert.deepStrictEqual(
        harness.sentToMain.filter((entry) => entry.channel === "low-power-visual-refresh").map((entry) => entry.args),
        [[{ state: "sleeping", file: CLOUDLING_SVG }], [{ state: null, file: null }]]
      );
    } finally {
      harness.restore();
    }
  });

  it("preload sends the released-pose fallback as a bare file name", () => {
    const harness = loadPreloadWithElectron();
    try {
      harness.electronAPI.requestReleasedPoseFallback("rest.svg");
      harness.electronAPI.requestReleasedPoseFallback(7);
      assert.deepStrictEqual(
        harness.sentToMain.filter((entry) => entry.channel === "released-pose-fallback").map((entry) => entry.args),
        [[{ file: "rest.svg" }], [{ file: null }]]
      );
      harness.electronAPI.resumeFromReaction(true);
      harness.electronAPI.resumeFromReaction(1);
      harness.electronAPI.resumeFromReaction();
      assert.deepStrictEqual(
        harness.sentToMain.filter((entry) => entry.channel === "resume-from-reaction").map((entry) => entry.args),
        [[{ fromDrag: true }], [{ fromDrag: false }], [{ fromDrag: false }]]
      );
    } finally {
      harness.restore();
    }
  });
});

describe("renderer object-channel selection", () => {
  it("uses OBJECT for Clawd's sleep and thinking SVGs when the theme lists them", () => {
    for (const [state, file] of [
      ["collapsing", "clawd-collapse-sleep.svg"],
      ["sleeping", "clawd-sleeping.svg"],
      ["thinking", "clawd-working-thinking.svg"],
    ]) {
      const harness = createRendererHarness({
        themeConfig: {
          rendering: { objectChannelFiles: [file] },
          eyeTracking: { states: [] },
        },
      });

      harness.api.swapToFile(file, state);
      assert.equal(harness.api.pendingNext.tagName, "OBJECT", `${state} should use OBJECT`);
    }
  });

  it("allows built-in trusted scripted SVG files to use <object>", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("_trustedScriptedSvgFiles = new Set"));
    assert.ok(source.includes("_forceSvgObjectChannel"));
    assert.ok(source.includes("|| _trustedScriptedSvgFiles.has(file)"));
    assert.ok(source.includes("|| needsAccessoryFollow;"));
  });

  it("uses state-specific static image overrides whenever the pause policy applies", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("function resolveLowPowerStaticImageOverride(state, file)"));
    assert.ok(source.includes("if (!shouldPauseAnimationsForState(state)) return null;"));
    assert.ok(source.includes("const lowPowerStaticImageOverride = resolveLowPowerStaticImageOverride(state, requestedSvg);"));
    assert.ok(source.includes("const effectiveSvg = lowPowerStaticImageOverride || requestedSvg;"));
    assert.ok(source.includes("const desiredObjectChannel = lowPowerStaticImageOverride ? false : needsObjectChannel(state, effectiveSvg);"));
    assert.ok(source.includes("swapToFile(effectiveSvg, state, lowPowerStaticImageOverride ? false : undefined, {"));
  });

  it("waits for main's generated visual request before changing low-power media", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          lowPowerStaticImageOverrides: {
            idle: { from: "idle.svg", to: "idle-static.png" },
          },
        },
      },
    });
    const filter = "grayscale(1) brightness(1.05)";
    harness.electronHandlers.onPetTintChange({ id: "mono", filter });

    const request = (generation) => ({
      themeId: "clawd",
      logicalState: "idle",
      displayState: "idle",
      file: "idle.svg",
      source: "state",
      visualGeneration: generation,
    });

    harness.electronHandlers.onStateChange(request(1));
    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    assert.strictEqual(harness.api.pendingSvgFile, "idle.svg");
    assert.strictEqual(harness.api.pendingNext.style.filter, filter);

    harness.electronHandlers.onLowPowerIdleModeChange(true);
    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    assert.strictEqual(harness.api.pendingSvgFile, "idle.svg");
    harness.electronHandlers.onStateChange(request(2));
    assert.strictEqual(harness.api.pendingNext.tagName, "IMG");
    assert.strictEqual(harness.api.pendingSvgFile, "idle-static.png");
    assert.strictEqual(harness.api.pendingNext.style.filter, filter);

    harness.electronHandlers.onLowPowerIdleModeChange(false);
    assert.strictEqual(harness.api.pendingNext.tagName, "IMG");
    assert.strictEqual(harness.api.pendingSvgFile, "idle-static.png");
    harness.electronHandlers.onStateChange(request(3));
    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    assert.strictEqual(harness.api.pendingSvgFile, "idle.svg");
    assert.strictEqual(harness.api.pendingNext.style.filter, filter);
  });

  it("keeps the deep-sleep static substitute through low-power toggles", () => {
    const harness = createRendererHarness({
      themeConfig: {
        rendering: {
          lowPowerStaticImageOverrides: {
            sleeping: { from: "sleep.svg", to: "sleep-static.png" },
          },
        },
      },
    });
    const request = (generation) => ({
      themeId: "clawd",
      logicalState: "sleeping",
      displayState: "sleeping",
      file: "sleep.svg",
      source: "state",
      visualGeneration: generation,
    });
    const assertStaticImage = (label, expectedElement = null) => {
      assert.strictEqual(harness.api.clawdEl.tagName, "IMG", label);
      assert.strictEqual(harness.api.currentDisplayedSvg, "sleep-static.png", label);
      assert.strictEqual(harness.api.pendingNext, null, label);
      if (expectedElement) assert.strictEqual(harness.api.clawdEl, expectedElement, label);
    };

    harness.electronHandlers.onStateChange(request(1));
    assert.strictEqual(harness.api.pendingNext.tagName, "IMG");
    assert.strictEqual(harness.api.pendingSvgFile, "sleep-static.png");
    harness.api.pendingNext.listeners.get("load")();
    const staticImage = harness.api.clawdEl;
    assertStaticImage("off first entry should use the static substitute");

    harness.electronHandlers.onLowPowerIdleModeChange(true);
    assertStaticImage("enabling low-power must not change the media", staticImage);

    harness.electronHandlers.onStateChange(request(2));
    assertStaticImage("re-request while enabled stays on the static substitute", staticImage);

    harness.electronHandlers.onLowPowerIdleModeChange(false);
    assertStaticImage("disabling low-power must not change the media", staticImage);

    harness.electronHandlers.onStateChange(request(3));
    assertStaticImage("re-request while disabled stays on the static substitute", staticImage);
  });

  it("gates idle eye-tracking attachment on the follow-idle file", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("function needsEyeTracking(state)"));
    assert.ok(source.includes("function tracksEyesForFile(state, file)"));
    assert.match(
      source,
      /if \(commitState && tracksEyesForFile\(commitState, file\)\) {\r?\n\s+attachEyeTracking\(next\);/
    );
  });

  it("does not hard-code click or drag reactions to the img channel", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("swapToFile(svgFile, null, undefined, { visualRequest });"));
    assert.ok(source.includes("swapToFile(dragSvg, null, undefined, { visualRequest });"));
    assert.ok(!source.includes("swapToFile(svgFile, null, false);"));
    assert.ok(!source.includes("swapToFile(dragSvg, null, false);"));
  });

  it("uses a monotonic cache-bust counter for remaining img-channel SVG swaps", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("let _imgCacheBustSeq = 0;"));
    assert.ok(source.includes("++_imgCacheBustSeq"));
    assert.ok(source.includes("const cacheBust = `${Date.now()}-${++_imgCacheBustSeq}`;"));
    assert.ok(!source.includes("_t=${Date.now()}"));
  });

  it("deduplicates displayed files by resolved asset URL, not filename alone", () => {
    const source = readNormalized(RENDERER);

    assert.ok(source.includes("let currentDisplayedAssetUrl = null;"));
    assert.ok(source.includes("let pendingAssetUrl = null;"));
    assert.ok(source.includes("const desiredAssetUrl = getAssetUrl(effectiveSvg);"));
    assert.ok(source.includes("currentDisplayedAssetUrl === desiredAssetUrl"));
    assert.ok(source.includes("pendingAssetUrl === desiredAssetUrl"));
  });

  it("rescues an invisible object-channel pending swap by reloading through the img channel", () => {
    const harness = createRendererHarness();

    harness.api.swapToFile("next.svg", "idle", true);
    const rescue = harness.activeTimers().find((timer) => timer.ms === 3750);
    rescue.callback();

    assert.strictEqual(harness.api.pendingNext.tagName, "IMG");
    assert.strictEqual(harness.api.pendingSvgFile, "next.svg");
    assert.strictEqual(
      harness.mediaLayer.querySelectorAll().some((el) => el.tagName === "OBJECT" && el !== harness.clawd),
      false
    );
  });

  it("ignores stale rescue timers after a newer swap starts", () => {
    const harness = createRendererHarness();

    harness.api.swapToFile("old.svg", "idle", true);
    const staleRescue = harness.activeTimers().find((timer) => timer.ms === 3750);
    harness.api.swapToFile("new.svg", "idle", true);
    staleRescue.callback();

    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    assert.strictEqual(harness.api.pendingSvgFile, "new.svg");
  });

  it("does not rescue over an already visible pet element", () => {
    const harness = createRendererHarness();
    harness.clawd.style.opacity = "1";

    harness.api.swapToFile("next.svg", "idle", true);
    const rescue = harness.activeTimers().find((timer) => timer.ms === 3750);
    rescue.callback();

    assert.strictEqual(harness.api.pendingNext.tagName, "OBJECT");
    assert.strictEqual(harness.api.pendingSvgFile, "next.svg");
  });

  it("notifies main once the first pet visual is actually swapped into view", () => {
    const harness = createRendererHarness();

    harness.api.swapToFile("first.svg", "idle", false);
    harness.api.pendingNext.listeners.get("load")();
    harness.api.swapToFile("second.svg", "working", false);
    harness.api.pendingNext.listeners.get("load")();

    assert.deepStrictEqual(
      harness.electronCalls.filter((call) => call.name === "notifyPetVisualReady"),
      [{ name: "notifyPetVisualReady", args: [] }]
    );
  });
});

describe("renderer first-frame recovery", () => {
  function start() {
    return createRendererHarness({
      initialObjectData: "",
      themeConfig: { idleFollowSvg: "idle.svg", idleDefaultVisual: "reading.svg", rendering: { svgChannel: "object" } },
    });
  }

  function failBoth(h) {
    assert.strictEqual(h.api.pendingNext.tagName, "OBJECT");
    h.api.pendingNext.listeners.get("error")();
    assert.strictEqual(h.api.pendingNext.tagName, "IMG");
    h.api.pendingNext.listeners.get("error")();
  }

  function retry(h) {
    return drainActiveTimers(h, timer => timer.ms === 350, 1);
  }

  it("retries the first pose despite an opaque empty placeholder and then uses the theme idle", () => {
    const h = start();
    h.clawd.style.opacity = "1";
    failBoth(h);
    assert.strictEqual(retry(h), 1);
    assert.strictEqual(h.api.pendingSvgFile, "reading.svg");
    failBoth(h);
    retry(h);
    assert.strictEqual(h.api.pendingSvgFile, "idle.svg");
    h.api.pendingNext.listeners.get("load")();
    assert.strictEqual(h.api.currentDisplayedSvg, "idle.svg");
    assert.strictEqual(h.electronCalls.filter(c => c.name === "notifyPetVisualReady").length, 1);
    assert.strictEqual(retry(h), 0);
  });

  it("does not acknowledge an empty SVG as the first frame and can use another idle pose", () => {
    const h = createRendererHarness({
      initialObjectData: "",
      themeConfig: { idleFollowSvg: "idle.svg", idleFallbackSvg: "look.svg", rendering: { svgChannel: "object" } },
    });
    for (let i = 0; i < 3; i++) {
      const object = h.api.pendingNext;
      object.contentDocument = { documentElement: { localName: "svg", childElementCount: 0 } };
      object.listeners.get("load")();
      assert.strictEqual(h.api.currentDisplayedSvg, null);
      assert.strictEqual(h.api.pendingNext, null);
      assert.strictEqual(retry(h), 1);
    }
    assert.strictEqual(h.api.pendingSvgFile, "look.svg");
    h.api.pendingNext.listeners.get("load")();
    assert.strictEqual(h.electronCalls.filter(c => c.name === "notifyPetVisualReady").length, 1);
  });

  it("resumes after theme-config cancels the initial swap without a following state", () => {
    const h = start();
    h.electronHandlers.onThemeConfig({ idleFollowSvg: "replacement.svg" });
    assert.strictEqual(h.api.pendingNext, null);
    retry(h);
    assert.strictEqual(h.api.pendingSvgFile, "replacement.svg");
  });

  it("leaves a newer pending or committed state alone", () => {
    const h = start();
    failBoth(h);
    const stale = h.activeTimers().find(t => t.ms === 350);
    assert.ok(stale);
    h.electronHandlers.onStateChange("working", "typing.svg");
    const next = h.api.pendingNext;
    stale.callback();
    assert.strictEqual(h.api.pendingNext, next);
    next.listeners.get("load")();
    stale.callback();
    assert.strictEqual(h.api.currentDisplayedSvg, "typing.svg");
    assert.strictEqual(h.api.pendingNext, null);
  });

  it("pauses retries while hidden and stops after three recovery attempts", () => {
    const h = start();
    h.electronHandlers.onPetHiddenChange(true);
    failBoth(h);
    retry(h);
    assert.strictEqual(h.api.pendingNext, null);
    h.electronHandlers.onPetHiddenChange(false);
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(retry(h), 1);
      failBoth(h);
    }
    assert.strictEqual(retry(h), 0);
    assert.strictEqual(h.api.pendingNext, null);
  });
});

describe("renderer asset URLs", () => {
  it("keeps every asset file name inside the theme's asset directory", () => {
    const harness = createRendererHarness({
      themeConfig: { assetsPath: "file:///cache/theme/assets", sourceAssetsPath: "file:///themes/theme/assets" },
    });

    for (const [file, url] of [
      ["idle.svg", "file:///cache/theme/assets/idle.svg"],
      ["idle.SVG", "file:///cache/theme/assets/idle.SVG"],
      ["idle.png", "file:///themes/theme/assets/idle.png"],
      ["my idle.svg", "file:///cache/theme/assets/my%20idle.svg"],
      ["\n/../../../themes/theme/assets/idle.svg", null],
      ["%2e%2e\\%2e%2e\\idle.svg", null],
      ["idle.png?.svg", null],
    ]) {
      const actual = new URL(harness.api.getAssetUrl(file)).href;
      if (url) assert.strictEqual(actual, url);
      else assert.match(actual, /^file:\/\/\/cache\/theme\/assets\/[^/?#]+$/, file);
    }
  });
});

describe("renderer pet tint", () => {
  it("applies the stamped tint before the pre-IPC initial media load", () => {
    const filter = "sepia(0.8) saturate(2.2) hue-rotate(-18deg) brightness(1.05)";
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: {
        idleFollowSvg: "first.svg",
        petTintPayload: { id: "gold", filter },
      },
    });

    assert.ok(harness.api.pendingNext, "the initial idle visual should be loading");
    assert.strictEqual(harness.api.pendingNext.style.filter, filter);
  });

  it("applies the selected filter to current, pending, and fading media elements", () => {
    const harness = createRendererHarness({
      themeConfig: {
        transitions: {
          "current.svg": { out: 500 },
        },
      },
    });
    const setTint = harness.electronHandlers.onPetTintChange;
    const gold = {
      id: "gold",
      filter: "sepia(0.8) saturate(2.2) hue-rotate(-18deg) brightness(1.05)",
    };

    assert.strictEqual(typeof setTint, "function");
    setTint(gold);
    assert.strictEqual(harness.clawd.style.filter, gold.filter);

    harness.api.swapToFile("next.png", "working", false);
    const pending = harness.api.pendingNext;
    assert.strictEqual(pending.tagName, "IMG");
    assert.strictEqual(pending.style.filter, gold.filter);

    pending.listeners.get("load")();
    assert.strictEqual(harness.api.clawdEl, pending);
    assert.strictEqual(harness.clawd.isConnected, true, "old media should still be fading");

    const mono = { id: "mono", filter: "grayscale(1) brightness(1.05)" };
    setTint(mono);
    const filters = [...harness.api.getPetMediaElements()].map((element) => element.style.filter);
    assert.deepStrictEqual(filters, [mono.filter, mono.filter]);
  });

  it("clears invalid or custom CSS payloads instead of applying them", () => {
    const harness = createRendererHarness();
    const setTint = harness.electronHandlers.onPetTintChange;

    setTint({ id: "mono", filter: "grayscale(1) brightness(1.05)" });
    assert.strictEqual(harness.clawd.style.filter, "grayscale(1) brightness(1.05)");
    setTint({ id: "none", filter: "" });
    assert.strictEqual(harness.clawd.style.filter, "");

    setTint({ id: "custom", filter: "url(file:///secret)" });
    assert.strictEqual(harness.clawd.style.filter, "");

    setTint({ id: "none", filter: "grayscale(1)" });
    assert.strictEqual(harness.clawd.style.filter, "");

    setTint("grayscale(1)");
    assert.strictEqual(harness.clawd.style.filter, "");
  });

  it("keeps tint through same-file dedup and theme config reload", () => {
    const harness = createRendererHarness();
    const filter = "hue-rotate(265deg) saturate(1.6) contrast(1.05)";
    harness.electronHandlers.onPetTintChange({ id: "vaporwave", filter });

    harness.api.swapToFile("rest.svg", "working", false);
    harness.api.pendingNext.listeners.get("load")();
    const displayed = harness.api.clawdEl;
    assert.strictEqual(displayed.style.filter, filter);

    harness.electronHandlers.onStateChange("working", "rest.svg");
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.api.clawdEl, displayed);
    assert.strictEqual(displayed.style.filter, filter);

    harness.electronHandlers.onThemeConfig({
      assetsPath: "../themes/other",
      eyeTracking: { states: [] },
      idleFollowSvg: "idle.svg",
      petTintSupported: true,
    });
    assert.strictEqual(harness.api.clawdEl, displayed);
    assert.strictEqual(displayed.style.filter, filter);
  });

  it("clears a persisted tint when the active theme opts out and restores it when support returns", () => {
    const harness = createRendererHarness();
    const filter = "hue-rotate(265deg) saturate(1.6) contrast(1.05)";
    harness.electronHandlers.onPetTintChange({ id: "vaporwave", filter });
    assert.strictEqual(harness.clawd.style.filter, filter);

    harness.electronHandlers.onThemeConfig({
      assetsPath: "../themes/calico",
      eyeTracking: { states: [] },
      idleFollowSvg: "idle.png",
      petTintSupported: false,
    });
    assert.strictEqual(harness.clawd.style.filter, "");

    harness.electronHandlers.onThemeConfig({
      assetsPath: "../themes/clawd",
      eyeTracking: { states: ["idle"] },
      idleFollowSvg: "idle.svg",
      petTintSupported: true,
    });
    assert.strictEqual(harness.clawd.style.filter, filter);
  });

  it("wires an initial resolved payload and a narrow preload event channel", () => {
    const source = readNormalized(RENDERER);
    const preload = readNormalized(PRELOAD);
    const main = readNormalized(MAIN);

    assert.ok(source.includes('let _petTintPayload = { id: "none", filter: "" };'));
    assert.ok(source.includes("applyPetTintToElement(next);"));
    assert.ok(source.includes("for (const element of getPetMediaElements()) applyPetTintToElement(element);"));
    assert.ok(preload.includes(
      'onPetTintChange: (cb) => ipcRenderer.on("pet-tint-change", (_, payload) => cb(payload))'
    ));
    assert.ok(main.includes(
      "const tintId = getPetTintIdForTheme(petTint, activeTheme && activeTheme._id);"
    ));
  });
});

describe("renderer pet accessory wardrobe", () => {
  function accessoryConfig(overrides = {}) {
    const config = {
      viewBox: { x: 0, y: 0, width: 100, height: 100 },
      eyeTracking: { states: [] },
      idleFollowSvg: "first.svg",
      accessorySupported: true,
      accessoryPayload: {
        id: "cowboy-hat",
        assetFile: "cowboy-hat.svg",
        aspect: 16 / 7,
        widthScale: 1,
        offsetY: 0,
      },
      accessoryAttachments: {
        default: {
          staticFrame: { cx: 50, baseY: 40, width: 20 },
        },
        files: {},
      },
      ...overrides,
    };
    const attachments = config.accessoryAttachments;
    if (attachments && attachments.default && attachments.files) {
      for (const file of ["first.svg", "reaction.svg", "static.svg", "dynamic.svg", "working.svg"]) {
        if (!Object.prototype.hasOwnProperty.call(attachments.files, file)) {
          attachments.files[file] = attachments.default;
        }
      }
    }
    return config;
  }

  function dualSlotConfig(overrides = {}) {
    const descriptor = {
      staticFrame: { cx: 50, baseY: 40, width: 20 },
    };
    return {
      viewBox: { x: 0, y: 0, width: 100, height: 100 },
      eyeTracking: { states: [] },
      idleFollowSvg: "first.svg",
      accessorySlots: {
        themeId: "clawd",
        accessoryGeneration: 5,
        head: {
          supported: true,
          attachments: { files: { "first.svg": descriptor } },
          payload: {
            id: "cowboy-hat",
            assetFile: "cowboy-hat.svg",
            aspect: 16 / 7,
            widthScale: 1,
            offsetY: 0,
          },
        },
        mouth: {
          supported: true,
          attachments: { files: { "first.svg": descriptor } },
          payload: {
            id: "cigarette",
            assetFile: "cigarette.svg",
            aspect: 5 / 9,
            widthScale: 1,
            offsetY: 0,
          },
        },
      },
      ...overrides,
    };
  }

  describe("juggling balls in front of the hat", () => {
    const jugglingFile = "clawd-working-juggling.svg";
    const miniFile = "clawd-mini.svg";
    const pose = ["matrix(1, 0, 0, 1, 4, 8)", "none", "matrix(1, 0, 0, 1, 7, 3)"];
    const nextPose = ["matrix(1, 0, 0, 1, 9, 2)", pose[1], "matrix(1, 0, 0, 1, 3, 6)"];
    const stepMs = 1000 / 24;
    const loadTimeoutMs = 3000;

    class JugglingAnimation {
      constructor(startTime = 0) {
        this.startTime = startTime;
        this.currentTime = 0;
        this.playState = "running";
        this.playbackRate = 1;
        this.timingUpdates = [];
        this.effect = {
          getComputedTiming: () => ({ duration: 1200, delay: 0, iterations: Infinity }),
          updateTiming: (timing) => this.timingUpdates.push(timing),
        };
      }
    }

    function jugglingHarness({ follow = false, sampled = false, ...overrides } = {}) {
      const descriptor = { staticFrame: { cx: 50, baseY: 40, width: 20 } };
      if (follow) {
        descriptor.followTarget = { id: "anchor", frame: { cx: 8, baseY: 6, width: 4 } };
      }
      const themeConfig = accessoryConfig({
        idleFollowSvg: "current.svg",
        accessoryAttachments: { default: descriptor, files: { [jugglingFile]: descriptor, [miniFile]: descriptor } },
        rendering: {
          objectChannelFiles: [jugglingFile],
          discreteSampling: sampled ? { [jugglingFile]: 24 } : {},
        },
        ...overrides,
      });
      const harness = createRendererHarness({ themeConfig });
      harness.accessory.onload();
      return harness;
    }

    function attachPackets(object, transforms = pose, animation = null) {
      const { svgDoc, elements, root } = attachFakeSvgDocument(object, {
        animations: animation ? [animation] : null,
      });
      svgDoc.URL = new URL(object.data, RENDERER_BASE_URL).href;
      if (animation) object.contentWindow.CSSAnimation = JugglingAnimation;
      root.setAttribute("viewBox", "-15 -25 45 45");
      elements.set("anchor", { getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }) });
      let reads = 0;
      const writes = [];
      const packets = transforms.map((transform) => {
        const packet = new FakeElement("g");
        Object.defineProperty(packet.style, "transform", { get() { reads++; return transform; } });
        const setAttribute = packet.setAttribute.bind(packet);
        packet.setAttribute = (name, value) => {
          writes.push({ value, visibility: object.style.visibility });
          setAttribute(name, value);
        };
        return packet;
      });
      svgDoc.querySelectorAll = (selector) => {
        assert.strictEqual(selector, ".packet");
        return packets;
      };
      return { packets, writes, reads: () => reads };
    }

    function commitJuggling(harness, { transforms = pose, animation = null } = {}) {
      harness.api.swapToFile(jugglingFile, "working", true);
      const media = harness.api.pendingNext;
      const source = transforms ? attachPackets(media, transforms, animation) : null;
      media.listeners.get("load")();
      assert.strictEqual(harness.api.clawdEl, media);
      return { media, source };
    }

    function loadCopy(harness) {
      const copy = attachPackets(harness.balls);
      harness.balls.onload();
      return copy;
    }

    function frontCallbacks(harness) {
      const handles = harness.api.jugglingFrontCallbacks;
      return harness.activeTimers().filter((timer) => handles.includes(timer));
    }

    function runFrontCallback(harness, { raf = true } = {}) {
      const callbacks = frontCallbacks(harness);
      assert.strictEqual(callbacks.length, 1, "expected exactly one pending callback for the balls");
      const [callback] = callbacks;
      assert.strictEqual(!!callback.raf, raf);
      callback.cleared = true;
      callback.callback();
    }

    function assertFirstPose(harness, copy, transforms = pose) {
      assert.strictEqual(harness.balls.style.visibility, "visible");
      assert.deepStrictEqual(copy.writes, transforms.map((value) => ({
        value: value === "none" ? "" : value,
        visibility: "hidden",
      })));
    }

    function assertUnmounted(harness) {
      assert.strictEqual(harness.ballsLayer.style.display, "none");
      assert.strictEqual(harness.balls.data, "");
      assert.deepStrictEqual(frontCallbacks(harness), []);
    }

    it("PR #1424 follow-up: mounts for the committed built-in juggling URL", () => {
      const harness = jugglingHarness();
      commitJuggling(harness);
      assert.strictEqual(harness.api.currentDisplayedAssetUrl, `../assets/svg/${jugglingFile}`);
      assert.match(harness.balls.data, /^\.\.\/assets\/juggling\/clawd-juggling-front\.svg\?/);
      assert.strictEqual(harness.ballsLayer.style.display, "block");
    });

    it("PR #1424 follow-up: ignores an external asset with the same file name and packets", () => {
      const harness = jugglingHarness({ assetsPath: "file:///external/theme" });
      commitJuggling(harness);
      assert.strictEqual(harness.accessory.style.visibility, "visible");
      assertUnmounted(harness);
      assert.deepStrictEqual(harness.ballsDataWrites, []);
    });

    it("PR #1424 follow-up: follows the new commit while a previous juggling object fades", () => {
      const harness = jugglingHarness({ transitions: { [jugglingFile]: { out: 300 } } });
      const previous = commitJuggling(harness);
      loadCopy(harness);
      runFrontCallback(harness);
      const previousReads = previous.source.reads();
      const current = commitJuggling(harness, { transforms: nextPose });
      assert.deepStrictEqual(harness.mediaLayer.children, [previous.media, current.media]);
      assert.strictEqual(previous.media.style.opacity, "0");
      const copy = loadCopy(harness);
      runFrontCallback(harness);
      assertFirstPose(harness, copy, nextPose);
      assert.strictEqual(previous.source.reads(), previousReads);
    });

    it("PR #1424 follow-up: ignores a pending juggling object while the committed image is visible", () => {
      const harness = jugglingHarness();
      harness.api.swapToFile("static.svg", "working", false);
      harness.api.pendingNext.listeners.get("load")();
      harness.api.swapToFile(jugglingFile, "working", true);
      attachPackets(harness.api.pendingNext);
      harness.api.refreshAccessoryLayout();
      assert.strictEqual(harness.api.clawdEl.tagName, "IMG");
      assertUnmounted(harness);
      assert.deepStrictEqual(harness.ballsDataWrites, []);
    });

    it("PR #1424 follow-up: does not mount when the juggling object falls back to an image", () => {
      const harness = jugglingHarness();
      harness.electronHandlers.onStateChange("juggling", jugglingFile);
      const object = harness.api.pendingNext;
      assert.strictEqual(object.tagName, "OBJECT");
      object.listeners.get("error")();
      const image = harness.api.pendingNext;
      assert.strictEqual(image.tagName, "IMG");
      image.listeners.get("load")();

      assert.strictEqual(harness.api.clawdEl, image);
      assert.strictEqual(harness.api.currentDisplayedAssetUrl, `../assets/svg/${jugglingFile}`);
      assert.strictEqual(harness.accessory.style.visibility, "visible");
      assertUnmounted(harness);
      assert.deepStrictEqual(harness.ballsDataWrites, []);
    });

    it("PR #1424 follow-up: rebinds on the next tick when a new object commits without a layout refresh", () => {
      const harness = jugglingHarness();
      const previous = commitJuggling(harness);
      const previousCopy = loadCopy(harness);
      runFrontCallback(harness);
      assertFirstPose(harness, previousCopy);
      const previousReads = previous.source.reads();
      const previousData = harness.balls.data;
      const [queued] = frontCallbacks(harness);

      const current = harness.api.withoutAccessoryLayoutRefresh(() => (
        commitJuggling(harness, { transforms: nextPose })
      ));
      assert.deepStrictEqual(frontCallbacks(harness), [queued]);
      assert.strictEqual(harness.balls.data, previousData);

      runFrontCallback(harness);
      assert.notStrictEqual(harness.balls.data, previousData);
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      assert.strictEqual(previous.source.reads(), previousReads);
      assert.strictEqual(current.source.reads(), 0);
      assert.strictEqual(previousCopy.writes.length, 3);

      const copy = loadCopy(harness);
      runFrontCallback(harness);
      assertFirstPose(harness, copy, nextPose);
    });

    it("PR #1424 follow-up: unmounts on mini entry and remounts when juggling returns", () => {
      for (const detachBeforeMiniCommit of [false, true]) {
        const harness = jugglingHarness({ eyeTrackingStates: ["mini-idle"] });
        const { media, source } = commitJuggling(harness);
        loadCopy(harness);
        runFrontCallback(harness);
        const [queued] = frontCallbacks(harness);

        harness.electronHandlers.onMiniModeChange(true, "left");
        harness.electronHandlers.onStateChange("mini-idle", miniFile);
        const mini = harness.api.pendingNext;
        assert.strictEqual(mini.tagName, "OBJECT");
        // A detached source can still be the last commit while mini loads.
        if (detachBeforeMiniCommit) {
          media.remove();
          const reads = source.reads();
          assert.strictEqual(harness.api.clawdEl, media);
          runFrontCallback(harness);
          assert.strictEqual(source.reads(), reads);
          assertUnmounted(harness);
        }
        const beforeMiniCommit = new Set(harness.activeTimers());
        mini.listeners.get("load")();
        assert.strictEqual(harness.api.clawdEl, mini);
        assert.strictEqual(queued.cleared, true);
        assert.ok(harness.activeTimers().some((timer) => (
          !beforeMiniCommit.has(timer) && !timer.raf && timer.ms === 16
        )), "the mini eye-attachment retry is still queued");
        assertUnmounted(harness);

        harness.electronHandlers.onMiniModeChange(false);
        harness.electronHandlers.onStateChange("juggling", jugglingFile);
        const next = harness.api.pendingNext;
        attachPackets(next, nextPose);
        next.listeners.get("load")();
        assert.strictEqual(harness.api.clawdEl, next);
        const copy = loadCopy(harness);
        runFrontCallback(harness);
        assertFirstPose(harness, copy, nextPose);
      }
    });

    it("PR #1424 follow-up: waits for the source document after the object commits", () => {
      const harness = jugglingHarness();
      const { media } = commitJuggling(harness, { transforms: null });
      const copy = loadCopy(harness);
      runFrontCallback(harness);
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      assert.deepStrictEqual(copy.writes, []);
      attachPackets(media);
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
    });

    it("PR #1424 follow-up: waits for the copy's load event before revealing all three balls", () => {
      for (const loadFirst of [false, true]) {
        const harness = jugglingHarness();
        const { source } = commitJuggling(harness);
        assert.strictEqual(harness.balls.style.visibility, "hidden");
        const earlyCopy = loadFirst ? null : attachPackets(harness.balls);
        if (loadFirst) harness.balls.onload();
        runFrontCallback(harness);
        assert.strictEqual(harness.balls.style.visibility, "hidden");
        assert.strictEqual(source.reads(), 0);
        const copy = earlyCopy || attachPackets(harness.balls);
        assert.deepStrictEqual(copy.writes, []);
        if (!loadFirst) harness.balls.onload();
        runFrontCallback(harness);
        assertFirstPose(harness, copy);
      }
    });

    it("PR #1424 follow-up: keeps an incomplete copy hidden until a complete document loads", () => {
      const harness = jugglingHarness();
      const { source } = commitJuggling(harness);
      const partial = attachPackets(harness.balls, pose.slice(0, 2));
      harness.balls.onload();
      runFrontCallback(harness);
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      assert.strictEqual(source.reads(), 0);
      assert.deepStrictEqual(partial.writes, []);
      const copy = loadCopy(harness);
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
    });

    it("PR #1424 follow-up: waits for the current copy document after a rebind load event", () => {
      const harness = jugglingHarness();
      commitJuggling(harness);
      const previousCopy = loadCopy(harness);
      runFrontCallback(harness);
      assertFirstPose(harness, previousCopy);
      const previousDocument = harness.balls.contentDocument;
      const previousData = harness.balls.data;

      const { source } = commitJuggling(harness, { transforms: nextPose });
      assert.notStrictEqual(harness.balls.data, previousData);
      assert.strictEqual(harness.balls.contentDocument, previousDocument);
      harness.balls.onload();
      runFrontCallback(harness);
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      assert.strictEqual(previousCopy.writes.length, 3);
      assert.strictEqual(source.reads(), 0);

      const copy = attachPackets(harness.balls);
      runFrontCallback(harness);
      assertFirstPose(harness, copy, nextPose);
    });

    it("PR #1424 follow-up: hides the old pose when the same media object gets a fresh document", () => {
      const harness = jugglingHarness();
      const { media } = commitJuggling(harness);
      const copy = loadCopy(harness);
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
      copy.writes.length = 0;
      attachPackets(media, nextPose);
      runFrontCallback(harness);
      assertFirstPose(harness, copy, nextPose);
    });

    function assertFailedBindingIsRetired(harness) {
      assertUnmounted(harness);
      const writes = harness.ballsDataWrites.slice();
      harness.api.refreshAccessoryLayout();
      assertUnmounted(harness);
      assert.deepStrictEqual(harness.ballsDataWrites, writes);
      commitJuggling(harness);
      assert.strictEqual(harness.ballsDataWrites.length, writes.length + 1);
      const copy = loadCopy(harness);
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
    }

    it("PR #1424 follow-up: retires a failed copy load until another object commits", () => {
      const harness = jugglingHarness();
      commitJuggling(harness);
      harness.balls.onerror();
      assertFailedBindingIsRetired(harness);
    });

    it("PR #1424 follow-up: times out a copy that never emits load or error", () => {
      const harness = jugglingHarness();
      commitJuggling(harness);
      runFrontCallback(harness);
      harness.advanceTime(loadTimeoutMs - 1);
      runFrontCallback(harness);
      assert.strictEqual(harness.ballsLayer.style.display, "block");
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      harness.advanceTime(1);
      runFrontCallback(harness);
      assertFailedBindingIsRetired(harness);
    });

    it("PR #1424 follow-up: keeps the load deadline through a pause and tries copying on resume", () => {
      for (const loadWhilePaused of [false, true]) {
        const harness = jugglingHarness();
        commitJuggling(harness);
        runFrontCallback(harness);
        harness.advanceTime(loadTimeoutMs - 1);
        harness.electronHandlers.onPetHiddenChange(true);
        assert.deepStrictEqual(frontCallbacks(harness), []);
        harness.advanceTime(16);
        const copy = loadWhilePaused ? loadCopy(harness) : null;

        harness.electronHandlers.onPetHiddenChange(false);
        runFrontCallback(harness);
        if (copy) assertFirstPose(harness, copy);
        else assertFailedBindingIsRetired(harness);
      }
    });

    it("PR #1424 follow-up: renews the load budget only when the source document is replaced", () => {
      for (const replaceSource of [false, true]) {
        const harness = jugglingHarness();
        const { media } = commitJuggling(harness);
        const firstDocument = media.contentDocument;
        runFrontCallback(harness);
        harness.advanceTime(loadTimeoutMs - 1);
        media.contentDocument = null;
        runFrontCallback(harness);
        harness.advanceTime(1);

        if (replaceSource) {
          attachPackets(media, nextPose);
          runFrontCallback(harness);
          assert.strictEqual(harness.ballsLayer.style.display, "block");
          assert.strictEqual(harness.balls.style.visibility, "hidden");
          const copy = loadCopy(harness);
          runFrontCallback(harness);
          assertFirstPose(harness, copy, nextPose);
        } else {
          media.contentDocument = firstDocument;
          runFrontCallback(harness);
          assertFailedBindingIsRetired(harness);
        }
      }
    });

    it("PR #1424 follow-up: disregards an obsolete copy load callback after rebinding", () => {
      const harness = jugglingHarness();
      commitJuggling(harness);
      const obsoleteLoad = harness.balls.onload;
      commitJuggling(harness, { transforms: nextPose });
      const copy = attachPackets(harness.balls);
      obsoleteLoad();
      runFrontCallback(harness);
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      assert.deepStrictEqual(copy.writes, []);
      harness.balls.onload();
      runFrontCallback(harness);
      assertFirstPose(harness, copy, nextPose);
    });

    it("PR #1424 follow-up: moves from RAF to the committed document's sampling clock", () => {
      const harness = jugglingHarness({ follow: true, sampled: true });
      const animation = new JugglingAnimation(null);
      commitJuggling(harness, { animation });
      const copy = loadCopy(harness);
      assert.match(animation.timingUpdates[0].easing, /^steps\(/);
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
      assert.strictEqual(frontCallbacks(harness)[0].raf, true);
      animation.startTime = 0;
      animation.currentTime = stepMs + 7;
      runFrontCallback(harness);
      const [timer] = frontCallbacks(harness);
      assert.ok(!timer.raf);
      assert.ok(Math.abs(timer.ms - (stepMs - animation.currentTime % stepMs)) < 0.001);
      runFrontCallback(harness, { raf: false });
      assert.strictEqual(frontCallbacks(harness)[0].raf, true);
    });

    it("PR #1424 follow-up: skips repeat transform writes and keeps one callback across layout refreshes", () => {
      const harness = jugglingHarness({ follow: true, sampled: true });
      commitJuggling(harness, { animation: new JugglingAnimation() });
      const copy = loadCopy(harness);
      const [initialRaf] = frontCallbacks(harness);
      for (let i = 0; i < 2; i++) harness.api.refreshAccessoryLayout();
      assert.deepStrictEqual(frontCallbacks(harness), [initialRaf]);
      runFrontCallback(harness);
      const [timer] = frontCallbacks(harness);
      for (let i = 0; i < 2; i++) harness.api.refreshAccessoryLayout();
      assert.deepStrictEqual(frontCallbacks(harness), [timer]);
      runFrontCallback(harness, { raf: false });
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
    });

    const pauseEntries = {
      "pet hidden": (harness, hidden) => harness.electronHandlers.onPetHiddenChange(hidden),
      "document hidden": (harness, hidden) => {
        harness.context.document.hidden = hidden;
        harness.documentListeners.get("visibilitychange")();
      },
      "low-power pause": (harness, paused) => {
        harness.api.setCurrentState("sleeping");
        harness.api.setLowPowerSvgPaused(paused);
      },
    };
    for (const [reason, setPaused] of Object.entries(pauseEntries)) {
      it(`PR #1424 follow-up: cancels a pending timer or RAF on ${reason} and resumes once`, () => {
        for (const pendingRaf of [false, true]) {
          const harness = jugglingHarness({ sampled: true });
          const { source } = commitJuggling(harness, { animation: new JugglingAnimation() });
          const copy = loadCopy(harness);
          runFrontCallback(harness);
          if (pendingRaf) runFrontCallback(harness, { raf: false });
          const [cancelled] = frontCallbacks(harness);
          assert.strictEqual(!!cancelled.raf, pendingRaf);
          const reads = source.reads();
          const dataWrites = harness.ballsDataWrites.slice();
          setPaused(harness, true);
          assert.strictEqual(cancelled.cleared, true);
          assert.deepStrictEqual(frontCallbacks(harness), []);
          cancelled.callback();
          assert.deepStrictEqual(frontCallbacks(harness), []);
          assert.strictEqual(source.reads(), reads);

          setPaused(harness, false);
          const [resumed] = frontCallbacks(harness);
          cancelled.callback();
          assert.deepStrictEqual(frontCallbacks(harness), [resumed]);
          assert.deepStrictEqual(harness.ballsDataWrites, dataWrites);
          runFrontCallback(harness);
          assert.strictEqual(source.reads(), reads + 3);
          assertFirstPose(harness, copy);
        }
      });
    }

    it("PR #1424 follow-up: keeps the binding on hidden resize and accepts a load while paused", () => {
      const harness = jugglingHarness();
      commitJuggling(harness);
      const dataWrites = harness.ballsDataWrites.slice();
      harness.electronHandlers.onPetHiddenChange(true);
      harness.windowListeners.get("resize")();
      assert.strictEqual(harness.ballsLayer.style.display, "block");
      assert.deepStrictEqual(harness.ballsDataWrites, dataWrites);
      const copy = loadCopy(harness);
      assert.deepStrictEqual(frontCallbacks(harness), []);
      assert.deepStrictEqual(copy.writes, []);
      harness.electronHandlers.onPetHiddenChange(false);
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
      assert.deepStrictEqual(harness.ballsDataWrites, dataWrites);
    });

    it("PR #1424 follow-up: restarts a stopped copy on system wake without an object reload", () => {
      const harness = jugglingHarness();
      const { media } = commitJuggling(harness);
      const copy = loadCopy(harness);
      harness.context.document.hidden = true;
      runFrontCallback(harness);
      harness.context.document.hidden = false;
      assert.strictEqual(harness.api.lowPowerSvgPaused, false);
      assert.deepStrictEqual(frontCallbacks(harness), []);
      harness.electronHandlers.onSystemWake({ id: "wake-with-juggling" });
      assert.strictEqual(harness.api.clawdEl, media);
      assert.strictEqual(harness.api.pendingNext, null);
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
    });

    const removeHat = {
      "taking off the hat": (harness) => harness.electronHandlers.onPetAccessoryChange({ id: "none" }),
      "a theme config push": (harness) => harness.electronHandlers.onThemeConfig(accessoryConfig()),
      "a follow tick discovering a hidden head slot": (harness) => {
        const slot = harness.api.accessorySlots.head;
        slot.attachments.files[jugglingFile] = { visibility: "hidden" };
        assert.ok(slot.raf);
        slot.raf.cleared = true;
        slot.raf.callback();
      },
      "a head asset load error": (harness) => harness.accessory.onerror(),
    };
    for (const [reason, hideHead] of Object.entries(removeHat)) {
      it(`PR #1424 follow-up: unloads the copy immediately on ${reason}`, () => {
        const harness = jugglingHarness({ follow: true });
        commitJuggling(harness);
        loadCopy(harness);
        runFrontCallback(harness);
        const [queued] = frontCallbacks(harness);
        hideHead(harness);
        assert.strictEqual(queued.cleared, true);
        assertUnmounted(harness);
      });
    }

    for (const tag of ["OBJECT", "IMG"]) {
      it(`PR #1424 follow-up: unloads when a different ${tag} visual commits`, () => {
        const harness = jugglingHarness();
        commitJuggling(harness);
        loadCopy(harness);
        runFrontCallback(harness);
        const [queued] = frontCallbacks(harness);
        harness.api.swapToFile("static.svg", "working", tag === "OBJECT");
        assert.strictEqual(harness.ballsLayer.style.display, "block");
        harness.api.pendingNext.listeners.get("load")();
        assert.strictEqual(harness.api.clawdEl.tagName, tag);
        assert.strictEqual(queued.cleared, true);
        assertUnmounted(harness);
      });
    }

    it("PR #1424 follow-up: applies and clears the same tint as the pet media", () => {
      const tint = { id: "mono", filter: "grayscale(1)" };
      const harness = jugglingHarness({ petTintPayload: tint });
      const { media } = commitJuggling(harness);
      assert.strictEqual(harness.balls.style.filter, tint.filter);
      loadCopy(harness);
      runFrontCallback(harness);
      for (const payload of [{ id: "warm", filter: "sepia(1)" }, { id: "none", filter: "" }, tint]) {
        harness.electronHandlers.onPetTintChange(payload);
        assert.strictEqual(media.style.filter, payload.filter);
        assert.strictEqual(harness.balls.style.filter, payload.filter);
      }
      harness.electronHandlers.onThemeConfig(accessoryConfig({ petTintSupported: false, petTintPayload: tint }));
      assert.strictEqual(media.style.filter, "");
      assert.strictEqual(harness.balls.style.filter, "");
    });

    it("PR #1424 follow-up: copies local CSS geometry without replacing filter or visibility", () => {
      const tint = { id: "mono", filter: "grayscale(1)" };
      const harness = jugglingHarness({ petTintPayload: tint });
      const { media } = commitJuggling(harness);
      const layout = {
        left: "calc(-45.5% + 1.25px)", top: "auto", bottom: "calc(-5% + 2.75px)",
        width: "189.25%", height: "123.5px",
      };
      Object.assign(media.style, layout);
      media.getBoundingClientRect = () => ({ x: 104.75, y: -9.5, width: 200, height: 145 });
      Object.defineProperty(harness.balls.style, "cssText", {
        set() { assert.fail("geometry must not replace the copy's inline styles"); },
      });
      harness.electronHandlers.onPetHiddenChange(true);
      harness.windowListeners.get("resize")();
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      assert.strictEqual(harness.balls.style.filter, tint.filter);
      for (const [key, value] of Object.entries(layout)) {
        assert.strictEqual(harness.balls.style[key], value, key);
      }
      Object.defineProperty(harness.balls.style, "width", {
        configurable: true,
        get: () => layout.width,
        set() { assert.fail("an unchanged width must not be rewritten"); },
      });
      harness.api.refreshAccessoryLayout();
      Object.defineProperty(harness.balls.style, "width", { value: layout.width, writable: true });
      harness.electronHandlers.onPetHiddenChange(false);
      loadCopy(harness);
      runFrontCallback(harness);
      harness.electronHandlers.onViewportOffset(11);
      assert.strictEqual(harness.balls.style.bottom, media.style.bottom);
      assert.strictEqual(harness.balls.style.visibility, "visible");
      assert.strictEqual(harness.balls.style.filter, tint.filter);
    });

    it("PR #1424 follow-up: stays hidden and queues no copy until inline media width is available", () => {
      const harness = jugglingHarness();
      harness.api.swapToFile(jugglingFile, "working", true);
      const media = harness.api.pendingNext;
      attachPackets(media);
      media.style.width = "";
      media.listeners.get("load")();
      const copy = loadCopy(harness);
      assert.strictEqual(harness.balls.style.visibility, "hidden");
      assert.deepStrictEqual(frontCallbacks(harness), []);
      assert.deepStrictEqual(copy.writes, []);
      media.style.width = "190%";
      harness.windowListeners.get("resize")();
      runFrontCallback(harness);
      assertFirstPose(harness, copy);
    });

    it("PR #1424 follow-up: syncs once per layout refresh, including when layout throws", () => {
      const harness = jugglingHarness();
      commitJuggling(harness);
      const { document } = harness.context;
      const getElementById = document.getElementById;
      let syncs = 0;
      document.getElementById = (id) => {
        if (id === "pet-balls-layer") syncs++;
        return getElementById(id);
      };

      const files = harness.api.accessorySlots.head.attachments.files;
      const layoutError = new Error("head layout failed");
      Object.defineProperty(files, jugglingFile, {
        configurable: true,
        get() { throw layoutError; },
      });
      for (const slot of [null, "head"]) {
        syncs = 0;
        assert.throws(() => harness.api.refreshAccessoryLayout(slot), (error) => error === layoutError);
        assert.strictEqual(syncs, 1);
      }

      Object.defineProperty(files, jugglingFile, { value: { visibility: "hidden" } });
      harness.api.refreshAccessoryLayout();
      assertUnmounted(harness);
      // After unmount, repeated hidden layouts should only sync in finally.
      syncs = 0;
      harness.api.refreshAccessoryLayout("head");
      assert.strictEqual(syncs, 1);
    });
  });

  it("settles both independently loaded slots before revealing the first pet visual", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: dualSlotConfig(),
    });

    harness.api.pendingNext.listeners.get("load")();
    assert.ok(harness.api.pendingNext, "the pet should wait for both accessory assets");
    assert.strictEqual(harness.mouthAccessory.style.display, "block");
    assert.strictEqual(harness.mouthAccessory.style.visibility, "hidden");

    harness.accessory.onload();
    assert.ok(harness.api.pendingNext, "the mouth slot is still loading");
    assert.strictEqual(harness.accessory.style.display, "none");

    harness.mouthAccessory.onload();
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.accessory.style.display, "block");
    assert.strictEqual(harness.mouthAccessory.style.display, "block");
    assert.strictEqual(harness.mouthAccessory.style.visibility, "visible");
    assert.strictEqual(harness.accessory.style.filter, "none");
    assert.strictEqual(harness.mouthAccessory.style.filter, "none");
    assert.strictEqual(harness.accessory.tagName, "IMG");
    assert.strictEqual(harness.accessory.src, "../assets/accessories/cowboy-hat.svg");
    assert.strictEqual(harness.mouthAccessory.tagName, "OBJECT");
    assert.strictEqual(harness.mouthAccessory.data, "../assets/accessories/cigarette.svg");
  });

  it("paints the head accessory behind the pet only for a behindPet descriptor", () => {
    const config = dualSlotConfig();
    config.accessorySlots.head.attachments.files["reading.svg"] = {
      staticFrame: { cx: 50, baseY: 40, width: 20 },
      behindPet: true,
    };
    const harness = createRendererHarness({ initialObjectData: "", themeConfig: config });
    harness.api.pendingNext.listeners.get("load")();
    harness.accessory.onload();
    harness.mouthAccessory.onload();
    assert.strictEqual(harness.accessoryLayer.style.zIndex, "");

    harness.api.swapToFile("reading.svg", "idle", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.accessory.style.visibility, "visible");
    assert.strictEqual(harness.accessoryLayer.style.zIndex, "-1");

    harness.api.swapToFile("first.svg", "idle", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.accessoryLayer.style.zIndex, "");
  });

  it("updates the head layer when switching or removing headwear during the reading idle", () => {
    const config = dualSlotConfig();
    const { head, mouth, themeId } = config.accessorySlots;
    const cowboyHat = head.payload;
    const westernHat = {
      id: "western-cowboy-hat",
      assetFile: "western-cowboy-hat.svg",
      aspect: 17 / 5,
      widthScale: 1.0625,
      offsetY: -0.5,
    };
    const reading = head.attachments.files["first.svg"];
    head.attachments.files["reading.svg"] = reading;
    head.attachments.itemOverrides = {
      [westernHat.id]: {
        files: { "reading.svg": { ...reading, behindPet: true } },
      },
    };
    head.payload = westernHat;

    const harness = createRendererHarness({ initialObjectData: "", themeConfig: config });
    harness.api.pendingNext.listeners.get("load")();
    harness.accessory.onload();
    harness.mouthAccessory.onload();
    harness.api.swapToFile("reading.svg", "idle", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.accessoryLayer.style.zIndex, "-1");

    let accessoryGeneration = config.accessorySlots.accessoryGeneration;
    function selectHeadwear(payload) {
      harness.electronHandlers.onPetAccessorySlotsChange({
        themeId,
        accessoryGeneration: ++accessoryGeneration,
        payloads: { head: payload, mouth: mouth.payload },
      });
    }

    selectHeadwear(cowboyHat);
    harness.accessory.onload();
    assert.strictEqual(harness.accessoryLayer.style.zIndex, "");

    selectHeadwear(westernHat);
    harness.accessory.onload();
    assert.strictEqual(harness.accessoryLayer.style.zIndex, "-1");

    selectHeadwear({ id: "none" });
    assert.strictEqual(harness.accessoryLayer.style.zIndex, "", "removing the hat resets the layer");
    assert.strictEqual(harness.api.currentDisplayedSvg, "reading.svg");
  });

  it("keeps a hot-selected mouth object mounted but invisible until its SVG loads", () => {
    const config = dualSlotConfig();
    config.accessorySlots.mouth.attachments.files["hidden.svg"] = { visibility: "hidden" };
    config.accessorySlots.mouth.payload = {
      id: "none",
      assetFile: null,
      aspect: 1,
      widthScale: 1,
      offsetY: 0,
    };
    const harness = createRendererHarness({ initialObjectData: "", themeConfig: config });
    harness.api.pendingNext.listeners.get("load")();
    harness.accessory.onload();

    harness.electronHandlers.onPetAccessorySlotsChange({
      themeId: "clawd",
      accessoryGeneration: 6,
      payloads: {
        head: dualSlotConfig().accessorySlots.head.payload,
        mouth: dualSlotConfig().accessorySlots.mouth.payload,
      },
    });

    assert.strictEqual(harness.mouthAccessory.style.display, "block");
    assert.strictEqual(harness.mouthAccessory.style.visibility, "hidden");
    assert.strictEqual(harness.api.accessorySlots.mouth.assetReady, false);
    assert.strictEqual(harness.api.accessorySlots.mouth.assetSettled, false);

    harness.api.swapToFile("hidden.svg", "sleeping", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(
      harness.mouthAccessory.style.display,
      "block",
      "a hidden pose must not unmount an object whose first load is pending"
    );
    assert.strictEqual(harness.mouthAccessory.style.visibility, "hidden");

    attachFakeSvgDocument(harness.mouthAccessory);
    harness.mouthAccessory.onload();
    assert.strictEqual(harness.mouthAccessory.style.display, "none");

    harness.api.swapToFile("first.svg", "idle", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.mouthAccessory.style.display, "block");
    assert.strictEqual(harness.mouthAccessory.style.visibility, "visible");
  });

  it("rejects stale and wrong-theme slot snapshots and resets the waterline on hot theme switch", () => {
    const harness = createRendererHarness({ themeConfig: dualSlotConfig() });
    harness.accessory.onload();
    harness.mouthAccessory.onload();

    harness.electronHandlers.onPetAccessorySlotsChange({
      themeId: "clawd",
      accessoryGeneration: 7,
      payloads: {
        head: {
          id: "wizard-hat",
          assetFile: "wizard-hat.svg",
          aspect: 15 / 16,
          widthScale: 0.95,
          offsetY: 0.3,
        },
        mouth: { id: "none", assetFile: null, aspect: 1, widthScale: 1, offsetY: 0 },
      },
    });
    assert.strictEqual(harness.api.lastAccessoryGeneration, 7);
    assert.strictEqual(harness.api.accessorySlots.head.payload.id, "wizard-hat");
    assert.strictEqual(harness.api.accessorySlots.mouth.payload.id, "none");

    harness.electronHandlers.onPetAccessorySlotsChange({
      themeId: "clawd",
      accessoryGeneration: 6,
      payloads: {
        head: { id: "none", assetFile: null, aspect: 1, widthScale: 1, offsetY: 0 },
        mouth: {
          id: "cigarette",
          assetFile: "cigarette.svg",
          aspect: 5 / 9,
          widthScale: 1,
          offsetY: 0,
        },
      },
    });
    harness.electronHandlers.onPetAccessorySlotsChange({
      themeId: "other",
      accessoryGeneration: 100,
      payloads: {
        head: { id: "none", assetFile: null, aspect: 1, widthScale: 1, offsetY: 0 },
        mouth: { id: "none", assetFile: null, aspect: 1, widthScale: 1, offsetY: 0 },
      },
    });
    assert.strictEqual(harness.api.lastAccessoryGeneration, 7);
    assert.strictEqual(harness.api.accessorySlots.head.payload.id, "wizard-hat");
    assert.strictEqual(harness.api.accessorySlots.mouth.payload.id, "none");

    const nextTheme = dualSlotConfig();
    nextTheme.accessorySlots = {
      ...nextTheme.accessorySlots,
      themeId: "other",
      accessoryGeneration: 2,
      head: { ...nextTheme.accessorySlots.head, payload: { id: "none" } },
      mouth: { ...nextTheme.accessorySlots.mouth, payload: { id: "none" } },
    };
    harness.electronHandlers.onThemeConfig(nextTheme);
    assert.strictEqual(harness.api.lastAccessoryGeneration, 2);
    assert.strictEqual(harness.api.accessorySlots.head.payload.id, "none");
    assert.strictEqual(harness.api.accessorySlots.mouth.payload.id, "none");

    harness.electronHandlers.onPetAccessorySlotsChange({
      themeId: "clawd",
      accessoryGeneration: 101,
      payloads: {
        head: dualSlotConfig().accessorySlots.head.payload,
        mouth: dualSlotConfig().accessorySlots.mouth.payload,
      },
    });
    assert.strictEqual(harness.api.lastAccessoryGeneration, 2);
    assert.strictEqual(harness.api.accessorySlots.head.payload.id, "none");
  });

  it("primes the fixed catalog asset before the initial pet swap and reveals it after load", () => {
    const filter = "grayscale(1) brightness(1.05)";
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig({
        petTintSupported: true,
        petTintPayload: { id: "mono", filter },
      }),
    });

    assert.strictEqual(harness.accessory.src, "../assets/accessories/cowboy-hat.svg");
    assert.ok(harness.api.pendingNext, "initial media should be loading");
    assert.strictEqual(harness.api.pendingNext.style.filter, filter);

    harness.api.pendingNext.listeners.get("load")();
    assert.ok(harness.api.pendingNext, "pet commit should wait for the selected accessory asset");
    assert.strictEqual(harness.accessory.style.display, "none");
    harness.accessory.onload();

    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.accessory.style.display, "block");
    assert.strictEqual(harness.accessory.style.filter, "none");
    assert.match(harness.accessory.style.transform, /^matrix\(/);
  });

  it("keeps the old anchor through a pending swap, hides declared sleep files, and restores reactions", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig({
        accessoryAttachments: {
          default: {
            staticFrame: { cx: 50, baseY: 40, width: 20 },
          },
          files: {
            "sleep.svg": { visibility: "hidden" },
          },
        },
      }),
    });
    harness.api.pendingNext.listeners.get("load")();
    harness.accessory.onload();
    const originalTransform = harness.accessory.style.transform;

    harness.api.swapToFile("sleep.svg", "sleeping", false);
    assert.strictEqual(harness.accessory.style.display, "block");
    assert.strictEqual(harness.accessory.style.transform, originalTransform);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.accessory.style.display, "none");

    harness.api.swapToFile("reaction.svg", null, false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.accessory.style.display, "block");
  });

  it("follows an exact object target CTM and cancels that RAF on the next media commit", () => {
    const harness = createRendererHarness({
      themeConfig: accessoryConfig({
        accessoryAttachments: {
          default: {
            staticFrame: { cx: 50, baseY: 40, width: 20 },
          },
          files: {
            "dynamic.svg": {
              staticFrame: { cx: 50, baseY: 40, width: 20 },
              followTarget: {
                id: "body-js",
                frame: { cx: 8, baseY: 6, width: 4 },
              },
            },
          },
        },
      }),
    });
    harness.accessory.onload();

    let matrix = { a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 };
    harness.api.swapToFile("dynamic.svg", "working", true);
    const dynamicObject = harness.api.pendingNext;
    dynamicObject.contentDocument = {
      getElementById(id) {
        return id === "body-js" ? { getCTM: () => matrix } : null;
      },
    };
    dynamicObject.listeners.get("load")();
    const firstTransform = harness.accessory.style.transform;
    const followTimer = harness.activeTimers().find((timer) => timer.ms === 16);
    assert.ok(followTimer, "dynamic target should own one RAF");

    matrix = { ...matrix, e: 14 };
    followTimer.callback();
    assert.notStrictEqual(harness.accessory.style.transform, firstTransform);

    const nextFollowTimer = harness.activeTimers().find((timer) => timer.ms === 16 && timer !== followTimer);
    harness.api.swapToFile("static.svg", "working", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(nextFollowTimer.cleared, true);
  });

  it("switches to the object channel only while a selected accessory needs to follow the body", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig({
        eyeTrackingStates: [],
        accessoryPayload: {
          id: "none",
          assetFile: null,
          aspect: 1,
          widthScale: 1,
          offsetY: 0,
        },
        accessoryAttachments: {
          default: {
            staticFrame: { cx: 50, baseY: 40, width: 20 },
          },
          files: {
            "first.svg": {
              staticFrame: { cx: 50, baseY: 40, width: 20 },
              followTarget: {
                id: "accessory-anchor",
                frame: { cx: 8, baseY: 6, width: 4 },
              },
            },
          },
        },
      }),
    });

    const initialImage = harness.api.pendingNext;
    assert.strictEqual(initialImage.tagName, "IMG");
    initialImage.listeners.get("load")();
    assert.strictEqual(harness.api.clawdEl.tagName, "IMG");

    harness.electronHandlers.onPetAccessoryChange({
      id: "cowboy-hat",
      assetFile: "cowboy-hat.svg",
      aspect: 16 / 7,
      widthScale: 1,
      offsetY: 0,
    });

    const followingObject = harness.api.pendingNext;
    assert.strictEqual(followingObject.tagName, "OBJECT");
    followingObject.contentDocument = {
      getElementById(id) {
        return id === "accessory-anchor"
          ? {
              getCTM() {
                return { a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 };
              },
            }
          : null;
      },
    };
    followingObject.listeners.get("load")();
    assert.strictEqual(harness.api.pendingNext, followingObject);
    harness.accessory.onload();

    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.api.clawdEl.tagName, "OBJECT");
    assert.strictEqual(harness.accessory.style.display, "block");

    harness.electronHandlers.onPetAccessoryChange({
      id: "none",
      assetFile: null,
      aspect: 1,
      widthScale: 1,
      offsetY: 0,
    });

    const restoredImage = harness.api.pendingNext;
    assert.strictEqual(restoredImage.tagName, "IMG");
    restoredImage.listeners.get("load")();
    assert.strictEqual(harness.api.clawdEl.tagName, "IMG");
    assert.strictEqual(harness.accessory.style.display, "none");
  });

  it("preserves the generated visual request when an accessory rebuilds a pending media channel", () => {
    const attachment = {
      staticFrame: { cx: 50, baseY: 40, width: 20 },
      followTarget: {
        id: "accessory-anchor",
        frame: { cx: 8, baseY: 6, width: 4 },
      },
    };
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig({
        accessoryPayload: {
          id: "none",
          assetFile: null,
          aspect: 1,
          widthScale: 1,
          offsetY: 0,
        },
        accessoryAttachments: {
          default: { staticFrame: { cx: 50, baseY: 40, width: 20 } },
          files: { "working.svg": attachment },
        },
      }),
    });
    harness.api.pendingNext.listeners.get("load")();

    harness.electronHandlers.onStateChange({
      themeId: "clawd",
      logicalState: "working",
      displayState: "working",
      file: "working.svg",
      source: "state",
      visualGeneration: 41,
    });
    assert.strictEqual(harness.api.pendingNext.tagName, "IMG");

    harness.electronHandlers.onPetAccessoryChange({
      id: "cowboy-hat",
      assetFile: "cowboy-hat.svg",
      aspect: 16 / 7,
      widthScale: 1,
      offsetY: 0,
    });
    const rebuilt = harness.api.pendingNext;
    assert.strictEqual(rebuilt.tagName, "OBJECT");
    rebuilt.contentDocument = {
      getElementById(id) {
        return id === "accessory-anchor"
          ? { getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }) }
          : null;
      },
    };
    rebuilt.listeners.get("load")();
    harness.accessory.onload();

    const settlements = harness.electronCalls
      .filter((call) => call.name === "notifyPetVisualSettled")
      .map((call) => call.args[0]);
    assert.deepStrictEqual(settlements.map((entry) => ({
      visualGeneration: entry.visualGeneration,
      outcome: entry.outcome,
      actualFile: entry.actualFile,
    })), [{
      visualGeneration: 41,
      outcome: "swapped",
      actualFile: "working.svg",
    }]);
  });

  it("keeps the latest state swap pending when an accessory payload is rebroadcast", () => {
    const attachment = {
      staticFrame: { cx: 50, baseY: 40, width: 20 },
      followTarget: {
        id: "accessory-anchor",
        frame: { cx: 8, baseY: 6, width: 4 },
      },
    };
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig({
        eyeTrackingStates: [],
        accessoryPayload: {
          id: "none",
          assetFile: null,
          aspect: 1,
          widthScale: 1,
          offsetY: 0,
        },
        accessoryAttachments: {
          default: {
            staticFrame: { cx: 50, baseY: 40, width: 20 },
          },
          files: {
            "first.svg": attachment,
            "working.svg": attachment,
          },
        },
      }),
    });

    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.api.clawdEl.tagName, "IMG");

    const payload = {
      id: "cowboy-hat",
      assetFile: "cowboy-hat.svg",
      aspect: 16 / 7,
      widthScale: 1,
      offsetY: 0,
    };
    harness.electronHandlers.onPetAccessoryChange(payload);
    harness.electronHandlers.onStateChange("working", "working.svg");

    const workingObject = harness.api.pendingNext;
    assert.strictEqual(workingObject.tagName, "OBJECT");
    assert.strictEqual(harness.api.pendingSvgFile, "working.svg");

    harness.electronHandlers.onPetAccessoryChange(payload);

    assert.strictEqual(
      harness.api.pendingNext,
      workingObject,
      "a repeated payload must not replace the latest state with the displayed file"
    );
    assert.strictEqual(harness.api.pendingSvgFile, "working.svg");
  });

  it("keeps a newly selected asset alive when an old load waiter re-enters cleanup", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig(),
    });
    const pendingPet = harness.api.pendingNext;
    pendingPet.listeners.get("load")();
    assert.ok(harness.api.pendingNext, "the initial pet swap should wait for accessory A");

    harness.electronHandlers.onPetAccessoryChange({
      id: "wizard-hat",
      assetFile: "wizard-hat.svg",
      aspect: 15 / 16,
      widthScale: 0.95,
      offsetY: 0.3,
    });

    assert.strictEqual(harness.accessory.src, "../assets/accessories/wizard-hat.svg");
    assert.strictEqual(typeof harness.accessory.onload, "function");
    harness.accessory.onload();
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.accessory.style.display, "block");
  });

  it("fails open once when an accessory asset never settles and accepts a late load", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig(),
    });
    const pendingPet = harness.api.pendingNext;
    pendingPet.listeners.get("load")();
    assert.ok(harness.api.pendingNext, "the first pet visual should briefly wait for its accessory");

    const loadTimer = harness.api.accessoryAssetLoadTimer;
    assert.ok(loadTimer, "the accessory request should own one bounded load timer");
    loadTimer.cleared = true;
    loadTimer.callback();

    assert.strictEqual(harness.api.accessoryAssetSettled, true);
    assert.strictEqual(harness.api.accessoryAssetLoadTimer, null);
    assert.strictEqual(harness.api.pendingNext, null, "timeout must release the waiting pet visual");
    assert.strictEqual(harness.accessory.style.display, "none");
    assert.strictEqual(
      harness.electronCalls.filter((call) => call.name === "notifyPetVisualReady").length,
      1,
      "the first visible pet must still notify main exactly once"
    );

    harness.accessory.onload();
    assert.strictEqual(harness.accessory.style.display, "block", "a late successful load should recover");
  });

  it("does not let the img load deadline kill media already waiting for an accessory", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig({ eyeTrackingStates: [] }),
    });
    const pendingPet = harness.api.pendingNext;
    assert.strictEqual(pendingPet.tagName, "IMG");
    const imageDeadline = pendingPet.__clawdImageLoadTimer;
    assert.ok(imageDeadline, "initial img swap should own a load deadline");

    pendingPet.listeners.get("load")();
    assert.strictEqual(pendingPet.__clawdWaitingForAccessory, true);
    imageDeadline.cleared = true;
    imageDeadline.callback();
    const visibilityRescue = harness.activeTimers().find((timer) => timer.ms === 3750);
    assert.ok(visibilityRescue, "the pending swap should own a visibility rescue timer");
    visibilityRescue.cleared = true;
    visibilityRescue.callback();

    assert.strictEqual(harness.api.pendingNext, pendingPet);
    assert.deepStrictEqual(
      harness.electronCalls.filter((call) => call.name === "notifyPetVisualSettled"),
      []
    );
    harness.accessory.onload();
    assert.strictEqual(harness.api.pendingNext, null);
  });

  it("fails open when an accessory asset reports an error", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig(),
    });
    harness.api.pendingNext.listeners.get("load")();
    const loadTimer = harness.api.accessoryAssetLoadTimer;
    assert.ok(loadTimer);

    harness.accessory.onerror();

    assert.strictEqual(loadTimer.cleared, true);
    assert.strictEqual(harness.api.accessoryAssetSettled, true);
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.accessory.style.display, "none");
    assert.strictEqual(
      harness.electronCalls.filter((call) => call.name === "notifyPetVisualReady").length,
      1
    );
  });

  it("stops dynamic accessory follow while low-power SVG animation is paused", () => {
    const harness = createRendererHarness({
      themeConfig: accessoryConfig({
        accessoryAttachments: {
          default: {
            staticFrame: { cx: 50, baseY: 40, width: 20 },
          },
          files: {
            "dynamic.svg": {
              staticFrame: { cx: 50, baseY: 40, width: 20 },
              followTarget: {
                id: "body-js",
                frame: { cx: 8, baseY: 6, width: 4 },
              },
            },
          },
        },
      }),
    });
    harness.accessory.onload();

    let getCtmCalls = 0;
    harness.api.swapToFile("dynamic.svg", "idle", true);
    const dynamicObject = harness.api.pendingNext;
    dynamicObject.contentDocument = {
      getElementById(id) {
        return id === "body-js"
          ? {
              getCTM() {
                getCtmCalls++;
                return { a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 };
              },
            }
          : null;
      },
    };
    dynamicObject.listeners.get("load")();
    const firstFollow = harness.activeTimers().find((timer) => timer.ms === 16);
    assert.ok(firstFollow, "dynamic target should start one follow RAF");

    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);
    harness.api.setLowPowerSvgPaused(true);
    assert.strictEqual(firstFollow.cleared, true);
    const callsAtPause = getCtmCalls;
    assert.strictEqual(
      harness.activeTimers().filter((timer) => timer.ms === 16).length,
      0
    );

    harness.windowListeners.get("resize")();
    harness.context.document.hidden = true;
    harness.documentListeners.get("visibilitychange")();
    harness.context.document.hidden = false;
    harness.documentListeners.get("visibilitychange")();
    harness.electronHandlers.onPetAccessoryChange({
      id: "wizard-hat",
      assetFile: "wizard-hat.svg",
      aspect: 15 / 16,
      widthScale: 0.95,
      offsetY: 0.3,
    });
    harness.accessory.onload();
    assert.ok(
      getCtmCalls > callsAtPause,
      "paused refreshes may recompute a one-shot layout without starting a loop"
    );
    assert.strictEqual(
      harness.activeTimers().filter((timer) => timer.ms === 16).length,
      0,
      "refresh, visibility restore, and asset load must not restart follow while paused"
    );

    const callsBeforeResume = getCtmCalls;
    harness.api.setLowPowerSvgPaused(false);
    assert.ok(getCtmCalls > callsBeforeResume, "resume should refresh the dynamic layout once");
    assert.strictEqual(
      harness.activeTimers().filter((timer) => timer.ms === 16).length,
      1,
      "resume should restore exactly one follow RAF"
    );
  });

  it("lets one mouth object fail without blocking the pet or loaded head slot", () => {
    const errored = createRendererHarness({
      initialObjectData: "",
      themeConfig: dualSlotConfig(),
    });
    errored.api.pendingNext.listeners.get("load")();
    errored.accessory.onload();
    errored.mouthAccessory.onerror();
    assert.strictEqual(errored.api.pendingNext, null);
    assert.strictEqual(errored.accessory.style.display, "block");
    assert.strictEqual(errored.mouthAccessory.style.display, "none");

    const timedOut = createRendererHarness({
      initialObjectData: "",
      themeConfig: dualSlotConfig(),
    });
    timedOut.api.pendingNext.listeners.get("load")();
    timedOut.accessory.onload();
    const mouthDeadline = timedOut.api.accessorySlots.mouth.assetLoadTimer;
    assert.ok(mouthDeadline);
    mouthDeadline.cleared = true;
    mouthDeadline.callback();
    assert.strictEqual(timedOut.api.pendingNext, null);
    assert.strictEqual(timedOut.accessory.style.display, "block");
    assert.strictEqual(timedOut.mouthAccessory.style.display, "none");
  });

  it("refreshes both accessory layouts when resize supplies a browser Event", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: dualSlotConfig(),
    });
    harness.api.pendingNext.listeners.get("load")();
    harness.accessory.onload();
    harness.mouthAccessory.onload();
    const initialHeadTransform = harness.accessory.style.transform;
    const initialMouthTransform = harness.mouthAccessory.style.transform;

    harness.api.clawdEl.offsetLeft += 17;
    harness.windowListeners.get("resize")({ type: "resize" });

    assert.notStrictEqual(harness.accessory.style.transform, initialHeadTransform);
    assert.notStrictEqual(harness.mouthAccessory.style.transform, initialMouthTransform);
  });

  it("pauses and clears an object-backed mouth SVG with the pet low-power timeline", () => {
    const harness = createRendererHarness({ themeConfig: dualSlotConfig() });
    const petSvg = attachFakeSvgDocument(harness.clawd);
    const mouthSvg = attachFakeSvgDocument(harness.mouthAccessory);
    harness.accessory.onload();
    harness.mouthAccessory.onload();

    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);
    harness.api.pauseCurrentSvgForLowPower();

    assert.strictEqual(petSvg.root.pauseCalls, 1);
    assert.strictEqual(mouthSvg.root.pauseCalls, 1);
    assert.ok(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"));

    harness.electronHandlers.onPetAccessorySlotsChange({
      themeId: "clawd",
      accessoryGeneration: 6,
      payloads: {
        head: dualSlotConfig().accessorySlots.head.payload,
        mouth: { id: "none", assetFile: null, aspect: 1, widthScale: 1, offsetY: 0 },
      },
    });

    assert.strictEqual(mouthSvg.root.unpauseCalls, 0);
    assert.ok(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"));
    assert.strictEqual(harness.mouthAccessory.data, "");
  });

  it("immediately pauses a mouth object that finishes loading after low-power pause", () => {
    const config = dualSlotConfig();
    config.accessorySlots.mouth.attachments.files["current.svg"] = {
      staticFrame: { cx: 50, baseY: 40, width: 20 },
    };
    const harness = createRendererHarness({ themeConfig: config });
    attachFakeSvgDocument(harness.clawd);
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);
    harness.api.pauseCurrentSvgForLowPower();

    const mouthSvg = attachFakeSvgDocument(harness.mouthAccessory);
    harness.mouthAccessory.onload();

    assert.strictEqual(mouthSvg.root.pauseCalls, 1);
    assert.ok(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"));

    harness.api.setLowPowerIdleMode(false);
    assert.strictEqual(mouthSvg.root.unpauseCalls, 1);
    assert.strictEqual(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
  });

  it("pauses a hidden mouth document and resumes it when a later sprite shows the slot", () => {
    const config = dualSlotConfig();
    const visible = { staticFrame: { cx: 50, baseY: 40, width: 20 } };
    config.accessorySlots.head.attachments.files["sleep.svg"] = { visibility: "hidden" };
    config.accessorySlots.head.attachments.files["reaction.svg"] = visible;
    config.accessorySlots.mouth.attachments.files["sleep.svg"] = { visibility: "hidden" };
    config.accessorySlots.mouth.attachments.files["reaction.svg"] = visible;
    const harness = createRendererHarness({ initialObjectData: "", themeConfig: config });
    const mouthSvg = attachFakeSvgDocument(harness.mouthAccessory);
    harness.api.pendingNext.listeners.get("load")();
    harness.accessory.onload();
    harness.mouthAccessory.onload();
    const pauseBefore = mouthSvg.root.pauseCalls;
    const unpauseBefore = mouthSvg.root.unpauseCalls;

    harness.api.swapToFile("sleep.svg", "sleeping", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.mouthAccessory.style.display, "none");
    assert.strictEqual(mouthSvg.root.pauseCalls, pauseBefore + 1);

    // idle is an optional low-power state, so the global mirror can actually
    // be released while the hidden mouth document keeps its own pause.
    harness.api.setCurrentState("idle");
    harness.api.setLowPowerIdleMode(true);
    harness.api.pauseCurrentSvgForLowPower();
    assert.strictEqual(harness.api.lowPowerSvgPaused, true);

    harness.api.setLowPowerIdleMode(false);
    assert.strictEqual(harness.api.lowPowerSvgPaused, false, "global idle pause should be released");
    assert.strictEqual(
      mouthSvg.root.unpauseCalls,
      unpauseBefore,
      "leaving global low-power must not resume a still-hidden mouth document"
    );

    harness.electronHandlers.onPlayClickReaction("reaction.svg", 1000);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.mouthAccessory.style.display, "block");
    assert.strictEqual(mouthSvg.root.unpauseCalls, unpauseBefore + 1);
  });

  describe("accessory SMIL clock", () => {
    function smokeHarness({ withSmil = true, hidden = false, time = 0 } = {}) {
      const config = dualSlotConfig();
      if (hidden) config.accessorySlots.mouth.attachments.files["first.svg"] = { visibility: "hidden" };
      const harness = createRendererHarness({ initialObjectData: "", themeConfig: config });
      const attached = attachFakeSvgDocument(harness.mouthAccessory, { withSmil });
      attached.root.smilTime = time;
      harness.api.pendingNext.listeners.get("load")();
      harness.accessory.onload();
      harness.mouthAccessory.onload();
      return { ...harness, ...attached, slot: harness.api.accessorySlots.mouth };
    }

    function tick(harness, ms) {
      harness.advanceTime(ms);
      for (const timer of harness.activeTimers().filter((entry) => entry.interval)) timer.callback();
    }

    class FakeCSSAnimation {
      constructor() {
        this.playState = "running";
        this.playbackRate = 1;
        this.startTime = 0;
        this.currentTime = 0;
        this.effect = {
          getComputedTiming: () => ({ duration: 12000, iterations: Infinity }),
          updateTiming() {},
        };
      }
    }

    function followingSmoke({ isMac = true, rate = 24, sampled = false, hat = false, eyes = true, withEyes = false } = {}) {
      const config = dualSlotConfig({
        eyeTrackingStates: eyes ? ["idle"] : [],
        rendering: { objectChannelFiles: ["first.svg"], discreteSampling: { "first.svg": rate } },
      });
      config.accessorySlots.mouth.attachments.files["first.svg"] = {
        staticFrame: { cx: 50, baseY: 40, width: 20 },
        followTarget: { id: "anchor", frame: { cx: 8, baseY: 6, width: 4 } },
      };
      if (hat) {
        config.accessorySlots.head.attachments.files["first.svg"] =
          config.accessorySlots.mouth.attachments.files["first.svg"];
      }
      const h = createRendererHarness({ initialObjectData: "", themeConfig: config, isMac });
      const pet = h.api.pendingNext;
      pet.contentWindow.CSSAnimation = FakeCSSAnimation;
      const animation = new FakeCSSAnimation();
      const { elements } = attachFakeSvgDocument(pet, { withEyes, animations: sampled ? [animation] : [] });
      const anchor = { getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }) };
      elements.set("anchor", anchor);
      const { root } = attachFakeSvgDocument(h.mouthAccessory, { withSmil: true });
      pet.listeners.get("load")();
      h.accessory.onload();
      h.mouthAccessory.onload();
      const slot = h.api.accessorySlots.mouth;
      function frame(ms) {
        h.advanceTime(ms);
        assert.ok(slot.raf && !slot.raf.cleared);
        slot.raf.cleared = true;
        animation.currentTime += ms;
        slot.raf.callback(h.context.performance.now());
      }
      return { ...h, slot, root, frame, elements, anchor };
    }

    it("shares the follow frames on every platform without adding a timer or a second frame request", () => {
      for (const [isMac, hz] of [true, false].flatMap((mac) => [24, 50, 60, 120, 144].map((rate) => [mac, rate]))) {
        const h = followingSmoke({ isMac });
        for (let i = 0; i < hz; i++) {
          h.frame(1000 / hz);
          assert.strictEqual(h.activeTimers().filter(t => t.raf || t.interval).length, 1);
        }
        h.frame(1); // allow for rounding at the one-second boundary
        assert.strictEqual(h.root.setTimeCalls.length, 12);
        h.frame(2000);
        assert.strictEqual(h.root.setTimeCalls.length, 13, "skip missed steps");
        assert.ok(Math.abs(h.root.setTimeCalls.at(-1) - 3) < 1e-8);
      }
    });

    it("restarts follow without creating a throwaway SMIL timer", () => {
      const h = followingSmoke();
      assert.strictEqual(h.slot.smilTimer, null);
      assert.strictEqual(typeof h.slot.smilTick, "function");
      const intervalsCreated = h.timers.filter((timer) => timer.interval).length;
      h.api.refreshAccessoryLayout("mouth");
      assert.strictEqual(h.timers.filter((timer) => timer.interval).length, intervalsCreated);
      assert.strictEqual(h.slot.smilTimer, null);
      assert.ok(h.slot.raf && !h.slot.raf.cleared);
      h.frame(100);
      assert.deepStrictEqual(h.root.setTimeCalls, [1 / 12]);
    });

    it("keeps the smoke clock driven after switching from follow to a static pose", () => {
      const follow = {
        staticFrame: { cx: 50, baseY: 40, width: 20 },
        followTarget: { id: "anchor", frame: { cx: 8, baseY: 6, width: 4 } },
      };
      const config = dualSlotConfig({
        eyeTrackingStates: ["idle"],
        rendering: {
          objectChannelFiles: ["first.svg", "static.svg"],
          discreteSampling: { "first.svg": 24, "static.svg": 24 },
        },
      });
      config.accessorySlots.mouth.attachments.files = {
        "first.svg": follow,
        "static.svg": { staticFrame: { cx: 50, baseY: 40, width: 20 } },
      };
      const h = createRendererHarness({ initialObjectData: "", themeConfig: config, isMac: true });
      const slot = h.api.accessorySlots.mouth;
      function commit(file, state, pending) {
        const next = pending || (h.api.swapToFile(file, state), h.api.pendingNext);
        next.contentWindow.CSSAnimation = FakeCSSAnimation;
        const attached = attachFakeSvgDocument(next, { animations: [] });
        attached.elements.set("anchor", { getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }) });
        next.listeners.get("load")();
      }
      commit("first.svg", "idle", h.api.pendingNext);
      attachFakeSvgDocument(h.mouthAccessory, { withSmil: true });
      h.accessory.onload();
      h.mouthAccessory.onload();
      assert.strictEqual(typeof slot.smilTick, "function");
      assert.strictEqual(slot.smilTimer, null, "follow frames drive the clock");
      commit("static.svg", "working");
      assert.strictEqual(typeof slot.smilTick, "function", "the clock keeps running");
      assert.notStrictEqual(slot.smilTimer, null, "a static pose gets its own clock");
      commit("first.svg", "idle");
      assert.strictEqual(slot.smilTimer, null, "follow frames drive the clock again");
    });

    it("hands the shared smoke clock over between a sampled typing pose and eye tracking", () => {
      const follow = {
        staticFrame: { cx: 50, baseY: 40, width: 20 },
        followTarget: { id: "anchor", frame: { cx: 8, baseY: 6, width: 4 } },
      };
      const config = dualSlotConfig({
        eyeTrackingStates: ["idle"],
        rendering: {
          objectChannelFiles: ["first.svg", "typing.svg"],
          discreteSampling: { "first.svg": 24, "typing.svg": 24 },
        },
      });
      config.accessorySlots.mouth.attachments.files = { "first.svg": follow, "typing.svg": follow };
      const h = createRendererHarness({ initialObjectData: "", themeConfig: config, isMac: true });
      const slot = h.api.accessorySlots.mouth;

      function commit(file, state, pending) {
        const next = pending || (h.api.swapToFile(file, state), h.api.pendingNext);
        next.contentWindow.CSSAnimation = FakeCSSAnimation;
        const animation = new FakeCSSAnimation();
        const attached = attachFakeSvgDocument(next, { animations: [animation] });
        attached.elements.set("anchor", { getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }) });
        next.listeners.get("load")();
        return { animation };
      }
      function fire(slotName) {
        const target = h.api.accessorySlots[slotName];
        const frame = target.raf || target.followTimer;
        assert.ok(frame, `${slotName} keeps one follow driver scheduled`);
        frame.cleared = true;
        frame.callback(h.context.performance.now());
      }
      function assertOneClock() {
        const slots = Object.values(h.api.accessorySlots);
        assert.strictEqual(h.activeTimers().filter((timer) => timer.interval).length, 0,
          "the shared SMIL clock never also runs its own interval");
        assert.strictEqual(slot.smilTimer, null);
        assert.strictEqual(slot.smilTick, clock, "the clock is not restarted across swaps");
        const frames = slots.filter((entry) => entry.raf && !entry.raf.cleared).length;
        const waits = slots.filter((entry) => entry.followTimer && !entry.followTimer.cleared).length;
        assert.strictEqual(frames + waits, 1, "exactly one follow driver is scheduled");
      }

      // Swap while waiting on a grid point, and also with a frame pending.
      commit("first.svg", "idle", h.api.pendingNext);
      const { root } = attachFakeSvgDocument(h.mouthAccessory, { withSmil: true });
      h.accessory.onload();
      h.mouthAccessory.onload();
      const clock = slot.smilTick;
      assert.strictEqual(typeof clock, "function");
      const unpauseCalls = root.unpauseCalls;
      assertOneClock();
      h.advanceTime(10);
      fire("mouth");
      const idleWait = slot.followTimer;
      assert.ok(idleWait && !slot.raf);
      assertOneClock();

      const typing = commit("typing.svg", "working");
      assert.ok(idleWait.cleared);
      assertOneClock();
      assert.ok(slot.raf && !slot.followTimer);
      h.advanceTime(10);
      typing.animation.currentTime = 10;
      fire("mouth");
      const typingWait = slot.followTimer;
      assert.ok(typingWait && !slot.raf);
      assert.deepStrictEqual(root.setTimeCalls, []);

      commit("first.svg", "idle");
      assert.ok(typingWait.cleared);
      assertOneClock();
      h.advanceTime(64);
      fire("mouth");
      assert.deepStrictEqual(root.setTimeCalls, [1 / 12]);
      const pending = slot.followTimer;
      assert.ok(pending && !slot.raf);
      h.electronHandlers.onEyeMove(1, 1);
      assert.ok(pending.cleared);
      assertOneClock();
      h.advanceTime(40);
      fire("mouth");
      assert.deepStrictEqual(root.setTimeCalls, [1 / 12]);
      h.electronHandlers.onEyeMove(2, 2);
      const cursorFrame = slot.raf;
      assert.ok(cursorFrame && !slot.followTimer);
      const typingAgain = commit("typing.svg", "working");
      assert.ok(cursorFrame.cleared);
      assertOneClock();
      h.advanceTime(100);
      typingAgain.animation.currentTime = 100;
      fire("mouth");
      assert.ok(slot.followTimer && !slot.raf);
      assert.deepStrictEqual(root.setTimeCalls, [1 / 12, 2 / 12]);
      assert.strictEqual(root.unpauseCalls, unpauseCalls);
      assertOneClock();
    });

    it("sleeps between sampled idle poses until a cursor update needs a frame", () => {
      const h = followingSmoke({ sampled: true, hat: true });
      const head = h.api.accessorySlots.head;
      function fireHat() {
        assert.ok(head.raf && !head.raf.cleared);
        head.raf.cleared = true;
        head.raf.callback(h.context.performance.now());
      }
      h.frame(10);
      fireHat();
      const waits = [head.followTimer, h.slot.followTimer];
      assert.ok(waits.every(t => t && !t.cleared));
      assert.strictEqual(waits[0].ms, waits[1].ms);
      assert.strictEqual(h.activeTimers().filter(t => t.raf || t.interval).length, 0);
      h.api.applyEyeMove(1, 1);
      h.api.applyEyeMove(2, 2);
      assert.ok(waits.every(t => t.cleared));
      assert.strictEqual(h.activeTimers().filter(t => t.raf).length, 2);
      h.frame(15);
      fireHat();
      assert.strictEqual(h.activeTimers().filter(t => t.raf || t.interval).length, 0);
      const mouthWait = h.slot.followTimer;
      h.api.clearAccessoryRuntime("mouth", { clearAsset: true });
      assert.ok(mouthWait.cleared);
      assert.ok(head.followTimer && !head.followTimer.cleared);
      assert.strictEqual(h.slot.smilTick, null);
    });

    it("schedules one follow frame on eye input then sleeps until the next sample", () => {
      const h = followingSmoke({ sampled: true, withEyes: true });
      assert.ok(h.api.eyeTarget);
      h.frame(120);
      for (let n = 0; n < 15; n++) {
        const idle = h.slot.followTimer;
        assert.ok(idle && !idle.cleared && !h.slot.raf);
        h.electronHandlers.onEyeMove(1, 1);
        h.electronHandlers.onEyeMove(2, 1);
        assert.ok(idle.cleared && h.slot.raf);
        assert.strictEqual(h.activeTimers().filter(t => t.raf).length, 1);
        h.frame(1000 / 120);
        assert.strictEqual(h.api.eyeTarget.getAttribute("transform"), "translate(2, 1)");
        assert.ok(h.slot.followTimer && !h.slot.raf);
        assert.strictEqual(h.activeTimers().filter(t => t.raf || t.interval).length, 0);
      }
    });

    it("uses the frame timestamp even when executing late across a smoke step", () => {
      const h = followingSmoke();
      const start = h.context.performance.now();
      h.context.document.timeline = { currentTime: start + 80 };
      h.frame(95);
      assert.deepStrictEqual(h.root.setTimeCalls, []);
      h.context.document.timeline.currentTime = start + 100;
      h.frame(14);
      assert.deepStrictEqual(h.root.setTimeCalls, [1 / 12]);
    });

    it("advances smoke by exact grid steps from follow frames", () => {
      const h = followingSmoke();
      h.frame(30);
      h.frame(55);
      h.frame(20);
      h.frame(60);
      h.frame(40);
      h.frame(1000);
      assert.deepStrictEqual(h.root.setTimeCalls, [1 / 12, 2 / 12, 14 / 12]);
    });

    it("keeps continuous SMIL time on the independent timer", () => {
      const h = followingSmoke({ rate: 8 });
      tick(h, 150);
      assert.deepStrictEqual(h.root.setTimeCalls, [0.15]);
    });

    it("never moves the SMIL clock backwards when switching drivers", () => {
      const h = followingSmoke();
      h.frame(250);
      assert.deepStrictEqual(h.root.setTimeCalls, [0.25]);
      h.elements.delete("anchor");
      h.frame(50);
      tick(h, 40);
      assert.strictEqual(h.root.setTimeCalls.length, 2);
      assert.ok(Math.abs(h.root.setTimeCalls.at(-1) - 0.34) < 1e-8);
      h.elements.set("anchor", h.anchor);
      h.api.refreshAccessoryLayout("mouth");
      assert.strictEqual(h.slot.smilTimer, null);
      h.frame(5);
      assert.strictEqual(h.root.setTimeCalls.length, 2,
        "a timer step is not rewound to the grid by the next follow frame");
      h.frame(75);
      assert.deepStrictEqual(h.root.setTimeCalls, [0.25, 0.34, 5 / 12]);
      h.elements.delete("anchor");
      h.frame(10);
      tick(h, 15);
      assert.ok(Math.abs(h.root.setTimeCalls.at(-1) - 0.445) < 1e-8);
      h.elements.set("anchor", h.anchor);
      h.api.refreshAccessoryLayout("mouth");
      h.frame(5);
      assert.strictEqual(h.root.setTimeCalls.length, 4);
      assert.ok(h.root.setTimeCalls.every((time, index) => (
        index === 0 || time > h.root.setTimeCalls[index - 1]
      )));
    });

    it("retains the independent clock below 24 Hz, including 12 and 20 Hz", () => {
      for (const rate of [12, 20, 23, 24, 30]) {
        const h = followingSmoke({ rate, sampled: true });
        assert.strictEqual(h.slot.smilTimer != null, rate < 24);
        h.frame(10);
        assert.ok(h.slot.followTimer && !h.slot.raf);
      }
    });

    function checkUntargetedEyeMove(isMac) {
      const h = followingSmoke({ sampled: true, hat: true, eyes: false, isMac });
      const head = h.api.accessorySlots.head;
      function fire(timer) {
        assert.ok(timer && !timer.cleared);
        timer.cleared = true;
        timer.callback(h.context.performance.now());
      }
      for (let i = 1; i <= 24; i++) {
        h.advanceTime(1000 / 24);
        fire(head.raf);
        fire(h.slot.raf);
        assert.strictEqual(h.slot.smilTimer, null);
        assert.strictEqual(h.activeTimers().filter(t => t.interval || t.raf).length, 0);
        const timers = [head.followTimer, h.slot.followTimer];
        h.electronHandlers.onEyeMove(0.1, 0.2);
        assert.strictEqual(head.followTimer, timers[0]);
        assert.strictEqual(h.slot.followTimer, timers[1]);
        for (const timer of timers) fire(timer);
      }
      h.frame(1);
      assert.strictEqual(h.root.setTimeCalls.length, 12);
      const queued = h.slot.followTimer;
      h.electronHandlers.onPetHiddenChange(true);
      assert.ok(queued.cleared);
      assert.strictEqual(h.slot.smilTick, null);
      assert.strictEqual(h.activeTimers().filter(t => t.interval || t.raf).length, 0);
    }

    for (const isMac of [true, false]) {
      it(`lets sampled poses without eye tracking sleep between shared head and mouth frames (isMac=${isMac})`, () => {
        checkUntargetedEyeMove(isMac);
      });
    }

    it("keeps one timer for slow themes and a missing follow target", () => {
      for (const isMac of [true, false]) {
        const h = followingSmoke({ rate: 8, isMac });
        h.frame(100);
        assert.deepStrictEqual(h.root.setTimeCalls, []);
        tick(h, 150);
        assert.deepStrictEqual(h.root.setTimeCalls, [0.25]);
      }
      const h = followingSmoke();
      h.frame(250);
      h.elements.delete("anchor");
      h.frame(100);
      assert.strictEqual(h.slot.followKey, null);
      tick(h, 150);
      const timer = h.slot.smilTimer;
      h.elements.set("anchor", h.anchor);
      h.api.refreshAccessoryLayout("mouth");
      assert.ok(timer.cleared);
      assert.strictEqual(h.slot.smilTimer, null);
      h.frame(250);
      assert.deepStrictEqual(h.root.setTimeCalls, [0.25, 0.5, 0.75]);
    });

    it("retires the shared clock on hide, low power, failure and unload", () => {
      for (const lowPower of [true, false]) {
        const h = followingSmoke();
        const pause = lowPower ? h.api.setLowPowerSvgPaused : h.electronHandlers.onPetHiddenChange;
        h.frame(250);
        const old = h.slot.smilTick;
        pause(true);
        assert.strictEqual(h.slot.smilTick, null);
        assert.strictEqual(h.slot.smilTimer, null);
        tick(h, 60000);
        pause(false);
        old();
        h.frame(250);
        assert.deepStrictEqual(h.root.setTimeCalls, [0.25, 0.5]);
        if (lowPower) {
          h.root.setCurrentTime = () => { throw new Error("retired document"); };
          h.frame(100);
        } else {
          h.windowListeners.get("beforeunload")();
        }
        assert.strictEqual(h.slot.smilTick, null);
        assert.strictEqual(h.slot.smilTimer, null);
      }
    });

    it("holds SMIL paused and advances one 12 Hz clock from a single-precision anchor", () => {
      const harness = smokeHarness({ time: 2 ** 22 });
      assert.strictEqual(harness.root.paused, true);
      assert.strictEqual(harness.slot.documentPaused, false);
      assert.strictEqual(harness.activeTimers().filter((timer) => timer.interval).length, 1);
      assert.strictEqual(harness.slot.smilTimer.ms, 1000 / 12);
      const anchor = harness.root.getCurrentTime();
      for (let i = 1; i <= 12; i++) {
        tick(harness, 1000 / 12);
        assert.ok(Math.abs(harness.root.setTimeCalls.at(-1) - (anchor + i / 12)) < 1e-8);
      }
      assert.strictEqual(harness.root.getCurrentTime(), Math.fround(anchor + 1));
      tick(harness, 355);
      assert.ok(Math.abs(harness.root.setTimeCalls.at(-1) - (anchor + 1.355)) < 1e-8, "late callbacks use elapsed wall time");
    });

    it("leaves documents without SMIL on the existing pause and unpause path", () => {
      const harness = smokeHarness({ withSmil: false });
      assert.strictEqual(harness.slot.smilTimer, null);
      assert.strictEqual(harness.activeTimers().some((timer) => timer.interval), false);
      assert.strictEqual(harness.root.pauseCalls, 1);
      assert.strictEqual(harness.root.unpauseCalls, 1);
      harness.api.setAccessorySvgLowPowerPaused("mouth", true);
      assert.strictEqual(harness.root.pauseCalls, 2);
      harness.api.setAccessorySvgLowPowerPaused("mouth", false);
      assert.strictEqual(harness.root.unpauseCalls, 2);
      assert.strictEqual(harness.slot.smilTimer, null);
    });

    it("stops while hidden or in low power and resumes from the stopped time without catching up", () => {
      for (const lowPower of [false, true]) {
        const harness = smokeHarness({ time: 3 });
        tick(harness, 250);
        const stopped = harness.root.getCurrentTime();
        const timer = harness.slot.smilTimer;
        if (lowPower) harness.api.setLowPowerSvgPaused(true);
        else harness.electronHandlers.onPetHiddenChange(true);
        assert.strictEqual(timer.cleared, true);
        assert.strictEqual(harness.slot.smilTimer, null);
        assert.strictEqual(harness.root.paused, true);
        tick(harness, 120000);
        assert.strictEqual(harness.root.getCurrentTime(), stopped);
        if (lowPower) harness.api.setLowPowerSvgPaused(false);
        else harness.electronHandlers.onPetHiddenChange(false);
        assert.strictEqual(harness.root.getCurrentTime(), stopped);
        assert.strictEqual(harness.root.paused, true);
        assert.strictEqual(harness.slot.documentPaused, false);
        tick(harness, 500);
        assert.strictEqual(harness.root.setTimeCalls.at(-1), stopped + 0.5);
        assert.strictEqual(harness.activeTimers().filter((entry) => entry.interval).length, 1);
      }
    });

    it("never starts a clock for a slot declared hidden by the theme", () => {
      const harness = smokeHarness({ hidden: true });
      assert.strictEqual(harness.slot.smilTimer, null);
      assert.strictEqual(harness.root.paused, true);
      harness.api.refreshAccessoryLayout("mouth");
      harness.api.setLowPowerSvgPaused(true);
      harness.api.setLowPowerSvgPaused(false);
      assert.strictEqual(harness.slot.smilTimer, null);
      assert.strictEqual(harness.activeTimers().some((timer) => timer.interval), false);
      assert.strictEqual(harness.root.unpauseCalls, 0);
    });

    it("keeps the same clock through repeated layouts and following cancellation", () => {
      const harness = smokeHarness();
      const timer = harness.slot.smilTimer;
      const pauses = harness.root.pauseCalls;
      harness.api.refreshAccessoryLayout("mouth");
      harness.api.refreshAccessoryLayout("mouth");
      harness.api.cancelAccessoryFollow("mouth");
      assert.strictEqual(harness.slot.smilTimer, timer);
      assert.strictEqual(timer.cleared, false);
      assert.strictEqual(harness.root.pauseCalls, pauses);
      assert.strictEqual(harness.activeTimers().filter((entry) => entry.interval).length, 1);
      tick(harness, 500);
      assert.strictEqual(harness.root.setTimeCalls.at(-1), 0.5);
    });

    it("replaces the old document clock on the same object with only the new clock", () => {
      for (const withSmil of [true, false]) {
        const harness = smokeHarness();
        tick(harness, 200);
        const timer = harness.slot.smilTimer;
        const oldCalls = harness.root.setTimeCalls.length;
        const fresh = attachFakeSvgDocument(harness.mouthAccessory, { withSmil });
        fresh.root.smilTime = 8;
        harness.api.refreshAccessoryLayout("mouth");
        assert.strictEqual(timer.cleared, true);
        assert.strictEqual(harness.activeTimers().filter((entry) => entry.interval).length, withSmil ? 1 : 0);
        tick(harness, 500);
        assert.strictEqual(harness.root.setTimeCalls.length, oldCalls);
        if (withSmil) assert.strictEqual(fresh.root.setTimeCalls.at(-1), 8.5);
      }
    });

    it("stops the clock when the nested document disappears or cannot be read", () => {
      for (const throws of [false, true]) {
        const harness = smokeHarness();
        const timer = harness.slot.smilTimer;
        if (throws) Object.defineProperty(harness.mouthAccessory, "contentDocument", { get() { throw new Error("unavailable"); } });
        else harness.mouthAccessory.contentDocument = null;
        assert.strictEqual(harness.api.setAccessorySvgLowPowerPaused("mouth", false), false);
        assert.strictEqual(timer.cleared, true);
        assert.strictEqual(harness.slot.smilTimer, null);
      }
    });

    it("stops a clock whose nested timeline throws", () => {
      const harness = smokeHarness();
      const timer = harness.slot.smilTimer;
      harness.root.setCurrentTime = () => { throw new Error("retired document"); };
      assert.doesNotThrow(() => tick(harness, 100));
      assert.strictEqual(timer.cleared, true);
      assert.strictEqual(harness.slot.smilTimer, null);
    });

    it("leaves a retained mouth document paused with no clock after clearing resources", () => {
      const harness = smokeHarness();
      tick(harness, 250);
      const unpauses = harness.root.unpauseCalls;
      const timer = harness.slot.smilTimer;
      const stopped = harness.root.getCurrentTime();
      harness.api.clearAccessoryRuntime("mouth", { clearAsset: true });
      assert.strictEqual(harness.mouthAccessory.data, "");
      assert.strictEqual(harness.mouthAccessory.contentDocument, harness.svgDoc, "the fake object retains its document");
      assert.strictEqual(timer.cleared, true);
      assert.strictEqual(harness.slot.smilTimer, null);
      assert.strictEqual(harness.root.unpauseCalls, unpauses);
      assert.strictEqual(harness.root.paused, true);
      assert.ok(harness.svgDoc.getElementById("clawd-low-power-pause-svg"));
      tick(harness, 1000);
      assert.strictEqual(harness.root.getCurrentTime(), stopped);
    });

    it("restarts the SMIL clock when rewearing the same retained mouth document", () => {
      const harness = smokeHarness({ time: 4 });
      tick(harness, 250);
      const stopped = harness.root.getCurrentTime();
      const oldClock = harness.slot.smilTimer;
      const config = dualSlotConfig();
      const payloads = {
        head: config.accessorySlots.head.payload,
        mouth: { id: "none" },
      };
      harness.electronHandlers.onPetAccessorySlotsChange({
        themeId: "clawd", accessoryGeneration: 6, payloads,
      });
      assert.strictEqual(harness.mouthAccessory.data, "");
      assert.strictEqual(harness.mouthAccessory.contentDocument, harness.svgDoc);
      assert.strictEqual(harness.root.paused, true);
      assert.strictEqual(oldClock.cleared, true);
      assert.strictEqual(harness.slot.smilTimer, null);
      tick(harness, 1000);
      assert.strictEqual(harness.root.getCurrentTime(), stopped);

      harness.electronHandlers.onPetAccessorySlotsChange({
        themeId: "clawd", accessoryGeneration: 7,
        payloads: { ...payloads, mouth: config.accessorySlots.mouth.payload },
      });
      assert.strictEqual(harness.mouthAccessory.data, "../assets/accessories/cigarette.svg");
      assert.strictEqual(harness.slot.assetReady, false);
      harness.mouthAccessory.onload();
      assert.strictEqual(harness.mouthAccessory.contentDocument, harness.svgDoc);
      assert.strictEqual(harness.root.paused, true);
      assert.ok(harness.slot.smilTimer);
      assert.notStrictEqual(harness.slot.smilTimer, oldClock);
      assert.strictEqual(harness.activeTimers().filter((timer) => timer.interval).length, 1);
      tick(harness, 500);
      assert.strictEqual(harness.root.setTimeCalls.at(-1), stopped + 0.5);
      assert.strictEqual(harness.root.getCurrentTime(), stopped + 0.5);
    });

    it("clears both slots' follow frames, follow timers and SMIL clocks before unloading", () => {
      // At 24 Hz the follow frames drive the SMIL clock; at 8 Hz it has its own timer.
      for (const [phase, rate] of [["frame", 24], ["timer", 24], ["frame", 8], ["timer", 8]]) {
        const config = dualSlotConfig();
        config.rendering = {
          objectChannelFiles: ["first.svg"],
          discreteSampling: { "first.svg": rate },
        };
        for (const slotName of ["head", "mouth"]) {
          config.accessorySlots[slotName].attachments.files["first.svg"] = {
            staticFrame: { cx: 50, baseY: 40, width: 20 },
            followTarget: { id: "anchor", frame: { cx: 8, baseY: 6, width: 4 } },
          };
        }
        const harness = createRendererHarness({ initialObjectData: "", themeConfig: config });
        const pet = harness.api.pendingNext;
        pet.contentWindow.CSSAnimation = FakeCSSAnimation;
        const petSvg = attachFakeSvgDocument(pet, { animations: [new FakeCSSAnimation()] });
        petSvg.elements.set("anchor", {
          getCTM: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 }),
        });
        const mouthSvg = attachFakeSvgDocument(harness.mouthAccessory, { withSmil: true });
        pet.listeners.get("load")();
        harness.accessory.onload();
        harness.mouthAccessory.onload();
        if (phase === "timer") {
          assert.strictEqual(drainActiveTimers(harness, (timer) => timer.raf, 2), 2);
        }
        const slots = Object.values(harness.api.accessorySlots);
        for (const slot of slots) {
          assert.ok(phase === "frame" ? slot.raf : slot.followTimer);
          assert.strictEqual(phase === "frame" ? slot.followTimer : slot.raf, null);
        }
        assert.strictEqual(typeof harness.api.accessorySlots.mouth.smilTick, "function");
        assert.strictEqual(harness.api.accessorySlots.mouth.smilTimer != null, rate < 24);
        const queued = slots.flatMap((slot) => [slot.raf, slot.followTimer, slot.smilTimer]).filter(Boolean);

        harness.windowListeners.get("beforeunload")();

        for (const slot of slots) {
          assert.strictEqual(slot.raf, null);
          assert.strictEqual(slot.followTimer, null);
          assert.strictEqual(slot.smilTimer, null);
          assert.strictEqual(slot.smilTick, null);
        }
        assert.ok(queued.every((timer) => timer.cleared));
        assert.strictEqual(drainActiveTimers(harness, (timer) => queued.includes(timer)), 0);
        assert.strictEqual(harness.activeTimers().some((timer) => timer.raf || timer.interval), false);
        assert.strictEqual(mouthSvg.root.paused, true);
      }
    });
  });

  describe("hidden pet accessories", () => {
    let harness;
    let config;
    let petSvg;
    let mouthSvg;
    let matrix;
    let ctmCalls;

    beforeEach(() => {
      config = dualSlotConfig();
      matrix = { a: 2, b: 0, c: 0, d: 2, e: 10, f: 12 };
      ctmCalls = { head: 0, mouth: 0 };
      for (const slotName of ["head", "mouth"]) {
        const descriptor = {
          staticFrame: { cx: 50, baseY: 40, width: 20 },
          followTarget: {
            id: `${slotName}-anchor`,
            frame: { cx: 8, baseY: 6, width: 4 },
          },
        };
        config.accessorySlots[slotName].attachments.files = {
          "first.svg": descriptor,
          "working.svg": descriptor,
          "hidden.svg": { visibility: "hidden" },
        };
      }
      harness = createRendererHarness({ initialObjectData: "", themeConfig: config });
      petSvg = attachFakeSvgDocument(harness.api.pendingNext);
      for (const slotName of ["head", "mouth"]) {
        petSvg.elements.set(`${slotName}-anchor`, {
          getCTM() {
            ctmCalls[slotName]++;
            return { ...matrix };
          },
        });
      }
      harness.api.pendingNext.listeners.get("load")();
      harness.accessory.onload();
      mouthSvg = attachFakeSvgDocument(harness.mouthAccessory);
      harness.mouthAccessory.onload();
      harness.api.setCurrentState("idle");
    });

    it("cancels both follow frames and pauses the mouth document when hidden", (t) => {
      const requestFrame = t.mock.method(harness.context, "requestAnimationFrame");
      const frames = Object.values(harness.api.accessorySlots).map((slot) => slot.raf);
      assert.ok(frames.every(Boolean));
      const pausesBefore = mouthSvg.root.pauseCalls;
      const callsBefore = { ...ctmCalls };

      harness.electronHandlers.onPetHiddenChange(true);

      assert.strictEqual(harness.context.document.hidden, false);
      for (const slotName of ["head", "mouth"]) {
        assert.strictEqual(harness.api.accessorySlots[slotName].raf, null);
      }
      assert.ok(frames.every((frame) => frame.cleared));
      assert.strictEqual(mouthSvg.root.pauseCalls, pausesBefore + 1);
      assert.ok(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"));
      drainActiveTimers(harness, (timer) => timer.ms === 16, 5);
      assert.deepStrictEqual(ctmCalls, callsBefore);
      assert.strictEqual(requestFrame.mock.callCount(), 0);
      assert.ok(Object.values(harness.api.accessorySlots).every((slot) => slot.raf === null));
      assert.strictEqual(harness.electronCalls.some((call) => call.name === "setLowPowerIdlePaused"), false);
    });

    it("lays out a new state and file once while hidden without resuming accessories", () => {
      harness.electronHandlers.onPetHiddenChange(true);
      const callsBefore = { ...ctmCalls };
      const unpausesBefore = mouthSvg.root.unpauseCalls;
      const positionsBefore = Object.values(harness.api.accessorySlots).map((slot) => slot.lastLayout.matrix.e);
      matrix.e += 19;

      harness.api.swapToFile("working.svg", "working", true);
      const next = harness.api.pendingNext;
      next.contentDocument = petSvg.svgDoc;
      next.listeners.get("load")();

      assert.strictEqual(harness.api.currentDisplayedSvg, "working.svg");
      assert.strictEqual(harness.api.currentDisplayedState, "working");
      for (const [index, slotName] of ["head", "mouth"].entries()) {
        const slot = harness.api.accessorySlots[slotName];
        assert.strictEqual(ctmCalls[slotName], callsBefore[slotName] + 1);
        assert.strictEqual(slot.lastLayout.matrix.e, positionsBefore[index] + 19);
        assert.strictEqual(slot.raf, null);
      }
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, true);
      assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore);
    });

    it("removes the hidden class and refreshes the current pose before resuming in the same task", () => {
      harness.electronHandlers.onPetHiddenChange(true);
      const callsBefore = { ...ctmCalls };
      const positionsBefore = Object.values(harness.api.accessorySlots).map((slot) => slot.lastLayout.matrix.e);
      const unpausesBefore = mouthSvg.root.unpauseCalls;
      const hiddenDuringLayout = [];
      for (const slotName of ["head", "mouth"]) {
        const target = petSvg.elements.get(`${slotName}-anchor`);
        const getCTM = target.getCTM;
        target.getCTM = () => {
          hiddenDuringLayout.push(harness.context.document.documentElement.classList.contains("pet-hidden"));
          return getCTM();
        };
      }
      matrix.e += 23;

      harness.electronHandlers.onPetHiddenChange(false);

      assert.deepStrictEqual(hiddenDuringLayout, [false, false]);
      assert.strictEqual(harness.context.document.documentElement.classList.contains("pet-hidden"), false);
      for (const [index, slotName] of ["head", "mouth"].entries()) {
        const slot = harness.api.accessorySlots[slotName];
        assert.strictEqual(ctmCalls[slotName], callsBefore[slotName] + 1);
        assert.strictEqual(slot.lastLayout.matrix.e, positionsBefore[index] + 23);
        assert.ok(slot.raf && !slot.raf.cleared);
      }
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, false);
      assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore + 1);
      assert.strictEqual(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"), null);
    });

    it("refreshes on show during low-power pause and resumes only after low-power recovery", () => {
      harness.electronHandlers.onPetHiddenChange(true);
      harness.api.setLowPowerIdleMode(true);
      harness.api.setLowPowerSvgPaused(true);
      const callsBefore = { ...ctmCalls };
      const unpausesBefore = mouthSvg.root.unpauseCalls;
      const headPosition = harness.api.accessorySlots.head.lastLayout.matrix.e;
      matrix.e += 29;

      harness.electronHandlers.onPetHiddenChange(false);

      assert.strictEqual(harness.context.document.documentElement.classList.contains("pet-hidden"), false);
      assert.strictEqual(harness.api.accessorySlots.head.lastLayout.matrix.e, headPosition + 29);
      for (const slotName of ["head", "mouth"]) {
        assert.strictEqual(ctmCalls[slotName], callsBefore[slotName] + 1);
        assert.strictEqual(harness.api.accessorySlots[slotName].raf, null);
      }
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, true);
      assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore);

      harness.api.setLowPowerSvgPaused(false);

      assert.ok(Object.values(harness.api.accessorySlots).every((slot) => slot.raf && !slot.raf.cleared));
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, false);
      assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore + 1);
    });

    it("keeps accessories paused when low-power recovers while the page is hidden", () => {
      harness.api.setLowPowerIdleMode(true);
      harness.api.setLowPowerSvgPaused(true);
      harness.electronHandlers.onPetHiddenChange(true);
      const unpausesBefore = mouthSvg.root.unpauseCalls;

      harness.api.setLowPowerSvgPaused(false);

      assert.strictEqual(harness.api.lowPowerSvgPaused, false);
      assert.ok(Object.values(harness.api.accessorySlots).every((slot) => slot.raf === null));
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, true);
      assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore);
      assert.ok(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"));

      harness.electronHandlers.onPetHiddenChange(false);

      assert.ok(Object.values(harness.api.accessorySlots).every((slot) => slot.raf && !slot.raf.cleared));
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, false);
      assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore + 1);
    });

    it("pauses an accessory loaded while hidden before computing its first layout", () => {
      harness.electronHandlers.onPetHiddenChange(true);
      harness.electronHandlers.onPetAccessorySlotsChange({
        themeId: "clawd",
        accessoryGeneration: 6,
        payloads: {
          head: config.accessorySlots.head.payload,
          mouth: { ...config.accessorySlots.mouth.payload, assetFile: "cigarette-new.svg" },
        },
      });
      mouthSvg = attachFakeSvgDocument(harness.mouthAccessory);
      const pausesDuringLayout = [];
      const target = petSvg.elements.get("mouth-anchor");
      const getCTM = target.getCTM;
      target.getCTM = () => {
        pausesDuringLayout.push(mouthSvg.root.pauseCalls);
        return getCTM();
      };

      harness.mouthAccessory.onload();

      assert.deepStrictEqual(pausesDuringLayout, [1]);
      assert.strictEqual(mouthSvg.root.pauseCalls, 1);
      assert.strictEqual(mouthSvg.root.unpauseCalls, 0);
      assert.ok(Object.values(harness.api.accessorySlots).every((slot) => slot.raf === null));
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, true);

      harness.electronHandlers.onPetHiddenChange(false);

      assert.strictEqual(mouthSvg.root.unpauseCalls, 1);
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, false);
      assert.ok(Object.values(harness.api.accessorySlots).every((slot) => slot.raf && !slot.raf.cleared));
    });

    it("ignores duplicate hidden notifications including the initial false replay", (t) => {
      const syncPause = t.mock.method(harness.context, "syncAccessorySvgLowPowerPaused");
      let previousHidden = false;
      for (const hidden of [false, true, true, false, false]) {
        const callsBefore = { ...ctmCalls };
        const syncsBefore = syncPause.mock.callCount();
        const pausesBefore = mouthSvg.root.pauseCalls;
        const unpausesBefore = mouthSvg.root.unpauseCalls;
        const framesBefore = Object.values(harness.api.accessorySlots).map((slot) => slot.raf);

        harness.electronHandlers.onPetHiddenChange(hidden);

        if (hidden === previousHidden) {
          assert.deepStrictEqual(ctmCalls, callsBefore);
          assert.strictEqual(syncPause.mock.callCount(), syncsBefore);
          assert.strictEqual(mouthSvg.root.pauseCalls, pausesBefore);
          assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore);
          assert.deepStrictEqual(Object.values(harness.api.accessorySlots).map((slot) => slot.raf), framesBefore);
        }
        previousHidden = hidden;
      }
    });

    it("does not restart accessories on resize or visibility restore while hidden", (t) => {
      const requestFrame = t.mock.method(harness.context, "requestAnimationFrame");
      harness.electronHandlers.onPetHiddenChange(true);
      const unpausesBefore = mouthSvg.root.unpauseCalls;
      for (const refresh of [
        () => harness.windowListeners.get("resize")({ type: "resize" }),
        () => {
          harness.context.document.hidden = true;
          harness.documentListeners.get("visibilitychange")();
          harness.context.document.hidden = false;
          harness.documentListeners.get("visibilitychange")();
        },
      ]) {
        const callsBefore = { ...ctmCalls };
        matrix.f += 7;
        refresh();
        for (const slotName of ["head", "mouth"]) {
          assert.strictEqual(ctmCalls[slotName], callsBefore[slotName] + 1);
          assert.strictEqual(harness.api.accessorySlots[slotName].raf, null);
        }
        assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, true);
        assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore);
      }
      assert.strictEqual(requestFrame.mock.callCount(), 0);
    });

    it("keeps a theme-hidden slot paused when the page is shown", () => {
      harness.electronHandlers.onPetHiddenChange(true);
      harness.api.swapToFile("hidden.svg", "working", true);
      const next = harness.api.pendingNext;
      next.contentDocument = petSvg.svgDoc;
      next.listeners.get("load")();
      const unpausesBefore = mouthSvg.root.unpauseCalls;

      harness.electronHandlers.onPetHiddenChange(false);

      for (const slotName of ["head", "mouth"]) {
        const slot = harness.api.accessorySlots[slotName];
        assert.strictEqual(slot.element.style.display, "none");
        assert.strictEqual(slot.element.style.visibility, "hidden");
        assert.strictEqual(slot.lastLayout, null);
        assert.strictEqual(slot.raf, null);
      }
      assert.strictEqual(harness.api.accessorySlots.mouth.documentPaused, true);
      assert.strictEqual(mouthSvg.root.unpauseCalls, unpausesBefore);
      assert.ok(mouthSvg.svgDoc.getElementById("clawd-low-power-pause-svg"));
    });
  });

  it("keeps sibling objects outside tint and pet-media swap cleanup", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: accessoryConfig(),
    });
    harness.api.pendingNext.listeners.get("load")();
    harness.accessory.onload();
    const siblingObject = harness.context.document.createElement("object");
    siblingObject.className = "decorative-object";
    harness.accessoryLayer.appendChild(siblingObject);

    harness.electronHandlers.onPetTintChange({
      id: "mono",
      filter: "grayscale(1) brightness(1.05)",
    });
    assert.strictEqual(siblingObject.style.filter, undefined);

    harness.api.swapToFile("next.svg", "working", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(siblingObject.isConnected, true);
    assert.strictEqual(harness.accessory.isConnected, true);
  });

  it("rejects paths, unbounded geometry, and malformed none payloads", () => {
    const harness = createRendererHarness();
    const normalize = harness.api.normalizeAccessoryPayload;

    assert.strictEqual(normalize({ id: "hat", assetFile: "../hat.svg", aspect: 1, widthScale: 1, offsetY: 0 }).id, "none");
    assert.strictEqual(normalize({ id: "hat", assetFile: "hat.svg", aspect: Infinity, widthScale: 1, offsetY: 0 }).id, "none");
    assert.strictEqual(normalize({ id: "hat", assetFile: "hat.svg", aspect: 1, widthScale: 99, offsetY: 0 }).id, "none");
    assert.strictEqual(normalize({ id: "none", assetFile: "hat.svg", aspect: 1, widthScale: 1, offsetY: 0 }).id, "none");
  });

  it("keeps the structural stages full-size and uses independent transform properties", () => {
    const html = readNormalized(path.join(__dirname, "..", "src", "index.html"));
    const css = readNormalized(path.join(__dirname, "..", "src", "styles.css"));
    const renderer = readNormalized(RENDERER);
    const preload = readNormalized(PRELOAD);

    assert.ok(html.indexOf('id="pet-media-layer"') < html.indexOf('id="pet-accessory-layer"'));
    assert.ok(html.indexOf('id="pet-accessory-layer"') < html.indexOf('id="pet-mouth-accessory-layer"'));
    assert.ok(html.includes('<div id="pet-effect-stage">'));
    assert.ok(html.includes('<div id="pet-particle-layer"></div>'));
    assert.ok(html.indexOf('src="pet-accessory-layout.js"') < html.indexOf('src="renderer.js"'));
    for (const dependency of [
      "pet-accessory-mirror.js",
      "pet-accessory-descriptor.js",
      "pet-visual-swap-policy.js",
    ]) {
      const dependencyIndex = html.indexOf(`src="${dependency}"`);
      assert.notStrictEqual(dependencyIndex, -1, `${dependency} must be loaded by index.html`);
      assert.ok(dependencyIndex < html.indexOf('src="renderer.js"'), `${dependency} must load before renderer.js`);
    }
    assert.match(
      css,
      /#pet-effect-stage,\s*#pet-particle-layer\s*\{[^}]*pointer-events: none;[^}]*transform: none;[^}]*translate: none;[^}]*scale: none;[^}]*rotate: none;[^}]*\}/
    );
    assert.ok(css.includes("#pet-container.mini-left #pet-facing-stage"));
    assert.ok(css.includes("scale: -1 1;"));
    assert.ok(css.includes("#pet-container.roam-walk #pet-motion-stage"));
    assert.ok(css.includes("translate: 3px 0;"));
    assert.ok(renderer.includes('mediaLayer.querySelectorAll("object.clawd-object, img.clawd-img")'));
    assert.ok(renderer.includes("const activeFlip = shouldApplyMiniAssetFlip(state);"));
    assert.ok(renderer.includes('assetDirectionStage.style.scale = activeFlip ? "-1 1" : "none";'));
    assert.ok(preload.includes(
      'onPetAccessoryChange: (cb) => ipcRenderer.on("pet-accessory-change", (_, payload) => cb(payload))'
    ));
    assert.ok(preload.includes(
      'onPetAccessorySlotsChange: (cb) => ipcRenderer.on("pet-accessory-slots-change", (_, snapshot) => cb(snapshot))'
    ));
  });
});

describe("renderer Cloudling pointer bridge", () => {
  it("bridges only selected Cloudling pointer states through the exporter API", () => {
    const source = fs.readFileSync(RENDERER, "utf8");
    const preload = fs.readFileSync(PRELOAD, "utf8");

    assert.ok(source.includes('const CLOUDLING_POINTER_BRIDGE_STATES = new Set(["idle", "mini-idle", "mini-peek"]);'));
    assert.ok(source.includes('typeof svgWindow.__cloudlingSetPointer === "function"'));
    assert.ok(source.includes('svgWindow.__cloudlingSetPointer(payload);'));
    assert.ok(source.includes('window.electronAPI.onCloudlingPointer((payload) => {'));
    assert.ok(preload.includes('onCloudlingPointer: (callback) => ipcRenderer.on("cloudling-pointer", (_, payload) => callback(payload))'));
  });
});

describe("renderer sound preload and warmup", () => {
  it("preloads sound files without playing a primer", () => {
    const harness = createRendererHarness();
    const preload = harness.electronHandlers.onPreloadSounds;

    assert.strictEqual(typeof preload, "function");
    preload({ urls: ["file:///complete.mp3"] });

    assert.strictEqual(harness.audioInstances.length, 1);
    assert.strictEqual(harness.audioInstances[0].url, "file:///complete.mp3");
    assert.strictEqual(harness.audioInstances[0].loadCalls, 1);
    assert.strictEqual(harness.audioInstances[0].playCalls, 0);
  });

  it("does not reload a cached sound object on playback", () => {
    const harness = createRendererHarness();
    const preload = harness.electronHandlers.onPreloadSounds;
    const playSound = harness.electronHandlers.onPlaySound;

    preload({ urls: ["file:///complete.mp3"] });
    const cached = harness.audioInstances[0];
    playSound({ url: "file:///complete.mp3", volume: 1 });

    assert.strictEqual(cached.loadCalls, 1);
    assert.strictEqual(harness.audioInstances.length, 2);
    assert.strictEqual(harness.audioInstances[1].url, "file:///complete.mp3");
    assert.strictEqual(harness.audioInstances[1].playCalls, 1);
  });
});

describe("renderer initial frame idle visual", () => {
  it("rests on the user-selected idle visual when the theme config carries one", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: {
        idleFollowSvg: "clawd-idle-follow.svg",
        idleDefaultVisual: "clawd-idle-reading.svg",
      },
    });
    assert.strictEqual(harness.api.pendingSvgFile, "clawd-idle-reading.svg");
  });

  it("falls back to the follow sprite when no visual is selected", () => {
    const harness = createRendererHarness({
      initialObjectData: "",
      themeConfig: {
        idleFollowSvg: "clawd-idle-follow.svg",
        idleDefaultVisual: null,
      },
    });
    assert.strictEqual(harness.api.pendingSvgFile, "clawd-idle-follow.svg");
  });
});

describe("renderer file-aware idle eye tracking", () => {
  function restOnIdleVisual(harness, file, { withEyes } = {}) {
    harness.electronHandlers.onStateChange("idle", file);
    const next = harness.api.pendingNext;
    assert.ok(next, `state change to ${file} should start a swap`);
    attachFakeSvgDocument(next, { withEyes: !!withEyes });
    next.listeners.get("load")();
    return next;
  }

  it("attaches eye tracking when idle rests on the follow sprite", () => {
    const harness = createRendererHarness({
      themeConfig: { idleFollowSvg: "clawd-idle-follow.svg" },
    });
    restOnIdleVisual(harness, "clawd-idle-follow.svg", { withEyes: true });

    assert.ok(harness.api.eyeTarget, "follow sprite must keep eye tracking");
  });

  it("never attaches eye tracking to a non-follow idle visual, even one with eye targets", () => {
    const harness = createRendererHarness({
      themeConfig: { idleFollowSvg: "clawd-idle-follow.svg" },
    });
    restOnIdleVisual(harness, "clawd-idle-reading.svg", { withEyes: true });
    drainActiveTimers(harness, (timer) => timer.ms === 16 && !timer.cleared);

    assert.strictEqual(harness.api.eyeTarget, null);
  });

  it("does not reattach stale eye tracking on eye move for a non-follow idle visual", () => {
    const harness = createRendererHarness({
      themeConfig: { idleFollowSvg: "clawd-idle-follow.svg" },
    });
    const nonFollowObject = restOnIdleVisual(
      harness,
      "clawd-idle-reading.svg",
      { withEyes: true }
    );

    // Simulate tracking left behind by an older renderer or a theme reload,
    // then replace the object's document so onEyeMove sees a stale target.
    harness.api.attachEyeTracking(nonFollowObject);
    assert.ok(harness.api.eyeTarget);
    const replacementSvg = attachFakeSvgDocument(nonFollowObject, { withEyes: true });

    harness.electronHandlers.onEyeMove(2, -1);

    assert.strictEqual(harness.api.eyeTarget, null);
    assert.equal(replacementSvg.elements.get("eyes-js").getAttribute("transform"), "");
    assert.equal(
      drainActiveTimers(harness, (timer) => timer.ms === 16 && !timer.cleared),
      0,
      "non-follow idle must not schedule an eye-target reattach retry"
    );
  });

  it("detaches stale eye tracking when the same non-follow idle visual is re-entered", () => {
    const harness = createRendererHarness({
      themeConfig: { idleFollowSvg: "clawd-idle-follow.svg" },
    });
    const nonFollowObject = restOnIdleVisual(
      harness,
      "clawd-idle-reading.svg",
      { withEyes: true }
    );
    harness.api.attachEyeTracking(nonFollowObject);
    assert.ok(harness.api.eyeTarget);

    harness.electronHandlers.onStateChange("idle", "clawd-idle-reading.svg");

    assert.strictEqual(harness.api.clawdEl, nonFollowObject);
    assert.strictEqual(harness.api.pendingNext, null, "same-file re-entry must not swap media");
    assert.strictEqual(harness.api.eyeTarget, null);
  });

  it("still attaches eye tracking for mini-idle regardless of the idle choice", () => {
    const harness = createRendererHarness({
      themeConfig: { idleFollowSvg: "clawd-idle-follow.svg" },
    });
    harness.electronHandlers.onStateChange("mini-idle", "clawd-mini.svg");
    const next = harness.api.pendingNext;
    assert.ok(next);
    attachFakeSvgDocument(next, { withEyes: true });
    next.listeners.get("load")();

    assert.ok(harness.api.eyeTarget, "mini-idle eye tracking is not file-gated");
  });

  it("skips the wake eye-object reload and reports resumed on a non-follow resting visual", () => {
    const harness = createRendererHarness({
      themeConfig: { idleFollowSvg: "clawd-idle-follow.svg" },
    });
    restOnIdleVisual(harness, "clawd-idle-reading.svg");
    harness.api.setLowPowerIdleMode(true);

    harness.electronHandlers.onSystemWake({ id: "wake-nonfollow-1", trigger: "resume", attempt: 0 });

    assert.strictEqual(harness.api.pendingNext, null, "no eye-object reload should start");
    const report = harness.electronCalls.find((call) => call.name === "reportSystemWakeStatus");
    assert.ok(report, "wake must report immediately instead of waiting for eye targets");
    assert.equal(report.args[0].id, "wake-nonfollow-1");
    assert.equal(report.args[0].result, "resumed");
    assert.equal(report.args[0].eyeTrackingReady, true);
  });
});

describe("renderer glyph flip compensation", () => {
  it("cancels a stale opposite-channel load when the displayed file already matches again", () => {
    const harness = createRendererHarness({
      themeConfig: {
        eyeTracking: { states: ["idle"] },
        idleFollowSvg: "shared.svg",
      },
    });

    harness.electronHandlers.onStateChange("idle", "shared.svg");
    const displayedObject = harness.api.pendingNext;
    assert.strictEqual(displayedObject.tagName, "OBJECT");
    attachFakeSvgDocument(displayedObject, { withEyes: true });
    displayedObject.listeners.get("load")();

    harness.electronHandlers.onStateChange("roam", "shared.svg");
    const staleImage = harness.api.pendingNext;
    assert.strictEqual(staleImage.tagName, "IMG");

    harness.electronHandlers.onStateChange("idle", "shared.svg");

    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.api.clawdEl, displayedObject);
    assert.strictEqual(harness.api.currentDisplayedState, "idle");
    staleImage.listeners.get("load")();
    assert.strictEqual(harness.api.clawdEl, displayedObject);
    assert.strictEqual(harness.api.currentDisplayedState, "idle");
  });

  it("retargets a pending same-file swap to the latest state before commit", () => {
    const harness = createRendererHarness({
      themeConfig: {
        hasRoamVisual: true,
        roamFlipAssets: true,
        miniFlipAssets: false,
      },
    });

    harness.electronHandlers.onRoamHeading(true);
    harness.electronHandlers.onStateChange("roam", "shared-crabwalk.svg");
    const pending = harness.api.pendingNext;
    assert.ok(pending);

    harness.electronHandlers.onMiniModeChange(true, "right", { preEntry: true });
    harness.electronHandlers.onStateChange("mini-crabwalk", "shared-crabwalk.svg");

    assert.strictEqual(
      harness.api.pendingNext,
      pending,
      "the loaded asset should stay deduplicated while its commit state is retargeted"
    );
    pending.listeners.get("load")();

    assert.strictEqual(harness.api.currentDisplayedState, "mini-crabwalk");
    assert.strictEqual(
      harness.assetDirectionStage.style.scale,
      "none",
      "miniFlipAssets=false must clear the leftward roam mirror at commit"
    );
  });

  it("retargets a pending same-file object swap to the latest state before commit", () => {
    const harness = createRendererHarness({
      themeConfig: {
        hasRoamVisual: true,
        roamFlipAssets: true,
        miniFlipAssets: false,
        rendering: {
          svgChannel: "object",
        },
      },
    });

    harness.electronHandlers.onRoamHeading(true);
    harness.electronHandlers.onStateChange("roam", "shared-crabwalk.svg");
    const pending = harness.api.pendingNext;
    assert.ok(pending);
    assert.strictEqual(pending.tagName, "OBJECT");

    harness.electronHandlers.onMiniModeChange(true, "right", { preEntry: true });
    harness.electronHandlers.onStateChange("mini-crabwalk", "shared-crabwalk.svg");

    assert.strictEqual(harness.api.pendingNext, pending);
    pending.listeners.get("load")();

    assert.strictEqual(harness.api.currentDisplayedState, "mini-crabwalk");
    assert.strictEqual(harness.assetDirectionStage.style.scale, "none");
  });

  it("preserves each fading media element's stamped direction when the shared stage flips", () => {
    const harness = createRendererHarness({
      themeConfig: {
        hasRoamVisual: true,
        transitions: {
          "roam.svg": { out: 500 },
        },
      },
    });

    harness.electronHandlers.onRoamHeading(true);
    harness.api.swapToFile("roam.svg", "roam", false);
    const roam = harness.api.pendingNext;
    roam.offsetLeft = 37;
    roam.listeners.get("load")();
    assert.strictEqual(harness.assetDirectionStage.style.scale, "-1 1");
    assert.strictEqual(roam.style.scale, "none");

    harness.api.swapToFile("working.svg", "working", false);
    const working = harness.api.pendingNext;
    working.listeners.get("load")();

    assert.strictEqual(harness.assetDirectionStage.style.scale, "none");
    assert.strictEqual(working.style.scale, "none");
    assert.strictEqual(roam.isConnected, true, "old media should still be fading");
    assert.strictEqual(roam.style.opacity, "0");
    assert.strictEqual(roam.style.scale, "-1 1");
    assert.strictEqual(roam.style.transformOrigin, "73px 50%");
  });

  it("preload forwards the accessory facing to main as a plain boolean", () => {
    // The renderer harness stubs electronAPI with a Proxy, so it cannot prove
    // this boundary — only the real preload can.
    const harness = loadPreloadWithElectron();
    try {
      harness.electronAPI.reportAccessoryMirror(true);
      harness.electronAPI.reportAccessoryMirror(0);
      assert.deepStrictEqual(
        harness.sentToMain
          .filter((sent) => sent.channel === "accessory-mirror")
          .map((sent) => sent.args[0]),
        [true, false]
      );
    } finally {
      harness.restore();
    }
  });

  it("updates idle orientation and accessory facing when the same resting file crosses sides", () => {
    const harness = createRendererHarness({ themeConfig: { rightSideMirrorFiles: ["bubble.svg"] } });
    harness.electronHandlers.onPetScreenSide(false);
    harness.electronHandlers.onStateChange("idle", "bubble.svg");
    harness.api.pendingNext.listeners.get("load")();
    const displayed = harness.api.clawdEl;
    harness.electronHandlers.onPetScreenSide(true);
    harness.electronHandlers.onStateChange("idle", "bubble.svg");
    assert.strictEqual(harness.api.pendingNext, null);
    assert.strictEqual(harness.api.clawdEl, displayed);
    assert.strictEqual(harness.assetDirectionStage.style.scale, "-1 1");
    const report = () => harness.electronCalls.filter((call) => call.name === "reportAccessoryMirror").at(-1).args[0];
    assert.strictEqual(report(), true);
    harness.electronHandlers.onPetScreenSide(false);
    assert.strictEqual(harness.assetDirectionStage.style.scale, "none");
    assert.strictEqual(report(), false);
  });

  it("keeps idle glyph variants mirrored when side arrives during an image load", () => {
    const harness = createRendererHarness({
      themeConfig: { rightSideMirrorFiles: ["bubble.svg", "bubble-left.svg"] },
    });
    harness.electronHandlers.onStateChange("idle", "bubble-left.svg");
    const pending = harness.api.pendingNext;
    harness.electronHandlers.onPetScreenSide(true);
    pending.listeners.get("load")();
    assert.strictEqual(harness.api.currentDisplayedSvg, "bubble-left.svg");
    assert.strictEqual(harness.assetDirectionStage.style.scale, "-1 1");
    harness.electronHandlers.onStateChange("idle", "current.svg");
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.assetDirectionStage.style.scale, "none");
  });

  it("tells main which way the accessory ended up facing", () => {
    // Main sizes the native hit window from this. Without the report it keeps
    // its startup default of "upright" forever and the hat is drawn on one
    // side while it stays draggable on the other.
    const harness = createRendererHarness({ themeConfig: { hasRoamVisual: true } });
    const reported = () => harness.electronCalls
      .filter((call) => call.name === "reportAccessoryMirror")
      .map((call) => call.args[0]);

    harness.electronHandlers.onRoamHeading(true);
    harness.api.swapToFile("roam.svg", "roam", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.assetDirectionStage.style.scale, "-1 1");
    assert.strictEqual(reported().at(-1), true, "a left-heading walk mirrors the accessory");

    harness.electronHandlers.onRoamHeading(false);
    assert.strictEqual(harness.assetDirectionStage.style.scale, "none");
    assert.strictEqual(reported().at(-1), false, "reversing the walk reports the change");

    // Edge-triggered: redundant recomputes must not spam main.
    const before = reported().length;
    harness.electronHandlers.onRoamHeading(false);
    assert.strictEqual(reported().length, before, "an unchanged facing must not re-report");
  });

  it("reports the two mirror stages composed, not just one of them", () => {
    const harness = createRendererHarness({ themeConfig: { miniFlipAssets: true } });
    const lastReported = () => {
      const calls = harness.electronCalls.filter((call) => call.name === "reportAccessoryMirror");
      return calls.length ? calls[calls.length - 1].args[0] : null;
    };

    // Edge-left flips the facing stage while a non-mini visual is on screen.
    harness.electronHandlers.onMiniModeChange(true, "left", {});
    assert.strictEqual(lastReported(), true, "mini-left alone mirrors the accessory");

    // A mini visual adds the asset-direction flip; the two cancel out.
    harness.api.swapToFile("mini-idle.svg", "mini-idle", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(lastReported(), false, "both stages flipped means upright again");
  });

  it("flips reverse-drawn mini crabwalk assets during pre-entry without entering mini layout", () => {
    const harness = createRendererHarness({ themeConfig: { miniFlipAssets: true } });

    // Pre-entry: the walk-in starts before mini mode is really on, and the
    // walk-in visual has to face the right way for the whole walk.
    harness.electronHandlers.onMiniModeChange(true, "right", { preEntry: true });
    harness.api.swapToFile("crabwalk.svg", "mini-crabwalk", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.assetDirectionStage.style.scale, "-1 1");

    // Other mini visuals keep their orientation until the mini swap happens.
    harness.api.swapToFile("mini-idle.svg", "mini-idle", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.assetDirectionStage.style.scale, "none");

    // Once mini mode is actually active they all flip.
    harness.electronHandlers.onMiniModeChange(true, "right", {});
    harness.api.swapToFile("mini-peek.svg", "mini-peek", false);
    harness.api.pendingNext.listeners.get("load")();
    assert.strictEqual(harness.assetDirectionStage.style.scale, "-1 1");
  });

  it("notifies object-channel SVGs when mini-left glyph compensation changes", () => {
    const source = fs.readFileSync(RENDERER, "utf8");

    assert.ok(source.includes("typeof svgWindow.__clawdSetGlyphFlipCompensation === \"function\""));
    assert.ok(source.includes("svgWindow.__clawdSetGlyphFlipCompensation(true);"));
    assert.ok(source.includes("svgWindow.__clawdSetGlyphFlipCompensation(false);"));
  });
});

// Issue #690 Phase 2 item 3: renderer applies a composite-only signed X
// translate to the existing #pet-container for the Linux outer-edge viewport
// offset. §6.5 of docs/plans/plan-issue-690-gnome-mini-edge-snap.md: the
// harness here is node:vm + a hand-written DOM stub with no real layout
// engine, so these tests can only prove translate is written to the right
// element/layer and that the handler is composite-only — the actual visual
// direction under the mini-left mirror needs the real-machine QA in §7.
describe("renderer viewport offset X (#690)", () => {
  it("writes a signed composite-only translate to #pet-container", () => {
    const harness = createRendererHarness();

    harness.electronHandlers.onViewportOffsetX(99);
    assert.strictEqual(harness.container.style.translate, "99px 0");

    harness.electronHandlers.onViewportOffsetX(-99);
    assert.strictEqual(harness.container.style.translate, "-99px 0");
  });

  it("does not touch per-asset bottom, applyObjectScaleStyle(), or refreshAccessoryLayout() (composite-only)", () => {
    const harness = createRendererHarness();
    harness.clawd.style.bottom = "calc(5% + 3px)";
    harness.accessory.style.transform = "matrix(1,0,0,1,4,5)";
    const bottomBefore = harness.clawd.style.bottom;
    const accessoryTransformBefore = harness.accessory.style.transform;

    harness.electronHandlers.onViewportOffsetX(40);

    assert.strictEqual(
      harness.clawd.style.bottom,
      bottomBefore,
      "X offset must never touch per-asset bottom — that is the Y-offset layout path (plan §4.4 point 4)"
    );
    assert.strictEqual(
      harness.accessory.style.transform,
      accessoryTransformBefore,
      "X offset must not trigger an accessory layout refresh"
    );
  });

  it("keeps the setViewportOffsetX handler source strictly composite-only", () => {
    const source = readNormalized(RENDERER);
    const match = source.match(/function setViewportOffsetX\(offsetX\) \{[\s\S]*?\n\}/);
    assert.ok(match, "setViewportOffsetX() must exist in the renderer");
    const body = match[0];

    assert.ok(!body.includes("applyObjectScaleStyle"), "must not call applyObjectScaleStyle()");
    assert.ok(!body.includes("refreshAccessoryLayout"), "must not call refreshAccessoryLayout()");
    assert.ok(!body.includes(".bottom"), "must not write any element's bottom");
    assert.ok(!body.includes(".left"), "must not write any element's left");
    assert.ok(body.includes("container.style.translate"), "must write the composite-only translate property");
  });

  it("writes the translate on #pet-container only, not on any descendant layer", () => {
    const harness = createRendererHarness();

    harness.electronHandlers.onViewportOffsetX(30);

    assert.strictEqual(harness.container.id, "pet-container");
    assert.strictEqual(harness.container.style.translate, "30px 0");
    // #pet-facing-stage (mini-left's mirror layer) and #pet-effect-stage are
    // both direct children of #pet-container in the real DOM (src/index.html)
    // and in this harness (container.appendChild(facingStage) /
    // container.appendChild(effectStage)). Neither should receive its own
    // translate from this handler — the shift must come from the parent
    // alone so descendants inherit it "for free".
    for (const child of harness.container.children) {
      assert.strictEqual(
        child.style.translate,
        undefined,
        `${child.id} must not receive its own translate from the X-offset handler`
      );
    }
  });

  it("leaves non-composite properties of media, accessory, and effect layers alone across repeated offset changes", () => {
    const harness = createRendererHarness();
    const clawdBottomBefore = harness.clawd.style.bottom;
    const accessoryDisplayBefore = harness.accessory.style.display;

    harness.electronHandlers.onViewportOffsetX(12);
    harness.electronHandlers.onViewportOffsetX(-7);
    harness.electronHandlers.onViewportOffsetX(0);

    assert.strictEqual(harness.container.style.translate, "0px 0");
    assert.strictEqual(harness.clawd.style.bottom, clawdBottomBefore);
    assert.strictEqual(harness.accessory.style.display, accessoryDisplayBefore);
  });

  it("restores the current offset through the same did-finish-load resend path as viewport-offset (Y)", () => {
    const preload = readNormalized(PRELOAD);
    const main = readNormalized(MAIN);
    const runtime = readNormalized(path.join(__dirname, "..", "src", "pet-window-runtime.js"));

    // PR #751 Codex review #12 (rework batch B-8): preload's bridge now
    // normalizes a non-finite value to 0 (see the "§6.6" behavioral test
    // below for the actual proof) — this string check just confirms the
    // bridge still exists and still forwards to cb(...) at all.
    assert.ok(preload.includes(
      'onViewportOffsetX: (cb) => ipcRenderer.on("viewport-offset-x", (_, offsetX) => cb(Number.isFinite(offsetX) ? offsetX : 0))'
    ));
    // PR #751 Codex review #11 (rework batch B-6): main.js's did-finish-load
    // used to send both offsets unconditionally via two separate
    // sendToRenderer calls; it now delegates to a single runtime method,
    // which is what actually decides whether X is worth sending at all (see
    // the behavioral test below).
    assert.ok(main.includes("petWindowRuntime.resendViewportOffsets();"));
    assert.ok(runtime.includes("getViewportOffsetX,"));
    assert.ok(runtime.includes("setViewportOffsetX,"));
    assert.ok(runtime.includes("resendViewportOffsets,"));
  });

  // PR #751 Codex review #11 (rework batch B-6, non-blocking): the old
  // version of the test above only checked that main.js's SOURCE TEXT
  // contained two particular sendToRenderer call strings — it could not
  // distinguish "always sends viewport-offset-x, even at 0" from "only sends
  // it when non-zero", because it never actually ran the function. This
  // constructs the real runtime (createPetWindowRuntime has a safe default
  // for every option, so an empty/minimal options object is enough) and
  // drives resendViewportOffsets() directly, proving the actual conditional
  // behavior: a Windows/macOS-shaped reload (offsetX always 0) never
  // receives viewport-offset-x at all, while a context with a genuine
  // non-zero X offset (Linux edge-virtualization) does.
  it("resendViewportOffsets() behaviorally sends Y unconditionally and X only when non-zero", () => {
    const createPetWindowRuntime = require(path.join(__dirname, "..", "src", "pet-window-runtime.js"));
    const sent = [];
    const runtime = createPetWindowRuntime({
      sendToRenderer: (...args) => sent.push(args),
    });

    // Windows/macOS reload shape: offsetX was never touched, stays at its
    // cold-start default of 0.
    runtime.resendViewportOffsets();
    assert.deepStrictEqual(
      sent, [["viewport-offset", 0]],
      "a reload with X at 0 must resend Y but must NOT send viewport-offset-x at all"
    );

    // Linux edge-virtualization reload shape: a genuine non-zero X offset is
    // already in effect (set directly here — legality/clamping is
    // guardOffsetXLegalDomain's concern, not setViewportOffsetX's own, so
    // this is a faithful way to put the runtime in that state without
    // reconstructing a full Mutter-clamp scenario in this renderer-focused
    // test file; see test/pet-window-runtime.test.js for that scenario).
    sent.length = 0;
    runtime.setViewportOffsetX(51);
    sent.length = 0; // isolate the resend call from setViewportOffsetX's own initial send

    runtime.resendViewportOffsets();
    assert.deepStrictEqual(
      sent,
      [["viewport-offset", 0], ["viewport-offset-x", 51]],
      "a reload with a genuine non-zero X offset must resend both"
    );
  });

  // PR #751 Codex review #12 (rework batch B-8, §6.6, non-blocking): loads
  // the REAL src/preload.js (not createRendererHarness()'s hand-written
  // electronAPI Proxy, which bypasses preload.js's real ipcRenderer.on(...)
  // wrapping entirely) and proves the bridge itself zeroes a non-finite
  // value before it ever reaches the renderer's callback — a defense-in-depth
  // layer independent of whatever the renderer side does with the value.
  it("§6.6: preload's onViewportOffset/onViewportOffsetX zero a non-finite value at the bridge boundary", () => {
    const loader = loadPreloadWithElectron();
    try {
      const receivedY = [];
      const receivedX = [];
      loader.electronAPI.onViewportOffset((offsetY) => receivedY.push(offsetY));
      loader.electronAPI.onViewportOffsetX((offsetX) => receivedX.push(offsetX));

      loader.emitFromMain("viewport-offset", NaN);
      loader.emitFromMain("viewport-offset", Infinity);
      loader.emitFromMain("viewport-offset", -Infinity);
      loader.emitFromMain("viewport-offset", undefined);
      loader.emitFromMain("viewport-offset", 20); // legal value must still pass through untouched

      loader.emitFromMain("viewport-offset-x", NaN);
      loader.emitFromMain("viewport-offset-x", Infinity);
      loader.emitFromMain("viewport-offset-x", -Infinity);
      loader.emitFromMain("viewport-offset-x", undefined);
      loader.emitFromMain("viewport-offset-x", -51); // legal negative value must still pass through untouched

      assert.deepStrictEqual(receivedY, [0, 0, 0, 0, 20], "every non-finite Y value must be zeroed; a legal value must pass through unchanged");
      assert.deepStrictEqual(receivedX, [0, 0, 0, 0, -51], "every non-finite X value must be zeroed; a legal negative value must pass through unchanged");
    } finally {
      loader.restore();
    }
  });
});

describe("renderer reaction preview lifecycle", () => {
  it("clears a pending reaction timer before the next reaction starts", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onPlayClickReaction("react-drag.apng", 5600);
    const first = harness.timers.find((timer) => timer.ms === 5600);
    harness.electronHandlers.onPlayClickReaction("react-surprise.apng", 4600);
    const second = harness.timers.find((timer) => timer.ms === 4600);

    assert.ok(first, "first reaction timer");
    assert.ok(second, "second reaction timer");
    // Without the clear, the first timer would fire mid-clip and end the
    // second reaction early — settings previews now last as long as the clip.
    assert.strictEqual(first.cleared, true);
    assert.strictEqual(second.cleared, false);
    assert.strictEqual(
      harness.electronCalls.filter((call) => call.name === "resumeFromReaction").length,
      0
    );
  });

  it("cancels a reaction preview and resumes cursor polling when settings asks", () => {
    const harness = createRendererHarness();
    harness.electronHandlers.onPlayClickReaction("react-drag.apng", 5600, { settingsPreview: true });
    const timer = harness.timers.find((entry) => entry.ms === 5600);
    harness.electronHandlers.onCancelClickReaction();

    assert.ok(timer);
    assert.strictEqual(timer.cleared, true);
    assert.strictEqual(
      harness.electronCalls.filter((call) => call.name === "resumeFromReaction").length,
      1
    );
  });
});

describe("renderer reaction pause ownership", () => {
  it("keeps the pause a drag reaction holds when a click preview is cancelled", () => {
    const harness = createRendererHarness({
      themeConfig: { dragSvgs: { left: "drag-left.svg", right: "drag-right.svg" } },
    });
    harness.electronHandlers.onStartDragReaction("right");
    assert.strictEqual(harness.api.isDragReacting, true);
    harness.electronHandlers.onPlayClickReaction("react-surprise.apng", 4600, { settingsPreview: true });
    harness.electronHandlers.onCancelClickReaction();

    // The drag is still running and still wants the cursor polling paused.
    assert.strictEqual(
      harness.electronCalls.filter((call) => call.name === "resumeFromReaction").length,
      0
    );

    harness.electronHandlers.onEndDragReaction();
    assert.strictEqual(
      harness.electronCalls.filter((call) => call.name === "resumeFromReaction").length,
      1
    );
  });
});

describe("renderer reaction preview scope", () => {
  const resumes = (harness) =>
    harness.electronCalls.filter((call) => call.name === "resumeFromReaction").length;

  it("leaves a reaction the user started alone when settings cancels its preview", () => {
    const harness = createRendererHarness();
    // No settingsPreview marker: this is a click on the pet, on the same channel.
    harness.electronHandlers.onPlayClickReaction("react-surprise.apng", 4600);
    const timer = harness.timers.find((entry) => entry.ms === 4600);
    harness.electronHandlers.onCancelClickReaction();

    assert.ok(timer);
    assert.strictEqual(timer.cleared, false);
    assert.strictEqual(harness.api.isReacting, true);
    assert.strictEqual(resumes(harness), 0);

    timer.callback();
    assert.strictEqual(resumes(harness), 1);
  });

  it("leaves the pause to a click reaction when the drag ends first", () => {
    const harness = createRendererHarness({
      themeConfig: { dragSvgs: { left: "drag-left.svg", right: "drag-right.svg" } },
    });
    harness.electronHandlers.onStartDragReaction("right");
    harness.electronHandlers.onPlayClickReaction("react-surprise.apng", 4600, { settingsPreview: true });
    harness.electronHandlers.onEndDragReaction();

    // The click reaction is still running and still wants polling paused.
    assert.strictEqual(resumes(harness), 0);

    harness.timers.find((entry) => entry.ms === 4600).callback();
    assert.strictEqual(resumes(harness), 1);
  });
});

describe("preload theme config transport", () => {
  function withProcessArgs(args, fn) {
    const original = process.argv;
    process.argv = [...original.slice(0, 2), ...args];
    try {
      return fn();
    } finally {
      process.argv = original;
    }
  }

  it("prefers the synchronous IPC config over a command-line argument", () => {
    let loader = null;
    try {
      withProcessArgs(['--theme-config={"source":"argv"}'], () => {
        loader = loadPreloadWithElectron({
          syncResponses: { "renderer-config:get-pet": { source: "ipc" } },
        });
      });
      assert.deepStrictEqual(loader.themeConfig, { source: "ipc" });
      assert.deepStrictEqual(loader.sendSyncCalls, ["renderer-config:get-pet"]);
    } finally {
      if (loader) loader.restore();
    }
  });

  it("falls back to the command-line argument when IPC returns null", () => {
    let loader = null;
    try {
      withProcessArgs(['--theme-config={"source":"argv"}'], () => {
        loader = loadPreloadWithElectron();
      });
      assert.deepStrictEqual(loader.themeConfig, { source: "argv" });
    } finally {
      if (loader) loader.restore();
    }
  });

  it("falls back to the command-line argument when sendSync is unavailable", () => {
    let loader = null;
    try {
      withProcessArgs(['--theme-config={"source":"argv"}'], () => {
        loader = loadPreloadWithElectron({ withSendSync: false });
      });
      assert.deepStrictEqual(loader.themeConfig, { source: "argv" });
    } finally {
      if (loader) loader.restore();
    }
  });

  it("returns null when neither IPC nor a command-line argument provides config", () => {
    let loader = null;
    try {
      loader = loadPreloadWithElectron();
      assert.strictEqual(loader.themeConfig, null);
      assert.deepStrictEqual(loader.sendSyncCalls, ["renderer-config:get-pet"]);
    } finally {
      if (loader) loader.restore();
    }
  });

  it("hands the hit preload its config over IPC and falls back to argv", () => {
    let loader = null;
    let fallback = null;
    try {
      withProcessArgs(['--hit-theme-config={"source":"argv"}', "--hit-platform=win32"], () => {
        loader = loadPreloadWithElectron({
          preloadPath: "../src/preload-hit",
          syncResponses: { "renderer-config:get-hit": { source: "ipc" } },
        });
        fallback = loadPreloadWithElectron({ preloadPath: "../src/preload-hit" });
      });
      assert.deepStrictEqual(loader.hitThemeConfig, { source: "ipc" });
      assert.strictEqual(loader.hitPlatform.platform, "win32");
      assert.deepStrictEqual(loader.sendSyncCalls, ["renderer-config:get-hit"]);
      assert.deepStrictEqual(fallback.hitThemeConfig, { source: "argv" });
    } finally {
      if (fallback) fallback.restore();
      if (loader) loader.restore();
    }
  });
});

describe("renderer gravity spin", () => {
  // The body box center sits 3/4 across and halfway up the visible height.
  const layout = {
    contentBox: { x: 0, y: 0, width: 128, height: 128 },
    centerX: 32,
    baselineY: 128,
    visibleHeightRatio: 0.5,
    centerXRatio: 0.5,
    baselineBottomRatio: 0.125,
  };
  const motionStageOf = (harness) => harness.context.document.getElementById("pet-motion-stage");

  it("spins #pet-motion-stage around the theme's body center and clears it when upright", () => {
    const harness = createRendererHarness({ themeConfig: { layout } });
    const stage = motionStageOf(harness);

    harness.electronHandlers.onGravityRotation(120);
    assert.strictEqual(stage.style.rotate, "120deg");
    // unit = 0.5 / 128: x = 0.5 + (64 - 32) * unit, y = 1 - 0.125 - (128 - 64) * unit.
    assert.strictEqual(stage.style.transformOrigin, "62.5% calc(62.5% - 0px)");

    harness.electronHandlers.onViewportOffset(20);
    harness.electronHandlers.onGravityRotation(-45);
    assert.strictEqual(stage.style.rotate, "-45deg");
    assert.strictEqual(stage.style.transformOrigin, "62.5% calc(62.5% - 20px)", "follows the viewport offset");

    harness.electronHandlers.onGravityRotation(0);
    assert.strictEqual(stage.style.rotate, "");
    assert.strictEqual(stage.style.transformOrigin, "");
  });

  it("keeps the pet upright under reduced motion and Do Not Disturb", () => {
    const reduced = createRendererHarness({ themeConfig: { layout } });
    reduced.context.window.matchMedia = (query) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      addEventListener() {},
    });
    reduced.electronHandlers.onGravityRotation(90);
    assert.strictEqual(motionStageOf(reduced).style.rotate, "");

    const dnd = createRendererHarness({ themeConfig: { layout } });
    dnd.electronHandlers.onDndChange(true);
    dnd.electronHandlers.onGravityRotation(90);
    assert.strictEqual(motionStageOf(dnd).style.rotate, "");
  });

  it("preload's onGravityRotation turns a non-finite angle into upright at the bridge", () => {
    const loader = loadPreloadWithElectron();
    try {
      const received = [];
      loader.electronAPI.onGravityRotation((degrees) => received.push(degrees));
      for (const value of [NaN, Infinity, undefined, "90", 37.5]) loader.emitFromMain("gravity-rotation", value);
      assert.deepStrictEqual(received, [0, 0, 0, 0, 37.5]);
    } finally {
      loader.restore();
    }
  });

  // Like Chromium, cancel() only queues the cancel event; the test fires it late.
  function stubAnimate(stage) {
    const animations = [];
    stage.animate = (keyframes, timing) => {
      const animation = { keyframes, timing, cancelled: false, cancel() { this.cancelled = true; } };
      animations.push(animation);
      return animation;
    };
    return animations;
  }

  it("a new drag ends the landing squash, so the next throw spins without it", () => {
    const harness = createRendererHarness({ themeConfig: { layout } });
    const stage = motionStageOf(harness);
    const animations = stubAnimate(stage);

    harness.electronHandlers.onGravityLanded(1);
    assert.strictEqual(animations.length, 1);
    assert.strictEqual(stage.style.transformOrigin, "50% 87.5%", "the squash pivots on the feet");

    harness.electronHandlers.onGravitySquashEnd();
    assert.strictEqual(animations[0].cancelled, true);
    assert.strictEqual(stage.style.transformOrigin, "", "pivot cleared at once");

    harness.electronHandlers.onGravityRotation(90);
    assert.strictEqual(stage.style.transformOrigin, "62.5% calc(62.5% - 0px)");

    // Caught mid-air before the old cancel event: upright, with no squash left
    // holding the spin pivot.
    harness.electronHandlers.onGravityRotation(0);
    assert.strictEqual(stage.style.rotate, "");
    assert.strictEqual(stage.style.transformOrigin, "");
    animations[0].oncancel();
    assert.strictEqual(stage.style.transformOrigin, "");

    harness.electronHandlers.onGravitySquashEnd();
    assert.strictEqual(animations.length, 1, "nothing running: no-op");
  });

  it("a squash end during a spin keeps the spin pivot, also when its cancel event comes", () => {
    const harness = createRendererHarness({ themeConfig: { layout } });
    const stage = motionStageOf(harness);
    const animations = stubAnimate(stage);

    harness.electronHandlers.onGravityLanded(1);
    harness.electronHandlers.onGravityRotation(45);
    harness.electronHandlers.onGravitySquashEnd();
    assert.strictEqual(animations[0].cancelled, true);
    assert.strictEqual(stage.style.rotate, "45deg");
    assert.strictEqual(stage.style.transformOrigin, "62.5% calc(62.5% - 0px)");
    animations[0].oncancel();
    assert.strictEqual(stage.style.transformOrigin, "62.5% calc(62.5% - 0px)");
  });

  it("preload's onGravitySquashEnd relays gravity-squash-end with no payload", () => {
    const loader = loadPreloadWithElectron();
    try {
      const received = [];
      loader.electronAPI.onGravitySquashEnd((...args) => received.push(args));
      loader.emitFromMain("gravity-squash-end", "ignored");
      assert.deepStrictEqual(received, [[]]);
    } finally {
      loader.restore();
    }
  });
});
