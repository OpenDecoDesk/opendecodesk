// Phones and screen readers (usability review, 2026-11): the finance and report lists turn into one card per row on a
// phone (table.stack-mobile, each cell labelled), every button is a 40px tap target below 760px, a field in a table
// row is named by its column and its row ("Opening balance — Checking"), list headings have scope="col", message
// holders are announced (role=alert for errors, role=status for the rest), and the icon-only buttons have names.
// Part static (the source), part jsdom with the real index.html + admin.js drawing Accounts & money.
const fs = require("fs");
const { storefrontPage } = require("./testlib/storefront-page");
const { JSDOM, ResourceLoader } = require("jsdom");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const adminJs = read("public/admin.js"), css = read("public/admin.css");
const adminFiles = fs.readdirSync(__dirname + "/public").filter(f => /^admin.*\.js$/.test(f)).map(f => [f, read("public/" + f)]);

// The body of a top-level function, up to the next top-level function.
const fnBody = (name) => { const i = adminJs.search(new RegExp("^(async )?function " + name.replace(/\$/g, "\\$") + "\\(", "m")); if (i < 0) return "";
  const rest = adminJs.slice(i + 10); const j = rest.search(/^(async )?function [A-Za-z_$]/m); return adminJs.slice(i, i + 10 + (j < 0 ? rest.length : j)); };
const tablesOf = (src) => [...src.matchAll(/<table\b[^>]*>/g)].map(m => m[0]);

