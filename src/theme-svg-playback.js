"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { parseDocument } = require("htmlparser2");
const { default: render } = require("dom-serializer");

// A small set of layered poses can share PNGs yet lose individual image
// requests during rapid document swaps. Generate self-contained playback
// copies only after sanitization and raster sync. Keep the canonical cache
// unchanged: subsequent syncs rediscover their dependencies from it.
function prepareSvgPlayback(cacheDir, files, refs) {
  if (!refs.size || refs.size > 16 || !files.length || files.length > 64) return cacheDir;
  const out = path.join(cacheDir, ".playback");
  const images = new Map();
  const poses = new Map();
  let budget = 48 * 1024 * 1024;
  try {
    const base = fs.realpathSync(cacheDir);
    for (const file of files) {
      if (!/^[\w-]+\.svg$/i.test(file)) return cacheDir;
      const src = path.join(cacheDir, file);
      const stat = fs.lstatSync(src);
      if (!stat.isFile() || stat.size > 512 * 1024) return cacheDir;
      const svg = fs.readFileSync(src, "utf8");
      // Relative URLs would be rebased in a subdirectory. Only support
      // simple image references and same-document fragment URLs.
      if (/url\s*\(\s*(?!#)|<\?|\\|@import/i.test(svg)) return cacheDir;
      const doc = parseDocument(svg, { xmlMode: true });
      let bytes = stat.size;
      const nodes = [...doc.children];
      for (const node of nodes) {
        if (node.children) for (const child of node.children) nodes.push(child);
        if (!node.attribs) continue;
        for (const [key, rel] of Object.entries(node.attribs)) {
          if (!/^(?:.*:)?href$/i.test(key) || rel.startsWith("#")) continue;
          let backup = node.prev;
          while (backup?.type === "text" && !backup.data.trim()) backup = backup.prev;
          if (node.name !== "image" || !["href", "xlink:href"].includes(key)
              || backup?.name !== "g" || !/(?:^|[\s-])(?:backup|fallback)(?:\s|$)/i.test(backup.attribs.class || "")
              || !/^(?:[\w-]+\/)*[\w-]+\.png$/i.test(rel) || !refs.has(rel)) return cacheDir;
          if (!images.has(rel)) {
            const png = path.join(cacheDir, rel);
            const st = fs.lstatSync(png);
            if (!st.isFile() || st.size > 512 * 1024 || fs.realpathSync(png) !== path.join(base, rel)) return cacheDir;
            const data = fs.readFileSync(png);
            if (data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return cacheDir;
            images.set(rel, "data:image/png;base64," + data.toString("base64"));
          }
          bytes += images.get(rel).length;
          if (bytes > 4 * 1024 * 1024 || bytes > budget) return cacheDir;
          node.attribs[key] = images.get(rel);
          node.attribs["data-clawd-embedded"] = "png";
        }
      }
      if (bytes > budget) return cacheDir;
      budget -= bytes;
      poses.set(file, doc);
    }
    if (images.size !== refs.size) return cacheDir;
    fs.mkdirSync(out, { recursive: true });
    if (!fs.lstatSync(out).isDirectory()) return cacheDir;
    for (const [file, doc] of poses) {
      const target = path.join(out, file);
      const content = render(doc, { xmlMode: true });
      if (fs.existsSync(target)) {
        const stat = fs.lstatSync(target);
        if (!stat.isFile()) return cacheDir;
        if (stat.size === Buffer.byteLength(content) && fs.readFileSync(target, "utf8") === content) continue;
      }
      const tmp = target + "." + randomUUID();
      fs.writeFileSync(tmp, content, { flag: "wx" });
      try {
        fs.renameSync(tmp, target);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    return out;
  } catch {
    // Playback is optional. Missing files and read-only caches must not
    // prevent the theme from loading through its existing renderer path.
    return cacheDir;
  }
}

module.exports = { prepareSvgPlayback };
