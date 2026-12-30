/**
 * Setup status — what a fresh install still needs, for Settings → Global settings → Setup status.
 *
 * A new install works with almost nothing configured, and most missing pieces fail quietly (no
 * email is sent, a picture can't be uploaded, a card payment isn't recorded). This list makes them
 * visible. It reports ONLY whether each thing is set — never a value: no key, token, passphrase or
 * id leaves this function, and the provider names it mentions ("Resend") are not secrets.
 *
 * setupStatus(env, settings) is pure: `env` is the Worker's environment, `settings` is what the
 * caller read from the database ({ business, salesTax, locale, …, migrations: the database updates it hasn't
 * had, from migrationCheck.js; carrier: orders.js carrierView_; customDesign: whether a shown product takes the customer's own design }). Each item is
 *   { key, label, ready, level, affects, note }
 *     level:   "required" (the site doesn't work without it), "recommended" (something visible is
 *              missing), or "optional" (a service you may not want)
 *     affects: one line on what works or doesn't
 *     note:    extra detail when half-configured, or which provider is in use ("" otherwise)
 * No imports, so every test harness can load it on its own.
 */

const set = (v) => v != null && String(v).trim() !== "";
// The placeholder hostConfig.js falls back to when ROOT_DOMAIN isn't set.
const PLACEHOLDER_ROOT = "example.com";
// The send-agent relay refuses a shorter token (functions/api/agent.js).
const MIN_AGENT_TOKEN = 32;

