"use strict";

// Runs only for a requested, uncached visual. No renderer, polling, network or
// theme-directory scan: build one self-contained, sanitized image off main.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isMainThread, parentPort, workerData } = require("node:worker_threads");
const { sanitizeSvg, collectSafeRasterRefs } = require("../theme-sanitizer");

const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_SVG_BYTES = 1024 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_DEPENDENCIES = 12;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const MAX_ANIMATION_FRAMES = 512;
const MAX_DECODED_PIXELS = 32 * 1024 * 1024;
const MIME_TYPES = Object.freeze({ ".svg": "image/svg+xml", ".png": "image/png", ".apng": "image/png",
  ".webp": "image/webp", ".gif": "image/gif", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" });

function failure(code) { const error = new Error(code); error.code = code; return error; }
function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== "" && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

async function readBounded(root, file, limit) {
  const canonical = await fs.promises.realpath(file);
  if (!inside(root, canonical)) throw failure("ASSET_OUTSIDE_THEME");
  const handle = await fs.promises.open(canonical, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw failure("ASSET_UNAVAILABLE");
    if (stat.size <= 0 || stat.size > limit) throw failure("ASSET_TOO_LARGE");
    const bytes = Buffer.alloc(stat.size);
    let position = 0;
    while (position < bytes.length) {
      const result = await handle.read(bytes, position, bytes.length - position, position);
      if (!result.bytesRead) throw failure("ASSET_CHANGED");
      position += result.bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs
      || await fs.promises.realpath(file) !== canonical) throw failure("ASSET_CHANGED");
    return bytes;
  } finally { await handle.close(); }
}

function checkRaster(bytes, mime) {
  let width, height, frames = 1;
  if (mime === "image/png") {
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      || bytes.toString("ascii", 12, 16) !== "IHDR") throw failure("ASSET_FORMAT_INVALID");
    width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20);
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12) throw failure("ASSET_FORMAT_INVALID");
      if (bytes.toString("ascii", offset + 4, offset + 8) === "acTL") {
        if (length !== 8) throw failure("ASSET_FORMAT_INVALID");
        frames = bytes.readUInt32BE(offset + 8);
      }
      offset += length + 12;
    }
  } else if (mime === "image/gif") {
    if (bytes.length < 10 || !/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) throw failure("ASSET_FORMAT_INVALID");
    width = bytes.readUInt16LE(6); height = bytes.readUInt16LE(8);
    if (bytes.length < 13) throw failure("ASSET_FORMAT_INVALID");
    let offset = 13 + ((bytes[10] & 0x80) ? 3 * (1 << ((bytes[10] & 7) + 1)) : 0);
    frames = 0;
    function blocks() {
      while (offset < bytes.length) {
        const length = bytes[offset++];
        if (!length) return;
        offset += length;
      }
      throw failure("ASSET_FORMAT_INVALID");
    }
    while (offset < bytes.length) {
      const marker = bytes[offset++];
      if (marker === 0x3b) break;
      if (marker === 0x21) { offset++; blocks(); }
      else if (marker === 0x2c) {
        if (offset + 9 > bytes.length) throw failure("ASSET_FORMAT_INVALID");
        const flags = bytes[offset + 8]; offset += 9;
        if (flags & 0x80) offset += 3 * (1 << ((flags & 7) + 1));
        offset++; blocks(); frames++;
      } else throw failure("ASSET_FORMAT_INVALID");
    }
  } else if (mime === "image/webp") {
    if (bytes.length < 30 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") throw failure("ASSET_FORMAT_INVALID");
    const kind = bytes.toString("ascii", 12, 16);
    if (kind === "VP8X") { width = 1 + bytes.readUIntLE(24, 3); height = 1 + bytes.readUIntLE(27, 3); }
    else if (kind === "VP8L" && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21); width = 1 + (bits & 0x3fff); height = 1 + ((bits >>> 14) & 0x3fff);
    } else if (kind === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      width = bytes.readUInt16LE(26) & 0x3fff; height = bytes.readUInt16LE(28) & 0x3fff;
    } else throw failure("ASSET_FORMAT_INVALID");
    let animatedFrames = 0;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const length = bytes.readUInt32LE(offset + 4);
      if (length > bytes.length - offset - 8) throw failure("ASSET_FORMAT_INVALID");
      if (bytes.toString("ascii", offset, offset + 4) === "ANMF") animatedFrames++;
      offset += 8 + length + (length & 1);
    }
    if (animatedFrames) frames = animatedFrames;
  } else if (mime === "image/jpeg") {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw failure("ASSET_FORMAT_INVALID");
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xff) { offset++; continue; }
      const length = bytes.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 8) {
        height = bytes.readUInt16BE(offset + 5); width = bytes.readUInt16BE(offset + 7); break;
      }
      offset += 2 + length;
    }
  }
  if (!width || !height || width * height > MAX_IMAGE_PIXELS) throw failure("ASSET_DIMENSIONS_INVALID");
  if (!frames || frames > MAX_ANIMATION_FRAMES || frames * width * height > MAX_DECODED_PIXELS) throw failure("ASSET_TOO_LARGE");
  return { width, height, frames };
}

