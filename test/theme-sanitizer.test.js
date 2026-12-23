"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const {
  sanitizeSvg,
  collectSafeRasterRefs,
} = require("../src/theme-sanitizer");

test("sanitizeSvg keeps the XML declaration well formed", () => {
  const sanitized = sanitizeSvg(
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'
  );

  assert.ok(
    sanitized.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<svg'),
    sanitized
  );
});

test("sanitizeSvg keeps only a leading XML declaration among top-level directives", () => {
  const sanitized = sanitizeSvg([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?xml-stylesheet type="text/css" href="https://bad.example/theme.css"?>',
    '<?xml-foo value="should be removed"?>',
    '<?xml version="1.1"?>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
  ].join("\n"));

  assert.ok(sanitized.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), sanitized);
  assert.ok(sanitized.includes("<svg"), sanitized);
  assert.strictEqual((sanitized.match(/<\?xml/g) || []).length, 1, sanitized);
  assert.ok(!sanitized.includes("xml-stylesheet"), sanitized);
  assert.ok(!sanitized.includes("bad.example"), sanitized);
  assert.ok(!sanitized.includes("xml-foo"), sanitized);
  assert.ok(!sanitized.includes('version="1.1"'), sanitized);
});

test("sanitizeSvg removes a leading xml-stylesheet without an XML declaration", () => {
  const sanitized = sanitizeSvg([
    '<?xml-stylesheet type="text/css" href="https://bad.example/theme.css"?>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
  ].join("\n"));

  assert.ok(!sanitized.includes("xml-stylesheet"), sanitized);
  assert.ok(!sanitized.includes("bad.example"), sanitized);
  assert.ok(sanitized.includes("<svg"), sanitized);
});

test("sanitizeSvg removes a leading non-XML processing instruction", () => {
  const sanitized = sanitizeSvg([
    '<?xml-foo value="should be removed"?>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
  ].join("\n"));

  assert.ok(!sanitized.includes("xml-foo"), sanitized);
  assert.ok(sanitized.includes("<svg"), sanitized);
});

test("sanitizeSvg strips unsafe script, href, and CSS URL surfaces", () => {
  const svg = [
    "<svg xmlns=\"http://www.w3.org/2000/svg\">",
    "  <script>alert(1)</script>",
    "  <g onclick=\"steal()\" style=\"fill:url(https://bad.example/a.png);stroke:url(#allowed);filter:url(pattern.svg#filter)\">",
    "    <a href=\"javascript:alert(1)\"><rect width=\"1\" height=\"1\"/></a>",
    "    <use href=\"pattern.svg#shape\"/>",
    "    <rect fill=\"url(//bad.example/filter)\" stroke=\"url(pattern.svg#stroke)\"/>",
    "  </g>",
    "  <style>@import url(\"https://bad.example/style.css\"); .ok{background:url(nested/sheet.png)} .bad{background:url(../../secret.png)}</style>",
    "</svg>",
  ].join("");

  const sanitized = sanitizeSvg(svg);

  assert.ok(!sanitized.includes("<script"));
  assert.ok(!sanitized.includes("onclick"));
  assert.ok(!sanitized.includes("javascript:"));
  assert.ok(!sanitized.includes("https://bad.example"));
  assert.ok(!sanitized.includes("//bad.example"));
  assert.ok(!sanitized.includes("../../secret.png"));
  assert.ok(sanitized.includes("stroke:url(#allowed)"));
  assert.ok(sanitized.includes("filter:url(pattern.svg#filter)"));
  assert.ok(sanitized.includes("href=\"pattern.svg#shape\""));
  assert.ok(sanitized.includes("background:url(nested/sheet.png)"));
});

test("sanitizeSvg removes SMIL that mutates dynamic URL, event, or style surfaces", () => {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg">',
    '  <a id="target"><rect width="1" height="1"/></a>',
    '  <set href="#target" attributeName="href" to="javascript:alert(1)"/>',
    '  <animate attributeName="fill" values="#fff;url(https://bad.example/fill)"/>',
    '  <set attributeName="onload" to="steal()"/>',
    '  <animate attributeName="opacity" values="0;1" dur="1s"/>',
    '</svg>',
  ].join("");

  const sanitized = sanitizeSvg(svg);
  assert.ok(!sanitized.includes('attributeName="href"'));
  assert.ok(!sanitized.includes("bad.example"));
  assert.ok(!sanitized.includes('attributeName="onload"'));
  assert.ok(sanitized.includes('attributeName="opacity"'));
});

