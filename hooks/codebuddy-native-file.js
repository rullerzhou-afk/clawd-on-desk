"use strict";

const { constants } = require("fs");

// NTFS file IDs can exceed Number.MAX_SAFE_INTEGER. Older Windows Node can
// omit the volume ID on lstat while still reporting it on the open handle.
function withNativeFile(file, fsApi, platform, read, accept) {
  const before = fsApi.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || !before.ino || (accept && !accept(before))) return null;
  const missingVolume = platform === "win32" && (before.dev === 0n || before.dev === 0);
  const target = missingVolume ? fsApi.realpathSync(file) : file;
  const fd = fsApi.openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = fsApi.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.ino !== before.ino || !stat.dev || (accept && !accept(stat))) return null;
    if (missingVolume) {
      // The missing device is not a wildcard: recheck both the canonical
      // path and the leaf, including a replacement link to the same file.
      const current = fsApi.lstatSync(file, { bigint: true });
      if (!current.isFile() || current.isSymbolicLink() || current.ino !== stat.ino
        || (current.dev !== before.dev && current.dev !== stat.dev) || fsApi.realpathSync(file) !== target) return null;
    } else if (stat.dev !== before.dev) return null;
    return read(fd, stat);
  } finally {
    fsApi.closeSync(fd);
  }
}

module.exports = { withNativeFile };
