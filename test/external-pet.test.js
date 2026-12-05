"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { createExternalSessionApi } = require("../src/network/external-session-api");
const { createExternalApiClientStore } = require("../src/network/external-api-token-store");
const { createExternalPetChannel } = require("../src/network/external-pet-channel");
const { buildAssetBundle } = require("../src/network/external-pet-asset-worker");
const { createDisplayedVisualProjection } = require("../src/displayed-visual-projection");
const { ExternalSessionClient } = require("../src/network/external-session-client");
const { waitUntil } = require("./helpers/permission-ingress-harness");

const repo = path.resolve(__dirname, "..");
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64");
function calico() { return { ...require("../themes/calico/theme.json"), _id: "calico", _builtin: true }; }
function visual(file = "calico-working-typing.apng", generation = 1) {
  return { themeId: "calico", file, displayState: "working", logicalState: "working", source: "state", visualGeneration: generation };
}
function request(port, route, token, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method,
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...headers } }, res => {
      const chunks = []; res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", reject); req.end();
  });
}

async function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-pet-api-"));
  const store = createExternalApiClientStore({ filePath: path.join(directory, "clients.json") });
  const issued = store.create({ name: "Pet screen", scopes: options.scopes || ["state", "pet"] });
  let settings = { externalApiEnabled: true, externalApiPetEnabled: true, ...options.settings };
  let theme = calico(), current = visual(), sourceReads = 0, subscriptions = 0;
  const listeners = new Set();
  const api = createExternalSessionApi({ clientStore: store, getSettings: () => settings,
    getSessionSnapshot: () => ({ sessions: [], orderedIds: [] }), focusSession: () => false, listenPort: 0,
    getPetSource: () => { sourceReads++; return { theme, visual: current,
      resolveAssetPath: file => path.join(repo, "themes/calico/assets", file) }; },
    subscribePetSource: fn => { subscriptions++; listeners.add(fn); return () => listeners.delete(fn); },
    ...(options.limits ? { limits: options.limits } : {}),
  });
  t.after(async () => { await api.cleanup(); fs.rmSync(directory, { recursive: true, force: true }); });
  await api.reconcile(settings);
  const port = api.getStatus().port;
  return { api, store, issued, port, directory, get sourceReads() { return sourceReads; },
    get subscriptions() { return subscriptions; }, get listenerCount() { return listeners.size; },
    changeVisual(file, extras = {}) { current = { ...current, file, visualGeneration: current.visualGeneration + 1, ...extras }; for (const fn of listeners) fn(); },
    changeTheme(next) { theme = next; for (const fn of listeners) fn(); },
    async settings(next) { settings = { ...settings, ...next }; await api.reconcile(settings); },
  };
}
async function connect(t, fixture, token = fixture.issued.token) {
  const ws = new WebSocket("ws://127.0.0.1:" + fixture.port + "/api/v1/ws");
  const messages = [];
  ws.on("message", bytes => messages.push(JSON.parse(bytes.toString())));
  t.after(() => ws.terminate()); await once(ws, "open");
  ws.send(JSON.stringify({ version: 1, type: "authenticate", token }));
  await waitUntil(() => messages.some(message => message.type === "snapshot"), "snapshot missing");
  let id = 1;
  return { ws, messages, command(name, args = {}) {
    const currentId = "pet_test_" + id++;
    ws.send(JSON.stringify({ version: 1, type: "command", instanceId: messages[0].instanceId, id: currentId, name, args }));
    return waitUntil(() => messages.some(message => message.type === "command_result" && message.id === currentId), "result missing")
      .then(() => messages.find(message => message.type === "command_result" && message.id === currentId));
  }, latestPet: () => messages.filter(message => message.type === "pet" && message.status === "ready").at(-1)?.pet };
}
async function ready(client) { await waitUntil(() => client.latestPet(), "pet missing", 5000); return client.latestPet(); }