(async () => {
  try {
    console.log("=== Phone cards: the lists that scrolled sideways are stack-mobile ===");
    const pages = {
      "Accounts & money": "mnLoad_", "Account viewer": "avSearch_", "Reconcile": "rcLoad_", "Communications": "renderCommunications",
      "Shop rate": "shopRateDraw_", "Shop rate on Home": "shopRateHomeHtml_", "Blanks to order": "renderBlanksToOrder", "Blanks to order (restocks)": "restockOrdersHtml_",
      "Supplier orders": "supplierOrdersHtml_", "Revenue report": "renderRevenueReport", "Package sizes": "renderPackageSizes",
      "Sales tax report": "renderSalesTaxReport", "Run times": "renderRunReport", "Audit log": "renderAuditLog", "Vendor call log": "showVendorLog_",
      "Machine files": "loadMachineFileList_", "Home (open orders)": "drawOpenOrdersDashboard_", "Home (money)": "drawHomeMoney_", "Home (a stage)": "renderHomeStage",
      "Expenses (capital + lines)": "expLoad_", "Expense import": "showExpenseImportModal_", "Expense categories": "showExpenseCategoriesModal_", "Periods & export": "renderBooks",
    };
    for (const [label, fn] of Object.entries(pages)) {
      const body = fnBody(fn), t = tablesOf(body);
      console.log(`${label} (${fn}): every table is stack-mobile:`, t.length > 0 && t.every(x => /stack-mobile/.test(x)));
    }
    console.log("the Orders table keeps its own phone cards (not stack-mobile):", /<table class="admin-table orders-table">/.test(adminJs));
    console.log("a stack-mobile footer row (totals) is labelled too:", /querySelectorAll\("tbody tr, tfoot tr"\)/.test(adminJs));

    console.log("\n=== Tap targets on a phone ===");
    const phone = css.slice(css.indexOf("@media (max-width:760px){\n    .admin-panel{padding:14px;}"));
    const phoneBlock = phone.slice(0, phone.indexOf("\n  }\n"));
    console.log("below 760px .admin-btn / .admin-btn-sm / danger / submit are at least 40px tall:",
      /\.admin-btn, \.admin-btn-sm, \.admin-btn-danger, \.admin-pass-submit\{min-height:40px;/.test(phoneBlock));
    console.log("…and the small button gets comfortable padding:", /\.admin-btn-sm\{font-size:13px; padding:8px 12px;\}/.test(phoneBlock));
    console.log("✎ and ⋯ icon buttons are 40×40 on a phone:", /\.oc-icon-btn, \.oa-more, \.orders-table \.oc-icon-btn\{min-height:40px; min-width:40px;/.test(phoneBlock));
    const desktop = css.slice(0, css.indexOf("@media (max-width:760px){\n    .admin-panel{padding:14px;}"));
    console.log("the desktop look is unchanged (no min-height on .admin-btn outside the phone query):", !/\.admin-btn[^{]*\{[^}]*min-height:40px/.test(desktop.replace(/@media[^{]*\{[^]*?\n  \}/g, "")));

    console.log("\n=== Message holders are announced ===");
    const unannounced = [];
    for (const [f, src] of adminFiles) for (const m of src.matchAll(/<(div|span|p) [^>\n]*id=\\?"[A-Za-z0-9_-]*(Err|Error)\\?"[^>\n]*>/g)) if (!/role=|aria-live=/.test(m[0])) unannounced.push(f + ": " + m[0].slice(0, 60));
    console.log("every error holder (id …Err / …Error) has role=alert:", unannounced.length === 0 || unannounced);
    const statusless = [];
    for (const [f, src] of adminFiles) for (const m of src.matchAll(/<(div|span|p) [^>\n]*id=\\?"[A-Za-z0-9_-]*(Msg|Status|Result)\\?"[^>\n]*>/g)) if (!/role=|aria-live=|admin-panel/.test(m[0])) statusless.push(f + ": " + m[0].slice(0, 60));
    console.log("every status holder (id …Msg / …Status / …Result) has role=status:", statusless.length === 0 || statusless);
    console.log("e.g. Shop rate's result is a status, Reconcile's error an alert:", /id="srResult" role="status"/.test(adminJs) && /id="rcErr" role="alert"/.test(adminJs));
    console.log("an inline .admin-error box is an alert:", !/<div class="admin-error"(?![^>]*role=)/.test(adminJs));

    console.log("\n=== Icon-only buttons have names ===");
    const unnamed = [];
    for (const [f, src] of adminFiles) for (const m of src.matchAll(/<button[^<]*>\s*(✕|×|↑|↓|&times;)\s*<\/button>/g)) if (!/aria-label=|title=/.test(m[0])) unnamed.push(f + ": " + m[0].slice(0, 80));
    console.log("no ✕ / ↑ / ↓ button without a name:", unnamed.length === 0 || unnamed);
    console.log("product designs' ✕ / ↑ / ↓, a transfer row's ✕, a design version's ✕ and the shipment window's ✕ say what they do:",
      /class="pd-remove[^>]*aria-label="Remove design \$\{i \+ 1\}"/.test(adminJs) && /aria-label="Run design \$\{i \+ 1\} earlier"/.test(adminJs) &&
      /class="admin-btn trRm admin-btn-danger"[^>]*aria-label="Remove this transfer from the sheet"/.test(adminJs) &&
      /class="dsgvRemoveRow"[^>]*aria-label="Remove thread \$\{i \+ 1\}"/.test(adminJs) && /class="shClose admin-btn" aria-label="Close"/.test(adminJs));
    const vl = fnBody("showVendorLog_");
    console.log("a vendor call log row opens from the keyboard (tabindex=0, Enter or Space):",
      /class="vl-row"[^>]*tabindex="0"/.test(vl) && /ev\.key === "Enter" \|\| ev\.key === " "/.test(vl));
    // A search field's placeholder is its name (the browser gives it one, and the e2e specs find the fields by it).
    console.log("every search field has a placeholder, a label or an aria-label:",
      adminFiles.every(([, src]) => [...src.matchAll(/<input type="search"[^>]*>/g)].every(m => /placeholder="[^"]+"|aria-label="/.test(m[0]))));
    console.log("Reconcile's statement file and the test email's address have names:", /id="rcFile" aria-label="Statement CSV file"/.test(adminJs) && /id="commsTestTo" type="email" aria-label="Send the test email to"/.test(adminJs));
    console.log("Shop rate's amounts and the expense import's rows are named by their row:",
      /class="sr-amt" aria-label="Amount a year — \$\{escapeHtml\(c\.name\)\}"/.test(adminJs) && /class="ei-desc" aria-label="Description — /.test(adminJs) &&
      /class="ei-vendor" aria-label="Vendor — /.test(adminJs) && /class="ei-cat" aria-label="Category — /.test(adminJs));

    console.log("\n=== Accounts & money drawn (jsdom) ===");
    const accounts = { status: "ok", accountTypes: { checking: "Checking", credit_card: "Credit card" }, defaults: { postageAccountId: 1, payoutAccountId: 1 },
      accounts: [{ id: 1, name: "Business checking", type: "checking", openingDate: "2026-01-01", openingBalance: 100, balance: 250, active: true },
        { id: 2, name: "Card", type: "credit_card", openingDate: "2026-01-01", openingBalance: 0, balance: -20, active: true }] };
    const money = { status: "ok", otherIncomeTypes: { service: "Services", other: "Other" }, stockPurchases: [],
      summary: { unassigned: 0, otherIncome: { service: 75, other: 0, interest: 0 }, owner: { totalIn: 500, paidPersonally: 0, draws: 50 } },
      income: [{ id: 1, date: "2026-03-02", description: "Digitizing for a friend", type: "service", accountId: 1, amount: 75, reference: "" }],
      owner: [{ id: 1, date: "2026-02-01", kind: "contribution", accountId: 1, note: "Start-up", amount: 500 }],
      transfers: [{ id: 1, date: "2026-04-01", fromAccountId: 1, toAccountId: 2, note: "Pay the card", amount: 20, externalRef: null }] };
    class L extends ResourceLoader { fetch(url, o){ if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return super.fetch(url, o); } }
    const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
      beforeParse(win){ win.fetch = async (u, init) => { const b = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
        const data = b.action === "listAccounts" ? accounts : b.action === "listMoney" ? money : { status: "error", message: "n/a" };
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(data)) }; }; } });
    const w = dom.window;
    await new Promise(res => setTimeout(res, 150));
    await w.loadAdminScript();
    w.eval('adminKey = "cookie"');
    const app = w.document.getElementById("app");
    await w.renderMoney(app);
    await new Promise(res => setTimeout(res, 30));   // the page's MutationObserver labels cells and names fields
    const tables = [...app.querySelectorAll("#mnBody table")];
    console.log("every table on the page is stack-mobile:", tables.length >= 4 && tables.every(t => t.classList.contains("stack-mobile")));
    // Every cell under a named column (the last, the row's buttons, has none).
    const cells = tables.flatMap(t => { const heads = [...t.querySelectorAll("thead th")].map(th => th.textContent.trim());
      return [...t.querySelectorAll("tbody tr")].filter(tr => ![...tr.children].some(c => c.colSpan > 1)).flatMap(tr => [...tr.children].map((c, i) => [c, heads[i]])); });
    console.log("each cell carries its column's name for the card (data-label):", cells.length > 10 && cells.every(([c, h]) => !h || c.getAttribute("data-label") === h));
    console.log("list headings have scope=col:", [...app.querySelectorAll("#mnBody thead th")].every(th => th.getAttribute("scope") === "col"));
    const accRow = app.querySelector('tr[data-acc="1"]'), newRow = app.querySelector('tr[data-acc="new"]');
    const name = (el) => el.getAttribute("aria-label") || "";
    console.log("an account's fields are named by column and account:", name(accRow.querySelector('[data-f="openingBalance"]')) === "Opening balance — Business checking" &&
      name(accRow.querySelector('[data-f="type"]')) === "Type — Business checking" && name(accRow.querySelector('[data-f="active"]')) === "Active — Business checking");
    console.log("the account's own name field is named by its column:", name(accRow.querySelector('[data-f="name"]')) === "Name");
    console.log("the new account row is named by its placeholder:", name(newRow.querySelector('[data-f="openingDate"]')) === "Opening date — New account");
    const unnamedFields = [...app.querySelectorAll("#mnBody table input, #mnBody table select, #mnBody table textarea")].filter(f => !f.getAttribute("aria-label") && !(f.labels || []).length);
    console.log("no field in a table row is left without a name:", unnamedFields.length === 0 || unnamedFields.map(f => f.outerHTML.slice(0, 60)));
    console.log("the page's error holder is an alert:", app.querySelector("#mnErr").getAttribute("role") === "alert");
    // A field that already has a name keeps it.
    const box = w.document.createElement("div");
    box.innerHTML = `<table><thead><tr><th>Item</th><th>Qty</th></tr></thead><tbody><tr><td>Thread</td><td><input class="q" aria-label="Spools"></td></tr><tr><td>Needles</td><td><input class="q2"></td></tr></tbody></table>`;
    w.document.body.appendChild(box);
    w.nameTableFields_(box);
    console.log("a field's own name is kept; one without is named Qty — Needles:", box.querySelector(".q").getAttribute("aria-label") === "Spools" && box.querySelector(".q2").getAttribute("aria-label") === "Qty — Needles");
  } catch (e) { console.log("test476 crashed:", false); console.error(e); process.exit(1); }
})();