test("sanitizeSvg rejects namespace-prefixed SMIL and obfuscated dynamic URLs", () => {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">',
    '  <a id="target"><rect width="1" height="1"/></a>',
    '  <image x:href="https://bad.example/static.png"/>',
    '  <s:animate attributeName="href" values="#target;javascript:alert(1)"/>',
    '  <s:animate attributeName="x:href" values="#target;https://bad.example/aliased"/>',
    '  <animate attributeName="fill" values="#fff;url(h\\74tps://bad.example/escaped)"/>',
    '  <animate attributeName="fill" values="#fff;url(h\\9 ttps://bad.example/tab)"/>',
    '  <animate attributeName="fill" values="#fff;url(h\\a ttps://bad.example/newline)"/>',
    '  <animate attributeName="fill" values="#fff;url(h\\d ttps://bad.example/carriage-return)"/>',
    '  <s:set attributeName="fill" to="url(javascr\\9 ipt:alert(1))"/>',
    '  <s:animate attributeName="opacity" values="0;1" dur="1s"/>',
    '</svg>',
  ].join("");

  const sanitized = sanitizeSvg(svg);
  assert.ok(!sanitized.includes('attributeName="href"'));
  assert.ok(!sanitized.includes('attributeName="x:href"'));
  assert.ok(!sanitized.includes('x:href="https:'));
  assert.ok(!sanitized.includes("bad.example"));
  assert.ok(sanitized.includes('s:animate attributeName="opacity"'));
});

test("collectSafeRasterRefs collects only safe relative png and webp dependencies", () => {
  const sourceAssetsDir = path.join(__dirname, "fixtures", "theme-assets");
  const svg = [
    "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\">",
    "  <image href=\"spritesheet.webp?cache=1#frame\"/>",
    "  <image xlink:href=\"nested/sheet.png\"/>",
    "  <rect style=\"fill:url('icons/cursor.webp')\"/>",
    "  <style>",
    "    .ok{background:url(\"nested/other.png#v\")}",
    "    .remote{background:url(https://bad.example/remote.png)}",
    "    .encoded{background:url(%2e%2e/outside.png)}",
    "    .svg{background:url(pattern.svg)}",
    "  </style>",
    "  <image href=\"data:image/png;base64,AAAA\"/>",
    "</svg>",
  ].join("");

  const refs = collectSafeRasterRefs(svg, sourceAssetsDir);

  assert.deepStrictEqual([...refs.keys()].sort(), [
    "icons/cursor.webp",
    "nested/other.png",
    "nested/sheet.png",
    "spritesheet.webp",
  ]);
  assert.strictEqual(refs.get("spritesheet.webp").sourceAbs, path.resolve(sourceAssetsDir, "spritesheet.webp"));
  assert.strictEqual(refs.get("nested/other.png").sourceRel, "nested/other.png");
  assert.ok(!refs.has("../outside.png"));
  assert.ok(!refs.has("pattern.svg"));
});

test("sanitizeSvg never keeps an XML declaration that names another charset", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
  for (const declaration of [
    '<?xml version="1.0" encoding="ISO-2022-JP"?>',
    "<?xml version='1.0' encoding='UTF-7'?>",
    '<?xml version="1.0" encoding = "utf-16" standalone="yes"?>',
    '<?xml version="1.0" encoding="UTF-8" encoding="ISO-2022-JP"?>',
  ]) {
    assert.strictEqual(
      sanitizeSvg(`${declaration}\n${svg}`),
      `<?xml version="1.0" encoding="UTF-8"?>\n${svg}`,
      declaration
    );
  }
});

test("sanitizeSvg keeps common UTF-8 declarations unchanged", () => {
  for (const declaration of [
    '<?xml version="1.0"?>',
    "<?xml version='1.0' encoding='utf-8'?>",
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>',
  ]) {
    const svg = `${declaration}\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>`;
    assert.strictEqual(sanitizeSvg(svg), svg);
  }
});

test("sanitizeSvg removes a DOCTYPE and every declaration in its internal subset", () => {
  const sanitized = sanitizeSvg([
    '<?xml version="1.0"?>',
    '<!DOCTYPE svg [<!ATTLIST svg onload CDATA "alert(1)" ><!ENTITY junk "x><!--" >]><!-- -->',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
  ].join("\n"));

  assert.ok(!/<!(?!--)/.test(sanitized), sanitized);
  assert.ok(!sanitized.includes("onload"), sanitized);
  assert.ok(sanitized.includes("<rect/>"), sanitized);
});

