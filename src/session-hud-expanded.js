"use strict";

(function exposeSessionHudExpanded(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ClawdSessionHudExpanded = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function buildSessionHudExpanded() {
  function sessionUpdatedAt(session) {
    const updatedAt = Number(session && session.updatedAt);
    return Number.isFinite(updatedAt) ? updatedAt : 0;
  }

  // The expanded rows follow recent activity, not list position: CodeBuddy
  // rows keep a stable first-seen order in the list, so an older row that is
  // doing work must still be expanded. Both halves keep the original list
  // order, and ties prefer the row earlier in the list.
  function splitHudExpandedRows(sessions, maxRows) {
    const list = Array.isArray(sessions) ? sessions : [];
    const limit = Number.isFinite(maxRows) && maxRows > 0 ? Math.floor(maxRows) : 0;
    if (list.length <= limit) return { expanded: list.slice(), folded: [] };
    const ranked = list.map((_, index) => index).sort((a, b) => {
      const byTime = sessionUpdatedAt(list[b]) - sessionUpdatedAt(list[a]);
      return byTime !== 0 ? byTime : a - b;
    });
    const expandedIndexes = new Set(ranked.slice(0, limit));
    const expanded = [];
    const folded = [];
    for (let index = 0; index < list.length; index += 1) {
      if (expandedIndexes.has(index)) expanded.push(list[index]);
      else folded.push(list[index]);
    }
    return { expanded, folded };
  }

  return { splitHudExpandedRows };
});
