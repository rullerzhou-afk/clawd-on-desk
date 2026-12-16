"use strict";

(function exposeSessionFocusUnavailable(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ClawdSessionFocusUnavailable = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function buildSessionFocusUnavailable() {
  function focusUnavailableReasonKey(session) {
    if (session && session.platform === "webui") return "sessionFocusUnavailableWebui";
    if (session && session.codexProfileId && session.codexProfileId !== "default") {
      return "sessionFocusUnavailableCodexProfile";
    }
    // A remote CodeBuddy conversation can still open in a local IDE. Explain
    // the local check before falling back to the generic remote-terminal text.
    switch (session?.focusUnavailableReason) {
      case "local-frontend-codebuddy-ambiguous": return "sessionFocusCodeBuddyAmbiguous";
      case "local-frontend-codebuddy-not-found": return "sessionFocusCodeBuddyNotFound";
      case "local-frontend-unconfirmed": return "sessionFocusCheckingWindow";
      case "local-frontend-query-failed": return "sessionFocusWindowCheckFailed";
      case "local-frontend-not-found": return "sessionFocusTerminalNotFound";
      case "local-frontend-tmux-client-not-found": return "sessionFocusTmuxNotAttached";
    }
    if (session && (
      (session.sourceType && session.sourceType !== "local")
      || (session.host && session.host !== "local")
    )) {
      return "sessionFocusUnavailableRemote";
    }
    if (session && session.focusUnavailableReason === "linux-wayland-window-raise") {
      return "sessionFocusUnavailableLinuxWayland";
    }
    return "sessionFocusUnavailableMissingTerminalInfo";
  }

  function canOfferLocalFolder(session) {
    return !!session
      && session.sourceType === "local"
      && (!session.host || session.host === "local")
      && session.platform !== "webui"
      && typeof session.cwd === "string"
      && session.cwd.length > 0;
  }

  return { canOfferLocalFolder, focusUnavailableReasonKey };
});