test("sanitizeSvg leaves no text outside the root after removing a DOCTYPE", () => {
  assert.strictEqual(
    sanitizeSvg('<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg"><text>ok</text></svg>'),
    '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text></svg>'
  );
});

const XML_NS = 'xmlns="http://www.w3.org/2000/svg"';

// These inputs keep a <script> inside something htmlparser2 reads as one opaque
// node, while Chromium ends that node earlier and runs the script.
test("sanitizeSvg removes markup that only Chromium would see as a script", () => {
  const utf16 = (text) => [...text].map((char) => `${char}\0`).join("");
  const cases = {
    "comment after a nested processing instruction":
      `<svg ${XML_NS}><?x ?><!-- ?><script>alert(1)</script><!-- --><rect/></svg>`,
    "comment holding UTF-16 text behind a UTF-16 looking start tag":
      `<\0?\0x\0 \0?\0><!--${utf16(`?><svg ${XML_NS}><script>alert(1)</script></svg><?y `)}--></\0?\0x\0>`,
    "comment hidden by an ISO-2022-JP escape":
      `<?xml version="1.0" encoding="ISO-2022-JP"?><svg ${XML_NS}>\x1b$B;<!--a\x1b(B<script>alert(1)</script>\x1b$B-->b\x1b(B<rect/></svg>`,
  };
  for (const [name, svg] of Object.entries(cases)) {
    const sanitized = sanitizeSvg(svg);
    assert.ok(!sanitized.replace(/\0/g, "").includes("script"), `${name}: ${JSON.stringify(sanitized)}`);
    assert.ok(!/<[!?](?!xml version="1\.0" encoding="UTF-8"\?>)/.test(sanitized), `${name}: ${JSON.stringify(sanitized)}`);
  }
});

test("sanitizeSvg drops elements and attributes whose names are not plain XML names", () => {
  assert.strictEqual(
    sanitizeSvg(`<svg ${XML_NS}><g\0x><rect/></g\0x><rect a"b="1" xlink:href="#a" data-part="x"/></svg>`),
    `<svg ${XML_NS}><rect xlink:href="#a" data-part="x"/></svg>`
  );
});

test("sanitizeSvg checks CDATA and comment-split CSS like any other CSS", () => {
  const sanitized = sanitizeSvg([
    `<svg ${XML_NS}>`,
    "<style><![CDATA[.a > .b { fill: url(https://bad.example/a.svg#p); }]]></style>",
    "<style>.c { fill: url(htt<!-- -->ps://bad.example/b.svg#p); }</style>",
    "<style>.d { fill: url(htt<g/>ps://bad.example/c.svg#p); }</style>",
    "</svg>",
  ].join(""));

  assert.ok(!sanitized.includes("bad.example"), sanitized);
  assert.ok(sanitized.includes("<style>.a &gt; .b { fill: url(); }</style>"), sanitized);
});

test("sanitizeSvg writes a file that starts with a byte order mark as well-formed XML", () => {
  assert.strictEqual(
    sanitizeSvg(`\uFEFF<?xml version="1.0"?>\n<svg ${XML_NS}><rect/></svg>`),
    `<?xml version="1.0"?><svg ${XML_NS}><rect/></svg>`
  );
});

test("sanitizeSvg removes XHTML frames, which would open another file as a document", () => {
  const sanitized = sanitizeSvg(
    `<svg ${XML_NS} xmlns:h="http://www.w3.org/1999/xhtml"><h:frameset><h:frame src="other.svg"/></h:frameset><h:frame src="other.svg"/><rect/></svg>`
  );
  assert.ok(!sanitized.includes("frame"), sanitized);
  assert.ok(sanitized.includes("<rect/>"), sanitized);
});

test("sanitizeSvg still finds path traversal next to a malformed percent escape", () => {
  for (const href of ["%2e%2e/a.svg?%ff", "%2E%2E%2Fa.svg#%zz", "h%74tps://bad.example/%", "%2e%2e/%ff/a.png"]) {
    const sanitized = sanitizeSvg(`<svg ${XML_NS}><use href="${href}"/><rect style="fill:url(${href})"/></svg>`);
    assert.strictEqual(sanitized, `<svg ${XML_NS}><use/><rect style="fill:url()"/></svg>`, href);
  }
});

