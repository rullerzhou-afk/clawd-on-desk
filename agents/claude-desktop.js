"use strict";

module.exports = {
  id: "claude-desktop",
  name: "Claude Desktop (Chat/Cowork)",
  category: "work",
  // A desktop process can outlive every task. Only session lifecycle records
  // establish activity; process matching would also collide with Claude Code.
  processNames: { win: [], mac: [], linux: [] },
  startupRecoveryProcessNames: { win: [], mac: [], linux: [] },
  eventSource: "log-poll",
  logEventMap: {
    CoworkRunning: "working",
    CoworkProgress: "working",
    Stop: "attention",
    Interrupt: "idle",
  },
  capabilities: {
    httpHook: false,
    permissionApproval: false,
    mobilePermissionObservation: false,
    notificationHook: false,
    sessionEnd: false,
    subagent: false,
  },
};
