// Printouts (the job ticket, the garment check-in slip) are printed from their own hidden frame (admin.js
// printInFrame_), never the page. stubFramePrint(win) wraps a jsdom window's HTMLIFrameElement contentWindow so every
// frame's print() (and focus(), which jsdom lacks) is a stub: each print is listed in stub.prints as what the frame held
// at that moment ({ frame, title, bodyClass, html, links, pageClass, pageHasPrintout }), then stub.onPrint(frameWindow,
// frameElement) runs if set (it may throw, like a browser with no printer). frames(win) lists the print frames now in
// the page.
function stubFramePrint(win) {
  const proto = win.HTMLIFrameElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "contentWindow");
  const stub = { prints: [], onPrint: null };
  Object.defineProperty(proto, "contentWindow", {
    configurable: true,
    get() {
      const fw = desc.get.call(this), el = this;
      if (fw && !fw.__printStubbed) {
        fw.__printStubbed = true;
        fw.focus = () => {};
        fw.print = function () {
          const doc = fw.document, body = doc.body, page = win.document.body;
          stub.prints.push({
            frame: el, title: doc.title, bodyClass: body ? body.className : "", html: body ? body.innerHTML : "",
            links: [...doc.querySelectorAll("link")].map(l => l.getAttribute("href")),
            scripts: doc.querySelectorAll("script").length, styles: doc.querySelectorAll("style").length,
            pageClass: page.className,
            pageHasPrintout: !!page.querySelector(".jt-ticket, .og-slip, #jtPrint, #ogSlipPrint")
          });
          if (stub.onPrint) return stub.onPrint(fw, el);
        };
      }
      return fw;
    }
  });
  stub.restore = () => Object.defineProperty(proto, "contentWindow", desc);
  return stub;
}
const frames = (win) => [...win.document.querySelectorAll("iframe.print-frame")];
module.exports = { stubFramePrint, frames };
