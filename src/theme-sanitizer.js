"use strict";

const path = require("path");

const DANGEROUS_TAGS = new Set([
  "script", "foreignobject", "iframe", "frame", "frameset", "embed", "object", "applet",
  "meta", "link", "base", "form", "input", "textarea", "button",
]);
const DANGEROUS_ATTR_RE = /^on/i;
const XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*\s*:/i;
// Also covers "//host" and "\\host": Windows opens those as a network share
// and may sign in to it with the user's account.
const ROOTED_PATH_RE = /^[\\/]/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const HREF_ATTRS = new Set(["href", "src", "action", "formaction"]);
const SVG_URL_ATTRS = new Set([
  "style",
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
]);
const ANIMATION_TAGS = new Set(["animate", "animatetransform", "animatemotion", "set"]);
const DYNAMIC_VALUE_ATTRS = ["from", "to", "by", "values"];
const DYNAMIC_JAVASCRIPT_RE = /javascript\s*:/i;

// Ways to load a file from CSS without url(). Their address can come from a
// variable or an attribute, so it cannot be checked here.
const UNCHECKED_CSS_LOAD_RE = /@import|image-set\(|(?:^|[^\w-])(?:image|src)\(/i;
// CSS closes an open bracket at the end of the text. Both patterns always match
// once they find "url(", so a crafted file cannot make them slow.
const CSS_URL_RE = /url\s*\(([^)]*)(?:\)|$)/gi;
const CSS_URL_TARGET_RE = /url\(\s*(?:"([^"]*)|'([^']*)|([^)]*))/gi;

// The sanitizer works on a decoded string and its output is written as UTF-8.
// A declaration that names another charset would make Chromium decode different
// characters from the ones checked here, so only these forms are kept as is.
const SAFE_XML_DECLARATION_RE = /^\?xml\s+version\s*=\s*(["'])1\.[01]\1(?:\s+encoding\s*=\s*(["'])utf-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?$/i;
const CANONICAL_XML_DECLARATION = '?xml version="1.0" encoding="UTF-8"?';

// Element and attribute names are written back unescaped, so only plain ASCII
// names (with an optional prefix, such as xlink:href) are accepted. XML itself
// allows more, but SVG needs no others.
const SAFE_XML_NAME_RE = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?$/;
const XML_WHITESPACE_RE = /^[ \t\r\n]*$/;

function xmlLocalName(name) {
  const qualified = typeof name === "string" ? name.toLowerCase() : "";
  const separator = qualified.lastIndexOf(":");
  return separator >= 0 ? qualified.slice(separator + 1) : qualified;
}

// Only for checking; the result is never written back. An escaped quote or
// bracket belongs to the value and does not end it, so it becomes "_".
function decodeCssEscapes(css) {
  return css.replace(
    /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\s\S]))/gi,
    (_match, hex, escaped) => {
      const codePoint = hex ? Number.parseInt(hex, 16) : 0;
      if (hex && (codePoint === 0 || codePoint > 0x10ffff)) return "\uFFFD";
      const char = hex ? String.fromCodePoint(codePoint) : escaped;
      return /["'()]/.test(char) ? "_" : char;
    }
  );
}

function getAttributeCaseInsensitive(attribs, wanted) {
  if (!attribs || typeof attribs !== "object") return undefined;
  const key = Object.keys(attribs).find((candidate) => candidate.toLowerCase() === wanted);
  return key === undefined ? undefined : attribs[key];
}