function normalizedReference(value) {
  let decoded;
  try { decoded = decodeURIComponent(value.trim().replace(/^(['"])(.*)\1$/, "$2")); } catch { return null; }
  if (!decoded || /[\u0000-\u001f]/.test(decoded) || decoded.startsWith("#")
    || /^[a-z][a-z0-9+.-]*:|^[\\/]/i.test(decoded) || decoded.split(/[\\/]/).includes("..")) return null;
  return path.posix.normalize(decoded.split(/[?#]/)[0].replace(/\\/g, "/"));
}

async function buildAssetBundle({ file, rootDir, viewBox }) {
  const mime = MIME_TYPES[path.extname(file).toLowerCase()];
  if (!mime) throw failure("ASSET_FORMAT_UNSUPPORTED");
  const root = await fs.promises.realpath(rootDir);
  const input = await readBounded(root, file, mime === "image/svg+xml" ? MAX_SVG_BYTES : MAX_FILE_BYTES);
  if (mime !== "image/svg+xml") return { bytes: input, mime, dimensions: checkRaster(input, mime), dependencies: 0 };

  // Apply the same sanitizer to built-in SVGs too. Desktop trusted JavaScript
  // and eye-tracking bridges must never become web-page privileges.
  const sanitized = sanitizeSvg(input.toString("utf8"));
  const refs = collectSafeRasterRefs(sanitized, rootDir);
  if (refs.size > MAX_DEPENDENCIES) throw failure("ASSET_TOO_LARGE");
  const inlined = new Map();
  let total = input.length;
  for (const [relative, ref] of refs) {
    const depMime = MIME_TYPES[path.extname(relative).toLowerCase()];
    const bytes = await readBounded(root, ref.sourceAbs, MAX_FILE_BYTES);
    total += bytes.length;
    if (total > MAX_FILE_BYTES) throw failure("ASSET_TOO_LARGE");
    checkRaster(bytes, depMime);
    inlined.set(relative, "data:" + depMime + ";base64," + bytes.toString("base64"));
  }
  const { parseDocument } = require("htmlparser2");
  const serialize = require("dom-serializer").default;
  const doc = parseDocument(sanitized, { xmlMode: true });
  // A small SVG can reference one large strip hundreds of times. Bound the
  // expansion before assigning each data URI, rather than only checking the
  // final serialized image after those copies have already consumed memory.
  let expansionBytes = Buffer.byteLength(sanitized);
  function local(name) { return String(name || "").toLowerCase().split(":").at(-1); }
  function replacement(value) {
    if (typeof value !== "string") return null;
    if (value.trim().startsWith("#")) return value;
    const next = inlined.get(normalizedReference(value)) || null;
    if (next) {
      expansionBytes += Buffer.byteLength(next);
      if (expansionBytes > MAX_BUNDLE_BYTES) throw failure("ASSET_TOO_LARGE");
    }
    return next;
  }
  function css(value) {
    return value.replace(/url\s*\(\s*([^)]*?)\s*\)/gi, (_match, target) => {
      const next = replacement(target.trim().replace(/^(['"])(.*)\1$/, "$2"));
      return next ? "url(\"" + next + "\")" : "url()";
    });
  }
  const roots = (doc.children || []).filter(node => node.type === "tag" && local(node.name) === "svg");
  if (roots.length !== 1) throw failure("ASSET_FORMAT_INVALID");
  const svg = roots[0];
  // No document declarations, processing instructions or other top-level nodes
  // in the served image. Relative references become verified inline rasters.
  function visit(node) {
    for (const [key, value] of Object.entries(node.attribs || {})) {
      const name = local(key);
      if (name === "href" || name === "src") {
        const next = replacement(value);
        if (next) node.attribs[key] = next; else delete node.attribs[key];
      } else if (typeof value === "string" && /url\s*\(/i.test(value)) node.attribs[key] = css(value);
    }
    if (local(node.name) === "style") for (const child of node.children || []) {
      if (child.type === "text") child.data = css(child.data || "");
    }
    for (const child of node.children || []) visit(child);
  }
  visit(svg);
  if (viewBox) svg.attribs.viewBox = [viewBox.x, viewBox.y, viewBox.width, viewBox.height].join(" ");
  const bytes = Buffer.from(serialize(svg, { xmlMode: true }));
  if (bytes.length > MAX_BUNDLE_BYTES) throw failure("ASSET_TOO_LARGE");
  return { bytes, mime, dimensions: null, dependencies: refs.size };
}

if (!isMainThread) {
  buildAssetBundle(workerData).then(result => {
    const bytes = Uint8Array.from(result.bytes);
    parentPort.postMessage({ ...result, id: crypto.createHash("sha256").update(result.bytes).digest("hex"), bytes }, [bytes.buffer]);
  }).catch(error => parentPort.postMessage({ error: /^ASSET_[A-Z_]+$/.test(error.code || "") ? error.code : "ASSET_UNAVAILABLE" }));
}

module.exports = { buildAssetBundle, MAX_BUNDLE_BYTES, MAX_IMAGE_PIXELS };
