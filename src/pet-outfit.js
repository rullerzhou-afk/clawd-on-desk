// Runs in the pet page. All geometry comes from the normalized theme. Keep
// changes local to one SVG document so switching outfits never edits assets.
globalThis.petOutfit = (() => {
  "use strict";

  const applied = new WeakMap();

  function svg(parent, name, attributes) {
    const node = parent.ownerDocument.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    parent.appendChild(node);
    return node;
  }

  function rect(parent, [x, y, width, height, fill, opacity = 1]) {
    const node = svg(parent, "rect", { x, y, width, height });
    if (fill) node.setAttribute("fill", fill);
    if (opacity !== 1) node.setAttribute("fill-opacity", opacity);
  }

  function limit(dx, dy, bounds) {
    if (!bounds) return [dx, dy];
    return [
      Math.max(bounds.left, Math.min(bounds.right, dx)),
      Math.max(bounds.top, Math.min(bounds.bottom, dy)),
    ];
  }

  // In the sleep transitions the eyes and torso are animated siblings.
  // Match the torso's coordinate system while keeping the eye squash/blink.
  function followTorso(doc, file, group, undo) {
    const wake = file === "clawd-wake.svg";
    const torso = doc.querySelector(wake ? "rect.torso-shape" : "rect.rest-torso");
    if (!torso) return;
    const originalParent = group.parentNode;
    const anchor = group.nextSibling;
    group.setAttribute("class", wake ? "torso-shape" : "rest-torso");
    group.style.transformOrigin = "2px 6px";
    if (wake) torso.after(group);
    const source = torso.getAnimations()[0];
    const motion = group.getAnimations()[0];
    if (motion && source) motion.currentTime = source.currentTime;
    if (wake) undo.push(() => originalParent.insertBefore(group, anchor));
  }

  function fitGlasses(doc, file, outfit, defs, undo, eyeId) {
    const [x, y, w, h] = outfit.lenses[0];
    const [px, py, pw, ph] = outfit.pupil;
    const bounds = { left: x - px, top: y - py, right: x + w - px - pw, bottom: y + h - py - ph };

    // Authored glances (including one-shot reactions) run independently of
    // cursor tracking. Constrain translation only, preserving blink and timing.
    const gaze = new Set(outfit.gazeAnimations);
    for (const sheet of doc.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (!gaze.has(rule.name) || !rule.cssRules) continue;
        for (const frame of rule.cssRules) {
          const original = frame.style.transform;
          if (!original) continue;
          let matrix;
          try { matrix = new DOMMatrix(original); } catch { continue; }
          const [dx, dy] = limit(matrix.e, matrix.f, bounds);
          if (dx === matrix.e && dy === matrix.f) continue;
          matrix.e = dx;
          matrix.f = dy;
          frame.style.transform = matrix.toString();
          undo.push(() => { frame.style.transform = original; });
        }
      }
    }

    // A clip on the moving element would travel with its pupils. Keep the
    // clip in face coordinates, including during an in-flight eye transition.
    const targets = new Set([doc.getElementById(eyeId)]);
    for (const animation of doc.getAnimations()) {
      if (gaze.has(animation.animationName)) targets.add(animation.effect.target);
    }
    if (outfit.themeId === "clawd") {
      // These poses already draw a second pair of glasses. The coffee pose
      // animates pupil height with SMIL, and ultrathink starts looking up.
      for (const node of doc.querySelectorAll(".glasses, .glasses-fly, #glasses")) {
        const visibility = node.style.visibility;
        node.style.visibility = "hidden";
        undo.push(() => { node.style.visibility = visibility; });
      }
      if (file === "clawd-coffee-hand.svg") targets.add(doc.getElementById("eyes-color-group"));
      const focus = doc.querySelector(".eyes-focus");
      if (focus) {
        focus.style.translate = "-0.5px 0.5px";
        undo.push(() => { focus.style.translate = ""; });
        targets.add(focus);
      }
    }
    const clip = svg(defs, "clipPath", { id: defs.id + "-lenses" });
    for (const lens of outfit.lenses) rect(clip, lens);
    for (const target of targets) {
      if (!target || target === doc.documentElement || target.closest("defs")) continue;
      const group = svg(target.parentNode, "g", { "clip-path": `url(#${clip.id})` });
      target.before(group);
      group.appendChild(target);
      undo.push(() => group.replaceWith(target));
      if (outfit.themeId === "clawd" && (file === "clawd-collapse-sleep.svg" || file === "clawd-wake.svg")) {
        followTorso(doc, file, group, undo);
      }
    }
    return bounds;
  }

  function apply(doc, file, outfit, eyeId) {
    const previous = applied.get(doc);
    if (previous && previous.outfit === outfit && previous.file === file) return;
    if (previous) {
      previous.undo.reverse().forEach(restore => restore());
      applied.delete(doc);
    }
    if (!outfit || doc.documentElement?.localName !== "svg") return;
    const nodes = [...doc.querySelectorAll("[fill]")].filter(node =>
      node.getAttribute("fill").toLowerCase() === outfit.bodyFill.toLowerCase());
    if (!nodes.length) return;

    const flat = outfit.flatFiles.includes(file);
    let id = "clawd-outfit";
    while (doc.getElementById(id) || doc.getElementById(id + "-paint") || doc.getElementById(id + "-lenses")) id += "-";
    const defs = svg(doc.documentElement, "defs", { id });
    const undo = [() => defs.remove()];
    const state = { outfit, file, undo };
    applied.set(doc, state);
    // One large user-space tile, as in rexxless's Clawd Work generator.
    const pattern = svg(defs, "pattern", {
      id: id + "-paint", patternUnits: "userSpaceOnUse", x: -60, y: -60, width: 140, height: 140,
    });
    const tile = svg(pattern, "g", { transform: "translate(60 60)", "shape-rendering": "crispEdges" });
    rect(tile, [-60, -60, 140, 140, outfit.bodyFill]);
    for (const row of flat ? outfit.flat : outfit.standing) rect(tile, row);
    for (const node of nodes) {
      const original = node.getAttribute("fill");
      node.setAttribute("fill", `url(#${pattern.id})`);
      undo.push(() => node.setAttribute("fill", original));
    }
    if (!flat && outfit.lenses) state.bounds = fitGlasses(doc, file, outfit, defs, undo, eyeId);
  }

  return { apply, eyeOffset: (doc, dx, dy) => limit(dx, dy, applied.get(doc)?.bounds) };
})();