test("disabled sharing and a board-only connection do no theme reads, asset preparation or source subscriptions", async t => {
  const fixture = await setup(t, { settings: { externalApiPetEnabled: false } });
  assert.equal(fixture.sourceReads, 0); assert.equal(fixture.listenerCount, 0);
  const screen = await connect(t, fixture);
  assert.equal((await screen.command("pet.subscribe")).status, "forbidden");
  await fixture.settings({ externalApiPetEnabled: true });
  fixture.api.onSnapshot();
  for (let i = 0; i < 50; i++) fixture.changeVisual("calico-working-typing.apng");
  await request(fixture.port, "/api/v1/pet/");
  assert.equal(fixture.sourceReads, 0); assert.equal(fixture.subscriptions, 0);
  assert.deepEqual(fixture.api.getStatus().pet, { active: false, cacheBytes: 0, cacheEntries: 0, preparing: false, workerStarts: 0, bundlesBuilt: 0 });
  assert.equal(screen.messages.some(message => message.type === "pet"), false);
});

test("new pet scope is explicit and old credentials keep their grants", async t => {
  const fixture = await setup(t, { scopes: ["state", "approve"] });
  const client = await connect(t, fixture);
  assert.equal(client.messages[1].capabilities.pet, false);
  assert.equal((await client.command("pet.subscribe")).status, "forbidden");
  assert.deepEqual(fixture.store.authenticate(fixture.issued.token).client.scopes, ["state", "approve"]);
  assert.equal(fixture.api.getStatus().pet.workerStarts, 0);
});

test("screens share one prepared animation and fetch exact bytes only through authorized headers", async t => {
  const fixture = await setup(t);
  const a = await connect(t, fixture), b = await connect(t, fixture);
  assert.equal((await a.command("pet.subscribe")).status, "subscribed");
  assert.equal((await b.command("pet.subscribe")).status, "subscribed");
  const pet = await ready(a); await ready(b);
  assert.equal(fixture.subscriptions, 1); assert.equal(fixture.api.getStatus().pet.workerStarts, 1);
  assert.equal(fixture.api.getStatus().pet.preparing, false);
  assert.equal(pet.visual.state, "working");
  const route = "/api/v1/pet/assets/" + pet.visual.asset.id;
  assert.equal((await request(fixture.port, route)).status, 401);
  assert.equal((await request(fixture.port, route + "?token=" + fixture.issued.token, fixture.issued.token)).status, 404);
  const reader = fixture.store.create({ name: "Board viewer" });
  assert.equal((await request(fixture.port, route, reader.token)).status, 403);
  const fetched = await request(fixture.port, route, fixture.issued.token);
  assert.equal(fetched.status, 200); assert.equal(fetched.headers["content-type"], "image/png");
  assert.equal(fetched.headers.vary, "Authorization");
  assert.deepEqual(fetched.bytes, fs.readFileSync(path.join(repo, "themes/calico/assets/calico-working-typing.apng")));
  assert.equal(crypto.createHash("sha256").update(fetched.bytes).digest("hex"), pet.visual.asset.id);
  assert.equal((await request(fixture.port, route, fixture.issued.token, { "If-None-Match": fetched.headers.etag })).status, 304);
  assert.equal((await request(fixture.port, route, fixture.issued.token, {}, "HEAD")).bytes.length, 0);
  assert.ok(!JSON.stringify(a.messages).includes(path.join(repo, "themes")));
  const initialMessages = a.messages.filter(message => message.type === "pet").length;
  fixture.changeVisual("calico-working-typing.apng");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(a.messages.filter(message => message.type === "pet").length, initialMessages);
  assert.equal(fixture.api.getStatus().pet.workerStarts, 1);
  assert.equal(a.messages.filter(message => message.type === "update").length, 0);
  assert.equal((await a.command("pet.subscribe", { file: "/private/anything" })).status, "invalid");
});