export function setupStatus(env, settings) {
  env = env || {};
  const { business = {}, salesTax = {}, locale = {}, payments = null, mailbox = null, migrations = null, customDesign = false, carrier = null } = settings || {};
  const items = [];
  const add = (key, label, level, ready, affects, note) => items.push({ key, label, level, ready: !!ready, affects, note: note || "" });
  // The database: bound, and (when the caller could tell — migrationCheck.js) with every migration this code needs.
  // `migrations` is { pending: [names], note } or null.
  const pending = (migrations && Array.isArray(migrations.pending)) ? migrations.pending : [];
  const addDatabase = () => add("database", "Database", "required", !!(env.DB && typeof env.DB.prepare === "function") && !pending.length,
    "Everything: orders, shops, products, settings.", pending.length ? (migrations.note || pending.length + " database updates haven't been applied.") : "");
  // The desktop edition (hostConfig.js isDesktopEdition, repeated so this file keeps no imports): no
  // domain, email, buckets or online services to set up — the desktop program provides the
  // database, the files and the secrets itself — so only what the person running it must fill in.
  if (String(env.EDITION || "").trim().toLowerCase() === "desktop") {
    addDatabase();
    addBusiness_(add, business, env);
    addPaymentDetails_(add, business, payments);
    addSalesTax_(add, salesTax);
    addTimeZone_(add, locale, env);
    addSetupQuestions_(add, settings);
    return items;
  }

  const root = String(env.ROOT_DOMAIN || "").trim().toLowerCase();
  add("rootDomain", "Root domain", "required", set(root) && root !== PLACEHOLDER_ROOT,
    "Which addresses are the admin and the shops, and the links in emails. Without it only the placeholder example.com is recognised.",
    set(root) ? "" : "ROOT_DOMAIN is not set. On a site installed with the Deploy to Cloudflare button, connect your domain under Your domain, above.");

  addDatabase();

  // The Stripe key is no longer a fallback (one secret mustn't double as another): an install that had only that runs
  // `npm run setup`, which makes SIGNING_SECRET. Links it sent before then stop working.
  const signing = set(env.SIGNING_SECRET), signingFallback = set(env.LINK_SIGNING_SECRET) || set(env.QUOTE_SIGNING_SECRET);
  add("signingSecret", "Signing secret", "required", signing || signingFallback,
    "Signs carrier shipping quotes and the short-lived links that open receipts and design files. Without one, those are refused.",
    signing ? "" : signingFallback ? "SIGNING_SECRET is not set; an older fallback secret is being used instead. Set SIGNING_SECRET."
      : "SIGNING_SECRET is not set. Run `npm run setup` (it makes one and saves it as a secret on the Worker); links sent before then stop working.");
  // One the site made itself and keeps in the database (src/worker.js withSigningSecret, which says so in
  // SIGNING_SECRET_FROM_DB): it works, but anyone with a copy of the database could sign links with it.
  if (signing && env.SIGNING_SECRET_FROM_DB === true) {
    add("signingSecretStored", "Signing secret kept in the database", "recommended", false,
      "Links work, but anyone with a copy of the database (a backup, an export) could sign them too.",
      "Connect your domain under Your domain, above: that saves it as a secret on the Worker and removes the database copy. On a site installed from the command line, run `npm run setup`.");
  }

  const resend = set(env.RESEND_API_KEY), cfBinding = !!(env.EMAIL && typeof env.EMAIL.send === "function");
  const cfToken = set(env.CF_EMAIL_API_TOKEN), cfAccount = set(env.CF_ACCOUNT_ID);
  // The owner's own mailbox (Global settings → Email, db.js getEmailMailbox) replaces the hosted services.
  const own = !!(mailbox && mailbox.via === "mailbox");
  const ownReady = own && set(mailbox.host) && set(mailbox.from) && !!mailbox.passwordSaved && set(env.VENDOR_CREDENTIALS_KEY);
  add("email", "Email", "recommended", own ? ownReady : resend || cfBinding || (cfToken && cfAccount),
    "Order confirmations, design proofs, shipped notices and the morning roll-up. Without a provider no email is sent at all, and the morning roll-up email is skipped.",
    own ? (ownReady ? "Sending through your own mailbox (" + mailbox.from + ")." : !set(env.VENDOR_CREDENTIALS_KEY) ? "Your own mailbox is chosen, but VENDOR_CREDENTIALS_KEY isn't set, so its password can't be read." : "Your own mailbox is chosen but not complete — finish it under Global settings → Email.")
    : resend ? "Sending through Resend." : cfBinding ? "Sending through Cloudflare Email Service (binding)." : (cfToken && cfAccount) ? "Sending through Cloudflare Email Service (API token)."
      : cfToken ? "CF_EMAIL_API_TOKEN is set but CF_ACCOUNT_ID is not — both are needed." : "Set RESEND_API_KEY, or CF_EMAIL_API_TOKEN with CF_ACCOUNT_ID. The sending domain must also be verified with the provider (this page can't check that).");

  // File storage (Cloudflare R2) is optional: an install without it works, minus uploads. The one
  // case worth a nudge is a pictures bucket that is there but has no public address yet.
  const NO_STORAGE = "No file storage on this install. To add it, switch on R2 in the Cloudflare dashboard and run `npm run setup` again.";
  const imagesBucket = !!env.IMAGES, publicBase = set(env.R2_PUBLIC_BASE);
  add("images", "Images bucket", imagesBucket && !publicBase ? "recommended" : "optional", imagesBucket && publicBase,
    "Uploading product and shop pictures, and pictures customers attach to a design approval. Without it, products have no pictures.",
    imagesBucket && publicBase ? "" : !imagesBucket ? NO_STORAGE : "R2_PUBLIC_BASE (the bucket's public address) is not set, so uploads are refused.");
  add("receipts", "Receipts bucket", "optional", !!env.RECEIPTS, "Attaching receipts to expenses and vendor invoices to stock received (private files).", env.RECEIPTS ? "" : NO_STORAGE);
  add("designs", "Designs bucket", "optional", !!env.DESIGNS, "Embroidery design files and files attached to order lines (private files).", env.DESIGNS ? "" : NO_STORAGE);

  addBusiness_(add, business, env);
  addPaymentDetails_(add, business, payments);
  addSalesTax_(add, salesTax);
  addTimeZone_(add, locale, env);

  const sk = set(env.STRIPE_SECRET_KEY), wh = set(env.STRIPE_WEBHOOK_SECRET);
  add("stripe", "Card payments (Stripe)", "optional", sk && wh,
    "Paying by card at checkout and the payment links you email. Without it, Card isn't offered.",
    sk && wh ? "" : sk ? "The key is set but STRIPE_WEBHOOK_SECRET is not: cards can be charged, but the payments are not recorded on their orders." : wh ? "STRIPE_WEBHOOK_SECRET is set but STRIPE_SECRET_KEY is not." : "");

  add("shippo", "Carrier shipping (Shippo)", "optional", set(env.SHIPPO_API_KEY),
    "Shipping rates at checkout, buying labels, and the daily tracking check. Without it, shops offer pickup and flat-fee delivery only.",
    [carrier && carrier.carrierProblem === "refused" ? "Shippo refused the saved key, so customers aren't offered Shipping." : carrier && carrier.carrierProblem === "zip" ? "The ship-from address has no ZIP, so customers aren't offered Shipping." : "",
      carrier && (carrier.shippingOnlyShops || []).length ? "Shipping is the only delivery option of " + carrier.shippingOnlyShops.join(", ") + ", so customers can't order there. Add local pickup or a custom option to it." : ""].filter(Boolean).join(" "));

  // Checkout checks the raw secret for truthiness (turnstileEnabled), including stray spaces.
  const tsSecret = !!env.TURNSTILE_SECRET_KEY, tsSite = set(env.TURNSTILE_SITE_KEY);
  const blocked = tsSecret && (!tsSite || !set(env.TURNSTILE_SECRET_KEY));
  add("turnstile", "Bot check on orders (Turnstile)", blocked ? "required" : "optional", tsSecret && !blocked,
    "Refuses orders placed by scripts. Without it, order submission is only rate-limited.",
    tsSecret && !set(env.TURNSTILE_SECRET_KEY) ? "TURNSTILE_SECRET_KEY contains only spaces. Replace it or remove it before taking orders." :
    tsSecret && tsSite ? "" : tsSecret ? "TURNSTILE_SECRET_KEY is set without TURNSTILE_SITE_KEY: the check can't be shown, so EVERY order is refused. Set the site key or remove the secret."
      : tsSite ? "TURNSTILE_SITE_KEY is set without TURNSTILE_SECRET_KEY, so the check is off." : "");

  // A product that takes the customer's own design lets anyone on its shop page upload a file (customer-design.js).
  // Without the bot check only the per-address and per-shop limits stand in front of storage: worth a nudge.
  if (customDesign) {
    add("turnstileUploads", "Bot check on customer design uploads", "recommended", tsSecret && !blocked,
      "Refuses design uploads from scripts on products that take the customer's own design.",
      tsSecret && !blocked ? "" : "A product takes the customer's own design, but the bot check (Turnstile) is off: uploads are only limited per address and per shop. Set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY.");
  }

  const team = set(env.ACCESS_TEAM_DOMAIN), aud = set(env.ACCESS_AUD);
  add("access", "Cloudflare Access for the admin", "optional", team && aud,
    "Cloudflare's own sign-in in front of the admin, on top of each user's. Without it, each user's email, password and two-step code are the sign-in.",
    team && aud ? "" : (team || aud) ? "Only one of ACCESS_TEAM_DOMAIN / ACCESS_AUD is set, so Access is not being checked." : "");

  const cdBase = set(env.CF_API_TOKEN) && set(env.CF_ACCOUNT_ID) && set(env.CF_ZONE_ID);
  const cdTarget = set(env.CF_WORKER_NAME) || set(env.CF_PAGES_PROJECT);
  add("customDomains", "Automatic hostnames for new shops", "optional", cdBase && cdTarget,
    "Attaching a new shop's address when you create it. Without it, add each shop's hostname by hand.",
    cdBase && cdTarget ? "" : (set(env.CF_API_TOKEN) || set(env.CF_ZONE_ID) || cdTarget) ? "Needs all of CF_API_TOKEN, CF_ACCOUNT_ID, CF_ZONE_ID and CF_WORKER_NAME — at least one is missing." : "");

  const token = String(env.AGENT_TOKEN || "");
  add("agentRelay", "Send-agent relay", "optional", token.length >= MIN_AGENT_TOKEN && !!env.AGENT_MAILBOX,
    "Using embroidery machines from a phone or tablet, through the separate send-agent program. Not needed otherwise.",
    token && token.length < MIN_AGENT_TOKEN ? "AGENT_TOKEN is shorter than " + MIN_AGENT_TOKEN + " characters, so the relay is off." : "");

  add("cronSecret", "Manual roll-up key", "optional", set(env.CRON_SECRET),
    "Only for starting the morning roll-up by hand (POST /api/daily-digest). The scheduled roll-up doesn't need it.");

  addSetupQuestions_(add, settings);

  return items;
}

