// What a person can read: every visible piece of text on the page whose contrast with what is behind it is under WCAG AA
// (4.5:1, or 3:1 for large text), measured from the colours as drawn (see-through ones and opacity are laid over each other).
// Skipped: switched-off controls (WCAG leaves those out) and text over a picture or a gradient, whose colour isn't one.
export function faintText(page, within = "body") {
  return page.evaluate((css) => {
    const cv = document.createElement("canvas"); cv.width = cv.height = 1;
    const cx = cv.getContext("2d", { willReadFrequently: true }), seen = {};
    const rgba = (c) => seen[c] || (cx.clearRect(0, 0, 1, 1), cx.fillStyle = "#000", cx.fillStyle = c, cx.fillRect(0, 0, 1, 1), seen[c] = [...cx.getImageData(0, 0, 1, 1).data].map((v, i) => i === 3 ? v / 255 : v));
    const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
    const lum = (c) => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const out = new Map();
    for (const root of document.querySelectorAll(css)) {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const text = n.nodeValue.trim(), el = n.parentElement;
        if (!text || /^[^\p{L}\p{N}]+$/u.test(text) || !el || /^(SCRIPT|STYLE|OPTION|NOSCRIPT)$/.test(el.tagName) || el.closest("svg, [disabled], [aria-disabled=true], iframe")) continue;
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        const r = document.createRange(); r.selectNodeContents(n);
        const b = r.getBoundingClientRect(); if (b.width < 2 || b.height < 2) continue;
        const layers = []; let picture = false;
        for (let e = el; e; e = e.parentElement) {
          const s = getComputedStyle(e);
          layers.push([rgba(s.backgroundColor), Number(s.opacity)]);
          if (s.backgroundImage !== "none") { picture = true; break; }
        }
        if (picture) continue;
        // From the page up: each box's colour over what is behind it, the whole group faded by its opacity.
        const cs = getComputedStyle(el);
        const draw = (i, under) => { if (i < 0) return { bg: under, fg: over(rgba(cs.color), under) }; const [bg, op] = layers[i], mine = over(bg, under), got = draw(i - 1, mine);
          return op === 1 ? got : { bg: over([...got.bg.slice(0, 3), op], under), fg: over([...got.fg.slice(0, 3), op], under) }; };
        const { bg, fg } = draw(layers.length - 1, [255, 255, 255, 1]);
        const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x), ratio = (hi + 0.05) / (lo + 0.05), px = parseFloat(cs.fontSize);
        const large = px >= 24 || (px >= 18.66 && Number(cs.fontWeight) >= 700);
        if (ratio >= (large ? 3 : 4.5) - 0.005) continue;
        const key = `${ratio.toFixed(2)}:1 ${el.tagName.toLowerCase()}${el.id ? "#" + el.id : el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : ""} "${text.slice(0, 40)}"`;
        out.set(key, key);
      }
    }
    return [...out.keys()];
  }, within);
}