test("device-browser preflight is bearer-only and cannot prepare or reveal an asset", async t => {
  const fixture = await setup(t);
  const response = await request(fixture.port, "/api/v1/pet/assets/" + "a".repeat(64), null,
    { Origin: "null", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" }, "OPTIONS");
  assert.equal(response.status, 204); assert.equal(response.headers["access-control-allow-origin"], "*");
  assert.equal(response.headers["access-control-allow-credentials"], undefined);
  assert.equal(fixture.sourceReads, 0); assert.equal(fixture.api.getStatus().pet.workerStarts, 0);
});

test("asset download limits do not affect the state socket or allocate another preparation job", async t => {
  const fixture = await setup(t, { limits: { maxAssetResponses: 0 } }), client = await connect(t, fixture);
  await client.command("pet.subscribe"); const pet = await ready(client);
  const route = "/api/v1/pet/assets/" + pet.visual.asset.id;
  assert.equal((await request(fixture.port, route, fixture.issued.token)).status, 429);
  assert.equal((await request(fixture.port, route, fixture.issued.token, {}, "HEAD")).status, 200);
  assert.equal(client.ws.readyState, WebSocket.OPEN); assert.equal(fixture.api.getStatus().pet.workerStarts, 1);
});

test("unsubscribe drops only that screen; the final unsubscribe drops workers, source listener and cache", async t => {
  const fixture = await setup(t), a = await connect(t, fixture), b = await connect(t, fixture);
  await a.command("pet.subscribe"); await b.command("pet.subscribe"); const pet = await ready(a); await ready(b);
  await a.command("pet.unsubscribe"); assert.equal(fixture.listenerCount, 1);
  assert.equal(fixture.api.getStatus().petSubscribers, 1);
  await b.command("pet.unsubscribe");
  assert.equal(fixture.listenerCount, 0); assert.equal(fixture.api.getStatus().pet.active, false);
  assert.equal(fixture.api.getStatus().pet.cacheBytes, 0); assert.equal(fixture.api.getStatus().pet.preparing, false);
  assert.equal((await request(fixture.port, "/api/v1/pet/assets/" + pet.visual.asset.id, fixture.issued.token)).status, 403);
});

test("client scope withdrawal and global disable stop resource access and remove the subscription", async t => {
  const fixture = await setup(t), client = await connect(t, fixture);
  await client.command("pet.subscribe"); const pet = await ready(client);
  const route = "/api/v1/pet/assets/" + pet.visual.asset.id;
  fixture.store.update({ id: fixture.issued.client.id, name: "Board only", scopes: ["state"] });
  await waitUntil(() => client.messages.some(message => message.type === "pet" && message.status === "forbidden"), "withdrawal missing");
  assert.equal(fixture.listenerCount, 0); assert.equal((await request(fixture.port, route, fixture.issued.token)).status, 403);
  assert.equal((await request(fixture.port, route, fixture.issued.token, { "If-None-Match": '"' + pet.visual.asset.id + '"' })).status, 403);
  fixture.store.update({ id: fixture.issued.client.id, name: "Pet screen", scopes: ["state", "pet"] });
  await client.command("pet.subscribe"); await ready(client);
  await fixture.settings({ externalApiPetEnabled: false });
  assert.equal(fixture.listenerCount, 0); assert.equal(fixture.api.getStatus().pet.cacheBytes, 0);
  assert.equal((await request(fixture.port, route, fixture.issued.token)).status, 403);
});

test("revoking one screen leaves the other client's subscribed animation and assets available", async t => {
  const fixture = await setup(t), a = await connect(t, fixture);
  const second = fixture.store.create({ name: "Second screen", scopes: ["state", "pet"] });
  const b = await connect(t, fixture, second.token);
  await a.command("pet.subscribe"); await b.command("pet.subscribe"); const pet = await ready(a); await ready(b);
  const closed = once(a.ws, "close"); fixture.store.revoke({ id: fixture.issued.client.id });
  assert.equal((await closed)[0], 1008);
  assert.equal(fixture.api.getStatus().petSubscribers, 1); assert.equal(fixture.listenerCount, 1);
  assert.equal((await request(fixture.port, "/api/v1/pet/assets/" + pet.visual.asset.id, second.token)).status, 200);
  const bClosed = once(b.ws, "close"); b.ws.close(); await bClosed;
  await waitUntil(() => fixture.api.getStatus().petSubscribers === 0, "closed screen retained source");
  assert.equal(fixture.listenerCount, 0); assert.equal(fixture.api.getStatus().pet.cacheBytes, 0);
});

test("theme reload invalidates the old asset immediately and changes revision without a second renderer", async t => {
  const fixture = await setup(t), client = await connect(t, fixture);
  await client.command("pet.subscribe"); const first = await ready(client);
  const nextTheme = { ...calico(), version: "updated", _appearance: "dark", _variantId: "updated" };
  fixture.changeTheme(nextTheme);
  const oldRoute = "/api/v1/pet/assets/" + first.visual.asset.id;
  assert.equal((await request(fixture.port, oldRoute, fixture.issued.token)).status, 404);
  await waitUntil(() => client.latestPet()?.theme.version === "updated", "new theme missing");
  const second = client.latestPet(); assert.notEqual(second.theme.revision, first.theme.revision);
  assert.equal(second.theme.appearance, "dark"); assert.equal(second.theme.variant, "updated");
  assert.equal(second.visual.asset.id, first.visual.asset.id);
});

test("state and explicit one-shot restarts use the existing chosen file and retain bytes in cache", async t => {
  const fixture = await setup(t), client = await connect(t, fixture);
  await client.command("pet.subscribe"); await ready(client);
  fixture.changeVisual("calico-happy.apng", { displayState: "attention", logicalState: "attention", restartAnimation: true });
  await waitUntil(() => client.latestPet()?.visual.state === "attention", "attention missing");
  const prior = client.latestPet(); const built = fixture.api.getStatus().pet.bundlesBuilt;
  fixture.changeVisual("calico-happy.apng", { restartAnimation: true });
  await waitUntil(() => client.latestPet()?.visual.generation !== prior.visual.generation, "restart missing");
  assert.equal(fixture.api.getStatus().pet.bundlesBuilt, built);
  assert.equal(client.latestPet().visual.asset.id, prior.visual.asset.id);
});

test("SVG wrappers become self-contained images with exact raster dependencies and no web privileges", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-pet-svg-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "strips")); fs.writeFileSync(path.join(directory, "strips/pixel.png"), pixel);
  const file = path.join(directory, "loop.svg");
  fs.writeFileSync(file, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" onclick="steal()"><script>bad()</script><style>@keyframes loop{to{transform:translateX(1px)}}.art{animation:loop 1s infinite;fill:url(#color)}</style><defs><linearGradient id="color"/></defs><image href="strips/pixel.png" width="1" height="1"/><image href="https://example.invalid/private.png"/><foreignObject>bad</foreignObject></svg>');
  const result = await buildAssetBundle({ file, rootDir: directory, viewBox: { x: 0, y: 0, width: 1, height: 1 } });
  const svg = result.bytes.toString();
  assert.equal(result.dependencies, 1); assert.ok(svg.includes("data:image/png;base64," + pixel.toString("base64")));
  const parsed = require("htmlparser2").parseDocument(svg, { xmlMode: true });
  const style = parsed.children[0].children.find(node => node.name === "style").children[0].data;
  assert.ok(style.includes("@keyframes loop")); assert.ok(style.includes('url("#color")'));
  for (const forbidden of ["<script", "onclick", "https://", "foreignObject", "strips/pixel.png"]) assert.ok(!svg.includes(forbidden), forbidden);
});