// The three settings both editions list. The desktop edition sends no email, so there the business
// profile only needs a name.
function addBusiness_(add, business, env) {
  if (String(env.EDITION || "").trim().toLowerCase() === "desktop") {
    add("business", "Business profile", "recommended", set(business.name),
      "Your business's name and address, printed on packing slips, invoices and reports. Without a name they say “Our shop”.",
      set(business.name) ? "" : "No business name yet (Business profile, below).");
    return;
  }
  const inbox = set(business.ownerEmail) || set(env.OWNER_EMAIL);
  add("business", "Business profile", "recommended", set(business.name) && inbox,
    "The name customers see and where notices to you are sent. Without a name the site says “Our shop”; without your inbox, notices go to owner@ your domain.",
    set(business.name) && inbox ? "" : !set(business.name) ? "No business name yet (Business profile, below)." : "No inbox for yourself yet (Business profile → Your inbox, below).");
}
// What customers' emails and PDF receipts print about paying and reaching you (email.js howToPay_ /
// businessBlock_): for each way to pay that's switched on, the detail it needs, and a way to contact you.
function addPaymentDetails_(add, business, payments) {
  const on = (k) => !payments || payments[k] !== false;
  const missing = [];
  if (on("check") && !set(business.mailingAddress)) missing.push("where to mail a check (Business postal address)");
  if (on("venmo") && !set(business.venmo)) missing.push("your Venmo username");
  if (on("zelle") && !set(business.zelle)) missing.push("your Zelle email or phone");
  if (!set(business.supportEmail) && !set(business.phone)) missing.push("a contact email or phone");
  add("paymentDetails", "Payment details on emails", "recommended", !missing.length,
    "How to pay and how to reach you, printed on the order emails and PDF receipts customers get.",
    missing.length ? "Missing: " + missing.join(", ") + " (Business profile, below). Turn off a payment method you don't take under Payment methods." : "");
}
function addSalesTax_(add, salesTax) {
  const rate = Number(salesTax.rateBps) || 0, home = set(salesTax.jurisdiction);
  add("salesTax", "Sales tax", "recommended", rate > 0 && home,
    "Whether sales tax is collected on orders and shown in the reports.",
    rate > 0 && home ? "" : rate > 0 ? "A rate is set but no home state, so no order counts as out of state." : "No rate is set, so no sales tax is collected. Leave it this way only if you don't collect any.");
}
function addTimeZone_(add, locale, env) {
  const desktop = String(env.EDITION || "").trim().toLowerCase() === "desktop";
  add("timeZone", "Time zone", "recommended", set(locale.timeZone) || set(env.TIMEZONE),
    desktop ? "The dates and times printed on orders and reports." : "The hour the morning roll-up arrives and the dates printed in emails.",
    set(locale.timeZone) ? "" : set(env.TIMEZONE) ? "Using the TIMEZONE variable." : "Not set, so UTC is used (Region, below).");
}