function hasUnsafeDynamicAnimation(node) {
  if (!node || !node.attribs) return false;
  const rawAnimatedAttribute = getAttributeCaseInsensitive(node.attribs, "attributename");
  const animatedAttribute = typeof rawAnimatedAttribute === "string"
    ? xmlLocalName(rawAnimatedAttribute.trim())
    : "";
  if (
    DANGEROUS_ATTR_RE.test(animatedAttribute)
    || HREF_ATTRS.has(animatedAttribute)
    || animatedAttribute === "style"
  ) return true;

  for (const key of DYNAMIC_VALUE_ATTRS) {
    const value = getAttributeCaseInsensitive(node.attribs, key);
    if (typeof value !== "string") continue;
    const decodedCss = decodeCssEscapes(value).replace(/[\t\r\n]/g, "");
    if (
      DYNAMIC_JAVASCRIPT_RE.test(value)
      || DYNAMIC_JAVASCRIPT_RE.test(decodeResourceTarget(value))
      || DYNAMIC_JAVASCRIPT_RE.test(decodedCss)
      || DYNAMIC_JAVASCRIPT_RE.test(decodeResourceTarget(decodedCss))
      || hasUnsafeCssLoad(value)
    ) return true;
  }
  return false;
}

function sanitizeSvg(svgContent) {
  const { parseDocument } = require("htmlparser2");
  const render = require("dom-serializer");

  const doc = parseDocument(svgContent, { xmlMode: true });
  const declaration = readXmlDeclaration(doc);
  keepOnlyElementsAndText(doc);
  removeXhtmlElements(doc);
  removeTopLevelText(doc);
  sanitizeNode(doc);
  return declaration + render.default(doc, { xmlMode: true });
}

// Returns the declaration to write at the start of the output, or "" when the
// source has none. htmlparser2 12 drops the closing "?" from its data.
function readXmlDeclaration(doc) {
  const first = doc.children.find((child) => child.type !== "text" || child.data.trim());
  if (!first || first.type !== "directive" || !/^\?xml(?:\s|$)/.test(first.data)) return "";
  const data = first.data.endsWith("?") ? first.data : `${first.data}?`;
  return `<${SAFE_XML_DECLARATION_RE.test(data) ? data : CANONICAL_XML_DECLARATION}>`;
}