test("missing and symlinked raster dependencies fail closed instead of reading outside the theme", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-pet-bounds-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const assets = path.join(directory, "assets"); fs.mkdirSync(assets);
  const file = path.join(assets, "strip.svg"); fs.writeFileSync(file, '<svg><image href="outside.png"/></svg>');
  await assert.rejects(buildAssetBundle({ file, rootDir: assets }));
  fs.writeFileSync(path.join(directory, "outside.png"), pixel); fs.symlinkSync(path.join(directory, "outside.png"), path.join(assets, "outside.png"));
  await assert.rejects(buildAssetBundle({ file, rootDir: assets }), error => error.code === "ASSET_OUTSIDE_THEME");
});

test("repeated raster references are bounded before SVG data-URI expansion can allocate a large document", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-pet-inline-bound-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.copyFileSync(path.join(repo, "themes/calico/assets/calico-working-typing.apng"), path.join(directory, "strip.png"));
  const file = path.join(directory, "repeated.svg");
  fs.writeFileSync(file, "<svg>" + '<image href="strip.png"/>'.repeat(24) + "</svg>");
  await assert.rejects(buildAssetBundle({ file, rootDir: directory }), error => error.code === "ASSET_TOO_LARGE");
});

test("deactivation during asset preparation prevents stale publication and leaves no cached image", async t => {
  let listeners = new Set(), published = 0;
  const theme = calico();
  const channel = createExternalPetChannel({ getSource: () => ({ theme, visual: visual(), resolveAssetPath: f => path.join(repo, "themes/calico/assets", f) }),
    subscribeSource: fn => { listeners.add(fn); return () => listeners.delete(fn); }, onPublish: () => published++ });
  channel.activate(); channel.deactivate();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(published, 0); assert.equal(listeners.size, 0); assert.equal(channel.getStatus().cacheBytes, 0); assert.equal(channel.getStatus().preparing, false);
});

