// The job ticket and the garment check-in slip print from a hidden frame of their own (admin.js printInFrame_), never
// the page. stubFramePrint(page) (call it before the page loads) makes print() in such a frame only count, keeping
// what the frame and the page held at that moment in window.__prints; the page's own print() counts in
// window.__pagePrinted (it must stay 0). printFrame(page) is the frame, framePrints(page) the list, and
// frameAfterprint(page) says the printing ended, from the frame itself.
export async function stubFramePrint(page) {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    window.__prints = [];
    window.__pagePrinted = 0;
    window.print = () => { window.__pagePrinted++; };
    const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow");
    Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
      configurable: true,
      get() {
        const fw = desc.get.call(this);
        if (fw && this.classList.contains("print-frame") && !fw.__printStubbed) {
          fw.__printStubbed = true;
          fw.print = () => {
            const doc = fw.document, body = doc.body;
            window.__prints.push({
              title: doc.title,
              bodyClass: body ? body.className : "",
              children: body ? [...body.children].map(e => e.tagName.toLowerCase() + (e.className ? "." + e.className : "")) : [],
              text: body ? body.innerText : "",
              links: [...doc.querySelectorAll("link")].map(l => l.href),
              sheets: [...doc.styleSheets].map(s => { try { return s.cssRules.length; } catch (e) { return -1; } }),
              inline: doc.querySelectorAll("script, style").length,
              pageClass: document.body.className,
              pageHasPrintout: !!document.querySelector(".jt-ticket, .og-slip, #jtPrint, #ogSlipPrint")
            });
          };
        }
        return fw;
      }
    });
  });
}
export const printFrame = (page) => page.locator("iframe.print-frame");
export const framePrints = (page) => page.evaluate(() => window.__prints);
export const frameAfterprint = (page) => page.evaluate(() => {
  const f = document.querySelector("iframe.print-frame");
  if (f) f.contentWindow.dispatchEvent(new f.contentWindow.Event("afterprint"));
});
