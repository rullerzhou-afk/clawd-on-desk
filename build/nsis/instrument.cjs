"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Never patch node_modules. Require unique insertion points so changes to the
// upstream retry logic fail the build instead of silently dropping diagnostics.
function instrument(template, input) {
  let text = input.replace(/\r\n/g, "\n");
  function insert(anchor, line) {
    const index = text.indexOf(anchor);
    if (index < 0 || text.lastIndexOf(anchor) !== index) {
      throw new Error("Resync NSIS diagnostics with " + template + ": " + anchor);
    }
    text = text.slice(0, index) + line + "\n" + text.slice(index);
  }

  if (template === "installUtil.nsh") {
    insert("    ifErrors TryInPlace CheckResult", "    !insertmacro CLAWD_UNINSTALL_ATTEMPT temporary");
    insert("      ifErrors DoesNotExist", "      !insertmacro CLAWD_UNINSTALL_ATTEMPT in-place");
  } else if (template === "extractAppPackage.nsh") {
    insert("    DetailPrint `Can't modify", '    !insertmacro CLAWD_INSTALL_LOG "stage=copy-package attempt=$R1 result=copy-failed"');
    insert('    Nsis7z::Extract "${FILE}"\n    Goto DoneExtract7za',
      '    !insertmacro CLAWD_INSTALL_LOG "stage=copy-package result=direct-extract-fallback"');
  } else {
    throw new Error("Unexpected NSIS template: " + template);
  }
  return text;
}

if (require.main === module) {
  const [, , template, destination] = process.argv;
  const source = path.resolve(__dirname, "../../node_modules/app-builder-lib/templates/nsis/include", template);
  fs.writeFileSync(destination, instrument(template, fs.readFileSync(source, "utf8")));
}

module.exports = { instrument };
