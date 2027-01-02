// "In stock only" on Blanks: it lists just what has something other than 0 on hand, and says how much it leaves out. (What
// Count stock lists is test801's.) Real page, API and database (testlib/stock-page.js); every name is invented.
process.env.TZ = "UTC";
const { ok } = require("./testlib/check");
const { budgetShop } = require("./testlib/budget-shop.js");

// A page that waits for an answer nobody gives would end the test early, looking as if it passed.
let ended = false;
process.on("exit", () => { if (!ended) ok("the test ran to its end", false); });

(async () => {
  const S = await budgetShop({ products: 4 }), { d1, db } = S;
  d1._raw.exec("DELETE FROM ready_to_ship; DELETE FROM product_blank_links; DELETE FROM blanks");
  // name, { color: { size: on hand } }
  const blank = async (name, colors, more = {}) => {
    const id = (await db.createBlank(d1, { name, productType: "cap", vendor: "Sample Supply", ...more, colors: Object.entries(colors).map(([color, sizes]) => ({ color, images: [],
      sizes: Object.keys(sizes).map(size => ({ size, purchasePrice: 0, quantity: 0 })) })) })).id;
    for (const [color, sizes] of Object.entries(colors)) for (const [size, n] of Object.entries(sizes))
      d1._raw.run("UPDATE blank_sizes SET quantity = ?, purchasePriceCents = 400 WHERE blankId = ? AND color = ? AND size = ?", [n, id, color, size]);
    return id;
  };
  const tee = await blank("Alpha tee", { Navy: { S: 5, M: 0, L: 2 }, Black: { S: 0, M: 0 } });
  d1._raw.run("UPDATE blanks SET color = 'Black' WHERE id = ?", [tee]);   // a blank from before each held many colors has one of its own
  const empty = await blank("Beta tee", { White: { S: 0, M: 0 } });
  const minus = await blank("Gamma tee", { Red: { M: -3, L: 0 } });
  const held = await blank("Delta tee", { Green: { OSFA: 4 } });
  const old = await blank("Epsilon tee", { Grey: { M: 6, L: 0 } });
  await db.setBlankArchived(d1, old, true);
  // All four of Delta's pieces are set aside for an order whose blanks came in.
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", held, "Green", "OSFA");
  await db.insertOrder(d1, { orderId: "S-0", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" },
    [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 4, unitPrice: 20, lineTotal: 80 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = 'S-0'");
  const qty = (id, color, size) => d1.q("SELECT quantity q FROM blank_sizes WHERE blankId = ? AND color = ? AND size = ?", id, color, size)[0].q;
  const moves = () => d1.q("SELECT blankId, color, size, qtyDelta q FROM inventory_movements WHERE kind = 'adjust' ORDER BY id");

  const act = async (b) => S.admin({ org: "club", ...b }, { warm: true });

  const { w, d, wait, settled, sent } = await require("./testlib/stock-page")(S);
  const $ = (id) => d.getElementById(id);
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const tick = (id, on) => { $(id).checked = on; fire($(id), "change"); };
  const search = (id, text) => { $(id).value = text; fire($(id), "input"); };

  console.log("=== Blanks ===");
  await w.renderAdminBlanks($("app"));
  await wait(() => d.querySelector("[data-blank-row]"));
  const listed = () => [...d.querySelectorAll("[data-blank-row]")].map(tr => Number(tr.dataset.blankRow)).sort((a, b) => a - b).join();
  const ids = (...list) => list.sort((a, b) => a - b).join();
  const cells = (id) => [...d.querySelectorAll(`[data-blank-row="${id}"] .blank-size-cell`)].map(c => c.textContent.split(" · $")[0].split(" · —")[0].trim()).join(", ");
  const colors = (id) => [...d.querySelectorAll(`[data-blank-row="${id}"] td:nth-child(4) strong`)].map(c => c.textContent).join();
  const panel = () => $("blanksPanel").textContent.replace(/\s+/g, " "), note = () => $("blankHidden").textContent;
  const before = $("blanksPanel").innerHTML;
  ok("it is off at first: every size, color and blank in use is listed, and nothing is said", $("blankInStock").checked === false && listed() === ids(tee, empty, minus, held) &&
    /^S: 5.*M: 0/.test(cells(tee)) && colors(tee) === "Navy,Black" && note() === "" && $("blankShowHidden").hidden && /Total held inventory value: \$32\.00/.test(panel()) && !/below 0/.test(panel()));
  ok("the box is named by its label, and the note is a status a screen reader says", $("blankInStock").labels[0].textContent.trim() === "In stock only" && $("blankHidden").getAttribute("role") === "status");
  tick("blankInStock", true);
  ok("ticked: sizes with 0 are gone, then a color with none left, then a blank with none left", listed() === ids(tee, minus, held) && cells(tee).replace(/ · avg.*?(?=,|$)/g, "") === "S: 5, L: 2" && colors(tee) === "Navy");
  ok("a size below 0 is listed, and marked", /M: -3 · below 0/.test(cells(minus)) && !/L: 0/.test(cells(minus)));
  ok("a size whose pieces are all set aside is listed: they are still on the shelf", /OSFA: 4 · 4 set aside/.test(cells(held)));
  ok("it says what is hidden: 6 sizes, with 2 whole colors and 1 whole blank among them", /Hidden, with 0 on hand: 6 sizes, leaving out 2 whole colors and 1 whole blank\./.test(note()));
  ok("…that 1 size is below 0", /1 size is below 0/.test(note()));
  ok("…and that an archived blank holds 6 pieces that are not listed or in the total", /Not listed or in the totals: 1 archived blank with 6 pieces on hand\. Tick Show archived to see it\./.test(note()));
  ok("the value is the same as without it, and with archived stock left out isn't called the total", /Held value \(archived blanks not included\): \$32\.00 \(8 units\)/.test(panel()) && !/Total held/.test(panel()));
  tick("blankShowArchived", true);
  ok("with Show archived as well, the archived stock is listed and the total is the total again", listed() === ids(tee, minus, held, old) && /Total held inventory value: \$56\.00 \(14 units\)/.test(panel()) && !/archived/.test(note()));
  tick("blankShowArchived", false);

  search("blankSearch", "black");
  ok("searching a color that is out of stock finds nothing, and says sizes are hidden", listed() === "" && /Nothing in stock matches/.test(panel()) && /Hidden/.test(note()) && !$("blankShowHidden").hidden);
  search("blankSearch", "navy");
  ok("searching one in stock finds its blank, counting only that search's hidden sizes", listed() === ids(tee) && /Hidden, with 0 on hand: 3 sizes, leaving out 1 whole color\./.test(note()) && /Matching blanks' held value: \$28\.00/.test(panel()));
  search("blankSearch", "<img src=x onerror=alert(1)>");
  ok("what is typed never becomes part of the page", !$("blanksPanel").querySelector("img") && /Nothing in stock matches/.test(panel()));
  search("blankSearch", "");
  d1._raw.exec(`UPDATE blank_sizes SET reorderPoint = 3 WHERE blankId = ${tee} AND color = 'Navy' AND size = 'M'; UPDATE blank_sizes SET reorderPoint = 9 WHERE blankId = ${held}`);
  await w.refreshBlanks_($("app"));
  $("blankGroup").value = "low"; fire($("blankGroup"), "change");
  ok("with Below reorder point: a blank low on a size still listed, not one low only on a hidden size", listed() === ids(held));
  tick("blankInStock", false);
  ok("…which is there without it", listed() === ids(tee, held));
  $("blankGroup").value = ""; fire($("blankGroup"), "change");
  tick("blankInStock", true);

  w.blankEdit(tee);
  await wait(() => d.querySelector(".admin-modal [data-sf=size]"));
  ok("Edit opens the whole blank, hidden sizes too, so saving it loses none", d.querySelectorAll(".admin-modal [data-sf=size]").length === 5);
  d.querySelector(".admin-modal").remove();
  await w.renderAdminBlanks($("app"));
  await wait(() => d.querySelector("[data-blank-row]"));
  ok("coming back to Blanks keeps it on, like the search and Show archived", $("blankInStock").checked && listed() === ids(tee, minus, held) && /Hidden/.test(note()));
  $("blankShowHidden").click();
  ok("Show hidden sizes turns it off, lists everything and puts the keyboard on the box", !$("blankInStock").checked && listed() === ids(tee, empty, minus, held) && note() === "" && $("blankShowHidden").hidden && d.activeElement === $("blankInStock"));
  d1._raw.exec("UPDATE blank_sizes SET reorderPoint = NULL");
  await w.refreshBlanks_($("app"));
  ok("…exactly as it was before", $("blanksPanel").innerHTML.replace(/ class="row-flash"/g, "") === before);

  d1._raw.exec("UPDATE blank_sizes SET quantity = 0");
  await act({ action: "countBlankStock", rows: [{ blankId: tee, color: "Navy", size: "S", counted: 1, onHand: 0 }] });
  await act({ action: "countBlankStock", rows: [{ blankId: tee, color: "Navy", size: "S", counted: 0, onHand: 1 }] });   // through the API, so the page's copy is renewed
  await w.refreshBlanks_($("app"));
  tick("blankInStock", true);
  ok("nothing in stock at all: it says so", /No blanks are in stock/.test(panel()) && !$("blankShowHidden").hidden);

  console.log("=== The notes and totals in odd cases ===");
  d1._raw.exec("DELETE FROM order_items; DELETE FROM blanks");
  const short = await blank("Zeta tee", { Navy: { XL: 3, S: -1 }, Teal: { OSFA: 0 } });
  const legacy = await blank("Eta tee", { "": { S: 7 } });
  d1._raw.run("UPDATE blanks SET color = 'Crimson' WHERE id = ?", [legacy]);
  const gone = await blank("Theta tee", { Lime: { S: 5, M: -5 } });
  await db.setBlankArchived(d1, gone, true);
  await db.setBlankLink(d1, "club", "p1", "", "OSFA", short, "Teal", "OSFA");
  await db.insertOrder(d1, { orderId: "S-1", orgId: "club", customerName: "Pat Example", contact: "", paymentMethod: "Check", placedAt: "2026-11-02T12:00:00Z" },
    [{ productId: "p1", name: "Cap", type: "cap", size: "OSFA", qty: 4, unitPrice: 20, lineTotal: 80 }]);
  d1._raw.exec("UPDATE order_items SET blankOrderedAt = '2026-11-03', blankReceivedAt = '2026-11-04' WHERE orderId = 'S-1'");
  await act({ action: "countBlankStock", rows: [{ blankId: short, color: "Navy", size: "XL", counted: 4, onHand: 3 }] });   // through the API: the page's copy is renewed
  await act({ action: "countBlankStock", rows: [{ blankId: short, color: "Navy", size: "XL", counted: 3, onHand: 4 }] });
  tick("blankInStock", false);
  await w.refreshBlanks_($("app"));
  const line = (id) => d.querySelector(`[data-blank-row="${id}"] td:nth-child(4) > div:last-child`).textContent, full = line(short);
  tick("blankInStock", true);
  ok("pieces set aside that the system doesn't have: the blank's own total still has them, and the note says so", /2 units · 4 set aside/.test(full) && line(short) === full && /4 pieces set aside for orders are of hidden sizes, though none are on hand/.test(note()));
  ok("an archived blank's size below 0 is said, not taken off its pieces", /1 archived blank with 5 pieces on hand and 1 size below 0/.test(note()));
  search("blankSearch", "crimson");
  ok("a blank with a color of its own, from before blanks held many, is found by it", listed() === ids(legacy) && /^In stock only hides nothing\./.test(note()));
  search("blankSearch", "teal");
  ok("a blank with stock found only by a hidden color: the note says it is left out too, and nothing of a size it doesn't list", listed() === "" && /1 blank with stock is left out as well/.test(note()) && !/below 0, which/.test(note()));
  search("blankSearch", "");

  ended = true;
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); ok("test797 crashed", false); process.exit(1); });
