// What doesn't fit: the page when it scrolls sideways, and every visible piece of text that sticks out of the screen,
// of its own card (`card`, a CSS selector) or over the text of a table cell or column beside it.
export function doesNotFit(page, card = ".inv, .confirmation, .dv, .catalog, .ticket, .ship-addr-box") {
  return page.evaluate((cardCss) => {
    const wide = document.documentElement.clientWidth, out = [], say = (r, what, t) => out.push(`${what}: "${t.slice(0, 30)}" ${Math.round(r.left)}–${Math.round(r.right)}`);
    if (document.scrollingElement.scrollWidth > wide) out.push(`the page is ${document.scrollingElement.scrollWidth} wide on a screen of ${wide}`);
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const text = n.nodeValue.trim(), el = n.parentElement;
      if (!text || !el || /^(SCRIPT|STYLE|OPTION|NOSCRIPT)$/.test(el.tagName) || el.closest(".sr-only, .toast-region") || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const range = document.createRange(); range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        if (r.width < 1) continue;
        if (r.right > wide + 1 || r.left < -1) { say(r, "off the screen", text); break; }
        const box = el.closest(cardCss), b = box && box.getBoundingClientRect();
        if (b && (r.right > b.right + 1 || r.left < b.left - 1)) { say(r, "off its card", text); break; }
        // Over its neighbours: past the edge of its own cell, or of its part of a row.
        const cell = el.closest("td, th, .row > *, .cart-line > *, .product-head > *, .ticket-breakdown-line > *"), c = cell && cell.getBoundingClientRect();
        if (c && (r.right > c.right + 1 || r.left < c.left - 1)) { say(r, "out of its column", text); break; }
      }
    }
    // Fields and pictures too.
    for (const el of document.querySelectorAll("input, select, textarea, button, img, table")) {
      if (!el.checkVisibility() || el.closest(".sr-only") || el.classList.contains("sr-only")) continue;
      const r = el.getBoundingClientRect(); if (r.width && (r.right > wide + 1 || r.left < -1)) say(r, "off the screen", el.tagName + (el.id ? "#" + el.id : "." + el.className));
    }
    return out;
  }, card);
}