// Get started (phase 11): the setup questions, answered (applied) or skipped. Optional, so it never sends anyone to
// Global settings on sign-in. Only when the caller read the questions' state (`setupWizard`: null when never started;
// { appliedAt, dismissedAt, startedAt } otherwise).
function addSetupQuestions_(add, settings) {
  if (!settings || !Object.prototype.hasOwnProperty.call(settings, "setupWizard")) return;
  const w = settings.setupWizard || {};
  const applied = set(w.appliedAt), skipped = set(w.dismissedAt);
  add("setupQuestions", "Setup questions", "optional", applied || skipped,
    "A few questions about your shop that turn on only what you use and fill in the main settings.",
    applied ? "" : skipped ? "Skipped. You can answer them any time under Settings → Setup questions."
      : set(w.startedAt) ? "Started but not applied yet. Finish them under Settings → Setup questions." : "Not answered yet. Open Settings → Setup questions.");
}

// Counts for a one-line summary: how many required / recommended things are still missing.
export function setupSummary(items) {
  const missing = (level) => items.filter(i => i.level === level && !i.ready).length;
  return { required: missing("required"), recommended: missing("recommended"), optional: missing("optional"), total: items.length };
}

// Three separate questions. A working checkout never counts as backup evidence.
// Probe by shop with idx_orders_org. A newer order in a now-closed shop
// must not hide the test for another shop. Imports do not exercise checkout.
export async function setupMilestones(env,items,now=Date.now()) {
  if(String(env.EDITION||"").trim().toLowerCase()==="desktop") return null;
  const preview=items.some(i=>i.key==="database" && i.ready);
  const missing=items.filter(i=>!i.ready && (i.level==="required" || ["business","paymentDetails","timeZone"].includes(i.key)))
    .map(i=>i.label);
  let checkout=false, hasShop=false;
  try {
    const shop=await env.DB.prepare("SELECT 1 FROM orgs WHERE ready=1 LIMIT 1").first();
    hasShop=!!shop;
    if(shop) {
      checkout=!!await env.DB.prepare(`SELECT 1 FROM orgs s WHERE s.ready=1 AND EXISTS (
        SELECT 1 FROM orders o WHERE o.orgId=s.orgId AND o.voidedAt IS NULL
          AND o.source='' AND o.placedAt<=?
      ) LIMIT 1`).bind(new Date(now).toISOString()).first();
    }
  } catch { /* No positive evidence if the schema or database is unavailable. */ }
  if(!hasShop) missing.push("Open a shop when its catalog is ready");
  else if(!checkout) missing.push("Place a test order in the open shop");
  if((env.STRIPE_SECRET_KEY || env.STRIPE_WEBHOOK_SECRET) && !items.some(i=>i.key==="stripe" && i.ready))
    missing.push("Complete card setup or disconnect unused Stripe credentials");
  let health;
  try {
    const object=await env.BACKUP_HEALTH?.get("website-backup-health.json");
    if(object && object.size<=2048) health=await object.json();
  } catch { /* No stale positive result when evidence cannot be read. */ }
  const valid=t=>Number.isSafeInteger(t) && t>0 && t<=now;
  const fresh=t=>valid(t) && now-t<=30*3600000;
  const date=t=>valid(t) ? new Date(t).toISOString().slice(0,16).replace("T"," ")+" UTC" : "No record";
  const {checked,database,files,filesConfigured,drill,ok}=health||{};
  const monitor=fresh(checked), sql=monitor && fresh(database) && database<=checked;
  const inventory=sql && filesConfigured===true && files===database;
  const restore=valid(drill) && drill<=checked;
  return [
    {label:"Preview",ready:preview,details:[preview ? "Database ready for setup." : "Check the database and pending updates."]},
    {label:"Ready to sell",ready:preview && !missing.length,details:missing.length ? missing :
      ["Order recorded for an open shop. Check payment, tax and delivery settings for each shop."]},
    {label:"Recoverable",ready:inventory && restore && ok===true,details:[
      "Database export: "+date(database)+(sql ? "" : ". Check the nightly backup schedule."),
      "Matching file inventory: "+date(files)+(inventory ? "" : filesConfigured ? ". Check the latest file copy." : ". Configure file backups."),
      "Independent check: "+date(checked)+(monitor ? (ok===true ? "" : ". Review the failed check.") :
        valid(checked) ? ". The monitor stopped reporting." : ". Connect the backup monitor and enable both schedules."),
      "Owner restore drill: "+date(drill)+(restore ? "" : ". Restore a sample order, receipt and design.")
    ]}
  ];
}