test("a failed asset is not rebuilt on identical work events and retries only on new source or subscription", async t => {
  const fixture = await setup(t), client = await connect(t, fixture);
  fixture.changeVisual("missing.apng"); await client.command("pet.subscribe");
  await waitUntil(() => client.messages.some(message => message.type === "pet" && message.status === "unavailable"), "failure missing");
  const started = fixture.api.getStatus().pet.workerStarts;
  for (let i = 0; i < 50; i++) fixture.changeVisual("missing.apng");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(fixture.api.getStatus().pet.workerStarts, started);
  fixture.changeVisual("calico-working-typing.apng"); await ready(client);
  assert.equal(fixture.api.getStatus().pet.workerStarts, started + 1);
});

test("confirmed desktop visual subscriptions do no work when absent and cannot control desktop settlement", () => {
  const projection = createDisplayedVisualProjection();
  let updates = 0; const unsubscribe = projection.subscribe(() => updates++);
  const input = { themeId: "calico", logicalState: "attention", displayState: "attention", file: "calico-happy.apng", source: "state", restartAnimation: true, deliver: () => true };
  const request = projection.request(input); assert.equal(updates, 0);
  const result = projection.settle({ themeId: request.themeId, displayState: request.displayState,
    visualGeneration: request.visualGeneration, requestedFile: request.file, actualFile: request.file, outcome: "swapped", channel: "img", verified: true });
  assert.equal(result.accepted, true); assert.equal(updates, 1); assert.equal(projection.getSnapshot().committed.restartAnimation, true);
  projection.reset({ themeId: "calico" }); assert.equal(updates, 2);
  unsubscribe(); projection.reset({}); assert.equal(updates, 2); projection.dispose();
});

test("pet revisions are independent of state sequencing in the shipped client", () => {
  const pets = [];
  const client = new ExternalSessionClient({ url: "ws://127.0.0.1:23339/api/v1/ws", token: "a".repeat(64), WebSocket,
    onPet: value => pets.push(value) });
  const envelope = { version: 1, instanceId: "fixture", seq: 0 };
  client.receive({ ...envelope, type: "ready" });
  client.receive({ ...envelope, type: "snapshot", sessions: [], harnesses: [], permissions: [], orderedIds: [] });
  client.receive({ ...envelope, type: "pet", status: "loading", pet: null, revision: 1 });
  assert.equal(client.data.seq, 0); assert.equal(pets.length, 1);
  client.receive({ ...envelope, seq: 1, type: "update", upsert: { sessions: [], harnesses: [], permissions: [] },
    removed: { sessions: [], harnesses: [], permissions: [] }, orderedIds: [], capabilities: { pet: true } });
  client.receive({ ...envelope, seq: 1, type: "pet", status: "unavailable", pet: null, revision: 2 });
  assert.equal(client.data.seq, 1); assert.equal(pets.length, 2);
  assert.throws(() => client.receive({ ...envelope, seq: 1, type: "pet", status: "ready", revision: 4 }), /Invalid pet update/);
});

test("oversized animation metadata is rejected before a browser decoder can allocate its frames", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-pet-animation-bound-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const control = Buffer.alloc(20); control.writeUInt32BE(8, 0); control.write("acTL", 4); control.writeUInt32BE(513, 8);
  const file = path.join(directory, "oversized.apng");
  fs.writeFileSync(file, Buffer.concat([pixel.subarray(0, 33), control, pixel.subarray(33)]));
  await assert.rejects(buildAssetBundle({ file, rootDir: directory }), error => error.code === "ASSET_TOO_LARGE");
});
