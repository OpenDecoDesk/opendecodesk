// The design approval page: a request for changes waits for its pictures. Submit is held while one uploads and says so;
// a failed one has to be uploaded again or removed first; a removed one is not sent even if it lands later.
// Invented shop and order only.
const { JSDOM } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { ok } = require("./testlib/check");
const html = storefrontPage();
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const info = { status: "ok", orderId: "ORD-1001", orgName: "Maple Street Rec", orgAccent: "#1d4ed8", verificationStatus: "pending", message: "Here is your logo.", imageUrls: [] };
const good = (n) => ({ ok: true, status: 200, json: async () => ({ status: "ok", url: "https://img.example.com/verify/" + n + ".png" }) });
const bad = () => ({ ok: false, status: 502, json: async () => ({ status: "error", message: "The upload didn't go through. Try again." }) });

async function page() {
  const posts = [], ups = [], srv = { refuse: false };
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "https://shop.example.com/?verify=tok123", pretendToBeVisual: true,
    beforeParse(win) {
      win.fetch = (url, init) => {
        const u = String(url);
        if (u.includes("/api/upload-verify")) return new Promise(r => ups.push(r));
        if (u.includes("/api/verify") && init && init.method === "POST") { posts.push(JSON.parse(init.body)); return Promise.resolve(srv.refuse ? { ok: false, status: 500, json: async () => ({ message: "Not now" }) } : { ok: true, status: 200, json: async () => ({ status: "ok" }) }); }
        return Promise.resolve({ ok: true, status: 200, json: async () => u.includes("/api/verify") ? info : { status: "ok", orgId: null }, text: async () => "{}" });
      };
    } });
  await wait(150);
  const w = dom.window, d = w.document, $ = (id) => d.getElementById(id);
  const submit = $("dvSubmit");
  return { w, d, $, posts, ups, srv, submit,
    // Picks a file the way the page's own change listener hears it.
    pick: async (i) => { const el = d.querySelector(`input[type="file"][data-target="dvCustImg${i}"]`);
      Object.defineProperty(el, "files", { configurable: true, value: [new w.File(["x"], "a.png", { type: "image/png" })] });
      el.dispatchEvent(new w.Event("change", { bubbles: true })); await wait(10); },
    send: async () => { submit.click(); await wait(20); } };
}

(async () => {
  console.log("=== While a picture uploads ===");
  let p = await page();
  p.$("dvRevisionBtn").click(); p.$("dvNote").value = "Make it bigger.";
  ok("Submit is ready before any upload", !p.submit.disabled && p.$("dvHold").textContent === "");
  await p.pick(1);
  ok("Submit is held, with a status that is announced", p.submit.disabled && /still uploading/.test(p.$("dvHold").textContent) && p.$("dvHold").getAttribute("role") === "status");
  await p.w.dvSubmitResponse("tok123");
  ok("nothing is sent meanwhile", p.posts.length === 0);
  p.$("dvApproveBtn").click();
  ok("approving doesn't wait for it", !p.submit.disabled && p.$("dvHold").textContent === "");
  p.$("dvRevisionBtn").click();
  await p.pick(2);
  p.ups[0](good(1)); await wait(10);
  ok("one of two done: still held", p.submit.disabled);
  p.ups[1](good(2)); await wait(10);
  ok("both done: Submit is ready", !p.submit.disabled && p.$("dvHold").textContent === "");
  p.srv.refuse = true; await p.send();
  ok("a refused request says why and can be sent again", p.$("dvError").textContent === "Not now" && !p.submit.disabled && p.submit.textContent === "Submit response");
  p.srv.refuse = false; await p.send();
  ok("both pictures are sent", p.posts.length === 2 && p.posts[1].imageUrls.join() === "https://img.example.com/verify/1.png,https://img.example.com/verify/2.png" && /Revision request sent/.test(p.d.querySelector(".dv").textContent));

  console.log("\n=== When a picture doesn't upload ===");
  p = await page();
  p.$("dvRevisionBtn").click(); p.$("dvNote").value = "Make it bigger.";
  ok("no Remove button until there is a picture", p.$("dvCustImg1Remove").hidden);
  await p.pick(1); p.ups[0](bad()); await wait(10);
  await p.send();
  ok("the request isn't sent without it unseen: the message says what to do", p.posts.length === 0 && /Supporting image 1 didn't upload\. Upload it again, or press Remove/.test(p.$("dvError").textContent) && !p.submit.disabled);
  await p.pick(1);
  ok("trying again clears the message and holds Submit", p.$("dvError").textContent === "" && p.submit.disabled);
  p.ups[1](bad()); await wait(10);
  p.$("dvCustImg1Remove").click();
  ok("Remove takes it off and leaves the focus on its upload button", p.$("dvCustImg1Status").textContent === "Removed" && p.$("dvCustImg1Remove").hidden && p.d.activeElement.dataset.target === "dvCustImg1");
  await p.send();
  ok("…and the request goes without it", p.posts.length === 1 && p.posts[0].imageUrls.length === 0);

  console.log("\n=== Removed or replaced while uploading ===");
  p = await page();
  p.$("dvRevisionBtn").click(); p.$("dvNote").value = "Make it bigger.";
  await p.pick(1); p.$("dvCustImg1Remove").click();
  ok("removing it lets Submit go", !p.submit.disabled);
  p.ups[0](good(1)); await wait(10);
  ok("…and it isn't added when it lands", p.$("dvCustImg1").value === "");
  await p.pick(1); await p.pick(1);
  p.ups[2](good(3)); await wait(10); p.ups[1](bad()); await wait(10);
  ok("picking another picture: the last one counts, whichever finishes first", p.$("dvCustImg1").value.endsWith("/3.png") && !p.submit.disabled);
  await p.send();
  ok("…and is the one sent", p.posts.length === 1 && p.posts[0].imageUrls.join() === "https://img.example.com/verify/3.png");
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("ran to the end", false); process.exit(1); });
