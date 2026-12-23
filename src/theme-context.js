"use strict";

const defaultFs = require("fs");
const defaultPath = require("path");
const { pathToFileURL: defaultPathToFileURL } = require("url");
const { hasDedicatedRoamVisual, getRightSideMirrorFiles } = require("./mirrored-files");

function createThemeContext(theme, options = {}) {
  const fs = options.fs || defaultFs;
  const path = options.path || defaultPath;
  const pathToFileURL = options.pathToFileURL || defaultPathToFileURL;
  const assetsSvgDir = options.assetsSvgDir || null;
  const assetsSoundsDir = options.assetsSoundsDir || null;

  function buildFileUrl(absPath) {
    return pathToFileURL(absPath).href;
  }

  function getExternalAssetsSourceDir(themeDir) {
    return path.join(themeDir, "assets");
  }

  // The directory the theme actually renders from. Dark appearance swaps the
  // whole asset tree, so every non-cache path must follow `_assetsSourceDir`.
  function getThemeAssetsSourceDir() {
    return theme._assetsSourceDir || getExternalAssetsSourceDir(theme._themeDir);
  }

  function resolveAssetPath(filename) {
    const safeFilename = path.basename(filename);
    if (!theme) return path.join(assetsSvgDir, safeFilename);

    if (theme._builtin) {
      const themeAsset = path.join(theme._themeDir, "assets", safeFilename);
      if (fs.existsSync(themeAsset)) return themeAsset;
      return path.join(assetsSvgDir, safeFilename);
    }

    if (safeFilename.toLowerCase().endsWith(".svg")) {
      return path.join(theme._assetsDir || getThemeAssetsSourceDir(), safeFilename);
    }
    return path.join(getThemeAssetsSourceDir(), safeFilename);
  }

  function getRendererAssetsPath() {
    if (!theme) return "../assets/svg";
    if (theme._builtin) {
      const themeAssetsDir = path.join(theme._themeDir, "assets");
      if (fs.existsSync(themeAssetsDir)) {
        return `../themes/${theme._id}/assets`;
      }
      return "../assets/svg";
    }
    return theme._assetsFileUrl || "../assets/svg";
  }

  function getRendererSourceAssetsPath() {
    if (!theme) return null;
    if (theme._builtin) {
      const themeAssetsDir = path.join(theme._themeDir, "assets");
      if (fs.existsSync(themeAssetsDir)) {
        return `../themes/${theme._id}/assets`;
      }
      return null;
    }
    return buildFileUrl(getThemeAssetsSourceDir());
  }

  function getRendererConfig() {
    if (!theme) return null;
    const eyeTrackingStates = theme.eyeTracking.enabled ? [...theme.eyeTracking.states] : [];
    if (!(Array.isArray(theme.states.executing) && theme.states.executing.length)
      && eyeTrackingStates.includes("working") && !eyeTrackingStates.includes("executing")) {
      eyeTrackingStates.push("executing");
    }
    const trustedScriptedSvgFiles = theme._builtin && theme.trustedRuntime
      ? (theme.trustedRuntime.scriptedSvgFiles || [])
      : [];
    return {
      viewBox: theme.viewBox,
      miniModeViewBox: theme.miniMode ? theme.miniMode.viewBox : null,
      fileViewBoxes: { ...(theme.fileViewBoxes || {}) },
      layout: theme.layout,
      assetsPath: getRendererAssetsPath(),
      sourceAssetsPath: getRendererSourceAssetsPath(),
      eyeTracking: theme.eyeTracking,
      glyphFlips: theme.miniMode ? theme.miniMode.glyphFlips : {},
      miniFlipAssets: theme.miniMode ? !!theme.miniMode.flipAssets : false,
      roamFlipAssets: !!theme.roamFlipAssets,
      rightSideMirrorFiles: getRightSideMirrorFiles(theme),
      dragSvg: theme.reactions && theme.reactions.drag ? theme.reactions.drag.file : null,
      dragSvgs: theme.reactions && theme.reactions.drag ? {
        left: theme.reactions.drag.fileLeft || null,
        right: theme.reactions.drag.fileRight || null,
      } : null,
      idleFollowSvg: theme.states.idle[0],
      idleFallbackSvg: Array.isArray(theme.idleAnimations)
        ? theme.idleAnimations.find(item =>
          typeof item?.file === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,250}\.svg$/i.test(item.file)
          && item.file !== theme.states.idle[0])?.file || null
        : null,
      // Free roam: true when the theme binds a dedicated roam visual. The
      // visual resolver injects exactly states.roam = [idle[0]] as a synthetic
      // fallback, so only that precise shape (single entry, same file as
      // idle[0]) means "no dedicated visual" — the renderer then keeps its
      // roam-walk bob compensation. Multi-entry bindings count as dedicated
      // even if one entry reuses the idle file.
      hasRoamVisual: hasDedicatedRoamVisual(theme),
      eyeTrackingStates,
      trustedScriptedSvgFiles: [...trustedScriptedSvgFiles],
      rendering: theme.rendering || { svgChannel: "auto" },
      petTintSupported: !!(theme._capabilities && theme._capabilities.petTint),
      accessorySupported: !!(theme._capabilities && theme._capabilities.accessories),
      accessoryAttachments: (
        theme._capabilities
        && theme._capabilities.accessories
        && theme.customization
      ) ? (theme.customization.accessories || null) : null,
      mouthAccessorySupported: !!(theme._capabilities && theme._capabilities.mouthAccessories),
      mouthAccessoryAttachments: (
        theme._capabilities
        && theme._capabilities.mouthAccessories
        && theme.customization
      ) ? (theme.customization.mouthAccessories || null) : null,
      objectScale: theme.objectScale,
      transitions: theme.transitions || {},
    };
  }

  function getHitRendererConfig() {
    if (!theme) return null;
    return {
      reactions: theme.reactions || {},
      idleFollowSvg: theme.states.idle[0],
    };
  }

  function getSoundUrl(soundName) {
    if (!theme || !theme.sounds) return null;

    const overrideMap = theme._soundOverrideFiles;
    if (overrideMap && Object.prototype.hasOwnProperty.call(overrideMap, soundName)) {
      const overridePath = overrideMap[soundName];
      if (overridePath && fs.existsSync(overridePath)) {
        return buildFileUrl(overridePath);
      }
    }

    const filename = theme.sounds[soundName];
    if (!filename) return null;

    const absPath = theme._builtin
      ? path.join(assetsSoundsDir, filename)
      : path.join(theme._themeDir, "sounds", filename);

    if (fs.existsSync(absPath)) return buildFileUrl(absPath);

    if (!theme._builtin) {
      const fallback = path.join(assetsSoundsDir, filename);
      if (fs.existsSync(fallback)) return buildFileUrl(fallback);
    }

    return null;
  }

  function getPreviewSoundUrl() {
    return getSoundUrl("confirm") || getSoundUrl("complete") || null;
  }

  return {
    theme,
    resolveAssetPath,
    getRendererAssetsPath,
    getRendererSourceAssetsPath,
    getRendererConfig,
    getHitRendererConfig,
    getSoundUrl,
    getPreviewSoundUrl,
  };
}

module.exports = createThemeContext;