const EXTERNAL_CSS = [
  String.raw`@im\70ort "http://bad.example/a.css";`,
  String.raw`a{font-family:"/*"} @im\70ort "http://bad.example/a.css"; b{font-family:"*/"}`,
  String.raw`svg{background:u\72l(http://bad.example/a)}`,
  String.raw`svg{background:url("\\\\bad.example\\a")}`,
  String.raw`svg{background:url("ht\9 tp://bad.example/a")}`,
  'svg{background:url("ht\\\ntp://bad.example/a")}',
  'svg{background:url("ht\ttp://bad.example/a")}',
  'svg{background:url("http://bad.example/a?(b)c")}',
  "svg{background:url(http://bad.example/a",
  "svg{background:url(wss://bad.example/a)}",
  `a{font-family:"url('"} svg{background:url("http://bad.example/a)")} b{font-family:"')"}`,
  String.raw`svg{background:u\72l("a\"/../../bad.example")}`,
  'svg{background:src("http://bad.example/a")}',
  'svg{background:image-set("http://bad.example/a" 1x)}',
  'svg{--a:"http://bad.example/a";background:-webkit-image-set(var(--a) 1x)}',
];

test("sanitizeSvg removes every form of external address from CSS", () => {
  for (const css of EXTERNAL_CSS) {
    const attribute = css.replaceAll('"', "&quot;");
    const sanitized = sanitizeSvg([
      `<svg ${XML_NS}>`,
      `<style>${css}</style>`,
      `<rect style="${attribute}" mask="${attribute}"/>`,
      `<rect><set attributeName="mask" to="${attribute}"/></rect>`,
      "</svg>",
    ].join(""));
    assert.ok(!sanitized.includes("bad.example"), `${css}\n${sanitized}`);
  }
});

test("sanitizeSvg keeps CSS that refers only to the theme's own files", () => {
  const css = [
    '@namespace "http://www.w3.org/2000/svg";',
    String.raw`.icon\:on::before{content:"\201C http://not-loaded.example"}`,
    "@font-face{font-family:x;src:local(x),url('fonts/x.woff2')}",
    String.raw`.a{fill:url(#grad);mask:url("sub/m\61sk.svg#m")}`,
    // Inside url() a comment is part of the path, so this is a relative path.
    ".b{mask:url(h/**/ttp://sub/a.svg#m)}",
  ].join("");
  const svg = `<svg ${XML_NS}><style>${css}</style><rect style="filter:url(#f)" fill="url(p.svg#g)"/></svg>`;
  assert.strictEqual(sanitizeSvg(svg), svg.replaceAll("'", "&apos;").replace(/(<style>)(.*)(<\/style>)/, (_m, open, body, close) => (
    open + body.replaceAll('"', "&quot;") + close
  )));
});

test("sanitizeSvg removes href targets that open another server", () => {
  const targets = [
    String.raw`\\bad.example\share\a.png`, String.raw`/\bad.example/a.png`, String.raw`\/bad.example/a.png`,
    "/&#9;/bad.example/a.png", "ht&#10;tp://bad.example/a.png", "wss://bad.example/a", "%5c%5cbad.example/a.png",
  ];
  for (const href of targets) {
    assert.strictEqual(sanitizeSvg(`<svg ${XML_NS}><image href="${href}"/></svg>`), `<svg ${XML_NS}><image/></svg>`, href);
  }
});

test("sanitizeSvg removes XHTML elements under any prefix", () => {
  const xhtml = "http://www.w3.org/1999/xhtml";
  assert.strictEqual(
    sanitizeSvg([
      `<svg ${XML_NS} xmlns:h="${xhtml}" xmlns:s="http://www.w3.org/2000/svg">`,
      `<h:img srcset="http://bad.example/a 1x"/><video xmlns="${xhtml}" poster="http://bad.example/a"/>`,
      `<s:g><s:img xmlns:s="${xhtml}" srcset="http://bad.example/a 1x"/><s:rect/></s:g>`,
      `<h:p><svg ${XML_NS}><rect/></svg></h:p>`,
      "</svg>",
    ].join("")),
    `<svg ${XML_NS} xmlns:h="${xhtml}" xmlns:s="http://www.w3.org/2000/svg"><s:g><s:rect/></s:g></svg>`
  );
});

test("sanitizeSvg stays fast on files written to slow it down", () => {
  const css = ["url(".repeat(50_000), `url(${" ".repeat(200_000)}`, 'url("'.repeat(50_000)];
  const bodies = css.map((text) => `<style>${text}</style>`);
  bodies.push(`${"<g>".repeat(1000)}${"<g/>".repeat(200_000)}${"</g>".repeat(1000)}`);
  const started = performance.now();
  for (const body of bodies) sanitizeSvg(`<svg ${XML_NS}>${body}</svg>`);
  assert.ok(performance.now() - started < 2000);
});