function isElement(node) {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

// dom-serializer escapes text and attribute values, but writes comments,
// DOCTYPEs, processing instructions, CDATA and names back unchanged. Chromium
// may see different boundaries in those than htmlparser2 did, and then run
// markup that was never checked. So keep only elements and text.
function keepOnlyElementsAndText(node) {
  const insideStyle = isElement(node) && xmlLocalName(node.name) === "style";
  const kept = [];
  // Neighbouring text becomes one node, so a URL that was split by a comment is
  // still checked as a whole.
  const keepText = (data) => {
    const last = kept[kept.length - 1];
    if (last && last.type === "text") last.data += data;
    else kept.push({ type: "text", data });
  };

  for (const child of node.children) {
    if (child.type === "text") {
      keepText(child.data);
    } else if (child.type === "cdata") {
      for (const textNode of child.children) keepText(textNode.data);
    } else if (isElement(child) && !insideStyle && SAFE_XML_NAME_RE.test(child.name)) {
      for (const name of Object.keys(child.attribs)) {
        if (!SAFE_XML_NAME_RE.test(name)) delete child.attribs[name];
      }
      keepOnlyElementsAndText(child);
      kept.push(child);
    }
  }
  node.children = kept;
}

// XHTML elements have many more attributes that load a file, such as srcset,
// poster and background, and an SVG does not need them. The map holds the
// xmlns attributes in effect for the current element.
function removeXhtmlElements(node, declarations = new Map()) {
  const kept = [];
  for (const child of node.children) {
    if (!isElement(child)) {
      kept.push(child);
      continue;
    }
    const outer = [];
    for (const [name, value] of Object.entries(child.attribs)) {
      if (name !== "xmlns" && !name.startsWith("xmlns:")) continue;
      outer.push([name, declarations.get(name)]);
      declarations.set(name, value);
    }
    const separator = child.name.indexOf(":");
    const declaration = separator < 0 ? "xmlns" : `xmlns:${child.name.slice(0, separator)}`;
    if (declarations.get(declaration) !== XHTML_NAMESPACE) {
      removeXhtmlElements(child, declarations);
      kept.push(child);
    }
    for (const [name, value] of outer) declarations.set(name, value);
  }
  node.children = kept;
}

// XML allows only whitespace outside the root element. Removing a DOCTYPE with
// an internal subset can leave its tail ("]>") behind as text, which would make
// the whole document malformed.
function removeTopLevelText(doc) {
  doc.children = doc.children.filter(
    (child) => child.type !== "text" || XML_WHITESPACE_RE.test(child.data)
  );
}

function collectSafeRasterRefs(svgContent, sourceAssetsDir) {
  const out = new Map();
  let doc;
  try {
    const { parseDocument } = require("htmlparser2");
    doc = parseDocument(svgContent, { xmlMode: true });
  } catch {
    return out;
  }

  function visit(node) {
    if (!node) return;
    if (node.attribs) {
      for (const [rawKey, value] of Object.entries(node.attribs)) {
        const key = xmlLocalName(rawKey);
        if (key === "href") {
          const ref = normalizeRasterReference(value, sourceAssetsDir);
          if (ref) out.set(ref.destRel, ref);
        }
        if (key === "style" || SVG_URL_ATTRS.has(key)) {
          collectCssUrlRefs(value, out, sourceAssetsDir);
        }
      }
    }
    if ((node.type === "style" || (node.type === "tag" && (node.name || "").toLowerCase() === "style")) && node.children) {
      for (const child of node.children) {
        if (child.type === "text") collectCssUrlRefs(child.data, out, sourceAssetsDir);
      }
    }
    if (node.children) {
      for (const child of node.children) visit(child);
    }
  }

  visit(doc);
  return out;
}

function unwrapCssUrlTarget(rawValue) {
  if (typeof rawValue !== "string") return "";
  const trimmed = rawValue.trim();
  const singleQuoted = trimmed.startsWith("'") && trimmed.endsWith("'");
  const doubleQuoted = trimmed.startsWith("\"") && trimmed.endsWith("\"");
  if ((singleQuoted || doubleQuoted) && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function decodeResourceTarget(target) {
  if (typeof target !== "string" || !target) return target || "";
  try {
    return decodeURIComponent(target);
  } catch {
    // One malformed escape must not hide the others, such as %2e%2e for "..".
    return target.replace(/%([0-7][0-9a-f])/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
}

function stripUrlSuffix(value) {
  if (typeof value !== "string") return "";
  const hashIndex = value.indexOf("#");
  const queryIndex = value.indexOf("?");
  const cut = [hashIndex, queryIndex].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  return cut == null ? value : value.slice(0, cut);
}

// A theme may only refer to its own files, by relative path.
function hasUnsafeResourcePattern(target) {
  // As URL parsers do, ignore tabs, line breaks and leading control characters.
  const url = target.replace(/[\t\r\n]/g, "").replace(/^[\s\0-\x1f]+/, "");
  return URL_SCHEME_RE.test(url) || ROOTED_PATH_RE.test(url) || PATH_TRAVERSAL_RE.test(url);
}

function isUnsafeResourceTarget(rawValue) {
  const target = unwrapCssUrlTarget(rawValue);
  if (!target || target.startsWith("#")) return false;
  return hasUnsafeResourcePattern(target) || hasUnsafeResourcePattern(decodeResourceTarget(target));
}

function hasUnsafeCssLoad(css) {
  const decoded = decodeCssEscapes(css);
  if (UNCHECKED_CSS_LOAD_RE.test(decoded)) return true;
  for (const [, doubleQuoted, singleQuoted, unquoted] of decoded.matchAll(CSS_URL_TARGET_RE)) {
    const target = doubleQuoted ?? singleQuoted ?? unquoted;
    // A second "url(" means that the first one was not really a URL, for example
    // because it is inside a string, and may hide the real one.
    if (/url\(/i.test(target) || isUnsafeResourceTarget(target)) return true;
  }
  return false;
}

// Removes the plainly written unsafe references. If any other is left, such as
// one written with escapes, the whole text is dropped.
function sanitizeCss(css) {
  const cleaned = css
    .replace(/@import\b[^;]*/gi, "/* sanitized */")
    .replace(CSS_URL_RE, (match, rawTarget) => (
      isUnsafeResourceTarget(rawTarget) ? "url()" : match
    ));
  return hasUnsafeCssLoad(cleaned) ? "" : cleaned;
}

function normalizeRasterReference(rawValue, sourceAssetsDir) {
  const target = unwrapCssUrlTarget(rawValue);
  if (!target || target.startsWith("#")) return null;
  const decoded = decodeResourceTarget(target);
  if (!decoded || decoded.startsWith("#")) return null;
  if (hasUnsafeResourcePattern(target) || hasUnsafeResourcePattern(decoded)) return null;

  const withoutSuffix = stripUrlSuffix(decoded).replace(/\\/g, "/");
  if (!withoutSuffix || withoutSuffix.startsWith("#")) return null;
  const normalized = path.posix.normalize(withoutSuffix);
  if (!normalized || normalized === "." || normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized)) {
    return null;
  }

  const ext = path.posix.extname(normalized).toLowerCase();
  if (ext !== ".webp" && ext !== ".png") return null;

  const sourceAbs = path.resolve(sourceAssetsDir, ...normalized.split("/"));
  if (!isPathInsideDir(sourceAssetsDir, sourceAbs)) return null;
  const sourceKey = process.platform === "win32" ? sourceAbs.toLowerCase() : sourceAbs;
  return { destRel: normalized, sourceRel: normalized, sourceAbs, sourceKey };
}

function collectCssUrlRefs(value, out, sourceAssetsDir) {
  if (typeof value !== "string" || !value) return;
  for (const match of value.matchAll(CSS_URL_RE)) {
    const ref = normalizeRasterReference(match[1], sourceAssetsDir);
    if (ref) out.set(ref.destRel, ref);
  }
}

function isPathInsideDir(baseDir, candidatePath) {
  if (!baseDir || !candidatePath) return false;
  const base = path.resolve(baseDir);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(base, candidate);
  const firstSegment = relative.split(/[\\/]/)[0];
  return relative === "" || (!!relative && firstSegment !== ".." && !path.isAbsolute(relative));
}

function sanitizeNode(node) {
  if (!node.children) return;

  for (let i = node.children.length - 1; i >= 0; i--) {
    const child = node.children[i];

    if (child.type === "tag" || child.type === "script" || child.type === "style") {
      const tagName = xmlLocalName(child.name);
      if (DANGEROUS_TAGS.has(tagName)) {
        node.children.splice(i, 1);
        continue;
      }
      // SMIL can mutate attributes after the static markup has been sanitized.
      // Reject animations that target URL/event/style surfaces or smuggle an
      // unsafe URL through from/to/by/values; otherwise a safe initial href can
      // become executable only after the document-backed SVG starts running.
      if (ANIMATION_TAGS.has(tagName) && hasUnsafeDynamicAnimation(child)) {
        node.children.splice(i, 1);
        continue;
      }
    }

    if (child.type === "style" || (child.type === "tag" && xmlLocalName(child.name) === "style")) {
      if (child.children) {
        for (const textNode of child.children) {
          if (textNode.type === "text" && textNode.data) {
            textNode.data = sanitizeCss(textNode.data);
          }
        }
      }
    }

    if (child.attribs) {
      const keys = Object.keys(child.attribs);
      for (const key of keys) {
        const localKey = xmlLocalName(key);
        if (DANGEROUS_ATTR_RE.test(localKey)) {
          delete child.attribs[key];
          continue;
        }
        if (HREF_ATTRS.has(localKey)) {
          const val = child.attribs[key];
          if (isUnsafeResourceTarget(val)) {
            delete child.attribs[key];
            continue;
          }
        }
        if (SVG_URL_ATTRS.has(localKey)) {
          const val = child.attribs[key];
          if (localKey === "style") {
            const sanitized = sanitizeCss(val);
            if (!sanitized.trim()) delete child.attribs[key];
            else child.attribs[key] = sanitized;
          } else if (hasUnsafeCssLoad(val)) {
            delete child.attribs[key];
          }
        }
      }
    }

    sanitizeNode(child);
  }
}

module.exports = {
  sanitizeSvg,
  collectSafeRasterRefs,
};
