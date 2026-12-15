(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.companionPetHit = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // Two margins keep the switch from flickering: a pointer counts as entering the
  // body 10px before it reaches it, and only counts as leaving 14px after it is gone.
  const ENTER_MARGIN = 10;
  const LEAVE_MARGIN = 14;

  function bodyRectInPage(body, pageWidth, pageHeight) {
    return {
      left: body.left * pageWidth,
      top: body.top * pageHeight,
      right: body.right * pageWidth,
      bottom: body.bottom * pageHeight,
    };
  }

  // Without a body rectangle the whole window counts, so the pet keeps catching the mouse.
  function pointInRect(rect, x, y, margin) {
    if (!rect) return true;
    return x >= rect.left - margin && x <= rect.right + margin
      && y >= rect.top - margin && y <= rect.bottom + margin;
  }

  function pointerOnBody(rect, x, y, inside) {
    return pointInRect(rect, x, y, inside ? LEAVE_MARGIN : ENTER_MARGIN);
  }

  return { ENTER_MARGIN, LEAVE_MARGIN, bodyRectInPage, pointInRect, pointerOnBody };
});
