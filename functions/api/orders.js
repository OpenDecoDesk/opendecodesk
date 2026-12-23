/**
 * Order management backed by Cloudflare D1.
 *
 * All data reads and writes go directly to D1 (env.DB). Transactional
 * email is sent by functions/_lib/email.js.
 *
 * Security model:
 *   - Admin actions only work from the admin subdomain
 *   - Order submission only works from org subdomains (or root domain)
 *   - The admin passphrase / session token is validated by requireAdmin()
 *   - Prices are recalculated server-side from D1 (priceItem()), never trusted from client
 */

import { classifyHost, rootDomain, adminSubdomains, isDesktopEdition, desktopLockedFeatures, desktopSuppliersOn, desktopEmailOn, DESKTOP_AUTO_OFF_FEATURES } from "../_lib/hostConfig.js";
import { getUpdateCheckSetting, buildUpdateCheckSetting, updateCheckStatus, updateCheckOff, runUpdateCheck } from "../_lib/updateCheck.js";
import { selfUpdateStatus, connectSelfUpdate, disconnectSelfUpdate, startSelfUpdate, stepSelfUpdate, cancelSelfUpdate } from "../_lib/selfUpdate.js";
import { getCatalogData, invalidateCatalogVersionCache } from "../_lib/catalogCache.js";
import { validateOrgFields, validateProductImages, cleanImageUrl, PRODUCT_ID_RE } from "../_lib/catalogValidation.js";
import { requireAdmin, adminActor, adminUser, adminCan } from "../_lib/adminAuth.js";
import { ACTION_PERM, stageFn } from "../_lib/permissions.js";
import { copyVendorImage } from "../_lib/vendorImages.js";
import { countStitches } from "../_lib/stitchCount.js";
import { scanOrphanImages, deleteOrphanImages } from "../_lib/orphanImages.js";
import { searchPsCompanies, getPsEndpoints, fetchVendorProduct, PS_OVERRIDES, psSendPO } from "../_lib/promostandards.js";
import { vendorLogFetch, listVendorApiLog, getVendorApiLogEntry } from "../_lib/vendorLog.js";
import { supplierConnection, supplierShipMethods, supplierShipTo, planSupplierOrder, checkSupplierShipments, supplierOrderApprovalCheck, supplierOrderCovers } from "../_lib/supplierOrders.js";
import { encryptVendorCredentials, decryptVendorCredentials, vendorCredentialsReady } from "../_lib/vendorCredentials.js";

// Color price groups sent with a product (migrations/0064): checked against the product's pricing mode,
// sizes and garment colors (as sent, else as stored), and turned into cents on body.colorGroupsCents.
// Returns an error message or "".
function colorGroupsProblem_(body, before) {
  if (body.colorGroups === undefined) return "";
  const pick = (k) => body[k] !== undefined ? body[k] : (before ? before[k] : undefined);
  const product = { pricingMode: pick("pricingMode"), sizePricing: pick("sizePricing") || {}, garmentColors: pick("garmentColors") || [] };
  if ((body.colorGroups || []).length && !(pick("configurable") && product.garmentColors.length)) return "Color price groups are for products customers pick a garment color on.";
  const r = cleanColorGroups_(body.colorGroups || [], product);
  if (r.error) return r.error;
  body.colorGroupsCents = r.groups;
  return "";
}

// Vendor-price changes (cents, from writeBlankColors_) in dollars for the audit log.
const vendorPriceAudit_ = (list) => (list || []).slice(0, 200).map(c => ({ color: c.color, size: c.size,
  from: c.from == null ? null : c.from / 100, to: c.to == null ? null : c.to / 100 }));
import { checkShippedDeliveries, checkBlankShipments } from "../_lib/deliveryCheck.js";
import { ensureOrgDomain, getOrgDomainStatus } from "../_lib/customDomain.js";
import { setupStatus, setupSummary } from "../_lib/setupStatus.js";
import { pendingMigrations, pendingMigrationsNote } from "../_lib/migrationCheck.js";
import { connectCloudflare, cloudflareTokenLink, workersDevParts } from "../_lib/cloudflareSetup.js";
// Service keys set from the app (Get started, phase 11): checked with each service, saved as Worker secrets, never in D1.
import { serviceKeysStatus, saveServiceKeyValue, removeServiceKeyValue, SERVICE_KEY_SERVICES } from "../_lib/serviceKeys.js";
import { checkCurrentPassword, actionConfirmed } from "../_lib/adminAuth.js";
import { getUserById } from "../_lib/db.js";
import { rateLimited, rateLimitResponse, rateLimitReserve, rateLimitRelease } from "../_lib/rateLimit.js";
import { setOrgAccess, shopAccessCodeHash, checkShopAccessCode, signShopAccessToken, shopAccessCookieHeader, shopAccessDenied, normalizeShopAccessCode,
  shopAccessLimits } from "../_lib/db.js";
import { readInvoiceWithAi } from "../_lib/invoiceAi.js";
import { jsonResponse, featureOffResponse, signOrderToken, emailCodesReady, emailCodeFor, checkEmailCode, signEmailProof, hasEmailProof, fetchWithTimeout } from "../_lib/http.js";
import { isRealDay } from "../_lib/days.js";
import {
  getAllOrgs, getOrgById, createOrg, updateOrg, cleanDeliveryOptions, setOrgDeliveryOptions, defaultDeliveryOptions, cleanShippingAddress, stagePrereqError, stageTimeError, shopTime_, ORDER_DATE_FIELDS, orderDatesError, setOrderDates, whyNotCompletable_, getSystemIssues, clearSystemIssues,
  getProductsByOrg, getProductsByIds, priceLookups, productShipWeightOz, createProduct, updateProduct, setProductVisible,
  getGlobalSettings, setGlobalSettings, getMachineSettings, setMachineSettings, getPayOnDeliveryRule, setOrderPayOnDelivery,
  payOnDeliveryRule, net30Rule,
  getTerms, buildTermsSettings, setTerms, setOrderTerms, acceptOrderPo, getUnpaidPoReport, net30Cleared,
  net30HoldReady, newNet30ConfirmToken, clearNet30ConfirmLink, checkNet30ConfirmToken, confirmNet30Hold, refuseNet30Hold, NET30_CONFIRM_TTL_DAYS,
  checkInGarments, listGarmentCheckins, undoGarmentCheckin, OWN_GARMENTS_WAIVER_MAX, OWN_GARMENTS_OFF_MESSAGE, GARMENT_CONDITIONS,
  getShipFromAddress, setShipFromAddress, shipFromMissing, getBusinessProfile, setBusinessProfile, getLocaleSettings, setLocaleSettings, FEATURES, getFeatures, setFeatures, resolveTimeZone, localDayEndInstant, dayStamp_, setOrdersCompleted, getShippedAwaitingDelivery,
  getBoxPresets, setBoxPresets,
  addShippingPaidAmount, setShippingPaidAmount,
  getAllInventory, createInventoryItem, updateInventoryItem, deleteInventoryItem,
  getAllBlanks, createBlank, updateBlank, deleteBlank, mergeBlanks, getBlanksToOrder, getFreeShippingCandidates, getBlankLowStock, getVendorShipping, vendorShippingFor, listVendors, saveVendor, deleteVendor, resolveVendorName, ensureVendor, recordRestockOrder, listRestockOrders, cancelRestockOrder, importBlanksCsv, importProductsCsv, IMPORT_MAX_ROWS, importOrdersCsv,
  listThreads, createThread, updateThread, deleteThread, importThreadChart,
  listSpoolSizes, saveSpoolSize, deleteSpoolSize, saveThreadInventory, deleteThreadInventory,
  listNeedleSizes, saveNeedleSize, deleteNeedleSize, listNeedleTypes, saveNeedleType, deleteNeedleType, needleTypeExists,
  listProductCategories, saveProductCategory, deleteProductCategory, getCategoryPackMap, setProductOrder, setProductVersion, copyProductsFromOrg,
  sendOrderInvoice, getOrderInvoiceByOrder,
  listHoops, createHoop, updateHoop, deleteHoop,
  listLocations, saveLocation, deleteLocation,
  listProductGraphicImages, setProductGraphicImage, deleteProductGraphicImage, moveProductGraphicImage, getProductLocationBaseImages,
  listGraphics, getGraphic, createGraphic, updateGraphic, GRAPHIC_SHOW_ON, graphicGlobalProblem, setProductGraphicColorBlocked, deleteGraphic,
  getTierPrices, setTierPrices, setOrgReorderQr, setOrgReorderQrTransfer,
  listTransfers, createTransfer, updateTransfer, deleteTransfer, receiveTransferSheetOnce, transferSheetShares, SHEET_PCT_TOLERANCE,
  getTransferSheet, editTransferSheet, transferSheetLabel,
  writeOffTransfers, setTransferCounts, getTransferMovements, voidTransferMovement, transferMovementVoidable, restoreTransferMovement, getTransferMovementById, getTransferRestoreBlocker, transferMovementMonth, getTransferValuation, getTransferValuations, getTransferCogs,
  getTransferQueue, setTransferReceived, getGangSheet, makeTransferLine, setTransfersApplied, lineHasEmbroidery, refreshOrderLinesFromCatalog,
  getRunQueue, setDecorationStarted, makeDecoratedLine, getDecorationTypes, getDecorationPricing, buildDecorationSettings,
  listDigitizingJobs, saveDigitizingJob, deleteDigitizingJob,
  listDesigns, getDesign, saveDesign, deleteDesign, listDesignVersions, addDesignVersion, updateDesignVersionThreads, setProductDesign,
  listProductDesigns, setProductDesigns, listOrderItemDesigns, addOrderItemDesign, getCatalogIssues, getBlankReadyByOrg,
  setMachineStitchCount, listMaintenanceTasks, saveMaintenanceTask, deleteMaintenanceTask, recordMaintenance, getMaintenanceLog,
  listDesignsMissingStitches, setDesignStitchCount, cleanStitchCount,
  getOrderItemFiles, addOrderItemFile, deleteOrderItemFile,
  listMachines, getMachine, saveMachine, deleteMachine, setMachineHoop, setMachineNeedle, setMachineNeedles,
  recordMachineDiscovery, getProductionQueue, getOrdersAwaitingBlanks, getPaidUnrunOrders, markItemPieceManufactured, pullStockLines, useBlanksFromStock, releaseSetAsideStock, getBlankReservations,
  getLineBlankChoices, setLineBlank, blankStandsInProblem_,
  addBlankShipment, updateBlankShipment, deleteBlankShipment, getBlankShipmentsForOrder,
  listAbortReasons, createAbortReason, updateAbortReason, deleteAbortReason,
  listActiveRuns, startProductionRun, startHooping, markHoopingDone, completeProductionRun, getRunStats, RUN_ISSUE_KINDS, abortProductionRun, getRunReportByDesign,
  getBlankLinks, setBlankLink, deleteBlankLink,
  getOrdersByOrg, getOrdersPage, getOpenOrders, getOpenOrderStages, getOrdersByIds, markBlanksInStock, HOME_STAGES, getOrderById, insertOrder,
  settleOrderBalance, settleOrderBalanceOnce, getOrderItemById, setOrderEmailTimestamp, setRefundShipping,
  setFulfillmentStage, setFulfillmentStages, setTrackingNumbers, getOrderInvoiceToken, getOrderInvoiceTokens,
  accountIdForMethod, cancelLineItemWithReason, cancelLinesWithReason, largeDiscountLines, getOrderDates, getLineOrderDates, setLineItemRefund,
  saveOrderItems, recalcOrderTotals,
  getOrderTotal, getOrderForShipping,
  updateOrderCustomerInfo, updateOrdersCustomerInfo,
  listCustomers, getCustomer, saveCustomer, setCustomerArchived, mergeCustomers, setOrderCustomer,
  normalizeQtyBreaks_, orderBreakQty_,
  normalizeMinQty_, cartMinQtyProblem_,
  createEstimate, getEstimate, listEstimates, saveEstimateItems, setEstimateFields, markEstimateSent, setEstimateConverted, cancelEstimate,
  listDiscountCodes, getDiscountCode, saveDiscountCode, createDiscountCodesForEmails, setDiscountCodeActive, deleteDiscountCode,
  checkDiscountCode, claimDiscountCode, releaseDiscountCodeUse,
  priceItem, CUSTOM_DESIGN_KINDS, CUSTOM_PLAIN_LOCATION, customFromConfig,
  createDesignVerifications, approvePendingDesignVerifications,
  getLatestVerificationsByOrg,
  updateOrderShipping,
  addOrderPayment, getOrderPaymentById, setOrderDiscount, setOrderLargeDiscount, orderLargeOrderCentsNow,
  getReadyToShipByOrg, getFinishedSetAside, upsertReadyToShipQty, addBlankSizes, getFinishedStock, makeForStock, setFinishedCount, getFinishedGoodsMovements,
  voidFinishedGoodsMovement, getFinishedGoodsValuation, getFinishedGoodsValuations, WRITEOFF_REASONS,
  updateOrderPlacedAt, setOrderDueDate, setOrderDueDates,
  insertAuditLog, insertAuditLogs, getAuditLog,
  getRevenueData, getDashboard, homeOrderStage, getAccountingSettings, setAccountingSettings, getSaleDateBasis, getOrderCostsNotYetSold, getOrderCostsNotYetSoldAt,
  getSalesTaxSettings, setSalesTaxSettings, setOrgTaxExemption, getSalesTaxReport,
  normalizeFundraiser_, setOrgFundraiser, getFundraisingReport, recordFundraiserPayout, listFundraiserPayouts,
  getSalesTaxRefunds, PAYMENT_METHODS, methodFromPaymentMethod, getCardPaymentsMissingFees, setPaymentFee, getSalesTaxReturn, getTaxedResalePurchases, getStripeLinkedPayments, setPaymentDate, countStripePaymentsToCheck, markStripeChecked, stripeRefsTaken,
  getDigestState, getDigestRun, getOrdersForDigest, getUnsentOwnerNotices, getFailedAdminLogins,
  ACCOUNT_TYPES, OTHER_INCOME_TYPES, listAccounts, listAccountNames, saveAccount, getAccount, getMoneyDefaults, setMoneyDefaults,
  listMoneyEntries, getMoneyEntry, saveMoneyEntry, deleteMoneyEntry, moneyEntryMonth, getMoneySummary, setPaymentAccount,
  importStatementLines, autoMatchStatement, getStatementLine, matchStatementLine, unmatchStatementLine, setStatementLineIgnored,
  getReconciliationData, setReconciled, clearReconciled, isReconciled, saveCsvMapping, previewExpenseRows, landedCostLines, spreadCents,
  SCHEDULE_C_LINES, DEDUCTION_TYPES, DEPRECIATION_METHODS, listExpenseCategories, getExpenseCategory, findExpenseCategoryByName,
  saveExpenseCategory, deleteExpenseCategory, listExpenses, getExpense, saveExpense, insertExpenses, deleteExpense, expenseMonth, getExpenseSummary,
  RECURRING_FREQUENCIES, recurringDueDates, recurringIndexAfter, listRecurringExpenses, getRecurringExpense, saveRecurringExpense, stopRecurringExpense,
  deleteRecurringExpense, recordDueRecurringExpenses, getRecurringExpensesRecorded, getRecurringExpensesForDigest, getOwnerEmailSettings, setOwnerEmailSettings, ownerNoticeKey,
  getRefundedCents, getDepositPayments, linkPaymentsToCashout, cashoutNetCents_,
  writeOffBlanks, getBlankMovements, markBlankPricesChecked, setBlankArchived, getBlankVendorPriceHistory, getProductPriceChanges, confirmProductPrices, getBlankPriceReminder, getBlanksNeedingPriceCheck, getBlankProductUses, recomputeBlankAverageCosts, planVendorBlanks, applyVendorBlanks, cleanColorGroups_, suggestColorGroups, listVendorConnections, getVendorConnectionRow, saveVendorConnection, setVendorConnectionStatus, deleteVendorConnection, linkBlanksToVendorConnection, receiveBlanksOnce, receiptGroupForKey, receiptEntryId, setBlankCounts,
  getSiteSetting, setSiteDomain,
  getPublishedOrg, setOrgReady, getShopWizard, saveShopWizard, deleteShopWizard, listShopWizards, setProductLinksFromBlank, publishShop, getPublishState, getDraftCatalogShop, signPreviewToken,
  getSetupWizard, saveSetupWizard, buildSetupWizard, setupWizardInUse_, setupWizardFresh_,
  planDiscardShopChanges, discardShopChanges, applyProductPrices, priceRuleFor_, priceRuleMinCents_,
  getBrandRules, setBrandRules, DEFAULT_BRAND_RULES, brandRuleFor_, listBrandApprovals, addBrandApproval, revokeBrandApproval, getBrandApproval,
  nextSupplierPoNumber, insertSupplierOrder, claimSupplierOrderRetry, setSupplierOrderResult, dropIfAlsoSending, blanksNoLongerNeeded, setSupplierOrderLines, getSupplierOrder, listSupplierOrders, markItemsBlankOrdered, cancelSupplierOrder, getInventoryValuation, getInventoryValuations, getCogsReport, planBlankCatchUp, applyBlankCatchUp, planTransferCatchUp, applyTransferCatchUp, voidInventoryMovement, getInventoryMovementById, restoreInventoryMovement, getInventoryRestoreBlocker, removeBlankColorImages, analyzePricing, planProductPreview, getPricingSettingsView, pricingBelowTargetForBlanks, setPricingSettings, getShopRate, computeShopRate, setShopRate,
  voidOrder, workCleared, countStaleUnpaidOrders, listStaleUnpaidIds, bulkVoidRefusal, voidStaleUnpaidOrders, getOpenCheckoutSessions, EXPIRE_SESSION_CALLS, STALE_UNPAID_DAYS, voidPayment, giftCardVoidRefusal, getClosedPeriods, isMonthClosed, closePeriod, reopenPeriod, monthOf,
  orderMonth, itemOrderMonth, itemOrderMonths, paymentMonth, movementMonth, getCashReport, businessRange_, termsZone_, getAccountantExport, getTaxPacketExtras,
  bumpCatalogVersion, listStockPurchases,
  getAccountRegister, getReceiptRecords, receiptTargets, getRecordReceipt, setReceiptFile, receiptAccountBlockers, setReceiptAccount,
  lineQty, QTY_MESSAGE, zipStates, SHIPPING_QUOTE_PENDING, byId_,
  getRushSettings, setRushSettings, getRushFeesToSet, rushRuleView, resolveRushRule, rushFeeFor, cleanShopRush, setOrgRushFee, setOrderRushFee, rushPayByFor, localToday,
  getEmailSettings, setEmailSettings, getEmailMailbox, setEmailMailbox, emailMailboxForBrowser,
  getDigitalSettings, setDigitalSettings, listProductFiles, addProductFile, deleteProductFile, listDownloadGrants, resetOrderDownloads, revokeOrderDownloads, getDownloadsEmailedAt, grantBlocked, splitTaxInclusive, addTaxExclusive, orderAmounts,
  writeSettingBuilds, buildLocaleSettings, buildFeatureSettings, buildShipFromAddress, buildGlobalSettings, buildSalesTaxSettings, buildAccountingSettings, buildBusinessProfile,
  buildEmailSettings, buildDigitalSettings, buildMachineSettings, buildPricingSettings, buildRushSettings, auditLogStatement, setProductDecorLists,
} from "../_lib/db.js";
import { smtpCleanSettings, smtpVerify } from "../_lib/smtp.js";
import { deliverOrderDownloads } from "../_lib/digital.js";
import {
  sendOrderReceivedEmail,
  sendPaymentConfirmedEmail, sendCancellationEmail, sendShippedEmail,
  sendDesignVerificationEmail, sendShippingPaymentEmail, sendOrderAdjustmentPaymentEmail, sendInvoiceEmail, sendTestEmail, invoiceDocument,
  buildOrderReceivedEmail, buildPaymentReceivedEmail, buildShippedEmail, buildInvoiceEmail, previewMessage, sendSampleMessage, orderPdfFile,
  emailCanSend, sendEstimateEmail, sendOwnerNewOrderEmail,
  sendReadyForPickupEmail, buildReadyForPickupEmail,   // migrations/0123: the pickup email
  sendDiscountEmailCode,
  sendNet30ConfirmEmail,   // migrations/0128: the link that confirms a Net 30 order placed at the storefront
} from "../_lib/email.js";
import { verifyQuote, canonicalItems } from "../_lib/quoteToken.js";
import { selectBox } from "../_lib/boxSize.js";
import { verifyTurnstile } from "../_lib/turnstile.js";
import { setMarketingChoice, getMarketingChoice, campaignAudience, listCampaigns, getCampaign, saveCampaign, copyCampaign, deleteCampaign, scheduleCampaign,
  cancelCampaign, sendCampaignTest, runCampaignQueue, campaignOutlook, campaignPageEnv, cleanDiscount, AUDIENCE_MAX, CAMPAIGNS_NOT_READY } from "../_lib/campaigns.js";
// Phase 6 (migrations/0120): more than one discount code, gift cards, reorder — kept apart from the long lists above.
import {
  planDiscountCodes, claimDiscountCodes, applyOrderDiscountCode, removeOrderDiscountCode, getDiscountRules, buildDiscountRules, setDiscountRules, setEstimateDiscountCodes,
  getGiftCardSettings, buildGiftCardSettings, setGiftCardSettings,
  normalizeGiftCardCode_, formatGiftCardCode_, issueGiftCard, getGiftCard, revealGiftCardCode, listGiftCards, giftCardLedger, checkGiftCard, redeemGiftCard, redeemGiftCards,
  refundToGiftCard, adjustGiftCard, voidGiftCard, giftCardTotals, orderForReorder_,
} from "../_lib/db.js";
import { sendGiftCardEmail } from "../_lib/email.js";
// Phase 8: sales by customer / product / shop / decoration, profit per job, gift card liability, QuickBooks export.
import {
  getSalesReport, getOrderProfit, getProfitReport, getGiftCardLiability,
  getQuickBooksSettings, setQuickBooksSettings, getQuickBooksData,
} from "../_lib/db.js";
import { buildQuickBooksExport, qbSummary } from "../_lib/quickbooks.js";
// Phase 9 (migrations/0122): the shop floor — the capacity calendar and the shop's ship-date estimate (db.js reads the
// data, capacity.js plans it: db.js can't import capacity.js), supplies stock, staff time and the job ticket.
import {
  getCapacitySettings, buildCapacitySettings, setCapacitySettings, listCapacityResources, saveCapacityResource, deleteCapacityResource,
  listCapacityExceptions, setCapacityException, getCapacityJobs, getShipEstimateInputs, slowestBlankLead, largeOrderQualifies, getPricingSettings, getShipSurchargeCents,
  listSupplies, saveSupply, receiveSupply, countSupply, adjustSupply, listSupplyMovements, voidSupplyMovement, listSupplyUsage, saveSupplyUsage,
  clockIn, clockOut, myTimeStatus, startJobTime_, stopJobTime_, listTimeEntries, saveTimeEntry, voidTimeEntry, getTimesheet,
  locationDecoration_,
} from "../_lib/db.js";
import { planCapacity, estimateShipDate, normalizeCapacitySettings, normalizeDeliverySettings, estimateDeliveryDate, deliveryDatesBetween, deliveryOrderBy, deliveryWorkDoneBy } from "../_lib/capacity.js";
// The Orders board (phase 12, migrations/0124): its cards, views and the narrow Undo. db.js reads; board.js checks a
// view and places a card in a column; boardViews.js holds the built-in views (db.js can't import either). The actions
// on the views themselves are boardViewActions.js.
import { getBoardOrders, getRecentStageChanges, stageAlreadyDone_, touchOrderPresence } from "../_lib/db.js";
import { boardColumnOf, boardClosedWindow, BOARD_CLOSED_DAYS, BOARD_UNDO_MINUTES, UNDOABLE_STAGES } from "../_lib/board.js";
import { boardViewAction_, boardViewsFor_ } from "../_lib/boardViewActions.js";
// Payments, refunds and money integrity (kept apart from the long list above).
import { DECORATION_TYPES, DECORATION_KEYS, DEFAULT_DECORATION_PRICING, normalizeDecorationTypes, normalizeDecorationPricing, priceDecoration } from "../_lib/db.js";
import { expireCheckoutSession, createCheckoutSession, CHECKOUT_LINK_SECONDS, listCacheVersions_, readCachedList_, refreshCachedLists_, peekCachedList_, blankListDelta_ } from "../_lib/db.js";

const ORDER_ID_RE = /^[A-Za-z0-9\-]{1,64}$/;
// ---- Phase 9 (migrations/0122) helpers: plain "YYYY-MM-DD" days (UTC arithmetic on the string, never the clock) ----
const p9Day_ = (d) => isRealDay(d);
const p9AddDays_ = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
// A capacity resource that is in use (switched off ones stay in the table, out of the plan).
const p9Active_ = (r) => !!r && r.active !== 0 && r.active !== false;
// What an action's form sent: body[name] when it is an object, else the body itself — without the key and action.
const p9Input_ = (body, name) => {
  const src = name && body[name] && typeof body[name] === "object" && !Array.isArray(body[name]) ? body[name] : body;
  const { key, action, ...rest } = src;
  return rest;
};
// The storefront's ship-date estimate (phase 9): the plan of the work already in, kept 60 seconds per database in this
// isolate (it is the same for every cart), and the owner's note shown under the date.
const SHIP_ESTIMATE_BASE_ = new WeakMap();
const SHIP_ESTIMATE_BASE_MS_ = 60000;
const SHIP_ESTIMATE_NOTE_ = "This is an estimate — you'll get a firmer date once we accept your order.";
// The id a db.js save answered with: a number, or an object's id.
const p9Id_ = (v) => {
  const o = v && typeof v === "object" ? (v.supply || v.entry || v.resource || v) : null;
  const n = typeof v === "number" ? v : o && typeof o === "object" ? Number(o.id) : 0;
  return Number.isInteger(n) && n > 0 ? n : 0;
};
// A db.js list answer, whether it came as the list itself or wrapped ({ supplies: [...] }).
const p9List_ = (v, name) => Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray(v[name]) ? v[name] : [];
// What staff may record in one Local sale or quote (migrations/0109): bulk orders. The storefront's own limits
// (20 lines, MAX_LINE_QTY pieces a line) are unchanged.
const STAFF_MAX_LINES = 100;
const STAFF_MAX_LINE_QTY = 5000;
// Customer records (migrations/0108). A customer id as sent: null when none was sent, the id, or false when what
// was sent isn't one (a whole number above zero).
function customerIdOf_(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : false;
}
// A customer's fields by kind: plain text and its longest length, and the tax exemption (Full's, audited first).
const CUSTOMER_TEXT_FIELDS_ = [["name", 200], ["company", 200], ["email", 200], ["phone", 50], ["notes", 2000]];
const CUSTOMER_PLAIN_FIELDS_ = ["name", "company", "email", "phone", "address", "notes"];
const CUSTOMER_EXEMPTION_FIELDS_ = ["taxExempt", "taxExemptCertificate", "taxExemptExpires"];
// A customers row as the audit log records it (and as a save starts from): no row gives a new customer's blanks.
function customerAuditView_(row) {
  const r = row || {};
  let address = null;
  if (r.addressJson) { try { address = JSON.parse(r.addressJson); } catch (e) { address = null; } }
  return { name: r.name || "", company: r.company || "", email: r.email || "", phone: r.phone || "", address, notes: r.notes || "",
    taxExempt: r.taxExempt === true || Number(r.taxExempt) === 1, taxExemptCertificate: r.taxExemptCertificate || "", taxExemptExpires: r.taxExemptExpires || null };
}
// A customer's Net 30 terms (migrations/0121) as customer.updated compares them: Allow Net 30, and their own days (null
// = the default). Kept apart from customerAuditView_, whose shape the merge's audit row also uses.
const CUSTOMER_TERMS_FIELDS_ = ["allowNet30", "termsDays"];
const customerTermsView_ = (row) => ({ allowNet30: !!(row && Number(row.allowNet30)),
  termsDays: row && row.termsDays != null && Number(row.termsDays) >= 1 ? Number(row.termsDays) : null });
// { field: { from, to } } for each of `fields` that differs between two of those.
function customerChanges_(before, after, fields) {
  const out = {};
  for (const f of fields) if (JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null)) out[f] = { from: before[f] ?? null, to: after[f] ?? null };
  return out;
}
// ---- More than one discount code, and gift cards (phase 6, migrations/0120) ----------------------------------------------
// A gift card is a PAYMENT, never a discount: the codes come off the goods (and shipping), the tax follows, and the cards
// then pay part or all of what is owed — so a code and a card always work together, whatever the one-code rule says.
const CODES_PER_ORDER_MAX_ = 5;
const GIFT_CARDS_PER_ORDER_MAX_ = 3;
// The most others a code check is told about (the codes already applied).
const CODE_OTHERS_MAX_ = CODES_PER_ORDER_MAX_ - 1;
const ORDER_HAS_CODE_MSG_ = "This order has a discount code; take the code off first.";
const GIFT_CARDS_OFF_MSG_ = "Gift cards aren't available right now.";
// The codes a request names, once each: `discountCodes` (a list) and/or the older single `discountCode` → { codes } or { error }.
function discountCodesOf_(b) {
  let raw = [];
  if (b.discountCodes != null) {
    if (!Array.isArray(b.discountCodes)) return { error: "This code isn't valid." };
    raw = raw.concat(b.discountCodes);
  }
  if (b.discountCode != null && b.discountCode !== "") raw.push(b.discountCode);
  const codes = [];
  for (const c of raw) {
    if (c == null || c === "") continue;
    if (typeof c !== "string" || c.length > 64) return { error: "This code isn't valid." };
    const t = c.trim();
    // The same code twice is refused, as the code check refuses it (never silently dropped).
    if (t && codes.some(x => x.toLowerCase() === t.toLowerCase())) return { error: "That code is already applied." };
    if (t) codes.push(t);
  }
  if (codes.length > CODES_PER_ORDER_MAX_) return { error: `At most ${CODES_PER_ORDER_MAX_} discount codes can be used on an order.` };
  return { codes };
}
// A quote's goods for a code's minimum order: its lines without the fee lines (setup, digitizing, art — not goods), in
// cents — the same basis the quote editor checks a code against before it is saved.
const estimateGoodsCents_ = (items) => (Array.isArray(items) ? items : []).filter(it => it && it.kind !== "fee")
  .reduce((a, it) => a + Math.round((Number(it.lineTotal) || 0) * 100), 0);
// Checks the codes typed on one cart or order and works out what they take off TOGETHER: db.js planDiscountCodes checks
// each in turn (the ones before it as `others`: a second code is refused while the shop takes one at a time, and the
// same code twice), then combines them (percent codes add up, amounts come off what is left, shipping once). goodsCents /
// shippingCents: the goods as priced and the shipping charge. → { uses: [{ codeId, code, amountCents }], goodsOffCents,
// shippingOffCents, names, note } or { error } (a reason the customer reads).
async function resolveDiscountCodes_(db, { codes, orgId, email, goodsCents, shippingCents = 0, today, minGoodsCents }) {
  const r = await planDiscountCodes(db, { codes, goodsCents, shippingCents, orgId, email, today, minGoodsCents });
  if (!r || !r.ok) {
    // Before the discount codes migration there are no codes to check: planDiscountCodes only says the reason a
    // customer reads, so the refused code is asked once more to learn whether that is why.
    const probe = r && r.code ? await checkDiscountCode(db, { code: r.code, orgId, email, subtotal: (minGoodsCents != null ? minGoodsCents : goodsCents) / 100, today }).catch(() => null) : null;
    if (probe && probe.notReady) return { notReady: true };
    return { error: (r && r.reason) || "This code isn't valid." };
  }
  return { uses: r.uses, names: r.uses.map(u => u.code), note: r.note, goodsOffCents: Math.max(0, Math.round(Number(r.goodsOffCents) || 0)),
    shippingOffCents: Math.max(0, Math.round(Number(r.shippingOffCents) || 0)), personal: r.personal || [] };
}
// Whether this install can send a personal code's emailed number at all. Without email (or a signing secret) a personal
// code works on the typed address alone, and the order says the address wasn't confirmed.
async function emailCodesOn_(env) {
  try { return typeof emailCodesReady === "function" && emailCodesReady(env) && typeof emailCanSend === "function" && !!(await emailCanSend(env)); }
  catch (_) { return false; }
}
const EMAIL_UNCONFIRMED_NOTE_ = " (email not confirmed: email isn't set up)";
// The storefront's Apply, for one person's code that is otherwise good: null when this page has already confirmed the
// address, or the answer to send instead of the discount. `body.emailCode` is the number typed back. Per code and 15
// minutes: three emails, and wrong numbers — five from one visitor (their address), twenty from everyone together (six
// digits can't be walked through either way). Counted per visitor too (review, 2026-12-06): with one count per code,
// anyone who knew a personal code and its owner's address could type five wrong numbers and lock the owner out.
const CODE_TRIES_PER_VISITOR_ = 5, CODE_TRIES_ALL_ = 20;
async function emailCodeAnswer_(env, { codeId, code, email, body, orgName, request }) {
  const em = String(email || "").trim().toLowerCase();
  if (await hasEmailProof(env, codeId, em, body.discountProofs)) return null;
  const ask = (message) => jsonResponse({ status: "verify", code, message });
  if (typeof body.emailCode === "string" && body.emailCode.trim()) {
    const mine = await rateLimitReserve(env, "discount_code_try", request, CODE_TRIES_PER_VISITOR_, 15 * 60, "code:" + codeId);
    const all = await rateLimitReserve(env, "discount_code_try_all", "code:" + codeId, CODE_TRIES_ALL_, 15 * 60);
    const giveBack = async () => { await rateLimitRelease(env, mine); await rateLimitRelease(env, all); };
    if (mine.blocked || all.blocked) { await giveBack(); return jsonResponse({ status: "error", message: "Too many wrong numbers for this code. Please wait 15 minutes and try again." }, 429); }
    if (!(await checkEmailCode(env, codeId, em, body.emailCode))) return ask("That number isn't right, or it has run out. Check the newest email.");
    await giveBack();
    return null;
  }
  const slot = await rateLimitReserve(env, "discount_code_send", "code:" + codeId, 3, 15 * 60);
  if (slot.blocked) { await rateLimitRelease(env, slot); return ask("We've already emailed a number for this code. Type the newest one, or wait 15 minutes for another."); }
  if (!(await sendDiscountEmailCode(env, { to: em, code, digits: await emailCodeFor(env, codeId, em), orgName }))) {
    await rateLimitRelease(env, slot);
    return jsonResponse({ status: "error", message: "We couldn't email you the number for this code just now. Please try again, or contact us." }, 502);
  }
  return ask("We emailed a 6-digit number to that address. Type it here to apply the discount.");
}
// One use of each code for the order, just before it is inserted (db.js claimDiscountCodes: all or none). `already` in
// the answer: every one of these codes already held a live use of THIS order id before the call (the same order sent
// twice at once — the first try's uses are not ours to give back if our insert fails).
async function claimResolvedCodes_(db, orderId, email, r) {
  const claim = await claimDiscountCodes(db, { orderId, email: String(email || "").trim().toLowerCase(),
    uses: r.uses.map(u => ({ codeId: u.codeId, amountCents: u.amountCents })), now: new Date().toISOString() });
  return claim && claim.ok ? { ...claim, already: !!claim.already } : claim;
}
// The answer of a code check (the storefront's Apply and the Local sale's): this code's discount in dollars, and — when
// other codes are applied with it — what they take off together (`combined`, from db.js checkDiscountCode), so the page
// can show the total and "Free shipping". Never says who a code is for, its uses or anything about a code that was refused.
function codeCheckAnswer_(r, extra = {}) {
  const c = r.code || {}, comb = r.combined || null;
  const per = comb && Array.isArray(comb.perCode) ? comb.perCode : [];
  const mine = per.find(x => x && Number(x.id) === Number(c.id));
  const free = c.kind === "shipping" || !!c.freeShipping;
  const dollars = (cents) => Math.max(0, Math.round(Number(cents) || 0)) / 100;
  return { status: "ok", code: c.code, label: c.label, freeShipping: free,
    discount: mine ? dollars(mine.goodsOffCents) : (Number(r.discount) || 0),
    combined: comb ? { discount: dollars(comb.goodsOffCents), freeShipping: per.some(x => x && Number(x.shippingOffCents) > 0) || free,
      codes: per.map(x => ({ code: x.code, discount: dollars(x.goodsOffCents), freeShipping: Number(x.shippingOffCents) > 0 })) } : null, ...extra };
}
// The others a check is told about: [] or up to CODE_OTHERS_MAX_ strings, or null when what was sent isn't that.
function codeOthersOf_(v) {
  if (v == null || v === "") return [];
  if (!Array.isArray(v) || v.length > CODE_OTHERS_MAX_) return null;
  const out = [];
  for (const x of v) { if (typeof x !== "string" || x.length > 64) return null; if (x.trim()) out.push(x.trim()); }
  return out;
}
// Gift card settings (Global settings → Gift cards): { sellOnline, amounts (cents, 1–6, each $1–$10,000), minCents, maxCents }.
// → { value } or { error }.
function giftCardSettingsInput_(b) {
  b = b || {};
  const whole = (v) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isInteger(Number(v)) ? Number(v) : NaN;
  if (typeof b.sellOnline !== "boolean") return { error: "Say whether gift cards are sold online." };
  if (!Array.isArray(b.amounts) || b.amounts.length < 1 || b.amounts.length > 6) return { error: "Give 1 to 6 amounts for the buttons." };
  const amounts = [];
  for (const a of b.amounts) {
    const n = whole(a);
    if (!(n >= 100 && n <= 1000000)) return { error: "Each amount must be between $1 and $10,000." };
    if (!amounts.includes(n)) amounts.push(n);
  }
  const minCents = whole(b.minCents), maxCents = whole(b.maxCents);
  if (!(minCents >= 100 && minCents <= 1000000) || !(maxCents >= 100 && maxCents <= 1000000)) return { error: "The smallest and largest amount must be between $1 and $10,000." };
  if (minCents > maxCents) return { error: "The smallest amount can't be more than the largest." };
  return { value: { sellOnline: b.sellOnline, amounts, minCents, maxCents } };
}
// Whether a shop can sell gift cards by card at all (Global settings → Gift cards, "Customers can buy gift cards on the
// shop"): Stripe is set up on this install (STRIPE_SECRET_KEY — the catalog's stripeConfigured) and the Global Card
// payment method isn't switched off (computeEnabledPayments: card !== false). `enabledPayments`: the Global boxes as they
// are or will be after this save; left out, the stored ones (unreadable: not ready).
const GIFT_CARD_NEEDS_CARD_MSG_ = "Set up card payments before selling gift cards on a shop.";
async function giftCardCardReady_(env, enabledPayments) {
  if (!env || !env.STRIPE_SECRET_KEY) return false;
  let g = enabledPayments;
  if (!g) { try { g = ((await getGlobalSettings(env.DB)) || {}).enabledPayments || {}; } catch (_) { return false; } }
  return g.card !== false;
}
// Spends the gift cards a customer (or staff, on a Local sale) typed on an order that is now saved, in order, each up
// to its amount (all it can, when none was given) and never more than is still owed: db.js redeemGiftCard takes the
// least of the three with ONE conditional update, and records the payment. A card that is refused is reported and the
// rest still go through — it never fails the order. → [{ ok, last4?, taken (dollars), balance (dollars), reason? }].
async function redeemOrderGiftCards_(db, { orderId, cards, by, now = new Date().toISOString() }) {
  const out = [], key = (n) => "gc:" + orderId + ":" + n;
  // All of them at once; when that can't be done (something changed meanwhile), one by one below.
  try {
    const all = await redeemGiftCards(db, { orderId, by, now, cards: cards.map((c, n) => ({ code: c.code, amountCents: c.amountCents, requestKey: key(n) })) });
    if (all) return all.map(r => r.ok ? { ok: true, last4: r.last4, taken: r.takenCents / 100, balance: r.balanceCents / 100 }
      : { ok: false, ...(r.last4 ? { last4: r.last4 } : {}), taken: 0, reason: r.reason });
  } catch (e) { console.error("Spending the gift cards together failed for", orderId, e); }
  for (let n = 0; n < cards.length; n++) {
    const c = cards[n];
    try {
      const chk = await checkGiftCard(db, c.code);
      if (!chk || !chk.ok) { out.push({ ok: false, taken: 0, reason: (chk && chk.reason) || "That gift card number isn't right." }); continue; }
      const r = await redeemGiftCard(db, { code: c.code, orderId, amountCents: c.amountCents, by, now, requestKey: key(n) });
      if (r && r.ok) out.push({ ok: true, last4: chk.card.last4, taken: (Number(r.takenCents) || 0) / 100, balance: (Number(r.balanceCents) || 0) / 100 });
      else out.push({ ok: false, last4: chk.card.last4, taken: 0, reason: (r && (r.reason || r.error)) || "That gift card can't be used now." });
    } catch (e) {
      console.error("Spending a gift card failed for", orderId, e);
      out.push({ ok: false, taken: 0, reason: "That gift card can't be used right now." });
    }
  }
  return out;
}
// The gift cards a request names: [{ code, amountCents }] (amountCents 0 = as much as it can), or { error }.
function giftCardsOf_(b) {
  if (b.giftCards == null) return { cards: [] };
  if (!Array.isArray(b.giftCards) || b.giftCards.length > GIFT_CARDS_PER_ORDER_MAX_) return { error: `At most ${GIFT_CARDS_PER_ORDER_MAX_} gift cards can be used on an order.` };
  const cards = [], seen = new Set();
  for (const g of b.giftCards) {
    if (!g || typeof g !== "object" || typeof g.code !== "string" || !g.code.trim() || g.code.length > 64) return { error: "That gift card number isn't right." };
    const amount = g.amount == null || g.amount === "" ? 0 : Number(g.amount);
    if (!Number.isFinite(amount) || amount < 0 || amount > 1000000) return { error: "That gift card amount isn't valid." };
    const key = normalizeGiftCardCode_(g.code) || g.code.trim().toUpperCase();
    if (seen.has(key)) continue;   // the same card typed twice is spent once
    seen.add(key);
    cards.push({ code: g.code.trim(), amountCents: Math.round(amount * 100) || 100000000 });
  }
  return { cards };
}
// ---- Quotes (migrations/0109) — "estimates" in code, since a "quote" there is a signed shipping rate (quoteToken.js) ----
// The words a fee line's order line starts with ("Setup fee — Club crest").
const ESTIMATE_FEE_NAMES_ = { setup: "Setup fee", digitizing: "Digitizing fee", art: "Art fee", other: "Fee" };
// A quote becomes an order here and only here: staff's Convert to order (the convertEstimate action) and the customer's
// Accept (functions/api/estimate.js) both call it, so the two can't make different orders. The order is made the way a
// Local sale makes one (insertOrder, with the quote's customer picked, so their tax exemption counts as it does on a
// sale) at the prices on the quote: nothing is priced again, so the customer is charged what they were quoted, even if
// the catalog or its quantity breaks changed since. Product lines keep the product, size and choices quoted; custom and
// fee lines become custom lines, taxable as the quote said.
// Safe to call twice: the order's number is made from the quote's (EXAM-Q00012), so a second call — a double click,
// staff converting while the customer accepts — finds the first one's order and answers it.
// `estimate`: the quote's id, its row, or getEstimate's answer (it is read again here either way: its status and lines
// are what they are now, not what the caller read). `actor` / `ip` go in the audit row ("customer" from the quote's
// page). `sendInvoice`: email the new order's invoice when it has an email address and a balance (`origin`: the address
// its link starts with when the shop has no subdomain). Answers { orderId, repeated?, invoiceSent } or { error, status }.
// `terms` (staff only, phase 7): { net30: true, termsDays, poNumber } — the order is put on Net 30 as it is made (a PO typed
// by staff counts at once). The customer's Accept never sets it. Refused when the shop doesn't take Net 30.
export async function convertEstimateToOrder_(env, estimate, { actor = "", ip = null, sendInvoice = false, origin = "", terms = null } = {}) {
  const ref = estimate && typeof estimate === "object" ? (estimate.estimate ? estimate.estimate.id : estimate.id) : estimate;
  const id = Number(ref);
  if (!Number.isInteger(id) || id <= 0) return { error: "That quote wasn't found.", status: 404 };
  const got = await getEstimate(env.DB, id);
  if (!got || !got.estimate) return { error: "That quote wasn't found.", status: 404 };
  const est = got.estimate;
  if (est.orderId) return { orderId: est.orderId, repeated: true, invoiceSent: false };
  if (est.status === "cancelled") return { error: "This quote was cancelled.", status: 409 };
  const lines = Array.isArray(got.items) ? got.items : [];
  if (!lines.length) return { error: "This quote has no lines to order.", status: 400 };
  const customer = got.customer || {};
  if (terms && terms.net30 && !(await net30AllowedFor_(env.DB, await getOrgById(env.DB, est.orgId)))) return { error: NET30_OFF_MSG_, status: 409 };

  const orgPrefix = String(est.orgId || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase() || "ORD";
  const orderId = orgPrefix + "-" + (String(est.number || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase() || "Q" + id);
  const madeAlready = async () => !!(await env.DB.prepare("SELECT 1 AS x FROM orders WHERE orderId = ?").bind(orderId).first());
  // The quote is marked converted, naming the order. Should that fail (cancelled in the same moment), the order stands
  // and the failure is logged: staff see the order on the Orders page.
  const markConverted = async () => {
    const r = await setEstimateConverted(env.DB, id, orderId);
    if (r && r.error) console.error("Quote", est.number || id, "made order", orderId, "but wasn't marked converted:", r.error);
  };
  const linked = async (repeated) => {
    await markConverted();
    return { orderId, repeated, invoiceSent: false };
  };
  // An order under that number is this quote's, made by a call that stopped before it marked the quote converted.
  if (await madeAlready()) return linked(true);

  const configOf = (c) => {
    if (c && typeof c === "object") return c;
    if (typeof c === "string" && c) { try { return JSON.parse(c); } catch (e) { return null; } }
    return null;
  };
  const pricedItems = lines.map((it) => {
    const qty = Math.max(1, Math.floor(Number(it.qty) || 1));
    const unitPrice = Math.max(0, Number(it.unitPrice) || 0);
    if (it.kind === "product") {
      const config = configOf(it.config !== undefined ? it.config : it.configJson);
      return { productId: String(it.productId || ""), name: String(it.name || it.productId || "").slice(0, 200), type: String(it.type || ""), size: String(it.size || "").slice(0, 40),
        qty, unitPrice, personalized: !!it.personalized, persName: String(it.persName || "").slice(0, 200),
        personalizationFee: Math.max(0, Number(it.personalizationFee) || 0), ...(config ? { config } : {}),
        // The shipping surcharge in the quote's price (migrations/0132): the order line records it.
        ...(Number(it.surchargeCents) > 0 ? { surchargeCents: Math.round(Number(it.surchargeCents)) } : {}),
        // The customer's own garment (phase 7): decorated on theirs, so the order line uses no blank.
        ...(it.customerOwned === true || Number(it.customerOwned) === 1 ? { customerOwned: true } : {}) };
    }
    // A custom or fee line is a Local sale's custom line ("__custom__"): its own name and its own taxability.
    const label = it.kind === "fee" ? (ESTIMATE_FEE_NAMES_[it.feeKind] || "Fee") : "";
    const desc = String(it.name || "").trim();
    const name = label ? (desc && desc.toLowerCase() !== label.toLowerCase() ? label + " — " + desc : label) : desc || "Custom item";
    return { productId: "__custom__", name: name.slice(0, 200), type: String(it.type || ""), size: "", qty: it.kind === "fee" ? 1 : qty, unitPrice,
      personalized: false, persName: "", personalizationFee: 0, taxable: !(it.taxable === false || Number(it.taxable) === 0),
      ...(it.kind !== "fee" && (it.customerOwned === true || Number(it.customerOwned) === 1) ? { customerOwned: true } : {}) };
  });
  const totals = got.totals || {};
  const order = {
    orderId, orgId: est.orgId,
    customerName: String(customer.name || customer.company || "Customer").slice(0, 200),
    contact: String(customer.email || "").slice(0, 200),
    phone: String(customer.phone || "").slice(0, 50),
    paymentMethod: "", subtotal: Number(totals.subtotal) || 0, shippingCost: 0, total: Number(totals.subtotal) || 0,
    shippingMethod: "", shippingAddress: null, totalWeightOz: 0,
    placedAt: new Date().toISOString(),
    // Tax in the prices or added to them: as the quote shows it (as it was sent, or today's while it is being worked on).
    ...(totals.taxMode ? { taxMode: totals.taxMode } : {}),
  };
  // The rate, too: a sent quote's is frozen (its taxRateBps, which already allows for an exemption the shop or the
  // customer had when it was sent), so the order and its invoice come to exactly the total the customer accepted, even
  // if the rate or an exemption changed since. A quote still being worked on (a draft, or one sent back for changes)
  // is taxed by today's settings, as it shows.
  const frozenTax = !!est.sentAt && !["draft", "changes"].includes(est.status);
  // The quote's discount codes (phase 6): checked once more against the goods and the customer, worked out together, and
  // one use of each claimed for this order just before it is inserted (all or none) — given back if the insert fails. A
  // code that can no longer be used stops the conversion with its reason (answered as an error, so staff see it on the
  // Quotes page and the customer's Accept says it couldn't be made into an order yet).
  let codeUse = null;
  const quoteCodes = (Array.isArray(est.discountCodes) ? est.discountCodes : []).map(c => String(c).trim()).filter(Boolean);
  if (quoteCodes.length) {
    const email = String(customer.email || "").trim().toLowerCase();
    const got2 = await resolveDiscountCodes_(env.DB, { codes: quoteCodes, orgId: est.orgId, email, goodsCents: Math.round((Number(totals.subtotal) || 0) * 100),
      minGoodsCents: estimateGoodsCents_(lines), shippingCents: 0, today: await localToday(env) });
    if (got2.notReady) return { error: "Discount codes need the latest database update. Apply the migrations, then try again.", status: 503 };
    if (got2.error) return { error: got2.error, status: 409 };
    const claim = await claimResolvedCodes_(env.DB, orderId, email, got2);
    if (!claim || !claim.ok) {
      if (await madeAlready()) return linked(true);
      return { error: (claim && claim.reason) || "A discount code on this quote has reached its limit.", status: 409 };
    }
    codeUse = { ...got2, claimedHere: !claim.already };
    order.discount = { cents: got2.goodsOffCents, note: got2.note, ...(got2.shippingOffCents ? { shippingCents: got2.shippingOffCents } : {}) };
  }
  // As a Local sale: a stocked product's lines come out of finished stock when there is enough. They aren't pulled
  // now (pullStockLines) — nothing is handed over yet; they go when the order ships, as a storefront order's do.
  try {
    await insertOrder(env.DB, order, pricedItems, { fillFromStock: true, fromEstimate: true, customerId: Number(est.customerId),
      ...(frozenTax ? { taxRateBps: Number(totals.taxRateBps) || 0 } : {}) });
  } catch (e) {
    // Two calls at the same moment: the order and its lines go in as one batch, so the second fails whole on the
    // order number and the first one's order is the quote's.
    if (await madeAlready()) return linked(true);
    if (codeUse && codeUse.claimedHere) {
      try { await releaseDiscountCodeUse(env.DB, orderId, new Date().toISOString()); }
      catch (re) { console.error("Giving back a quote's discount codes failed for", orderId, re); }
    }
    throw e;
  }
  await markConverted();
  // Net 30 (staff's convert only): set once the order is made. Should it fail, the order stands and the failure is logged
  // (and answered), for staff to set the terms on the order.
  let termsNotSaved = false;
  if (terms && terms.net30) {
    try {
      const r = await setOrderTerms(env.DB, orderId, { net30: true, ...(terms.termsDays != null ? { termsDays: terms.termsDays } : {}),
        ...(terms.poNumber ? { poNumber: terms.poNumber, accept: true } : {}), by: String(actor || "").slice(0, 200), typedByCustomer: false });
      if (r && r.error) throw new Error(r.error);
    } catch (e) { termsNotSaved = true; console.error("Net 30 terms weren't saved on the order made from quote", est.number || id, e); }
  }
  await insertAuditLog(env.DB, { orgId: est.orgId, orderId, action: "estimate.converted", actor: actor || null, ip: ip || null,
    detail: { estimateId: id, number: est.number || "", customerId: Number(est.customerId) || null, total: Number(totals.total) || 0, items: pricedItems.length,
      ...(codeUse ? { discountCodes: codeUse.names, discount: codeUse.goodsOffCents / 100 } : {}),
      ...(terms && terms.net30 ? { net30: true, ...(terms.poNumber ? { poNumber: terms.poNumber } : {}), ...(terms.termsDays != null ? { termsDays: terms.termsDays } : {}),
        ...(termsNotSaved ? { termsNotSaved: true } : {}) } : {}) } })
    .catch((e) => console.error("AUDIT WRITE FAILED:", "estimate.converted", orderId, e));

  // The invoice, when asked for: the order is made whatever happens to the email, so a failure here is logged and
  // answered as not sent, never as a failed conversion.
  let invoiceSent = false;
  if (sendInvoice && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(order.contact) && !(isDesktopEdition(env) && !desktopEmailOn(env))) {
    try {
      const placed = await getOrderById(env.DB, orderId);
      if (placed && Number(placed.balanceDue) > 0) {
        const org = await getOrgById(env.DB, est.orgId);
        const desktop = isDesktopEdition(env);
        const allowDelivery = !desktop;
        const inv = await sendOrderInvoice(env.DB, { orderId, orgId: est.orgId, sentTo: order.contact, message: "", allowDelivery });
        const base = org && org.subdomain ? `https://${org.subdomain}.${rootDomain(env)}` : origin;
        const url = desktop || !base ? "" : `${base}/?invoice=${inv.token}`;
        invoiceSent = !!(await sendInvoiceEmail(env, { order: { ...placed, manualShipping: inv.deliveryChoice === "shipping-quote" },
          orgName: (org && org.name) || "", invoiceUrl: url, message: inv.message, allowDelivery }));
        await insertAuditLog(env.DB, { orgId: est.orgId, orderId, action: "order.invoice_sent", actor: actor || null, ip: ip || null,
          detail: { to: order.contact, emailSent: invoiceSent, balanceDue: placed.balanceDue, allowDelivery, sendCount: inv.sendCount, fromEstimate: est.number || id } })
          .catch((e) => console.error("AUDIT WRITE FAILED:", "order.invoice_sent", orderId, e));
      }
    } catch (e) { console.error("The invoice for the order made from quote", est.number || id, "wasn't sent:", e); }
  }
  return { orderId, repeated: false, invoiceSent, ...(termsNotSaved ? { termsNotSaved: true } : {}) };
}

// Whether an order counts as paid, for a money action's reply: the Payments window redraws the row from it (Mark as
// paid, the steps), so a payment that settles the order shows it at once, not after a reload.
// Net 30 (migrations/0121) is in it too: an order on terms with an accepted PO is cleared for work while still owed
// (db.js net30Cleared, the one rule), and the row's payment tag says which PO step it is at. (A harness that loads this
// file with db.js stubbed and no net30Cleared gets false: not cleared, the safe answer.)
const paidState_ = (o) => o ? { paid: !!o.paid, refundedInFull: !!o.refundedInFull, paidForWork: !!o.paidForWork, paidAt: o.paidAt || null, payOnDelivery: !!o.payOnDelivery,
  net30: !!o.net30, poNumber: o.poNumber || "", poStatus: o.poStatus || "", net30Cleared: typeof net30Cleared === "function" && !!net30Cleared(o) } : {};

// ---- Net 30 terms and customer-supplied garments (migrations/0121; phase 7) ----------------------
// What staff and customers send, checked here; db.js does the work (setOrderTerms, acceptOrderPo, checkInGarments…).
const NET30_OFF_MSG_ = "Net 30 isn't switched on for this shop (Global settings and Shop settings → Payment methods).";
const NET30_NOT_AVAILABLE_MSG_ = "Net 30 isn't available for this order.";
const TERMS_NOT_READY_MSG_ = "Net 30 and customer-supplied garments need the latest database update. Apply the migrations, then try again.";
// A PO number: optional, trimmed, 1–60 characters, no control characters. `{ value }` ("" = none) or `{ error }`.
function poNumberOf_(v) {
  if (v === undefined || v === null) return { value: "" };
  if (typeof v !== "string") return { error: "That PO number isn't valid." };
  const value = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (value.length > 60) return { error: "A PO number is at most 60 characters." };
  return { value };
}
// Days to pay: a whole number from 1 to 365, or null (blank) for the usual (Global settings → Net 30 terms). `{ value }` or `{ error }`.
function termsDaysOf_(v) {
  if (v === undefined || v === null || v === "") return { value: null };
  const n = typeof v === "string" ? Number(v.trim()) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 365) return { error: "Terms are a whole number of days from 1 to 365 (leave it blank for the usual)." };
  return { value: n };
}
// Global settings → Net 30 terms, as updateTermsSettings and Save all send it: { defaultDays, startsAt }.
function termsSettingsInput_(b) {
  b = b && typeof b === "object" && !Array.isArray(b) ? b : {};
  const days = typeof b.defaultDays === "string" ? Number(b.defaultDays.trim()) : b.defaultDays;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) return { error: "The usual terms are a whole number of days from 1 to 365." };
  if (!["invoice", "order", "completed"].includes(b.startsAt)) return { error: "Choose when the days start: the invoice, the order date or the order completed." };
  return { value: { defaultDays: days, startsAt: b.startsAt } };
}
// Whether a shop takes Net 30: Global settings → Payment methods ticks it (enabledPayments.net30 — off until ticked, like
// pay on delivery) and the shop hasn't switched it off for itself (its enabledPayments.net30 false). `org`: the shop's
// row, or null. The settings unreadable: no.
async function net30AllowedFor_(db, org) {
  let g;
  try { g = ((await getGlobalSettings(db)) || {}).enabledPayments || {}; } catch (_) { return false; }
  return g.net30 === true && !(org && org.enabledPayments && org.enabledPayments.net30 === false);
}
// The live customer an email belongs to when their record allows Net 30 ({ id, termsDays, email }), else null. Nothing
// else is learned from it: an unknown email, an archived or merged record and one that doesn't allow Net 30 are all null.
// Never told to the person typing (migrations/0128): it only decides whether a confirm link is emailed to that record.
async function net30CustomerFor_(db, email) {
  const em = String(email == null ? "" : email).trim().toLowerCase();
  if (!em || em.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return null;
  try {
    const row = await db.prepare("SELECT id, termsDays, email FROM customers WHERE email = ? AND mergedIntoId IS NULL AND archivedAt IS NULL AND allowNet30 = 1").bind(em).first();
    return row ? { id: Number(row.id), termsDays: row.termsDays == null ? null : Number(row.termsDays), email: String(row.email || em) } : null;
  } catch (e) {
    if (!/no such (table|column)/i.test(String(e && e.message))) console.error("Net 30 customer check failed:", e);
    return null;
  }
}
// A garment check-in's counts, per size: [{ size, expectedQty, receivedQty, condition, note }]. `{ counts }` or `{ error }`.
function garmentCountsOf_(raw) {
  if (!Array.isArray(raw) || !raw.length) return { error: "Count at least one size." };
  if (raw.length > 50) return { error: "A check-in has at most 50 sizes." };
  const whole = (v) => { const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v; return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 100000 ? n : null; };
  const counts = [];
  for (const c of raw) {
    if (!c || typeof c !== "object" || Array.isArray(c)) return { error: "Those counts aren't valid." };
    const size = c.size == null ? "" : String(c.size).trim().slice(0, 40);
    const expectedQty = whole(c.expectedQty), receivedQty = whole(c.receivedQty);
    if (expectedQty === null || receivedQty === null) return { error: "Counts are whole numbers from 0 to 100,000." };
    const condition = c.condition == null || c.condition === "" ? "good" : String(c.condition).toLowerCase();
    if (!GARMENT_CONDITIONS.includes(condition)) return { error: "The condition is Good, Damaged or Other." };
    const note = c.note == null ? "" : String(c.note).trim().slice(0, 500);
    if ((receivedQty !== expectedQty || condition !== "good") && !note) return { error: "Say what's different (a note) when the count or condition isn't as expected." };
    counts.push({ size, expectedQty, receivedQty, condition, note });
  }
  return { counts };
}

// The most orders one shop's list returns (getOrders), and the All shops page in all (getOrdersAllShops): the newest that many.
const ORDERS_LIST_MAX = 2000;
// The Orders page's list made lighter to send (`lean: true` in getOrders / getOrdersAllShops). An order has about 100
// fields, a line 55, and most are empty or the same on nearly every row: the usual value of each is sent once, and a
// row leaves out the fields that have it. The page puts them back (admin.js fullOrders_), so its loaded orders are the
// same as without it. Call it last: it only ever sends what is in `orders` already.
// → { lean: { order, item, payment }, orders: the same orders, lighter }, each { fields: every field, in order, usual:
// { field: its usual value } }. A line's or payment's copy of the order's id, and a line's sheetRow (its id), go too.
function leanOrders_(orders) {
  const isObj = (v) => !!v && typeof v === "object";
  const lean = (rows, copyOf) => {
    // Every field where its own row has it, as the page tells what changed by comparing whole orders as text.
    const fields = [], known = new Set(), usual = new Map();
    for (const row of rows) { let before = -1; for (const k in row) {
      if (!known.has(k)) { fields.splice(before + 1, 0, k); known.add(k); before++; }
      else if (before + 1 < fields.length && fields[before + 1] === k) before++;
      else before = fields.indexOf(k);
    } }
    const sample = rows.filter((_, i) => i % Math.ceil(rows.length / 30) === 0);   // it only decides how much is saved
    for (const k of fields) {
      const seen = new Map();
      for (const row of sample) { const j = JSON.stringify(row[k]); seen.set(j, (seen.get(j) || 0) + 1); }
      const [json, times] = [...seen].sort((a, b) => b[1] - a[1])[0];
      // A field some row doesn't have stays on the rows that do: the page would otherwise add it to that row.
      if (!copyOf[k] && json !== undefined && times > 1 && rows.every(row => row[k] !== undefined)) usual.set(k, { json, value: JSON.parse(json) });
    }
    const same = (v, u) => isObj(u.value) ? isObj(v) && JSON.stringify(v) === u.json : v === u.value;
    return { fields, usual: Object.fromEntries([...usual].map(([k, u]) => [k, u.value])), rows: rows.map((row, n) => {
      const out = {};
      for (const k in row) { const u = usual.get(k); if (copyOf[k] ? copyOf[k](row, n) !== row[k] : !u || !same(row[k], u)) out[k] = row[k]; }
      return out;
    }) };
  };
  const part = (key, copyOf) => {
    const list = (o) => o[key] || [];   // no payments at all for a role that can't see them
    const ids = orders.flatMap(o => list(o).map(() => o.orderId));
    const got = lean(orders.flatMap(list), { orderId: (row, n) => ids[n], ...copyOf });
    let at = 0;
    return { ...got, by: orders.map(o => got.rows.slice(at, at += list(o).length)) };
  };
  const items = part("items", { sheetRow: (row) => row.id }), payments = part("payments", {});
  const heads = lean(orders.map((o, n) => ({ ...o, items: items.by[n], ...(o.payments ? { payments: payments.by[n] } : {}) })), { items: () => null, payments: () => null });
  const sent = ({ fields, usual }) => ({ fields, usual });
  return { lean: { order: sent(heads), item: sent(items), payment: sent(payments) }, orders: heads.rows };
}
// The Orders page asks with `show: n`: the first n orders it draws come in full, and every other one in the window as a
// summary, only what the page's search, counts, totals and blanks breakdown read (admin.js ordersAll_). It asks for a
// summary's order in full (getOrdersByIds with `lean`, ORDERS_FULL_MAX at a time) before drawing or exporting it.
const ORDERS_FULL_MAX = 300;
const SUMMARY_FIELDS_ = ["orderId", "orgId", "placedAt", "customerName", "contact", "completedAt", "voidedAt", "paid", "paidForWork", "payOnDelivery",
  "net30", "poNumber", "poAcceptedAt", "blankOrderedAt", "taxMode", "shippingCost", "rushFee", "rushFeeTax", "discountAmount", "effectiveTotal",
  "amountReceived", "balanceDue", "salesTax"];
const SUMMARY_LINE_FIELDS_ = ["productId", "name", "size", "qty", "noBlank", "cancelDate", "lineTotal", "tax"];
// Orders' summaries, from the orders as this role may see them (orderCostsFor_ first: money it may not see isn't here).
// → { fields, line: the names, sent once; rows: an order's values in that order, then its lines, each a list of values }.
// The page makes orders of them again (admin.js summaryOrders_). `mailable`: it has an address to print a label for.
function summariesOf_(orders) {
  const has = (rows, names) => names.filter(k => rows.some(r => r[k] !== undefined));
  const fields = has(orders, SUMMARY_FIELDS_), line = has(orders.flatMap(o => o.items || []), SUMMARY_LINE_FIELDS_);
  return { fields: [...fields, "mailable"], line, rows: orders.map(o =>
    [...fields.map(k => o[k]), !!(o.shippingAddress && o.shippingAddress.line1), (o.items || []).map(it => line.map(k => it[k]))]) };
}
// What the page asked to see in full: { limit, show, completed, cancelled } for db.js getOrdersPage, or null (an older page: all of it).
function ordersPageAsk_(body) {
  const show = Number(body.show);
  return body.lean === true && Number.isInteger(show) && show > 0
    ? { limit: ORDERS_LIST_MAX, show: Math.min(show, ORDERS_LIST_MAX), completed: body.includeCompleted === true, cancelled: body.includeCancelled === true } : null;
}
// The most open orders Home's lists return (getOpenOrders).
const OPEN_ORDERS_MAX = 1000;
// The most orders one getOrdersByIds asks for: the Orders page redraws the rows an action changed (replaceOrderRows_
// in admin.js), and sends a bigger selection as one full reload instead.
const ORDERS_BY_IDS_MAX = 100;
// Order money a role without orders.payments Read is never sent (orderMoneyFor_): the order's and each line's. Costs
// (cost of goods, processor fees) follow costs.view instead (orderCostsFor_).
const ORDER_MONEY_FIELDS_ = ["subtotal", "itemsSubtotal", "total", "effectiveTotal", "amountReceived", "refundedAmount", "netReceived",
  "balanceDue", "payments", "discountAmount", "discountTax", "salesTax", "netSales", "rushFee", "rushFeeTax", "fundraiserRaised"];
const LINE_MONEY_FIELDS_ = ["unitPrice", "personalizationFee", "lineTotal", "tax", "netAmount", "refundAmount", "fundraiserCents", "fundraiser"];
// The most orders one bulk request changes. The queries are the same few however many orders there are (D1 allows 50 a
// request on the Free plan), but marking orders manufactured writes several rows for each of their lines in one batch,
// and each shipped order is an email, so the admin page sends a bigger selection in groups of this size
// (postOrdersInGroups_ in admin.js).
const BULK_STAGE_MAX = 20;
// The same for the lighter bulk changes — complete, due date, customer info — a row or two per order.
const BULK_ORDERS_MAX = 100;
// Requests to Stripe one bulkVoidOrders makes to close card pages still open: they count toward the same 50 a request on
// the Free plan as the database queries (under 20 here). What is left goes in the next request.
const BULK_VOID_STRIPE_CALLS = 24;
// Shops one publish request takes ("Publish all shops" sends more in groups — admin.js publishCatalog).
const PUBLISH_SHOPS_MAX = 10;
// Rows one stock count correction takes (countBlankStock / countTransferStock): the group is read in two queries and
// written in one batch (db.js setBlankCounts), and the count window sends a bigger count in groups of this size.
const COUNT_ROWS_MAX = 100;
// Lines one bulk cancel takes (review #9): an email for each of their orders goes out before the answer, so the admin
// page sends a bigger selection in groups of whole orders.
const BULK_CANCEL_LINES_MAX = 20;
// Lines one blank shipment (one tracking number) may cover. The queries take any number (json_each); this only
// keeps one request's work bounded.
const BLANK_SHIPMENT_MAX_ITEMS_ = 5000;
// "Quote pending" is a note for the shop, not a carrier: wherever a shipping method is printed for
// a customer (the shipped email, a shipping payment link) it reads as no method.
const shownMethod_ = (m) => (m === SHIPPING_QUOTE_PENDING ? "" : String(m || ""));

// A purchase order's number prefix (migrations/0072): TEST on a supplier's test service, else the Business profile's
// Purchase order prefix (blank = PO).
const supplierPoPrefix_ = async (db, conn) => conn && conn.environment === "test" ? "TEST" : ((await getBusinessProfile(db)).poPrefix || "PO");

// Reads a design's stitch count from its machine file in the private DESIGNS bucket (migrations/0071) — for runs of
// designs uploaded before the browser sent the count. null when there's no bucket, no file, or a format it can't read.
const stitchReader_ = (env) => (env && env.DESIGNS ? async (d) => {
  const ext = String(d.machineFileExt || d.machineFileName || "").toLowerCase().replace(/^.*\./, "");
  if (!["dst", "dsb"].includes(ext) || !d.machineFileKey) return null;
  const obj = await env.DESIGNS.get(String(d.machineFileKey));
  if (!obj) return null;
  return countStitches(await obj.arrayBuffer(), ext);
} : null);

// A deleted design's (or order line file's) files in the private DESIGNS bucket that nothing points to any more
// (db.js deleteDesign / deleteOrderItemFile say which). The rows are already gone: a failed delete only leaves a file.
async function deleteDesignsFiles_(env, keys) {
  const list = (keys || []).filter(Boolean);
  if (!list.length || !env.DESIGNS || typeof env.DESIGNS.delete !== "function") return;
  try { await env.DESIGNS.delete(list); }
  catch (e) { console.error("Deleting design files failed:", e); }
}
// Carrier rate quotes and labels work from US ZIP codes only (Region → country).
const NO_CARRIER_SHIPPING_MSG = "Carrier shipping (rates by ZIP) is only available when the country in Global settings → Region is US. Use Local pickup or a custom delivery option with a flat fee instead.";

// A made-up order for the Customer emails preview: "shipping" (two taxed products, carrier shipping, a
// discount) or "pickup" (a taxed and an untaxed product, picked up). Taxed the way this install taxes —
// its rate and whether prices include the tax — with the one per-line formula (splitTaxInclusive /
// addTaxExclusive) and totalled by orderAmounts, so it adds up exactly like a real order.
function sampleOrder_({ example = "shipping", method = "Check", paid = false, salesTax = {} } = {}) {
  const rateBps = Math.max(0, Number(salesTax.rateBps) || 0);
  const exclusive = salesTax.taxMode === "exclusive";
  const taxOf = (cents) => exclusive ? addTaxExclusive(cents, rateBps).taxCents : splitTaxInclusive(cents, rateBps).taxCents;
  const lines = example === "pickup"
    ? [{ name: "Club T-shirt", size: "M", qty: 3, unit: 1800, taxable: true }, { name: "Sticker pack", size: "", qty: 1, unit: 500, taxable: false }]
    : [{ name: "Performance polo", size: "L", qty: 2, unit: 2500, taxable: true }, { name: "Structured cap", size: "", qty: 1, unit: 2000, taxable: true }];
  const items = lines.map(l => { const total = l.unit * l.qty, tax = l.taxable ? taxOf(total) : 0;
    return { name: l.name, size: l.size, qty: l.qty, unitPrice: l.unit / 100, lineTotal: total / 100, tax: tax / 100, taxable: l.taxable }; });
  const itemsCents = lines.reduce((t, l) => t + l.unit * l.qty, 0), taxableCents = lines.filter(l => l.taxable).reduce((t, l) => t + l.unit * l.qty, 0);
  const itemsTaxCents = items.reduce((t, it) => t + Math.round(it.tax * 100), 0);
  const shippingCents = example === "pickup" ? 0 : 945, discountCents = example === "pickup" ? 0 : 500;
  const discountTaxCents = discountCents && itemsCents ? taxOf(Math.round(discountCents * taxableCents / itemsCents)) : 0;
  const a = orderAmounts({ itemsCents, itemsTaxCents, shippingCents, discountCents, discountTaxCents, taxMode: exclusive ? "exclusive" : "inclusive" });
  const m = ["Check", "Venmo", "Zelle", "Card"].find(x => x.toLowerCase() === String(method || "").toLowerCase()) || "Check";
  const now = new Date().toISOString();
  return { orderId: "SAMPLE-1001", orgId: "", customerName: "Alex Sample", contact: "customer@example.com", paymentMethod: m, placedAt: now,
    items, itemsSubtotal: itemsCents / 100, shippingCost: shippingCents / 100, shippingMethod: example === "pickup" ? "" : "USPS Ground Advantage",
    shippingAddress: example === "pickup" ? null : { name: "Alex Sample", line1: "12 Elm St", city: "Springfield", state: "IL", zip: "60001" },
    discountAmount: discountCents / 100, discountTax: discountTaxCents / 100, discountNote: discountCents ? "Club discount" : "",
    taxRate: rateBps / 100, taxMode: exclusive ? "exclusive" : "inclusive", taxExempt: false, salesTax: a.taxCents / 100,
    effectiveTotal: a.owedCents / 100, total: a.owedCents / 100, amountReceived: paid ? a.owedCents / 100 : 0, balanceDue: paid ? 0 : a.owedCents / 100,
    paid, paidAt: paid ? now : "" };
}

const CATALOG_ADMIN_ACTIONS = new Set([
  "createOrg", "updateOrg", "listOrgsAdmin", "setupOrgDomain", "getOrgDomainStatus", "previewDeliveryDates",
  "listProducts", "createProduct", "updateProduct", "applyDesignToProducts", "setProductVisible", "setProductOrder", "createProductVersion", "copyProductVersionSettings", "separateProductVersion", "copyProductsFromOrg", "importProducts", "importBlanks", "getBlanksToOrder",
  "freeShippingSuggestions", "listVendors", "saveVendor", "deleteVendor", "recordRestockOrder", "cancelRestockOrder",
  "getGlobalSettings", "updateGlobalSettings", "getSetupStatus", "getCloudflareSetup", "connectCloudflare", "getMachineSettings", "updateMachineSettings",
  "getServiceKeysStatus", "saveServiceKey", "removeServiceKey",   // service keys set (and removed) from the app (Get started, phase 11)
  "getShipFromAddress", "updateShipFromAddress", "getBusinessProfile", "updateBusinessProfile",
  "getLocaleSettings", "updateLocaleSettings", "getFeatures", "updateFeatures",
  "getShopRate", "saveShopRate",
  // Digital products (migrations/0086): the delivery defaults, a product's files, an order's downloads.
  "getDigitalSettings", "updateDigitalSettings", "listProductFiles", "deleteProductFile", "addProductFileFromDesign",
  "getOrderDownloads", "resendDownloads", "resetDownloads", "revokeDownloads",
  "getEmailSettings", "updateEmailSettings", "checkMailbox", "previewCustomerEmail", "samplePdf", "sendSampleEmail",
  // Phase 6: whether more than one discount code can be used on an order, and gift cards (sell online, amounts).
  "getDiscountRules", "updateDiscountRules", "getGiftCardSettings", "updateGiftCardSettings",
  // Phase 7: Net 30 terms — the usual days and when they start.
  "getTermsSettings", "updateTermsSettings",
  "getSalesTaxSettings", "updateSalesTaxSettings",
  "getAccountingSettings", "updateAccountingSettings",
  "getUpdateCheck", "updateUpdateCheck", "checkUpdatesNow",   // Global settings → Updates: the web version's daily update check (updateCheck.js)
  // Global settings → Updates → Update now (selfUpdate.js): settings.global at full, as service keys are (Admin by default)
  "getSelfUpdate", "connectSelfUpdate", "disconnectSelfUpdate", "startSelfUpdate", "stepSelfUpdate", "cancelSelfUpdate",
  "saveGlobalSettingsAll",   // Global settings → Save: every section above in one request, all or nothing
  "getBoxPresets", "setBoxPresets",
  "getInventory", "createInventoryItem", "updateInventoryItem", "deleteInventoryItem",
  "getBlanks", "createBlank", "updateBlank", "deleteBlank", "mergeBlanks", "markBlankPricesChecked", "setBlankArchived", "getBlankVendorPriceHistory", "recomputeBlankAverageCosts", "confirmProductPrices",
  "previewVendorBlanks", "applyVendorBlanks", "copyVendorImage", "getPricingSettings", "updatePricingSettings", "getRushSettings", "updateRushSettings", "analyzePricing", "previewProductHoopings", "removeBlankImages", "findOrphanImages", "deleteOrphanImages", "suggestColorGroups",
  "vendorDirectorySearch", "vendorDirectoryEndpoints", "listVendorConnections", "saveVendorConnection", "deleteVendorConnection", "testVendorConnection", "linkVendorConnectionBlanks", "fetchVendorProducts",
  "previewSupplierOrder", "placeSupplierOrder", "confirmSupplierOrder", "listSupplierOrders", "checkSupplierOrderShipments", "cancelSupplierOrder", "listVendorApiLog", "getVendorApiLogEntry",
  "getBrandRules", "updateBrandRules", "listBrandApprovals", "addBrandApproval", "revokeBrandApproval",
  "getPublishState", "getPreviewLink", "setOrgReady",
  "getShopWizard", "saveShopWizard", "listShopWizards", "deleteShopWizard", "buildProductFromBlank",
  "getSetupWizard", "saveSetupWizard",   // Get started: the setup questions (phase 11)
  "listThreads", "saveThread", "deleteThread", "importThreadChart",
  "listSpoolSizes", "saveSpoolSize", "deleteSpoolSize", "saveThreadInventory", "deleteThreadInventory",
  "getNeedleSettings", "saveNeedleSize", "deleteNeedleSize", "saveNeedleType", "deleteNeedleType",
  "listHoops", "saveHoop", "deleteHoop",
  "listLocations", "saveLocation", "deleteLocation",
  "listProductCategories", "saveProductCategory", "deleteProductCategory",
  "listProductGraphicImages", "setProductGraphicImage", "deleteProductGraphicImage", "moveProductGraphicImages",
  "listDesigns", "getDesign", "saveDesign", "deleteDesign", "saveDesignVersion", "updateDesignVersionColors", "setProductDesign",
  "listProductDesigns", "setProductDesigns", "getOrderItemDesigns", "saveOrderItemDesign", "getCatalogIssues", "getBlankReadyCounts",
  "getOrderItemFiles", "saveOrderItemFile", "deleteOrderItemFile",
  "listMachines", "getMachine", "saveMachine", "deleteMachine", "setMachineHoop", "setMachineNeedle",
  "recordMachineDiscovery", "getProductionQueue", "markManufacturedOnMachine",
  "listAbortReasons", "saveAbortReason", "deleteAbortReason",
  "listActiveRuns", "startRun", "completeRun", "getRunStats", "abortRun", "markHoopingDone", "getRunReportByDesign",
  "setMachineStitchCount", "listMaintenanceTasks", "saveMaintenanceTask", "deleteMaintenanceTask", "recordMaintenance", "getMaintenanceLog", "setDesignVersionStitches", "fillDesignStitchCounts",
  "receiveBlanks", "receiveBlankOrder", "addBlankSizes", "readInvoiceWithAi", "writeOffBlanks", "countBlankStock", "getBlankMovements", "voidInventoryMovement", "restoreInventoryMovement", "getInventoryReport", "previewBlankCatchUp", "applyBlankCatchUp", "previewTransferCatchUp", "applyTransferCatchUp",
  "getBlankLinks", "setBlankLink", "saveBlankLinks", "deleteBlankLink",
  "getReadyToShip", "setReadyToShipQty", "makeForStock", "getFinishedGoodsMovements", "voidFinishedGoodsMovement",
  "listGraphics", "saveGraphic", "deleteGraphic", "setProductGraphicColorBlocked", "getTierPrices", "setTierPrices",
  "listTransfers", "saveTransfer", "deleteTransfer", "receiveTransferSheet", "writeOffTransfers", "countTransferStock", "getTransferSheet", "editTransferSheet",
  "getTransferMovements", "voidTransferMovement", "restoreTransferMovement",
  "getTransferQueue", "setTransferReceived", "getGangSheet", "makeTransferLine", "setTransfersApplied", "refreshOrderFromCatalog",
  // Decoration types (migrations/0118): which types the shop does and what each costs; the one Run order; outside digitizing.
  "getDecorationSettings", "updateDecorationSettings", "priceDecoration", "getRunQueue", "setDecorationStarted", "makeDecoratedLine",
  "listDigitizingJobs", "saveDigitizingJob", "deleteDigitizingJob",
  // Phase 9 (migrations/0122): the capacity calendar and its settings, supplies stock, staff time, scanning an order
  // and its job ticket.
  "getCapacityPlan", "listCapacityResources", "saveCapacityResource", "deleteCapacityResource", "setCapacityException", "getCapacitySettings", "updateCapacitySettings",
  "listSupplies", "saveSupply", "receiveSupply", "countSupply", "adjustSupply", "listSupplyMovements", "voidSupplyMovement", "listSupplyUsage", "saveSupplyUsage",
  "clockIn", "clockOut", "myTimeStatus", "listTimeEntries", "getTimesheet", "saveTimeEntry", "voidTimeEntry",
  "findOrder", "getJobTicket",
]);

// ---- Roles: see functions/_lib/permissions.js (ACTION_PERM) and functions/_lib/adminAuth.js -----
// The combination a Stock window action is about (migrations/0080): `color` + `picks` [{location, graphicId, ink}],
// or `variant` (the key of one already in stock). db.js checks the picks against the product, as an order's are.
function stockComboArgs_(b) {
  const args = {};
  if (b.variant != null) { if (typeof b.variant !== "string" || b.variant.length > 2000) return { error: "That combination isn't valid." }; args.variant = b.variant; }
  if (b.color != null) { if (typeof b.color !== "string" || b.color.length > 60) return { error: "Pick a garment color." }; args.color = b.color; }
  if (b.picks != null) {
    if (!Array.isArray(b.picks) || b.picks.length > 20) return { error: "Pick the graphics of the pieces." };
    const picks = [];
    for (const x of b.picks) {
      if (!x || typeof x.location !== "string" || x.location.length > 60) return { error: "Pick the graphics of the pieces." };
      const gid = x.graphicId == null || x.graphicId === "" ? null : Number(x.graphicId);
      if (gid != null && !(Number.isInteger(gid) && gid > 0)) return { error: "Pick the graphics of the pieces." };
      picks.push({ location: x.location, graphicId: gid, ink: typeof x.ink === "string" ? x.ink.slice(0, 60) : "" });
    }
    args.picks = picks;
  }
  return { args };
}

// The product's pricing-awareness numbers (migrations/0067), each optional: minutes to make one item (0–1440),
// an extra DTF / transfer cost and a shop-supplies override per item ($0–$1,000). Blank / null clears it.
function checkCosting_(b) {
  const bad = (v, max) => v !== undefined && v !== null && v !== "" && !(Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= max);
  if (bad(b.runMinutes, 1440)) return "Run time must be a number of minutes from 0 to 1440.";
  if (bad(b.transferCost, 1000)) return "DTF / transfer cost must be between $0 and $1,000.";
  if (bad(b.suppliesCost, 1000)) return "Shop supplies cost must be between $0 and $1,000.";
  return "";
}

// ---- Global settings sections: what each one's form sends, checked the same way wherever it is saved ----
// (its own action, or Global settings → Save, saveGlobalSettingsAll). Each returns { error } or what to save.
// Sales tax: rate 0–15%, the home state, inside or on top of prices. `country` is the Region's (the one being saved
// with it, on Global settings).
const rateTyped_ = (v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "");
function salesTaxInput_(b, country) {
  // Nothing typed is not 0%: Number(null) and Number("") are 0, and every new order would stop charging tax.
  const typed = b && b.ratePercent;
  if (!rateTyped_(typed)) return { error: "Type the sales tax rate, or 0 if you don't collect sales tax." };
  const pct = Number(typed);
  if (!Number.isFinite(pct) || pct < 0 || pct > 15) return { error: "The tax rate must be between 0% and 15%." };
  // The home state's 2-letter code; blank = not set (then nothing counts as out of state).
  // Outside the US (Region → country OTHER) it's the home region as free text ("Ontario"),
  // compared with an order's region without regard to case.
  const usFormats = country === "US";
  const jurisdiction = usFormats ? String(b.jurisdiction || "").trim().toUpperCase()
    : String(b.jurisdiction || "").trim().replace(/\s+/g, " ").slice(0, 50);
  if (usFormats && jurisdiction && !/^[A-Z]{2}$/.test(jurisdiction)) return { error: "The state must be a 2-letter state code, like NY." };
  // Tax inside the listed prices ("inclusive") or added on top ("exclusive"). Left out = unchanged.
  // Like the rate, it applies to new orders only (each order keeps its own).
  const taxMode = b.taxMode == null || b.taxMode === "" ? undefined : String(b.taxMode);
  if (taxMode !== undefined && taxMode !== "inclusive" && taxMode !== "exclusive") {
    return { error: "The tax mode must be \"inclusive\" (prices include tax) or \"exclusive\" (tax added on top)." };
  }
  // The other states the business collects in (phase 10): [{ state, ratePercent }]. Left out = unchanged. db.js
  // buildSalesTaxSettings checks the codes, duplicates, the home state and the count.
  let states;
  if (b.states !== undefined && b.states !== null) {
    if (!Array.isArray(b.states)) return { error: "The other states must be a list." };
    if (!usFormats && b.states.length) return { error: "Other states' rates are for US addresses only (Region → United States)." };
    states = [];
    for (const x of b.states) {
      const st = String((x && x.state) || "").trim().toUpperCase(), p = Number(x && x.ratePercent);
      if (!/^[A-Z]{2}$/.test(st)) return { error: "Each other state needs its 2-letter state code." };
      if (!rateTyped_(x && x.ratePercent) || !Number.isFinite(p) || p < 0 || p > 15) return { error: `${st}'s tax rate must be between 0% and 15%.` };
      states.push({ state: st, rateBps: Math.round(p * 100) });
    }
  }
  return { rateBps: Math.round(pct * 100), jurisdiction, taxMode, states };
}
// The other states as the admin reads them: [{ state, rateBps, ratePercent }].
const salesTaxStatesView_ = (s) => ((s && s.states) || []).map(x => ({ state: x.state, rateBps: x.rateBps, ratePercent: x.rateBps / 100 }));
// Bookkeeping: the date a sale counts on.
function saleDateInput_(v) {
  const saleDate = String(v || "");
  return saleDate === "shipped" || saleDate === "placed" ? { saleDate }
    : { error: "Choose when a sale counts: \"shipped\" (ships or is delivered) or \"placed\" (the order is placed)." };
}
// Pricing: the form's dollars and percent as cents and basis points (db.js buildPricingSettings checks the ranges).
// The large order discount's words on the order (migrations/0132): its note, as the order's discount line shows it.
const LARGE_ORDER_NOTE_ = "Large order discount";
function pricingInput_(b) {
  b = b || {};
  const money = (v) => v === null || v === undefined || v === "" ? null : Math.round(Number(v) * 100);
  return { cardPctBps: b.cardPct === "" || b.cardPct == null ? null : Math.round(Number(b.cardPct) * 100), cardFixedCents: money(b.cardFixed),
    suppliesCents: money(b.supplies), targetHourlyCents: money(b.targetHourly), targetIncomeCents: money(b.targetIncome),
    // migrations/0132: left undefined when the page doesn't send them, so the saved values stay.
    shipSurchargeCents: b.shipSurcharge === undefined ? undefined : money(b.shipSurcharge),
    largeOrderDiscount: b.largeOrderDiscount === undefined ? undefined : b.largeOrderDiscount !== false };
}
// Global settings → Save (saveGlobalSettingsAll): each section, the action that saves it on its own — whose
// permission (ACTION_PERM) and feature switch (FEATURE_ACTIONS) the section needs — and its name in messages.
// In the order they are checked.
const GLOBAL_SETTINGS_SECTIONS_ = {
  locale: { action: "updateLocaleSettings", label: "Region" },
  features: { action: "updateFeatures", label: "Features" },
  payments: { action: "updateGlobalSettings", label: "Payment methods" },
  salesTax: { action: "updateSalesTaxSettings", label: "Sales tax" },
  accounting: { action: "updateAccountingSettings", label: "Bookkeeping" },
  business: { action: "updateBusinessProfile", label: "Business profile" },
  email: { action: "updateEmailSettings", label: "Email" },
  digital: { action: "updateDigitalSettings", label: "Digital products" },
  machine: { action: "updateMachineSettings", label: "Machine settings" },
  pricing: { action: "updatePricingSettings", label: "Pricing" },
  rush: { action: "updateRushSettings", label: "Rush fee" },
  decoration: { action: "updateDecorationSettings", label: "Decoration types" },
  discountRules: { action: "updateDiscountRules", label: "Discount codes" },
  giftCards: { action: "updateGiftCardSettings", label: "Gift cards" },
  terms: { action: "updateTermsSettings", label: "Net 30 terms" },
  capacity: { action: "updateCapacitySettings", label: "Scheduling" },   // phase 9: chunks, minutes per type, ship days
  updates: { action: "updateUpdateCheck", label: "Updates" },   // the web version's "Check for updates" (updateCheck.js)
  // Phase 11: Get started's Apply records { preset, answers } as applied, in the same write as the settings it sends.
  setupWizard: { action: "saveSetupWizard", label: "Setup questions" },
};

// Setup status's rows (functions/_lib/setupStatus.js) from what the database holds: for getSetupStatus, and the
// `ready` booleans of getSetupWizard. Says only whether each thing is set — never a key, token or id.
async function setupStatusItems_(env) {
  const safe = async (f, fallback) => { try { return await f(); } catch (e) { return fallback; } };
  const [business, salesTax, locale, global, setupWizard] = await Promise.all([
    safe(() => getBusinessProfile(env.DB), {}), safe(() => getSalesTaxSettings(env.DB), {}), safe(() => getLocaleSettings(env.DB), {}),
    safe(() => getGlobalSettings(env.DB), {}), safe(() => getSetupWizard(env.DB), null),
  ]);
  const mailbox = await safe(async () => emailMailboxForBrowser(await getEmailMailbox(env.DB)), null);
  // Database updates this code needs that the database hasn't had (migrationCheck.js): the Database line says so.
  const pending = await safe(() => pendingMigrations(env.DB), null);
  const migrations = pending ? { pending, note: pendingMigrationsNote(pending) } : null;
  // A shown product that takes the customer's own design: its shop page takes uploads from anyone (customer-design.js).
  const customDesign = await safe(async () => !!(await env.DB.prepare("SELECT 1 AS x FROM products WHERE visible = 1 AND customDesign IS NOT NULL AND customDesign != '' LIMIT 1").first()), false);
  // The setup questions' row (phase 11): applied (now or before a restart), skipped or started — dates only.
  const wizardRow = setupWizard ? { appliedAt: setupWizard.appliedAt || setupWizard.lastAppliedAt || null, dismissedAt: setupWizard.dismissedAt || null, startedAt: setupWizard.startedAt || null } : null;
  return setupStatus(env, { business, salesTax, locale, payments: (global && global.enabledPayments) || null, mailbox, customDesign, setupWizard: wizardRow, migrations });
}

// A product's price must be entered: a flat price, or at least one size's (a blank box used to save as $0).
// `before` is the stored product on an update (only what's sent is checked there).
function checkProductPrice_(body, before) {
  const mode = body.pricingMode !== undefined ? body.pricingMode : (before ? before.pricingMode : undefined);
  // A digital product (migrations/0086) is one file set at one price: no sizes, colors or options.
  const digital = body.digital !== undefined ? !!body.digital : !!(before && before.digital);
  if (digital && mode && mode !== "flat") return "A digital product has one price — set Pricing to one price for all.";
  if (digital && (body.configurable === true || (body.configurable === undefined && before && before.configurable))) return "A digital product can't have options to choose — untick Configurable.";
  const money = (v) => v !== null && v !== "" && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0;
  if (mode === "flat") {
    if (body.flatPrice === undefined && before) return "";
    if (!money(body.flatPrice)) return "Enter the product's price.";
  } else if (mode === "sized") {
    if (body.sizePricing === undefined && before) return "";
    const entries = Object.entries(body.sizePricing && typeof body.sizePricing === "object" ? body.sizePricing : {});
    if (!entries.length) return "Enter a price for at least one size.";
    const bad = entries.filter(([, v]) => !money(v)).map(([k]) => k);
    if (bad.length) return "Enter a price for " + bad.join(", ") + " (or leave the size out).";
  }
  return "";
}

// Who may use each action: functions/_lib/permissions.js ACTION_PERM (function + level, per role on
// Users → Roles and permissions). An action missing there is refused to everyone but admins — and so is
// every action if the map itself were missing (tests that load this file as plain source stub the gate).
const ACTION_PERM_ = typeof ACTION_PERM !== "undefined" ? ACTION_PERM : Object.create(null);

// Closed (filed) months: periodGuard (in handleOrdersPost_ below) works out the months an action would change and
// refuses one that is closed. Every action that can change something (edit or full in ACTION_PERM) is either named
// in periodGuard's rules or here, as touching no month's numbers (set-up, catalog, production, messages, settings).
// test242 fails for an action in neither, so a new action can't miss the closed-month check by being forgotten.
const NO_MONTH_ACTIONS = new Set([
  // A read that the digitizing form's editors may also make (permissions.js ALSO): it changes nothing.
  "listVendors",
  // A read (Home's old unpaid orders), and voiding them together: it checks each order's own months itself.
  "getStaleUnpaidOrders", "bulkVoidOrders",
  // Orders: details, files, steps that don't date stock, shipping, messages, downloads
  "updateCustomerInfo", "setOrderDates", "setOrderDueDate", "bulkSetDueDate", "refreshOrderFromCatalog", "saveOrderItemFile", "saveOrderItemDesign",
  "sendDesignVerification", "deleteOrderItemFile", "useBlanksFromStock", "releaseSetAsideStock", "getLineBlankChoices", "setLineBlank", "addBlankShipment", "updateBlankShipment", "checkBlankShipments",
  "deleteBlankShipment", "setOrderCompleted", "checkDeliveries", "recordTracking", "bulkRecordTracking", "createShippingPaymentLink", "sendInvoice",
  "resendEmail", "resendDownloads", "resetDownloads", "revokeDownloads", "importOrders",
  "setPayOnDelivery",   // pay on delivery (migrations/0105): no money moves, only whether the steps wait for it
  // Net 30 with a PO (migrations/0121): no money moves either — the order stays owed until payments arrive, which are
  // dated as any payment is. Terms, days, the PO and accepting it only decide when the steps may go on and when it's due.
  "setOrderTerms", "acceptOrderPo", "updateTermsSettings",
  "confirmNet30Hold", "refuseNet30Hold",   // migrations/0128: a storefront order's Net 30 confirmed or refused
  // QuickBooks export (phase 8): the account names a file is written with. No money moves and no month's numbers change.
  "updateQuickBooksSettings",
  // Customer-supplied garments: counting the customer's own garments in touches no stock and no cost.
  "checkInGarments", "undoGarmentCheckin",
  // Customer records (migrations/0108): who an order belongs to and who is tax-exempt from now on. An order's own
  // tax was settled when it was placed, so linking, merging or exempting a customer changes no month's numbers.
  "saveCustomer", "setCustomerArchived", "mergeCustomers", "setOrderCustomer",
  // Quotes (migrations/0109): a quote is no sale. Converting one makes an order today, so convertEstimate is in
  // periodGuard's rules instead, as a Local sale is.
  "createEstimate", "saveEstimate", "sendEstimate", "cancelEstimate",
  // Discount codes (migrations/0115): a code is no sale. What one takes off is booked on the order it was used on.
  "saveDiscountCode", "createDiscountCodes", "setDiscountCodeActive", "deleteDiscountCode",
  "checkLocalSaleCode",   // only checks a code for the Local sale window (the sale itself is createLocalSale's)
  // Gift cards (migrations/0120): a card is money held for a customer, no sale. What one pays on an order is a payment,
  // booked in the month it is spent (redeemGiftCard and refundToGiftCard are in periodGuard's rules); issuing, adjusting,
  // voiding and showing or resending a card, and the two rules in Global settings, touch no month's numbers.
  "issueGiftCard", "adjustGiftCard", "voidGiftCard", "resendGiftCard", "revealGiftCardCode", "updateDiscountRules", "updateGiftCardSettings",
  // Reads that the screens with a code box or a payment form may also make (permissions.js ALSO): they change nothing.
  "getDiscountRules", "getGiftCardSettings", "getOrderForReorder",   // (…and a read made at Edit: it starts a Local sale)
  // Email campaigns (migrations/0117): marketing email is no sale; a code a campaign makes is booked where it is used.
  "saveCampaign", "copyCampaign", "deleteCampaign", "sendCampaignTest", "scheduleCampaign", "cancelCampaign", "runCampaignQueue", "setMarketingOptOut",
  // Run order and transfer sheets
  "startRun", "completeRun", "abortRun", "markManufacturedOnMachine", "setTransferReceived", "setTransfersApplied",
  // Decoration types (migrations/0118): the type list and its prices apply from now on; Start only notes that work began;
  // outside digitizing's records are no sale (its expense, when one is recorded, is in periodGuard's rules); the price
  // helper only works a price out. makeDecoratedLine dates blank use, as makeTransferLine does: periodGuard's.
  "updateDecorationSettings", "setDecorationStarted", "deleteDigitizingJob", "priceDecoration",
  // Catalog and shops
  "createProduct", "updateProduct", "applyDesignToProducts", "setProductVisible", "setProductOrder", "createProductVersion", "copyProductVersionSettings", "separateProductVersion",
  "copyProductsFromOrg", "importProducts", "setProductDesign", "setProductDesigns", "setProductGraphicImage", "setProductGraphicColorBlocked", "setTierPrices",
  "confirmProductPrices", "deleteProductGraphicImage", "moveProductGraphicImages", "addProductFileFromDesign", "deleteProductFile", "createOrg", "updateOrg", "setupOrgDomain", "publish",
  "setOrgReady", "saveShopWizard", "buildProductFromBlank", "previewDiscardShopChanges", "deleteShopWizard", "discardShopChanges", "saveDesign",
  "saveDesignVersion", "updateDesignVersionColors", "setDesignVersionStitches", "fillDesignStitchCounts", "deleteDesign", "saveGraphic", "deleteGraphic",
  "saveProductCategory", "deleteProductCategory", "saveLocation", "deleteLocation", "updateBrandRules", "addBrandApproval", "applyRulePrices",
  "revokeBrandApproval", "setBoxPresets",
  // A shop's fundraiser (migrations/0110) applies to orders placed after it is set: each line keeps what it raised.
  "setOrgFundraiser",
  // Production
  "saveMachine", "setMachineHoop", "setMachineNeedle", "recordMachineDiscovery", "setMachineStitchCount", "deleteMachine", "saveMaintenanceTask",
  "deleteMaintenanceTask", "recordMaintenance", "saveHoop", "deleteHoop", "saveThread", "importThreadChart", "saveSpoolSize", "saveThreadInventory",
  "saveNeedleSize", "saveNeedleType", "deleteThread", "deleteSpoolSize", "deleteThreadInventory", "deleteNeedleSize", "deleteNeedleType",
  "listAbortReasons", "saveAbortReason", "deleteAbortReason",
  // Inventory set-up (stock received, counted or written off is dated, and in periodGuard)
  "createInventoryItem", "updateInventoryItem", "createBlank", "updateBlank", "addBlankSizes", "readInvoiceWithAi", "markBlankPricesChecked", "setBlankArchived", "setBlankLink",
  "saveBlankLinks", "deleteBlankLink", "applyBlankCatchUp", "importBlanks", "applyVendorBlanks", "copyVendorImage", "removeBlankImages", "deleteInventoryItem",
  "deleteBlank", "mergeBlanks", "recomputeBlankAverageCosts", "recordRestockOrder", "cancelRestockOrder", "saveVendor", "deleteVendor", "previewSupplierOrder",
  "placeSupplierOrder", "confirmSupplierOrder", "cancelSupplierOrder", "saveTransfer", "applyTransferCatchUp", "deleteTransfer",
  // Finance set-up, statements, and the periods themselves (listAccounts and listExpenseCategories only read: they
  // are here because the Receive forms' pickers ask for them at Edit)
  "listAccounts", "listExpenseCategories", "saveRecurringExpense", "stopRecurringExpense", "saveExpenseCategory", "deleteRecurringExpense", "deleteExpenseCategory",
  "saveAccount", "saveMoneyDefaults", "setRecordReceipt", "importStatement", "autoMatchStatement", "matchStatementLine", "unmatchStatementLine",
  "ignoreStatementLine", "reconcileMonth", "unreconcileMonth", "saveShopRate", "closePeriod", "reopenPeriod",
  // Settings
  "saveGlobalSettingsAll", "updateGlobalSettings", "updateFeatures", "updateBusinessProfile", "updateLocaleSettings", "updateSalesTaxSettings", "updateShipFromAddress",
  "updateAccountingSettings", "updateMachineSettings", "updatePricingSettings", "updateRushSettings", "updateEmailSettings",
  "updateUpdateCheck",   // Global settings → Updates: whether the web version asks GitHub once a day for a newer release
  "checkUpdatesNow",     // …and its Check now: only the last check's record changes
  "getSelfUpdate", "connectSelfUpdate", "disconnectSelfUpdate", "startSelfUpdate", "stepSelfUpdate", "cancelSelfUpdate",   // the one-click update: GitHub, D1 and R2 only
  "sendSampleEmail", "sendTestEmail", "checkMailbox", "updateDigitalSettings", "getCloudflareSetup", "connectCloudflare", "backfillStripeFees",
  "saveServiceKey", "removeServiceKey",   // a key saved as (or removed from) a Worker secret (phase 11): no month's numbers change
  "saveVendorConnection", "testVendorConnection", "linkVendorConnectionBlanks", "deleteVendorConnection", "deleteOrphanImages",
  "clearSystemIssues",   // Communications: the list of problems for the next roll-up
  "updateOwnerEmailSettings",   // Communications: which emails reach the owner, and when (right away, or in the daily roll-up)
  "saveSetupWizard",   // Get started (phase 11): where the setup questions are and what was answered; Apply is saveGlobalSettingsAll
  // Phase 9 (migrations/0122). The capacity plan is worked out when read: who and what is available, and the Scheduling
  // settings, change no month's numbers. Supplies are no inventory in the books (their use is a cost on the order's
  // profit, not a booked movement), so receiving, counting and voiding them touches no month either. Staff time is
  // labor on profit per job, never a booked expense.
  "saveCapacityResource", "deleteCapacityResource", "setCapacityException", "updateCapacitySettings",
  "saveSupply", "receiveSupply", "countSupply", "adjustSupply", "voidSupplyMovement", "saveSupplyUsage",
  "clockIn", "clockOut", "saveTimeEntry", "voidTimeEntry",
  // The Orders board (phase 12, migrations/0124): its views are how orders are shown, no money. Taking back one's own
  // step (undoFulfillmentStage) checks the closed months itself, as setOrderDates does: Shipped, Delivered and
  // Completed are the sale date when orders count as sold when they ship.
  "saveBoardView", "deleteBoardView", "setBoardViewRoles", "resetBoardView", "undoFulfillmentStage",
]);

// Costs in a reply (stripCosts_ in handleOrdersPost_): which fields are costs, by kind of answer.
const COST_FIELDS_ = {
  products: (k) => /^(transferCost|suppliesCost)(Cents)?$/.test(k),
  stock: (k) => /^(cost|avgCost|value|unitCost)(Cents)?$/.test(k),
  purchases: (k) => /^purchasePrice/.test(k) || /^(unitCost|cost)(Cents)?$/.test(k),
  // Blanks (owner's decision, 2026-11-23): a role that may only read Blanks sees their stock and details, never their
  // money — no average cost, vendor price (or when it was entered), MAP, movement cost, or anything worked out from them.
  blanks: (k) => /^(purchasePrice|vendorPrice|vendorPriceAt|mapPrice)(Cents)?$/.test(k),   // a blank's sizes
  blankPrices: (k) => /^(price|previous)(Cents)?$/.test(k),                                // a blank's vendor-price history
  catchUp: (k) => /^(unitCost|cost|oldCost|total|replacedEstimate|recostTotal)(Cents)?$/.test(k),   // Use blanks / transfers for past orders
  vendorPlan: (k) => /^(price|current|map|mapCurrent)$/.test(k),                         // a vendor file's plan, per size
  vendorProducts: (k) => /^(prices|maps)$/.test(k),                                      // products fetched from a vendor
  colorGroups: (k) => /^(costs|sizePricing|flatPrice)$/.test(k),                         // color groups priced on blank cost
  blankOrder: (k) => /^(price|vendorPrice|vendorPriceAt|purchasePrice|cost)(Cents)?$/.test(k),   // Blanks to order, free shipping
  // A blank or transfer stock movement: its cost, and the vendor invoice it was received on (a receipt shows the prices).
  // The "(landed cost incl. $X …)" part of its note goes too (movementCostsFor_).
  movements: (k) => /^(cost|avgCost|value|unitCost)(Cents)?$/.test(k) || /^receipt(Key|Name)$/.test(k),
  // A received transfer sheet (db.js getTransferSheet): its total, each row's dollars and per-item price, the written-off
  // and personal amounts, and its invoice. The rows' % of the sheet, counts, vendor and date stay.
  transferSheet: (k) => /^(total|stock|amount|perItem|cents)(Cents)?$/.test(k) || /^receipt(Key|Name)$/.test(k),
  supplierOrders: (k) => /^(total|unit|price)(Cents)?$/.test(k),                         // a supplier order's total, its lines' prices
};
// The landed-cost part of a received blank's note, "(landed cost incl. $12.50 shipping & other costs)", as receiveBlanks
// and Record order write it: money, so it is taken out when read for a role that isn't sent costs (old notes included).
const LANDED_NOTE_RE_ = /\s*\(landed cost incl\.[^)]*\)/g;
// A copy of `v` without the fields `drop` names, at any depth.
const dropFields_ = (v, drop) => Array.isArray(v) ? v.map(x => dropFields_(x, drop))
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => !drop(k)).map(([k, x]) => [k, dropFields_(x, drop)])) : v;
// Audit entries whose detail is money: pricing settings, the shop rate, payments, expenses (and recurring ones) — and
// (2026-11-24) what stock cost: blank and transfer receipts, their unit costs and totals, vendor prices, average costs,
// catch-up costs, stock made at a cost, a receipt's account, supplier orders' totals, statement entries and
// reconciliations, deposit mapping and Stripe fees, and the blank costs behind a product's confirmed prices. Their
// rows stay; their detail goes to a role without costs.view (auditCostsFor_). Counts, write-offs, links and names stay.
const MONEY_AUDIT_ACTIONS_ = new RegExp("^(settings\\.pricing|settings\\.decoration_prices_set|digitizing\\.|settings\\.shop_rate|payment\\.|expense\\.|recurring_expense\\.|fundraiser\\.payout_recorded$|" +
  "inventory\\.(received|order_received|receipt_account_changed|vendor_prices_changed|average_cost_recomputed|catch_up|movement_voided|movement_restored|made_for_stock)$|" +
  "transfer\\.(received|sheet_edited|catch_up|movement_voided|movement_restored|receipt_account_changed)$|" +
  "supplier_order\\.(placed|failed)$|supply\\.received$|statement\\.(created_entry|reconciled)$|payments\\.(deposit_mapped|stripe_fees_backfilled)$|product\\.prices_confirmed$)");
// A product's own costs in a product.created / product.updated entry's changes (the rest of the change stays).
const PRODUCT_COST_AUDIT_FIELDS_ = ["transferCost", "suppliesCost"];

// ---- Features (Global settings → Features; db.js FEATURES) ---------------------------------------
// Which optional feature an admin action belongs to. An action listed here is refused (403) while
// its feature is switched off — checked in ONE place, right after the host check below, before any
// action runs. An action that isn't listed is always available. A new action for one of these
// areas must be added here; the features test fails for a catalog-admin action that is in neither this
// map nor its own "always on" list.
const FEATURE_ACTIONS = {
  production: [
    "listThreads", "saveThread", "deleteThread", "importThreadChart",
    "listSpoolSizes", "saveSpoolSize", "deleteSpoolSize", "saveThreadInventory", "deleteThreadInventory",
    "getNeedleSettings", "saveNeedleSize", "deleteNeedleSize", "saveNeedleType", "deleteNeedleType",
    "listHoops", "saveHoop", "deleteHoop",
    "listDesigns", "getDesign", "saveDesign", "deleteDesign", "saveDesignVersion", "updateDesignVersionColors",
    "setProductDesign", "listProductDesigns", "setProductDesigns", "previewProductHoopings", "getOrderItemDesigns", "saveOrderItemDesign",
    "listMachines", "getMachine", "saveMachine", "deleteMachine", "setMachineHoop", "setMachineNeedle", "recordMachineDiscovery",
    "getMachineSettings", "updateMachineSettings",
    "getProductionQueue", "markManufacturedOnMachine",
    "listAbortReasons", "saveAbortReason", "deleteAbortReason",
    "listActiveRuns", "startRun", "completeRun", "getRunStats", "abortRun", "markHoopingDone", "getRunReportByDesign",
    "setMachineStitchCount", "listMaintenanceTasks", "saveMaintenanceTask", "deleteMaintenanceTask", "recordMaintenance", "getMaintenanceLog", "setDesignVersionStitches", "fillDesignStitchCounts",
    // The one Run order (every decoration type's work) and the DTF transfer actions that were not gated before it.
    "getRunQueue", "setDecorationStarted", "makeDecoratedLine",
    "getTransferQueue", "getGangSheet", "setTransferReceived", "setTransfersApplied", "makeTransferLine",
  ],
  bookkeeping: [
    "listClosedPeriods", "closePeriod", "reopenPeriod", "getAccountantExport", "getTaxPacketExtras",
    "getReconciliation", "importStatement", "autoMatchStatement", "matchStatementLine", "unmatchStatementLine",
    "ignoreStatementLine", "createFromStatementLine", "reconcileMonth", "unreconcileMonth", "listCashoutPayments",
    "listAccounts", "saveAccount", "saveMoneyDefaults", "listMoney", "saveMoneyEntry", "deleteMoneyEntry", "setPaymentAccount",
    "getAccountRegister", "setRecordReceipt", "previewReceiptAccountChange", "setReceiptAccount",
    "listExpenseCategories", "saveExpenseCategory", "deleteExpenseCategory", "getShopRate", "saveShopRate",
    "listExpenses", "saveExpense", "deleteExpense", "getExpenseReport", "previewExpenseImport", "importExpenses",
    "listRecurringExpenses", "saveRecurringExpense", "stopRecurringExpense", "deleteRecurringExpense",
    // A payout to a shop's fundraiser is an expense; the Fundraising report itself works without Bookkeeping.
    "recordFundraiserPayout",
    // QuickBooks export (phase 8): the books, so Bookkeeping's. The account mapping lives on its page.
    "getQuickBooksSettings", "updateQuickBooksSettings", "getQuickBooksExport",
  ],
  // (Reading the ship-from address isn't behind the switch: Global settings shows it as soon as
  // Shipping is ticked, before it's saved on.)
  shipping: [
    "updateShipFromAddress", "getBoxPresets", "setBoxPresets",
    "getOrderForShipping", "checkDeliveries", "checkBlankShipments",
  ],
  designVerification: [
    "sendDesignVerification", "listDesignVerifications",
  ],
  digital: [
    "getDigitalSettings", "updateDigitalSettings", "listProductFiles", "deleteProductFile", "addProductFileFromDesign",
    "getOrderDownloads", "resendDownloads", "resetDownloads", "revokeDownloads",
  ],
  // Quotes (migrations/0109). The customer's side (functions/api/estimate.js) checks the same switch itself.
  quotes: [
    "listEstimates", "getEstimate", "createEstimate", "saveEstimate", "sendEstimate", "convertEstimate", "cancelEstimate",
  ],
  // Discount codes (migrations/0115). The storefront's checkDiscountCode and an order sending a code check the same
  // switch themselves (they are the customer's side, not admin actions).
  discounts: [
    "listDiscountCodes", "getDiscountCode", "saveDiscountCode", "createDiscountCodes", "setDiscountCodeActive", "deleteDiscountCode",
    "checkLocalSaleCode",
    // Codes on an existing order (phase 6): the order page's "Add code" and the code's ×.
    "applyOrderDiscountCode", "removeOrderDiscountCode",
  ],
  // Gift cards (migrations/0120). The customer's side (checkGiftCard, buyGiftCard and the cards on an order) checks the
  // same switch itself. The two rules in Global settings stay available when it is off, as the other settings do.
  giftCards: [
    "listGiftCards", "getGiftCard", "revealGiftCardCode", "issueGiftCard", "adjustGiftCard", "voidGiftCard", "resendGiftCard", "giftCardTotals",
    "redeemGiftCard", "refundToGiftCard",
    // The Gift card liability report (phase 8): what is held on cards, month by month.
    "getGiftCardLiability",
  ],
  // Email campaigns (migrations/0117). The checkout's and Local sale's box check the same switch themselves.
  emailCampaigns: [
    "getCampaignStatus", "listCampaigns", "getCampaign", "previewAudience", "saveCampaign", "copyCampaign", "deleteCampaign",
    "sendCampaignTest", "scheduleCampaign", "cancelCampaign", "runCampaignQueue", "setMarketingOptOut",
  ],
  // Customer-supplied garments (migrations/0121): checking them in. The one feature that is off until switched on
  // (db.js normalizeFeatures); each action also asks ownGarmentsOn_ itself, so a catalog cached before the switch
  // existed can't let them through. A line marked as the customer's own on a sale, a quote or Edit items is refused there.
  ownGarments: [
    "checkInGarments", "undoGarmentCheckin", "listGarmentCheckins",
  ],
  // Phase 9 (migrations/0122). The Scheduling settings (getCapacitySettings / updateCapacitySettings) stay available
  // when it is off, as the other Global settings do; a shop's "Show the soonest ship date" needs it on (catalog.js).
  scheduling: [
    "getCapacityPlan", "listCapacityResources", "saveCapacityResource", "deleteCapacityResource", "setCapacityException",
  ],
  supplies: [
    "listSupplies", "saveSupply", "receiveSupply", "countSupply", "adjustSupply", "listSupplyMovements", "voidSupplyMovement", "listSupplyUsage", "saveSupplyUsage",
  ],
  // Off until switched on (db.js FEATURES_OFF_UNLESS_ON_): each action also asks timeClockOn_ itself, as ownGarments' do.
  timeClock: [
    "clockIn", "clockOut", "myTimeStatus", "listTimeEntries", "getTimesheet", "saveTimeEntry", "voidTimeEntry",
  ],
};
const ACTION_FEATURE = {};
for (const [feature, actions] of Object.entries(FEATURE_ACTIONS)) for (const a of actions) ACTION_FEATURE[a] = feature;
// The desktop edition (hostConfig.js isDesktopEdition): actions that only work by reaching a service
// on the internet — sending email, Stripe, attaching a shop's web address. The desktop program
// leaves them out of its pages; these are refused (403) in case anything still asks.
const DESKTOP_REFUSED_ACTIONS = new Set([
  "createShippingPaymentLink", "backfillStripeFees", "readInvoiceWithAi",
  "setupOrgDomain", "getOrgDomainStatus", "getPreviewLink",
  "checkMailbox",   // the program checks its mailbox itself (desktop/mailer.js)
  "sendEstimate",   // a quote is answered on the shop's web page (?estimate=), which the desktop program has none of
  "updateUpdateCheck", "checkUpdatesNow",   // the web version's update check: the program has its own (Help → Check for updates when OpenDecoDesk opens)
  "getSelfUpdate", "connectSelfUpdate", "disconnectSelfUpdate", "startSelfUpdate", "stepSelfUpdate", "cancelSelfUpdate",   // …and its own updater
]);
const DESKTOP_REFUSED_MSG = "This needs the internet, so it isn't part of the desktop version.";
// …and sending email: refused until the owner sets up their mailbox in the program (hostConfig.js
// desktopEmailOn). An invoice is then the email itself, with no page to pay on (sendInvoice below).
const DESKTOP_EMAIL_ACTIONS = new Set(["sendTestEmail", "resendEmail", "sendInvoice", "sendCampaignTest", "scheduleCampaign", "runCampaignQueue"]);
const DESKTOP_EMAIL_OFF_MSG = "Email isn't set up. Add your mailbox under Global settings → Email.";
// …and supplier connections (PromoStandards: the directory, a supplier's live product data, ordering,
// shipment tracking) and fetching a supplier's pictures from the web: refused until the owner turns
// supplier connections on in the program (hostConfig.js desktopSuppliersOn). Importing a supplier's
// files (CSV, PDF invoices, product files) is always there: that reads a file on this computer.
const DESKTOP_SUPPLIER_ACTIONS = new Set([
  "copyVendorImage", "vendorDirectorySearch", "vendorDirectoryEndpoints", "saveVendorConnection", "testVendorConnection",
  "linkVendorConnectionBlanks", "fetchVendorProducts", "previewSupplierOrder", "placeSupplierOrder", "checkSupplierOrderShipments",
]);
const DESKTOP_SUPPLIERS_OFF_MSG = "Supplier connections need the internet — turn them on under Global settings → Supplier connections.";
const featureLabel_ = (key) => (FEATURES.find(f => f.key === key) || { label: key }).label;
const NO_SHIPPING_FEATURE_MSG = "Carrier shipping is turned off (Global settings → Features → Shipping). Use Local pickup or a custom delivery option with a flat fee instead.";
// A Deploy-button install before its Setup step (noDomainYet in onRequestPost). public/admin.js says the same (NO_DOMAIN_YET_).
const NO_DOMAIN_MSG = "This shop can't open for orders until your site has its own domain: each shop's address is <name>.<your domain>. Until then you can build it and preview it.";

// Finance → Shop rate as the page shows it: dollars.
function shopRateView_(r) {
  const d = (c) => c == null ? null : Math.round(c) / 100;
  return { period: r.period, hours: r.hours, hoursPerWeek: r.hoursPerWeek, weeksPerYear: r.weeksPerYear, timedHours: r.timedHours, profitPct: r.profitPct,
    running: r.running.map(c => ({ categoryId: c.categoryId, name: c.name, count: c.count, fromExpenses: d(c.fromExpensesCents), amount: d(c.cents), excluded: c.excluded, overridden: c.overridden, excludedByDefault: c.excludedByDefault })),
    extras: r.extras.map(x => ({ label: x.label, amount: d(x.cents) })),
    equipment: r.equipment.map(e => ({ expenseId: e.expenseId, description: e.description, date: e.date, cost: d(e.costCents), life: e.life, defaultLife: e.defaultLife, lifeOverridden: e.lifeOverridden, perYear: d(e.perYearCents) })),
    // Phase 10: equipment typed on the page, people and pay, the home office (the saved choices themselves come back
    // in cents as `input`; these are the worked-out figures).
    equipmentItems: (r.equipmentItems || []).map(e => ({ id: e.id, name: e.name, cost: d(e.costCents), inServiceDate: e.inServiceDate, years: e.years,
      alsoInExpenses: e.alsoInExpenses, inService: e.inService, perYear: d(e.perYearCents), counted: d(e.countedCents) })),
    people: (r.people || []).map(p => ({ id: p.id, name: p.name, userId: p.userId, annualPay: d(p.annualPayCents), hoursPerWeek: p.hoursPerWeek, weeksPerYear: p.weeksPerYear,
      hours: p.hours, hourly: d(p.hourlyCents) })),
    home: r.home ? { totalSqFt: r.home.totalSqFt, businessSqFt: r.home.businessSqFt, share: r.home.share, sharePct: r.home.sharePct, method: r.home.method,
      includeInTaxPacket: r.home.includeInTaxPacket,
      costs: r.home.costs.map(c => ({ id: c.id, label: c.label, kind: c.kind, amount: d(c.amountCents), per: c.per, yearly: d(c.yearlyCents), business: d(c.businessCents) })),
      shared: r.home.shared.map(x => ({ expenseId: x.expenseId, date: x.date, categoryId: x.categoryId, category: x.category, description: x.description, amount: d(x.amountCents), business: d(x.businessCents) })),
      sharedByCategory: r.home.sharedByCategory.map(c => ({ categoryId: c.categoryId, name: c.name, count: c.count, amount: d(c.cents), business: d(c.businessCents) })),
      costsYearly: d(r.home.costsYearlyCents), shared_total: d(r.home.sharedCents), totalYearly: d(r.home.totalYearlyCents), totalMonthly: d(r.home.totalMonthlyCents),
      actual: d(r.home.actualCents), simplifiedSqFt: r.home.simplifiedSqFt, simplified: d(r.home.simplifiedCents),
      yearly: d(r.home.yearlyCents), monthly: d(r.home.monthlyCents) } : null,
    homeOffice: d(r.homeOfficeCents || 0), totalPay: d(r.totalPayCents ?? r.ownerPayCents),
    running_total: d(r.runningCents), equipment_total: d(r.equipmentCents), overhead: d(r.overheadCents), ownerPay: d(r.ownerPayCents),
    overheadPerHour: d(r.overheadPerHourCents), payPerHour: d(r.payPerHourCents), profitPerHour: d(r.profitPerHourCents), rate: d(r.ratePerHourCents),
    saved: r.saved ? { overheadPerHour: d(r.saved.overheadPerHourCents), rate: d(r.saved.ratePerHourCents), savedAt: r.saved.savedAt || "" } : null };
}
// The People table's "Linked user" choices: active users only, {id, name} (the email when a user has no name). Only
// the Shop rate's own actions send it, so only roles that can open the Shop rate see the list.
async function shopRateUsers_(db) {
  try {
    const { results } = await db.prepare("SELECT id, name, email FROM users WHERE status = 'active' ORDER BY name COLLATE NOCASE, id").all();
    return (results || []).map(u => ({ id: Number(u.id), name: String(u.name || "").trim() || String(u.email || "") }));
  } catch (e) { return []; }
}
// Global settings → Email on a cloud install: how it sends, the mailbox (no password), what the hosted
// services have set, and whether a password can be stored (VENDOR_CREDENTIALS_KEY).
async function emailSendingView_(env) {
  return {
    mailbox: emailMailboxForBrowser(await getEmailMailbox(env.DB)),
    hosted: { resend: !!env.RESEND_API_KEY, cloudflare: !!((env.EMAIL && typeof env.EMAIL.send === "function") || (env.CF_EMAIL_API_TOKEN && env.CF_ACCOUNT_ID)) },
    credentialsReady: vendorCredentialsReady(env),
  };
}
// The saved mailbox password is only ever sent to the server it was saved for, as the same username.
// Another server or username needs the password typed again, so whoever may edit this setting can't
// point the saved password at a server of their own. (A new port or security on the same server is
// fine: smtp.js only ever sends the password over TLS, checked against that server's name.)
const SAVED_PASSWORD_OTHER_SERVER = "The mail server or username changed: enter the mailbox's password again.";
function savedMailboxPasswordFits_(saved, settings) {
  return !!(saved && saved.password) && saved.host === settings.host && saved.user === settings.user;
}
// What to save from Global settings → Email: { mailbox, passwordChanged } or { error }. A hosted service
// keeps the mailbox's settings and password, so switching back needs nothing typed again. A mailbox
// must be complete, have a password (typed now or saved before) and sign in.
async function mailboxToSave_(env, m) {
  const saved = await getEmailMailbox(env.DB);
  if (m.via !== "mailbox") return { mailbox: { ...saved, via: "hosted" }, passwordChanged: false };
  let settings;
  try { settings = smtpCleanSettings(m); } catch (e) { return { error: e.message }; }
  const typed = String(m.password || "");
  if (typed.length > 300) return { error: "That password is too long." };
  if (!vendorCredentialsReady(env)) return { error: "Set the VENDOR_CREDENTIALS_KEY variable (a long random string) in Cloudflare first: the mailbox's password is stored encrypted with it (docs/email.md)." };
  let password = typed;
  if (!password && saved.password && !savedMailboxPasswordFits_(saved, settings)) return { error: SAVED_PASSWORD_OTHER_SERVER };
  if (!password && saved.password) {
    try { password = ((await decryptVendorCredentials(env, saved.password)) || {}).password || ""; }
    catch (e) { return { error: "The saved password can't be read (was VENDOR_CREDENTIALS_KEY changed?). Enter it again." }; }
  }
  if (!password) return { error: "Enter the mailbox's password or app password." };
  const check = await smtpVerify(settings, password, { connect: env.__SMTP_CONNECT_FOR_TESTS });
  if (!check.ok) return { error: "Not saved: " + check.message };
  const stored = typed ? await encryptVendorCredentials(env, { id: "smtp", password: typed }) : saved.password;
  return { mailbox: { via: "mailbox", ...settings, password: stored }, passwordChanged: !!typed };
}

// Versioned list cache, write-through (db.js readCachedList_, migrations/0102): after an admin action that can
// change something (any edit or full level in ACTION_PERM), every cached list whose version moved is rebuilt and
// stored again, in waitUntil once the answer has gone, so the next screen to ask finds the new copy ready. Read
// actions and the storefront's skip it and pay nothing. Tests that load this file without db.js skip it too.
const listCacheOn_ = () => typeof listCacheVersions_ === "function" && typeof refreshCachedLists_ === "function";
const writesLists_ = (action) => { const p = ACTION_PERM_[action]; return Array.isArray(p) && p.some((e) => Array.isArray(e) && e[1] !== "read"); };
export async function onRequestPost(context) {
  const { request, env } = context;
  let action = null, asked = null;
  if (env && env.DB && request && typeof request.clone === "function") {
    try { asked = await request.clone().json(); action = asked && typeof asked.action === "string" ? asked.action : null; } catch (e) { /* not JSON: the handler answers */ }
  }
  // A request naming when something happened (`at`, a Local sale's `placedAt`, Edit dates): the install's time
  // zone first, so a refusal names times as the shop's clock reads them (db.js shopTime_), not New York's.
  // So does a date typed with no time (`date`, `receivedAt`, `occurredAt`): it is stored for the business's day (db.js dayStamp_).
  // And a report's range (`dateFrom` / `dateTo`): its days are cut on the business's clock, which db.js only knows from the
  // TIMEZONE variable once it has been resolved — else a new worker's first report would cut them in UTC.
  if (asked && (asked.at || asked.placedAt || asked.date || asked.receivedAt || asked.occurredAt || asked.dateFrom || asked.dateTo || action === "setOrderDates") && typeof resolveTimeZone === "function") await resolveTimeZone(env).catch(() => {});
  if (!listCacheOn_()) action = null;
  const before = action && writesLists_(action) ? await listCacheVersions_(env.DB).catch(() => null) : null;
  const res = await handleOrdersPost_(context, before);
  if (before && res && res.ok && typeof context.waitUntil === "function") context.waitUntil(refreshCachedLists_(env.DB, before).catch((e) => console.error("list cache refresh failed:", e)));
  return res;
}

// `listBefore`: the list versions taken before a change (onRequestPost), so a change's answer can send only the blanks
// that moved (withList_).
async function handleOrdersPost_(context, listBefore = null) {
  const { request, env } = context;
  // Every audit row records WHO (adminActor: the signed-in user, and the Access email when there is one)
  // and from WHERE (client IP).
  const clientIp = request.headers.get("CF-Connecting-IP") || null;
  const auditEntry = (args) => ({ ...args, actor: adminActor(request), ip: clientIp });
  // A Deploy-button install has no domain until its Setup step, and every shop's address is
  // <subdomain>.<domain> (rootDomain(env) would say example.com). Until then shops can be built — with
  // no address set up, and draft previews on the admin's own workers.dev address (catalog.js) — but
  // none can be opened for orders.
  const noDomainYet = () => !env.ROOT_DOMAIN && /\.workers\.dev$/i.test(new URL(request.url).hostname);
  const noDomainResponse = () => jsonResponse({ status: "error", code: "no_domain", message: NO_DOMAIN_MSG }, 409);
  // Costs and margins (pricing awareness, migrations/0067) are a manager's, and so is the business's money
  // (Home's totals, getDashboard). Staff save products and blanks
  // too, so those replies leave the analysis / below-target list out for them.
  // These checks fail closed: with no permission check to ask (adminCan, missing from a test harness built
  // without adminAuth.js) or no user behind the request, nothing is shown and nothing is allowed. A harness
  // signs in with testlib/roles.js adminAs() instead.
  // Money, costs and margins (permissions.js costs.view): a role without it gets counts, not money.
  const seesPricing_ = () => typeof adminCan === "function" && adminCan(request, "costs.view", "read");
  // Recorded expenses item by item or by category (permissions.js finance.expenses): Home's pies, getDashboard.
  const seesExpenses_ = () => typeof adminCan === "function" && adminCan(request, "finance.expenses", "read");
  // A step change needs the half of the steps it is in (permissions.js stageFn): Production can move an
  // order made → shipped but not order or receive its blanks.
  const stageDenied_ = (stage) => typeof adminCan === "function" && adminCan(request, stageFn(stage), "edit") ? null
    : jsonResponse({ status: "error", code: "forbidden", message: "Your role can't set that step. Ask an admin." }, 403);
  // An action that does more than its own level (permissions.js ACTION_PERM) asks again for the part that needs more:
  // a removal in Edit items is a cancel, a paid local sale is a payment. Called after the action's sign-in check.
  const can_ = (fn, level) => typeof adminCan === "function" && adminCan(request, fn, level);
  // Whether the user may use another action of this file, as its own ACTION_PERM entry says: for an action made of
  // other actions' parts (saveGlobalSettingsAll), each part needs what its own action would. An action missing
  // there is an admin's alone.
  const mayUse_ = (action) => {
    const spec = ACTION_PERM_[action];
    if (spec === "*") return true;
    if (Array.isArray(spec) && spec.length) return spec.some(e => Array.isArray(e) && e.length === 2 && can_(e[0], e[1]));
    const u = typeof adminUser === "function" ? adminUser(request) : null;
    return !!(u && u.roleInfo && u.roleInfo.locked === true && u.roleInfo.key === "admin");
  };
  const forbidden_ = (message) => jsonResponse({ status: "error", code: "forbidden", message }, 403);
  // Products now below a target or a blank's MAP: all of it for a manager; a worker hears only of MAP (a vendor's
  // public price), never of costs or targets.
  const belowFor_ = (list) => seesPricing_() ? list : list.filter(p => p.belowMap).map(p => ({ orgId: p.orgId, productId: p.productId, name: p.name, problems: p.mapProblems || [], belowMap: true }));
  // The same after a blank cost change. The change itself is saved by then, so a failed check only loses the
  // notice, but it is logged so a broken query doesn't go unseen.
  const belowForBlanks_ = async (blankIds) => belowFor_(await pricingBelowTargetForBlanks(env.DB, blankIds)
    .catch((e) => { console.error("Pricing check after a blank cost change failed:", e); return []; }));
  // The order lists for a role without costs.view: each line's cost of goods and each payment's processor fee
  // (and their total) are left out. Prices, payments and postage stay: they are what the order screens work with.
  // Order money too (phase 12, owner 2026-11-28): what an order and its lines come to, its payments, discount, tax,
  // rush fee and what's still owed go only to a role with orders.payments Read (Production has none) — the Orders list,
  // Home's lists and the board follow the one rule. Kept: what the work needs (items, quantities, dates, steps, and the
  // shipping rate, which Edit shipping sends back), plus `owes` (still owed, yes or no: the board's balanceDue fact).
  const orderCostsFor_ = (orders) => (seesPricing_() ? orders : orders.map(o => {
    if (!o || typeof o !== "object") return o;
    const { processorFees, ...rest } = o;
    if (Array.isArray(o.items)) rest.items = o.items.map(({ cogs, cogsSource, ...it }) => it);
    if (Array.isArray(o.payments)) rest.payments = paymentsFor_(o.payments);
    return rest;
  })).map(orderMoneyFor_);
  function orderMoneyFor_(o) {
    if (!o || typeof o !== "object" || can_("orders.payments", "read")) return o;
    const out = { ...o, owes: Number(o.balanceDue) > 0.005 };
    for (const k of ORDER_MONEY_FIELDS_) delete out[k];
    if (Array.isArray(o.items)) out.items = o.items.map(it => { const c = { ...it }; for (const k of LINE_MONEY_FIELDS_) delete c[k]; return c; });
    return out;
  }
  // One customer's orders and totals (getCustomer) by the same rule: without orders.payments Read, which orders and how
  // many, and no amounts.
  const customerMoneyFor_ = ({ orders, totals }) => can_("orders.payments", "read") ? { orders, totals }
    : { orders: orders.map(({ total, paidAmount, balanceDue, ...o }) => o), totals: { orderCount: totals.orderCount } };
  // An order's invoice or receipt shows every price and payment, so opening or emailing one asks for orders.payments Read
  // on top of the action's own orders.invoices (owner, 2026-12). A vendor's bill is /api/receipt's, with its own rule.
  const invoiceDenied_ = () => can_("orders.payments", "read") ? null : forbidden_("Your role can't see order payments, so it can't open or send invoices and receipts. Ask an admin.");
  // The customer's design approvals: the link's token answers for the customer, so only a role that can edit orders gets
  // it. Everyone else gets the status, the dates and what the customer wrote.
  const proofsFor_ = (rows) => can_("orders.details", "edit") ? rows : rows.map(({ token, ...v }) => v);
  // An order's payments as a payment action sends them back (add, refund, void, a date or account change): the same
  // rule as orderCostsFor_ — without costs.view, no processor fee on any of them.
  const paymentsFor_ = (payments) => !Array.isArray(payments) || seesPricing_() ? payments : payments.map(({ fee, ...p }) => p);
  // Blanks for any screen (the Blanks list, Run order, the blanks step): without costs.view or Edit on Blanks, no average
  // cost, vendor price or MAP — Read on Blanks is stock and details only (owner's decision, 2026-11-23), the same rule as
  // stripCosts_ below. Whoever receives, counts or prices blanks (Edit) still sees them.
  const blankCostsFor_ = (blanks) => stripCosts_(blanks, "inventory.blanks", "blanks");
  // What things cost, on the screens that show it (review #22): a role without costs.view that can only LOOK at a
  // screen gets its answer without the costs. Whoever adds or changes things there (receiving, counting, pricing a
  // product) still sees them, as does a role with costs.view. `fn` is the screen's function, `kind` which fields
  // are costs (COST_FIELDS_); they are left out wherever they sit in the answer (a size row, its blank, a link).
  const stripCosts_ = (data, fn, kind) => seesPricing_() || can_(fn, "edit") ? data : dropFields_(data, COST_FIELDS_[kind]);
  // Stock movements (Blanks or Transfers → History) the same way, without their receipt, and with their note's
  // landed-cost amount taken out: Read there is stock and details only (owner's decision, 2026-11-23).
  const movementCostsFor_ = (moves, fn) => seesPricing_() || can_(fn, "edit") ? moves
    : dropFields_(moves, COST_FIELDS_.movements).map(m => m && typeof m.note === "string" ? { ...m, note: m.note.replace(LANDED_NOTE_RE_, "") } : m);
  // Supplier orders: their total and line prices go with the costs, except to whoever receives blanks (Receive… fills
  // its form from the order's prices, and Edit on Blanks is sent blank costs anyway).
  const supplierOrderCostsFor_ = (data) => can_("inventory.blanks", "edit") ? data : stripCosts_(data, "inventory.supplierOrders", "supplierOrders");
  // The audit log's money entries (pricing settings, shop rate, payments, expenses) keep their row without costs.view,
  // not their detail: the amounts are in it.
  const auditCostsFor_ = (entries) => seesPricing_() ? entries : entries.map(e => {
    if (!e) return e;
    const action = String(e.action || "");
    if (MONEY_AUDIT_ACTIONS_.test(action)) return { ...e, detail: null };
    if (/^product\.(created|updated)$/.test(action) && e.detail && e.detail.changes && typeof e.detail.changes === "object") {
      const changes = { ...e.detail.changes };
      for (const f of PRODUCT_COST_AUDIT_FIELDS_) delete changes[f];
      return { ...e, detail: { ...e.detail, changes } };
    }
    return e;
  });
  // Versioned list cache (db.js readCachedList_): { version, data } for blanks, threads, hoops, locations,
  // machines or orgs. data is shared between requests: shape it into new objects, never change it.
  const cachedList_ = async (name) => {
    if (typeof readCachedList_ === "function") return readCachedList_(env.DB, name, undefined, { waitUntil: context.waitUntil?.bind(context) });
    const build = { blanks: () => getAllBlanks(env.DB, { includeArchived: true }), threads: () => listThreads(env.DB), hoops: () => listHoops(env.DB),
      locations: () => listLocations(env.DB), machines: () => listMachines(env.DB), orgs: () => getAllOrgs(env.DB) }[name];
    return { version: null, data: await build() };
  };
  // A list read: the page sends the version it holds (body.cacheVersion). Still current → only
  // { version, unchanged: true } (plus `extra`); otherwise the list under `key`, shaped, and its version.
  const listAnswer_ = async (name, key, shape = (d) => d, extra = {}, got = null) => {
    const { version, data } = await (got || cachedList_(name));
    if (version !== null && body.cacheVersion != null && Number(body.cacheVersion) === version) return jsonResponse({ status: "ok", ...extra, version, unchanged: true });
    return jsonResponse({ status: "ok", ...extra, [key]: shape(data), ...(version === null ? {} : { version }) });
  };
  // A change's answer that carries the list again: the cached copy (built fresh, the change having moved its
  // version) and cacheVersions: { <name>: n }, so the page can keep it as its own copy.
  // Blanks (review #82): the catalog only grows, so when the page says it holds the copy this change started from
  // (body.listHeld.blanks equals the version before the change) and that copy is still kept here, only the blanks
  // that differ go back: { blanks: [those], changedBlankIds, cacheVersions: { blanks: { from, to } } }. The page
  // patches its copy (admin.js listCacheTake_). Anything else gets the whole list, as before.
  const withList_ = async (payload, name, key, shape = (d) => d) => {
    const from = name === "blanks" && listBefore && listBefore.versions ? listBefore.versions.blanks : null;
    const held = body.listHeld && typeof body.listHeld === "object" ? Number(body.listHeld[name]) : NaN;
    const old = Number.isFinite(from) && held === from && typeof peekCachedList_ === "function"
      ? await peekCachedList_(name, listBefore).catch(() => null) : null;
    const { version, data } = await cachedList_(name);
    if (old && version !== null) {
      const { changed, ids } = blankListDelta_(old, data);
      payload[key] = shape(changed);
      payload.changedBlankIds = ids;
      payload.cacheVersions = { [name]: { from, to: version } };
      return jsonResponse(payload);
    }
    payload[key] = shape(data);
    if (version !== null) payload.cacheVersions = { [name]: version };
    return jsonResponse(payload);
  };
  // Routine actions: written in context.waitUntil() so the runtime keeps the
  // D1 write alive after the response is sent. A failure is logged loudly,
  // never silently swallowed.
  // Digital products (migrations/0086): an order that may just have been paid gets its files granted and emailed. A
  // failure is logged, not the action's: the download page grants them too when it's opened.
  const deliverDigital_ = async (orderId) => {
    if (typeof deliverOrderDownloads !== "function") return null;   // a test harness without digital.js
    try { const d = await deliverOrderDownloads(env, orderId, { origin: new URL(request.url).origin }); return d; }
    catch (e) { console.error("Delivering the downloads failed for", orderId, e); return null; }
  };
  // One entry for each order a bulk change touched, saved together.
  const auditEach_ = (list) => { if (list.length) context.waitUntil(insertAuditLogs(env.DB, list.map(auditEntry))
    .catch((e) => console.error("AUDIT WRITE FAILED:", list[0].action, e))); };
  const audit = (args) => context.waitUntil(insertAuditLog(env.DB, auditEntry(args))
    .catch((e) => console.error("AUDIT WRITE FAILED:", args.action, args.orderId || "", e)));
  // Vendor names come from the vendor list (migrations/0084): an action that records one gets the list's spelling, and
  // a name that isn't on the list is refused (400) — vendors are added with Manage…, never by typing them into a record.
  // Called after the action's sign-in check. A missing field is left alone; "" means no vendor.
  let vendorList_ = null;
  const vendorName_ = async (raw) => resolveVendorName(env.DB, raw, { vendors: vendorList_ || (vendorList_ = await listVendors(env.DB)) });
  const checkVendors_ = async () => {
    try {
      const a = body.action;
      if (["createBlank", "updateBlank", "receiveBlanks", "receiveBlankOrder", "receiveTransferSheet", "editTransferSheet", "recordRestockOrder",
        "createFromStatementLine", "setFulfillmentStage", "bulkSetFulfillmentStage", "addBlankShipment"].includes(a) && typeof body.vendor === "string") body.vendor = await vendorName_(body.vendor);
      if (a === "saveExpense" && body.expense && typeof body.expense.vendor === "string") body.expense.vendor = await vendorName_(body.expense.vendor);
      if (a === "saveRecurringExpense" && body.recurring && typeof body.recurring.vendor === "string") body.recurring.vendor = await vendorName_(body.recurring.vendor);
      // Outside digitizing (migrations/0118): who a design was sent to is on the vendor list too ("" = not named yet).
      if (a === "saveDigitizingJob" && body.job && typeof body.job === "object" && typeof body.job.vendor === "string") body.job.vendor = await vendorName_(body.job.vendor);
      return null;
    } catch (e) {
      if (!e || !e.userFacing) throw e;
      return jsonResponse({ status: "error", message: e.message }, 400);
    }
  };
  // Destructive / history-rewriting actions: the audit row (with the full
  // before-values) is written FIRST, and the action is refused if it can't
  // be — so nothing irreversible ever happens without a record of it.
  // Closed (filed) months are locked: any action that would change a closed
  // month's numbers is refused until the month is reopened (Reports → Periods & export).
  // A month is the business's (its Region's zone, else UTC): a payment at 11 pm on the 31st there is in that month.
  const nowMonth = (tz) => monthOf(new Date().toISOString(), tz);
  // The business's zone for those months (db.js termsZone_, which reads it safely); UTC ("") if it can't be had at all.
  const bizZone_ = async () => { try { return await termsZone_(env.DB); } catch (e) { return ""; } };
  // Optional "date received" (YYYY-MM-DD) on a payment: noon UTC that day, or
  // now if it's today. Null = not given; {error} = invalid.
  // The latest day it is now for the people using the admin: the business's day (its Region's zone) or UTC's,
  // whichever is later. A "can't be in the future" check against UTC alone refused today's date east of UTC in the
  // morning (review, 2026-12-08); the admin forms fill in the browser's own day.
  const latestToday_ = async () => { const utc = new Date().toISOString().slice(0, 10); let local = utc;
    try { local = await localToday(env); } catch (e) {} return local > utc ? local : utc; };
  const paymentDate = async (b) => {
    // A date and time (`at`, 2026-10) — or the older date-only `date` below.
    if (b.at) { const t = actionTime(b); return t.error ? t : { receivedAt: t.at }; }
    const d = String(b.date || "").trim();
    if (!d) return null;
    if (!isRealDay(d)) return { error: "Enter a date like 2026-12-31." };
    const today = await latestToday_(), utcToday = new Date().toISOString().slice(0, 10);
    if (d > today) return { error: "The date can't be in the future." };
    if (d < "2020-01-01") return { error: "That date is too far back." };
    // Today (the business's or UTC's): now, so the payment isn't stamped noon UTC — a time still to come.
    return { receivedAt: d === today || d === utcToday ? new Date().toISOString() : dayStamp_(d) };
  };
  // The admin form's key for one Save (`b.requestId`, made when the form opens — migrations/0095), as stored on the
  // payment row: a double click, a retried request or a second tab sends the same key, so the money is booked once.
  // Null when the request has none (older pages; scripts).
  const requestKeyOf = (b, kind) => /^[A-Za-z0-9_-]{8,64}$/.test(String((b && b.requestId) || "")) ? kind + ":" + b.requestId : null;
  const alreadyRecorded = async (key) => !!key && !!(await env.DB.prepare("SELECT 1 AS x FROM order_payments WHERE requestKey = ?").bind(key).first());
  // A line's refund paid back by Venmo, Zelle, check, cash or other, into the payments ledger as 💰 Payments →
  // Record refund would put it (the line's Record refund, and a line taken off in Edit items — review #15), so the
  // balance, Net kept, the revenue and sales-tax reports and Reconcile all see it. Keyed by the line, so the same
  // line's refund can't go into the books twice (a double click, a retry). `kept` is what the order still holds,
  // in dollars. Null when recorded (or already was); otherwise the reply refusing it. The ceiling is checked again
  // in the insert itself (addOrderPayment's withinKept), so a refund saved at the same moment can't take the same
  // money: that one is refused with refundTaken_, and the audit entry is written only for a refund that went in.
  const recordLineRefund_ = async (order, itemId, itemName, amount, method, at, kept) => {
    const requestKey = "lineRefund:" + itemId;
    if (await alreadyRecorded(requestKey)) return null;
    if (Math.round(amount * 100) > Math.round(kept * 100)) {
      return jsonResponse({ status: "error", message: `The refund can't be more than the $${Math.max(0, kept).toFixed(2)} kept on this order.` }, 400);
    }
    const note = ("Refund — " + (itemName || "cancelled item")).slice(0, 500);
    const inserted = await addOrderPayment(env.DB, order.orderId, -amount, note, "",
      { method, kind: "refund", receivedAt: at || undefined, requestKey, withinKept: true });
    if (!inserted) return await alreadyRecorded(requestKey) ? null : refundTaken_();
    audit({ orgId: order.orgId, orderId: order.orderId, action: "payment.refunded",
      detail: { amount, method, reference: "", note: "Refund — " + itemName, shipping: 0, itemId } });
    return null;
  };
  // Edit items: every line taken off, and what was paid back for them, in one batch — all or nothing. `lines`:
  // [{ itemId, name, reason, refund, method }]; method when the refund goes into the ledger too, with recordLineRefund_'s
  // key and check. One that doesn't go in (recorded already, or another refund took the money first) undoes the batch
  // and this is false: the caller then goes line by line.
  const takeOffLines_ = async (order, lines) => {
    const methods = [...new Set(lines.map(l => l.method).filter(Boolean))], accounts = await Promise.all(methods.map(m => accountIdForMethod(env.DB, m)));
    const reasons = new Map(), after = new Map();
    for (const l of lines) {
      if (!reasons.has(l.itemId)) { reasons.set(l.itemId, l.reason); after.set(l.itemId, []); }
      const collect = after.get(l.itemId);
      if (l.method) await addOrderPayment(env.DB, order.orderId, -l.refund, ("Refund — " + (l.name || "cancelled item")).slice(0, 500), "",
        { method: l.method, kind: "refund", requestKey: "lineRefund:" + l.itemId, withinKept: true, accountId: accounts[methods.indexOf(l.method)], collect });
      if (l.refund > 0) await setLineItemRefund(env.DB, l.itemId, l.refund, null, { orderId: order.orderId, collect });
    }
    if (!(await cancelLinesWithReason(env.DB, [...reasons.keys()], reasons, null, after))) return false;
    auditEach_(lines.filter(l => l.method).map(l => ({ orgId: order.orgId, orderId: order.orderId, action: "payment.refunded",
      detail: { amount: l.refund, method: l.method, reference: "", note: "Refund — " + l.name, shipping: 0, itemId: l.itemId } })));
    return true;
  };
  // A refund the order no longer holds the money for, because another refund was recorded first (two admins, or two
  // tabs, saving at once).
  const refundTaken_ = () => jsonResponse({ status: "error", message: "Another refund was recorded first; reload the order to see it." }, 409);
  // When something happened, as the admin chose it (2026-10): `b.at` — an ISO date-time from the browser's
  // date-and-time box (or a bare YYYY-MM-DD = that day). Not given → null (the action uses now); {error} = refused.
  const actionTime = (b, field = "at") => {
    const raw = b && b[field];
    if (raw == null || raw === "") return null;
    const v = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(v) && !isRealDay(v.slice(0, 10))) return { error: "That date and time isn't valid." };
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? dayStamp_(v) : v);
    if (isNaN(d)) return { error: "That date and time isn't valid." };
    if (d.getTime() > Date.now() + 5 * 60000) return { error: "That's in the future — pick when it happened." };
    if (d < new Date("2020-01-01T00:00:00Z")) return { error: "That date is too far back." };
    return { at: d.toISOString() };
  };
  const periodGuard = async (b) => {
    const months = [], tz = await bizZone_();
    const a = b.action;
    if (["addPayment", "recordRefund", "markPaidManual", "createLocalSale", "createTestTransaction", "convertEstimate", "redeemGiftCard", "refundToGiftCard"].includes(a)) months.push(nowMonth(tz));
    // A cancelled line's refund paid back other than by card goes into the ledger, dated when it was refunded.
    if (a === "setLineItemRefund" && b.method && String(b.method).toLowerCase() !== "card") { const t = actionTime(b); months.push(t && t.at ? monthOf(t.at, tz) : nowMonth(tz)); }
    // A local sale dated into a closed month changes that month's sales (it was only checked against this month). Its
    // month is the business's, as the sale is saved and reported (a date and time; a bare date is noon UTC that day).
    if (a === "createLocalSale" && b.placedAt) { const t = actionTime(b, "placedAt"); if (t && t.at) months.push(monthOf(t.at, tz)); }
    // Making things after the fact dates their blank use (cost of goods) in the month chosen.
    if (["setFulfillmentStage", "bulkSetFulfillmentStage"].includes(a) && b.stage === "manufactured" && b.at) { const t = actionTime(b); if (t && t.at) months.push(monthOf(t.at, tz)); }
    if (["cancelLineItem", "bulkCancelLineItems", "markHoopingDone", "makeTransferLine", "makeDecoratedLine"].includes(a) && b.at) { const t = actionTime(b); if (t && t.at) months.push(monthOf(t.at, tz)); }
    if (["addPayment", "recordRefund", "setPaymentDate"].includes(a) && /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ""))) months.push(String(b.date).slice(0, 7));
    // A payment / Mark as paid / count correction / transfer write-off dated with a date and time (2026-10).
    if (["addPayment", "recordRefund", "setPaymentDate", "markPaidManual", "setReadyToShipQty", "countBlankStock", "countTransferStock"].includes(a) && b.at) { const t = actionTime(b); if (t && t.at) months.push(monthOf(t.at, tz)); }
    if (a === "setPaymentDate" && b.paymentId) months.push(await paymentMonth(env.DB, b.paymentId));
    if (a === "saveExpense" && b.expense && /^\d{4}-\d{2}-\d{2}$/.test(String(b.expense.date || ""))) months.push(String(b.expense.date).slice(0, 7));
    // Outside digitizing (migrations/0118): "Record the cost as an expense" books an expense dated when it came back
    // (else when it was sent), so a closed month refuses it — the job's own dates alone are no sale (saveDigitizingJob).
    if (a === "saveDigitizingJob" && b.job && b.job.recordExpense === true && Number(b.job.costCents) > 0) {
      const d = String(b.job.returnedAt || b.job.sentAt || "").trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) months.push(d.slice(0, 7));
    }
    // A fundraiser payout is an expense dated when it was paid (migrations/0110).
    // The handler trims the date before saving it, so the month is read from the trimmed date too.
    if (a === "recordFundraiserPayout" && /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "").trim())) months.push(String(b.date).trim().slice(0, 7));
    if (["saveExpense", "deleteExpense"].includes(a) && (b.expenseId || (b.expense && b.expense.id))) months.push(await expenseMonth(env.DB, b.expenseId || b.expense.id));
    if (["saveMoneyEntry", "deleteMoneyEntry"].includes(a) && ["income", "owner", "transfer"].includes(b.kind)) {
      if (b.entry && /^\d{4}-\d{2}-\d{2}$/.test(String(b.entry.date || ""))) months.push(String(b.entry.date).slice(0, 7));
      const id = b.id || (b.entry && b.entry.id);
      if (id) months.push(await moneyEntryMonth(env.DB, b.kind, id));
    }
    if (a === "setPaymentAccount" && b.paymentId) months.push(await paymentMonth(env.DB, b.paymentId));
    // Moving a whole receipt to another paying account changes both accounts' books for the receipt's month.
    if (a === "setReceiptAccount" && b.movementId) months.push(b.kind === "transfers" ? await transferMovementMonth(env.DB, b.movementId) : await movementMonth(env.DB, b.movementId));
    if (a === "importExpenses" && Array.isArray(b.rows)) for (const r of b.rows.slice(0, 500)) if (/^\d{4}-\d{2}-\d{2}$/.test(String(r && r.date || ""))) months.push(String(r.date).slice(0, 7));
    if (["receiveBlanks", "receiveBlankOrder"].includes(a) && /^\d{4}-\d{2}-\d{2}$/.test(String(b.receivedAt || ""))) months.push(String(b.receivedAt).slice(0, 7));
    if (a === "writeOffBlanks" && /^\d{4}-\d{2}-\d{2}$/.test(String(b.occurredAt || ""))) months.push(String(b.occurredAt).slice(0, 7));
    if (a === "receiveTransferSheet" && /^\d{4}-\d{2}-\d{2}/.test(String(b.receivedAt || ""))) months.push(String(b.receivedAt).slice(0, 7));
    // A transfer write-off takes a date and time (or a bare date): the business's month of it, as it is saved.
    if (a === "writeOffTransfers" && b.occurredAt) { const t = actionTime(b, "occurredAt"); if (t && t.at) months.push(monthOf(t.at, tz)); }
    if (a === "createFromStatementLine" && b.lineId) { const l = await getStatementLine(env.DB, b.lineId); if (l) months.push(String(l.lineDate).slice(0, 7)); }
    if (["setDiscount", "applyOrderDiscountCode", "removeOrderDiscountCode", "editOrder", "setShippingInfo", "setShippingPaidAmount", "voidOrder", "deleteOrder", "updateOrderDate", "setRushFee"].includes(a) && b.orderId) months.push(await orderMonth(env.DB, String(b.orderId)));
    // A payment that waives the rest of the balance as a discount changes the ORDER's month (its sales and sales
    // tax), like setDiscount above. (A plain payment only touches the month it's received in.)
    if (a === "addPayment" && b.discountRemainder && b.orderId) months.push(await orderMonth(env.DB, String(b.orderId)));
    if (a === "updateOrderDate" && /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ""))) months.push(String(b.date).slice(0, 7));
    if (["cancelLineItem", "setLineItemRefund"].includes(a) && b.sheetRow) months.push(await itemOrderMonth(env.DB, b.sheetRow));
    if (a === "bulkCancelLineItems" && Array.isArray(b.sheetRows)) months.push(...await itemOrderMonths(env.DB, b.sheetRows));
    if (["voidPayment", "deletePayment", "setRefundShipping"].includes(a) && b.paymentId) months.push(await paymentMonth(env.DB, b.paymentId));
    if ((a === "voidInventoryMovement" || a === "restoreInventoryMovement") && b.movementId) months.push(await movementMonth(env.DB, b.movementId));
    if ((a === "voidTransferMovement" || a === "restoreTransferMovement") && b.movementId) months.push(await transferMovementMonth(env.DB, b.movementId));
    // Editing a sheet changes its own month and, if the date moves, the new one.
    if (a === "editTransferSheet") {
      if (b.movementId) months.push(await transferMovementMonth(env.DB, b.movementId));
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.receivedAt || ""))) months.push(String(b.receivedAt).slice(0, 7));
    }
    // Finished stock (migrations/0060): Make for stock by its date; a void by the entry's month.
    if (a === "makeForStock" && b.occurredAt) { const t = actionTime(b, "occurredAt"); if (t && t.at) months.push(monthOf(t.at, tz)); }
    if (a === "voidFinishedGoodsMovement" && b.movementId) {
      const r = await env.DB.prepare("SELECT occurredAt FROM finished_goods_movements WHERE id=?").bind(Number(b.movementId)).first().catch(() => null);
      if (r) months.push(monthOf(r.occurredAt, tz));
    }
    for (const m of [...new Set(months.filter(Boolean))]) {
      if (await isMonthClosed(env.DB, m)) {
        const label = new Date(m + "-15T12:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
        return jsonResponse({ status: "error", message: `${label} is closed (already filed). Reopen it under Periods & Export to change it.` }, 409);
      }
    }
    return null;
  };
  // ---- Blank orders: several blank types + R&D / personal parts ------------
  // Shared by Reconcile → Create… (dated/paid from a statement line) and
  // Blanks → Receive order (date and paid-from chosen). Blanks for resale go
  // into inventory (and COGS), an R&D / testing part becomes an expense, a
  // personal part an owner draw. Shipping & other costs are spread over the
  // blank types, R&D and personal by value (spreadCents), and each blank's
  // share over its sizes (landed cost, landedCostLines). Validates only — no
  // writes — so the caller can check the total first.
  const planBlankOrder_ = async (body) => {
    // Several blank types come as groups: [{blankId, lines}] (a single
    // {blankId, lines} still works).
    const rawGroups = Array.isArray(body.groups) ? body.groups.slice(0, 20) : [{ blankId: body.blankId, lines: body.lines }];
    const groups = rawGroups.map(g => ({ blankId: Number(g && g.blankId), given: Array.isArray(g && g.lines) ? g.lines.filter(x => Number(x.qty) > 0) : [] }))
      .filter(g => g.given.length);
    if (groups.some(g => g.given.some(x => !Number.isInteger(Number(x.qty)) || Number(x.qty) > 10000 || !(Number(x.total ?? x.unitCost) >= 0)))) {
      return { error: "Quantities must be whole numbers and costs zero or more." };
    }
    const money = (v) => Number(v || 0);
    const extraCost = money(body.extraCost), rdAmount = money(body.rdAmount), personalAmount = money(body.personalAmount);
    if (!(extraCost >= 0) || extraCost > 100000) return { error: "Shipping & other costs must be zero or more." };
    if (!(rdAmount >= 0) || rdAmount > 100000) return { error: "The R&D / testing amount must be zero or more." };
    if (!(personalAmount >= 0) || personalAmount > 100000) return { error: "The personal amount must be zero or more." };
    if (!groups.length && !rdAmount && !personalAmount) return { error: "Enter a quantity for at least one size." };
    for (const g of groups) {
      const blank = g.blankId ? await env.DB.prepare("SELECT id FROM blanks WHERE id = ?").bind(g.blankId).first() : null;
      if (!blank) return { error: "Choose a blank for every group of sizes." };
    }
    let rdCat = null;
    if (rdAmount) { rdCat = await getExpenseCategory(env.DB, Number(body.rdCategoryId)); if (!rdCat) return { error: "Choose a category for the R&D / testing part." }; }
    groups.forEach(g => { g.sizeCents = g.given.map(x => ({ color: x.color || "", size: x.size, qty: Number(x.qty),
      cents: x.total != null ? Math.round(Number(x.total) * 100) : Number(x.qty) * Math.round(Number(x.unitCost) * 100) }));
      g.cents = g.sizeCents.reduce((a, x) => a + x.cents, 0); g.qty = g.sizeCents.reduce((a, x) => a + x.qty, 0); });
    const blanksCents = groups.reduce((a, g) => a + g.cents, 0), rdCents = Math.round(rdAmount * 100), personalCents = Math.round(personalAmount * 100);
    // If everything is free, shipping goes over the blanks by quantity.
    const weights = blanksCents || rdCents || personalCents ? [...groups.map(g => g.cents), rdCents, personalCents] : [...groups.map(g => g.qty), 0, 0];
    const shares = spreadCents(weights, Math.round(extraCost * 100));
    groups.forEach((g, i) => { g.ship = shares[i]; g.lines = landedCostLines(g.sizeCents, g.ship); });
    const invCents = groups.reduce((a, g) => a + g.lines.reduce((b, x) => b + x.qty * Math.round(x.unitCost * 100), 0), 0);
    const rdTotal = rdCents + shares[groups.length], personalTotal = personalCents + shares[groups.length + 1];
    return { groups, rdCat, invCents, rdTotal, personalTotal, extraCost, mixed: !!(rdAmount || personalAmount),
      totalCents: invCents + rdTotal + personalTotal,
      vendor: String(body.vendor || "").trim().slice(0, 100), vendorRef: String(body.vendorRef || "").trim().slice(0, 100),
      vendorChargedTax: body.vendorChargedTax === true,
      // The vendor's own invoice/receipt (already uploaded via /api/receipt), attached to
      // whatever this order creates — every purchase movement, and the R&D expense if any —
      // so it can be pulled back up at tax time. Optional; blank if none was attached.
      receiptKey: String(body.receiptKey || ""), receiptName: String(body.receiptName || "").slice(0, 200) };
  };
  // Records a planned blank order; returns the money-movement keys it created
  // (for statement matching). Paid with personal funds, the personal part is
  // simply not a business transaction, so nothing is recorded for it.
  // `requestKey` (requestKeyOf — migrations/0107): the Record order form's key for this Save. Each blank is then
  // recorded once under "<key>:<its place in the order>" (receiveBlanksOnce), and the R&D expense and the personal
  // draw once under the receipt group worked out from the key (receiptGroupFor_), so the same request again — a
  // retry after a lost answer, or after a failure part-way — writes only what is missing and answers as the first
  // one would have. `wrote` says whether this call recorded anything itself.
  const commitBlankOrder_ = async (plan, { date, accountId, paidPersonally, fallbackName, source, requestKey = null }) => {
    const { vendor, vendorRef } = plan;
    const what = (vendor || String(fallbackName || "Blank order")).slice(0, 200) + (vendorRef ? ` #${vendorRef}` : "");
    const keys = [], parts = {};
    const receiptGroup = await receiptGroupFor_(requestKey);
    let wrote = false;
    for (const [n, g] of plan.groups.entries()) {
      const { ids, written } = await receiveBlanksOnce(env.DB, { blankId: g.blankId, lines: g.lines, vendor, vendorRef,
        receivedAt: dayStamp_(date), vendorChargedTax: plan.vendorChargedTax, accountId: paidPersonally ? null : accountId, paidPersonally,
        note: g.ship ? `Received (landed cost incl. $${(g.ship / 100).toFixed(2)} shipping & other costs)` : "Received",
        receiptKey: plan.receiptKey, receiptName: plan.receiptName, receiptGroup, requestKey: requestKey ? `${requestKey}:${n}` : null });
      if (written) { wrote = true; audit({ orgId: null, orderId: null, action: "inventory.received", detail: { blankId: g.blankId, lines: g.lines, extraCost: g.ship / 100, vendor, vendorRef, ...source } }); }
      ids.forEach(id => keys.push(`blanks:${id}`));
    }
    if (plan.groups.length) parts.inventory = plan.invCents / 100;
    if (plan.rdTotal) {
      const cat = plan.rdCat;
      let id = requestKey ? await receiptEntryId(env.DB, "expenses", receiptGroup) : 0;
      if (!id) {
        id = await saveExpense(env.DB, 0, { date, description: `R&D / testing — ${what}`, categoryId: cat.id, amount: plan.rdTotal / 100, vendor,
          businessUsePct: 100, receiptKey: plan.receiptKey || "", receiptName: plan.receiptName || "", placedInService: cat.deductionType === "depreciation" ? date : null,
          depMethod: cat.deductionType === "depreciation" ? "ask_cpa" : null, vendorChargedTax: true, accountId: paidPersonally ? null : accountId, paidPersonally, receiptGroup });
        wrote = true;
      }
      keys.push(`expense:${id}`); parts.rd = plan.rdTotal / 100;
    }
    if (plan.personalTotal && !paidPersonally) {
      let id = requestKey ? await receiptEntryId(env.DB, "owner_transactions", receiptGroup) : 0;
      if (!id) {
        id = await saveMoneyEntry(env.DB, "owner", 0, { date, amount: plan.personalTotal / 100, kind: "draw", accountId, note: `Personal items — ${what}`, receiptGroup });
        wrote = true;
      }
      keys.push(`owner:${id}`); parts.personal = plan.personalTotal / 100;
    }
    return { keys, parts, wrote };
  };
  // One id for everything a single receive writes (stock rows, R&D / written-off expense, personal draw), so the
  // whole receipt can be corrected together later (migrations/0061).
  const newReceiptGroup_ = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
  // …and for a receive that came with its form's key (migrations/0107) the id is worked out from the key, so a
  // retry of the same Save lands in the group its first try used (db.js receiptGroupForKey).
  const receiptGroupFor_ = async (requestKey) => requestKey ? receiptGroupForKey(requestKey) : newReceiptGroup_();
  const auditStrict = async (args) => {
    try { await insertAuditLog(env.DB, auditEntry(args)); return null; }
    catch (e) {
      console.error("AUDIT WRITE FAILED (action refused):", args.action, args.orderId || "", e);
      return jsonResponse({ status: "error", message: "The audit log couldn't be written, so nothing was changed. Try again." }, 503);
    }
  };

  if (!env.DB) {
    return jsonResponse({ status: "error", message: "Server misconfigured — DB binding not set." }, 500);
  }

  let body;
  try { body = await request.json(); }
  catch { return jsonResponse({ status: "error", message: "The request couldn't be read." }, 400); }

  let catalogData;
  try { catalogData = await getCatalogData(env, { waitUntil: context.waitUntil?.bind(context) }); }
  catch { return jsonResponse({ status: "error", message: "The catalog isn't available right now. Try again in a minute." }, 503); }

  const host = classifyHost(new URL(request.url).hostname, catalogData.subdomainMap, env);
  if (host.kind === "unknown") {
    return jsonResponse({ status: "error", message: "This web address isn't a shop here." }, 404);
  }

  // Features: the switches arrive with the cached catalog (no extra read). Anything but an explicit
  // false is on, so a catalog cached before the setting existed changes nothing.
  const featureOn = (key) => (catalogData.features || {})[key] !== false;
  // THE gate: an action of a switched-off feature goes no further. Sign-in is checked first, so
  // someone who isn't an admin learns nothing about which features are on.
  if (ACTION_FEATURE[body.action] && !featureOn(ACTION_FEATURE[body.action])) {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    return featureOffResponse(ACTION_FEATURE[body.action], featureLabel_(ACTION_FEATURE[body.action]));
  }
  if (isDesktopEdition(env) && (DESKTOP_REFUSED_ACTIONS.has(body.action) || (DESKTOP_SUPPLIER_ACTIONS.has(body.action) && !desktopSuppliersOn(env))
    || (DESKTOP_EMAIL_ACTIONS.has(body.action) && !desktopEmailOn(env)))) {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    return jsonResponse({ status: "error", code: "desktop", message: DESKTOP_REFUSED_ACTIONS.has(body.action) ? DESKTOP_REFUSED_MSG
      : DESKTOP_EMAIL_ACTIONS.has(body.action) ? DESKTOP_EMAIL_OFF_MSG : DESKTOP_SUPPLIERS_OFF_MSG }, 403);
  }

  // Gift cards (migrations/0120) can be spent and sold only while the Gift cards feature is on and the gift card payment
  // method is not switched off (Global settings → Payment methods, and the shop's own, when it names it). `orgRow`: the
  // shop as published, when the request is for one.
  const giftCardsAvailable_ = async (orgRow) => {
    if (!featureOn("giftCards")) return false;
    try {
      const ep = ((await getGlobalSettings(env.DB)) || {}).enabledPayments || {};
      if (ep.giftCard === false) return false;
    } catch (_) { /* settings unreadable: the feature switch above is the answer */ }
    return !(orgRow && orgRow.enabledPayments && orgRow.enabledPayments.giftCard === false);
  };
  // Customer-supplied garments (migrations/0121): the one feature that is OFF unless it was switched on, so here only an
  // explicit true counts (featureOn's "anything but false" would take a catalog cached before the switch existed as on).
  const ownGarmentsOn_ = () => (catalogData.features || {}).ownGarments === true;
  // A line marked "Customer's own garment" (a sale, a quote, Edit items) while the feature is off.
  const ownGarmentsLineOff_ = () => jsonResponse({ status: "error", feature: "ownGarments", message: OWN_GARMENTS_OFF_MESSAGE + "." }, 400);
  // ---- Phase 9 (migrations/0122): the shop floor --------------------------------------------------------------
  // The Time clock is OFF unless switched on (db.js FEATURES_OFF_UNLESS_ON_): only an explicit true counts, as for
  // ownGarments, so a catalog cached before the switch existed doesn't turn it on.
  const timeClockOn_ = () => (catalogData.features || {}).timeClock === true;
  const timeClockOff_ = () => featureOffResponse("timeClock", featureLabel_("timeClock"));
  // The signed-in user's id (the time clock is always their own), or 0.
  const actorUserId_ = () => { const u = typeof adminUser === "function" ? adminUser(request) : null; const id = u ? Number(u.id) : 0; return Number.isInteger(id) && id > 0 ? id : 0; };
  // Time on a job from the Run order (Start / Finish / Abort / Mark made), with the Time clock on: charged to whoever
  // pressed the button. It never fails the run action: a problem is logged and the action's answer goes out as usual.
  const jobTime_ = async (kind, args) => {
    if (!timeClockOn_()) return;
    const userId = actorUserId_();
    if (!userId) return;
    try { await (kind === "start" ? startJobTime_ : stopJobTime_)(env.DB, { userId, at: new Date().toISOString(), ...args }); }
    catch (e) { console.error("Time tracking (" + kind + ") failed; the run action went on:", e); }
  };
  // What supplies cost and what staff time costs (rates, labor) go only to costs.view, wherever they sit in the answer.
  const SUPPLY_COST_RE_ = /^(avgCost|unitCost|totalCost|cost|value)Cents$|^(avgCost|unitCost|totalCost)$/;
  const TIME_COST_RE_ = /^(rate|hourlyRate|labor|laborCost)Cents$|^(hourlyRate|labor|laborCost)$/;
  const supplyCostsFor_ = (data) => seesPricing_() ? data : dropFields_(data, (k) => SUPPLY_COST_RE_.test(k));
  const timeCostsFor_ = (data) => seesPricing_() ? data : dropFields_(data, (k) => TIME_COST_RE_.test(k));
  // A db.js call of phase 9: its answer `{ value }`, or `{ reply }` — the refusal to send. A userFacing throw (or a plain
  // refusal in words) is the user's mistake (400); a database without migrations/0122 says it needs the update (503).
  const P9_NOT_READY_MSG_ = "The database needs an update first (migrations/0122_shop_floor.sql). Run the migrations, then try again.";
  // The job ticket of one order (getJobTicket): the order, its live lines with their decorations and designs, and the
  // barcode texts. No order-level notes: orders keep none (the lines' design notes are on the lines). One read of the graphics and designs it names (the latest version of each design).
  const jobTicket_ = async (o) => {
    const shop = await getOrgById(env.DB, o.orgId).catch(() => null);
    const lines = (o.items || []).filter(it => it && !it.cancelDate && !it.digital);
    const cfgOf = (it) => it.config && typeof it.config === "object" ? it.config : {};
    const locsOf = (it) => (Array.isArray(cfgOf(it).locations) ? cfgOf(it).locations : []).filter(l => l && l.location);
    const graphicIds = [...new Set(lines.flatMap(it => locsOf(it).map(l => Number(l.graphicId)).filter(n => Number.isInteger(n) && n > 0)))];
    const inList = (n) => Array.from({ length: n }, () => "?").join(",");
    const graphics = new Map();
    if (graphicIds.length) {
      const { results } = await env.DB.prepare(`SELECT id, name, kind, designId, inkColorsJson FROM graphics WHERE id IN (${inList(graphicIds.length)})`).bind(...graphicIds).all();
      for (const g of results || []) graphics.set(Number(g.id), g);
    }
    // A classic product's own designs (no locations picked on the line), in run order.
    const productDesigns = new Map();
    for (const pid of [...new Set(lines.filter(it => !locsOf(it).length && it.productId).map(it => it.productId))]) {
      productDesigns.set(pid, await listProductDesigns(env.DB, o.orgId, pid).catch(() => []));
    }
    const designIds = [...new Set([...[...graphics.values()].map(g => Number(g.designId)), ...[...productDesigns.values()].flat().map(d => Number(d.designId))]
      .filter(n => Number.isInteger(n) && n > 0))];
    const designs = new Map();
    if (designIds.length) {
      const { results } = await env.DB.prepare(`SELECT d.id, d.name, d.stabilizer, v.stitchCount, v.threadColorsJson FROM designs d
        LEFT JOIN design_versions v ON v.id = (SELECT id FROM design_versions WHERE designId = d.id ORDER BY uploadedAt DESC, id DESC LIMIT 1)
        WHERE d.id IN (${inList(designIds.length)})`).bind(...designIds).all();
      for (const d of results || []) designs.set(Number(d.id), d);
    }
    const parse = (t) => { try { const v = JSON.parse(t || "[]"); return Array.isArray(v) ? v.slice(0, 40) : []; } catch (_) { return []; } };
    // A design's thread colours are needles pointing at the thread list ({ needle, threadId }): each gets its thread's
    // brand, code and name, so the ticket can print "Example 1801 Red".
    const threadById = new Map();
    const namedThreads = async (list) => {
      const arr = Array.isArray(list) ? list : [];
      const idOf = (t) => t && typeof t === "object" ? Number(t.threadId) : NaN;
      const need = [...new Set(arr.map(idOf).filter(n => Number.isInteger(n) && n > 0 && !threadById.has(n)))];
      if (need.length) {
        const { results } = await env.DB.prepare(`SELECT id, brand, code, name FROM threads WHERE id IN (${inList(need.length)})`).bind(...need).all().catch(() => ({ results: [] }));
        for (const r of results || []) threadById.set(Number(r.id), { brand: r.brand || "", code: r.code || "", name: r.name || "" });
      }
      return arr.map(t => threadById.has(idOf(t)) ? Object.assign({}, t, threadById.get(idOf(t))) : t);
    };
    for (const d of designs.values()) d.threads = await namedThreads(parse(d.threadColorsJson));
    const designView = (id, extra) => {
      const d = designs.get(Number(id));
      return d ? { name: d.name || "", stitchCount: d.stitchCount == null ? null : Number(d.stitchCount), threadColors: d.threads, stabilizer: d.stabilizer || "", ...extra } : null;
    };
    const out = [];
    for (const it of lines) {
      const cfg = cfgOf(it), locs = locsOf(it);
      const decorations = locs.map(l => {
        const g = graphics.get(Number(l.graphicId));
        return { location: String(l.location), type: locationDecoration_(l), graphic: g ? g.name || "" : "", custom: !!l.custom,
          ink: typeof l.ink === "string" ? l.ink : "", inkColors: g ? parse(g.inkColorsJson) : [], design: g && g.designId ? designView(g.designId, {}) : null };
      });
      // Designs uploaded for this very line (personalization, the customer's own stitched design), newest first.
      const own = await listOrderItemDesigns(env.DB, it.id).catch(() => []);
      out.push({
        itemId: Number(it.id), barcode: `${o.orderId}/${it.id}`, productId: it.productId || "", name: it.name || "", type: it.type || "",
        size: it.size || "", qty: Number(it.qty) || 0, color: String(cfg.garmentColor || cfg.color || ""),
        customerOwned: !!it.customerOwned, personalized: !!it.personalized, persName: it.persName || "",
        decorations,
        productDesigns: (productDesigns.get(it.productId) || []).map(pd => designView(pd.designId, { placement: pd.placement || "" })).filter(Boolean),
        lineDesigns: await Promise.all(own.map(async d => ({ location: d.location || "", fileName: d.machineFileName || d.designFileName || "", stitchCount: d.stitchCount, threadColors: await namedThreads(Array.isArray(d.threadColors) ? d.threadColors.slice(0, 40) : []), notes: d.notes || "" }))),
      });
    }
    return {
      orderId: o.orderId, orgId: o.orgId, shopName: (shop && shop.name) || o.orgId, barcode: o.orderId,
      customerName: o.customerName || "", placedAt: o.placedAt || "", dueDate: o.dueDate || "", rush: !!o.rushRequested,
      shippingMethod: o.shippingMethod || "", isTest: !!o.isTest, voided: !!o.voidedAt,
      pieces: out.reduce((n, l) => n + l.qty, 0), lines: out,
    };
  };
  const p9Call_ = async (run) => {
    let value;
    try { value = await run(); }
    catch (e) {
      const msg = String((e && e.message) || "");
      if (/no such (table|column)/i.test(msg)) return { reply: jsonResponse({ status: "error", message: P9_NOT_READY_MSG_ }, 503) };
      if (e && (e.userFacing || (msg && !/SQLITE|D1_|constraint|syntax|undefined|not a function|Cannot read/i.test(msg)))) return { reply: jsonResponse({ status: "error", message: msg }, /not found/i.test(msg) ? 404 : 400) };
      throw e;
    }
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.error === "string") return { reply: jsonResponse({ status: "error", message: value.error }, value.status || 400) };
    return { value };
  };
  // A db.js call of phase 7 (Net 30, garments): its answer `{ value }`, or `{ reply }` — the refusal to send. db.js refuses
  // with { error } or a userFacing throw; a database without migrations/0121 says it needs the update.
  const termsCall_ = async (run) => {
    let value;
    try { value = await run(); }
    catch (e) {
      if (e && e.userFacing) return { reply: jsonResponse({ status: "error", message: e.message }, 400) };
      if (/no such (table|column)/i.test(String(e && e.message))) return { reply: jsonResponse({ status: "error", message: TERMS_NOT_READY_MSG_ }, 503) };
      throw e;
    }
    if (value && value.error) return { reply: jsonResponse({ status: "error", message: value.error }, value.notReady ? 503 : value.status || 409) };
    return { value };
  };

  // What an action kept in a file of its own (functions/_lib/<area>Actions.js) is given: this request, and the helpers
  // above that it uses. Add to it what the next one needs.
  const actionContext_ = () => ({ env, request, host, body, requireAdmin, ACTION_PERM_, jsonResponse, can_, audit, auditStrict, adminActor,
    adminUser: typeof adminUser === "function" ? adminUser : () => null });

  // ---- listOrgs — admin org picker -------------------------------------------
  if (body.action === "listOrgs") {
    const denied = await requireAdmin(env, host, body.key, request, "Not available here.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    return listAnswer_("orgs", "orgs", (orgs) => orgs.map((o) => ({ orgId: o.orgId, name: o.name, subdomain: o.subdomain || "",
      // Who the shop's fundraiser supports, for the Orders page's "Raises $x for …" (no amounts: those are on each order).
      fundraiserLabel: (o.fundraiser && o.fundraiser.label) || "" })));
  }

  // ---- getOrders -------------------------------------------------------------
  // At most ORDERS_LIST_MAX orders per shop come back, the newest: with the dates cleared a big shop's
  // whole history (hundreds of MB) would otherwise be read and sent. `more: true` says some were left
  // out; the page says so and asks for narrower dates. With `show: n` only n come in full, the others as
  // summaries in `rest` (ordersPageAsk_).
  if (body.action === "getOrders") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const org = body.org;
    if (!org) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
    // Optional date window (the Orders page's filter) — see getOrdersByOrg.
    const range = { from: body.dateFrom, to: body.dateTo }, ask = ordersPageAsk_(body);
    const [got, podRule, net30Rule] = await Promise.all([
      ask ? getOrdersPage(env.DB, org, range, ask) : getOrdersByOrg(env.DB, org, range, { limit: ORDERS_LIST_MAX + 1 }),
      // A harness that loads this file without db.js's rule gets "not allowed", as a failed read does.
      (async () => getPayOnDeliveryRule(env.DB, org))().catch(() => ({ allowed: false, localSaleOnly: false })),
      (async () => ({ allowed: await net30AllowedFor_(env.DB, await getOrgById(env.DB, org)), defaultDays: (await getTerms(env.DB)).defaultDays }))()
        .catch(() => ({ allowed: false, defaultDays: 30 }))]);
    const orders = ask ? got.orders : got, more = ask ? got.more : orders.length > ORDERS_LIST_MAX;
    await markBlanksInStock(env.DB, orders);
    // payOnDelivery: whether this shop's orders may be set to pay on delivery ({ allowed, localSaleOnly }), so the page
    // offers it only where the server would take it (setPayOnDelivery, createLocalSale). net30 (migrations/0121): whether
    // they may be put on Net 30 terms ({ allowed, defaultDays }: setOrderTerms, createLocalSale, convertEstimate).
    const shown = orderCostsFor_(more ? orders.slice(0, ORDERS_LIST_MAX) : orders);
    return jsonResponse({ status: "ok", ...(body.lean === true ? leanOrders_(shown) : { orders: shown }), ...(ask ? { rest: summariesOf_(orderCostsFor_(got.rest)) } : {}), more, max: ORDERS_LIST_MAX, payOnDelivery: podRule, net30: net30Rule });
  }

  // ---- getOrdersByIds — some of one shop's orders, after an action on them ----
  // The Orders page asks for just the orders an action changed and redraws their rows (admin.js replaceOrderRows_)
  // instead of reloading the whole list. Only that shop's orders come back: an id of another shop's order is left
  // out, as is one not found. Costs are left out for a role without costs.view, as in getOrders.
  // With `lean: true` it's the page filling in orders it has only summaries of: up to ORDERS_FULL_MAX, sent as getOrders
  // sends them, and with `allShops: true` (the All shops list) of any shop.
  if (body.action === "getOrdersByIds") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const lean = body.lean === true, allShops = lean && body.allShops === true, most = lean ? ORDERS_FULL_MAX : ORDERS_BY_IDS_MAX;
    const org = typeof body.org === "string" ? body.org : "";
    if (!org && !allShops) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
    const ids = Array.isArray(body.orderIds) ? [...new Set(body.orderIds)] : [];
    if (!ids.length) return jsonResponse({ status: "error", message: "Pick at least one order." }, 400);
    if (ids.length > most) return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${most}.` }, 400);
    if (!ids.every((id) => typeof id === "string" && ORDER_ID_RE.test(id))) return jsonResponse({ status: "error", message: "One of those isn't an order number." }, 400);
    if (lean) {
      const orders = await getOrdersByIds(env.DB, ids, allShops ? {} : { orgId: org });
      await markBlanksInStock(env.DB, orders);
      return jsonResponse({ status: "ok", ...leanOrders_(orderCostsFor_(orders)), max: most });
    }
    // The shop's pay on delivery and Net 30 rules as getOrders gives them: the board's menu (which reads only these
    // orders) offers "Set to pay on delivery" and "Net 30…" by them, as the Orders list does.
    const [orders, podRule, net30Rule] = await Promise.all([getOrdersByIds(env.DB, ids, { orgId: org }),
      (async () => getPayOnDeliveryRule(env.DB, org))().catch(() => ({ allowed: false, localSaleOnly: false })),
      (async () => ({ allowed: await net30AllowedFor_(env.DB, await getOrgById(env.DB, org)), defaultDays: (await getTerms(env.DB)).defaultDays }))()
        .catch(() => ({ allowed: false, defaultDays: 30 }))]);
    await markBlanksInStock(env.DB, orders);
    return jsonResponse({ status: "ok", orders: orderCostsFor_(orders), max: ORDERS_BY_IDS_MAX, payOnDelivery: podRule, net30: net30Rule });
  }

  // ---- The Orders board (phase 12, migrations/0124) -------------------------------------------------------------
  // Sales → Orders → Board: each open order as a card in a column of a view. Moving a card runs the existing actions
  // (setFulfillmentStage, markPaidManual, …), so there is no "move" action here: only the cards, the views and a
  // narrow Undo. The caller's role decides which views it has; Admin and boardViews Full see (and assign) them all.
  // `ref` is never empty here (its one caller checks); an empty or null one would match no view anyway.
  const boardViewOf_ = (views, ref) => views.find(v => (v.id != null && String(v.id) === String(ref)) || (typeof ref === "string" && v.key === ref)) || null;
  const BOARD_ORG_RE_ = /^[A-Za-z0-9_-]{1,64}$/;
  const BOARD_OTHER_COLUMN_ = "_other";   // a view's catchAll column (column keys never start with "_")

  // ---- getBoardOrders — the board's cards ----
  // { viewId?, ids?, orgIds?, closedDays?, includeCancelled? } → { orders: [row], counts: { step: n }, more, max, asOf,
  // money, view?, notOnView, notOnViewIds, closed: { completed, cancelled } }. Each row is db.js getBoardOrders' plus
  // orgName and, with a view, `column` (its column's key; "" = no column takes it — counted in notOnView, open orders
  // only). With a view, completed orders load only when a column names "completed", for that column's days; cancelled
  // and voided ones only with includeCancelled ("Show cancelled"). Without one, closedDays of completed orders (default
  // 14). `ids` (at most 100): just those cards, open or not, after an action or to read one before acting on it. Money
  // (each card's total, balance due and rush fee) only for a role with orders.payments Read; costs never.
  if (body.action === "getBoardOrders") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    let ids = null;
    if (body.ids != null) {
      if (!Array.isArray(body.ids) || !body.ids.length) return jsonResponse({ status: "error", message: "Pick at least one order." }, 400);
      if (body.ids.length > ORDERS_BY_IDS_MAX) return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${ORDERS_BY_IDS_MAX}.` }, 400);
      if (!body.ids.every((id) => typeof id === "string" && ORDER_ID_RE.test(id))) return jsonResponse({ status: "error", message: "One of those isn't an order number." }, 400);
      ids = body.ids;
    }
    if (body.orgIds != null && (!Array.isArray(body.orgIds) || body.orgIds.length > 200 || !body.orgIds.every(s => typeof s === "string" && BOARD_ORG_RE_.test(s))))
      return jsonResponse({ status: "error", message: "One of those shops isn't valid." }, 400);
    let view = null;
    if (body.viewId != null && body.viewId !== "") {
      view = boardViewOf_((await boardViewsFor_(actionContext_())).views, body.viewId);
      if (!view) return jsonResponse({ status: "error", message: "That board view isn't one your role has." }, 404);
    }
    const showCancelled = body.includeCancelled === true;
    const days = Number.isInteger(body.closedDays) ? Math.min(90, Math.max(0, body.closedDays)) : BOARD_CLOSED_DAYS;
    const closed = view ? boardClosedWindow(view.definition, { showCancelled }) : { completed: days, cancelled: showCancelled ? days || BOARD_CLOSED_DAYS : 0 };
    const money = can_("orders.payments", "read");
    // Who else has each order open (migrations/0127): `openBy` on each card, never the caller.
    const me = typeof adminUser === "function" ? adminUser(request) : null;
    const presence = { userId: me && me.id != null ? me.id : null };
    const [got, orgs] = await Promise.all([
      getBoardOrders(env.DB, { ids, orgIds: body.orgIds && body.orgIds.length ? body.orgIds : null, completedDays: closed.completed, cancelledDays: closed.cancelled, money, presence }),
      getAllOrgs(env.DB)]);
    if (got.error) return jsonResponse({ status: "error", message: got.error, notReady: true }, 409);
    const names = Object.fromEntries(orgs.map(o => [o.orgId, o.name || o.orgId]));
    // Each shop's pay on delivery and Net 30 rules (as getOrders gives them), for the shops on the cards: the menu offers
    // "Set to pay on delivery" and "Net 30…" by them. One read of Global settings and the terms, however many shops.
    const rules = {};
    try {
      const [g, terms] = await Promise.all([getGlobalSettings(env.DB), getTerms(env.DB)]);
      const ep = (g && g.enabledPayments) || {}, days = terms && terms.defaultDays;
      const onCards = new Set(got.orders.map(o => o.orgId));
      for (const org of orgs) if (onCards.has(org.orgId))
        rules[org.orgId] = { payOnDelivery: payOnDeliveryRule(ep, org.enabledPayments), net30: { ...net30Rule(ep, org.enabledPayments), defaultDays: days || 30 } };
    } catch (_) { /* no rules: the menu leaves both out, as the Orders list does when they can't be read */ }
    const counts = {}, notOnViewIds = [];
    for (const o of got.orders) {
      o.orgName = names[o.orgId] || o.orgId;
      counts[o.step] = (counts[o.step] || 0) + 1;
      if (!view) continue;
      o.column = boardColumnOf(view.definition, o) || (view.definition.catchAll ? BOARD_OTHER_COLUMN_ : "");
      if (!o.column && !["completed", "cancelled", "voided"].includes(o.step)) notOnViewIds.push(o.orderId);
    }
    await markBlanksInStock(env.DB, got.orders, o => o.step === "blanksToOrder");
    return jsonResponse({ status: "ok", orders: got.orders, counts, more: got.more, max: 1500, asOf: got.asOf, money, closed, rules,
      ...(view ? { view: { id: view.id, key: view.key, name: view.name }, notOnView: notOnViewIds.length, notOnViewIds: notOnViewIds.slice(0, 200) } : {}) });
  }

  // ---- touchOrderPresence — "I have this order open" (migrations/0127) ----
  // { orderId, mode: 'viewing' | 'editing' | 'none' } → { ok: true }. Sent by an order window when it opens, every 60
  // seconds while it is open, and with 'none' when it closes; the board shows it on the card to everyone else. Any role
  // that can read orders may send it. Who it is comes from the session, never from the body. One cheap statement
  // (db.js touchOrderPresence skips a write that would say the same thing again within 20 seconds).
  if (body.action === "touchOrderPresence") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "Invalid order ID" }, 400);
    if (!["viewing", "editing", "none"].includes(body.mode)) return jsonResponse({ status: "error", message: "Mode must be viewing, editing or none." }, 400);
    const u = typeof adminUser === "function" ? adminUser(request) : null;
    if (!u || u.id == null) return jsonResponse({ status: "ok", ok: true });   // no user to name: nothing to show
    const name = String(u.name || "").trim() || String(u.email || "").split("@")[0] || "Someone";
    await touchOrderPresence(env.DB, { orderId, userId: Number(u.id), userName: name, mode: body.mode });
    return jsonResponse({ status: "ok", ok: true });
  }

  // ---- The board's views: list, save, delete, give to roles, reset (functions/_lib/boardViewActions.js) ----
  if (["listBoardViews", "saveBoardView", "deleteBoardView", "setBoardViewRoles", "resetBoardView"].includes(body.action)) return boardViewAction_(actionContext_());

  // ---- undoFulfillmentStage — take back your own step, within 15 minutes (the board's Undo) ----
  // { orderId, stage } → { order }. Only the person who set it (the audit log's actor), only within BOARD_UNDO_MINUTES,
  // only while nothing has changed that step since and no later step is done, and never Manufactured (its blanks and
  // transfers were used up). Gated like the step itself (its half: stageDenied_), so Production can take back its own
  // QA'd and packed without Edit on order details (which Dates… needs). Closed months as setOrderDates.
  if (body.action === "undoFulfillmentStage") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const stage = String(body.stage || ""), orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    if (stage === "manufactured") return jsonResponse({ status: "error", message: "Manufactured can't be taken back — the blanks and transfers were used." }, 409);
    if (stage === "completed") return jsonResponse({ status: "error", message: "Reopen the order instead." }, 409);
    if (!UNDOABLE_STAGES.includes(stage)) return jsonResponse({ status: "error", message: "That step can't be taken back here." }, 400);
    { const no = stageDenied_(stage); if (no) return no; }
    const order = await getOrderById(env.DB, orderId);
    if (!order || (body.org && order.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (order.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    if (order.completedAt) return jsonResponse({ status: "error", message: "This order is completed. Reopen it first." }, 409);
    const COL = { blankOrdered: "blankOrderedAt", blankReceived: "blankReceivedAt", digitizingComplete: "digitizingCompleteAt", designApproved: "designApprovedAt",
      qaPacked: "qaPackedAt", readyForPickup: "readyForPickupAt", shipped: "shippedAt", delivered: "deliveredAt" };
    const NAME = { blankReceivedAt: "Blank received", designApprovedAt: "Design approved", manufacturedAt: "Manufactured", readyForPickupAt: "Ready for pickup",
      shippedAt: "Shipped", deliveredAt: "Delivered", completedAt: "Completed" };
    const LATER = { blankOrdered: ["blankReceivedAt", "manufacturedAt"], blankReceived: ["manufacturedAt"], digitizingComplete: ["designApprovedAt", "manufacturedAt"],
      designApproved: ["manufacturedAt"], qaPacked: ["readyForPickupAt", "shippedAt", "deliveredAt"], readyForPickup: ["deliveredAt"], shipped: ["deliveredAt"], delivered: ["completedAt"] };
    const col = COL[stage];
    if (!order[col]) return jsonResponse({ status: "error", message: "That step isn't done." }, 409);
    const later = LATER[stage].find(c => order[c]);
    if (later) return jsonResponse({ status: "error", message: `${NAME[later]} is done too: take that back first.` }, 409);
    if (stage === "blankOrdered" && (order.items || []).some(i => !i.cancelDate && i.blankReceivedAt))
      return jsonResponse({ status: "error", message: "Some of its blanks are received: take that back first (Dates…)." }, 409);
    // The latest change to this step must be this person's own mark of it, made within the last few minutes.
    const recent = await getRecentStageChanges(env.DB, orderId, new Date(Date.now() - BOARD_UNDO_MINUTES * 60000).toISOString());
    const last = recent.find(c => {
      const d = c.detail || {};
      if (c.action === "order.dates_changed") return !!(d.to && typeof d.to === "object" && col in d.to);
      if (c.action === "order.blanks_from_stock" || c.action === "order.stock_released") return stage === "blankOrdered" || stage === "blankReceived";
      return d.stage === stage;
    });
    const me = String(adminActor(request) || "");
    if (!last || last.action !== "order.fulfillment_stage" || !me || me === "unknown" || last.actor !== me)
      return jsonResponse({ status: "error", message: `Only your own step can be taken back, within ${BOARD_UNDO_MINUTES} minutes. Ask a manager to change it with Dates….` }, 409);
    if ((stage === "shipped" || stage === "delivered") && await getSaleDateBasis(env.DB) === "shipped") {
      const m = monthOf(order[col], await bizZone_());
      if (await isMonthClosed(env.DB, m)) return jsonResponse({ status: "error", message: "That month is closed (already filed). Reopen it under Periods & Export first." }, 409);
    }
    const auditErr = await auditStrict({ orgId: order.orgId, orderId, action: "order.fulfillment_stage_undone", detail: { stage, from: order[col], undoes: last.id } });
    if (auditErr) return auditErr;
    await setOrderDates(env.DB, orderId, { [col]: null });
    return jsonResponse({ status: "ok", order: orderCostsFor_([await getOrderById(env.DB, orderId)])[0] });
  }

  // ---- getOrdersAllShops — the "All shops" Orders page in ONE request ----
  // Does the reads (orders + design verifications) server-side in one invocation and returns them by shop,
  // instead of the page firing 2×N requests. One search over every shop: at most ORDERS_LIST_MAX orders IN ALL,
  // the newest, however many shops there are (`more: true` says some were left out). The date window + the rest
  // of the filtering stay client-side. With `show: n`, as getOrders: n in full in all, the others in `rest`.
  if (body.action === "getOrdersAllShops") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orgs = await getAllOrgs(env.DB);
    const range = { from: body.dateFrom, to: body.dateTo }, orgIds = orgs.map(o => o.orgId), ask = ordersPageAsk_(body);
    const page = ask && orgs.length ? await getOrdersPage(env.DB, orgIds, range, ask) : { orders: [], rest: [], more: false };
    const all = ask ? page.orders : orgs.length ? await getOrdersByOrg(env.DB, orgIds, range, { limit: ORDERS_LIST_MAX + 1 }) : [];
    const more = ask ? page.more : all.length > ORDERS_LIST_MAX;
    // The latest proof of each order in the list, every shop's in one query.
    const proofs = byId_(), byOrg = byId_();
    if (all.length || page.rest.length) for (const v of await getLatestVerificationsByOrg(env.DB, orgIds, range, { limit: ORDERS_LIST_MAX }).catch(() => [])) (proofs[v.orgId] = proofs[v.orgId] || []).push(v);
    await markBlanksInStock(env.DB, all);
    for (const o of (more ? all.slice(0, ORDERS_LIST_MAX) : all)) (byOrg[o.orgId] = byOrg[o.orgId] || []).push(o);
    // Net 30 terms (migrations/0121): each shop's rule, as getOrders gives it, so the page offers Net 30… where it may.
    let n30Global = false, n30Days = 30;
    try { n30Global = ((await getGlobalSettings(env.DB)) || {}).enabledPayments?.net30 === true; n30Days = (await getTerms(env.DB)).defaultDays; } catch (_) { n30Global = false; }
    const shops = orgs.map((o) => ({ orgId: o.orgId, name: o.name || o.orgId, orders: orderCostsFor_(byOrg[o.orgId] || []), more: false, verifications: proofsFor_(proofs[o.orgId] || []),
      net30: { allowed: n30Global && !(o.enabledPayments && o.enabledPayments.net30 === false), defaultDays: n30Days } }));
    if (body.lean !== true) return jsonResponse({ status: "ok", shops, more, max: ORDERS_LIST_MAX });
    const light = leanOrders_(shops.flatMap(s => s.orders));
    let at = 0;
    return jsonResponse({ status: "ok", lean: light.lean, shops: shops.map(s => ({ ...s, orders: light.orders.slice(at, at += s.orders.length) })), ...(ask ? { rest: summariesOf_(orderCostsFor_(page.rest)) } : {}), more, max: ORDERS_LIST_MAX });
  }

  // ---- getOpenOrders — admin home dashboard: the open orders across all orgs ----
  // body.stage (one of HOME_STAGES, or "" for shipped and waiting to be closed out): only the orders waiting on
  // that step, picked before any is loaded in full. At most OPEN_ORDERS_MAX, oldest first; `count` is how many match in all
  // and `more: true` says some were left out: of the ones waiting for payment ("new") and of the whole list the oldest
  // unpaid ones, so they can't crowd out new orders; of a step with work to do the newest, so the longest waiting shows.
  if (body.action === "getOpenOrders") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const stage = body.stage == null ? null : String(body.stage);
    if (stage != null && stage !== "" && !HOME_STAGES.includes(stage)) return jsonResponse({ status: "error", message: "That isn't one of the steps." }, 400);
    const pick = stage == null ? null : (await getOpenOrderStages(env.DB)).filter(s => s.stage === stage).map(s => s.orderId);
    const [loaded, orgs] = await Promise.all([
      pick ? getOrdersByIds(env.DB, stage === "new" ? pick.slice(-OPEN_ORDERS_MAX) : pick.slice(0, OPEN_ORDERS_MAX)) : getOpenOrders(env.DB, { limit: OPEN_ORDERS_MAX + 1 }),
      getAllOrgs(env.DB)]);
    const orders = (pick ? loaded : loaded.slice(0, OPEN_ORDERS_MAX)).sort((a, b) => String(a.placedAt).localeCompare(String(b.placedAt)));
    const more = pick ? pick.length > OPEN_ORDERS_MAX : loaded.length > OPEN_ORDERS_MAX;
    const names = Object.fromEntries(orgs.map(o => [o.orgId, o.name]));
    // homeStage: the step it's waiting on (Home's tiles, db.js homeOrderStage).
    return jsonResponse({ status: "ok", orders: orderCostsFor_(orders.map(o => ({ ...o, orgName: names[o.orgId] || o.orgId, homeStage: homeOrderStage(o) }))),
      more, max: OPEN_ORDERS_MAX, ...(pick ? { count: pick.length } : {}) });
  }

  // ---- getAuditLog — admin fetches the audit log with optional filters --------
  if (body.action === "getAuditLog") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    // `before` ({createdAt, id} of the last entry shown) asks for the next, older page; `more` says there is one.
    const before = body.before && typeof body.before === "object" && body.before.createdAt
      ? { createdAt: String(body.before.createdAt).slice(0, 40), id: Number(body.before.id) } : null;
    const got = await getAuditLog(env.DB, {
      orgId:    body.orgId    ? String(body.orgId).trim()    : undefined,
      orderId:  body.orderId  ? String(body.orderId).trim()  : undefined,
      action:   body.filter   ? String(body.filter).trim()   : undefined,
      dateFrom: body.dateFrom ? String(body.dateFrom).trim() : undefined,
      dateTo:   body.dateTo   ? String(body.dateTo).trim()   : undefined,
      limit:    body.limit    ? Number(body.limit)           : 20,
      before, paged: true,
    });
    const page = Array.isArray(got) ? { entries: got, more: false } : got;
    return jsonResponse({ status: "ok", entries: auditCostsFor_(page.entries), more: !!page.more });
  }

  // ---- getDashboard — admin Home: orders by step and the money, kept for an hour (db.js getDashboard) ----
  if (body.action === "getDashboard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    // The admin's own today (their time zone), so "this month" turns over at their midnight.
    const today = String(body.today || "").trim();
    if (!isRealDay(today)) return jsonResponse({ status: "error", message: "Enter a date like 2026-12-31." }, 400);
    // Only the blocks the page shows (the user's choice, Home's ⚙) are worked out; none named = all of them.
    // The business's money is a manager's (seesPricing_'s rule): staff get the order counts only, so nothing
    // else is worked out for them. The kept parts are the same for every role.
    // Unpaid POs (migrations/0121): how many Net 30 orders are owed and how many POs wait to be checked are an order
    // count (orders.details read); what they come to is money, a manager's like the rest.
    let blocks = Array.isArray(body.blocks) ? body.blocks.filter(b => typeof b === "string") : undefined;
    const posCounts = !seesPricing_() && can_("orders.details", "read") && (!blocks || blocks.includes("unpaidpos"));
    if (!seesPricing_()) blocks = (!blocks || blocks.includes("orders") ? ["orders"] : []).concat(posCounts ? ["unpaidpos"] : []);
    if (!blocks || blocks.includes("unpaidpos")) await resolveTimeZone(env);   // the Unpaid POs part's due dates: the business's calendar
    // Orders unpaid for more than a week, for a role that may void them: counted now, not kept with the rest, so the
    // flag goes as soon as they are dealt with.
    const flag = can_("orders.details", "full") && (!blocks || blocks.includes("orders"));
    const [d, unpaidOld] = await Promise.all([getDashboard(env.DB, { today, fresh: body.fresh === true, blocks }), flag ? countStaleUnpaidOrders(env.DB) : 0]);
    if (flag) d.unpaidOld = { count: unpaidOld, days: STALE_UNPAID_DAYS };
    if (!seesPricing_()) return jsonResponse({ status: "ok", ...(flag ? { unpaidOld: d.unpaidOld } : {}), stages: d.stages, open: d.open, onTheWay: d.onTheWay, blocks: d.blocks, cachedAt: d.cachedAt, cached: d.cached,
      ...(posCounts && d.unpaidPos ? { unpaidPos: { count: Number(d.unpaidPos.count) || 0, toCheck: Number(d.unpaidPos.toCheck) || 0 } } : {}) });
    // Home's pies split recorded expenses by category, which is the Expenses page's (finance.expenses). A role that
    // sees the money but not Expenses gets them as one "Recorded expenses" slice, so the pie still adds up.
    if (!seesExpenses_()) {
      const fold = (p) => {
        if (!p || !Array.isArray(p.byType)) return p;
        const stock = p.byType.filter(t => t.key === "cogs" || t.key === "writeoffs");
        const recorded = Number(p.recordedExpenses) > 0 ? [{ key: "recorded", name: "Recorded expenses", amount: p.recordedExpenses }] : [];
        return { ...p, byType: [...recorded, ...stock], refundedTypes: [] };
      };
      return jsonResponse({ status: "ok", ...d, year: fold(d.year), month: fold(d.month) });
    }
    return jsonResponse({ status: "ok", ...d });
  }

  // ---- getRevenueReport — admin revenue breakdown by org for a date range ----
  if (body.action === "getRevenueReport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;

    const dateFrom = String(body.dateFrom || "").trim();
    const dateTo   = String(body.dateTo   || "").trim();
    if (!isRealDay(dateFrom) || !isRealDay(dateTo)) {
      return jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400);
    }
    // The business's days: the first moment of dateFrom to the last of dateTo on its clock (Region; UTC when none).
    const { fromIso, toIso } = await businessRange_(env.DB, dateFrom, dateTo);

    // Cash basis: money actually received / returned in the period, by the
    // date it moved — what the bank and Stripe statements show.
    if (body.basis === "cash") {
      const [allOrgs, cash] = await Promise.all([
        getAllOrgs(env.DB),
        getCashReport(env.DB, fromIso, toIso),
      ]);
      const names = Object.fromEntries(allOrgs.map(o => [o.orgId, o.name]));
      const orgs = cash.orgs.map(o => ({ ...o, name: names[o.orgId] || o.orgId })).sort((a, b) => a.name.localeCompare(b.name));
      const sum = (arr, k) => Math.round(arr.reduce((a, r) => a + r[k] * 100, 0)) / 100;
      const money = await getMoneySummary(env.DB, dateFrom, dateTo);
      return jsonResponse({ status: "ok", basis: "cash", dateFrom, dateTo, orgs, methods: cash.methods, otherIncome: money.otherIncome,
        total: { received: sum(orgs, "received"), refunded: sum(orgs, "refunded"), fees: sum(orgs, "fees"), net: sum(orgs, "net") },
        testCardCharges: cash.testCardCharges, testCardFees: cash.testCardFees });
    }

    const saleDate = await getSaleDateBasis(env.DB);   // orders sold in the range, by Global settings → Bookkeeping
    const [allOrgs, rows] = await Promise.all([
      getAllOrgs(env.DB),
      getRevenueData(env.DB, fromIso, toIso, { basis: saleDate }),
    ]);

    // Seed every registered org with zeroes so they always appear
    const byOrg = {};
    for (const o of allOrgs) {
      byOrg[o.orgId] = { orgId: o.orgId, name: o.name, orderCount: 0,
        subtotal: 0, discounts: 0, shipping: 0, rushFees: 0, effectiveTotal: 0, received: 0, balance: 0 };
    }

    // Schedule C line 1 for the tax packet, on the same sale date as this report and its cost of goods: goods less
    // discounts and the sales tax in them, plus shipping and rush fees charged less their tax (db.js orderAmounts).
    let receiptsCents = 0;
    for (const row of rows) {
      receiptsCents += (Number(row.netSalesCents) || 0) + (Number(row.shippingCents) || 0) + (Number(row.rushNetCents) || 0);
      const orgId = row.orgId;
      if (!byOrg[orgId]) {
        byOrg[orgId] = { orgId, name: orgId, orderCount: 0,
          subtotal: 0, discounts: 0, shipping: 0, rushFees: 0, effectiveTotal: 0, received: 0, balance: 0 };
      }
      const entry     = byOrg[orgId];
      const items     = Number(row.itemSubtotal)  || 0;
      const discount  = Number(row.discountAmount) || 0;
      const ship      = Number(row.shippingCost) || 0;       // already 0 when nothing is left on the order
      const effective = Number(row.effectiveTotal) || 0;     // db.js orderAmounts — the one place it's worked out
      const received  = Number(row.received) || 0;
      entry.orderCount++;
      entry.subtotal      += items;
      entry.discounts     += discount;
      entry.shipping      += ship;
      entry.rushFees      += Number(row.rushFee) || 0;   // rush fees (migrations/0082)
      entry.effectiveTotal += effective;
      entry.received      += received;
      entry.balance       += Number(row.balanceDue) || 0;   // as the order's own page has it
    }

    const orgs = Object.values(byOrg).sort((a, b) => a.name.localeCompare(b.name));
    const total = orgs.reduce((acc, o) => {
      acc.orderCount    += o.orderCount;
      acc.subtotal      += o.subtotal;
      acc.discounts     += o.discounts;
      acc.shipping      += o.shipping;
      acc.rushFees      += o.rushFees;
      acc.effectiveTotal += o.effectiveTotal;
      acc.received      += o.received;
      acc.balance       += o.balance;
      return acc;
    }, { orderCount: 0, subtotal: 0, discounts: 0, shipping: 0, rushFees: 0, effectiveTotal: 0, received: 0, balance: 0 });

    total.grossReceipts = Math.round(receiptsCents) / 100;
    return jsonResponse({ status: "ok", orgs, total, dateFrom, dateTo, saleDate });
  }

  // ---- Closed periods (months already filed) --------------------------------
  if (["listClosedPeriods", "closePeriod", "reopenPeriod"].includes(body.action)) {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (body.action !== "listClosedPeriods") {
      const month = String(body.month || "");
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return jsonResponse({ status: "error", message: "The month must be like 2026-12." }, 400);
      if (body.action === "closePeriod" && month >= monthOf(new Date().toISOString(), await bizZone_())) {
        return jsonResponse({ status: "error", message: "Only a month that has ended can be closed." }, 400);
      }
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: body.action === "closePeriod" ? "period.closed" : "period.reopened", detail: { month } });
      if (auditErr) return auditErr;
      if (body.action === "closePeriod") await closePeriod(env.DB, month, adminActor(request));
      else await reopenPeriod(env.DB, month);
    }
    return jsonResponse({ status: "ok", periods: await getClosedPeriods(env.DB) });
  }

  // ---- Statement import & reconciliation (migrations/0015) --------------------
  const RECON_ACTIONS = ["getReconciliation", "importStatement", "autoMatchStatement", "matchStatementLine", "unmatchStatementLine",
    "ignoreStatementLine", "createFromStatementLine", "reconcileMonth", "unreconcileMonth", "listCashoutPayments"];
  if (RECON_ACTIONS.includes(body.action)) {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const vbad = await checkVendors_(); if (vbad) return vbad; }
    { const locked = await periodGuard(body); if (locked) return locked; }
    const bad = (message) => jsonResponse({ status: "error", message }, 400);
    const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
    const ymd = (v) => isRealDay(String(v || ""));
    const recData = async (accountId, month) => jsonResponse({ status: "ok", ...(await getReconciliationData(env.DB, accountId, month)) });
    // Line-level changes are refused once that account-month is signed off.
    const lineGuard = async (lineId) => {
      const l = await getStatementLine(env.DB, lineId);
      if (!l) return { res: jsonResponse({ status: "error", message: "That statement line wasn't found." }, 404) };
      if (await isReconciled(env.DB, l.accountId, String(l.lineDate).slice(0, 7))) return { res: bad("That month is reconciled — reopen it first.") };
      return { line: l };
    };

    // Payments (Venmo, cash, check) on orders that haven't reached the bank yet — the choices for
    // Create… → Deposit on a bank-statement line. `accountId` is the statement's account: payments already
    // recorded IN it (checks) are matched to the deposit whole (`direct`); others are moved by a transfer
    // and can be deposited in parts.
    if (body.action === "listCashoutPayments") {
      const lineAcct = Number(body.accountId) || 0;
      const rows = await getDepositPayments(env.DB);
      return jsonResponse({ status: "ok", payments: rows.map(p => ({ id: p.id, orderId: p.orderId, orgId: p.orgId, customerName: p.customerName, method: p.method,
        accountId: p.accountId, accountName: p.accountName, direct: p.accountId === lineAcct,
        whole: p.accountId === lineAcct || p.method === "card",   // can't be deposited in parts: a check, or a Stripe charge (paid out whole)
        receivedAt: p.receivedAt,
        amount: p.amountCents / 100, fee: p.feeCents / 100, net: (p.amountCents - p.feeCents) / 100,
        cashedOut: p.allocatedCents / 100, remaining: p.remainingCents / 100, remainingNet: cashoutNetCents_(p, p.remainingCents) / 100 })) });
    }
    if (body.action === "getReconciliation") {
      if (!MONTH_RE.test(String(body.month || ""))) return bad("The month must be like 2026-12.");
      const acct = await getAccount(env.DB, body.accountId);
      if (!acct) return jsonResponse({ status: "error", message: "That account wasn't found." }, 404);
      return recData(acct.id, body.month);
    }
    if (body.action === "importStatement") {
      const acct = await getAccount(env.DB, body.accountId);
      if (!acct) return jsonResponse({ status: "error", message: "That account wasn't found." }, 404);
      const raw = Array.isArray(body.lines) ? body.lines : [];
      if (!raw.length || raw.length > 2000) return bad("There's nothing to import (or more than 2,000 lines).");
      const lines = [];
      for (const l of raw) {
        const cents = Math.round(Number(l.amount) * 100);
        if (!ymd(l.date) || !Number.isFinite(cents) || cents === 0 || Math.abs(cents) > 100000000) return bad(`This line couldn't be read: ${String(l.date)} ${String(l.amount)}.`);
        lines.push({ date: l.date, description: String(l.description || ""), amountCents: cents });
      }
      if (body.mapping && typeof body.mapping === "object") await saveCsvMapping(env.DB, acct.id, body.mapping);
      const batch = new Date().toISOString();
      const { inserted, duplicates } = await importStatementLines(env.DB, acct.id, lines, batch);
      let matched = 0;
      for (const m of [...new Set(lines.map(l => l.date.slice(0, 7)))]) {
        if (!(await isReconciled(env.DB, acct.id, m))) matched += await autoMatchStatement(env.DB, acct.id, m);
      }
      audit({ orgId: null, orderId: null, action: "statement.imported", detail: { account: acct.name, lines: lines.length, inserted, duplicates, matched } });
      return jsonResponse({ status: "ok", inserted, duplicates, matched });
    }
    if (body.action === "autoMatchStatement") {
      if (!MONTH_RE.test(String(body.month || ""))) return bad("The month must be like 2026-12.");
      if (await isReconciled(env.DB, body.accountId, body.month)) return bad("That month is reconciled — reopen it first.");
      const matched = await autoMatchStatement(env.DB, body.accountId, body.month);
      const res = await getReconciliationData(env.DB, body.accountId, body.month);
      return jsonResponse({ status: "ok", matched, ...res });
    }
    if (["matchStatementLine", "unmatchStatementLine", "ignoreStatementLine"].includes(body.action)) {
      const g = await lineGuard(body.lineId); if (g.res) return g.res;
      if (body.action === "matchStatementLine") {
        const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(k => /^[a-z_]+:\d+$/.test(k)) : [];
        if (!keys.length) return bad("Choose at least one recorded item.");
        const r = await matchStatementLine(env.DB, g.line.id, keys);
        if (r.error) return bad(r.error);
      } else if (body.action === "unmatchStatementLine") {
        await unmatchStatementLine(env.DB, g.line.id);
      } else {
        const reason = body.reason === null ? null : String(body.reason || "").trim();
        if (reason !== null && !reason) return bad("Give a reason for ignoring this line.");
        await unmatchStatementLine(env.DB, g.line.id);
        await setStatementLineIgnored(env.DB, g.line.id, reason);
      }
      audit({ orgId: null, orderId: null, action: "statement." + body.action.replace("StatementLine", "").toLowerCase(), detail: { lineId: g.line.id, keys: body.keys || null, reason: body.reason ?? null } });
      return recData(g.line.accountId, String(g.line.lineDate).slice(0, 7));
    }
    if (body.action === "createFromStatementLine") {
      const g = await lineGuard(body.lineId); if (g.res) return g.res;
      const l = g.line, amount = Math.abs(Number(l.amountCents)) / 100, into = Number(l.amountCents) > 0;
      // A line that's already matched (e.g. to a Stripe payout the webhook recorded) must be unmatched first — creating
      // a new entry would silently replace that match and leave the old entry counted twice.
      if ((await env.DB.prepare("SELECT count(*) AS n FROM statement_matches WHERE lineId = ?").bind(l.id).first()).n > 0) {
        return bad("This line is already matched to something — click Unmatch first if it's wrong.");
      }
      const description = String(body.description || l.description || "").trim().slice(0, 300) || "Statement item";
      let key;
      if (body.kind === "expense") {
        if (into) return bad("Money came in on this line — record it as income, a contribution or a transfer.");
        const cat = await getExpenseCategory(env.DB, Number(body.categoryId));
        if (!cat) return bad("Choose a category.");
        const id = await saveExpense(env.DB, 0, { date: l.lineDate, description, categoryId: cat.id, amount, vendor: String(body.vendor || "").slice(0, 120),
          businessUsePct: 100, receiptKey: "", receiptName: "", placedInService: cat.deductionType === "depreciation" ? l.lineDate : null,
          depMethod: cat.deductionType === "depreciation" ? "ask_cpa" : null, vendorChargedTax: true, accountId: l.accountId, paidPersonally: false });
        key = `expense:${id}`;
      } else if (body.kind === "income") {
        if (!into) return bad("Money went out on this line — it isn't income.");
        if (!OTHER_INCOME_TYPES[body.incomeType]) return bad("Choose an income type.");
        const id = await saveMoneyEntry(env.DB, "income", 0, { date: l.lineDate, amount, description, type: body.incomeType, accountId: l.accountId, reference: "" });
        key = `income:${id}`;
      } else if (body.kind === "owner") {
        const id = await saveMoneyEntry(env.DB, "owner", 0, { date: l.lineDate, amount, kind: into ? "contribution" : "draw", accountId: l.accountId, note: description });
        key = `owner:${id}`;
      } else if (body.kind === "transfer") {
        const other = await getAccount(env.DB, body.otherAccountId);
        if (!other || !other.active || other.id === Number(l.accountId)) return bad("Choose the other account.");
        const id = await saveMoneyEntry(env.DB, "transfer", 0, { date: l.lineDate, amount, fromAccountId: into ? other.id : Number(l.accountId),
          toAccountId: into ? Number(l.accountId) : other.id, note: description, externalRef: "" });
        key = `${into ? "transfer_in" : "transfer_out"}:${id}`;
      } else if (body.kind === "blanks") {
        // A blank order (see planBlankOrder_), dated on the line, paid from its
        // account, and every entry it records matched to the line.
        if (into) return bad("Money came in on this line — it isn't a blank purchase.");
        const plan = await planBlankOrder_(body);
        if (plan.error) return bad(plan.error);
        if (plan.totalCents !== Math.abs(Number(l.amountCents))) {
          return bad(`The ${plan.mixed ? "parts" : "blanks"}${plan.extraCost ? " plus shipping & other costs" : ""} add up to $${(plan.totalCents / 100).toFixed(2)}, but the statement line is $${amount.toFixed(2)}` +
            (plan.extraCost ? "" : " — put any shipping, tax or fees on the order in \"Shipping & other costs\"."));
        }
        const { keys, parts } = await commitBlankOrder_(plan, { date: l.lineDate, accountId: Number(l.accountId), paidPersonally: false,
          fallbackName: l.description, source: { fromStatementLine: l.id } });
        const r = await matchStatementLine(env.DB, l.id, keys);
        if (r.error) return bad(r.error);
        audit({ orgId: null, orderId: null, action: "statement.created_entry", detail: { lineId: l.id, kind: "blanks", keys, parts, amount } });
        return recData(l.accountId, String(l.lineDate).slice(0, 7));
      } else if (body.kind === "expense_refund") {
        // Money back for something bought (a returned item, a reversed fee): a NEGATIVE expense in
        // the ORIGINAL category, so it reduces that line of Schedule C rather than showing as income.
        if (!into) return bad("Money went out on this line — a refund is money coming back.");
        const orig = body.refundOfId ? await getExpense(env.DB, Number(body.refundOfId)) : null;
        if (body.refundOfId && (!orig || orig.deletedAt || orig.isRefund)) return bad("The purchase this refunds wasn't found.");
        const cat = await getExpenseCategory(env.DB, Number(body.categoryId || (orig && orig.categoryId)));
        if (!cat) return bad("Choose the category the original purchase was in.");
        if (orig) {
          const already = await getRefundedCents(env.DB, orig.id);
          const origCents = Math.round(orig.amount * 100);
          if (already + Math.round(amount * 100) > origCents) {
            return bad(`That purchase was $${orig.amount.toFixed(2)}${already ? ` and $${(already / 100).toFixed(2)} is already refunded` : ""} — a $${amount.toFixed(2)} refund is more than what's left.`);
          }
        }
        const text = /refund|return|credit|revers|rebate/i.test(description) ? description : "Refund: " + description;
        const id = await saveExpense(env.DB, 0, { date: l.lineDate, description: text.slice(0, 300), categoryId: cat.id, amount: -amount,
          vendor: orig ? orig.vendor : String(body.vendor || "").slice(0, 120), businessUsePct: orig ? orig.businessUsePct : 100, receiptKey: "", receiptName: "",
          placedInService: cat.deductionType === "depreciation" ? l.lineDate : null, depMethod: cat.deductionType === "depreciation" ? "ask_cpa" : null,
          vendorChargedTax: orig ? orig.vendorChargedTax : true, accountId: l.accountId, paidPersonally: false, refundOfId: orig ? orig.id : null });
        key = `expense:${id}`;
      } else if (body.kind === "deposit" || body.kind === "venmo_cashout") {
        // A bank deposit mapped to the orders' payments it covers — a Venmo cash-out, cash, checks, or a mix
        // (cash + checks on one slip). Per payment: how much of it THIS deposit covers (`allocations:
        // [{paymentId, amount}]`, dollars; plain `paymentIds` = each payment's whole remaining amount).
        //  - a payment recorded in ANOTHER account (Venmo, Cash on hand) moves by a transfer into this
        //    account, and may be deposited in parts (50% down / 50% at the end);
        //  - a payment already IN this account (checks) is matched to the line whole.
        // If the deposit is less than what's covered (Venmo's fee, cash kept, a deposit fee) the difference
        // is recorded as an expense out of the account it left — never absorbed silently.
        if (!into) return bad("Money went out on this line — a deposit is money coming in.");
        const wanted = Array.isArray(body.allocations) ? body.allocations.map(a => ({ id: Number(a && a.paymentId), cents: Math.round(Number(a && a.amount) * 100) }))
          : (Array.isArray(body.paymentIds) ? body.paymentIds.map(id => ({ id: Number(id), cents: null })) : []);
        const seen = new Set();
        const asks = wanted.filter(a => Number.isInteger(a.id) && a.id > 0 && !seen.has(a.id) && seen.add(a.id)).slice(0, 200);
        if (!asks.length) return bad("Tick the payments this deposit covers.");
        const pays = await getDepositPayments(env.DB, asks.map(a => a.id));
        if (pays.length !== asks.length) return bad("One or more of those payments isn't available any more (already deposited, matched, voided, or not a Venmo/cash/check payment) — reload and pick again.");
        const byId = Object.fromEntries(pays.map(p => [p.id, p]));
        const lineAcct = Number(l.accountId), depositCents = Math.abs(Number(l.amountCents));
        const allocs = [];
        for (const a of asks) {
          const p = byId[a.id], direct = p.accountId === lineAcct, cents = a.cents == null ? p.remainingCents : a.cents;
          if (!Number.isFinite(cents) || cents <= 0) return bad(`Enter how much of ${p.orderId}'s ${p.method} payment this deposit covers.`);
          if (direct && cents !== p.amountCents) return bad(`${p.orderId}'s ${p.method} payment is already in this account, so it's matched whole ($${(p.amountCents / 100).toFixed(2)}) — it can't be split.`);
          if (p.method === "card" && cents !== p.amountCents) return bad(`${p.orderId}'s card payment is paid out by Stripe whole ($${(p.amountCents / 100).toFixed(2)}) — it can't be split across payouts.`);
          if (cents > p.remainingCents) return bad(`${p.orderId}'s ${p.method} payment has only $${(p.remainingCents / 100).toFixed(2)} left to deposit (of $${(p.amountCents / 100).toFixed(2)}), not $${(cents / 100).toFixed(2)}.`);
          allocs.push({ p, paymentId: p.id, amountCents: cents, direct });
        }
        // A Stripe payout is its own deposit, and if Stripe's webhook already reported this payout it's recorded
        // automatically — mapping orders on top would count the payout twice.
        const anyCard = allocs.some(a => a.p.method === "card");
        if (anyCard) {
          if (allocs.some(a => a.p.method !== "card")) return bad("A Stripe payout is its own deposit — don't mix card payments with cash, checks or Venmo.");
          const dup = await env.DB.prepare(`SELECT t.transferDate FROM account_transfers t WHERE substr(t.externalRef, 1, 3) = 'po_' AND t.deletedAt IS NULL
              AND t.toAccountId = ? AND t.amountCents = ? AND abs(julianday(t.transferDate) - julianday(?)) <= 5
              AND NOT EXISTS (SELECT 1 FROM statement_matches m WHERE m.src = 'transfer_in' AND m.srcId = t.id) LIMIT 1`).bind(lineAcct, depositCents, l.lineDate).first();
          if (dup) return bad(`Stripe already reported this $${amount.toFixed(2)} payout (${dup.transferDate}) and it's recorded automatically — use Match… on this line instead; mapping orders too would count it twice.`);
        }
        // Transfers: one per source account. Direct payments count at their full amount.
        const groups = new Map();
        let directCents = 0;
        for (const a of allocs) {
          if (a.direct) { directCents += a.amountCents; continue; }
          const g = groups.get(a.p.accountId) || { accountId: a.p.accountId, netCents: 0, allocs: [], hasVenmo: false };
          g.netCents += cashoutNetCents_(a.p, a.amountCents); g.allocs.push(a); g.hasVenmo = g.hasVenmo || a.p.method === "venmo";
          groups.set(a.p.accountId, g);
        }
        const totalCents = directCents + [...groups.values()].reduce((t, g) => t + g.netCents, 0);
        const diffCents = totalCents - depositCents;
        if (diffCents < 0) return bad(`The payments you selected come to $${(totalCents / 100).toFixed(2)} but the deposit is $${amount.toFixed(2)} — tick more.`);
        let feeCat = null, feeGroup = null, feeToPayments = null;
        if (diffCents > 0) {
          if (!groups.size) return bad(`Those payments are already in this account, so the deposit has to equal them exactly — they add up to $${(totalCents / 100).toFixed(2)}, the deposit is $${amount.toFixed(2)}.`);
          // The difference left the account that was cashed out: Venmo's fee comes out of Venmo; otherwise the biggest source.
          feeGroup = [...groups.values()].sort((x, y) => (y.hasVenmo - x.hasVenmo) || (y.netCents - x.netCents))[0];
          if (feeGroup.netCents - diffCents <= 0) return bad("The difference is larger than what that account is depositing — check the amounts.");
          if (anyCard) {
            // Stripe's fee belongs ON the card payments (that's where Sync Stripe fees puts it, and it only fills payments still at $0, so
            // nothing is counted twice). Spread it over the ones without a fee yet; if every one already has a fee the difference is
            // something else (a refund or adjustment netted out of the payout) and is recorded as an expense.
            const zero = feeGroup.allocs.filter(a => a.p.feeCents === 0);
            if (zero.length) {
              const shares = spreadCents(zero.map(a => a.amountCents), diffCents);
              feeToPayments = zero.map((a, i) => ({ paymentId: a.paymentId, cents: shares[i], receivedAt: a.p.receivedAt })).filter(x => x.cents > 0);
              for (const f of feeToPayments) {
                if (await isMonthClosed(env.DB, monthOf(f.receivedAt, await bizZone_()))) return jsonResponse({ status: "error", message: `A payment received ${String(f.receivedAt).slice(0, 10)} is in a closed month, so its Stripe fee can't be recorded now. Reopen that month under Periods & Export first.` }, 409);
              }
            }
          }
          if (!feeToPayments) {
            feeCat = await getExpenseCategory(env.DB, Number(body.feeCategoryId));
            if (!feeCat) return bad("Choose the category for the difference (fees, cash kept, short deposit).");
          }
        }
        const orderList = [...new Set(allocs.map(a => a.p.orderId))];
        const label = (g) => g.hasVenmo && g.allocs.every(a => a.p.method === "venmo") ? "Venmo cash-out" : g.allocs.every(a => a.p.method === "cash") ? "Cash deposit" : g.allocs.every(a => a.p.method === "card") ? "Stripe payout" : "Deposit";
        const keys = [];
        const transfers = [];
        for (const g of groups.values()) {
          const cents = g.netCents - (g === feeGroup ? diffCents : 0);
          const gOrders = [...new Set(g.allocs.map(a => a.p.orderId))];
          const transferId = await saveMoneyEntry(env.DB, "transfer", 0, { date: l.lineDate, amount: cents / 100, fromAccountId: g.accountId, toAccountId: lineAcct,
            note: (label(g) + " — " + gOrders.join(", ")).slice(0, 300), externalRef: "" });
          await linkPaymentsToCashout(env.DB, g.allocs.map(a => ({ paymentId: a.paymentId, amountCents: a.amountCents })), transferId);
          keys.push(`transfer_in:${transferId}`); transfers.push({ transferId, fromAccountId: g.accountId, cents });
        }
        for (const a of allocs) if (a.direct) keys.push(`payment:${a.paymentId}`);
        let feeExpenseId = null;
        if (feeToPayments) {
          await env.DB.batch(feeToPayments.map(f => env.DB.prepare("UPDATE order_payments SET feeCents = feeCents + ? WHERE id = ? AND feeCents = 0").bind(f.cents, f.paymentId)));
        } else if (feeGroup) {
          const venmoish = feeGroup.hasVenmo;
          feeExpenseId = await saveExpense(env.DB, 0, { date: l.lineDate, categoryId: feeCat.id, amount: diffCents / 100, vendor: await ensureVendor(env.DB, venmoish ? "Venmo" : (anyCard ? "Stripe" : "")),
            description: `${venmoish ? "Venmo fees — cash-out" : anyCard ? "Stripe payout difference — payout" : "Deposit shortfall — deposit"} ${l.lineDate} (${orderList.slice(0, 6).join(", ")}${orderList.length > 6 ? ", …" : ""})`.slice(0, 300),
            businessUsePct: 100, receiptKey: "", receiptName: "", placedInService: feeCat.deductionType === "depreciation" ? l.lineDate : null,
            depMethod: feeCat.deductionType === "depreciation" ? "ask_cpa" : null, vendorChargedTax: true, accountId: feeGroup.accountId, paidPersonally: false });
        }
        audit({ orgId: null, orderId: null, action: "payments.deposit_mapped", detail: { lineId: l.id, transfers, directPaymentIds: allocs.filter(a => a.direct).map(a => a.paymentId),
          allocations: allocs.map(a => ({ paymentId: a.paymentId, amountCents: a.amountCents, direct: a.direct })), orders: orderList,
          coveredCents: totalCents, depositCents, differenceCents: diffCents, feeExpenseId,
          stripeFeesRecordedOnPayments: feeToPayments ? feeToPayments.map(f => ({ paymentId: f.paymentId, cents: f.cents })) : undefined } });
        const r = await matchStatementLine(env.DB, l.id, keys);
        if (r.error) return bad(r.error);
        audit({ orgId: null, orderId: null, action: "statement.created_entry", detail: { lineId: l.id, kind: "deposit", keys, amount, orders: orderList } });
        return recData(l.accountId, String(l.lineDate).slice(0, 7));
      } else return bad("That kind of entry isn't recognized.");
      const r = await matchStatementLine(env.DB, l.id, [key]);
      if (r.error) return bad(r.error);
      audit({ orgId: null, orderId: null, action: "statement.created_entry", detail: { lineId: l.id, kind: body.kind, key, amount, description } });
      return recData(l.accountId, String(l.lineDate).slice(0, 7));
    }
    if (body.action === "reconcileMonth" || body.action === "unreconcileMonth") {
      if (!MONTH_RE.test(String(body.month || ""))) return bad("The month must be like 2026-12.");
      const acct = await getAccount(env.DB, body.accountId);
      if (!acct) return jsonResponse({ status: "error", message: "That account wasn't found." }, 404);
      if (body.action === "unreconcileMonth") {
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: "statement.reopened", detail: { account: acct.name, month: body.month } });
        if (auditErr) return auditErr;
        await clearReconciled(env.DB, acct.id, body.month);
        return recData(acct.id, body.month);
      }
      const entered = Number(body.statementBalance);
      if (!Number.isFinite(entered)) return bad("Enter the statement's ending balance.");
      // Credit card statements show what's owed as a positive balance.
      const statementCents = Math.round((acct.type === "credit_card" ? -entered : entered) * 100);
      const d = await getReconciliationData(env.DB, acct.id, body.month);
      const open = d.lines.filter(x => x.status === "unmatched" || x.status === "broken").length;
      if (open) return bad(`${open} statement line${open === 1 ? " is" : "s are"} still unmatched.`);
      const diff = statementCents - Math.round(d.expectedStatementBalance * 100);
      if (diff !== 0) return bad(`The statement balance is off by ${(diff / 100).toFixed(2)} — check for missing lines or entries.`);
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "statement.reconciled", detail: { account: acct.name, month: body.month, statementBalance: entered, bookBalance: d.bookBalance } });
      if (auditErr) return auditErr;
      await setReconciled(env.DB, acct.id, body.month, statementCents, Math.round(d.bookBalance * 100), adminActor(request));
      return recData(acct.id, body.month);
    }
  }

  // ---- Accounts & money (migrations/0014) -------------------------------------
  const MONEY_ACTIONS = ["listAccounts", "saveAccount", "saveMoneyDefaults", "listMoney", "saveMoneyEntry", "deleteMoneyEntry", "setPaymentAccount",
    "getAccountRegister", "setRecordReceipt", "previewReceiptAccountChange", "setReceiptAccount"];
  if (MONEY_ACTIONS.includes(body.action)) {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const bad = (message) => jsonResponse({ status: "error", message }, 400);
    const ymd = (v) => isRealDay(String(v || ""));
    const activeAccount = async (id) => { const a = id ? await getAccount(env.DB, id) : null; return a && a.active ? a : null; };
    const meta = async () => ({ accountTypes: ACCOUNT_TYPES, otherIncomeTypes: OTHER_INCOME_TYPES, defaults: await getMoneyDefaults(env.DB) });

    if (body.action === "listAccounts") {
      // What each account holds is for a role with Accounts and money (as Home keeps the business's money from a
      // role without costs.view). Everyone else let in is here for an account picker — a payment, an expense, the
      // Account viewer, Reconcile, receiving blanks or transfers (permissions.js) — and gets the names only: no
      // balances, no opening balance, no statement-file settings, no money defaults, and the sums aren't run.
      // Fails closed like the checks at the top. (saveAccount's reply below carries balances too: it needs
      // Accounts and money at Edit.)
      if (!can_("finance.money", "read")) {
        return jsonResponse({ status: "ok", accounts: await listAccountNames(env.DB), accountTypes: ACCOUNT_TYPES, otherIncomeTypes: OTHER_INCOME_TYPES, defaults: {} });
      }
      return jsonResponse({ status: "ok", accounts: await listAccounts(env.DB, ymd(body.asOf) ? body.asOf : undefined), ...(await meta()) });
    }
    if (body.action === "saveAccount") {
      const a = body.account || {};
      const id = a.id ? Number(a.id) : 0;
      const name = String(a.name || "").trim().slice(0, 60);
      if (!name) return bad("Enter the account's name.");
      if (!ACCOUNT_TYPES[a.type]) return bad("Pick an account type from the list.");
      if (!ymd(a.openingDate)) return bad("The opening date must be a date like 2026-12-31.");
      const opening = Number(a.openingBalance || 0);
      if (!Number.isFinite(opening) || Math.abs(opening) > 10000000) return bad("The opening balance must be a number.");
      const all = await listAccounts(env.DB);
      if (all.some(x => x.name.toLowerCase() === name.toLowerCase() && x.id !== id)) return bad(`An account named "${name}" already exists.`);
      const before = id ? all.find(x => x.id === id) : null;
      if (id && !before) return jsonResponse({ status: "error", message: "That account wasn't found." }, 404);
      const fields = { name, type: a.type, openingBalance: opening, openingDate: a.openingDate, active: a.active !== false };
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: id ? "account.updated" : "account.created", detail: { id, from: before || null, to: fields } });
      if (auditErr) return auditErr;
      await saveAccount(env.DB, id, fields);
      return jsonResponse({ status: "ok", accounts: await listAccounts(env.DB), ...(await meta()) });
    }
    if (body.action === "saveMoneyDefaults") {
      const d = body.defaults || {};
      if (!(await activeAccount(d.postageAccountId)) || !(await activeAccount(d.payoutAccountId))) return bad("Choose active accounts.");
      await setMoneyDefaults(env.DB, d);
      audit({ orgId: null, orderId: null, action: "settings.money_defaults_set", detail: d });
      return jsonResponse({ status: "ok", ...(await meta()) });
    }
    if (body.action === "listMoney") {
      const from = String(body.dateFrom || ""), to = String(body.dateTo || "");
      if (!ymd(from) || !ymd(to)) return bad("The dates must be like 2026-12-31.");
      const [income, owner, transfers, summary, stockPurchases] = await Promise.all([
        listMoneyEntries(env.DB, "income", from, to), listMoneyEntries(env.DB, "owner", from, to),
        listMoneyEntries(env.DB, "transfer", from, to), getMoneySummary(env.DB, from, to), listStockPurchases(env.DB, from, to)]);
      return jsonResponse({ status: "ok", dateFrom: from, dateTo: to, income, owner, transfers, summary, stockPurchases, ...(await meta()) });
    }
    // Account viewer: one account's register (MONEY_MOVE_SOURCES, newest first, with the running balance).
    if (body.action === "getAccountRegister") {
      const from = String(body.dateFrom || ""), to = String(body.dateTo || "");
      if (!ymd(from) || !ymd(to)) return bad("The dates must be like 2026-12-31.");
      if (from > to) return bad("The start date is after the end date.");
      if ((Date.parse(to) - Date.parse(from)) / 86400000 > 740) return bad("Choose a range of two years or less.");
      const reg = await getAccountRegister(env.DB, Number(body.accountId), from, to);
      if (!reg) return jsonResponse({ status: "error", message: "That account wasn't found." }, 404);
      return jsonResponse({ status: "ok", ...reg });
    }
    // Attach or replace the receipt on a money record (the file was uploaded through /api/receipt). Documentation only —
    // no amounts change — so it is allowed in a closed month. For a blank / transfer-sheet purchase the receipt covers the
    // whole receive, so it goes on every record that receive wrote.
    if (body.action === "setRecordReceipt") {
      const src = String(body.src || ""), srcId = Number(body.srcId);
      const key = String(body.receiptKey || "");
      if (!/^receipts\/\d{4}\/[a-z0-9]{32}\.(jpg|png|webp|pdf)$/.test(key)) return bad("That receipt isn't valid.");
      if (!Number.isInteger(srcId) || srcId <= 0) return bad("That record isn't valid.");
      const targets = await receiptTargets(env.DB, src, srcId);
      if (!targets) return jsonResponse({ status: "error", message: "That record wasn't found (or has been voided or deleted)." }, 404);
      if (env.RECEIPTS && typeof env.RECEIPTS.head === "function" && !(await env.RECEIPTS.head(key))) return bad("The receipt file wasn't found — upload it again.");
      const name = String(body.receiptName || "").slice(0, 200);
      const before = await getRecordReceipt(env.DB, src, srcId);
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: before && before.key ? "receipt.replaced" : "receipt.attached",
        detail: { src, srcId, records: targets.length, from: before ? before.key : "", to: key, name } });
      if (auditErr) return auditErr;
      await setReceiptFile(env.DB, targets, key, name);
      return jsonResponse({ status: "ok", receiptKey: key, receiptName: name, records: targets.length });
    }
    // Correct the paying account of a whole received receipt (Accounts & money → Blanks & transfers bought → Change account…):
    // the stock rows for every blank / sheet on it, its R&D / written-off expense and its personal-use owner draw move together.
    // `previewReceiptAccountChange` says exactly what will move and what (if anything) stands in the way; `setReceiptAccount` does it.
    if (body.action === "previewReceiptAccountChange" || body.action === "setReceiptAccount") {
      const preview = body.action === "previewReceiptAccountChange";
      const kind = body.kind === "blanks" || body.kind === "transfers" ? body.kind : "";
      if (!kind) return bad("Pick a kind of purchase from the list.");
      const movementId = Number(body.movementId);
      const rec = Number.isInteger(movementId) && movementId > 0 ? await getReceiptRecords(env.DB, kind, movementId) : null;
      if (!rec) return jsonResponse({ status: "error", message: "That purchase wasn't found (or has been voided)." }, 404);
      let target = null;
      if (body.paidPersonally === true) target = { accountId: null, paidPersonally: true };
      else if (body.accountId) {
        const a = await activeAccount(body.accountId);
        if (!a) return bad("Choose an active account.");
        target = { accountId: a.id, paidPersonally: false };
      }
      const blockers = await receiptAccountBlockers(env.DB, rec, target);
      const shape = {
        via: rec.via, vendor: rec.vendor, vendorRef: rec.vendorRef, date: rec.date, accountId: rec.accountId, paidPersonally: rec.paidPersonally,
        stock: rec.stock.map(x => ({ id: x.id, label: [x.name, x.color, x.size].filter(Boolean).join(" · "), qty: x.qty, amount: x.qty * x.unitCostCents / 100 })),
        stockTotal: rec.stock.reduce((t, x) => t + x.qty * x.unitCostCents, 0) / 100,
        expense: rec.expense && { id: rec.expense.id, description: rec.expense.description, amount: rec.expense.amountCents / 100 },
        draw: rec.draw && { id: rec.draw.id, note: rec.draw.note, amount: rec.draw.amountCents / 100 } };
      if (preview) return jsonResponse({ status: "ok", receipt: shape, blockers });
      if (!target) return bad("Choose what it was paid from.");
      if (target.paidPersonally ? rec.paidPersonally : (!rec.paidPersonally && rec.stock.every(x => x.accountId === target.accountId) && (!rec.expense || rec.expense.accountId === target.accountId) && (!rec.draw || rec.draw.accountId === target.accountId))) {
        return bad("This receipt is already paid from that account.");
      }
      if (blockers.length) return jsonResponse({ status: "error", message: blockers[0] }, 409);
      // The page showed this exact set of records; if the receipt has changed since (a line voided, an entry added), start over.
      if (Array.isArray(body.expectStockIds) && body.expectStockIds.map(Number).sort().join() !== rec.stock.map(x => x.id).sort().join()) {
        return jsonResponse({ status: "error", message: "This receipt changed since you opened it — close this window and try again." }, 409);
      }
      const total = (shape.stockTotal + (shape.expense ? shape.expense.amount : 0) + (shape.draw ? shape.draw.amount : 0));
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: kind === "transfers" ? "transfer.receipt_account_changed" : "inventory.receipt_account_changed",
        detail: { kind, via: rec.via, vendor: rec.vendor, vendorRef: rec.vendorRef, date: rec.date, stockIds: rec.stock.map(x => x.id), expenseId: rec.expense ? rec.expense.id : null,
          drawId: rec.draw ? rec.draw.id : null, from: { accountId: rec.accountId, paidPersonally: rec.paidPersonally }, to: target, total } });
      if (auditErr) return auditErr;
      await setReceiptAccount(env.DB, rec, target);
      return jsonResponse({ status: "ok", moved: { stock: rec.stock.length, expense: rec.expense ? 1 : 0, draw: rec.draw && target.accountId ? 1 : 0 } });
    }
    if (body.action === "saveMoneyEntry" || body.action === "deleteMoneyEntry") {
      const kind = body.kind;
      if (!["income", "owner", "transfer"].includes(kind)) return bad("That kind of entry isn't recognized.");
      if (body.action === "deleteMoneyEntry") {
        const e = await getMoneyEntry(env.DB, kind, body.id);
        if (!e || e.deletedAt) return jsonResponse({ status: "error", message: "That entry wasn't found." }, 404);
        if (e.externalRef) return bad("This Stripe payout was recorded automatically — it can't be deleted here.");
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: `money.${kind}_deleted`, detail: e });
        if (auditErr) return auditErr;
        await deleteMoneyEntry(env.DB, kind, e.id);
        return jsonResponse({ status: "ok" });
      }
      const x = body.entry || {};
      const id = x.id ? Number(x.id) : 0;
      if (!ymd(x.date) || x.date > await latestToday_()) return bad("Enter a date (not in the future).");
      const amount = Number(x.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return bad("Enter an amount more than 0.");
      const entry = { date: x.date, amount };
      if (kind === "income") {
        entry.description = String(x.description || "").trim().slice(0, 300);
        if (!entry.description) return bad("Enter a description.");
        if (!OTHER_INCOME_TYPES[x.type]) return bad("Choose an income type.");
        entry.type = x.type; entry.reference = String(x.reference || "").trim().slice(0, 100);
        if (!(await activeAccount(x.accountId))) return bad("Choose the account it was paid into.");
        entry.accountId = Number(x.accountId);
      } else if (kind === "owner") {
        if (!["contribution", "draw"].includes(x.kind)) return bad("Choose contribution or draw.");
        if (!(await activeAccount(x.accountId))) return bad("Choose the account.");
        entry.kind = x.kind; entry.accountId = Number(x.accountId); entry.note = String(x.note || "").trim().slice(0, 300);
      } else {
        if (!(await activeAccount(x.fromAccountId)) || !(await activeAccount(x.toAccountId))) return bad("Choose both accounts.");
        if (Number(x.fromAccountId) === Number(x.toAccountId)) return bad("From and to must be different accounts.");
        entry.fromAccountId = Number(x.fromAccountId); entry.toAccountId = Number(x.toAccountId);
        entry.note = String(x.note || "").trim().slice(0, 300); entry.externalRef = "";
      }
      const before = id ? await getMoneyEntry(env.DB, kind, id) : null;
      if (id && (!before || before.deletedAt)) return jsonResponse({ status: "error", message: "That entry wasn't found." }, 404);
      if (before && before.externalRef) return bad("This Stripe payout was recorded automatically — it can't be edited here.");
      if (id) {
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: `money.${kind}_updated`, detail: { id, from: before, to: entry } });
        if (auditErr) return auditErr;
      }
      const savedId = await saveMoneyEntry(env.DB, kind, id, entry);
      if (!id) audit({ orgId: null, orderId: null, action: `money.${kind}_created`, detail: { id: savedId, ...entry } });
      return jsonResponse({ status: "ok", entry: await getMoneyEntry(env.DB, kind, savedId) });
    }
    if (body.action === "setPaymentAccount") {
      const p = await getOrderPaymentById(env.DB, Number(body.paymentId));
      if (!p || p.voidedAt) return jsonResponse({ status: "error", message: "That payment wasn't found." }, 404);
      if (p.fromStripe) return bad("Stripe payments always land in the Stripe balance.");
      const acct = await activeAccount(body.accountId);
      if (!acct) return bad("Choose an active account.");
      const auditErr = await auditStrict({ orgId: null, orderId: p.orderId, action: "payment.account_changed", detail: { paymentId: p.id, from: p.accountId, to: acct.id } });
      if (auditErr) return auditErr;
      await setPaymentAccount(env.DB, p.id, acct.id);
      const updated = await getOrderById(env.DB, p.orderId);
      return jsonResponse({ status: "ok", payments: updated ? paymentsFor_(updated.payments) : [] });
    }
  }

  // ---- Expenses (migrations/0012) — Schedule C Part II + Form 4562 facts --------
  const EXPENSE_ACTIONS = ["listExpenseCategories", "saveExpenseCategory", "deleteExpenseCategory",
    "listExpenses", "saveExpense", "deleteExpense", "getExpenseReport", "previewExpenseImport", "importExpenses",
    "listRecurringExpenses", "saveRecurringExpense", "stopRecurringExpense", "deleteRecurringExpense",
    "listRecurringExpenses", "saveRecurringExpense", "stopRecurringExpense", "deleteRecurringExpense"];
  if (EXPENSE_ACTIONS.includes(body.action)) {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const vbad = await checkVendors_(); if (vbad) return vbad; }
    { const locked = await periodGuard(body); if (locked) return locked; }
    const bad = (message) => jsonResponse({ status: "error", message }, 400);
    const ymd = (v) => isRealDay(String(v || ""));
    const pct = (v, lo) => Number.isInteger(Number(v)) && Number(v) >= lo && Number(v) <= 100;
    const meta = { scheduleCLines: SCHEDULE_C_LINES, deductionTypes: DEDUCTION_TYPES, depreciationMethods: DEPRECIATION_METHODS, frequencies: RECURRING_FREQUENCIES };
    const today = await localToday(env);
    // Recurring expenses that came due are recorded before anything is listed (the daily run does it too) — so a rule
    // due today shows up after 6 AM, and a missed daily run is made up.
    const recordDue_ = async (opts = {}) => {
      const res = await recordDueRecurringExpenses(env.DB, today, opts);
      auditEach_(res.recorded.map(x => ({ orgId: null, orderId: null, action: "expense.created",
        detail: { id: x.id, recurringId: x.ruleId, date: x.date, amount: x.amount, description: x.description } })));
      return res;
    };

    if (body.action === "listExpenseCategories") {
      return jsonResponse({ status: "ok", categories: await listExpenseCategories(env.DB), ...meta });
    }
    if (body.action === "saveExpenseCategory") {
      const c = body.category || {};
      const id = c.id ? Number(c.id) : 0;
      const name = String(c.name || "").trim().slice(0, 80);
      if (!name) return bad("Enter the category's name.");
      if (!DEDUCTION_TYPES.includes(c.deductionType)) return bad("The deduction type must be Depreciation, Deductible or None.");
      const line = String(c.scheduleCLine || "");
      if (line && !SCHEDULE_C_LINES[line]) return bad("Pick a Schedule C line from the list.");
      const deductiblePct = c.deductionType === "none" ? 0 : (c.deductiblePct === undefined || c.deductiblePct === "" ? 100 : Number(c.deductiblePct));
      if (!pct(deductiblePct, 0)) return bad("The deductible % must be a whole number from 0 to 100.");
      const clash = await findExpenseCategoryByName(env.DB, name);
      if (clash && clash !== id) return bad(`A category named "${name}" already exists.`);
      const before = id ? await getExpenseCategory(env.DB, id) : null;
      if (id && !before) return jsonResponse({ status: "error", message: "That category wasn't found." }, 404);
      const fields = { name, deductionType: c.deductionType, scheduleCLine: c.deductionType === "depreciation" ? (line || "13") : line, deductiblePct,
        useTaxable: c.useTaxable === true || c.useTaxable === 1 || c.useTaxable === "1",
        // Purchases that last (migrations/0092): kept out of Home's operating profit. Depreciation always is.
        capital: c.deductionType === "depreciation" || c.capital === true || c.capital === 1 || c.capital === "1",
        // A shared home cost (migrations/0123): left out of the Shop rate's running costs; only its home office share
        // counts. Only when the form sends it (else it stays as it is).
        ...(c.sharedHome === undefined ? {} : { sharedHome: c.sharedHome === true || c.sharedHome === 1 || c.sharedHome === "1" }) };
      if (id) {
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: "expense_category.updated", detail: { id, from: before, to: fields } });
        if (auditErr) return auditErr;
      }
      const savedId = await saveExpenseCategory(env.DB, id, fields);
      if (!id) audit({ orgId: null, orderId: null, action: "expense_category.created", detail: { id: savedId, ...fields } });
      return jsonResponse({ status: "ok", id: savedId, categories: await listExpenseCategories(env.DB) });
    }
    if (body.action === "deleteExpenseCategory") {
      const id = Number(body.categoryId);
      const cat = id ? await getExpenseCategory(env.DB, id) : null;
      if (!cat) return jsonResponse({ status: "error", message: "That category wasn't found." }, 404);
      if (cat.systemKey) return bad(`"${cat.name}" is built in (Home shows it as sales tax paid to the state) — it can be renamed but not deleted.`);
      if (cat.expenseCount > 0) return bad(`"${cat.name}" is used by ${cat.expenseCount} expense${cat.expenseCount === 1 ? "" : "s"} — move them to another category first.`);
      if (cat.recurringCount > 0) return bad(`"${cat.name}" is used by ${cat.recurringCount} recurring expense${cat.recurringCount === 1 ? "" : "s"} — change ${cat.recurringCount === 1 ? "its" : "their"} category first.`);
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "expense_category.deleted", detail: cat });
      if (auditErr) return auditErr;
      if (!(await deleteExpenseCategory(env.DB, id))) return bad("That category is in use.");
      return jsonResponse({ status: "ok", categories: await listExpenseCategories(env.DB) });
    }
    if (body.action === "listExpenses" || body.action === "getExpenseReport") {
      const from = String(body.dateFrom || ""), to = String(body.dateTo || "");
      if (!ymd(from) || !ymd(to)) return bad("The dates must be like 2026-12-31.");
      if (body.action === "listExpenses") { try { await recordDue_({ keep: 10 }); } catch (e) { console.error("Recording recurring expenses failed (listing anyway):", e); } }
      const [expenses, summary, recurring] = await Promise.all([listExpenses(env.DB, from, to), getExpenseSummary(env.DB, from, to),
        body.action === "listExpenses" ? listRecurringExpenses(env.DB).catch(() => []) : Promise.resolve(undefined)]);
      return jsonResponse({ status: "ok", dateFrom: from, dateTo: to, expenses, summary, ...(recurring ? { recurring } : {}), ...meta });
    }
    if (body.action === "saveExpense") {
      const x = body.expense || {};
      const id = x.id ? Number(x.id) : 0;
      const today = await latestToday_();
      if (!ymd(x.date)) return bad("Enter a date like 2026-12-31.");
      if (x.date > today) return bad("The date can't be in the future.");
      const description = String(x.description || "").trim().slice(0, 300);
      if (!description) return bad("Enter a description.");
      const amount = Number(x.amount);   // as typed — always positive; a refund is stored negative
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return bad("Enter an amount more than 0.");
      const isRefund = x.refund === true;
      let refundOfId = null;
      if (x.refundOfId) {
        if (!isRefund) return bad("Only a refund can be linked to the purchase it refunds.");
        const orig = await getExpense(env.DB, Number(x.refundOfId));
        if (!orig || orig.deletedAt || orig.isRefund) return bad("The purchase this refunds wasn't found.");
        const already = await getRefundedCents(env.DB, orig.id, id);
        if (already + Math.round(amount * 100) > Math.round(orig.amount * 100)) return bad(`That purchase was $${orig.amount.toFixed(2)}${already ? ` and $${(already / 100).toFixed(2)} is already refunded` : ""} — this refund is more than what's left.`);
        refundOfId = orig.id;
      }
      const cat = await getExpenseCategory(env.DB, Number(x.categoryId));
      if (!cat) return bad("Choose a category.");
      const businessUsePct = x.businessUsePct === undefined || x.businessUsePct === "" ? 100 : Number(x.businessUsePct);
      if (!pct(businessUsePct, 1)) return bad("The business-use % must be a whole number from 1 to 100.");
      const receiptKey = String(x.receiptKey || "");
      if (receiptKey && !/^receipts\/\d{4}\/[a-z0-9]{32}\.(jpg|png|webp|pdf)$/.test(receiptKey)) return bad("That receipt isn't valid.");
      let placedInService = null, depMethod = null;
      if (cat.deductionType === "depreciation") {
        placedInService = x.placedInService ? String(x.placedInService) : x.date;
        if (!ymd(placedInService)) return bad("The placed-in-service date must be a date like 2026-12-31.");
        depMethod = x.depMethod || "ask_cpa";
        if (!DEPRECIATION_METHODS[depMethod]) return bad("Pick a depreciation method from the list.");
      } else if (x.depMethod || x.placedInService) {
        return bad("The placed-in-service date and method only apply to Depreciation categories.");
      }
      const paidPersonally = x.paidPersonally === true;
      let accountId = null;
      if (!paidPersonally) {
        const acct = x.accountId ? await getAccount(env.DB, x.accountId) : null;
        if (!acct || !acct.active) return bad("Choose which account paid it (or Personal funds).");
        accountId = acct.id;
      }
      const fields = { date: x.date, description, categoryId: cat.id, amount: isRefund ? -amount : amount, refundOfId, vendor: String(x.vendor || "").trim().slice(0, 120), accountId, paidPersonally,
        businessUsePct, receiptKey, receiptName: receiptKey ? String(x.receiptName || "").slice(0, 200) : "", placedInService, depMethod,
        vendorChargedTax: x.vendorChargedTax !== false };
      const before = id ? await getExpense(env.DB, id) : null;
      if (id && (!before || before.deletedAt)) return jsonResponse({ status: "error", message: "That expense wasn't found." }, 404);
      if (id) {
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: "expense.updated", detail: { id, from: before, to: fields } });
        if (auditErr) return auditErr;
      }
      const savedId = await saveExpense(env.DB, id, fields);
      if (!id) audit({ orgId: null, orderId: null, action: "expense.created", detail: { id: savedId, ...fields, category: cat.name } });
      return jsonResponse({ status: "ok", expense: await getExpense(env.DB, savedId) });
    }
    // ---- CSV import: preview (duplicates + suggested categories), then create ----
    if (body.action === "previewExpenseImport" || body.action === "importExpenses") {
      const raw = Array.isArray(body.rows) ? body.rows : [];
      if (!raw.length || raw.length > 500) return bad("There's nothing to import (or more than 500 rows).");
      const today = await latestToday_();
      const rows = [];
      for (const [i, r] of raw.entries()) {
        const amount = Math.round(Number(r.amount) * 100) / 100;
        if (!ymd(r.date) || r.date > today) return bad(`Row ${i + 1}: the date must be like 2026-12-31 and not in the future.`);
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return bad(`Row ${i + 1}: enter an amount more than 0.`);
        rows.push({ date: r.date, description: String(r.description || "").trim().slice(0, 300), vendor: String(r.vendor || "").trim().slice(0, 120),
          amount, amountCents: Math.round(amount * 100), categoryId: Number(r.categoryId) || 0 });
      }
      // A file's vendor column (migrations/0084): a vendor on the list gets the list's spelling; any other name is
      // left blank — the preview says which, so it can be added with Manage… and the file imported again.
      const vendorNote = [];
      for (const r of rows) {
        if (!r.vendor) continue;
        try { r.vendor = await vendorName_(r.vendor); }
        catch (e) { if (!e || !e.userFacing) throw e; vendorNote.push(r.vendor); r.vendorNotListed = r.vendor; r.vendor = ""; }
      }
      if (body.action === "previewExpenseImport") {
        const prev = await previewExpenseRows(env.DB, rows);
        return jsonResponse({ status: "ok", rows: prev.map((x, i) => ({ ...x, vendor: rows[i].vendor, vendorNotListed: rows[i].vendorNotListed || "" })) });
      }
      const paidPersonally = body.paidPersonally === true;
      let accountId = null;
      if (!paidPersonally) {
        const acct = body.accountId ? await getAccount(env.DB, body.accountId) : null;
        if (!acct || !acct.active) return bad("Choose which account paid them (or Personal funds).");
        accountId = acct.id;
        if (body.mapping && typeof body.mapping === "object") await saveCsvMapping(env.DB, acct.id, body.mapping);
      }
      const cats = new Map((await listExpenseCategories(env.DB)).map(c => [c.id, c]));
      for (const [i, r] of rows.entries()) {
        if (!r.description) return bad(`Row ${i + 1}: enter a description.`);
        if (!cats.has(r.categoryId)) return bad(`Row ${i + 1}: choose a category.`);
      }
      // One batch for the whole file (db.js insertExpenses): all the rows go in or none do, so a failure part-way
      // can't leave half a file behind to be duplicated when it's imported again.
      let ids;
      try {
        ids = await insertExpenses(env.DB, rows.map(r => {
          const cat = cats.get(r.categoryId);
          return { date: r.date, description: r.description, categoryId: cat.id, amount: r.amount, vendor: r.vendor,
            businessUsePct: 100, receiptKey: "", receiptName: "", placedInService: cat.deductionType === "depreciation" ? r.date : null,
            depMethod: cat.deductionType === "depreciation" ? "ask_cpa" : null, vendorChargedTax: true, accountId, paidPersonally };
        }));
      } catch (e) {
        console.error("Expense import failed:", e);
        return jsonResponse({ status: "error", message: "The import failed, so none of its rows were saved. Try again." }, 500);
      }
      audit({ orgId: null, orderId: null, action: "expense.imported", detail: { count: ids.length, total: Math.round(rows.reduce((a, r) => a + r.amountCents, 0)) / 100,
        paidFrom: paidPersonally ? "personal" : accountId, ids: ids.slice(0, 100) } });
      return jsonResponse({ status: "ok", imported: ids.length });
    }
    if (body.action === "deleteExpense") {
      const id = Number(body.expenseId);
      const x = id ? await getExpense(env.DB, id) : null;
      if (!x || x.deletedAt) return jsonResponse({ status: "error", message: "That expense wasn't found." }, 404);
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "expense.deleted", detail: x });
      if (auditErr) return auditErr;
      await deleteExpense(env.DB, id);
      return jsonResponse({ status: "ok" });
    }

    // ---- Recurring expenses (migrations/0085) — recorded automatically on each date they come due ----
    if (body.action === "listRecurringExpenses") {
      return jsonResponse({ status: "ok", recurring: await listRecurringExpenses(env.DB), frequencies: RECURRING_FREQUENCIES });
    }
    if (body.action === "saveRecurringExpense") {
      const x = body.recurring || {};
      const id = x.id ? Number(x.id) : 0;
      const before = id ? await getRecurringExpense(env.DB, id) : null;
      if (id && (!before || before.deletedAt)) return jsonResponse({ status: "error", message: "That recurring expense wasn't found." }, 404);
      const description = String(x.description || "").trim().slice(0, 300);
      if (!description) return bad("Enter a description.");
      const amount = Math.round(Number(x.amount) * 100) / 100;
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return bad("Enter an amount more than 0.");
      if (x.refund) return bad("A refund can't repeat — record it as a single expense.");
      if (!RECURRING_FREQUENCIES[x.frequency]) return bad("Choose how often it repeats.");
      if (!ymd(x.startDate)) return bad("The first date must be a date like 2026-12-31.");
      const yearAhead = new Date(Date.parse(today + "T12:00:00Z") + 366 * 86400000).toISOString().slice(0, 10);
      if (x.startDate > yearAhead) return bad("The first date can be at most a year from today.");
      const endDate = x.endDate ? String(x.endDate) : "";
      if (endDate && !ymd(endDate)) return bad("The end date must be a date like 2026-12-31.");
      if (endDate && endDate < x.startDate) return bad("The end date can't be before the first date.");
      if (before && before.lastRecorded && x.startDate !== before.startDate) {
        return bad("The first date can't change once an expense has been recorded from it — stop this one and add a new one instead.");
      }
      const cat = await getExpenseCategory(env.DB, Number(x.categoryId));
      if (!cat) return bad("Choose a category.");
      if (cat.deductionType === "depreciation") return bad("Capital equipment (a Depreciation category) can't repeat — record each purchase on its own.");
      const businessUsePct = x.businessUsePct === undefined || x.businessUsePct === "" ? 100 : Number(x.businessUsePct);
      if (!pct(businessUsePct, 1)) return bad("The business-use % must be a whole number from 1 to 100.");
      const paidPersonally = x.paidPersonally === true;
      let accountId = null;
      if (!paidPersonally) {
        const acct = x.accountId ? await getAccount(env.DB, x.accountId) : null;
        if (!acct || !acct.active) return bad("Choose which account pays it (or Personal funds).");
        accountId = acct.id;
      }
      const fields = { description, categoryId: cat.id, amount, vendor: String(x.vendor || "").trim().slice(0, 120), accountId, paidPersonally,
        businessUsePct, vendorChargedTax: x.vendorChargedTax !== false, frequency: x.frequency, startDate: x.startDate, endDate };
      // What saving would record straight away (a first date in the past) mustn't land in a closed month.
      const nextIndex = before ? recurringIndexAfter(fields, before.lastRecorded) : 0;
      const due = recurringDueDates({ ...fields, nextIndex }, today);
      for (const m of [...new Set(due.map(d => d.slice(0, 7)))]) {
        if (await isMonthClosed(env.DB, m)) {
          const label = new Date(m + "-15T12:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
          return jsonResponse({ status: "error", message: `${label} is closed (already filed), and this would record an expense in it — pick a later first date, or reopen ${label} under Periods & Export.` }, 409);
        }
      }
      if (id) {
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: "recurring_expense.updated", detail: { id, from: before, to: fields } });
        if (auditErr) return auditErr;
      }
      const savedId = await saveRecurringExpense(env.DB, id, fields);
      if (!id) audit({ orgId: null, orderId: null, action: "recurring_expense.created", detail: { id: savedId, ...fields, category: cat.name } });
      const res = await recordDue_({ ids: [savedId] });
      const rule = await getRecurringExpense(env.DB, savedId);
      return jsonResponse({ status: "ok", recurring: rule, recorded: res.recorded, skipped: res.skipped, nextDate: rule ? rule.nextDate : "" });
    }
    if (body.action === "stopRecurringExpense" || body.action === "deleteRecurringExpense") {
      const id = Number(body.id);
      const rule = id ? await getRecurringExpense(env.DB, id) : null;
      if (!rule || rule.deletedAt) return jsonResponse({ status: "error", message: "That recurring expense wasn't found." }, 404);
      const stop = body.action === "stopRecurringExpense";
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: stop ? "recurring_expense.stopped" : "recurring_expense.deleted",
        detail: stop ? { id, description: rule.description, endDate: today, previousEndDate: rule.endDate || null } : rule });
      if (auditErr) return auditErr;
      if (stop) await stopRecurringExpense(env.DB, id, today); else await deleteRecurringExpense(env.DB, id);
      return jsonResponse({ status: "ok", recurring: await listRecurringExpenses(env.DB) });
    }
  }

  // ---- getPendingCommunications — what the next 6 AM roll-up will contain ----
  // New orders and queued owner notices since the last roll-up email (the
  // same queries /api/daily-digest uses), for the admin Communications page.
  if (body.action === "getPendingCommunications") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const state = await getDigestState(env.DB);
    // Run delivery check first so newly-delivered and picked-up notices are included below (pickups are 'picked_up'
    // notices, so they're shown, and later emailed, once — not also from this run's list).
    const deliveries = await checkShippedDeliveries(env, { keep: 20 }).catch(() => ({ inTransit: [], delivered: [], pickedUp: [], awaitingPickup: [] }));
    const [{ orders, more }, notices, orgs, security, issues, awaitingBlanks] = await Promise.all([
      getOrdersForDigest(env.DB, state), getUnsentOwnerNotices(env.DB), getAllOrgs(env.DB), getFailedAdminLogins(env.DB),
      getSystemIssues(env.DB).catch(() => null), getOrdersAwaitingBlanks(env.DB).catch(() => []),
    ]);
    // What the shop spends (recurring expenses, blank prices) only for a role with Expenses Read. The email itself goes to the owner.
    const seesExpenses = can_("finance.expenses", "read");
    const priceReminder = seesExpenses ? await getBlankPriceReminder(env.DB).catch(() => null) : null;
    const names = Object.fromEntries(orgs.map(o => [o.orgId, o.name]));
    // Recorded on a business day since the last one listed, up to yesterday: each is listed once, the morning after (db.js).
    const recurring = seesExpenses ? await getRecurringExpensesForDigest(env, state && state.recurringThrough).catch(() => ({ list: [] })) : { list: [] };
    // Order money only for a role with orders.payments Read: no totals or rush fees, and no amounts in what the payment,
    // refund, dispute and gift card notices and the problems say ("Stripe payment $20.00").
    const seesMoney = can_("orders.payments", "read");
    const noAmounts_ = (t) => String(t || "").replace(/was only \$\d[\d,]*(\.\d+)?/g, "was less").replace(/(:|\s—)?\s*[−-]?\$\d[\d,]*(\.\d+)?/g, "");
    const noticeFor_ = (x) => seesMoney || !["payment", "refund", "dispute", "gift_card"].includes(x.kind) ? x : { ...x, summary: noAmounts_(x.summary), detail: noAmounts_(x.detail) };
    const issuesFor_ = (issues || []).map(x => seesMoney ? x : { ...x, samples: (x.samples || []).map(noAmounts_) });
    return jsonResponse({ status: "ok", ownerEmail: await getOwnerEmailSettings(env.DB), lastSentAt: (state && state.sentAt) || "", firstRun: !state, security, issues: issuesFor_, moreOrders: more || 0,
      lastRun: await getDigestRun(env.DB).catch(() => null),
      priceReminder: priceReminder && { ...priceReminder, products: priceReminder.products.map(p => ({ ...p, orgName: names[p.orgId] || p.orgId })),
        blanks: priceReminder.blanks.map(b => ({ ...b, products: b.products.map(p => ({ ...p, orgName: names[p.orgId] || p.orgId })) })) },
      awaitingBlanks: (awaitingBlanks || []).map(o => ({ ...o, orgName: names[o.orgId] || o.orgId })),
      orders: orders.map(o => ({ orderId: o.orderId, orgId: o.orgId, orgName: names[o.orgId] || o.orgId, placedAt: o.placedAt,
        customerName: o.customerName, contact: o.contact, paymentMethod: o.paymentMethod, paid: !!o.paid, ...(seesMoney ? { total: o.total, rushFee: o.rushFee || 0 } : {}),
        rushRequested: !!o.rushRequested, rushFeePending: !!o.rushFeePending, dueDate: o.dueDate || "", rushPayBy: o.rushPayBy || "",
        items: (o.items || []).map(it => ({ name: it.name, size: it.size || "", qty: it.qty, personalized: !!it.personalized,
          persName: it.persName || "", cancelled: !!it.cancelDate })) })),
      notices: notices.map(x => ({ ...noticeFor_(x), ownerKey: ownerNoticeKey(x), orgName: names[x.orgId] || x.orgId })),
      deliveriesLeft: !!deliveries.more,   // more to look up than one request may: Refresh carries on
      inTransit: (deliveries.inTransit || []).map(x => ({ ...x, orgName: names[x.orgId] || x.orgId })),
      awaitingPickup: (deliveries.awaitingPickup || []).map(x => ({ ...x, orgName: names[x.orgId] || x.orgId })),
      // Machine maintenance that's due (migrations/0071) — the roll-up lists it.
      maintenanceDue: (await getFeatures(env.DB).catch(() => ({ production: true }))).production
        ? (await listMaintenanceTasks(env.DB).catch(() => [])).filter(t => t.status === "due") : [],
      // Rush orders whose fee is still to follow (migrations/0082).
      rushToSet: (await getRushFeesToSet(env.DB).catch(() => [])).map(x => ({ ...x, orgName: names[x.orgId] || x.orgId })),
      // Recurring expenses recorded since the last roll-up (migrations/0085) — the roll-up lists them.
      recurringRecorded: recurring.list });
  }

  // ---- updateOwnerEmailSettings — which emails reach the owner, and when (Communications page) ----
  // The daily roll-up on or off, whether a quiet morning sends "nothing new", whether a recurring expense alone sends one,
  // and for each kind of news: email it right away, and/or list it in the roll-up. Checked before anything is saved
  // (a refusal saves nothing) and audited with what changed.
  if (body.action === "updateOwnerEmailSettings") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const before = await getOwnerEmailSettings(env.DB);
    let after;
    if (typeof env.DB.forgetSettings === "function") env.DB.forgetSettings();
    try { after = await setOwnerEmailSettings(env.DB, body.settings); }
    catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
    const detail = {};
    for (const k of ["rollUp", "sendQuiet", "expenseAlone"]) if (after[k] !== before[k]) detail[k] = { from: before[k], to: after[k] };
    for (const g of ["live", "inRollUp"]) for (const k of Object.keys(after[g])) if (after[g][k] !== before[g][k]) detail[g + "." + k] = { from: before[g][k], to: after[g][k] };
    audit({ orgId: null, orderId: null, action: "settings.owner_email_set", detail });
    return jsonResponse({ status: "ok", ownerEmail: after });
  }

  // ---- clearSystemIssues — empty the list of problems waiting for the roll-up (Communications page) ----
  // The roll-up clears the problems it reports; with no email set up it reports none, so they'd stay. Clears
  // what the page showed and anything recorded since (all of them). Audited first: no record, nothing cleared.
  if (body.action === "clearSystemIssues") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const issues = (await getSystemIssues(env.DB).catch(() => null)) || [];
    const auditErr = await auditStrict({ orgId: null, orderId: null, action: "system_issues.cleared",
      detail: { problems: issues.map(x => ({ kind: x.kind, count: x.count })) } });
    if (auditErr) return auditErr;
    await clearSystemIssues(env.DB);
    return jsonResponse({ status: "ok", cleared: issues.reduce((t, x) => t + (Number(x.count) || 0), 0) });
  }

  // ---- sendTestEmail — one test message, and what the email provider said (Communications page) ----
  // For finding out why email isn't arriving: the answer names the provider, the From address, the
  // provider's own status and message, and what to do about the usual mistakes. Never a secret.
  if (body.action === "sendTestEmail") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const rl = await rateLimited(env, "email_test", request, 10);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    const to = String(body.to || "").trim().slice(0, 254);
    const report = await sendTestEmail(env, to);
    audit({ orgId: null, orderId: null, action: "email.test_sent", detail: { to, provider: report.provider, ok: report.ok, httpStatus: report.httpStatus } });
    return jsonResponse({ status: "ok", report });
  }

  // ---- checkDeliveries — run the roll-up's delivery check now (Communications page) ----
  // Same check as the 6 AM run: delivered orders are marked delivered and queued for the
  // next roll-up email (and shown on the Communications page).
  if (body.action === "checkDeliveries") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const rl = await rateLimited(env, "check_deliveries", request, 6);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    if (!env.SHIPPO_API_KEY) return jsonResponse({ status: "error", message: "Shippo isn't configured (SHIPPO_API_KEY)." }, 500);
    const r = await checkShippedDeliveries(env);
    audit({ orgId: null, orderId: null, action: "order.delivery_check_run", detail: { checked: r.checked, delivered: r.delivered.map(x => x.orderId),
      shipped: (r.pickedUp || []).map(x => x.orderId), errors: r.errors } });
    return jsonResponse({ status: "ok", ...r });
  }

  // ---- checkBlankShipments — poll the vendor (blank) shipments now (Communications page) ----
  // Same check as the 6 AM run: stores each shipment's latest carrier status + scan history, and a
  // delivered one queues an owner notice. Never auto-marks the blanks received.
  if (body.action === "checkBlankShipments") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const rl = await rateLimited(env, "check_deliveries", request, 6);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    if (!env.SHIPPO_API_KEY) return jsonResponse({ status: "error", message: "Shippo isn't configured (SHIPPO_API_KEY)." }, 500);
    const r = await checkBlankShipments(env);
    audit({ orgId: null, orderId: null, action: "blank.shipment_check_run",
      detail: { checked: r.checked, delivered: r.delivered.map(x => x.shipmentId), errors: r.errors } });
    return jsonResponse({ status: "ok", ...r });
  }

  // ---- setOrderCompleted — close out (or reopen) delivered, paid-in-full orders ----
  // Server re-checks every rule (delivered, paid, not voided, an active item) — the
  // browser's view of an order can be stale.
  if (body.action === "setOrderCompleted") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const ids = Array.isArray(body.orderIds) ? body.orderIds : (body.orderId ? [body.orderId] : []);
    if (!ids.length) return jsonResponse({ status: "error", message: "Pick at least one order." }, 400);
    if (ids.length > BULK_ORDERS_MAX) return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${BULK_ORDERS_MAX}.` }, 400);
    if (!ids.every((id) => typeof id === "string" && ORDER_ID_RE.test(id))) return jsonResponse({ status: "error", message: "One of those isn't an order number." }, 400);
    const completed = body.completed !== false;
    const when = completed ? actionTime(body) : null;
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    const r = await setOrdersCompleted(env.DB, ids, completed, when ? when.at : null);
    auditEach_(r.updated.map(u => ({ orgId: u.orgId, orderId: u.orderId, action: completed ? "order.completed" : "order.reopened", detail: null })));
    return jsonResponse({ status: "ok", updated: r.updated.length, skipped: r.skipped });
  }

  // ---- getAccountantExport — raw rows for the year-end / monthly CSVs ----------
  if (body.action === "getAccountantExport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const dateFrom = String(body.dateFrom || "").trim(), dateTo = String(body.dateTo || "").trim();
    if (!isRealDay(dateFrom) || !isRealDay(dateTo)) {
      return jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400);
    }
    const { fromIso, toIso } = await businessRange_(env.DB, dateFrom, dateTo);
    const data = await getAccountantExport(env.DB, fromIso, toIso);
    audit({ orgId: null, orderId: null, action: "report.accountant_export", detail: { dateFrom, dateTo } });
    return jsonResponse({ status: "ok", dateFrom, dateTo, ...data });
  }

  // ---- getTaxPacketExtras — the lists only the printable tax packet needs (db.js getTaxPacketExtras) ----
  if (body.action === "getTaxPacketExtras") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const dateFrom = String(body.dateFrom || "").trim(), dateTo = String(body.dateTo || "").trim();
    if (!isRealDay(dateFrom) || !isRealDay(dateTo)) {
      return jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400);
    }
    const { fromIso, toIso } = await businessRange_(env.DB, dateFrom, dateTo);
    const data = await getTaxPacketExtras(env.DB, fromIso, toIso);
    audit({ orgId: null, orderId: null, action: "report.tax_packet", detail: { dateFrom, dateTo } });
    return jsonResponse({ status: "ok", dateFrom, dateTo, ...data });
  }

  // ---- getSalesTaxReport — tax collected by month / exempt / ship-to state ----
  if (body.action === "getSalesTaxReport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const dateFrom = String(body.dateFrom || "").trim();
    const dateTo   = String(body.dateTo   || "").trim();
    if (!isRealDay(dateFrom) || !isRealDay(dateTo)) {
      return jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400);
    }
    const { fromIso, toIso } = await businessRange_(env.DB, dateFrom, dateTo);
    const [rows, salesTax, refunds, taxReturn] = await Promise.all([
      getSalesTaxReport(env.DB, fromIso, toIso),
      getSalesTaxSettings(env.DB),
      getSalesTaxRefunds(env.DB, fromIso, toIso),
      getSalesTaxReturn(env.DB, fromIso, toIso),
    ]);
    const sum = (k) => Math.round(rows.reduce((a, r) => a + r[k] * 100, 0)) / 100;
    const totals = {
      orders: rows.reduce((a, r) => a + r.orders, 0),
      grossSales: sum("grossSales"), taxCollected: sum("taxCollected"), netSales: sum("netSales"), shipping: sum("shipping"), rushFees: sum("rushFees"),
      exemptSales: Math.round(rows.filter(r => r.exempt).reduce((a, r) => a + r.netSales * 100, 0)) / 100,
      refunded: Math.round(refunds.reduce((a, r) => a + r.refunded * 100, 0)) / 100,
      taxRefunded: Math.round(refunds.reduce((a, r) => a + r.taxRefunded * 100, 0)) / 100,
      // What of the money given back had been counted as sales, less its tax: not a cancelled line's, which is in no total here.
      returned: Math.round(refunds.reduce((a, r) => a + r.returned * 100, 0)) / 100,
    };
    // Tax owed for the period: collected on sales, less tax returned with
    // refunds, plus use tax on untaxed purchases.
    totals.useTax = taxReturn.total.useTax;
    totals.netTaxDue = Math.round((totals.taxCollected - totals.taxRefunded + totals.useTax) * 100) / 100;
    return jsonResponse({ status: "ok", rows, refunds, totals, taxReturn, dateFrom, dateTo,
      ratePercent: salesTax.rateBps / 100, jurisdiction: salesTax.jurisdiction, taxMode: salesTax.taxMode, states: salesTaxStatesView_(salesTax) });
  }

  // ---- Fundraising (migrations/0110) — a shop's fundraiser, the report, payouts to the group ----
  // A fundraiser is inside the shop's prices: customers pay the same, and each order line keeps what it raised when it
  // was priced (order_items.fundraiserCents), so changing the setting changes new orders only.
  // A database without 0110: the writers would fail on the missing columns. Say so plainly instead of a 500.
  const fundraisingNotReady_ = () => jsonResponse({ status: "error", message: "Fundraising isn't ready yet: the database is still being updated. Try again in a minute." }, 503);
  const fundraisingReady_ = async (run) => {
    try { return await run(); }
    catch (e) {
      if (!/no such column: (\w+\.)?(fundraiserJson|fundraiserCents|fundraiserOrgId)/i.test(String(e && e.message))) throw e;
      return fundraisingNotReady_();
    }
  };
  const fundraisingYmd_ = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !isNaN(Date.parse(v + "T00:00:00Z")) &&
    new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
  // The shop a request names (`org`): { org } (null when it names none and needn't), or { error } — the reply.
  const fundraisingOrg_ = async (raw, required) => {
    if (raw === undefined || raw === null || raw === "") return required ? { error: jsonResponse({ status: "error", message: "Choose a shop." }, 400) } : { org: null };
    if (typeof raw !== "string" || raw.length > 100) return { error: jsonResponse({ status: "error", message: "That shop isn't valid." }, 400) };
    const org = await getOrgById(env.DB, raw);
    return org ? { org } : { error: jsonResponse({ status: "error", message: "That shop wasn't found." }, 404) };
  };

  // ---- getFundraisingReport — per shop and per order: sales, raised, paid out, still owed ----
  // Sales money, gated like the Revenue report (its function at Read, no costs.view): what a shop sold and raised is
  // what its customers paid, not what anything cost.
  if (body.action === "getFundraisingReport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const dateFrom = String(body.dateFrom || "").trim(), dateTo = String(body.dateTo || "").trim();
    if (!fundraisingYmd_(dateFrom) || !fundraisingYmd_(dateTo)) return jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400);
    if (dateFrom > dateTo) return jsonResponse({ status: "error", message: "The start date is after the end date." }, 400);
    const { org, error } = await fundraisingOrg_(body.org, false);
    if (error) return error;
    return fundraisingReady_(async () => {
      const saleDate = await getSaleDateBasis(env.DB);   // orders sold in the range, dated as the Revenue report dates them
      const rep = await getFundraisingReport(env.DB, { dateFrom, dateTo, orgId: org ? org.orgId : undefined, basis: saleDate });
      if (rep && rep.error) return jsonResponse({ status: "error", message: rep.error }, 400);
      // Owed is raised less paid out over ALL time up to dateTo, not just the range: a payout in March settles what
      // February raised. The answer says as of when.
      return jsonResponse({ status: "ok", dateFrom, dateTo, orgId: org ? org.orgId : null, saleDate, shops: rep.shops, orders: rep.orders, totals: rep.totals, owedAsOf: dateTo });
    });
  }

  // ---- listFundraiserPayouts — what was paid out to shops' groups (optionally one shop, a date range) ----
  if (body.action === "listFundraiserPayouts") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const dateFrom = String(body.dateFrom || "").trim(), dateTo = String(body.dateTo || "").trim();
    if ((dateFrom && !fundraisingYmd_(dateFrom)) || (dateTo && !fundraisingYmd_(dateTo))) return jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400);
    const { org, error } = await fundraisingOrg_(body.org, false);
    if (error) return error;
    return fundraisingReady_(async () => {
      const got = await listFundraiserPayouts(env.DB, { orgId: org ? org.orgId : undefined, dateFrom: dateFrom || undefined, dateTo: dateTo || undefined });
      return jsonResponse({ status: "ok", payouts: Array.isArray(got) ? got : (got && got.payouts) || [] });
    });
  }

  // ---- getUnpaidPoReport — every Net 30 order still owed, by how late it is (migrations/0121) ----
  // db.js getUnpaidPoReport works out each order's due date (Global settings → Net 30 terms) and what is still owed (the
  // order's own owed / received figures), as of `asOf` (default: the business's today). Optional `org` / `orgId` and
  // `customerId` narrow it. Money comes back in cents, as db.js gives it. `net30On`: whether Net 30 is ticked in Global
  // settings, so the page can say why the report is empty.
  if (body.action === "getUnpaidPoReport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const asOf = body.asOf == null || body.asOf === "" ? await localToday(env) : String(body.asOf).trim();
    if (!fundraisingYmd_(asOf)) return jsonResponse({ status: "error", message: "Enter a date like 2026-12-31." }, 400);
    const { org, error } = await fundraisingOrg_(body.orgId != null && body.orgId !== "" ? body.orgId : body.org, false);
    if (error) return error;
    let customerId;
    if (body.customerId != null && body.customerId !== "") {
      customerId = customerIdOf_(body.customerId);
      if (!customerId) return jsonResponse({ status: "error", message: "That customer isn't valid. Pick one from the list." }, 400);
    }
    // Due dates are days on the business's calendar: its time zone, resolved now (not whatever a request before left).
    const tz = await resolveTimeZone(env);
    const got = await termsCall_(() => getUnpaidPoReport(env.DB, { asOf, tz, ...(org ? { orgId: org.orgId } : {}), ...(customerId ? { customerId } : {}) }));
    if (got.reply) return got.reply;
    let net30On = false;
    try { net30On = ((await getGlobalSettings(env.DB)) || {}).enabledPayments?.net30 === true; } catch (_) { net30On = false; }
    return jsonResponse({ status: "ok", ...got.value, asOf: got.value.asOf || asOf, orgId: org ? org.orgId : null, customerId: customerId || null, net30On });
  }

  // ---- Phase 8 reports: Sales by…, Profit per job, an order's profit, Gift card liability, QuickBooks export ----
  // db.js takes the days as YYYY-MM-DD and makes them business days itself (businessRange_: the first moment of dateFrom
  // to the last of dateTo on the business's clock). Money comes back in cents. Costs and profit are never answered to a
  // caller without costs.view.
  const P8_SALES_BY_ = ["customer", "product", "shop", "decoration"];
  const P8_PROFIT_SORTS_ = ["margin", "profit", "revenue", "date"];
  const P8_QB_FORMATS_ = ["online", "desktop"];
  const P8_QB_PARTS_ = ["sales", "payments", "expenses", "deposits"];
  // { dateFrom, dateTo } from the request, or { error } — the reply. At most three years: from 2024-01-01 the last day
  // allowed is 2026-12-31.
  const p8Range_ = (b) => {
    const dateFrom = String(b.dateFrom || "").trim(), dateTo = String(b.dateTo || "").trim();
    if (!fundraisingYmd_(dateFrom) || !fundraisingYmd_(dateTo)) return { error: jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400) };
    if (dateFrom > dateTo) return { error: jsonResponse({ status: "error", message: "The start date is after the end date." }, 400) };
    const limit = (Number(dateFrom.slice(0, 4)) + 3) + dateFrom.slice(4);   // three years on (a 29 Feb start: 1 Mar is still before it)
    if (dateTo >= limit) return { error: jsonResponse({ status: "error", message: "Pick at most three years." }, 400) };
    return { dateFrom, dateTo };
  };
  // A db.js call of phase 8: { value } or { reply } (a userFacing throw or an { error } answer is a 400).
  const p8Call_ = async (run) => {
    let value;
    try { value = await run(); }
    catch (e) {
      if (e && e.userFacing) return { reply: jsonResponse({ status: "error", message: e.message }, 400) };
      throw e;
    }
    if (value && value.error) return { reply: jsonResponse({ status: "error", message: value.error }, value.status || 400) };
    return { value };
  };
  const p8NoCosts_ = () => jsonResponse({ status: "error", code: "forbidden", message: "You can't see costs." }, 403);

  // ---- getSalesReport — sales by customer, product, shop or decoration type (reports.sales Read; no costs) ----
  if (body.action === "getSalesReport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const range = p8Range_(body);
    if (range.error) return range.error;
    const by = body.by == null || body.by === "" ? "customer" : String(body.by);
    if (!P8_SALES_BY_.includes(by)) return jsonResponse({ status: "error", message: "Group by customer, product, shop or decoration." }, 400);
    const { org, error } = await fundraisingOrg_(body.orgId != null && body.orgId !== "" ? body.orgId : body.org, false);
    if (error) return error;
    const got = await p8Call_(() => getSalesReport(env.DB, { dateFrom: range.dateFrom, dateTo: range.dateTo, by, ...(org ? { orgId: org.orgId } : {}) }));
    if (got.reply) return got.reply;
    return jsonResponse({ status: "ok", ...got.value, orgId: org ? org.orgId : null });
  }

  // ---- getProfitReport — every order's revenue, costs and profit, lowest margin first (reports.profit Read + costs.view) ----
  if (body.action === "getProfitReport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!seesPricing_()) return p8NoCosts_();
    const range = p8Range_(body);
    if (range.error) return range.error;
    const sort = body.sort == null || body.sort === "" ? "margin" : String(body.sort);
    if (!P8_PROFIT_SORTS_.includes(sort)) return jsonResponse({ status: "error", message: "Sort by margin, profit, revenue or date." }, 400);
    const { org, error } = await fundraisingOrg_(body.orgId != null && body.orgId !== "" ? body.orgId : body.org, false);
    if (error) return error;
    const got = await p8Call_(() => getProfitReport(env.DB, { dateFrom: range.dateFrom, dateTo: range.dateTo, sort, ...(org ? { orgId: org.orgId } : {}) }));
    if (got.reply) return got.reply;
    return jsonResponse({ status: "ok", ...got.value, sort, orgId: org ? org.orgId : null });
  }

  // ---- getOrderProfit — one order's revenue, cost parts and profit (the order window's Profit box) ----
  // costs.view Read (its ACTION_PERM) AND the order itself at Read (orders.details).
  if (body.action === "getOrderProfit") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!seesPricing_()) return p8NoCosts_();
    if (!can_("orders.details", "read")) return jsonResponse({ status: "error", code: "forbidden", message: "Your role can't open orders. Ask an admin." }, 403);
    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const got = await p8Call_(() => getOrderProfit(env.DB, orderId));
    if (got.reply) return got.reply;
    const profit = got.value;
    // The profit object carries no orgId: a shop given with the request is checked against the order's own.
    const inOrg = !body.org || ((await env.DB.prepare("SELECT orgId FROM orders WHERE orderId = ?").bind(orderId).first()) || {}).orgId === body.org;
    if (!profit || !inOrg) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    return jsonResponse({ status: "ok", profit });
  }

  // ---- getGiftCardLiability — sold, spent and outstanding on gift cards, month by month (giftcards.cards Read) ----
  if (body.action === "getGiftCardLiability") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const range = p8Range_(body);
    if (range.error) return range.error;
    const got = await p8Call_(() => getGiftCardLiability(env.DB, { dateFrom: range.dateFrom, dateTo: range.dateTo }));
    if (got.reply) return got.reply;
    return jsonResponse({ status: "ok", dateFrom: range.dateFrom, dateTo: range.dateTo, ...got.value });
  }

  // ---- QuickBooks export (reports.quickbooks; Bookkeeping feature) — the account mapping and the files ----
  // Settings live in global_settings under `quickbooks` (db.js getQuickBooksSettings: defaults filled in). The files are
  // built by functions/_lib/quickbooks.js from db.js getQuickBooksData: QuickBooks Online CSVs (one per part, the bank
  // parts one per bank account) or one QuickBooks Desktop .iif.
  if (body.action === "getQuickBooksSettings") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    // The app's own bank accounts and expense categories come with it, so the mapping page needs no Finance permission
    // (Back office reads this page without listAccounts / listExpenseCategories).
    const [qb, accRows, catRows] = await Promise.all([getQuickBooksSettings(env.DB),
      env.DB.prepare("SELECT id, name, type, active FROM accounts ORDER BY id").all().then(r => r.results || []).catch(() => []),
      env.DB.prepare("SELECT id, name FROM expense_categories ORDER BY name").all().then(r => r.results || []).catch(() => [])]);
    const accounts = accRows.map(a => ({ id: Number(a.id), name: a.name || "", type: a.type || "", active: a.active == null ? true : !!Number(a.active) }));
    const categories = catRows.map(c => ({ id: Number(c.id), name: c.name || "" }));
    return jsonResponse({ status: "ok", quickbooks: qb, settings: qb, accounts, categories });
  }
  if (body.action === "updateQuickBooksSettings") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const isObj_ = (x) => x && typeof x === "object" && !Array.isArray(x);
    const raw = isObj_(body.quickbooks) ? body.quickbooks : isObj_(body.settings) ? body.settings : body;
    const { action: _a, key: _k, settings: _s, quickbooks: _q, ...v } = raw;
    // db.js setQuickBooksSettings checks the input itself (buildQuickBooksSettings: names trimmed, 1–100 characters, no
    // tabs or line breaks, unknown accounts and categories dropped) and refuses with a userFacing error.
    const before = await getQuickBooksSettings(env.DB);
    const saved = await p8Call_(() => setQuickBooksSettings(env.DB, v));
    if (saved.reply) return saved.reply;
    const after = saved.value && typeof saved.value === "object" && saved.value.accounts ? saved.value : await getQuickBooksSettings(env.DB);
    audit({ orgId: null, orderId: null, action: "settings.quickbooks", detail: { from: before, to: after } });
    return jsonResponse({ status: "ok", quickbooks: after, settings: after });
  }
  if (body.action === "getQuickBooksExport") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const range = p8Range_(body);
    if (range.error) return range.error;
    let format = body.format == null || body.format === "" ? "" : String(body.format);
    if (format && !P8_QB_FORMATS_.includes(format)) return jsonResponse({ status: "error", message: "Choose QuickBooks Online or QuickBooks Desktop." }, 400);
    let parts = body.parts == null ? P8_QB_PARTS_.slice() : body.parts;
    if (!Array.isArray(parts) || !parts.length || parts.some(p => !P8_QB_PARTS_.includes(p))) return jsonResponse({ status: "error", message: "Pick what to export: sales, payments, expenses or deposits." }, 400);
    parts = P8_QB_PARTS_.filter(p => parts.includes(p));   // in the usual order, each once
    if (typeof buildQuickBooksExport !== "function") return jsonResponse({ status: "error", message: "The QuickBooks export isn't available right now." }, 503);
    const got = await p8Call_(() => getQuickBooksData(env.DB, { dateFrom: range.dateFrom, dateTo: range.dateTo }));
    if (got.reply) return got.reply;
    // The builders name the files by the range (quickbooks.js qbFilename_), so the range goes in with the rows.
    const data = { ...got.value, dateFrom: range.dateFrom, dateTo: range.dateTo };
    if (!format) format = (data.settings && P8_QB_FORMATS_.includes(data.settings.format)) ? data.settings.format : "online";
    // The page's summary strip (summaryOnly): counts and totals only — no files, and nothing in the audit log.
    if (body.summaryOnly === true) {
      return jsonResponse({ status: "ok", dateFrom: range.dateFrom, dateTo: range.dateTo, format, parts, summary: qbSummary(data) });
    }
    let built;
    try { built = buildQuickBooksExport(data, format, parts); }
    catch (e) {
      // quickbooks.js refuses a Desktop file whose transactions don't each add up to zero, rather than hand it out.
      console.error("QuickBooks export failed:", e);
      return jsonResponse({ status: "error", message: String((e && e.message) || "The QuickBooks file couldn't be made.").slice(0, 300) }, 409);
    }
    audit({ orgId: null, orderId: null, action: "report.quickbooks_export", detail: { format, parts, dateFrom: range.dateFrom, dateTo: range.dateTo } });
    return jsonResponse({ status: "ok", dateFrom: range.dateFrom, dateTo: range.dateTo, format, parts, files: built.files, summary: built.summary });
  }

  // ---- setOrgFundraiser — a shop's fundraiser, or none (fundraiser: null) ----
  // Applies to orders placed from now on. The storefront's "… supports …" line comes from the cached catalog, so the
  // catalog moves to a new version, as other shop changes that show at once do.
  if (body.action === "setOrgFundraiser") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const { org, error } = await fundraisingOrg_(body.org, true);
    if (error) return error;
    // Left out is refused rather than read as "none": a form that forgot the field must not clear a shop's fundraiser.
    if (body.fundraiser === undefined) return jsonResponse({ status: "error", message: "Say what the fundraiser is, or choose none." }, 400);
    let fundraiser = null;
    if (body.fundraiser !== null) {
      if (typeof body.fundraiser !== "object" || Array.isArray(body.fundraiser)) return jsonResponse({ status: "error", message: "That fundraiser isn't valid." }, 400);
      const n = normalizeFundraiser_(body.fundraiser);
      if (!n || n.error) return jsonResponse({ status: "error", message: (n && n.error) || "That fundraiser isn't valid." }, 400);
      fundraiser = n.fundraiser || null;
    }
    return fundraisingReady_(async () => {
      const r = await setOrgFundraiser(env.DB, org.orgId, fundraiser);
      if (r && r.error) return r.notReady ? fundraisingNotReady_() : jsonResponse({ status: "error", message: r.error }, 400);
      const from = r && r.before !== undefined ? r.before : (org.fundraiser || null);
      if (JSON.stringify(from) !== JSON.stringify(fundraiser)) {
        audit({ orgId: org.orgId, orderId: null, action: "org.fundraiser_set", detail: { from, to: fundraiser } });
        try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      }
      return jsonResponse({ status: "ok", fundraiser });
    });
  }

  // ---- recordFundraiserPayout — money paid to a shop's group, as an expense in "Fundraiser payouts" ----
  // An expense like any other (Expenses, Account viewer, Reconcile, the accountant's export), so it needs Expenses at
  // Edit, the Bookkeeping feature (FEATURE_ACTIONS) and an open month for its date (periodGuard).
  if (body.action === "recordFundraiserPayout") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const bad = (message) => jsonResponse({ status: "error", message }, 400);
    const { org, error } = await fundraisingOrg_(body.org, true);
    if (error) return error;
    const amount = Number(body.amount);
    if (body.amount === "" || body.amount === null || typeof body.amount === "boolean" || !Number.isFinite(amount) || amount <= 0 || amount > 1000000) return bad("Enter an amount more than 0.");
    const date = String(body.date || "").trim();
    if (!fundraisingYmd_(date)) return bad("Enter a date like 2026-12-31.");
    if (date > await latestToday_()) return bad("The date can't be in the future.");
    if (date < "2020-01-01") return bad("That date is too far back.");
    const acct = body.accountId ? await getAccount(env.DB, body.accountId) : null;
    if (!acct || !acct.active) return bad("Choose which account paid it.");
    const note = String(body.note == null ? "" : body.note).trim().slice(0, 200);
    { const locked = await periodGuard(body); if (locked) return locked; }
    return fundraisingReady_(async () => {
      const r = await recordFundraiserPayout(env.DB, { orgId: org.orgId, amount, date, accountId: acct.id, note, actor: adminActor(request), today: await latestToday_() });
      if (r && r.notReady) return fundraisingNotReady_();
      if (!r || r.error) return bad((r && r.error) || "The payout couldn't be recorded.");
      audit({ orgId: org.orgId, orderId: null, action: "fundraiser.payout_recorded", detail: { expenseId: r.id, amount, date, accountId: acct.id, note,
        label: (org.fundraiser && org.fundraiser.label) || org.name || org.orgId } });
      return jsonResponse({ status: "ok", id: r.id });
    });
  }

  // ---- markPaidManual — admin marks an order paid + emails customer ----------
  if (body.action === "markPaidManual") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    if (!body.org || !body.orderId) return jsonResponse({ status: "error", message: "Pick a shop and an order." }, 400);

    // Records the outstanding balance as a ledger payment (the ledger is the
    // source of truth for "paid"), rather than flipping a flag nothing backs up.
    const before = await getOrderById(env.DB, body.orderId);
    if (!before) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    // When the money came in (date and time, default now): the payment's date and the order's paid date.
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    if (when) { const bad = stageTimeError(before, "paid", when.at); if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
    // Books the balance only while nobody else has (settleOrderBalance): a repeat — a double click, a retry,
    // another admin, a card payment landing first — records nothing and sends no second email.
    // Whether it's newly paid comes from that guarded write's own result (tookRow), never from comparing a read made
    // before it: of several requests at once, only the one whose write took the row emails, audits and delivers.
    const { recorded, tookRow } = await settleOrderBalanceOnce(env.DB, body.orderId,
      "Marked paid manually" + (before.paymentMethod ? " (" + before.paymentMethod + ")" : ""), when ? when.at : null,
      requestKeyOf(body, "markPaid"));

    const order = await getOrderById(env.DB, body.orderId);
    const paidAt = (order && order.paidAt) || new Date().toISOString();
    if (!tookRow) return jsonResponse({ status: "ok", alreadyPaid: !!(order && order.paid), amountRecorded: 0 });
    if (order && order.contact) {
      const sent = await sendPaymentConfirmedEmail(env, order, paidAt);
      if (sent) await setOrderEmailTimestamp(env.DB, body.orderId, "confirmedEmailAt", new Date().toISOString());
    }
    audit({ orgId: body.org, orderId: body.orderId, action: "order.marked_paid", detail: { paidAt, amountRecorded: recorded } });
    // Digital products (migrations/0086): paid now, so the files are granted and emailed.
    await deliverDigital_(body.orderId);
    return jsonResponse({ status: "ok" });
  }

  // ---- The "ready for pickup" email (migrations/0123) -------------------------------------------------------
  // Once when a pickup order is first marked Ready for pickup (setFulfillmentStage / bulk, after the response), and
  // again from the order's "Send the pickup email again" (resendEmail with which: "readyForPickup", which sends even
  // with the switch off). readyEmailAt records the last send. With a balance due and an invoice page, the email links
  // to it to pay online (never on the desktop, which has no site).
  const pickupPayUrl_ = async (o, known = null) => {   // known: { tokens, orgs } already read (sendPickupEmailsLater_)
    if (isDesktopEdition(env) || !(Number(o.balanceDue) > 0)) return "";
    const token = known ? known.tokens.get(o.orderId) : await getOrderInvoiceToken(env.DB, o.orderId).catch(() => "");
    if (!token) return "";
    const org = known ? known.orgs.get(o.orgId) : await getOrgById(env.DB, o.orgId).catch(() => null);
    const base = org && org.subdomain ? `https://${org.subdomain}.${rootDomain(env)}` : new URL(request.url).origin;
    return `${base}/?invoice=${token}`;
  };
  const sendPickupEmail_ = async (o, { force = false } = {}) => {
    if (!o || o.isTest || o.voidedAt || !o.contact || !String(o.contact).includes("@")) return false;
    const sent = await sendReadyForPickupEmail(env, o, { payUrl: await pickupPayUrl_(o), force });
    if (sent) await setOrderEmailTimestamp(env.DB, o.orderId, "readyEmailAt", new Date().toISOString());
    return sent;
  };
  // …several orders': what the emails need is read together, and the ones sent are stamped together.
  const sendPickupEmailsLater_ = (orderIds) => context.waitUntil((async () => {
    const orders = (await getOrdersByIds(env.DB, orderIds)).filter(o => !o.isTest && !o.voidedAt && String(o.contact || "").includes("@"));
    const known = { tokens: await getOrderInvoiceTokens(env.DB, orders.map(o => o.orderId)).catch(() => new Map()), orgs: new Map() }, sent = [];
    for (const orgId of new Set(orders.map(o => o.orgId))) known.orgs.set(orgId, await getOrgById(env.DB, orgId).catch(() => null));
    for (const o of orders) {
      try { if (await sendReadyForPickupEmail(env, o, { payUrl: await pickupPayUrl_(o, known) })) sent.push(o.orderId); }
      catch (e) { console.error("Ready for pickup email failed for", o.orderId, e); }
    }
    if (sent.length) await setOrderEmailTimestamp(env.DB, sent, "readyEmailAt", new Date().toISOString());
  })().catch((e) => console.error("Ready for pickup emails failed for", orderIds.join(", "), e)));
  const sendPickupEmailLater_ = (orderId) => context.waitUntil((async () => {
    await sendPickupEmail_(await getOrderById(env.DB, orderId));
  })().catch((e) => console.error("Ready for pickup email failed for", orderId, e)));

  // ---- resendEmail -----------------------------------------------------------
  if (body.action === "resendEmail") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.org || !body.orderId) return jsonResponse({ status: "error", message: "Pick a shop and an order." }, 400);
    // The order and payment emails carry the invoice or receipt; the pickup email doesn't.
    if (body.which !== "readyForPickup") { const no = invoiceDenied_(); if (no) return no; }

    const order = await getOrderById(env.DB, body.orderId);
    if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (!order.contact || !order.contact.includes("@")) {
      return jsonResponse({ status: "error", message: "This order has no valid email address on file." }, 400);
    }

    // "Send the pickup email again" (migrations/0123): only once the pickup order is marked ready.
    if (body.which === "readyForPickup") {
      if (order.isTest || order.voidedAt) return jsonResponse({ status: "error", message: "This is a test or voided order — no pickup email goes out." }, 409);
      if (!order.readyForPickupAt) return jsonResponse({ status: "error", message: "Mark the order Ready for pickup first." }, 409);
      const sent = await sendPickupEmail_(order, { force: true });
      if (!sent) return jsonResponse({ status: "error", message: "The email couldn't be sent — see Communications." }, 502);
      audit({ orgId: order.orgId, orderId: order.orderId, action: "order.pickup_email_resent", detail: { to: order.contact } });
      const after = await getOrderById(env.DB, order.orderId);
      return jsonResponse({ status: "ok", resent: "readyForPickup", readyEmailAt: (after && after.readyEmailAt) || "" });
    }

    if (order.voidedAt) return jsonResponse({ status: "error", message: "This order was voided, so no email about it goes out." }, 409);
    let resent;
    if (order.paid) {
      const sent = await sendPaymentConfirmedEmail(env, order, order.paidAt || new Date().toISOString());
      if (sent) await setOrderEmailTimestamp(env.DB, body.orderId, "confirmedEmailAt", new Date().toISOString());
      resent = "confirmed";
    } else {
      const sent = await sendOrderReceivedEmail(env, order);
      if (sent) await setOrderEmailTimestamp(env.DB, body.orderId, "receivedEmailAt", new Date().toISOString());
      resent = "received";
    }
    return jsonResponse({ status: "ok", resent });
  }

  // ---- addPayment — record an actual payment received for an order -------------
  if (body.action === "addPayment") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }

    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) {
      return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    }
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return jsonResponse({ status: "error", message: "Enter an amount more than 0." }, 400);
    }
    const note = String(body.note || "").trim().slice(0, 500);
    const before = await getOrderById(env.DB, orderId);
    if (!before) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    // Waiving the rest as a discount is a manual discount, which can't sit with a code on the order (phase 6): refused
    // before the payment is recorded, so nothing is half done.
    if (body.discountRemainder && before.discountCode) return jsonResponse({ status: "error", message: ORDER_HAS_CODE_MSG_ }, 409);
    const method = body.method ? String(body.method).toLowerCase() : methodFromPaymentMethod(before.paymentMethod);
    if (!PAYMENT_METHODS.includes(method)) {
      return jsonResponse({ status: "error", message: "The payment method must be one of: " + PAYMENT_METHODS.join(", ") + "." }, 400);
    }
    const reference = String(body.reference || "").trim().slice(0, 100);
    const when = await paymentDate(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    let accountId;
    if (body.accountId) {
      const acct = await getAccount(env.DB, body.accountId);
      if (!acct || !acct.active) return jsonResponse({ status: "error", message: "Choose an active account." }, 400);
      accountId = acct.id;
    }
    // Recorded once per Save (requestKeyOf): the same request again — a double click, a retry — changes nothing.
    const requestKey = requestKeyOf(body, "payment");
    const inserted = await alreadyRecorded(requestKey) ? 0
      : await addOrderPayment(env.DB, orderId, amount, note, "", { method, reference, receivedAt: when ? when.receivedAt : undefined, accountId, ...(requestKey ? { requestKey } : {}) });
    if (!inserted && requestKey) {
      const same = await getOrderById(env.DB, orderId);
      return jsonResponse({ status: "ok", orderId, duplicate: true,
        amountReceived: same.amountReceived, balanceDue: same.balanceDue,
        discountAmount: same.discountAmount, discountNote: same.discountNote,
        effectiveTotal: same.effectiveTotal, salesTax: same.salesTax, payments: paymentsFor_(same.payments), ...paidState_(same) });
    }

    // Optionally apply a discount for the remaining balance
    let discountChange = null;
    if (body.discountRemainder) {
      const order = await getOrderById(env.DB, orderId);
      if (order) {
        // order was re-read AFTER the payment above, so amountReceived already
        // includes it (adding `amount` again would understate the remainder).
        const newReceived = order.amountReceived;
        const remainder = Math.max(0, order.effectiveTotal - newReceived);
        if (remainder > 0.005) {
          const discountNote = (order.discountNote ? order.discountNote + "; " : "") + (body.discountNote || "Balance waived");
          await setOrderDiscount(env.DB, orderId, order.discountAmount + remainder, discountNote);
          discountChange = { from: order.discountAmount, to: Math.round((order.discountAmount + remainder) * 100) / 100, note: discountNote };
        }
      }
    }

    const updated = await getOrderById(env.DB, orderId);
    // The discount it applied (the rest of the balance waived) changes the order's sales and sales tax, so the
    // audit entry shows it, before and after.
    audit({ orgId: body.org, orderId, action: "payment.added", detail: { amount, note, method, reference, date: body.date || "",
      ...(discountChange ? { discountFrom: discountChange.from, discountTo: discountChange.to, discountNote: discountChange.note } : {}) } });
    if (updated && updated.paid) await deliverDigital_(orderId);
    return jsonResponse({ status: "ok", orderId,
      amountReceived: updated.amountReceived, balanceDue: updated.balanceDue,
      discountAmount: updated.discountAmount, discountNote: updated.discountNote,
      effectiveTotal: updated.effectiveTotal, salesTax: updated.salesTax, payments: paymentsFor_(updated.payments), ...paidState_(updated) });
  }

  // ---- recordRefund — money returned outside Stripe (Venmo, check, cash…) ----
  // Card refunds are recorded automatically by the Stripe webhook; recording
  // one here too would count it twice, so card is refused.
  if (body.action === "recordRefund") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return jsonResponse({ status: "error", message: "Enter a refund amount more than 0." }, 400);
    const method = String(body.method || "").toLowerCase();
    if (method === "card") {
      return jsonResponse({ status: "error", message: "Card refunds are issued in Stripe and recorded automatically — don't record them here." }, 400);
    }
    if (!PAYMENT_METHODS.includes(method)) return jsonResponse({ status: "error", message: "Choose how the refund was paid." }, 400);
    const order = await getOrderById(env.DB, orderId);
    if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (Math.round(amount * 100) > Math.round(order.netReceived * 100)) {
      return jsonResponse({ status: "error", message: `The refund can't be more than the $${order.netReceived.toFixed(2)} kept on this order.` }, 400);
    }
    const note = String(body.note || "Refund").trim().slice(0, 500);
    const reference = String(body.reference || "").trim().slice(0, 100);
    // How much of it was shipping (migrations/0035) — untaxed, so no sales tax comes back on that part.
    const shipping = body.shippingAmount == null || body.shippingAmount === "" ? 0 : Number(body.shippingAmount);
    if (!Number.isFinite(shipping) || shipping < 0) return jsonResponse({ status: "error", message: "The shipping part must be $0 or more." }, 400);
    if (Math.round(shipping * 100) > Math.round(amount * 100)) return jsonResponse({ status: "error", message: "The shipping part can't be more than the refund." }, 400);
    // The date and the account are checked before the audit entry, so a refused refund leaves no audit row.
    const when = await paymentDate(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    let accountId;
    if (body.accountId) {
      const acct = await getAccount(env.DB, body.accountId);
      if (!acct || !acct.active) return jsonResponse({ status: "error", message: "Choose an active account." }, 400);
      accountId = acct.id;
    }
    // Recorded once per Save (requestKeyOf): the same request again — a double click, a retry — changes nothing,
    // and isn't audited a second time.
    const requestKey = requestKeyOf(body, "refund");
    const duplicate_ = async () => {
      const same = await getOrderById(env.DB, orderId);
      return jsonResponse({ status: "ok", orderId, duplicate: true, payments: paymentsFor_(same.payments), amountReceived: same.amountReceived,
        refundedAmount: same.refundedAmount, netReceived: same.netReceived, balanceDue: same.balanceDue, ...paidState_(same) });
    };
    if (await alreadyRecorded(requestKey)) return await duplicate_();
    // Only while the order still holds the refund, checked in the insert itself (withinKept): of two refunds saved at
    // once, the second finds the money gone and is refused. The audit entry is written once the refund is in.
    const inserted = await addOrderPayment(env.DB, orderId, -amount, note, "", { method, reference, kind: "refund", receivedAt: when ? when.receivedAt : undefined, accountId,
      shippingCents: Math.round(shipping * 100), withinKept: true, ...(requestKey ? { requestKey } : {}) });
    if (!inserted) return await alreadyRecorded(requestKey) ? await duplicate_() : refundTaken_();
    audit({ orgId: order.orgId, orderId, action: "payment.refunded", detail: { amount, method, reference, note, shipping } });
    const updated = await getOrderById(env.DB, orderId);
    return jsonResponse({ status: "ok", orderId, payments: paymentsFor_(updated.payments), amountReceived: updated.amountReceived,
      refundedAmount: updated.refundedAmount, netReceived: updated.netReceived, balanceDue: updated.balanceDue, ...paidState_(updated) });
  }

  // Sets how much of an existing refund was shipping (migrations/0035) — e.g. a card refund made in
  // Stripe, which arrives through the webhook as all goods. Audited first; closed months refuse it.
  if (body.action === "setRefundShipping") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const paymentId = Number(body.paymentId);
    if (!paymentId) return jsonResponse({ status: "error", message: "Pick a payment." }, 400);
    const before = await env.DB.prepare("SELECT orderId, amountCents, shippingCents FROM order_payments WHERE id=?").bind(paymentId).first();
    if (!before) return jsonResponse({ status: "error", message: "That payment wasn't found." }, 404);
    const order = await getOrderById(env.DB, before.orderId);
    const auditErr = await auditStrict({ orgId: order ? order.orgId : null, orderId: before.orderId, action: "payment.refund_shipping_set",
      detail: { paymentId, refund: -Number(before.amountCents) / 100, shippingFrom: Number(before.shippingCents || 0) / 100, shippingTo: Number(body.shippingAmount) || 0 } });
    if (auditErr) return auditErr;
    try { await setRefundShipping(env.DB, paymentId, Number(body.shippingAmount) || 0); }
    catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
    const updated = await getOrderById(env.DB, before.orderId);
    return jsonResponse({ status: "ok", orderId: before.orderId, payments: paymentsFor_(updated.payments), amountReceived: updated.amountReceived,
      refundedAmount: updated.refundedAmount, netReceived: updated.netReceived, balanceDue: updated.balanceDue, ...paidState_(updated) });
  }

  // ---- backfillStripeFees — one-time: record Stripe's fee on past card payments
  // Finds each order's PaymentIntent (from its Checkout Session), reads the
  // charge's balance transaction, and stores the fee + PaymentIntent id.
  // Idempotent: only touches card payments whose fee is still 0.
  // Bounded: at most STRIPE_SYNC_CALLS Stripe requests a click (the Worker's subrequest limit is 50 on the
  // free plan). Dates are compared once per payment (stripeCheckedAt, migrations/0098); `more` says there's
  // more to look up, and the next click carries on where this one stopped.
  if (body.action === "backfillStripeFees") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!env.STRIPE_SECRET_KEY) return jsonResponse({ status: "error", message: "Stripe isn't set up." }, 500);
    const STRIPE_SYNC_CALLS = 35;
    let calls = 0, stopped = false;
    const budgetLeft = () => calls < STRIPE_SYNC_CALLS;
    const stripeGet = async (path) => {
      calls++;
      const r = await fetchWithTimeout("https://api.stripe.com/v1/" + path, { headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY } });
      return r.json();
    };
    // Dates: a Stripe-linked payment is dated when Stripe charged the card (entries imported or recorded late
    // carry the day they were typed in). Each payment is compared once; a closed month is left as it is and said so.
    const redated = [];
    const notFound = [];
    const syncDate = async (p, intent) => {
      const created = intent && intent.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge.created : intent && intent.created;
      // Stripe answered without a charge date (an unknown or other account's PaymentIntent): nothing to compare.
      const at = typeof created === "number" ? new Date(created * 1000).toISOString() : "";
      if (at && Math.abs(Date.parse(at) - Date.parse(p.receivedAt)) >= 60000) {
        if (await isMonthClosed(env.DB, monthOf(p.receivedAt, await bizZone_())) || await isMonthClosed(env.DB, monthOf(at, await bizZone_()))) notFound.push(p.orderId + " (closed month)");
        else { await setPaymentDate(env.DB, p.id, at); redated.push({ orderId: p.orderId, from: p.receivedAt, to: at }); }
      }
      await markStripeChecked(env.DB, p.id);
    };
    const missing = await getCardPaymentsMissingFees(env.DB);
    // Paid Checkout Sessions per order (metadata.orderId), with the amount
    // each collected. An order can have several (the order, then a separate
    // shipping payment), so a ledger entry is matched on order AND amount.
    const sessionsByOrder = byId_();
    let startingAfter = "";
    for (let page = 0; page < 10 && missing.some(p => !p.externalRef) && calls < STRIPE_SYNC_CALLS - 5; page++) {
      let list;
      try { list = await stripeGet("checkout/sessions?limit=100" + (startingAfter ? "&starting_after=" + startingAfter : "")); }
      catch (e) { console.error("backfillStripeFees: listing Stripe sessions failed:", e); return jsonResponse({ status: "error", message: "Stripe couldn't be reached. Try again in a moment." }, 502); }
      for (const cs of (list.data || [])) {
        const oid = cs.metadata && cs.metadata.orderId;
        const pi = typeof cs.payment_intent === "string" ? cs.payment_intent : (cs.payment_intent && cs.payment_intent.id);
        if (oid && pi && cs.payment_status === "paid") (sessionsByOrder[oid] = sessionsByOrder[oid] || []).push({ pi, amount: cs.amount_total });
      }
      if (!list.has_more || !list.data || !list.data.length) break;
      startingAfter = list.data[list.data.length - 1].id;
    }
    // PaymentIntents already linked to a ledger entry can't be claimed again
    // (externalRef is UNIQUE): only the ones these sessions name are looked up.
    const taken = await stripeRefsTaken(env.DB, Object.values(sessionsByOrder).flat().map(s => s.pi));
    let updated = 0; const results = [];
    for (const p of missing) {
      try {
        let pi = (p.externalRef && p.externalRef.startsWith("pi_")) ? p.externalRef : "";
        if (!pi) {
          const cents = Math.round(p.amount * 100);
          const match = (sessionsByOrder[p.orderId] || []).find(s => s.amount === cents && !taken.has(s.pi));
          pi = match ? match.pi : "";
        }
        if (!pi) { notFound.push(p.orderId); continue; }
        if (!budgetLeft()) { stopped = true; break; }
        const intent = await stripeGet("payment_intents/" + encodeURIComponent(pi) + "?expand[]=latest_charge.balance_transaction");
        const bt = intent && intent.latest_charge && intent.latest_charge.balance_transaction;
        if (!bt || typeof bt.fee !== "number") { notFound.push(p.orderId); continue; }
        await setPaymentFee(env.DB, p.id, bt.fee, pi);
        taken.add(pi);
        results.push({ orderId: p.orderId, fee: bt.fee / 100 });
        updated++;
        // The same answer dates it, so it needn't be asked again below.
        await syncDate({ ...p, externalRef: pi }, intent);
      } catch (e) {
        console.error("backfillStripeFees: payment", p.id, "failed:", e);
        notFound.push(p.orderId);
      }
    }
    if (!stopped) {
      for (const p of await getStripeLinkedPayments(env.DB, { limit: Math.max(1, STRIPE_SYNC_CALLS - calls) })) {
        if (!budgetLeft()) { stopped = true; break; }
        try {
          await syncDate(p, await stripeGet("payment_intents/" + encodeURIComponent(p.externalRef)));
        } catch (e) {
          console.error("Stripe date sync: payment", p.id, "failed:", e);
        }
      }
    }
    const datesToCheck = await countStripePaymentsToCheck(env.DB);
    const more = stopped || datesToCheck > 0;
    audit({ orgId: null, orderId: null, action: "payments.stripe_fees_backfilled", detail: { updated, notFound, results, redated, more } });
    return jsonResponse({ status: "ok", updated, notFound, results, redated: redated.length, more, datesToCheck });
  }

  // ---- setPaymentDate — correct when a (non-Stripe) entry's money arrived ------
  if (body.action === "setPaymentDate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const paymentId = Number(body.paymentId);
    if (!paymentId || !Number.isInteger(paymentId)) return jsonResponse({ status: "error", message: "That payment isn't valid." }, 400);
    const when = await paymentDate(body);
    if (!when) return jsonResponse({ status: "error", message: "Enter the date." }, 400);
    if (when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    const payment = await getOrderPaymentById(env.DB, paymentId);
    if (!payment) return jsonResponse({ status: "error", message: "That payment wasn't found." }, 404);
    if (payment.voidedAt) return jsonResponse({ status: "error", message: "That entry is voided." }, 400);
    if (payment.fromStripe) {
      return jsonResponse({ status: "error", message: "Stripe payments take their date from Stripe — use Sync Stripe fees & dates on Settings → Global settings." }, 400);
    }
    const auditErr = await auditStrict({ orgId: body.org || null, orderId: payment.orderId, action: "payment.date_changed",
      detail: { paymentId, amount: payment.amount, method: payment.method, from: payment.receivedAt, to: when.receivedAt } });
    if (auditErr) return auditErr;
    await setPaymentDate(env.DB, paymentId, when.receivedAt);
    const updated = await getOrderById(env.DB, payment.orderId);
    return jsonResponse({ status: "ok", payments: updated ? paymentsFor_(updated.payments) : [],
      amountReceived: updated ? updated.amountReceived : null, balanceDue: updated ? updated.balanceDue : null });
  }

  // ---- deletePayment — remove a specific payment record ----------------------
  // Mistaken ledger entries are VOIDED (kept, excluded from totals) — never
  // deleted. "deletePayment" is kept as the action name the admin UI uses.
  if (body.action === "deletePayment" || body.action === "voidPayment") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }

    const paymentId = Number(body.paymentId);
    if (!paymentId || !Number.isInteger(paymentId)) {
      return jsonResponse({ status: "error", message: "That payment isn't valid." }, 400);
    }
    const payment = await getOrderPaymentById(env.DB, paymentId);
    if (!payment) return jsonResponse({ status: "error", message: "That payment wasn't found." }, 404);
    if (payment.voidedAt) return jsonResponse({ status: "error", message: "That entry is already voided." }, 400);
    // A Stripe card payment/refund really happened — undo it in Stripe (a
    // refund), which the webhook records; voiding it here would falsify the books.
    if (payment.method === "card" && payment.externalRef) {
      return jsonResponse({ status: "error", message: "This is a real Stripe transaction — refund it in Stripe instead; the refund will appear here automatically." }, 400);
    }
    // A refund put back on a gift card can only be voided while the card still has it (db.js voidPayment).
    if (payment.kind === "refund") { const why = await giftCardVoidRefusal(env.DB, paymentId); if (why) return jsonResponse({ status: "error", message: why }, 409); }
    const reason = String(body.reason || "Entered by mistake").trim().slice(0, 300);
    const auditErr = await auditStrict({ orgId: body.org, orderId: payment.orderId, action: "payment.voided",
      detail: { paymentId, amount: payment.amount, kind: payment.kind, method: payment.method, reference: payment.reference,
        note: payment.note, receivedAt: payment.receivedAt, reason } });
    if (auditErr) return auditErr;
    const voided = await voidPayment(env.DB, paymentId, reason);
    if (voided && voided.error) return jsonResponse({ status: "error", message: voided.error }, 409);
    const orderId = payment.orderId;
    const updated = orderId ? await getOrderById(env.DB, orderId) : null;
    return jsonResponse({ status: "ok",
      amountReceived: updated ? updated.amountReceived : null,
      balanceDue: updated ? updated.balanceDue : null,
      payments: updated ? paymentsFor_(updated.payments) : [], ...paidState_(updated) });
  }

  // ---- setPayOnDelivery — the order is paid when it's delivered (migrations/0105) ----------------
  // `on` true: its steps (blanks, digitizing, approval, the run, QA, delivery) go on before it's paid; it's completed
  // once paid in full, as always. Needs "Set orders to pay on delivery" (permissions.js orders.payOnDelivery) and, to
  // turn it on, a shop that allows it (db.js payOnDeliveryRule) — not when the shop limits it to the Local sale
  // window, where it's chosen as the sale is recorded. Turning it off is always allowed.
  if (body.action === "setPayOnDelivery") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const on = body.on === true;
    const before = await getOrderById(env.DB, orderId);
    if (!before || (body.org && String(body.org) !== before.orgId)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (on) {
      if (before.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
      if (before.completedAt) return jsonResponse({ status: "error", message: "This order is already completed." }, 409);
      if (before.paid) return jsonResponse({ status: "error", message: "This order is already paid in full." }, 409);
      const rule = await getPayOnDeliveryRule(env.DB, before.orgId);
      if (!rule.allowed) return jsonResponse({ status: "error", message: "Payment on delivery isn't allowed for this shop (Global settings and Shop settings → Payment methods)." }, 409);
      if (rule.localSaleOnly) return jsonResponse({ status: "error", message: "This shop allows payment on delivery only for local sales — choose it in the Local sale window as the sale is recorded." }, 409);
    }
    if (!!before.payOnDelivery !== on) {
      const auditErr = await auditStrict({ orgId: before.orgId, orderId, action: "order.pay_on_delivery_set", detail: { from: !!before.payOnDelivery, to: on } });
      if (auditErr) return auditErr;
      await setOrderPayOnDelivery(env.DB, orderId, on);
    }
    const updated = await getOrderById(env.DB, orderId);
    return jsonResponse({ status: "ok", orderId, ...paidState_(updated) });
  }

  // ---- setOrderTerms — Net 30 with a PO (migrations/0121) -----------------------------------------
  // `net30` (true / false), `termsDays` (1–365, or null / "" for the customer's own or the usual) and `poNumber` (up to
  // 60 characters, "" to clear it): each one left out stays as it is. A PO typed here by staff counts at once (accepted
  // by them); clearing it takes the acceptance away. An order on Net 30 with an accepted PO is cleared for work while
  // still owed (db.js net30Cleared) and stays on the Unpaid POs report until it is paid. No money moves and no month's
  // numbers change, so no periodGuard. Needs "Net 30 terms and PO numbers" (permissions.js orders.terms) and, to turn
  // Net 30 on, a shop that takes it (Global settings and Shop settings → Payment methods). Turning it off always works.
  if (body.action === "setOrderTerms") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    if (body.net30 !== undefined && typeof body.net30 !== "boolean") return jsonResponse({ status: "error", message: "Say whether the order is on Net 30 (true or false)." }, 400);
    const days = body.termsDays === undefined ? null : termsDaysOf_(body.termsDays);
    if (days && days.error) return jsonResponse({ status: "error", message: days.error }, 400);
    const po = body.poNumber === undefined ? null : poNumberOf_(body.poNumber);
    if (po && po.error) return jsonResponse({ status: "error", message: po.error }, 400);
    const before = await getOrderById(env.DB, orderId);
    if (!before || (body.org && String(body.org) !== before.orgId)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (before.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    const was = { net30: !!before.net30, termsDays: before.termsDays == null ? null : Number(before.termsDays), poNumber: before.poNumber || "" };
    const net30 = body.net30 === undefined ? was.net30 : body.net30;
    // Taking an order off Net 30 takes its PO and days with it (the PO is a promise to pay on terms).
    const to = net30 ? { net30, termsDays: days ? days.value : was.termsDays, poNumber: po ? po.value : was.poNumber } : { net30, termsDays: null, poNumber: "" };
    if (!net30 && ((po && po.value) || (days && days.value != null))) return jsonResponse({ status: "error", message: "Tick Net 30 to give the order a PO number or terms." }, 400);
    if (to.net30 && !was.net30) {
      if (before.paid) return jsonResponse({ status: "error", message: "This order is already paid in full." }, 409);
      if (!(await net30AllowedFor_(env.DB, await getOrgById(env.DB, before.orgId)))) return jsonResponse({ status: "error", message: NET30_OFF_MSG_ }, 409);
    }
    const changes = {};
    for (const k of Object.keys(to)) if (to[k] !== was[k]) changes[k] = { from: was[k], to: to[k] };
    if (Object.keys(changes).length) {
      // Audited first: taking Net 30 or a PO off (or putting them on) changes whether the order's work may go on unpaid.
      const auditErr = await auditStrict({ orgId: before.orgId, orderId, action: "order.terms_set", detail: { from: was, to, changes } });
      if (auditErr) return auditErr;
      // Only what changed is sent: a PO sent back unchanged (the page's whole Terms form) is not accepted by it — a
      // customer's PO is accepted with Accept PO (acceptOrderPo). A new PO typed here by staff counts at once.
      const got = await termsCall_(() => setOrderTerms(env.DB, orderId, { net30: to.net30, ...(changes.termsDays ? { termsDays: to.termsDays } : {}),
        ...(changes.poNumber ? { poNumber: to.poNumber, accept: !!to.poNumber } : {}), by: String(adminActor(request) || "").slice(0, 200), typedByCustomer: false }));
      if (got.reply) return got.reply;
      // A storefront order held for Net 30 (migrations/0128) that staff put on Net 30 here is confirmed by it: the hold
      // and any emailed link are cleared (the terms are already set above).
      if (to.net30 && before.net30HeldAt) await confirmNet30Hold(env.DB, orderId).catch((e) => console.error("Clearing the Net 30 hold failed for", orderId, e));
      // Cleared now and not before: its downloads go out, as when a payment pays it (grantOrderDownloads counts net30Cleared).
      if (got.value && got.value.cleared && !got.value.wasCleared && !before.paid) await deliverDigital_(orderId);
    }
    const updated = await getOrderById(env.DB, orderId);
    return jsonResponse({ status: "ok", orderId, order: updated ? orderCostsFor_([updated])[0] : null, ...paidState_(updated) });
  }

  // ---- acceptOrderPo — staff accept the PO number a customer typed (checkout or invoice page) ----------
  // Until then a Net 30 order waits like an unpaid one ("PO to check"); accepted, its work goes on (db.js net30Cleared).
  if (body.action === "acceptOrderPo") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const before = await getOrderById(env.DB, orderId);
    if (!before || (body.org && String(body.org) !== before.orgId)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (before.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    if (!before.net30) return jsonResponse({ status: "error", message: "This order isn't on Net 30." }, 409);
    if (!String(before.poNumber || "").trim()) return jsonResponse({ status: "error", message: "There's no PO number to accept yet." }, 409);
    if (!before.poAcceptedAt) {
      const auditErr = await auditStrict({ orgId: before.orgId, orderId, action: "order.po_accepted",
        detail: { poNumber: before.poNumber, typedAt: before.poTypedAt || null } });
      if (auditErr) return auditErr;
      const got = await termsCall_(() => acceptOrderPo(env.DB, orderId, String(adminActor(request) || "").slice(0, 200)));
      if (got.reply) return got.reply;
      // Cleared for work now: its downloads go out, as when a payment pays it.
      if (got.value && got.value.cleared && !got.value.wasCleared && !before.paid) await deliverDigital_(orderId);
    }
    const updated = await getOrderById(env.DB, orderId);
    return jsonResponse({ status: "ok", orderId, order: updated ? orderCostsFor_([updated])[0] : null, ...paidState_(updated) });
  }

  // ---- confirmNet30Hold / refuseNet30Hold — a storefront order held for Net 30 (migrations/0128) ----------------
  // A storefront order that picked Net 30 is saved held, not on terms (db.js confirmNet30Hold): anyone can type an
  // approved customer's email. Staff with Net 30 terms on orders (permissions.js orders.terms) settle it here when the
  // customer hasn't used the emailed link (or none could be sent): Confirm puts it on Net 30 with the customer's days and
  // the PO they typed (still waiting for Accept PO); Refuse leaves an ordinary unpaid order. Audited first.
  if (body.action === "confirmNet30Hold" || body.action === "refuseNet30Hold") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const confirm = body.action === "confirmNet30Hold";
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const before = await getOrderById(env.DB, orderId);
    if (!before || (body.org && String(body.org) !== before.orgId)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (before.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    if (!before.net30HeldAt) return jsonResponse({ status: "error", message: "This order isn't waiting for its Net 30 to be confirmed." }, 409);
    // Paid in full while held (a database before migrations/0129, whose payment didn't end the hold): nothing to put on terms.
    if (confirm && before.paid) return jsonResponse({ status: "error", message: "This order is already paid in full." }, 409);
    if (confirm && !(await net30AllowedFor_(env.DB, await getOrgById(env.DB, before.orgId)))) return jsonResponse({ status: "error", message: NET30_OFF_MSG_ }, 409);
    const auditErr = await auditStrict({ orgId: before.orgId, orderId, action: confirm ? "order.net30_confirmed" : "order.net30_refused",
      detail: { by: "staff", contact: before.contact || "", poNumber: before.poNumber || "", heldAt: before.net30HeldAt, linkSentAt: before.net30ConfirmSentAt || null } });
    if (auditErr) return auditErr;
    const r = confirm ? await confirmNet30Hold(env.DB, orderId) : await refuseNet30Hold(env.DB, orderId);
    if (r.error) return jsonResponse({ status: "error", message: r.error }, 503);
    if (r.already) return jsonResponse({ status: "error", message: "This order isn't waiting for its Net 30 to be confirmed." }, 409);
    const updated = await getOrderById(env.DB, orderId);
    return jsonResponse({ status: "ok", orderId, order: updated ? orderCostsFor_([updated])[0] : null, ...paidState_(updated) });
  }

  // ---- setDiscount — apply or clear a discount on an order -------------------
  if (body.action === "setDiscount") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }

    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) {
      return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    }
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      return jsonResponse({ status: "error", message: "The discount must be 0 or more." }, 400);
    }
    const note = String(body.note || "").trim().slice(0, 500);
    const before = await getOrderById(env.DB, orderId);
    if (!before) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    // A manual discount and discount codes don't mix (phase 6): the codes' discount is worked out from the codes, so a
    // typed one would overwrite it. Take the code off first (removeOrderDiscountCode).
    if (before.discountCode) return jsonResponse({ status: "error", message: ORDER_HAS_CODE_MSG_ }, 409);
    const auditErr = await auditStrict({ orgId: before.orgId, orderId, action: "order.discount_set",
      detail: { from: { amount: before.discountAmount, note: before.discountNote }, to: { amount, note } } });
    if (auditErr) return auditErr;
    { const r = await setOrderDiscount(env.DB, orderId, amount, note); if (r && r.error) return jsonResponse({ status: "error", message: r.error }, 409); }
    const updated = await getOrderById(env.DB, orderId);
    return jsonResponse({ status: "ok", orderId,
      discountAmount: updated.discountAmount, discountNote: updated.discountNote,
      effectiveTotal: updated.effectiveTotal, balanceDue: updated.balanceDue, ...paidState_(updated) });
  }

  // ---- setRushFee (migrations/0082): rush on or off for one order, its fee or "to follow", and the due date ----
  // Works on any order, whether or not its shop offers rush. Audited first; a closed month refuses it (periodGuard).
  if (body.action === "setRushFee") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const before = await getOrderById(env.DB, orderId);
    if (!before) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (body.org && before.orgId !== body.org) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (before.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    const requested = body.requested === true;
    const pending = requested && body.pending === true;
    let cents = 0;
    if (requested && !pending) {
      const amount = Number(body.amount);
      if (body.amount === "" || body.amount == null || !Number.isFinite(amount) || amount < 0 || amount > 1000) {
        return jsonResponse({ status: "error", message: "Enter the rush fee — $0 to $1,000 — or mark it as to follow." }, 400);
      }
      cents = Math.round(amount * 100);
    }
    let dueDate;
    if (body.dueDate !== undefined) {
      dueDate = String(body.dueDate || "");
      if (dueDate && !isRealDay(dueDate)) return jsonResponse({ status: "error", message: "The due date isn't a date." }, 400);
    }
    // The date full payment must be received by to keep the rush date (migrations/0083): "" clears it.
    let payBy;
    if (requested && body.payBy !== undefined) {
      payBy = String(body.payBy || "");
      if (payBy && !isRealDay(payBy)) return jsonResponse({ status: "error", message: "The 'payment received by' date isn't a date." }, 400);
      const due = dueDate !== undefined ? dueDate : (before.dueDate || "");
      if (payBy && due && payBy > due) return jsonResponse({ status: "error", message: "Payment has to be due on or before the due date — the 'payment received by' date is after it." }, 400);
    }
    // The fee's tax follows the setting when rush is first put on an order; after that it keeps its own.
    const taxable = requested && !before.rushRequested ? (await getRushSettings(env.DB)).taxable : undefined;
    const auditErr = await auditStrict({ orgId: before.orgId, orderId, action: "order.rush_fee_set",
      detail: { from: { requested: before.rushRequested, fee: before.rushFee, pending: before.rushFeePending, dueDate: before.dueDate || "", payBy: before.rushPayBy || "" },
                to: { requested, fee: cents / 100, pending, ...(dueDate !== undefined ? { dueDate } : {}), payBy: requested ? (payBy !== undefined ? payBy : before.rushPayBy || "") : "" } } });
    if (auditErr) return auditErr;
    await setOrderRushFee(env.DB, orderId, { requested, cents, pending, taxable, payBy });
    if (dueDate !== undefined && dueDate !== (before.dueDate || "")) await setOrderDueDate(env.DB, orderId, dueDate || null);
    const updated = await getOrderById(env.DB, orderId);
    // The order as the list shows it (admin.js redraws its row from it), costs left out as in getOrders.
    return jsonResponse({ status: "ok", orderId, order: updated ? orderCostsFor_([updated])[0] : null });
  }

  // The order as it was, for the audit entry of its void.
  const voidSnapshot_ = (o, reason) => ({ customerName: o.customerName, contact: o.contact,
    total: o.total, subtotal: o.subtotal, shippingCost: o.shippingCost,
    discountAmount: o.discountAmount, paymentMethod: o.paymentMethod,
    placedAt: o.placedAt, paid: o.paid, paidAt: o.paidAt, reason,
    items: o.items, payments: o.payments,
    // A discount code's use is given back with the void (db.js voidOrder), so the customer can use it again.
    ...(o.discountCode ? { discountCode: o.discountCode } : {}) });
  const BULK_VOID_CLOSED_ = "Its month is closed. Reopen it under Periods & Export first.";
  // ---- voidOrder / deleteOrder ------------------------------------------------
  // Orders are VOIDED (kept on record, excluded from every report) — never
  // deleted. "deleteOrder" is kept as the action name the admin UI uses.
  if (body.action === "deleteOrder" || body.action === "voidOrder") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }

    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) {
      return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    }
    const existing = await getOrderById(env.DB, orderId);
    if (!existing) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);

    if (existing.voidedAt) return jsonResponse({ status: "error", message: "This order is already voided." }, 400);
    // Voiding doesn't return money. If the customer paid, record the refund
    // first (or refund in Stripe) so the books show the money going back.
    if (Math.round(existing.netReceived * 100) > 0) {
      return jsonResponse({ status: "error", message: `$${existing.netReceived.toFixed(2)} was received on this order. If that payment was entered by mistake, open 💰 Payments and click Void on it, then void the order. If the customer really paid, record the refund (or refund it in Stripe) first.` }, 400);
    }
    // The password again, checked here and not only on the page: the proof the check issued for this order.
    if (!(await actionConfirmed(env, request, "void:" + orderId, body.confirm))) {
      return jsonResponse({ status: "error", code: "confirm_needed", message: "Confirm your password to void this order. If you just did, reload the page and void it again." }, 403);
    }
    // A card page still open for this order (migrations/0093) is closed first, so the customer can't pay a
    // cancelled order. One paid moments ago (its webhook not in yet) stops the void: refund it first.
    // Stripe unreachable: the void goes ahead — a payment that still arrives is flagged for the owner.
    if (await expireCheckoutSession(env, orderId) === "paid") {
      return jsonResponse({ status: "error", message: "The customer has just paid this order by card — it will show under 💰 Payments in a minute. Refund it in Stripe, then void the order." }, 409);
    }
    const orgId = existing.orgId;
    const reason = String(body.reason || "").trim().slice(0, 300) || "Voided by admin";
    const auditErr = await auditStrict({ orgId, orderId, action: "order.voided", detail: voidSnapshot_(existing, reason) });
    if (auditErr) return auditErr;
    await voidOrder(env.DB, orderId, reason);
    try { await revokeOrderDownloads(env.DB, orderId); } catch (e) { /* digital products (migrations/0086): none to revoke */ }
    return jsonResponse({ status: "ok", orderId, voided: true });
  }

  // ---- getStaleUnpaidOrders — Home's flag: orders still unpaid a week after they were placed, every shop ----
  // Oldest first, at most OPEN_ORDERS_MAX (`count`: how many in all). `cantVoid`: why one can't be voided with the others.
  if (body.action === "getStaleUnpaidOrders") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const ids = await listStaleUnpaidIds(env.DB);
    const [loaded, orgs, closed, tz] = await Promise.all([getOrdersByIds(env.DB, ids.slice(0, OPEN_ORDERS_MAX)), getAllOrgs(env.DB), getClosedPeriods(env.DB), bizZone_()]);
    const names = Object.fromEntries(orgs.map(o => [o.orgId, o.name])), shut = new Set(closed.map(c => c.month));
    const refusal = new Map(loaded.map(o => [o.orderId, bulkVoidRefusal(o) || (shut.has(monthOf(o.placedAt, tz)) ? BULK_VOID_CLOSED_ : "")]));
    return jsonResponse({ status: "ok", count: ids.length, more: ids.length > loaded.length, days: STALE_UNPAID_DAYS,
      orders: orderCostsFor_(loaded.map(o => ({ ...o, orgName: names[o.orgId] || o.orgId, cantVoid: refusal.get(o.orderId) }))) });
  }

  // ---- bulkVoidOrders — voids several of those together (Home → unpaid orders) ----
  // Only orders that are on that list now; each of the others is left out with why (`skipped`). The same rules as
  // voidOrder: the password again (one proof for the lot), a closed month, a card page still open is closed first,
  // discount codes given back, an audit entry each, and no email. `left`: orders not looked at yet (admin.js
  // postOrdersInGroups_ sends them next).
  if (body.action === "bulkVoidOrders") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const ids = Array.isArray(body.orderIds) ? [...new Set(body.orderIds.filter(id => typeof id === "string" && ORDER_ID_RE.test(id)))] : [];
    if (!ids.length) return jsonResponse({ status: "error", message: "None of those are order numbers." }, 400);
    if (ids.length > BULK_STAGE_MAX) return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${BULK_STAGE_MAX}.` }, 400);
    if (!(await actionConfirmed(env, request, "void-unpaid", body.confirm))) {
      return jsonResponse({ status: "error", code: "confirm_needed", message: "Confirm your password to void these orders. If you just did, reload the page and void them again." }, 403);
    }
    const reason = String(body.reason || "").trim().slice(0, 300) || "Never paid";
    const [stale, loaded, closed, pages, tz] = await Promise.all([listStaleUnpaidIds(env.DB), getOrdersByIds(env.DB, ids), getClosedPeriods(env.DB), getOpenCheckoutSessions(env.DB, ids), bizZone_()]);
    const waiting = new Set(stale), byId = new Map(loaded.map(o => [o.orderId, o])), shut = new Set(closed.map(c => c.month));
    const skipped = [], take = [], left = [];
    let calls = 0;
    for (const id of ids) {
      const o = byId.get(id);
      const why = !o ? "That order wasn't found." : o.voidedAt ? "It is already voided." : bulkVoidRefusal(o)
        || (!waiting.has(id) ? "It isn't on the list of unpaid orders any more." : shut.has(monthOf(o.placedAt, tz)) ? BULK_VOID_CLOSED_ : "");
      if (why) { skipped.push({ orderId: id, reason: why }); continue; }
      if (pages[id]) {
        if (calls + EXPIRE_SESSION_CALLS > BULK_VOID_STRIPE_CALLS) { left.push(id); continue; }
        calls += EXPIRE_SESSION_CALLS;
        if (await expireCheckoutSession(env, id, pages[id]) === "paid") { skipped.push({ orderId: id, reason: "The customer has just paid it by card." }); continue; }
      }
      take.push(o);
    }
    const voided = take.length ? await voidStaleUnpaidOrders(env.DB, take.map(o => ({ orderId: o.orderId, orgId: o.orgId, detail: { ...voidSnapshot_(o, reason), together: true } })),
      { reason, actor: adminActor(request), ip: clientIp }) : [];
    for (const o of take) if (!voided.includes(o.orderId)) skipped.push({ orderId: o.orderId, reason: "It just changed, so it was left alone." });
    return jsonResponse({ status: "ok", voided, skipped, left });
  }

  // ---- updateCustomerInfo — admin edits name/email/phone/address on orders ---
  if (body.action === "updateCustomerInfo") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;

    if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
    const orderIds = Array.isArray(body.orderIds) ? body.orderIds.filter(id => ORDER_ID_RE.test(id)) : [];
    if (!orderIds.length) return jsonResponse({ status: "error", message: "None of those are order numbers." }, 400);
    if (orderIds.length > BULK_ORDERS_MAX) return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${BULK_ORDERS_MAX}.` }, 400);

    // Only apply fields that were explicitly supplied (null = clear, undefined = skip).
    const updates = {};
    if (body.customerName !== undefined) updates.customerName = body.customerName === null ? "" : String(body.customerName).slice(0, 200);
    if (body.contact      !== undefined) updates.contact      = body.contact      === null ? "" : String(body.contact).slice(0, 200);
    if (body.phone        !== undefined) updates.phone        = body.phone        === null ? "" : String(body.phone).slice(0, 50);
    if (body.addressLine  !== undefined) updates.addressLine  = body.addressLine  === null ? "" : String(body.addressLine).slice(0, 300);

    if (!Object.keys(updates).length) return jsonResponse({ status: "error", message: "There's nothing to change." }, 400);

    await updateOrdersCustomerInfo(env.DB, orderIds, updates);
    audit({ orgId: body.org, orderId: orderIds.length === 1 ? orderIds[0] : null,
      action: "order.customer_updated", detail: { orderIds, fields: Object.keys(updates) } });
    return jsonResponse({ status: "ok", updated: orderIds.length });
  }

  // A discount code on a Local sale (web and desktop): the email it is checked against — the picked customer's, else
  // the contact typed when it is an email address ("" when neither: a code for one person then can't be used).
  const localSaleCodeEmail_ = async (b) => {
    const cid = customerIdOf_(b.customerId);
    if (cid) {
      const got = await getCustomer(env.DB, cid);
      if (got && got.customer && got.customer.email) return String(got.customer.email).trim().toLowerCase();
    }
    const contact = String(b.contact == null ? "" : b.contact).trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) ? contact.slice(0, 200) : "";
  };

  // ---- checkLocalSaleCode — the Local sale window's Apply: is this code good for these goods (and customer)? ----
  // The window shows the answer only; createLocalSale checks the code again against the goods as it prices them.
  if (body.action === "checkLocalSaleCode") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.org || typeof body.org !== "string") return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
    if (typeof body.code !== "string" || !body.code.trim() || body.code.length > 64) return jsonResponse({ status: "error", message: "Enter a code." }, 400);
    if (customerIdOf_(body.customerId) === false) return jsonResponse({ status: "error", message: "That customer isn't valid. Pick one from the list." }, 400);
    const subtotal = Number(body.subtotal);
    if (!Number.isFinite(subtotal) || subtotal < 0 || subtotal > 10000000) return jsonResponse({ status: "error", message: "Add the items first." }, 400);
    // `others`: the codes already applied to this sale (phase 6) — the shop's rule (one code, or several) and the same
    // code twice are checked against them, and the answer's `combined` is what they all take off together.
    const others = codeOthersOf_(body.others);
    if (others === null) return jsonResponse({ status: "error", message: "Those codes aren't valid." }, 400);
    // `shipping` (dollars, optional): the sale's shipping charge, so a free-shipping code can say what it takes off.
    const shipping = body.shipping == null || body.shipping === "" ? 0 : Number(body.shipping);
    if (!Number.isFinite(shipping) || shipping < 0 || shipping > 10000) return jsonResponse({ status: "error", message: "The shipping charge must be between $0 and $10,000." }, 400);
    const r = await checkDiscountCode(env.DB, { code: body.code.trim(), orgId: body.org, email: await localSaleCodeEmail_(body), subtotal, shipping, today: await localToday(env), others });
    if (!r || r.notReady) return jsonResponse({ status: "error", message: "Discount codes need the latest database update. Apply the migrations, then try again." }, 503);
    // (`code` stays the code's object, as the Local sale window reads it; the storefront's answer has its text.)
    return jsonResponse(r.ok ? { ...codeCheckAnswer_(r), ok: true, code: r.code } : { status: "ok", ok: false, reason: r.reason });
  }

  // ---- createLocalSale — admin records an in-person / local sale -------------
  if (body.action === "createLocalSale") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    // Paid records a payment and Delivered sets a step: what Mark as paid and the step menu need on their own.
    if (body.paid && !can_("orders.payments", "edit")) return forbidden_("Your role can't record payments. Ask an admin.");
    if (body.delivered) { const no = stageDenied_("delivered"); if (no) return no; }
    // Pay on delivery (migrations/0105): its own permission, and only where the shop allows it (Local sale counts
    // even when it's limited to local sales).
    if (body.payOnDelivery && !can_("orders.payOnDelivery", "edit")) return forbidden_("Your role can't set orders to pay on delivery. Ask an admin.");
    if (body.payOnDelivery && body.paid) return jsonResponse({ status: "error", message: "Choose Paid or Pay on delivery, not both." }, 400);
    // Net 30 with a PO (migrations/0121): its own permission (orders.terms) and only where the shop takes it. A PO typed
    // here is staff's, so it counts at once: the sale is cleared for work while it is still owed.
    const saleNet30 = body.net30 === true;
    const saleDays = termsDaysOf_(body.termsDays), salePo = poNumberOf_(body.poNumber);
    if (saleNet30 && !can_("orders.terms", "edit")) return forbidden_("Your role can't set Net 30 terms. Ask an admin.");
    if (saleNet30 && (body.paid || body.payOnDelivery)) return jsonResponse({ status: "error", message: "Choose one of Paid, Pay on delivery or Net 30." }, 400);
    if (saleDays.error) return jsonResponse({ status: "error", message: saleDays.error }, 400);
    if (salePo.error) return jsonResponse({ status: "error", message: salePo.error }, 400);
    if (!saleNet30 && (salePo.value || saleDays.value != null)) return jsonResponse({ status: "error", message: "Tick Net 30 to give the sale a PO number or terms." }, 400);
    // Customer-supplied garments: a line marked as the customer's own is decoration on their garments — no blank, no
    // stock (db.js insertOrder) — and needs the feature on.
    if (Array.isArray(body.items) && body.items.some(it => it && it.customerOwned === true) && !ownGarmentsOn_()) return ownGarmentsLineOff_();
    // The customer picked on the form (migrations/0108). Picking one can make the sale tax-exempt, so it needs
    // the Customers page's own permission, not only the sale's.
    const saleCustomerId = customerIdOf_(body.customerId);
    if (saleCustomerId === false) return jsonResponse({ status: "error", message: "That customer isn't valid. Pick one from the list." }, 400);
    if (saleCustomerId && !can_("customers.records", "read")) return forbidden_("Your role can't pick a customer for a sale. Ask an admin.");
    { const locked = await periodGuard(body); if (locked) return locked; }

    const org = body.org;
    if (!org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
    if (body.payOnDelivery && !(await getPayOnDeliveryRule(env.DB, org)).allowed) {
      return jsonResponse({ status: "error", message: "Payment on delivery isn't allowed for this shop (Global settings and Shop settings → Payment methods)." }, 409);
    }
    if (saleNet30 && !(await net30AllowedFor_(env.DB, await getOrgById(env.DB, org)))) return jsonResponse({ status: "error", message: NET30_OFF_MSG_ }, 409);
    // Bulk sales (migrations/0109): staff record up to STAFF_MAX_LINES lines of up to STAFF_MAX_LINE_QTY pieces — a
    // team order of hundreds. The storefront keeps its own, smaller limits (lineQty in db.js).
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > STAFF_MAX_LINES) {
      return jsonResponse({ status: "error", message: body.items && body.items.length > STAFF_MAX_LINES ? `A sale can have at most ${STAFF_MAX_LINES} lines.` : "Those items aren't valid." }, 400);
    }
    const saleQty = (it) => Math.max(1, Math.min(STAFF_MAX_LINE_QTY, Math.round(Number(it && it.qty) || 1)));
    // Quantity breaks: the pieces of each product across the whole sale (every size, color and version line of it).
    const saleBreakQty = orderBreakQty_(body.items.map(it => ({ ...it, qty: saleQty(it) })));

    let pricedItems;
    let subtotal = 0;
    const lookups = priceLookups();   // the shop's published catalog, read once for every line
    try {
      pricedItems = await Promise.all(
        body.items.map(async (it) => {
          const qty = saleQty(it);
          const breakQty = saleBreakQty.get(it.productId) || qty;
          // A custom unit price overrides the catalog price. Over a product's own price it is a discount, so it needs
          // Payments Edit, as on a quote; without it the product is priced as usual, and a different price is refused.
          const rawCustom = it.customUnitPrice !== undefined ? parseFloat(it.customUnitPrice) : NaN;
          const isCustomItem = it.productId === "__custom__";
          const typedPrice = !isNaN(rawCustom) && rawCustom >= 0;
          const hasCustom = typedPrice && (isCustomItem || can_("orders.payments", "edit"));
          if (isCustomItem && !hasCustom) {
            throw Object.assign(new Error("Custom items require a unit price."), { userFacing: true });
          }
          if (isCustomItem && !String(it.name || "").trim()) {
            throw Object.assign(new Error("Custom items require a description."), { userFacing: true });
          }
          let lineSurchargeCents = 0;
          let unitPrice, personalizationFee, lineConfig, catalogName = "", catalogType = "";
          // The customer's own design on a plain product (migrations/0054), ticked in the window: the line gets the
          // design's entry with no file yet (attached with Files on the order) and its add-on. On a product with
          // choices it is one of the location picks in it.config instead.
          const custom = !isCustomItem && it.customDesign === true ? { [CUSTOM_PLAIN_LOCATION]: null } : undefined;
          if (hasCustom) {
            // For catalog products: the product and its choices (garment color, a graphic at each location) are
            // checked as for any sale, and the line keeps the choices — production makes it from them — but the
            // price typed in replaces the catalog's. For __custom__ items: no catalog lookup needed.
            if (!isCustomItem) {
              const v = await priceItem(env.DB, org, it.productId, it.size, qty, false, it.config, { lookups, custom, cart: body.items });
              catalogName = v.name; catalogType = v.type; lineConfig = v.config;
            }
            unitPrice = rawCustom;
            personalizationFee = 0;
          } else {
            const priced = await priceItem(env.DB, org, it.productId, it.size, qty, !!it.personalized, it.config, { lookups, custom, breakQty, cart: body.items });
            ({ unitPrice, personalizationFee } = priced);
            if (typedPrice && Math.abs(unitPrice - rawCustom) >= 0.005) throw Object.assign(new Error("Your role can't set a custom price. Ask an admin."), { forbidden: true });
            lineConfig = priced.config;
            catalogName = priced.name; catalogType = priced.type;
            lineSurchargeCents = (Number(priced.surchargeCents) || 0) * qty;   // migrations/0132
          }
          const lineTotal = (unitPrice + personalizationFee) * qty;
          subtotal += lineTotal;
          return {
            // A catalog line's name and type come from the catalog (with a version's label — "Club Tee
            // (Long sleeve)"), as on a storefront order; only a custom line names itself.
            productId: it.productId, name: isCustomItem ? String(it.name).slice(0, 200) : (catalogName || it.name), type: isCustomItem ? String(it.type || "custom").slice(0, 50) : String(catalogType || it.type || ""), size: String(it.size || ""),
            qty, unitPrice, personalized: hasCustom ? false : !!it.personalized,
            persName: String(it.persName || "").slice(0, 200),
            personalizationFee, lineTotal,
            ...(lineConfig ? { config: lineConfig } : {}),
            ...(lineSurchargeCents > 0 ? { surchargeCents: lineSurchargeCents } : {}),
            // Custom lines choose their own taxability; catalog lines use the product's.
            ...(isCustomItem ? { taxable: it.taxable !== false } : {}),
            // The customer's own garment (phase 7): priced as any line (the price is the decoration), never a blank or stock.
            ...(it.customerOwned === true ? { customerOwned: true } : {}),
          };
        })
      );
    } catch (e) {
      if (e && e.forbidden) return forbidden_(e.message);
      if (!e || !e.userFacing) console.error("Local sale pricing failed:", e);
      return jsonResponse({ status: "error", message: e && e.userFacing ? e.message : "These items couldn't be priced. Try again." }, 400);
    }

    const orgPrefix = org.replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase() || "ORD";
    // One sale per Save (review #33): the form's key, made when it opens, names the order, so a double click, a
    // retry after a lost answer or a second tab finds the order the first request made instead of making another.
    // Without a key (older pages, scripts) the number is random, as before.
    const saleKey = requestKeyOf(body, "localSale");
    const orderId = saleKey
      ? orgPrefix + "-LS-" + String(body.requestId).replace(/[^A-Za-z0-9]/g, "").slice(0, 20).toUpperCase()
      : orgPrefix + "-" + Date.now().toString(36).toUpperCase() + "-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
    const madeAlready = async () => !!(await env.DB.prepare("SELECT 1 AS x FROM orders WHERE orderId = ?").bind(orderId).first());
    if (saleKey && await madeAlready()) return jsonResponse({ status: "ok", orderId, repeated: true });

    // When the sale happened (a date and time, or a bare date = that day; default now): the order date, and —
    // ticked — when it was paid and handed over, and its stock lines pulled.
    const saleTime = actionTime(body, "placedAt");
    if (saleTime && saleTime.error) return jsonResponse({ status: "error", message: saleTime.error }, 400);
    const placedAt = saleTime ? saleTime.at : new Date().toISOString();
    const order = {
      orderId,
      orgId: org,
      customerName: String(body.customerName || "Local Sale").slice(0, 200),
      contact:       String(body.contact       || "").slice(0, 200),
      // Not stored on the order (it has no phone column unless shipped): a customer made from this sale keeps it.
      phone:         String(body.phone         || "").trim().slice(0, 50),
      paymentMethod: String(body.paymentMethod || "").slice(0, 50),
      subtotal, shippingCost: 0, total: subtotal,
      shippingMethod: "", shippingAddress: null, totalWeightOz: 0,
      placedAt,
    };
    if (body.shippingAddress && typeof body.shippingAddress === "object") {
      // Same whitelist + state-vs-ZIP check as storefront orders (the state decides sales tax).
      const ac = cleanShippingAddress(body.shippingAddress, (await getLocaleSettings(env.DB)).country);
      if (ac.error) return jsonResponse({ status: "error", message: ac.error }, 400);
      order.shippingAddress = ac.address;
    }
    // Ship this order: the shipping charge (dollars, part of what the customer owes — shipping is never
    // taxed) and how it goes ("UPS Ground"; the carrier also picks the tracking link and lookup).
    // Either needs an address to ship to.
    const hasShipCost = body.shippingCost !== undefined && body.shippingCost !== null && body.shippingCost !== "";
    const shipMethod = String(body.shippingMethod || "").replace(/\s+/g, " ").trim().slice(0, 100);
    if (hasShipCost || shipMethod) {
      const a = order.shippingAddress;
      if (!a || !a.line1 || !a.city || !a.zip) return jsonResponse({ status: "error", message: "A shipping charge or method needs the address to ship to." }, 400);
      const cost = hasShipCost ? Number(body.shippingCost) : 0;
      if (!Number.isFinite(cost) || cost < 0 || cost > 10000) return jsonResponse({ status: "error", message: "The shipping charge must be between $0 and $10,000." }, 400);
      order.shippingCost = cost;
      order.shippingMethod = shipMethod;
      order.total = subtotal + cost;
    }

    // Reorder (phase 6): the order this sale copies (the window was filled from getOrderForReorder). Kept on the new
    // order (orders.reorderOf) so the two are linked; it has to be one of this shop's.
    if (body.reorderOf != null && body.reorderOf !== "") {
      const from = typeof body.reorderOf === "string" ? body.reorderOf.trim() : "";
      if (!ORDER_ID_RE.test(from)) return jsonResponse({ status: "error", message: "That order can't be copied." }, 400);
      const was = await env.DB.prepare("SELECT orgId FROM orders WHERE orderId = ?").bind(from).first();
      if (!was || was.orgId !== org) return jsonResponse({ status: "error", message: "That order can't be copied." }, 400);
      order.reorderOf = from;
    }

    // Gift cards (migrations/0120) are payments: asked for here and checked before anything is claimed, spent right after
    // the order is saved (below), up to what is owed.
    const wantedCards = giftCardsOf_(body);
    if (wantedCards.error) return jsonResponse({ status: "error", message: wantedCards.error }, 400);
    if (wantedCards.cards.length) {
      if (!can_("orders.payments", "edit")) return forbidden_("Your role can't record payments. Ask an admin.");
      if (!(await giftCardsAvailable_(null))) return jsonResponse({ status: "error", message: GIFT_CARDS_OFF_MSG_ }, 400);
    }

    // Discount codes (migrations/0115; several since phase 6), as at the storefront's checkout: each checked again against
    // the goods as priced above and the customer's email, then together (percents add up, amounts come off what is left,
    // free shipping once: db.js planDiscountCodes), then one use of each claimed for this order id just before the
    // insert — all or none — and given back if the insert fails. Booked like a manual discount (order.discount).
    let discountUse = null;
    const wantedCodes = discountCodesOf_(body);
    if (wantedCodes.error) return jsonResponse({ status: "error", message: wantedCodes.error }, 400);
    if (wantedCodes.codes.length) {
      if (!featureOn("discounts")) return featureOffResponse("discounts", featureLabel_("discounts"));
      const codeEmail = await localSaleCodeEmail_(body);
      const got = await resolveDiscountCodes_(env.DB, { codes: wantedCodes.codes, orgId: org, email: codeEmail, goodsCents: Math.round(subtotal * 100),
        shippingCents: Math.round((Number(order.shippingCost) || 0) * 100), today: await localToday(env) });
      if (got.notReady) return jsonResponse({ status: "error", message: "Discount codes need the latest database update. Apply the migrations, then try again." }, 503);
      if (got.error) return jsonResponse({ status: "error", message: got.error }, 400);
      const claim = await claimResolvedCodes_(env.DB, orderId, codeEmail, got);
      if (!claim || !claim.ok) {
        if (saleKey && await madeAlready()) return jsonResponse({ status: "ok", orderId, repeated: true });
        return jsonResponse({ status: "error", message: (claim && claim.reason) || "This code has reached its limit." }, 400);
      }
      discountUse = { ...got, claimedHere: !claim.already };
      order.discount = { cents: got.goodsOffCents, note: got.note, ...(got.shippingOffCents ? { shippingCents: got.shippingOffCents } : {}) };
    }

    // Lines for stocked products come out of the shop's finished stock (migrations/0060) — handed over
    // now, so they're pulled at once.
    try {
      await insertOrder(env.DB, order, pricedItems, { fillFromStock: true, handedOver: true, lookups, ...(saleCustomerId ? { customerId: saleCustomerId } : {}) });
    } catch (e) {
      // Two requests with the same key at the same moment: the order and its lines go in as one batch, so the
      // second fails whole on the order number and the first one's order is the sale (and the code's use is its).
      if (saleKey && await madeAlready()) return jsonResponse({ status: "ok", orderId, repeated: true });
      if (discountUse && discountUse.claimedHere) {
        try { await releaseDiscountCodeUse(env.DB, orderId, new Date().toISOString()); }
        catch (re) { console.error("Giving back a discount code's use failed for", orderId, re); }
      }
      throw e;
    }
    await pullStockLines(env.DB, orderId, placedAt);

    // Gift cards typed in the window pay part or all of what is owed (after the codes, the shipping and the tax); the
    // rest is settled by Paid below, if ticked. A card that is refused is reported and the sale still stands.
    let cardResults = [];
    if (wantedCards.cards.length) cardResults = await redeemOrderGiftCards_(env.DB, { orderId, cards: wantedCards.cards, by: String(adminActor(request) || "").slice(0, 200) });

    // Shop news and discounts (migrations/0117): the Local sale's box, for the customer's email (picked or typed).
    if (typeof body.marketingOptIn === "boolean" && featureOn("emailCampaigns")) {
      try { const em = await localSaleCodeEmail_(body); if (em) await setMarketingChoice(env.DB, em, body.marketingOptIn, "checkout"); }
      catch (e) { console.error("Saving the marketing choice failed for", orderId, e); }
    }

    if (body.paid)      await settleOrderBalance(env.DB, orderId,
                          "Local sale" + (order.paymentMethod ? " (" + order.paymentMethod + ")" : ""), placedAt, saleKey);
    if (body.payOnDelivery) await setOrderPayOnDelivery(env.DB, orderId, true);
    // Net 30: the days (blank = the customer's own, else the usual) and the PO, typed by staff — so accepted at once.
    // The sale is already made: should this fail it is logged and the answer says so, to set them on the order.
    let termsNotSaved = false;
    if (saleNet30) {
      try {
        const r = await setOrderTerms(env.DB, orderId, { net30: true, ...(saleDays.value != null ? { termsDays: saleDays.value } : {}),
          ...(salePo.value ? { poNumber: salePo.value, accept: true } : {}), by: String(adminActor(request) || "").slice(0, 200), typedByCustomer: false });
        if (r && r.error) throw new Error(r.error);
      } catch (e) { termsNotSaved = true; console.error("Net 30 terms weren't saved on local sale", orderId, e); }
    }
    if (body.delivered) await setFulfillmentStage(env.DB, orderId, "delivered", { at: placedAt });
    // Gift cards that leave the sale paid: its downloads go out, as when a payment pays an order in full (redeemGiftCard).
    if (cardResults.some(c => c.ok)) { const after = await getOrderById(env.DB, orderId); if (after && after.paid) await deliverDigital_(orderId); }

    audit({ orgId: org, orderId, action: "order.created_local_sale",
      detail: { customerName: order.customerName, total: subtotal, paid: !!body.paid, payOnDelivery: !!body.payOnDelivery, items: pricedItems.length, ...(saleCustomerId ? { customerId: saleCustomerId } : {}),
        ...(saleNet30 ? { net30: true, ...(salePo.value ? { poNumber: salePo.value } : {}), ...(saleDays.value != null ? { termsDays: saleDays.value } : {}), ...(termsNotSaved ? { termsNotSaved: true } : {}) } : {}),
        ...(pricedItems.some(it => it.customerOwned) ? { customerOwnedLines: pricedItems.filter(it => it.customerOwned).length } : {}),
        ...(discountUse ? { discountCode: discountUse.names.join(", "), discountCodes: discountUse.names, discount: discountUse.goodsOffCents / 100,
          ...(discountUse.shippingOffCents ? { shippingDiscount: discountUse.shippingOffCents / 100 } : {}) } : {}),
        ...(order.reorderOf ? { reorderOf: order.reorderOf } : {}),
        ...(cardResults.some(c => c.ok) ? { giftCards: cardResults.filter(c => c.ok).map(c => ({ last4: c.last4, amount: c.taken })) } : {}) } });
    return jsonResponse({ status: "ok", orderId, ...(cardResults.length ? { giftCards: cardResults } : {}),
      ...(termsNotSaved ? { warning: "The sale was saved, but its Net 30 terms weren't. Set them on the order (Terms)." } : {}) });
  }

  // ---- Customer records (migrations/0108): the Customers page, the Local sale picker, an order's customer ----
  // Orders link to a customer record (orders.customerId). db.js does the work; here are the checks, who may, and
  // the audit log. A customer's row as stored, for those checks and the log's before / after.
  const customerRow_ = (id) => env.DB.prepare("SELECT * FROM customers WHERE id = ?").bind(id).first();
  // Deploys and migrations aren't atomic: until 0108 has run there is no customers table, and these actions say so
  // instead of failing with a database error.
  const customersReady_ = async (run) => {
    try { return await run(); }
    catch (e) {
      if (!/no such table: customers|no such column: (\w+\.)?customerId/i.test(String(e && e.message))) throw e;
      return jsonResponse({ status: "error", message: "Customers aren't ready yet: the database is still being updated. Try again in a minute." }, 503);
    }
  };
  const customerNotFound_ = () => jsonResponse({ status: "error", message: "That customer wasn't found." }, 404);
  const customerMergedAway_ = () => jsonResponse({ status: "error", message: "That customer was merged into another one. Open that one instead." }, 400);

  // ---- listCustomers — the Customers list, and the search behind every customer picker ----
  if (body.action === "listCustomers") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const whole = (v, min, dflt) => Number.isInteger(Number(v)) && Number(v) >= min && v !== "" && v != null && typeof v !== "boolean" ? Number(v) : dflt;
    return customersReady_(async () => {
      const got = await listCustomers(env.DB, { q: typeof body.q === "string" ? body.q.trim().slice(0, 200) : "", includeArchived: body.includeArchived === true,
        limit: Math.min(200, whole(body.limit, 1, 50)), offset: whole(body.offset, 0, 0) });
      // The Net 30 terms' default days (Global settings → Net 30 terms), for the "Net N" tag of a customer with none of their own.
      let defaultDays = 30;
      try { defaultDays = (await getTerms(env.DB)).defaultDays; } catch (_) { /* the usual 30 */ }
      return jsonResponse({ status: "ok", customers: got.customers, total: got.total, defaultDays });
    });
  }

  // ---- getCustomer — one customer, their orders (every shop's) and what they come to ----
  // The orders' totals, payments and balances follow the Orders page's rule: only for a role with orders.payments Read
  // (customerMoneyFor_).
  if (body.action === "getCustomer") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = customerIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That customer isn't valid." }, 400);
    return customersReady_(async () => {
      const got = await getCustomer(env.DB, id);
      if (!got) return customerNotFound_();
      // Whether they asked for no marketing email (migrations/0117), for the customer page's tick.
      let marketing = { optedOut: false };
      try { if (got.customer && got.customer.email && typeof getMarketingChoice === "function") marketing = await getMarketingChoice(env.DB, got.customer.email); }
      catch (e) { marketing = { optedOut: false }; }
      let defaultDays = 30;   // as listCustomers: the "Net N" tag's days for a customer with none of their own
      try { defaultDays = (await getTerms(env.DB)).defaultDays; } catch (_) { /* the usual 30 */ }
      return jsonResponse({ status: "ok", customer: got.customer, ...customerMoneyFor_(got), marketing, defaultDays });
    });
  }

  // ---- saveCustomer — add a customer, or change one (body.id) ----
  // A field left out of a change keeps what it had. The tax exemption (exempt, certificate, expiry) decides whether
  // sales tax is charged on the customer's next orders, so changing any of it needs Full and is written to the audit
  // log before it is saved; if that row can't be written, nothing is saved.
  if (body.action === "saveCustomer") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = customerIdOf_(body.id);
    if (id === false) return jsonResponse({ status: "error", message: "That customer isn't valid." }, 400);
    return customersReady_(async () => {
      // A new customer reads the table too, so a database without migrations/0108 answers 503 before the
      // exemption's audit row is written, not after.
      const beforeRow = id ? await customerRow_(id) : (await env.DB.prepare("SELECT id FROM customers LIMIT 1").first(), null);
      if (id && !beforeRow) return customerNotFound_();
      if (beforeRow && beforeRow.mergedIntoId != null) return customerMergedAway_();
      const before = customerAuditView_(beforeRow);   // a new customer starts from blanks
      const input = id ? { id } : {};
      for (const [k, max] of CUSTOMER_TEXT_FIELDS_) input[k] = body[k] === undefined ? before[k] : String(body[k] == null ? "" : body[k]).slice(0, max);
      if (body.address !== undefined && body.address !== null && (typeof body.address !== "object" || Array.isArray(body.address))) {
        return jsonResponse({ status: "error", message: "That address isn't valid." }, 400);
      }
      input.address = body.address === undefined ? before.address : body.address;
      if (!input.name.trim() && !input.company.trim()) return jsonResponse({ status: "error", message: "Enter a name or a company." }, 400);
      input.taxExempt = body.taxExempt === undefined ? before.taxExempt : body.taxExempt === true || body.taxExempt === 1;
      input.taxExemptCertificate = body.taxExemptCertificate === undefined ? before.taxExemptCertificate : String(body.taxExemptCertificate == null ? "" : body.taxExemptCertificate).trim().slice(0, 200);
      const expires = body.taxExemptExpires === undefined ? (before.taxExemptExpires || "") : String(body.taxExemptExpires == null ? "" : body.taxExemptExpires).trim();
      if (expires && !(/^\d{4}-\d{2}-\d{2}$/.test(expires) && !isNaN(new Date(expires + "T12:00:00.000Z")) && new Date(expires + "T12:00:00.000Z").toISOString().slice(0, 10) === expires)) {
        return jsonResponse({ status: "error", message: "The exemption's expiry date isn't a valid date." }, 400);
      }
      input.taxExemptExpires = expires;
      // Net 30 (migrations/0121): Allow Net 30 and Terms (days), saved with the customer (db.js saveCustomer checks the
      // days). Left out, they stay as stored; changing them needs Full on Customers, as the page says (checked once, here,
      // before the exemption's audit row). 1 counts as true, so a role without Full resending it as stored is no change.
      if (body.allowNet30 !== undefined) input.allowNet30 = body.allowNet30 === true || body.allowNet30 === 1;
      if (body.termsDays !== undefined) input.termsDays = body.termsDays;
      {
        const wasAllow = !!(beforeRow && Number(beforeRow.allowNet30)), wasDays = beforeRow && beforeRow.termsDays != null ? Number(beforeRow.termsDays) : null;
        const days = body.termsDays === undefined ? wasDays : body.termsDays === null || String(body.termsDays).trim() === "" ? null : Number(String(body.termsDays).trim());
        if (((input.allowNet30 !== undefined && input.allowNet30 !== wasAllow) || days !== wasDays) && !can_("customers.records", "full")) {
          return forbidden_("Your role can't change a customer's Net 30 terms. Ask an admin.");
        }
      }
      const exemption = customerChanges_(before, { ...input, taxExemptExpires: expires || null }, CUSTOMER_EXEMPTION_FIELDS_);
      const exemptionChanged = Object.keys(exemption).length > 0;
      if (exemptionChanged) {
        if (!can_("customers.records", "full")) return forbidden_("Your role can't change a customer's tax exemption. Ask an admin.");
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: "customer.exemption_changed",
          detail: { customerId: id || null, name: input.name, company: input.company, changes: exemption } });
        if (auditErr) return auditErr;       // 503 — nothing was changed
      }
      const r = await saveCustomer(env.DB, input);
      if (!r || r.error) {
        // The log already says the exemption changed; it didn't, so the log says that too.
        if (exemptionChanged) audit({ orgId: null, orderId: null, action: "customer.exemption_not_changed", detail: { customerId: id || null, name: input.name, company: input.company, reason: (r && r.error) || "" } });
        return jsonResponse({ status: "error", message: (r && r.error) || "The customer wasn't saved. Try again." }, 400);
      }
      const afterRow = await customerRow_(r.id).catch(() => null);
      const after = customerAuditView_(afterRow || { ...input, addressJson: input.address ? JSON.stringify(input.address) : "" });
      if (r.created) {
        audit({ orgId: null, orderId: null, action: "customer.created",
          detail: { customerId: r.id, name: after.name, company: after.company, email: after.email, phone: after.phone, ...(after.taxExempt ? { taxExempt: true } : {}) } });
      } else {
        // The exemption's change has its own row, written first (above).
        const changes = customerChanges_(before, after, CUSTOMER_PLAIN_FIELDS_);
        // …and Allow Net 30 / Terms (days), as stored before and after (a row that can't be read back says nothing here).
        if (afterRow) Object.assign(changes, customerChanges_(customerTermsView_(beforeRow), customerTermsView_(afterRow), CUSTOMER_TERMS_FIELDS_));
        if (Object.keys(changes).length) audit({ orgId: null, orderId: null, action: "customer.updated", detail: { customerId: r.id, name: after.name, changes } });
      }
      return jsonResponse({ status: "ok", id: r.id, created: !!r.created });
    });
  }

  // ---- setCustomerArchived — archive a customer (off the list and the pickers; their orders stay), or restore ----
  if (body.action === "setCustomerArchived") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = customerIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That customer isn't valid." }, 400);
    if (typeof body.archived !== "boolean") return jsonResponse({ status: "error", message: "Say whether to archive the customer or restore them." }, 400);
    return customersReady_(async () => {
      const row = await customerRow_(id);
      if (!row) return customerNotFound_();
      if (row.mergedIntoId != null) return customerMergedAway_();
      const r = await setCustomerArchived(env.DB, id, body.archived);
      if (!r || r.error) return jsonResponse({ status: "error", message: (r && r.error) || "The customer wasn't changed. Try again." }, 400);
      // Only a real change is logged: archiving an archived customer does nothing.
      if (!!row.archivedAt !== body.archived) audit({ orgId: null, orderId: null, action: body.archived ? "customer.archived" : "customer.restored",
        detail: { customerId: id, name: row.name || "", company: row.company || "" } });
      return jsonResponse({ status: "ok" });
    });
  }

  // ---- mergeCustomers — one customer's orders move to another, and the first record is retired ----
  // It can't be taken back from the page, so it is Full's, and audited first with the record being retired. Every
  // reason db.js would refuse it is checked before that row is written, so the log never names a merge that didn't
  // happen. A tax exemption is not carried over (db.js mergeCustomers).
  if (body.action === "mergeCustomers") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const fromId = customerIdOf_(body.fromId), intoId = customerIdOf_(body.intoId);
    if (!fromId || !intoId) return jsonResponse({ status: "error", message: "Pick the customer to merge and the customer to merge them into." }, 400);
    if (fromId === intoId) return jsonResponse({ status: "error", message: "A customer can't be merged into themselves." }, 400);
    return customersReady_(async () => {
      const [from, into] = await Promise.all([customerRow_(fromId), customerRow_(intoId)]);
      if (!from || !into) return customerNotFound_();
      if (from.mergedIntoId != null || into.mergedIntoId != null) return jsonResponse({ status: "error", message: "One of these customers was already merged into another one." }, 400);
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE customerId = ?").bind(fromId).first();
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "customer.merged",
        detail: { fromId, intoId, from: customerAuditView_(from), into: { name: into.name || "", company: into.company || "", email: into.email || "" }, orders: Number(count && count.n) || 0 } });
      if (auditErr) return auditErr;       // 503 — nothing was changed
      const r = await mergeCustomers(env.DB, { fromId, intoId });
      if (!r || r.error) {
        audit({ orgId: null, orderId: null, action: "customer.merge_not_done", detail: { fromId, intoId, reason: (r && r.error) || "" } });
        return jsonResponse({ status: "error", message: (r && r.error) || "The customers weren't merged. Try again." }, 400);
      }
      return jsonResponse({ status: "ok", moved: Number(r.moved) || 0 });
    });
  }

  // ---- setOrderCustomer — link an order to a customer, or unlink it (customerId null) ----
  // Only whose order it is changes: the order's own name, contact and sales tax stay as they were placed.
  if (body.action === "setOrderCustomer") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    // It is an order that changes hands: a role that can't see orders can't move one by its number.
    if (!can_("orders.details", "read")) return forbidden_("Your role can't change an order's customer. Ask an admin.");
    const orderId = typeof body.orderId === "string" ? body.orderId : "";
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const customerId = customerIdOf_(body.customerId);
    if (customerId === false) return jsonResponse({ status: "error", message: "That customer isn't valid. Pick one from the list." }, 400);
    return customersReady_(async () => {
      const order = await env.DB.prepare("SELECT orgId, customerId FROM orders WHERE orderId = ?").bind(orderId).first();
      if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
      if (customerId) {
        const row = await customerRow_(customerId);
        if (!row) return customerNotFound_();
        if (row.mergedIntoId != null) return customerMergedAway_();
      }
      const r = await setOrderCustomer(env.DB, orderId, customerId);
      if (!r || r.error) return jsonResponse({ status: "error", message: (r && r.error) || "The order's customer wasn't changed. Try again." }, 400);
      const was = order.customerId == null ? null : Number(order.customerId);
      if (was !== customerId) audit({ orgId: order.orgId, orderId, action: "order.customer_linked", detail: { customerId: { from: was, to: customerId } } });
      return jsonResponse({ status: "ok" });
    });
  }

  // ---- Quotes (migrations/0109): the Quotes page ("estimates" in code) ----
  // A quote is for one customer (a customer record), in one shop. Staff build it (draft), send it (the prices and the
  // tax are frozen then), and it is accepted by the customer or converted by staff into an order
  // (convertEstimateToOrder_ above). db.js does the work; here are the checks, who may, and the audit log.
  // Deploys and migrations aren't atomic: until 0109 has run there is no estimates table, and these actions say so.
  const estimatesReady_ = async (run) => {
    try { return await run(); }
    catch (e) {
      if (!/no such table: estimate|no such column: (\w+\.)?qtyBreaksJson/i.test(String(e && e.message))) throw e;
      return jsonResponse({ status: "error", message: "Quotes aren't ready yet: the database is still being updated. Try again in a minute." }, 503);
    }
  };
  const estimateNotFound_ = () => jsonResponse({ status: "error", message: "That quote wasn't found." }, 404);
  const ESTIMATE_STATUSES_ = ["draft", "sent", "changes", "accepted", "converted", "cancelled"];
  // Lines and fields can change while the quote is a draft, or once the customer has asked for changes (a revision).
  const estimateEditable_ = (est) => est.status === "draft" || est.status === "changes";
  // A quote's last day (YYYY-MM-DD): null when none was sent ("" or null clear it), the date, or false when it isn't one.
  const estimateDate_ = (v) => {
    if (v === undefined) return undefined;
    const d = String(v == null ? "" : v).trim();
    if (!d) return null;
    return /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + "T12:00:00.000Z")) && new Date(d + "T12:00:00.000Z").toISOString().slice(0, 10) === d ? d : false;
  };
  // The quote's own fields from a request, as they will be saved: only those sent, or { error }.
  const estimateFieldsOf_ = (b) => {
    const out = {};
    for (const [k, max] of [["title", 200], ["message", 3000], ["internalNote", 2000]]) if (b[k] !== undefined) out[k] = String(b[k] == null ? "" : b[k]).trim().slice(0, max);
    const exp = estimateDate_(b.expiresOn);
    if (exp === false) return { error: "The quote's expiry date isn't a valid date." };
    if (exp !== undefined) out.expiresOn = exp;
    return { fields: out };
  };
  // A quote's lines from saveEstimate, checked and priced: { items } for saveEstimateItems, or { error }. Product lines
  // are priced as a Local sale prices them (priceItem, the shop's published catalog), with quantity breaks counted over
  // every product line of the quote; a typed unit price replaces the catalog's (customPrice). Custom lines name
  // themselves and say whether they're taxed; a fee (setup, digitizing, art, other) is one amount, once.
  const priceEstimateItems_ = async (orgId, raw) => {
    if (!Array.isArray(raw)) return { error: "The quote's lines aren't valid." };
    if (raw.length > STAFF_MAX_LINES) return { error: `A quote can have at most ${STAFF_MAX_LINES} lines.` };
    const qtyOf = (v) => { const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v; return Number.isInteger(n) && n >= 1 && n <= STAFF_MAX_LINE_QTY ? n : null; };
    const moneyOf = (v) => {
      if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n <= 1000000 ? n : null;
    };
    const typed = (v) => v !== undefined && v !== null && v !== "";
    for (const [n, it] of raw.entries()) {
      const at = `Line ${n + 1}: `;
      if (!it || typeof it !== "object" || Array.isArray(it) || !["product", "custom", "fee"].includes(it.kind)) return { error: at + "that kind of line isn't one a quote has." };
      if (it.kind !== "fee" && qtyOf(it.qty) === null) return { error: at + `the quantity must be a whole number from 1 to ${STAFF_MAX_LINE_QTY.toLocaleString("en-US")}.` };
      if (it.kind === "product") {
        if (typeof it.productId !== "string" || !it.productId || it.productId === "__custom__") return { error: at + "pick a product." };
        if (typed(it.customUnitPrice) && moneyOf(it.customUnitPrice) === null) return { error: at + "enter a valid price per piece (0 or more)." };
      } else if (it.kind === "custom") {
        if (!String(it.name || "").trim()) return { error: at + "describe the custom item." };
        if (moneyOf(it.unitPrice) === null) return { error: at + "enter a valid price per piece (0 or more)." };
      } else {
        if (!Object.prototype.hasOwnProperty.call(ESTIMATE_FEE_NAMES_, it.feeKind)) return { error: at + "pick the kind of fee (setup, digitizing, art or other)." };
        if (moneyOf(it.amount) === null) return { error: at + "enter the fee's amount (0 or more)." };
      }
      // "Customer's own garment" (phase 7): a product or custom line decorated on the customer's garments, not a fee.
      if (it.customerOwned === true && it.kind === "fee") return { error: at + "a fee can't be the customer's own garment." };
    }
    if (raw.some(it => it.customerOwned === true) && !ownGarmentsOn_()) return { error: OWN_GARMENTS_OFF_MESSAGE + "." };
    // Quantity breaks: the pieces of each product across the quote's product lines (every size, color and version line).
    const productLines = raw.filter(it => it.kind === "product").map(it => ({ productId: it.productId, qty: qtyOf(it.qty) }));
    const breakQty = orderBreakQty_(productLines);
    // A product line is taxed as an order's would be (insertOrder): by the product's own setting.
    const ids = [...new Set(productLines.map(l => l.productId))];
    const { results: taxRows } = ids.length
      ? await env.DB.prepare("SELECT productId, taxable FROM products WHERE orgId=? AND productId IN (SELECT value FROM json_each(?))").bind(orgId, JSON.stringify(ids)).all()
      : { results: [] };
    const taxableOf = new Map((taxRows || []).map(r => [String(r.productId), !!r.taxable]));
    const lookups = priceLookups();   // the shop's published catalog, read once for every line
    const items = [];
    for (const [n, it] of raw.entries()) {
      if (it.kind === "fee") {
        const amount = moneyOf(it.amount);
        items.push({ kind: "fee", productId: "", name: String(it.name || "").trim().slice(0, 200) || ESTIMATE_FEE_NAMES_[it.feeKind], type: "", size: "", config: null,
          personalized: false, persName: "", feeKind: it.feeKind, qty: 1, unitPrice: amount, listUnitPrice: amount, personalizationFee: 0, customPrice: false,
          taxable: it.taxable !== false });
        continue;
      }
      const qty = qtyOf(it.qty);
      if (it.kind === "custom") {
        const unitPrice = moneyOf(it.unitPrice);
        items.push({ kind: "custom", productId: "", name: String(it.name).trim().slice(0, 200), type: String(it.type || "").slice(0, 80), size: String(it.size || "").slice(0, 40), config: null,
          personalized: false, persName: "", feeKind: "", qty, unitPrice, listUnitPrice: unitPrice, personalizationFee: 0, customPrice: false, taxable: it.taxable !== false,
          customerOwned: it.customerOwned === true });
        continue;
      }
      const custom = typed(it.customUnitPrice) ? moneyOf(it.customUnitPrice) : null;
      const opts = { lookups, breakQty: breakQty.get(it.productId) || qty };
      let priced;
      try {
        // A typed price: the product and its choices are still checked (production makes it from them), as on a Local sale.
        priced = await priceItem(env.DB, orgId, it.productId, it.size, qty, custom === null ? !!it.personalized : false, it.config, opts);
      } catch (e) {
        if (!e || !e.userFacing) { console.error("Quote pricing failed:", e); return { error: `Line ${n + 1}: couldn't price it. Try again.` }; }
        return { error: `Line ${n + 1}: ${e.message}` };
      }
      const list = Number.isFinite(Number(priced.listUnitPrice)) ? Number(priced.listUnitPrice) : Number(priced.unitPrice) || 0;
      items.push({ kind: "product", productId: it.productId, name: priced.name || it.productId, type: priced.type || "", size: String(it.size || "").slice(0, 40),
        config: priced.config || null, personalized: custom === null ? !!it.personalized : false, persName: String(it.persName || "").slice(0, 200), feeKind: "", qty,
        unitPrice: custom === null ? Number(priced.unitPrice) || 0 : custom, listUnitPrice: custom === null ? list : custom,
        personalizationFee: custom === null ? Number(priced.personalizationFee) || 0 : 0, customPrice: custom !== null,
        taxable: taxableOf.has(it.productId) ? taxableOf.get(it.productId) : true, customerOwned: it.customerOwned === true,
        // The shipping surcharge in the price (migrations/0132), so the order it becomes counts it as shipping. A typed
        // price is the shop's own: no surcharge is counted in it.
        surchargeCents: custom === null ? (Number(priced.surchargeCents) || 0) * qty : 0 });
    }
    return { items };
  };
  // The link's token answers for the customer (accept, ask for changes), so only a role that can edit quotes gets it.
  const estimateAnswer_ = ({ estimate: { token, ...est }, ...got }) => jsonResponse({ status: "ok", estimate: can_("quotes.estimates", "edit") ? { ...est, token } : est, items: got.items, customer: got.customer, totals: got.totals });

  // ---- listEstimates — the Quotes list (and a customer's quotes on their page) ----
  if (body.action === "listEstimates") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const whole = (v, min, dflt) => Number.isInteger(Number(v)) && Number(v) >= min && v !== "" && v != null && typeof v !== "boolean" ? Number(v) : dflt;
    const customerId = customerIdOf_(body.customerId);
    if (customerId === false) return jsonResponse({ status: "error", message: "That customer isn't valid." }, 400);
    if (body.status != null && body.status !== "" && !ESTIMATE_STATUSES_.includes(body.status)) return jsonResponse({ status: "error", message: "That status isn't one a quote has." }, 400);
    const args = { limit: Math.min(200, whole(body.limit, 1, 50)), offset: whole(body.offset, 0, 0) };
    if (typeof body.org === "string" && body.org) args.orgId = body.org;
    if (customerId) args.customerId = customerId;
    if (body.status) args.status = body.status;
    if (typeof body.q === "string" && body.q.trim()) args.q = body.q.trim().slice(0, 200);
    return estimatesReady_(async () => {
      const got = await listEstimates(env.DB, args);
      return jsonResponse({ status: "ok", estimates: got.estimates, total: got.total });
    });
  }

  // ---- getEstimate — one quote: its lines, customer and totals ----
  if (body.action === "getEstimate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = customerIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That quote isn't valid." }, 400);
    return estimatesReady_(async () => {
      const got = await getEstimate(env.DB, id);
      return got ? estimateAnswer_(got) : estimateNotFound_();
    });
  }

  // ---- createEstimate — a new, empty quote for a customer in a shop ----
  // Picking the customer is the Customers page's own permission too, as on a Local sale: their record (and its tax
  // exemption) comes with the quote.
  if (body.action === "createEstimate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!can_("customers.records", "read")) return forbidden_("Your role can't pick a customer for a quote. Ask an admin.");
    const org = typeof body.org === "string" ? body.org : "";
    if (!org) return jsonResponse({ status: "error", message: "Pick the shop the quote is from." }, 400);
    const customerId = customerIdOf_(body.customerId);
    if (!customerId) return jsonResponse({ status: "error", message: "Pick the customer the quote is for." }, 400);
    const f = estimateFieldsOf_(body);
    if (f.error) return jsonResponse({ status: "error", message: f.error }, 400);
    return estimatesReady_(async () => {
      if (!(await getOrgById(env.DB, org))) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      const cust = await customerRow_(customerId);
      if (!cust) return customerNotFound_();
      if (cust.mergedIntoId != null) return customerMergedAway_();
      const r = await createEstimate(env.DB, { orgId: org, customerId, title: f.fields.title || "", message: f.fields.message || "", internalNote: f.fields.internalNote || "",
        expiresOn: f.fields.expiresOn || null, createdBy: String(adminActor(request) || "").slice(0, 200) });
      if (!r || r.error) return jsonResponse({ status: "error", message: (r && r.error) || "The quote wasn't made. Try again." }, 400);
      audit({ orgId: org, orderId: null, action: "estimate.created", detail: { estimateId: r.id, number: r.number, customerId, title: f.fields.title || "" } });
      return jsonResponse({ status: "ok", id: r.id, number: r.number });
    });
  }

  // ---- saveEstimate — a quote's fields and lines; answers the quote as getEstimate does, with its new totals ----
  // Lines change only while it is a draft or the customer has asked for changes. A sent quote takes a save without
  // `items` for its internal note, the one field db.js lets change once the customer has it (setEstimateFields).
  if (body.action === "saveEstimate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = customerIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That quote isn't valid." }, 400);
    const withItems = body.items !== undefined;
    const f = estimateFieldsOf_(body);
    if (f.error) return jsonResponse({ status: "error", message: f.error }, 400);
    // The discount codes typed on the quote (phase 6): a list, each checked when it is sent and claimed when it becomes an
    // order. Only the format and the shop's one-or-several rule are checked here; the page checked each against the goods
    // (checkLocalSaleCode) as it was added. `discountCode` (one) is taken as a list of one.
    let quoteCodes = null;
    if (body.discountCodes !== undefined || body.discountCode !== undefined) {
      const listed = discountCodesOf_({ discountCodes: body.discountCodes === undefined ? [] : body.discountCodes, discountCode: body.discountCode });
      if (listed.error) return jsonResponse({ status: "error", message: listed.error }, 400);
      quoteCodes = listed.codes;
      if (quoteCodes.length && !featureOn("discounts")) return featureOffResponse("discounts", featureLabel_("discounts"));
      if (quoteCodes.length > 1 && !(await getDiscountRules(env.DB)).multiple) return jsonResponse({ status: "error", message: "Only one discount code can be used on an order." }, 400);
    }
    return estimatesReady_(async () => {
      const got = await getEstimate(env.DB, id);
      if (!got) return estimateNotFound_();
      const est = got.estimate;
      const codesBefore = (Array.isArray(est.discountCodes) ? est.discountCodes : []).map(c => String(c).toUpperCase());
      const codesChange = quoteCodes !== null && JSON.stringify(quoteCodes.map(c => c.toUpperCase())) !== JSON.stringify(codesBefore);
      // A price typed over the catalog's is a discount: what a custom price needs elsewhere (Payments). Only a NEW or
      // CHANGED one: the page sends every hand-priced line back with each save (a quantity, another line removed), and a
      // price someone allowed set stays the quote's — each stored hand price (product and amount) covers one line sent.
      if (withItems && Array.isArray(body.items) && !can_("orders.payments", "edit")) {
        const kept = (got.items || []).filter(it => it.kind === "product" && it.customPrice).map(it => ({ productId: it.productId, unitPrice: Number(it.unitPrice) }));
        const newPrice = body.items.some(it => {
          if (!it || it.kind !== "product" || it.customUnitPrice === undefined || it.customUnitPrice === null || it.customUnitPrice === "") return false;
          const at = kept.findIndex(k => k.productId === it.productId && Math.abs(k.unitPrice - Number(it.customUnitPrice)) < 0.005);
          if (at < 0) return true;
          kept.splice(at, 1);
          return false;
        });
        if (newPrice) return forbidden_("Your role can't set a custom price. Ask an admin.");
      }
      if (!estimateEditable_(est) && (codesChange || !(est.status === "sent" && !withItems))) {
        return jsonResponse({ status: "error", message: est.status === "sent" ? "This quote was sent: its lines can't change unless the customer asks for changes. Cancel it and make a new one instead."
          : est.status === "converted" ? "This quote is already an order." : est.status === "cancelled" ? "This quote was cancelled." : "The customer accepted this quote: it can't change now." }, 409);
      }
      let priced = null;
      if (withItems) {
        priced = await priceEstimateItems_(est.orgId, body.items);
        if (priced.error) return jsonResponse({ status: "error", message: priced.error }, 400);
      }
      const changes = {};
      for (const [k, v] of Object.entries(f.fields)) {
        const was = k === "expiresOn" ? (est[k] || null) : (est[k] || "");
        if (was !== v) changes[k] = { from: was, to: v };
      }
      if (Object.keys(changes).length) {
        const r = await setEstimateFields(env.DB, id, Object.fromEntries(Object.keys(changes).map(k => [k, f.fields[k]])));
        if (r && r.error) return jsonResponse({ status: "error", message: r.error }, 409);
      }
      if (priced) {
        const r = await saveEstimateItems(env.DB, id, priced.items);
        if (r && r.error) return jsonResponse({ status: "error", message: r.error }, 409);
      }
      if (codesChange) {
        const r = await setEstimateDiscountCodes(env.DB, id, quoteCodes);
        if (r && r.error) return jsonResponse({ status: "error", message: r.error }, 409);
        changes.discountCodes = { from: codesBefore, to: quoteCodes.map(c => c.toUpperCase()) };
      }
      const after = await getEstimate(env.DB, id);
      if (Object.keys(changes).length || priced) audit({ orgId: est.orgId, orderId: null, action: "estimate.saved",
        detail: { estimateId: id, number: est.number, changes, ...(priced ? { items: priced.items.length, total: { from: got.totals ? got.totals.total : null, to: after && after.totals ? after.totals.total : null } } : {}) } });
      return after ? estimateAnswer_(after) : estimateNotFound_();
    });
  }

  // ---- sendEstimate — email the quote's link to the customer (again, when it was sent before) ----
  // Sending freezes it: its prices stay as they are now and its tax is taken as today's (the shop's and the customer's
  // exemption counting), whatever changes later. Sending again keeps the link (the token) and those prices.
  if (body.action === "sendEstimate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = customerIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That quote isn't valid." }, 400);
    return estimatesReady_(async () => {
      const got = await getEstimate(env.DB, id);
      if (!got) return estimateNotFound_();
      const est = got.estimate;
      if (!["draft", "sent", "changes"].includes(est.status)) {
        return jsonResponse({ status: "error", message: est.status === "converted" ? "This quote is already an order." : est.status === "cancelled" ? "This quote was cancelled." : "The customer accepted this quote: there's nothing to send." }, 409);
      }
      if (!(got.items || []).length) return jsonResponse({ status: "error", message: "Add at least one line before sending the quote." }, 400);
      if (est.expired) return jsonResponse({ status: "error", message: `This quote's last day (${est.expiresOn}) has passed. Set a later expiry date before sending it.` }, 409);
      const typedEmail = String(body.email || "").trim().slice(0, 200);
      const email = typedEmail || String((got.customer && got.customer.email) || "").trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return jsonResponse({ status: "error", message: "Enter the customer's email address to send the quote to." }, 400);
      // The codes on the quote are checked again (phase 6) against the goods and the customer as the quote now stands: a
      // code that has since expired, run out or isn't this customer's stops the send with its reason, so the price the
      // customer is quoted is one the order can still be made at.
      const sendCodes = (Array.isArray(est.discountCodes) ? est.discountCodes : []).map(c => String(c).trim()).filter(Boolean);
      if (sendCodes.length) {
        const chk = await resolveDiscountCodes_(env.DB, { codes: sendCodes, orgId: est.orgId, email: email.toLowerCase(),
          goodsCents: Math.round((Number(got.totals && got.totals.subtotal) || 0) * 100), minGoodsCents: estimateGoodsCents_(got.items), shippingCents: 0, today: await localToday(env) });
        if (chk.notReady) return jsonResponse({ status: "error", message: "Discount codes need the latest database update. Apply the migrations, then try again." }, 503);
        if (chk.error) return jsonResponse({ status: "error", message: chk.error }, 409);
      }
      const org = await getOrgById(env.DB, est.orgId);
      if (!org) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      // A note typed in the Send window is the quote's note to the customer from now on (the page shows it too).
      if (body.message !== undefined && estimateEditable_(est)) {
        const message = String(body.message == null ? "" : body.message).slice(0, 3000);
        if (message !== (est.message || "")) { const r = await setEstimateFields(env.DB, id, { message }); if (r && r.error) return jsonResponse({ status: "error", message: r.error }, 409); }
      }
      // 32 hex characters (122 random bits), as an invoice's link has: unguessable, and kept when sent again unless
      // staff ask for a new link (the earlier one then stops working).
      const newLink = body.newLink === true;
      const token = (!newLink && est.token) || crypto.randomUUID().replace(/-/g, "").toLowerCase();
      // The tax it goes out with: getEstimate's, which is today's for a draft or a revision and, for a quote sent
      // again unchanged, what it was first sent with.
      const taxMode = (got.totals && got.totals.taxMode) || "inclusive";
      const taxRateBps = Number(got.totals && got.totals.taxRateBps) || 0;
      const r = await markEstimateSent(env.DB, id, { sentTo: email, token, taxMode, taxRateBps, newLink });
      if (r && r.error) return jsonResponse({ status: "error", message: r.error }, 409);
      const sent = await getEstimate(env.DB, id);
      const base = org.subdomain ? `https://${org.subdomain}.${rootDomain(env)}` : new URL(request.url).origin;
      const link = `${base}/?estimate=${token}`;
      const message = body.message !== undefined ? String(body.message == null ? "" : body.message).slice(0, 3000) : (sent.estimate.message || "");
      // The greeting names the customer on file (their company when the record has no person's name).
      const customerName = String((sent.customer && (sent.customer.name || sent.customer.company)) || "");
      const emailSent = !!(await sendEstimateEmail(env, { estimate: sent.estimate, items: sent.items, totals: sent.totals, orgName: org.name || "", link, message, customerName }));
      audit({ orgId: est.orgId, orderId: null, action: "estimate.sent",
        detail: { estimateId: id, number: est.number, to: email, emailSent, total: sent.totals ? sent.totals.total : null, sendCount: Number(sent.estimate.sendCount) || 1, ...(newLink ? { newLink: true } : {}) } });
      return jsonResponse({ status: "ok", sentTo: email, emailSent, link });
    });
  }

  // ---- convertEstimate — staff turn a quote into an order (convertEstimateToOrder_), optionally emailing its invoice ----
  // It makes an order, so it needs what a Local sale needs too (order details, Edit); emailing the invoice is Send
  // invoice's. Converting twice answers the same order.
  if (body.action === "convertEstimate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!can_("orders.details", "edit")) return forbidden_("Your role can't make orders. Ask an admin.");
    if (body.sendInvoice && !can_("orders.invoices", "edit")) return forbidden_("Your role can't send invoices. Ask an admin.");
    if (body.sendInvoice) { const no = invoiceDenied_(); if (no) return no; }
    // Net 30 with a PO (phase 7): staff may put the new order on terms as they convert (the quote itself keeps nothing of it).
    const convNet30 = body.net30 === true;
    const convDays = termsDaysOf_(body.termsDays), convPo = poNumberOf_(body.poNumber);
    if (convNet30 && !can_("orders.terms", "edit")) return forbidden_("Your role can't set Net 30 terms. Ask an admin.");
    if (convDays.error) return jsonResponse({ status: "error", message: convDays.error }, 400);
    if (convPo.error) return jsonResponse({ status: "error", message: convPo.error }, 400);
    if (!convNet30 && (convPo.value || convDays.value != null)) return jsonResponse({ status: "error", message: "Tick Net 30 to give the order a PO number or terms." }, 400);
    { const locked = await periodGuard(body); if (locked) return locked; }
    const id = customerIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That quote isn't valid." }, 400);
    return estimatesReady_(async () => {
      const r = await convertEstimateToOrder_(env, id, { actor: adminActor(request), ip: clientIp, sendInvoice: !!body.sendInvoice, origin: new URL(request.url).origin,
        ...(convNet30 ? { terms: { net30: true, termsDays: convDays.value, poNumber: convPo.value } } : {}) });
      if (r.error) return jsonResponse({ status: "error", message: r.error }, r.status || 400);
      return jsonResponse({ status: "ok", orderId: r.orderId, invoiceSent: !!r.invoiceSent, ...(r.repeated ? { repeated: true } : {}),
        ...(r.termsNotSaved ? { warning: "The order was made, but its Net 30 terms weren't. Set them on the order (Terms)." } : {}) });
    });
  }

  // ---- cancelEstimate — the quote can no longer be accepted or sent; it stays on the list ----
  // It can't be taken back from the page, so it is Full's, and audited first with the status it had.
  if (body.action === "cancelEstimate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = customerIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That quote isn't valid." }, 400);
    return estimatesReady_(async () => {
      const got = await getEstimate(env.DB, id);
      if (!got) return estimateNotFound_();
      const est = got.estimate;
      if (est.status === "cancelled") return jsonResponse({ status: "ok" });
      if (est.status === "converted" || est.orderId) {
        return jsonResponse({ status: "error", message: (est.orderId ? `This quote is already order ${est.orderId}.` : "This quote is already an order.") + " Void or edit the order instead." }, 409);
      }
      const auditErr = await auditStrict({ orgId: est.orgId, orderId: null, action: "estimate.cancelled",
        detail: { estimateId: id, number: est.number, customerId: est.customerId, before: { status: est.status }, total: got.totals ? got.totals.total : null } });
      if (auditErr) return auditErr;       // 503 — nothing was changed
      const r = await cancelEstimate(env.DB, id);
      if (r && r.error) {
        // The log already says it was cancelled; it wasn't, so the log says that too.
        audit({ orgId: est.orgId, orderId: null, action: "estimate.cancel_not_done", detail: { estimateId: id, number: est.number, reason: r.error } });
        return jsonResponse({ status: "error", message: r.error }, 409);
      }
      return jsonResponse({ status: "ok" });
    });
  }

  // ---- Discount codes (migrations/0115): the Discount codes page ----
  // Codes a customer types at checkout (checkDiscountCode and the order submission below). db.js does the work and
  // the checks of a code's fields; here are who may, the shop, the audit log and the business's own day for expiry.
  // Until 0115 has run there are no tables: db.js answers { notReady } (or, reading, no codes) and these actions say so
  // (503). db.js catches the missing table itself, so nothing here has to.
  const discountsNotReady_ = (r) => jsonResponse({ status: "error", message: r.error }, 503);
  const discountCodeNotFound_ = () => jsonResponse({ status: "error", message: "That discount code wasn't found." }, 404);
  // A code's id: a whole number from 1, else 0.
  const discountIdOf_ = (v) => (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) && Number.isSafeInteger(Number(v)) && Number(v) >= 1 ? Number(v) : 0;
  // The shop a code is for: "" / null = every shop. { orgId } or { error } (the reply).
  const discountOrg_ = async (raw) => {
    if (raw === undefined || raw === null || raw === "") return { orgId: null };
    if (typeof raw !== "string" || raw.length > 100) return { error: jsonResponse({ status: "error", message: "That shop isn't valid." }, 400) };
    return (await getOrgById(env.DB, raw)) ? { orgId: raw } : { error: jsonResponse({ status: "error", message: "That shop wasn't found." }, 404) };
  };
  // What the audit log keeps of a code (its value, who and when; never its uses).
  const discountAuditOf_ = (c) => c ? { code: c.code, kind: c.kind, percent: c.percent, amount: c.amount, maxDiscount: c.maxDiscount == null ? null : c.maxDiscount, orgId: c.orgId || null, email: c.email || "",
    // Phase 6: a minimum order, and free shipping (a code of kind "shipping" is free shipping only).
    minOrder: c.minOrder == null ? null : c.minOrder, freeShipping: !!c.freeShipping,
    maxUses: c.maxUses, oncePerEmail: !!c.oncePerEmail, expiresOn: c.expiresOn || null, active: !!c.active, note: c.note || "" } : null;

  // ---- listDiscountCodes — the page's list: search, shop, status, paging ----
  if (body.action === "listDiscountCodes") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const whole = (v, min, dflt) => Number.isInteger(Number(v)) && Number(v) >= min && v !== "" && v != null && typeof v !== "boolean" ? Number(v) : dflt;
    const STATUSES = ["active", "off", "expired", "usedUp", "all"];
    if (body.status != null && body.status !== "" && !STATUSES.includes(body.status)) return jsonResponse({ status: "error", message: "That status isn't one a code has." }, 400);
    const args = { limit: Math.min(200, whole(body.limit, 1, 50)), offset: whole(body.offset, 0, 0), status: body.status || "all", today: await localToday(env) };
    if (typeof body.org === "string" && body.org) args.orgId = body.org.slice(0, 100);
    if (typeof body.q === "string" && body.q.trim()) args.q = body.q.trim().slice(0, 200);
    // Before 0115 the list is simply empty.
    const got = await listDiscountCodes(env.DB, args);
    return jsonResponse({ status: "ok", codes: (got && got.codes) || [], total: (got && got.total) || 0 });
  }

  // ---- getDiscountCode — one code and the orders it was used on ----
  if (body.action === "getDiscountCode") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = discountIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That code isn't valid." }, 400);
    const today = await localToday(env);
    // Before 0115 there is no such code (null).
    const got = await getDiscountCode(env.DB, id, today);
    return got ? jsonResponse({ status: "ok", code: got }) : discountCodeNotFound_();
  }

  // ---- saveDiscountCode — a new code (no id; a blank code is made up), or a change to one ----
  // Once a code has been used only its expiry, uses, note and on/off can change: db.js refuses the rest.
  if (body.action === "saveDiscountCode") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const input = body.code;
    if (!input || typeof input !== "object" || Array.isArray(input)) return jsonResponse({ status: "error", message: "That code isn't valid." }, 400);
    const id = input.id === undefined || input.id === null || input.id === "" ? 0 : discountIdOf_(input.id);
    if (!id && input.id !== undefined && input.id !== null && input.id !== "") return jsonResponse({ status: "error", message: "That code isn't valid." }, 400);
    const shop = await discountOrg_(input.orgId);
    if (shop.error) return shop.error;
    const today = await localToday(env);
    let before = null;
    if (id) {
      before = await getDiscountCode(env.DB, id, today);
      if (!before) return discountCodeNotFound_();
    }
    // An edit that leaves the shop out keeps the code's own (null would mean every shop).
    const orgId = before && input.orgId === undefined ? (before.orgId || null) : shop.orgId;
    const r = await saveDiscountCode(env.DB, { ...input, ...(id ? { id } : {}), orgId },
      { actor: String(adminActor(request) || "").slice(0, 200), now: new Date().toISOString() });
    if (r && r.notReady) return discountsNotReady_(r);
    if (!r || r.error) return jsonResponse({ status: "error", message: (r && r.error) || "The code wasn't saved. Try again.", ...(r && r.duplicate ? { duplicate: true } : {}) }, r && r.duplicate ? 409 : 400);
    const saved = r.code;
    if (!before) audit({ orgId: (saved && saved.orgId) || null, orderId: null, action: "discount_code.created", detail: { id: saved && saved.id, ...discountAuditOf_(saved) } });
    else {
      const from = discountAuditOf_(before), to = discountAuditOf_(saved);
      const changed = Object.keys(to || {}).filter(k => JSON.stringify(from[k]) !== JSON.stringify(to[k]));
      if (changed.length) audit({ orgId: (saved && saved.orgId) || before.orgId || null, orderId: null, action: "discount_code.updated",
        detail: { id, code: saved ? saved.code : before.code, from: Object.fromEntries(changed.map(k => [k, from[k]])), to: Object.fromEntries(changed.map(k => [k, to[k]])) } });
    }
    return jsonResponse({ status: "ok", code: saved });
  }

  // ---- createDiscountCodes — one single-use code for each of a list of email addresses (at most 500) ----
  // The audit log keeps how many, never the list: the addresses are the customers'.
  if (body.action === "createDiscountCodes") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    // A list, or the textarea's text as typed (one per line, or separated by commas).
    const emails = Array.isArray(body.emails) ? body.emails.map(e => String(e == null ? "" : e))
      : typeof body.emails === "string" ? body.emails.split(/[\s,;]+/) : null;
    if (!emails) return jsonResponse({ status: "error", message: "Enter the email addresses, one per line." }, 400);
    const list = emails.map(e => e.trim()).filter(Boolean);
    if (!list.length) return jsonResponse({ status: "error", message: "Enter the email addresses, one per line." }, 400);
    if (list.length > 500) return jsonResponse({ status: "error", message: "That's more than 500 email addresses — make the codes in smaller batches." }, 400);
    const shop = await discountOrg_(body.org);
    if (shop.error) return shop.error;
    const args = { emails: list, prefix: typeof body.prefix === "string" ? body.prefix : "", kind: body.kind, percent: body.percent, amount: body.amount,
      maxDiscount: body.kind === "percent" ? body.maxDiscount : null, orgId: shop.orgId, expiresOn: body.expiresOn, note: body.note,
      minOrder: body.minOrder, freeShipping: body.freeShipping };
    const r = await createDiscountCodesForEmails(env.DB, args, { actor: String(adminActor(request) || "").slice(0, 200), now: new Date().toISOString() });
    if (r && r.notReady) return discountsNotReady_(r);
    if (!r || r.error) return jsonResponse({ status: "error", message: (r && r.error) || "The codes weren't made. Try again." }, 400);
    const codes = r.codes || [], skipped = r.skipped || [];
    if (codes.length) audit({ orgId: shop.orgId, orderId: null, action: "discount_code.bulk_created", detail: { count: codes.length, skipped: skipped.length,
      kind: body.kind, percent: body.kind === "percent" ? body.percent : null, amount: body.kind === "amount" ? body.amount : null,
      minOrder: body.minOrder == null || body.minOrder === "" ? null : body.minOrder, freeShipping: body.freeShipping === true,
      orgId: shop.orgId, expiresOn: body.expiresOn || null, prefix: args.prefix } });
    return jsonResponse({ status: "ok", codes, skipped });
  }

  // ---- setDiscountCodeActive — switch a code off (or on again) ----
  if (body.action === "setDiscountCodeActive") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = discountIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That code isn't valid." }, 400);
    if (typeof body.active !== "boolean") return jsonResponse({ status: "error", message: "Say whether the code is on or off." }, 400);
    const today = await localToday(env);
    const before = await getDiscountCode(env.DB, id, today);
    if (!before) return discountCodeNotFound_();
    const r = await setDiscountCodeActive(env.DB, id, body.active);
    if (!r || r.error) return jsonResponse({ status: "error", message: (r && r.error) || "The code wasn't changed. Try again." }, 400);
    if (!!before.active !== body.active) audit({ orgId: before.orgId || null, orderId: null, action: body.active ? "discount_code.switched_on" : "discount_code.switched_off",
      detail: { id, code: before.code } });
    return jsonResponse({ status: "ok", active: body.active });
  }

  // ---- deleteDiscountCode — only a code never used (one that was keeps its orders' record: switch it off instead) ----
  if (body.action === "deleteDiscountCode") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const id = discountIdOf_(body.id);
    if (!id) return jsonResponse({ status: "error", message: "That code isn't valid." }, 400);
    const today = await localToday(env);
    const before = await getDiscountCode(env.DB, id, today);
    if (!before) return discountCodeNotFound_();
    // Any use at all, given back or not, is an order's record of the code.
    if (Number(before.used) > 0 || (Array.isArray(before.uses) && before.uses.length)) {
      return jsonResponse({ status: "error", message: "This code has been used, so it can't be deleted — switch it off instead." }, 409);
    }
    const r = await deleteDiscountCode(env.DB, id);
    if (!r || r.error) return jsonResponse({ status: "error", message: (r && r.error) || "The code wasn't deleted. Try again." }, 409);
    audit({ orgId: before.orgId || null, orderId: null, action: "discount_code.deleted", detail: { id, ...discountAuditOf_(before) } });
    return jsonResponse({ status: "ok" });
  }

  // ---- Codes on an existing order (phase 6): the order page's "Add code" and a code's × ----
  // db.js does the work: checks the code against the order's goods, shop and customer (and the codes already on it, by
  // the shop's one-or-several rule), claims its use, and works the order's discount, note, tax and free shipping out
  // again from ALL its codes, then refreshes paid. A void, completed or fully refunded order takes none. A discount typed
  // by hand and a code don't mix (setDiscount refuses while a code is on). Removing one is audited first, with what the
  // order's discount was; applying one after, with the code and what it took off.
  if (body.action === "applyOrderDiscountCode" || body.action === "removeOrderDiscountCode") {
    const removing = body.action === "removeOrderDiscountCode";
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    if (typeof body.code !== "string" || !body.code.trim() || body.code.length > 64) return jsonResponse({ status: "error", message: "Enter a code." }, 400);
    const code = body.code.trim();
    const before = await getOrderById(env.DB, orderId);
    if (!before || (body.org && before.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    const names = (Array.isArray(before.discountCodes) ? before.discountCodes : String(before.discountCode || "").split(",")).map(c => String(c).trim()).filter(Boolean);
    const sameCode = (c) => c.toUpperCase() === code.toUpperCase();
    const by = String(adminActor(request) || "").slice(0, 200);
    let r;
    if (removing) {
      if (!names.some(sameCode)) return jsonResponse({ status: "error", message: "That code isn't on this order." }, 404);
      const auditErr = await auditStrict({ orgId: before.orgId, orderId, action: "order.discount_code_removed",
        detail: { code, from: { amount: before.discountAmount, note: before.discountNote, codes: names } } });
      if (auditErr) return auditErr;
      r = await removeOrderDiscountCode(env.DB, { orderId, code, by });
    } else {
      r = await applyOrderDiscountCode(env.DB, { orderId, code, today: await localToday(env), by });
    }
    if (r && r.notReady) return jsonResponse({ status: "error", message: "Discount codes need the latest database update. Apply the migrations, then try again." }, 503);
    if (!r || r.ok === false || r.error) {
      const why = (r && (r.reason || r.error)) || "Couldn't change the codes on this order. Try again.";
      return jsonResponse({ status: "error", message: why }, /can't take a code now/i.test(why) ? 409 : 400);
    }
    const updated = await getOrderById(env.DB, orderId);
    if (!removing) audit({ orgId: before.orgId, orderId, action: "order.discount_code_applied",
      detail: { code, discount: { from: before.discountAmount, to: updated.discountAmount }, note: updated.discountNote, codes: updated.discountCodes || [] } });
    if (updated && updated.paid && !before.paid) await deliverDigital_(orderId);
    return jsonResponse({ status: "ok", orderId, order: orderCostsFor_([updated])[0],
      discountAmount: updated.discountAmount, discountNote: updated.discountNote, discountCode: updated.discountCode || "", discountCodes: updated.discountCodes || [],
      discountCodeDetails: updated.discountCodeDetails || [],
      ...(updated.shippingDiscount != null ? { shippingDiscount: updated.shippingDiscount } : updated.shippingDiscountCents != null ? { shippingDiscount: Number(updated.shippingDiscountCents) / 100 } : {}),
      effectiveTotal: updated.effectiveTotal, balanceDue: updated.balanceDue, salesTax: updated.salesTax, ...paidState_(updated) });
  }

  // ---- getOrderForReorder — a past order as the Local sale window's starting point (phase 6) ----
  // Needs orders.details Edit (ACTION_PERM): it reads the order to start a Local sale, which is Edit's (createLocalSale). Cancelled lines, gift card lines and fee lines are left out (db.js orderForReorder_); the lines
  // carry what they cost then (`priceThen`) so the window can say which prices changed. The customer's record is only
  // named for a role that may pick a customer for a sale, and those old prices only sent to one with orders.payments Read.
  if (body.action === "getOrderForReorder") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const got = await orderForReorder_(env.DB, orderId);
    if (!got || (body.org && got.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (got.error) return jsonResponse({ status: "error", message: got.error }, 409);
    // Every line cancelled (or only gift cards and fees): there is nothing to copy, so no empty sale is opened.
    if (!Array.isArray(got.lines) || !got.lines.length) return jsonResponse({ status: "error", message: "Nothing on this order can be reordered." }, 409);
    const reorder = can_("customers.records", "read") ? got : (({ customerId, ...rest }) => rest)(got);
    if (!can_("orders.payments", "read")) reorder.lines = reorder.lines.map(({ priceThen, customUnitPrice, ...l }) => l);
    return jsonResponse({ status: "ok", ...reorder, reorder });
  }

  // ---- Gift cards (phase 6, migrations/0120): the Gift cards page, and spending a card on an order ----
  // db.js does the work (the card's balance moves with ONE conditional update, batched with its ledger row). The full
  // number is only ever sent by revealGiftCardCode (audited first), issueGiftCard (once, as the card is made) and the
  // email; every other answer carries the masked number. Taking money off a card (adjust, void) is audited first.
  const giftCardNotFound_ = () => jsonResponse({ status: "error", message: "That gift card wasn't found." }, 404);
  const giftCardAnswer_ = async (id) => { const card = await getGiftCard(env.DB, { id }); return card ? { card, ledger: await giftCardLedger(env.DB, id) } : null; };
  const giftEmailOk_ = (v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v || "")) && String(v).length <= 200;
  // The number as the person reads it (XXXX-XXXX-XXXX-XXXX).
  const giftCodeShown_ = (code) => formatGiftCardCode_(normalizeGiftCardCode_(String(code || "")) || String(code || ""));
  const giftActor_ = () => String(adminActor(request) || "").slice(0, 200);
  // Sends the card's email to its recipient: the full number, from the card the db just made or read back.
  const emailGiftCard_ = async (card, code, to) => {
    try {
      const business = await getBusinessProfile(env.DB).catch(() => null);
      // A card sold online (Resend): its order's shop names it when the Business profile has no name.
      const shop = card && card.sourceOrderId ? await env.DB.prepare("SELECT g.name FROM orders o JOIN orgs g ON g.orgId = o.orgId WHERE o.orderId = ?")
        .bind(card.sourceOrderId).first().catch(() => null) : null;
      return !!(await sendGiftCardEmail(env, { card, code: giftCodeShown_(code), business, shopName: (shop && shop.name) || "", to }));
    } catch (e) { console.error("Emailing a gift card failed for card", card && card.id, e); return false; }
  };
  const giftGuard_ = async (idRaw) => {
    const id = discountIdOf_(idRaw);
    if (!id) return { bad: jsonResponse({ status: "error", message: "That gift card isn't valid." }, 400) };
    const card = await getGiftCard(env.DB, { id });
    return card ? { id, card } : { bad: giftCardNotFound_() };
  };

  // ---- listGiftCards — the page's list: search (last 4, names, emails, source order), status, paging ----
  if (body.action === "listGiftCards") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const whole = (v, min, dflt) => Number.isInteger(Number(v)) && Number(v) >= min && v !== "" && v != null && typeof v !== "boolean" ? Number(v) : dflt;
    if (body.status != null && body.status !== "" && !["active", "empty", "void", "all"].includes(body.status)) return jsonResponse({ status: "error", message: "That status isn't one a gift card has." }, 400);
    const args = { limit: Math.min(200, whole(body.limit, 1, 50)), offset: whole(body.offset, 0, 0), status: body.status || "all" };
    if (typeof body.q === "string" && body.q.trim()) args.q = body.q.trim().slice(0, 200);
    const got = await listGiftCards(env.DB, args);
    const cards = Array.isArray(got) ? got : (got && got.cards) || [];
    return jsonResponse({ status: "ok", cards, total: got && got.total != null ? got.total : cards.length });
  }

  // ---- getGiftCard — one card and its ledger (every issue, spend, refund, adjustment) ----
  if (body.action === "getGiftCard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const g = await giftGuard_(body.id);
    if (g.bad) return g.bad;
    return jsonResponse({ status: "ok", card: g.card, ledger: await giftCardLedger(env.DB, g.id) });
  }

  // ---- revealGiftCardCode — "Show": the card's full number. Anyone who has it can spend it, so it is audited FIRST. ----
  if (body.action === "revealGiftCardCode") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const g = await giftGuard_(body.id);
    if (g.bad) return g.bad;
    const auditErr = await auditStrict({ orgId: null, orderId: g.card.sourceOrderId || null, action: "giftcard.code_shown", detail: { cardId: g.id, last4: g.card.last4 } });
    if (auditErr) return auditErr;
    const shown = await revealGiftCardCode(env.DB, g.id);
    const code = shown && typeof shown === "object" ? shown.code : shown;
    if (!code) return giftCardNotFound_();
    return jsonResponse({ status: "ok", code: giftCodeShown_(code) });
  }

  // ---- issueGiftCard — staff make a card (a gift, a store credit): its number comes back ONCE, and may be emailed ----
  if (body.action === "issueGiftCard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const amountCents = Number(body.amountCents);
    if (!Number.isInteger(amountCents) || amountCents < 100 || amountCents > 100000000) return jsonResponse({ status: "error", message: "A gift card is for $1 to $1,000,000." }, 400);
    const text = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
    const recipientName = text(body.recipientName, 100), recipientEmail = text(body.recipientEmail, 200).toLowerCase();
    if (recipientEmail && !giftEmailOk_(recipientEmail)) return jsonResponse({ status: "error", message: "The recipient's email address isn't valid." }, 400);
    const message = String(body.message == null ? "" : body.message).trim().slice(0, 300), note = text(body.note, 500);
    const sendEmail = body.sendEmail === true;
    if (sendEmail) {
      if (!recipientEmail) return jsonResponse({ status: "error", message: "Enter the recipient's email address to email the card." }, 400);
      if (isDesktopEdition(env) && !desktopEmailOn(env)) return jsonResponse({ status: "error", code: "desktop", message: DESKTOP_EMAIL_OFF_MSG }, 403);
    }
    const by = giftActor_();
    // The same Save twice (a double click, a retry — it carries the window's requestId, stored with the card): the first
    // one's card is the answer; its number is shown with Show on the card. Another requestId is another card.
    const made = await issueGiftCard(env.DB, { amountCents, recipientName, recipientEmail, buyerName: "", buyerEmail: "", message, note, sourceOrderId: "", by,
      now: new Date().toISOString(), requestKey: requestKeyOf(body, "giftcard") });
    if (!made || made.error) return jsonResponse({ status: "error", message: (made && made.error) || "The gift card wasn't made. Try again." }, 400);
    if (made.created === false) return jsonResponse({ status: "ok", duplicate: true, card: await getGiftCard(env.DB, { id: made.id }) });
    const card = await getGiftCard(env.DB, { id: made.id });
    const emailSent = sendEmail ? await emailGiftCard_(card, made.code, recipientEmail) : false;
    audit({ orgId: null, orderId: null, action: "giftcard.issued", detail: { cardId: made.id, last4: made.last4, amount: amountCents / 100, recipientEmail, emailed: emailSent, note } });
    return jsonResponse({ status: "ok", card, code: giftCodeShown_(made.code), emailSent });
  }

  // ---- adjustGiftCard — put money on a card or take it off (a note says why); the balance can't go below $0 ----
  if (body.action === "adjustGiftCard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const g = await giftGuard_(body.id);
    if (g.bad) return g.bad;
    const deltaCents = Number(body.deltaCents);
    if (!Number.isInteger(deltaCents) || deltaCents === 0 || Math.abs(deltaCents) > 100000000) return jsonResponse({ status: "error", message: "Enter how much to add or take off." }, 400);
    const note = String(body.note == null ? "" : body.note).replace(/\s+/g, " ").trim().slice(0, 500);
    if (!note) return jsonResponse({ status: "error", message: "Say why the balance is changing." }, 400);
    if (g.card.status === "void") return jsonResponse({ status: "error", message: "This gift card was voided." }, 409);
    if (Math.round(Number(g.card.balance) * 100) + deltaCents < 0) return jsonResponse({ status: "error", message: "The balance can't go below $0." }, 400);
    const auditErr = await auditStrict({ orgId: null, orderId: g.card.sourceOrderId || null, action: "giftcard.adjusted",
      detail: { cardId: g.id, last4: g.card.last4, from: g.card.balance, delta: deltaCents / 100, note } });
    if (auditErr) return auditErr;
    const r = await adjustGiftCard(env.DB, { id: g.id, deltaCents, note, by: giftActor_() });
    if (!r || r.ok === false || r.error) return jsonResponse({ status: "error", message: (r && (r.reason || r.error)) || "The balance wasn't changed. Try again." }, 409);
    return jsonResponse({ status: "ok", ...(await giftCardAnswer_(g.id)) });
  }

  // ---- voidGiftCard — the card is cancelled and its balance goes to $0 (the ledger keeps what it was) ----
  if (body.action === "voidGiftCard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const g = await giftGuard_(body.id);
    if (g.bad) return g.bad;
    const note = String(body.note == null ? "" : body.note).replace(/\s+/g, " ").trim().slice(0, 500);
    if (!note) return jsonResponse({ status: "error", message: "Say why the card is being voided." }, 400);
    if (g.card.status === "void") return jsonResponse({ status: "error", message: "This gift card is already voided." }, 409);
    const auditErr = await auditStrict({ orgId: null, orderId: g.card.sourceOrderId || null, action: "giftcard.voided",
      detail: { cardId: g.id, last4: g.card.last4, balance: g.card.balance, note } });
    if (auditErr) return auditErr;
    const r = await voidGiftCard(env.DB, { id: g.id, note, by: giftActor_() });
    if (!r || r.ok === false || r.error) return jsonResponse({ status: "error", message: (r && (r.reason || r.error)) || "The card wasn't voided. Try again." }, 409);
    return jsonResponse({ status: "ok", ...(await giftCardAnswer_(g.id)) });
  }

  // ---- resendGiftCard — email the card again, to its recipient or to another address typed now ----
  if (body.action === "resendGiftCard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    // Email: on the desktop only once the mailbox is set up (as DESKTOP_EMAIL_ACTIONS refuses the others).
    if (isDesktopEdition(env) && !desktopEmailOn(env)) return jsonResponse({ status: "error", code: "desktop", message: DESKTOP_EMAIL_OFF_MSG }, 403);
    const g = await giftGuard_(body.id);
    if (g.bad) return g.bad;
    if (g.card.status === "void") return jsonResponse({ status: "error", message: "This gift card was voided." }, 409);
    const to = String(body.email == null || body.email === "" ? g.card.recipientEmail : body.email).trim();
    if (!giftEmailOk_(to)) return jsonResponse({ status: "error", message: "Enter the email address to send the card to." }, 400);
    const auditErr = await auditStrict({ orgId: null, orderId: g.card.sourceOrderId || null, action: "giftcard.resent", detail: { cardId: g.id, last4: g.card.last4, to } });
    if (auditErr) return auditErr;
    const shown = await revealGiftCardCode(env.DB, g.id);
    const code = shown && typeof shown === "object" ? shown.code : shown;
    if (!code) return giftCardNotFound_();
    const emailSent = await emailGiftCard_(g.card, code, to);
    return jsonResponse({ status: "ok", emailSent, sentTo: to });
  }

  // ---- giftCardTotals — sold, spent and adjusted in a date range, and what is outstanding now (money held for customers) ----
  if (body.action === "giftCardTotals") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const day = (v) => v == null || v === "" ? undefined : (isRealDay(v) ? v : false);
    const dateFrom = day(body.dateFrom), dateTo = day(body.dateTo);
    if (dateFrom === false || dateTo === false) return jsonResponse({ status: "error", message: "The dates must be YYYY-MM-DD." }, 400);
    // The range is whole days on the business's clock (Region time zone): from the first moment of dateFrom to the last of dateTo.
    const tz = await resolveTimeZone(env);
    const dayBefore = (d) => new Date(Date.parse(d + "T12:00:00Z") - 86400000).toISOString().slice(0, 10);
    // (No end for the day before — the first day there is — is no lower limit, never an invalid date.)
    const fromAt = dateFrom ? Date.parse(localDayEndInstant(dayBefore(dateFrom), tz) || "") + 1 : NaN;
    const from = Number.isFinite(fromAt) ? new Date(fromAt).toISOString() : "";
    const to = dateTo ? localDayEndInstant(dateTo, tz) : "";
    return jsonResponse({ status: "ok", totals: await giftCardTotals(env.DB, { ...(from ? { dateFrom: from } : {}), ...(to ? { dateTo: to } : {}) }) });
  }

  // ---- redeemGiftCard — spend a card on an order (the payment form's Gift card choice) ----
  // A payment: orders.payments Edit, a closed month refuses it (periodGuard), recorded once per Save (requestKey). It
  // takes the least of what was asked, the card's balance and what is still owed (db.js, one conditional update).
  if (body.action === "redeemGiftCard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const orderId = String(body.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    if (typeof body.code !== "string" || !body.code.trim() || body.code.length > 64) return jsonResponse({ status: "error", message: "Enter the gift card number." }, 400);
    let amountCents = 100000000;   // no amount = as much as the card holds and the order owes
    if (body.amount != null && body.amount !== "") {
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return jsonResponse({ status: "error", message: "Enter an amount more than 0." }, 400);
      amountCents = Math.round(amount * 100);
    }
    const before = await getOrderById(env.DB, orderId);
    if (!before || (body.org && before.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (before.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    const requestKey = requestKeyOf(body, "giftcard");
    const answer_ = (o, extra = {}) => jsonResponse({ status: "ok", orderId, amountReceived: o.amountReceived, balanceDue: o.balanceDue,
      discountAmount: o.discountAmount, discountNote: o.discountNote, effectiveTotal: o.effectiveTotal, salesTax: o.salesTax, payments: paymentsFor_(o.payments), ...paidState_(o), ...extra });
    if (await alreadyRecorded(requestKey)) return answer_(await getOrderById(env.DB, orderId), { duplicate: true });
    const chk = await checkGiftCard(env.DB, body.code);
    if (!chk || !chk.ok) return jsonResponse({ status: "error", message: (chk && chk.reason) || "That gift card number isn't right." }, 400);
    const r = await redeemGiftCard(env.DB, { code: body.code, orderId, amountCents, by: giftActor_(), now: new Date().toISOString(), ...(requestKey ? { requestKey } : {}) });
    if (!r || !r.ok) {
      if (requestKey && await alreadyRecorded(requestKey)) return answer_(await getOrderById(env.DB, orderId), { duplicate: true });
      return jsonResponse({ status: "error", message: (r && (r.reason || r.error)) || "That gift card can't be used now." }, 400);
    }
    const updated = await getOrderById(env.DB, orderId);
    audit({ orgId: before.orgId, orderId, action: "payment.added", detail: { amount: (Number(r.takenCents) || 0) / 100, method: "gift card", reference: "Gift card ••" + chk.card.last4, note: "Paid by gift card" } });
    if (updated && updated.paid) await deliverDigital_(orderId);
    return answer_(updated, { taken: (Number(r.takenCents) || 0) / 100, cardBalance: (Number(r.balanceCents) || 0) / 100, last4: chk.card.last4 });
  }

  // ---- refundToGiftCard — put (part of) a gift-card payment back on its card instead of paying it out ----
  // A refund (the refund permission), so a closed month refuses it. db.js writes the card's ledger row and the order's
  // negative payment together.
  if (body.action === "refundToGiftCard") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const paymentId = Number(body.paymentId);
    if (!Number.isInteger(paymentId) || paymentId < 1) return jsonResponse({ status: "error", message: "That payment isn't valid." }, 400);
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return jsonResponse({ status: "error", message: "Enter a refund amount more than 0." }, 400);
    const payment = await getOrderPaymentById(env.DB, paymentId);
    if (!payment) return jsonResponse({ status: "error", message: "That payment wasn't found." }, 404);
    if (payment.voidedAt) return jsonResponse({ status: "error", message: "That entry is already voided." }, 400);
    const order = await getOrderById(env.DB, payment.orderId);
    if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    const r = await refundToGiftCard(env.DB, { paymentId, amountCents: Math.round(amount * 100), by: giftActor_() });
    if (!r || r.ok === false || r.error) return jsonResponse({ status: "error", message: (r && (r.reason || r.error)) || "The money wasn't put back on the card. Try again." }, 409);
    audit({ orgId: order.orgId, orderId: order.orderId, action: "payment.refunded", detail: { amount, method: "gift card", paymentId, note: "Refunded to the gift card" } });
    const updated = await getOrderById(env.DB, payment.orderId);
    return jsonResponse({ status: "ok", orderId: payment.orderId, payments: paymentsFor_(updated.payments), amountReceived: updated.amountReceived,
      refundedAmount: updated.refundedAmount, netReceived: updated.netReceived, balanceDue: updated.balanceDue, ...paidState_(updated) });
  }

  // ---- Email campaigns (migrations/0117): the Discount codes page's Email campaigns tab ----------------------------
  // functions/_lib/campaigns.js does the work. Every action needs the Email campaigns feature (FEATURE_ACTIONS); the
  // ones that send need email set up (on the desktop, DESKTOP_EMAIL_ACTIONS). The audit log keeps what was sent and to
  // how many, never the addresses.
  const campaignIdOf_ = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
  const campaignNotFound_ = () => jsonResponse({ status: "error", message: "That campaign wasn't found." }, 404);
  const campaignsNotReady_ = () => jsonResponse({ status: "error", message: CAMPAIGNS_NOT_READY }, 503);
  const CAMPAIGN_ACTIONS_ = ["getCampaignStatus", "listCampaigns", "getCampaign", "previewAudience", "saveCampaign", "copyCampaign", "deleteCampaign",
    "sendCampaignTest", "scheduleCampaign", "cancelCampaign", "runCampaignQueue", "setMarketingOptOut"];
  if (CAMPAIGN_ACTIONS_.includes(body.action)) {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const actor = String(adminActor(request) || "").slice(0, 200);

    // Whether the tab can work here: email set up (the tab shows only then), and the desktop or the web.
    if (body.action === "getCampaignStatus") {
      let emailReady = false;
      try { emailReady = await emailCanSend(env); } catch (_) { emailReady = false; }
      return jsonResponse({ status: "ok", emailReady, desktop: isDesktopEdition(env) });
    }
    if (body.action === "listCampaigns") {
      const r = await listCampaigns(env.DB, { status: typeof body.filter === "string" ? body.filter : "", limit: body.limit, offset: body.offset });
      if (r.notReady) return campaignsNotReady_();
      return jsonResponse({ status: "ok", campaigns: r.campaigns, total: r.total });
    }
    if (body.action === "getCampaign") {
      const c = await getCampaign(env.DB, campaignIdOf_(body.id));
      if (c) c.outlook = await campaignOutlook(env, c).catch(() => null);
      return c ? jsonResponse({ status: "ok", campaign: c }) : campaignNotFound_();
    }
    // Who matches (the count, and the first 200 for "See the list"), without saving anything.
    if (body.action === "previewAudience") {
      const r = await campaignAudience(env.DB, body.audience, { now: new Date(), timeZone: await resolveTimeZone(env).catch(() => "UTC"), limit: 200 });
      if (r.notReady) return campaignsNotReady_();
      if (r.error) return jsonResponse({ status: "error", message: r.error }, 400);
      return jsonResponse({ status: "ok", count: r.count, people: r.people, fromCustomers: r.fromCustomers, typed: r.typed, optedOut: r.optedOut, bad: r.bad, tooMany: r.tooMany, max: AUDIENCE_MAX });
    }
    if (body.action === "saveCampaign") {
      const input = body.campaign;
      if (!input || typeof input !== "object" || Array.isArray(input)) return jsonResponse({ status: "error", message: "That campaign isn't valid." }, 400);
      const isNew = input.id == null || input.id === "";
      if (!isNew && !campaignIdOf_(input.id)) return campaignNotFound_();
      const r = await saveCampaign(env.DB, input, { actor });
      if (r.notReady) return campaignsNotReady_();
      if (r.error) return jsonResponse({ status: "error", message: r.error }, r.error === "That campaign wasn't found." ? 404 : 409);
      if (isNew) audit({ orgId: null, orderId: null, action: "campaign.created", detail: { id: r.campaign.id, name: r.campaign.name, subject: r.campaign.subject } });
      return jsonResponse({ status: "ok", campaign: r.campaign });
    }
    if (body.action === "copyCampaign") {
      const r = await copyCampaign(env.DB, campaignIdOf_(body.id), { actor });
      if (r.notReady) return campaignsNotReady_();
      if (r.error) return jsonResponse({ status: "error", message: r.error }, r.error === "That campaign wasn't found." ? 404 : 409);
      audit({ orgId: null, orderId: null, action: "campaign.created", detail: { id: r.campaign.id, copiedFrom: campaignIdOf_(body.id), name: r.campaign.name } });
      return jsonResponse({ status: "ok", campaign: r.campaign });
    }
    if (body.action === "deleteCampaign") {
      const id = campaignIdOf_(body.id);
      const before = await getCampaign(env.DB, id);
      if (!before) return campaignNotFound_();
      const r = await deleteCampaign(env.DB, id);
      if (r.error) return jsonResponse({ status: "error", message: r.error }, 409);
      audit({ orgId: null, orderId: null, action: "campaign.deleted", detail: { id, name: before.name, subject: before.subject } });
      return jsonResponse({ status: "ok" });
    }
    // A test of the campaign as it is on the page (saved or not), to one address.
    if (body.action === "sendCampaignTest") {
      const input = body.campaign && typeof body.campaign === "object" ? body.campaign : null;
      if (!input) return jsonResponse({ status: "error", message: "That campaign isn't valid." }, 400);
      const c = { subject: String(input.subject || "").slice(0, 200) || "(no subject)", preheader: String(input.preheader || "").slice(0, 200),
        theme: String(input.theme || "plain"), design: globalThis.OddCampaignRender.normalizeDesign(input.design), discount: cleanDiscount(input.discount) };
      const r = await sendCampaignTest(env, c, body.to);
      if (r.error) return jsonResponse({ status: "error", message: r.error }, 400);
      return jsonResponse({ status: "ok", sentTo: r.sentTo });
    }
    // Send now (at empty) or at a time. Sending now starts it: the recipient list is made (and each person's code),
    // then the first few emails go at once; the rest go as the queue runs.
    if (body.action === "scheduleCampaign") {
      const id = campaignIdOf_(body.id);
      if (!(await emailCanSend(env).catch(() => false))) return jsonResponse({ status: "error", message: "Email isn't set up yet, so nothing can be sent." }, 409);
      const at = body.at == null || body.at === "" ? null : String(body.at);
      const penv = campaignPageEnv(env);
      const r = await scheduleCampaign(penv, id, at);
      if (r.error) return jsonResponse({ status: "error", message: r.error }, r.error === "That campaign wasn't found." ? 404 : 409);
      let run = null;
      if (!at) { try { run = await runCampaignQueue(penv, { campaignId: id, limit: 10 }); } catch (e) { console.error("Campaign queue failed:", e); } }
      const c = run ? await getCampaign(penv.DB, id) : r.campaign;
      c.outlook = await campaignOutlook(penv, c).catch(() => null);
      audit({ orgId: null, orderId: null, action: at ? "campaign.scheduled" : "campaign.started",
        detail: { id, name: c.name, subject: c.subject, ...(at ? { at: c.scheduledAt } : { recipients: c.counts.total }), discount: c.discount.mode } });
      return jsonResponse({ status: "ok", campaign: c });
    }
    if (body.action === "cancelCampaign") {
      const r = await cancelCampaign(env.DB, campaignIdOf_(body.id));
      if (r.notReady) return campaignsNotReady_();
      if (r.error) return jsonResponse({ status: "error", message: r.error }, r.error === "That campaign wasn't found." ? 404 : 409);
      audit({ orgId: null, orderId: null, action: "campaign.canceled", detail: { id: r.campaign.id, name: r.campaign.name, sent: r.campaign.counts.sent } });
      return jsonResponse({ status: "ok", campaign: r.campaign });
    }
    // The page, while it shows a campaign that is sending, asks for the next few to go (the hourly run and the desktop
    // program's timer do the same when no one is watching).
    if (body.action === "runCampaignQueue") {
      const id = campaignIdOf_(body.id) || null;
      const penv = campaignPageEnv(env);
      const r = await runCampaignQueue(penv, { campaignId: id, page: true });
      const c = id ? await getCampaign(penv.DB, id) : null;
      if (c) c.outlook = await campaignOutlook(penv, c).catch(() => null);
      return jsonResponse({ status: "ok", ...r, ...(c ? { campaign: c } : {}) });
    }
    // The customer page's "No marketing email" tick (and recording a reply asking to stop).
    if (body.action === "setMarketingOptOut") {
      const r = await setMarketingChoice(env.DB, body.email, !body.optedOut, body.optedOut && body.reply ? "reply" : "admin");
      if (r.notReady) return campaignsNotReady_();
      if (!r.ok) return jsonResponse({ status: "error", message: "That email address doesn't look right." }, 400);
      audit({ orgId: null, orderId: null, action: body.optedOut ? "marketing.opted_out" : "marketing.opted_in", detail: { by: "admin" } });
      return jsonResponse({ status: "ok", marketing: await getMarketingChoice(env.DB, body.email) });
    }
  }

  // ---- importOrders — Orders → Import orders (migrations/0087) ----------------
  // Another store's orders from its export (db.js importOrdersCsv). `rows` are orders, each {order, row, lines}: the
  // browser groups the file's item rows by order number. `dryRun` is the preview; the real run takes the ticked ones.
  if (body.action === "importOrders") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.org || !(await getOrgById(env.DB, body.org))) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
    const rows = Array.isArray(body.rows) ? body.rows.filter(r => r && typeof r === "object" && Array.isArray(r.lines)) : [];
    if (!rows.length) return jsonResponse({ status: "error", message: "There are no orders to import." }, 400);
    if (rows.length > IMPORT_MAX_ROWS) return jsonResponse({ status: "error", message: `That's too many orders in one request (${rows.length}). Send up to ${IMPORT_MAX_ROWS} at a time.` }, 400);
    const dryRun = !!body.dryRun;
    // Every order made is audited (awaited, not left to run after the reply), also when the import throws part-way:
    // importOrdersCsv adds each order to createdIds as it's made, and the audit is written in `finally`.
    const createdIds = [];
    let result;
    try {
      result = await importOrdersCsv(env.DB, body.org, rows,
        { dryRun, rowOffset: Number(body.rowOffset) || 0, seen: Array.isArray(body.seen) ? body.seen.slice(0, 5000).map(String) : [], createdIds });
    } finally {
      // The orders already exist, so an audit write that fails can't refuse them: auditStrict logs it, and the reply
      // still says what was imported.
      if (!dryRun && createdIds.length) await auditStrict({ orgId: body.org, orderId: null, action: "orders.imported",
        detail: { created: createdIds.length, orderIds: createdIds,
          ...(result ? { skipped: result.skipped, unfinished: result.results.filter(x => x.orderId && x.unfinished).map(x => ({ orderId: x.orderId, step: x.unfinished })) }
            : { stoppedPartWay: true }) } });
    }
    return jsonResponse({ status: "ok", ...result });
  }

  // ---- createTestTransaction -------------------------------------------------
  if (body.action === "createTestTransaction") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    const org = body.org;
    if (!org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
    const amount = Number(body.amount);
    if (!amount || !isFinite(amount) || amount < 0.50 || amount > 500) {
      return jsonResponse({ status: "error", message: "The amount must be between $0.50 and $500." }, 400);
    }

    // The clock alone isn't an id: two test transactions in the same millisecond would collide.
    const orderId = "TEST-" + Date.now().toString(36).toUpperCase() + "-" + crypto.getRandomValues(new Uint32Array(1))[0].toString(36).toUpperCase();
    const now = new Date().toISOString();

    await insertOrder(env.DB, {
      orderId, orgId: org, isTest: true,
      taxMode: "inclusive",   // charge exactly the amount typed, whatever the store's tax mode
      customerName: "Admin Test Transaction",
      contact: "", paymentMethod: "Card",
      subtotal: amount, shippingCost: 0, total: amount,
      shippingMethod: "", shippingAddress: null,
      totalWeightOz: 0, placedAt: now,
    }, [{
      productId: "test", name: "Test Transaction", type: "test", size: "", qty: 1,
      unitPrice: amount, personalized: false, persName: "",
      personalizationFee: 0, lineTotal: amount,
    }]);

    if (!env.STRIPE_SECRET_KEY) {
      return jsonResponse({ status: "error", message: "Stripe not configured." }, 500);
    }
    const origin = new URL(request.url).origin;
    const successUrl = origin + "/?stripe=success&orderId=" + encodeURIComponent(orderId) + "&org=" + encodeURIComponent(org);
    const cancelUrl = origin + "/?stripe=cancel&org=" + encodeURIComponent(org);
    const params = new URLSearchParams({
      "payment_method_types[]": "card", mode: "payment",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": String(Math.round(amount * 100)),
      "line_items[0][price_data][product_data][name]": "Admin Test Transaction",
      "line_items[0][quantity]": "1",
      "metadata[orderId]": orderId, "metadata[orgId]": org,
      "payment_intent_data[metadata][orderId]": orderId,
      "payment_intent_data[metadata][orgId]": org,
      success_url: successUrl, cancel_url: cancelUrl,
    });
    let session;
    try {
      const stripeRes = await fetchWithTimeout("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY, "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      session = await stripeRes.json();
    } catch (e) {
      console.error("Test checkout: Stripe session creation failed:", e);
      return jsonResponse({ status: "error", message: "Stripe couldn't be reached. Try again in a moment." }, 502);
    }
    if (!session.url) {
      return jsonResponse({ status: "error", message: "The Stripe payment page couldn't be opened: " + ((session.error && session.error.message) || "unknown") }, 500);
    }
    return jsonResponse({ status: "ok", checkoutUrl: session.url });
  }

  // ---- setFulfillmentStage ---------------------------------------------------
  // The customer's "your order has shipped" email — once, when an order goes from not shipped to
  // shipped (the admin marking it here, or the daily tracking check seeing a carrier scan). Skipped
  // for test/voided orders and for pickups (no ship-to address and no tracking). After the response.
  const sendShippedEmailLater_ = (orderId) => context.waitUntil((async () => {
    if (featureOn("shipping")) await sendShippedEmail_(await getOrderById(env.DB, orderId));   // the shipped email belongs to the Shipping feature
  })().catch((e) => console.error("Shipped email failed for", orderId, e)));
  // …several orders': read together, then an email each; one that fails doesn't stop the rest.
  const sendShippedEmailsLater_ = (orderIds) => context.waitUntil((async () => {
    if (!featureOn("shipping")) return;
    for (const o of await getOrdersByIds(env.DB, orderIds)) await sendShippedEmail_(o).catch((e) => console.error("Shipped email failed for", o.orderId, e));
  })().catch((e) => console.error("Shipped emails failed for", orderIds.join(", "), e)));
  const sendShippedEmail_ = async (o) => {
    if (!o || o.isTest || o.voidedAt) return;
    const label = (o.labels || []).filter(l => !l.voidedAt).slice(-1)[0];
    const tracking = String(o.trackingNumber || (label && label.trackingNumber) || "").trim();
    if (!tracking && !o.shippingAddress) return; // a pickup, not a shipment
    await sendShippedEmail(env, o, { carrier: (label && label.carrier) || shownMethod_(o.shippingMethod), tracking, shippedAt: o.shippedAt });
  };

  // ---- Customer-supplied garments (migrations/0121): checking the customer's own garments in -------------------
  // A line marked "Customer's own garment" never uses a blank: production waits for the customer's garments instead, and
  // they are counted in here, per size, with their condition (db.js checkInGarments: a re-count replaces the last one,
  // and the line's — then the order's — blank step moves on once garments are in). Who may: whoever receives an order's
  // blanks (orders.stepsEarly); undoing a check-in voids its rows (Full). The Customer-supplied garments feature
  // (FEATURE_ACTIONS) — asked again here, as it is off unless switched on. `waiver`: the slip's line (Global settings).
  const garmentLine_ = async (b) => {
    const orderId = String(b.orderId || "").trim();
    if (!orderId || !ORDER_ID_RE.test(orderId)) return { reply: jsonResponse({ status: "error", message: "That isn't an order number." }, 400) };
    const order = await getOrderById(env.DB, orderId);
    if (!order || (b.org && String(b.org) !== order.orgId)) return { reply: jsonResponse({ status: "error", message: "That order wasn't found." }, 404) };
    if (b.itemId === undefined) return { order, orderId };
    const itemId = Number(b.itemId);
    const item = Number.isInteger(itemId) && itemId > 0 ? (order.items || []).find(i => Number(i.sheetRow) === itemId) : null;
    if (!item) return { reply: jsonResponse({ status: "error", message: "That line isn't on this order. Reload the order and try again." }, 400) };
    return { order, orderId, itemId, item };
  };
  const garmentAnswer_ = async (orderId, extra = {}) => {
    const [updated, list, features] = await Promise.all([getOrderById(env.DB, orderId), listGarmentCheckins(env.DB, orderId), getFeatures(env.DB)]);
    const waiver = typeof features.ownGarmentsWaiver === "string" ? features.ownGarmentsWaiver : "";
    return jsonResponse({ status: "ok", orderId, checkins: Array.isArray(list) ? list : (list && list.checkins) || [], waiver,
      order: updated ? orderCostsFor_([updated])[0] : null, ...extra });
  };
  if (body.action === "listGarmentCheckins") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!ownGarmentsOn_()) return featureOffResponse("ownGarments", featureLabel_("ownGarments"));
    const line = await garmentLine_({ orderId: body.orderId, org: body.org });
    if (line.reply) return line.reply;
    const got = await termsCall_(() => garmentAnswer_(line.orderId));
    return got.reply || got.value;
  }
  if (body.action === "checkInGarments") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!ownGarmentsOn_()) return featureOffResponse("ownGarments", featureLabel_("ownGarments"));
    if (body.itemId === undefined) return jsonResponse({ status: "error", message: "Say which line the garments are for." }, 400);
    const counted = garmentCountsOf_(body.counts);
    if (counted.error) return jsonResponse({ status: "error", message: counted.error }, 400);
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    const line = await garmentLine_(body);
    if (line.reply) return line.reply;
    if (line.order.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    if (!line.item.customerOwned) return jsonResponse({ status: "error", message: "That line isn't marked as the customer's own garments." }, 409);
    if (line.item.cancelDate) return jsonResponse({ status: "error", message: "That line was cancelled." }, 409);
    const at = when ? when.at : new Date().toISOString();
    const got = await termsCall_(() => checkInGarments(env.DB, { orderId: line.orderId, itemId: line.itemId, counts: counted.counts, by: String(adminActor(request) || "").slice(0, 200), at }));
    if (got.reply) return got.reply;
    const expected = counted.counts.reduce((n, c) => n + c.expectedQty, 0), received = counted.counts.reduce((n, c) => n + c.receivedQty, 0);
    audit({ orgId: line.order.orgId, orderId: line.orderId, action: "order.garments_checked_in",
      detail: { itemId: line.itemId, name: line.item.name || "", expected, received, at,
        counts: counted.counts.map(c => ({ size: c.size, expected: c.expectedQty, received: c.receivedQty, condition: c.condition, ...(c.note ? { note: c.note } : {}) })) } });
    return garmentAnswer_(line.orderId, { itemId: line.itemId });
  }
  if (body.action === "undoGarmentCheckin") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!ownGarmentsOn_()) return featureOffResponse("ownGarments", featureLabel_("ownGarments"));
    if (body.itemId === undefined) return jsonResponse({ status: "error", message: "Say which line the garments are for." }, 400);
    const line = await garmentLine_(body);
    if (line.reply) return line.reply;
    if (line.order.voidedAt) return jsonResponse({ status: "error", message: "This order is voided." }, 409);
    if (!line.item.customerOwned) return jsonResponse({ status: "error", message: "That line isn't marked as the customer's own garments." }, 409);
    // db.js undoGarmentCheckin's own refusals, asked before the audit row so a refused Undo leaves none.
    if (line.order.completedAt) return jsonResponse({ status: "error", message: "This order is completed." }, 409);
    if (line.item.cancelDate) return jsonResponse({ status: "error", message: "That line is cancelled." }, 409);
    if (!(Array.isArray(line.item.checkins) && line.item.checkins.length) && !line.item.ownReceivedAt)
      return jsonResponse({ status: "error", message: "Nothing has been checked in for that line." }, 409);
    // Audited first, with what is being taken back: the line goes back to waiting on the customer's garments.
    const auditErr = await auditStrict({ orgId: line.order.orgId, orderId: line.orderId, action: "order.garments_checkin_undone",
      detail: { itemId: line.itemId, name: line.item.name || "", before: { ownReceivedAt: line.item.ownReceivedAt || null,
        counts: (Array.isArray(line.item.checkins) ? line.item.checkins : []).map(c => ({ size: c.size, expected: c.expectedQty, received: c.receivedQty, condition: c.condition })) } } });
    if (auditErr) return auditErr;
    const got = await termsCall_(() => undoGarmentCheckin(env.DB, { orderId: line.orderId, itemId: line.itemId, by: String(adminActor(request) || "").slice(0, 200) }));
    if (got.reply) return got.reply;
    return garmentAnswer_(line.orderId, { itemId: line.itemId });
  }

  if (body.action === "setFulfillmentStage") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const vbad = await checkVendors_(); if (vbad) return vbad; }
    if (!body.org || !body.orderId || !body.stage) {
      return jsonResponse({ status: "error", message: "Pick a shop, an order and a stage." }, 400);
    }
    { const no = stageDenied_(String(body.stage)); if (no) return no; }
    if (body.stage === "designApproved" && !featureOn("designVerification")) return featureOffResponse("designVerification", featureLabel_("designVerification"));
    // Stage order is enforced here, not just in the browser (stagePrereqError mirrors FULFILLMENT_STAGES).
    const stageOrder = await getOrderById(env.DB, String(body.orderId));
    const why = stagePrereqError(stageOrder, body.stage);
    if (why) return jsonResponse({ status: "error", message: `Can't mark ${body.stage}: ${why}.` }, 409);
    // Already done (phase 12): a second mark would only move its date (that's Dates…), and a board drawn a while ago
    // or a second tab makes one likely. The blank steps and Shipped keep their first date anyway.
    { const done = stageAlreadyDone_(stageOrder, body.stage); if (done) return jsonResponse({ status: "error", code: "already_done", message: done }, 409); }
    // When it happened (the admin's date and time, default now) — it must fit the order's other dates.
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    if (when) { const bad = stageTimeError(stageOrder, body.stage, when.at); if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
    { const locked = await periodGuard(body); if (locked) return locked; }
    // Which line items a per-item blank stage applies to (migrations/0039); absent = all active lines. The receive
    // window sends `items` [{orderId, itemId}] (as the bulk bar does) — it used to be ignored here, so receiving some
    // lines from one order's stage menu received all of them.
    const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(Number).filter(Boolean)
      : Array.isArray(body.items) ? body.items.filter(it => String(it && it.orderId || body.orderId) === String(body.orderId)).map(it => Number(it.itemId)).filter(Boolean)
      : undefined;
    const extras =
      body.stage === "blankOrdered"
        ? { vendor: body.vendor || "", vendorOrderId: body.vendorOrderId || "", estimatedDelivery: body.estimatedDelivery || "", itemIds }
      : body.stage === "blankShipped"
        ? { shippedAt: body.shippedAt || "", itemIds }
      : body.stage === "blankReceived"
        ? { blankCondition: body.condition || "Good", itemConditions: body.itemConditions || [], itemIds }
      : body.stage === "shipped"
        ? { trackingNumber: body.trackingNumber || "" }
        : {};
    if (when) extras.at = when.at;
    const res = await setFulfillmentStage(env.DB, body.orderId, body.stage, extras);
    const at = (res && res.at) || (when && when.at) || new Date().toISOString();
    if (body.stage === "shipped" && res && res.changed) sendShippedEmailLater_(body.orderId);
    if (body.stage === "readyForPickup" && res && res.changed) sendPickupEmailLater_(body.orderId);
    if (body.stage === "designApproved" && isDesktopEdition(env)) await approvePendingDesignVerifications(env.DB, body.orderId, at);
    audit({ orgId: body.org, orderId: body.orderId, action: "order.fulfillment_stage",
      detail: { stage: body.stage, ...extras } });
    return jsonResponse({ status: "ok", timestamp: at });
  }

  // Orders → stage "Use blanks from stock" / Run order → "Use from stock": the order's waiting lines take
  // their blanks from stock on hand (marked ordered + received now, "In stock") — refused, with what's
  // short, unless the stock covers all of them (useBlanksFromStock in db.js). On an order not paid yet it is how staff
  // set stock aside for it ("Set aside stock"): finished pieces first, then blanks.
  if (body.action === "useBlanksFromStock") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const order = body.orderId ? await getOrderById(env.DB, String(body.orderId)) : null;
    if (!order || (body.org && order.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    const why = workCleared(order) || order.digitalOnly ? stagePrereqError(order, "blankOrdered") : "";
    if (why) return jsonResponse({ status: "error", message: `Can't use blanks from stock: ${why}.` }, 409);
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    if (when) { const bad = stageTimeError(order, "blankReceived", when.at); if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
    let res;
    try { res = await useBlanksFromStock(env.DB, order.orderId, when ? when.at : null); }
    catch (e) { if (e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
    audit({ orgId: order.orgId, orderId: order.orderId, action: "order.blanks_from_stock",
      detail: { ...(workCleared(order) ? {} : { unpaid: true }), lines: res.lines.map(l => l.finished ? { itemId: l.itemId, qty: l.qty, finished: l.name, size: l.size } : { itemId: l.itemId, qty: l.qty, blank: l.blank, color: l.color, size: l.size }) } });
    return jsonResponse({ status: "ok", lines: res.lines });
  }

  // Orders → "Release set-aside stock": lets go of what staff set aside for an order that isn't paid (or was refunded in
  // full), so other orders can have it (releaseSetAsideStock in db.js).
  if (body.action === "releaseSetAsideStock") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const order = body.orderId ? await getOrderById(env.DB, String(body.orderId)) : null;
    if (!order || (body.org && order.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    let res;
    try { res = await releaseSetAsideStock(env.DB, order.orderId); }
    catch (e) { if (e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
    audit({ orgId: order.orgId, orderId: order.orderId, action: "order.stock_released", detail: { lines: res.lines } });
    return jsonResponse({ status: "ok", lines: res.lines });
  }

  // Orders → a line's "Choose garment" (migrations/0134): the actual garment for one line, in place of its product's
  // blank. Stock, cost, what to buy and the work lists follow it.
  if (body.action === "getLineBlankChoices" || body.action === "setLineBlank") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const order = body.orderId ? await getOrderById(env.DB, String(body.orderId)) : null;
    if (!order || (body.org && order.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    try {
      if (body.action === "getLineBlankChoices") return jsonResponse({ status: "ok", ...(await getLineBlankChoices(env.DB, order.orderId, Number(body.itemId))) });
      const res = await setLineBlank(env.DB, order.orderId, Number(body.itemId), body.blankId ? { blankId: body.blankId, color: body.color, size: body.size } : null);
      audit({ orgId: order.orgId, orderId: order.orderId, action: "order.line_garment_changed", detail: { itemId: Number(body.itemId), item: res.name, from: res.from, to: res.to, ...(res.blanksAgain.length ? { blanksAgain: res.blanksAgain } : {}) } });
      return jsonResponse({ status: "ok", from: res.from, to: res.to, blanksAgain: res.blanksAgain });
    } catch (e) { if (e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
  }

  // ---- Blank shipments (migrations/0039): multiple tracking numbers per blank order ----------
  if (body.action === "addBlankShipment") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const vbad = await checkVendors_(); if (vbad) return vbad; }
    const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(Number).filter(Boolean) : [];
    if (!itemIds.length) return jsonResponse({ status: "error", message: "Pick at least one line item." }, 400);
    if (itemIds.length > BLANK_SHIPMENT_MAX_ITEMS_) return jsonResponse({ status: "error", message: `At most ${BLANK_SHIPMENT_MAX_ITEMS_} lines in one shipment.` }, 400);
    try {
      const id = await addBlankShipment(env.DB, { carrier: body.carrier, trackingNumber: body.trackingNumber, vendor: body.vendor, shippedAt: body.shippedAt, itemIds });
      audit({ orgId: body.org || null, orderId: body.orderId || null, action: "blank.shipment_added",
        detail: { shipmentId: id, carrier: body.carrier || "", trackingNumber: body.trackingNumber || "", itemIds } });
      return jsonResponse({ status: "ok", shipmentId: id });
    } catch (e) { return jsonResponse({ status: "error", message: e.userFacing ? e.message : "The shipment wasn't added. Try again." }, e.userFacing ? 400 : 500); }
  }
  if (body.action === "updateBlankShipment") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.id) return jsonResponse({ status: "error", message: "Pick a shipment." }, 400);
    const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(Number).filter(Boolean) : [];
    if (!itemIds.length) return jsonResponse({ status: "error", message: "Pick at least one line item." }, 400);
    if (itemIds.length > BLANK_SHIPMENT_MAX_ITEMS_) return jsonResponse({ status: "error", message: `At most ${BLANK_SHIPMENT_MAX_ITEMS_} lines in one shipment.` }, 400);
    try {
      await updateBlankShipment(env.DB, Number(body.id), { carrier: body.carrier, trackingNumber: body.trackingNumber, shippedAt: body.shippedAt, itemIds });
      audit({ orgId: body.org || null, orderId: body.orderId || null, action: "blank.shipment_updated",
        detail: { shipmentId: Number(body.id), carrier: body.carrier || "", trackingNumber: body.trackingNumber || "", itemIds } });
      return jsonResponse({ status: "ok" });
    } catch (e) { return jsonResponse({ status: "error", message: e.userFacing ? e.message : "The shipment wasn't updated. Try again." }, e.userFacing ? 400 : 500); }
  }
  if (body.action === "deleteBlankShipment") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.id) return jsonResponse({ status: "error", message: "Pick a shipment." }, 400);
    await deleteBlankShipment(env.DB, Number(body.id));
    audit({ orgId: body.org || null, orderId: body.orderId || null, action: "blank.shipment_deleted", detail: { shipmentId: Number(body.id) } });
    return jsonResponse({ status: "ok" });
  }
  if (body.action === "getBlankShipments") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.orderId) return jsonResponse({ status: "error", message: "Pick an order." }, 400);
    return jsonResponse({ status: "ok", shipments: await getBlankShipmentsForOrder(env.DB, String(body.orderId)) });
  }

  // ---- bulkSetFulfillmentStage -----------------------------------------------
  if (body.action === "bulkSetFulfillmentStage") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const vbad = await checkVendors_(); if (vbad) return vbad; }
    if (!Array.isArray(body.orderIds) || !body.stage) {
      return jsonResponse({ status: "error", message: "Pick the orders and a stage." }, 400);
    }
    if (body.orderIds.length > BULK_STAGE_MAX) {
      return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${BULK_STAGE_MAX}.` }, 400);
    }
    if (!body.orderIds.every((id) => typeof id === "string" && ORDER_ID_RE.test(id))) {
      return jsonResponse({ status: "error", message: "One of those isn't an order number." }, 400);
    }
    const VALID_STAGES = new Set(["blankOrdered","blankShipped","blankReceived","manufactured","digitizingComplete","designApproved","qaPacked","readyForPickup","shipped","delivered"]);
    if (!VALID_STAGES.has(body.stage)) {
      return jsonResponse({ status: "error", message: "That isn't one of the order stages." }, 400);
    }
    { const no = stageDenied_(String(body.stage)); if (no) return no; }
    if (body.stage === "designApproved" && !featureOn("designVerification")) return featureOffResponse("designVerification", featureLabel_("designVerification"));
    // Optional per-order line-item selection (migrations/0039): body.items = [{orderId, itemId}].
    // Lets one bulk action span orders and pick specific lines for a blank stage.
    const itemsByOrder = byId_();
    if (Array.isArray(body.items)) for (const it of body.items) {
      const oid = String(it.orderId || ""), iid = Number(it.itemId);
      if (oid && iid) (itemsByOrder[oid] = itemsByOrder[oid] || []).push(iid);
    }
    const blankOrderedExtras = body.stage === "blankOrdered" ? {
      vendor:            String(body.vendor || "").slice(0, 100),
      vendorOrderId:     String(body.vendorOrderId || "").slice(0, 100),
      estimatedDelivery: String(body.estimatedDelivery || "").slice(0, 20),
    } : {};
    const blankShippedExtras = body.stage === "blankShipped" ? { shippedAt: String(body.shippedAt || "").slice(0, 30) } : {};
    const blankReceivedExtras = body.stage === "blankReceived" ? {
      blankCondition: ["Good","Other"].includes(String(body.condition || "")) ? String(body.condition) : "Good",
      itemConditions: Array.isArray(body.itemConditions)
        ? body.itemConditions.slice(0, 500).map(ic => ({
            itemId:    Number(ic.sheetRow) || 0,
            condition: ["Good","Other"].includes(String(ic.condition || "")) ? String(ic.condition) : "Good",
            note:      String(ic.note || "").slice(0, 200),
          })).filter(ic => ic.itemId >= 1)
        : [],
    } : {};
    const shippedExtras = body.stage === "shipped" && body.trackingNumber
      ? { trackingNumber: String(body.trackingNumber).slice(0, 100) }
      : {};
    const extras = { ...blankOrderedExtras, ...blankShippedExtras, ...blankReceivedExtras, ...shippedExtras };
    // One date and time for every order picked (default now); an order it doesn't fit is skipped, saying why.
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    { const locked = await periodGuard(body); if (locked) return locked; }
    if (when) extras.at = when.at;
    let updated = 0, skipped = 0;
    const errors = [];
    // Every order read at once (one search, one read of each child table), not one full read per order.
    const loaded = byId_();
    for (const o of await getOrdersByIds(env.DB, body.orderIds)) loaded[o.orderId] = o;
    const fit = [];
    for (const orderId of new Set(body.orderIds)) {
      const ord = loaded[orderId] || null;
      let why = "";
      try { why = stagePrereqError(ord, body.stage) || (when ? stageTimeError(ord, body.stage, when.at) : ""); }
      catch (e) { errors.push(orderId + ": " + e.message); skipped++; continue; }
      if (why) { errors.push(`${orderId}: can't mark ${body.stage} — ${why}`); skipped++; } else fit.push(orderId);
    }
    // All of them by the same few statements (setFulfillmentStages). Should that fail, one at a time, so an order that
    // can't be changed doesn't hold up the others and is named in the answer.
    const changed = [];
    const mark = async (ids) => {
      const got = await setFulfillmentStages(env.DB, ids, body.stage, { ...extras, itemIdsBy: itemsByOrder });
      if (body.stage === "designApproved" && isDesktopEdition(env)) for (const id of ids) await approvePendingDesignVerifications(env.DB, id, new Date().toISOString());
      for (const id of ids) if (got.get(id) && got.get(id).changed) changed.push(id);
      updated += ids.length;
    };
    try { if (fit.length) await mark(fit); }
    catch (e) {
      console.error("Marking the orders together failed:", e);
      for (const orderId of fit) { try { await mark([orderId]); } catch (e1) { errors.push(orderId + ": " + e1.message); skipped++; } }
    }
    if (body.stage === "shipped" && changed.length) sendShippedEmailsLater_(changed);
    if (body.stage === "readyForPickup" && changed.length) sendPickupEmailsLater_(changed);
    if (updated > 0) {
      audit({ orgId: body.org || null, orderId: null, action: "order.bulk_fulfillment_stage",
        detail: { stage: body.stage, updated, skipped, orderIds: body.orderIds.slice(0, 50) } });
    }
    return jsonResponse({ status: "ok", updated, skipped, errors });
  }

  // ---- cancelLineItem --------------------------------------------------------
  // The large order discount after lines are cancelled (migrations/0132): an order that has one gets it worked out again
  // from the lines left, as an edit does — none once they no longer reach every vendor's free shipping.
  const reworkLargeOrder_ = async (orderId) => {
    try {
      await setOrderLargeDiscount(env.DB, orderId, await orderLargeOrderCentsNow(env.DB, orderId), { totals: false });   // the totals follow
      await recalcOrderTotals(env.DB, orderId);
    } catch (e) { console.error("Large order discount not worked out again for", orderId, e); }
  };
  if (body.action === "cancelLineItem") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    if (!body.org || !body.sheetRow) return jsonResponse({ status: "error", message: "Pick a shop and an order." }, 400);
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    if (when) {
      const [o0] = await getLineOrderDates(env.DB, [body.sheetRow]);
      const bad = o0 ? stageTimeError(o0, "cancelled", when.at) : "";
      if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409);
    }
    const discounted = (await largeDiscountLines(env.DB, [body.sheetRow])).length > 0;   // asked before the cancel
    const { lateCancel, changed } = await cancelLineItemWithReason(env.DB, body.sheetRow, body.reason || "", when ? when.at : null);
    // Already cancelled (a double click, a retry, another admin): left as it was — no second email or audit entry.
    if (changed === false) return jsonResponse({ status: "ok", alreadyCancelled: true, lateCancel: false, emailSent: false });

    const item = await getOrderItemById(env.DB, body.sheetRow);
    let emailSent = false;
    if (item) {
      if (discounted) await reworkLargeOrder_(item.orderId);
      const order = await getOrderById(env.DB, item.orderId, { brief: true });
      if (order && order.contact) {
        emailSent = await sendCancellationEmail(env, order, [item], body.reason || "", lateCancel);
      }
      audit({ orgId: body.org, orderId: item.orderId, action: "item.cancelled",
        detail: { itemId: body.sheetRow, name: item.name, size: item.size, reason: body.reason || "", lateCancel } });
    }
    return jsonResponse({ status: "ok", lateCancel, emailSent });
  }

  // ---- bulkCancelLineItems ---------------------------------------------------
  if (body.action === "bulkCancelLineItems") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    if (!Array.isArray(body.sheetRows)) return jsonResponse({ status: "error", message: "Pick at least one order." }, 400);
    if (body.sheetRows.length > BULK_CANCEL_LINES_MAX)
      return jsonResponse({ status: "error", message: `Too many items at once (at most ${BULK_CANCEL_LINES_MAX}) — reload the page and try again.` }, 400);
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    // An order with the large order discount has it worked out again (about 20 queries), so one request takes one such
    // order; the other ones' lines aren't touched and go back as `left`, for the admin page to send again.
    const oneByOne = new Map((await largeDiscountLines(env.DB, body.sheetRows)).map(r => [r.itemId, r.orderId]));
    const first = oneByOne.get(Number(body.sheetRows.find(id => oneByOne.has(Number(id)))));
    const left = body.sheetRows.filter(id => oneByOne.has(Number(id)) && oneByOne.get(Number(id)) !== first);
    if (left.length) body.sheetRows = body.sheetRows.filter(id => !left.includes(id));
    if (when) for (const o of await getLineOrderDates(env.DB, body.sheetRows)) {
      const bad = stageTimeError(o, "cancelled", when.at);
      if (bad) return jsonResponse({ status: "error", message: `${o.orderId}: ${bad}.` }, 409);
    }
    const did = await cancelLinesWithReason(env.DB, body.sheetRows, body.reason || "", when ? when.at : null);
    // A line already cancelled is left as it was and isn't in the customer's email again.
    const seen = new Set(), results = body.sheetRows.map(itemId => {
      const r = did.get(Number(itemId)), again = seen.has(Number(itemId));
      seen.add(Number(itemId));
      return r && r.changed && !again ? { itemId, lateCancel: r.lateCancel } : { itemId, lateCancel: false, alreadyCancelled: true };
    });
    const cancelledByOrder = byId_();
    for (const [itemId, r] of did) if (r.changed) (cancelledByOrder[r.orderId] = cancelledByOrder[r.orderId] || []).push({ itemId, lateCancel: r.lateCancel });
    const orderNow = new Map((await getOrdersByIds(env.DB, Object.keys(cancelledByOrder).filter(id => id !== first), { brief: true })).map(o => [o.orderId, o]));
    for (const [orderId, lines] of Object.entries(cancelledByOrder)) {
      if (orderId === first) await reworkLargeOrder_(orderId);
      const order = orderNow.get(orderId) || await getOrderById(env.DB, orderId, { brief: true });   // the email has the totals as they are now
      const items = lines.map(l => ({ ...((order && order.items) || []).find(i => Number(i.sheetRow) === l.itemId), lateCancel: l.lateCancel }));
      if (order && order.contact) {
        const anyLate = items.some((it) => it.lateCancel);
        await sendCancellationEmail(env, order, items, body.reason || "", anyLate);
      }
    }
    const cancelledCount = results.filter(r => !r.alreadyCancelled).length;
    if (cancelledCount > 0) {
      audit({ orgId: body.org || null, orderId: null, action: "item.bulk_cancelled",
        detail: { count: cancelledCount, reason: body.reason || "", orderIds: Object.keys(cancelledByOrder) } });
    }
    return jsonResponse({ status: "ok", results, ...(left.length ? { left } : {}) });
  }

  // ---- setLineItemRefund -----------------------------------------------------
  if (body.action === "setLineItemRefund") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    if (!body.org || !body.sheetRow) return jsonResponse({ status: "error", message: "Pick a shop and an order." }, 400);
    const when = actionTime(body);
    if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
    if (when) {
      const [o0] = await getLineOrderDates(env.DB, [body.sheetRow]);
      const bad = o0 ? stageTimeError(o0, "refunded", when.at) : "";
      if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409);
    }
    // How the money went back (the line's Record refund, 2026-11). Venmo, Zelle, check, cash or other: the refund
    // goes into the payments ledger too, exactly as 💰 Payments → Record refund would put it — so the balance, Net
    // kept, the revenue and sales-tax reports and Reconcile all see it, not just the line. Card: the refund is
    // made in Stripe and its webhook records it, so the line is only noted (recording it here would count it
    // twice). No method (an older page): the line only, as before.
    const amount = Math.max(0, Number(body.refundAmount) || 0);
    const method = body.method == null || body.method === "" ? "" : String(body.method).toLowerCase();
    if (method && !PAYMENT_METHODS.includes(method)) return jsonResponse({ status: "error", message: "Choose how the refund was paid." }, 400);
    const refundItem = await getOrderItemById(env.DB, body.sheetRow);
    if (!refundItem) return jsonResponse({ status: "error", message: "That line wasn't found." }, 404);
    const toLedger = !!method && method !== "card" && amount > 0;
    if (toLedger) {
      const order = await getOrderById(env.DB, refundItem.orderId);
      if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
      const refused = await recordLineRefund_(order, refundItem.id, refundItem.name, amount, method, when ? when.at : null, order.netReceived);
      if (refused) return refused;
    }
    await setLineItemRefund(env.DB, body.sheetRow, amount, when ? when.at : null);
    audit({ orgId: body.org, orderId: refundItem.orderId, action: "item.refund_set",
      detail: { itemId: body.sheetRow, name: refundItem.name, refundAmount: amount, method, inPayments: toLedger } });
    return jsonResponse({ status: "ok", ledger: toLedger });
  }

  // ---- editOrder — change/add/remove items, optionally request payment --------
  if (body.action === "editOrder") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const removals = (Array.isArray(body.removals) ? body.removals : []).filter(r => r && Number(r.itemId));
    const updates = (Array.isArray(body.updates) ? body.updates : []).filter(u => u && Number(u.itemId));
    const additions = (Array.isArray(body.additions) ? body.additions : []).filter(a => a && typeof a === "object");
    // Taking a line off cancels it and a refund is a refund: they need what Cancel and Refund need on their own
    // (permissions.js), and asking the customer to pay needs Payments.
    if (removals.length && !can_("orders.details", "full")) return forbidden_("Your role can't remove items from an order. Ask an admin.");
    if (removals.some(r => Number(r.refundAmount) > 0) && !can_("orders.payments", "full")) return forbidden_("Your role can't record refunds. Ask an admin.");
    if (body.requestPayment && !can_("orders.payments", "edit")) return forbidden_("Your role can't request payments. Ask an admin.");
    // Customer-supplied garments (phase 7): marking a line as the customer's own (customerOwned true) needs the feature on;
    // unmarking one (false) always works. Left out, a changed line keeps what it was.
    if (updates.concat(additions).some(x => x.customerOwned === true) && !ownGarmentsOn_()) return ownGarmentsLineOff_();
    { const locked = await periodGuard(body); if (locked) return locked; }

    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);

    const order = await getOrderById(env.DB, orderId);
    if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    const orgId = order.orgId;
    // Every line removed or changed must be one of this order's (the closed-month check and the totals are this order's).
    const lineIds = new Set((order.items || []).map(i => Number(i.sheetRow)));
    if (removals.concat(updates).some(x => !lineIds.has(Number(x.itemId))))
      return jsonResponse({ status: "error", message: "An item in this edit isn't on this order. Reload the order and try again." }, 400);

    // A refund on a line taken off: how it was paid back (`refundMethod`, as the line's Record refund asks). Not
    // card: it goes into the payments ledger too (recordLineRefund_). Card: Stripe's webhook records it, so the
    // line is only noted. None (an older page): the line only, as before. All of them together can't be more
    // than the order still holds, checked before anything is written.
    for (const r of removals) {
      const m = r.refundMethod == null || r.refundMethod === "" ? "" : String(r.refundMethod).toLowerCase();
      if (m && !PAYMENT_METHODS.includes(m)) return jsonResponse({ status: "error", message: "Choose how the refund was paid." }, 400);
      r.refundMethod = m;
    }
    const ledgerRefund = (r) => Number(r.refundAmount) > 0 && !!r.refundMethod && r.refundMethod !== "card";
    const ledgerCents = removals.filter(ledgerRefund).reduce((sum, r) => sum + Math.round(Number(r.refundAmount) * 100), 0);
    if (ledgerCents > Math.round(order.netReceived * 100))
      return jsonResponse({ status: "error", message: `Refunds can't be more than the $${order.netReceived.toFixed(2)} kept on this order.` }, 400);
    let keptForRefunds = order.netReceived;
    // Original total for computing price diff
    const originalTotal = order.total;

    // Price every change and addition first (re-priced from D1 — for a configurable line the picks are
    // re-validated and the stored snapshot is rebuilt server-side, never trusted from the client), so a
    // line that can't be priced refuses the whole edit before anything is written.
    const updateWrites = [];
    const lookups = priceLookups();   // the shop's published catalog, read once for every change
    // Why a line has no price: the reason for the person editing, or (the catalog couldn't be read) to try again.
    const editNotPriced_ = (e) => {
      if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400);
      console.error("editOrder: a line couldn't be priced on", orderId, e);
      return jsonResponse({ status: "error", message: "The items couldn't be priced right now, so nothing was changed. Try again in a minute." }, 503);
    };
    // Quantity breaks (migrations/0109): the pieces of each product on the order as it will be after this edit — its
    // lines still on it (not cancelled, not removed here) at their new quantities, and the lines added. Only the lines
    // changed or added here are priced again; the others keep the price they were sold at, even if this edit takes
    // the order into or out of a break, since repricing a line the customer didn't touch would change a sale already made.
    const removedIds = new Set(removals.map(r => Number(r.itemId)));
    const updateById = new Map(updates.map(u => [Number(u.itemId), u]));
    const cart = updates.concat(additions);
    const { results: named } = await env.DB.prepare("SELECT productId, name, type FROM products WHERE orgId=? AND productId IN (SELECT value FROM json_each(?))")
      .bind(orgId, JSON.stringify([...new Set(cart.map(x => String(x.productId || "")))])).all();
    const productNamed = new Map(named.map(p => [p.productId, p]));
    const editBreakQty = orderBreakQty_([
      ...(order.items || []).filter(i => !i.cancelDate && !removedIds.has(Number(i.sheetRow)))
        .map(i => { const u = updateById.get(Number(i.sheetRow)); return u ? { productId: u.productId, qty: Number(u.qty) || 1 } : { productId: i.productId, qty: Number(i.qty) || 1 }; }),
      ...additions.map(a => ({ productId: a.productId, qty: Number(a.qty) || 1 }))]);
    for (const upd of updates) {
      const itemId = Number(upd.itemId);
      let unitPrice = 0, personalizationFee = 0, lineConfig;
      let pricing = null;
      // The customer's own design stays on the line: rebuilt from the line's saved copy, never
      // from the request (migrations/0054). Adding one from here isn't offered — Files is.
      const saved = (order.items || []).find(i => Number(i.sheetRow) === itemId);
      try {
        pricing = await priceItem(env.DB, orgId, upd.productId, upd.size, Number(upd.qty) || 1, !!upd.personalized, upd.config,
          { custom: saved && saved.productId === upd.productId ? customFromConfig(saved.config) : {}, lookups, cart, breakQty: editBreakQty.get(upd.productId) || Number(upd.qty) || 1 });
      } catch (e) {
        return editNotPriced_(e);
      }
      unitPrice = pricing.unitPrice; personalizationFee = pricing.personalizationFee; lineConfig = pricing.config;
      const prod = productNamed.get(upd.productId);
      updateWrites.push([itemId, {
        productId: upd.productId,
        name:  prod ? prod.name  : String(upd.name  || "").slice(0, 200),
        type:  prod ? prod.type  : String(upd.type  || "").slice(0, 80),
        size:  String(upd.size  || "").slice(0, 40),
        qty:   Number(upd.qty)  || 1,
        unitPrice, personalized: !!upd.personalized,
        persName: String(upd.persName || "").slice(0, 200),
        personalizationFee,
        // The shipping surcharge in the new price (migrations/0132).
        surchargeCents: (Number(pricing.surchargeCents) || 0) * (Number(upd.qty) || 1),
        ...(lineConfig ? { config: lineConfig } : {}),
        ...(typeof upd.customerOwned === "boolean" ? { customerOwned: upd.customerOwned } : {}),
      }]);
    }
    const additionWrites = [];
    for (const add of additions) {
      let unitPrice = 0, personalizationFee = 0, lineConfig;
      let pricing = null;
      try {
        // A new line of a plain product made from the customer's own design (ticked in the window): its entry, with
        // no file yet (Files), and its add-on — as Local sale does. On a product with choices it's a pick in add.config.
        pricing = await priceItem(env.DB, orgId, add.productId, add.size, Number(add.qty) || 1, !!add.personalized, add.config,
          { lookups, cart, breakQty: editBreakQty.get(add.productId) || Number(add.qty) || 1, ...(add.customDesign === true ? { custom: { [CUSTOM_PLAIN_LOCATION]: null } } : {}) });
      } catch (e) {
        return editNotPriced_(e);
      }
      unitPrice = pricing.unitPrice; personalizationFee = pricing.personalizationFee; lineConfig = pricing.config;
      const prod = productNamed.get(add.productId);
      additionWrites.push({
        productId: add.productId,
        name:  prod ? prod.name  : String(add.name  || "").slice(0, 200),
        type:  prod ? prod.type  : String(add.type  || "").slice(0, 80),
        size:  String(add.size  || "").slice(0, 40),
        qty:   Number(add.qty)  || 1,
        unitPrice, personalized: !!add.personalized,
        persName: String(add.persName || "").slice(0, 200),
        personalizationFee,
        surchargeCents: (Number(pricing.surchargeCents) || 0) * (Number(add.qty) || 1),
        ...(lineConfig ? { config: lineConfig } : {}),
        ...(add.customerOwned === true ? { customerOwned: true } : {}),
      });
    }

    // Then write: removals (cancel + optional refund), changes, additions. Should a write fail partway, the
    // order's totals are still worked out again and the audit log says the edit was left incomplete.
    let addedIds = [], written = 0;
    const blanksAgain = [], saved = {};   // changed lines whose blanks were ordered or in, and no longer cover them; saved.reopened: it was marked made
    const reasonOf = (r) => String(r.reason || "Admin edit").slice(0, 200);
    const lineName = (id) => { const line = (order.items || []).find(i => Number(i.sheetRow) === id); return line ? line.name : ""; };
    try {
      if (!removals.length || await takeOffLines_(order, removals.map(r => ({ itemId: Number(r.itemId), name: lineName(Number(r.itemId)), reason: reasonOf(r),
        refund: Number(r.refundAmount) || 0, method: ledgerRefund(r) ? r.refundMethod : "" })))) {
        written += removals.length;
      } else for (const removal of removals) {   // one at a time, stopping at the refund that can't be recorded
        const itemId = Number(removal.itemId);
        await cancelLineItemWithReason(env.DB, itemId, reasonOf(removal));
        written++;
        const refund = Number(removal.refundAmount);
        if (ledgerRefund(removal)) {
          const refused = await recordLineRefund_(order, itemId, lineName(itemId), refund, removal.refundMethod, null, keptForRefunds);
          if (refused) throw Object.assign(new Error("The refund for " + (lineName(itemId) || "a line") + " wasn't recorded."), { reply: refused });
          keptForRefunds -= refund;
        }
        if (refund > 0) await setLineItemRefund(env.DB, itemId, refund);
      }
      addedIds = await saveOrderItems(env.DB, orderId, orgId, { updates: updateWrites, additions: additionWrites, totals: false, blanksAgain, done: saved });
      written += updateWrites.length + additionWrites.length;
    } catch (e) {
      if (written) {
        await recalcOrderTotals(env.DB, orderId).catch((e2) => console.error("editOrder: totals not recalculated for", orderId, e2));
        audit({ orgId, orderId, action: "order.edited", detail: { removals: removals.length, updates: updates.length, additions: additions.length,
          incomplete: true, error: String((e && e.message) || e).slice(0, 200) } });
      }
      // A refund refused because another one took the money first (recordLineRefund_): its own answer, not a crash.
      if (e && e.reply) return e.reply;
      throw e;
    }

    // The large order discount follows the edit (migrations/0132): an order that had one gets it worked out again from
    // its lines as they are now — the whole of their surcharge while its blanks still reach every vendor's free
    // shipping, none once they don't. Codes on the order then come off what is left.
    if (Number(order.largeOrderDiscount) > 0) {
      try { await setOrderLargeDiscount(env.DB, orderId, await orderLargeOrderCentsNow(env.DB, orderId, lookups), { totals: false }); }
      catch (e) { console.error("editOrder: large order discount not worked out again for", orderId, e); }
    }

    // Recalculate order totals
    const { subtotal, total } = await recalcOrderTotals(env.DB, orderId);
    const priceDiff = Math.round((total - originalTotal) * 100) / 100;

    // Optionally create Stripe payment link + email for extra amount owed
    let paymentUrl = null, emailSent = false;
    if (body.requestPayment && priceDiff > 0) {
      if (!env.STRIPE_SECRET_KEY) {
        return jsonResponse({ status: "error", message: "Stripe isn't set up." }, 500);
      }
      if (!order.contact || !order.contact.includes("@")) {
        return jsonResponse({ status: "error", message: "This order has no valid email address on file, so payment can't be requested." }, 400);
      }
      const amountCents = Math.round(priceDiff * 100);
      let orgSubdomain = "";
      try { const o = await getOrgById(env.DB, orgId); if (o) orgSubdomain = o.subdomain || ""; } catch (_) {}
      const origin = orgSubdomain ? `https://${orgSubdomain}.${rootDomain(env)}` : new URL(request.url).origin;
      const page = await createCheckoutSession(env, {
        orderId, orgId, amountCents, afterPaid: true, expiresInSec: CHECKOUT_LINK_SECONDS,
        name: "Order adjustment — " + orderId, description: "Balance due for order changes",
        metadata: { type: "order_edit_payment" }, customerEmail: order.contact,
        successUrl: origin + "/?stripe=success&orderId=" + encodeURIComponent(orderId) + "&org=" + encodeURIComponent(orgId),
        cancelUrl: origin + "/",
      });
      if (page.error) return jsonResponse({ status: "error", message: "The order was saved, but the payment link couldn't be made: " + page.message }, page.error === "stripe" ? 500 : 409);
      const session = { url: page.url };
      paymentUrl = session.url;
      const emailBody = String(body.emailBody || "").trim().slice(0, 3000) || null;
      // The order-change email ("Payment for changes to order …"), not the shipping one (#91).
      emailSent = await sendOrderAdjustmentPaymentEmail(env, {
        customerName: order.customerName,
        customerEmail: order.contact,
        orderId,
        amountDue: priceDiff,
        newTotal: total,
        paymentUrl: session.url,
        customBody: emailBody,
      });
    }

    audit({ orgId, orderId, action: "order.edited",
      detail: { removals: removals.length, updates: updates.length,
        additions: additions.length, priceDiff, paymentRequested: !!body.requestPayment, ...(blanksAgain.length ? { blanksAgain } : {}), ...(saved.reopened ? { reopened: true } : {}) } });
    // The order's new amounts only for a role with orders.payments Read, as on the Orders page.
    return jsonResponse({ status: "ok", orderId, ...(can_("orders.payments", "read") ? { subtotal, total, priceDiff } : {}), addedIds, blanksAgain, reopened: !!saved.reopened, paymentUrl, emailSent });
  }

  // ---- recordTracking --------------------------------------------------------
  if (body.action === "recordTracking") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.org || !body.orderId) return jsonResponse({ status: "error", message: "Pick a shop and an order." }, 400);
    await setTrackingNumbers(env.DB, [body.orderId], body.trackingNumber || "");
    audit({ orgId: body.org, orderId: body.orderId, action: "order.tracking_set",
      detail: { trackingNumber: body.trackingNumber || "" } });
    return jsonResponse({ status: "ok" });
  }

  // ---- bulkRecordTracking ----------------------------------------------------
  if (body.action === "bulkRecordTracking") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!Array.isArray(body.orderIds)) return jsonResponse({ status: "error", message: "Pick at least one order." }, 400);
    if (body.orderIds.length > 500) return jsonResponse({ status: "error", message: "That's too many orders at once. Pick up to 500." }, 400);
    if (!body.orderIds.every((id) => typeof id === "string" && ORDER_ID_RE.test(id))) {
      return jsonResponse({ status: "error", message: "One of those isn't an order number." }, 400);
    }
    const results = await setTrackingNumbers(env.DB, body.orderIds, body.trackingNumber || "");
    audit({ orgId: body.org || null, orderId: null, action: "order.bulk_tracking_set",
      detail: { count: body.orderIds.length, trackingNumber: body.trackingNumber || "" } });
    return jsonResponse({ status: "ok", ...results });
  }

  // ---- getOrderForShipping (used by shippo-label.js) -------------------------
  if (body.action === "getOrderForShipping") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!body.orderId) return jsonResponse({ status: "error", message: "Pick an order." }, 400);
    const row = await getOrderForShipping(env.DB, body.orderId);
    if (!row) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    return jsonResponse({
      status: "ok",
      shippingAddress: row.shippingAddress ? JSON.parse(row.shippingAddress) : null,
      totalWeightOz: Number(row.totalWeightOz) || 0,
    });
  }

  // ---- Catalog admin actions -------------------------------------------------
  if (CATALOG_ADMIN_ACTIONS.has(body.action)) {
    const denied = await requireAdmin(env, host, body.key, request, "Not available here.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (typeof env.DB.forgetSettings === "function") env.DB.forgetSettings();   // what is saved here is built on the settings as they are now
    { const vbad = await checkVendors_(); if (vbad) return vbad; }

    // Sets up the org's subdomain as a custom domain (customDomain.js). Never throws: the
    // result carries {configured:false} when the CF_* env vars aren't set, or {error} on failure.
    const setUpDomain_ = async (orgId, subdomain) => {
      if (noDomainYet()) return { configured: false, noDomain: true };   // set up when the site gets its domain
      let domain;
      try { domain = await ensureOrgDomain(env, subdomain); }
      catch (e) {
        console.error("Custom domain setup failed for", orgId, e);
        domain = { configured: true, error: e.userFacing ? e.message : "Cloudflare couldn't be reached to set up the domain." };
      }
      if (domain.configured) audit({ orgId, orderId: null, action: domain.error ? "org.domain_setup_failed" : "org.domain_setup",
        detail: { hostname: domain.hostname || null, steps: domain.steps || [], status: domain.status || null, error: domain.error || null } });
      return domain;
    };

    // Catalog/price edits are audited: what changed, from → to. Only the
    // fields that actually differ are recorded, so a price change reads as one line in the Audit Log.
    const PRODUCT_AUDIT_FIELDS = ["name", "sub", "type", "pricingMode", "flatPrice", "sizePricing", "colorGroups", "personalizationPrice", "noDesignNeeded", "noBlankNeeded", "digital", "digitalDelivery", "runMinutes", "transferCost", "suppliesCost",
      "customDesign", "customDesignPrice", "personalizationOptions", "images", "features", "visible", "sortOrder", "weightOz", "taxable", "versionGroup", "versionLabel", "fixedTransfers", "mockupGraphics", "decorationType", "minQty"];
    const ORG_AUDIT_FIELDS = ["subdomain", "name", "eyebrow", "accent", "desc", "ready", "shippingEnabled", "deliveryOptions", "enabledPayments",
      "orderDeadline", "closedMessage", "allowOrdersAfterDeadline", "designImageShirt", "designImageCap", "designImageDetail", "rushFee", "showShipEstimate", "deliveryDates", "accessMessage"];
    // The shop form's set delivery dates (migrations/0131): body.deliveryDates = {mode, rules, extraDates, …} or
    // {mode: "ship"}. → { json } ('' = shipped), { skip } when the form doesn't send it, or { error } (checked before
    // anything is written).
    const shopDeliveryDatesOf_ = (b) => {
      const v = b.deliveryDates;
      if (v === undefined) return { skip: true };
      if (!v || typeof v !== "object" || v.mode !== "dates") return { json: "" };
      const extra = Array.isArray(v.extraDates) ? v.extraDates : [];
      if (extra.length > 50) return { error: "A shop can have at most 50 one-off delivery dates." };
      const bad = extra.find(d => !isRealDay(String(d)));
      if (bad !== undefined) return { error: `The delivery date “${String(bad).slice(0, 20)}” isn't a date like 2027-01-04.` };
      if (typeof v.label === "string" && v.label.trim().length > 60) return { error: "The delivery date's name can be at most 60 characters." };
      const n = normalizeDeliverySettings(v);
      if (!n) return { error: "Add a pattern or a date for the shop's delivery dates, or choose Shipped." };
      return { json: JSON.stringify(n) };
    };
    // The shop form's access code (migrations/0123), checked before anything is written. → { hash, message } where
    // undefined keeps what is saved — hash null removes the code, a string sets it (http.js: an HMAC under the signing
    // secret; the code itself is never kept) — or { error }. The code is only read when the form sends the field.
    const shopAccessOf_ = async (b, orgId) => {
      const out = {}, { codeMin: SHOP_ACCESS_CODE_MIN, codeMax: SHOP_ACCESS_CODE_MAX, messageMax: SHOP_ACCESS_MESSAGE_MAX } = shopAccessLimits();
      if (Object.prototype.hasOwnProperty.call(b, "accessCode")) {
        if (b.accessCode == null || b.accessCode === "") out.hash = null;
        else if (typeof b.accessCode !== "string") return { error: "The access code isn't valid." };
        else {
          const c = normalizeShopAccessCode(b.accessCode);
          if (c.length < SHOP_ACCESS_CODE_MIN || c.length > SHOP_ACCESS_CODE_MAX) return { error: `The access code needs ${SHOP_ACCESS_CODE_MIN} to ${SHOP_ACCESS_CODE_MAX} characters.` };
          out.hash = await shopAccessCodeHash(env, orgId, c);
          if (!out.hash) return { error: "Access codes need the site's signing secret (SIGNING_SECRET), which isn't set up yet." };
        }
      }
      if (b.accessMessage !== undefined) {
        if (b.accessMessage !== null && typeof b.accessMessage !== "string") return { error: "The locked page's message isn't valid." };
        const m = String(b.accessMessage || "").replace(/\s+/g, " ").trim();
        if (m.length > SHOP_ACCESS_MESSAGE_MAX) return { error: `The locked page's message can be up to ${SHOP_ACCESS_MESSAGE_MAX} characters.` };
        out.message = m;
      }
      return out;
    };
    // Writes it once the shop is saved, and logs a code set or removed — never the code.
    const saveShopAccess_ = async (orgId, access, hadCode) => {
      if (access.hash === undefined && access.message === undefined) return;
      if (access.hash === null && !hadCode) delete access.hash;   // nothing to remove
      await setOrgAccess(env.DB, orgId, access);
      if (access.hash !== undefined) audit({ orgId, orderId: null, action: access.hash ? "shop.access_code_set" : "shop.access_code_removed", detail: {} });
    };
    // The shop form's payment-method boxes (phase 9): MERGED with what the shop has saved, so a way the form doesn't send
    // (the gift card's, say) is kept, and only true / false is taken. net30 is the shop's own Net 30 tick: false turns
    // Net 30 off for this shop; it can never turn on what Global settings has off (db.js net30Rule).
    const DEFAULT_SHOP_PAYMENTS_ = { card: true, venmo: true, zelle: true, check: true };
    const shopPaymentsOf_ = (sent, stored) => {
      const base = stored && typeof stored === "object" && !Array.isArray(stored) ? { ...stored } : { ...DEFAULT_SHOP_PAYMENTS_ };
      if (!sent || typeof sent !== "object" || Array.isArray(sent)) return base;
      for (const [k, v] of Object.entries(sent)) if (typeof v === "boolean" && /^[A-Za-z0-9_]{1,40}$/.test(k)) base[k] = v;
      return base;
    };
    // The shop's rush fee (migrations/0082), only when sent: {use: "default" | "off" | "own", rule}. undefined = leave it.
    const shopRushOf_ = (b) => {
      if (b.rushFee === undefined) return { skip: true };
      try { return { value: cleanShopRush(b.rushFee) }; }
      catch (e) { if (e && e.userFacing) return { error: e.message }; throw e; }
    };
    const diff_ = (before, after, fields) => {
      const changes = {};
      for (const f of fields) {
        const a = before ? before[f] : undefined, b = after ? after[f] : undefined;
        if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) changes[f] = { from: a ?? null, to: b ?? null };
      }
      return changes;
    };
    // One product as the admin has it (for the audit's before / after): only that product is read, not the shop's catalog.
    const productOf_ = async (orgId, productId) => (await getProductsByIds(env.DB, orgId, [productId])).find(p => p.productId === productId) || null;
    // Quantity breaks (migrations/0109): body.qtyBreaks ([{ minQty, off }], dollars off each piece) as it will be saved —
    // { breaks } in order, { skip: true } when not sent (an update keeps what the product has), or { error }. A break
    // can't take a piece to nothing: db.js holds its amount off under the product's lowest price as it will be saved
    // (the prices sent, else the ones it has). That holds when only the prices are sent, too: the breaks the product
    // already has are checked against the new prices, so lowering a price can't make a break give pieces away.
    const productQtyBreaks_ = (b, before) => {
      const pick = (k) => b[k] !== undefined ? b[k] : before ? before[k] : undefined;
      const prices = { pricingMode: pick("pricingMode"), flatPrice: pick("flatPrice"), sizePricing: pick("sizePricing"), colorGroups: pick("colorGroups") };
      if (b.qtyBreaks === undefined) {
        const kept = before && Array.isArray(before.qtyBreaks) ? before.qtyBreaks : [];
        const r = kept.length ? normalizeQtyBreaks_(kept, prices) : null;
        return r && r.error ? { error: r.error + " Lower the quantity breaks first, or keep the price." } : { skip: true };
      }
      const r = normalizeQtyBreaks_(b.qtyBreaks, prices);
      if (!r || r.error || !Array.isArray(r.breaks)) return { error: (r && r.error) || "The quantity breaks aren't valid." };
      return { breaks: r.breaks };
    };
    // A product's breaks as the admin has them, for the audit log's from / to.
    const qtyBreaksOfProduct_ = (p) => p && Array.isArray(p.qtyBreaks) ? p.qtyBreaks.map(x => ({ minQty: Number(x.minQty), off: Number(x.off) })) : [];
    // The vendor's MAP (migrations/0070) holds at the deepest break too (db.js analyzePricing): the price after it is a
    // price the shop advertises. The reply refusing the save, or null.
    const qtyBreaksBelowMap_ = async (b, breaks) => {
      const draft = { pricingMode: b.pricingMode, flatPrice: b.flatPrice, sizePricing: b.sizePricing, colorGroups: b.colorGroups, noBlankNeeded: b.noBlankNeeded, qtyBreaks: breaks };
      const a = (await analyzePricing(env.DB, { orgId: b.org, productId: String(b.productId), draft }).catch(() => ({ products: [] }))).products[0];
      return a && a.belowMap ? jsonResponse({ status: "error", code: "belowMap", message: "Below the vendor's minimum advertised price (MAP): " + a.mapProblems.join("; ") + ". Raise the price to at least the MAP." }, 400) : null;
    };
    // Minimum order (migrations/0123): body.minQty as it will be saved — empty / null / 0 is none, else a whole number
    // from 2 to 1,000 (not sent = the product keeps its own). A quantity break below it is allowed (the form notes it).
    // The refusal in words, or "".
    const checkMinQty_ = (b) => {
      if (b.minQty === undefined) return "";
      const m = normalizeMinQty_(b.minQty);
      if (m.error) return m.error;
      b.minQty = m.minQty;
      return "";
    };

    // globalNet30 (phase 9): Global settings → Payment methods → Net 30 is on, so the shop form offers its per-shop tick.
    if (body.action === "listOrgsAdmin") {
      let globalNet30 = false;
      try { globalNet30 = ((await getGlobalSettings(env.DB)) || {}).enabledPayments?.net30 === true; } catch (_) { globalNet30 = false; }
      return listAnswer_("orgs", "orgs", (d) => d, { globalNet30 });
    }

    if (body.action === "createOrg") {
      if (!body.orgId || !body.subdomain || !body.name) {
        return jsonResponse({ status: "error", message: "Enter the shop's ID, web address and name." }, 400);
      }
      if (noDomainYet() && body.ready) return noDomainResponse();
      const orgCheck = validateOrgFields(body, true);
      if (orgCheck.error) return jsonResponse({ status: "error", message: orgCheck.error }, 400);
      // The admin's own label(s) (ADMIN_SUBDOMAIN) are reserved too — validateOrgFields doesn't know them.
      if (adminSubdomains(env).includes(String(body.subdomain))) return jsonResponse({ status: "error", message: `“${body.subdomain}” is reserved — pick another web address.` }, 400);
      Object.assign(body, orgCheck.fields);
      { const taken = (await getAllOrgs(env.DB)).find(o => o.orgId === body.orgId || o.subdomain === body.subdomain);
        if (taken) return jsonResponse({ status: "error", message: taken.orgId === body.orgId ? `A shop already has the ID “${body.orgId}”.` : `Another shop already uses the web address “${body.subdomain}”.` }, 409); }
      // Delivery / pickup options (migrations/0045): the list decides whether shipping is on.
      let newDelivery = null;
      if (body.deliveryOptions !== undefined) {
        const d = cleanDeliveryOptions(body.deliveryOptions);
        if (d.error) return jsonResponse({ status: "error", message: d.error }, 400);
        newDelivery = d.options;
        body.shippingEnabled = newDelivery.some(o => o.type === "shipping");
      }
      if (body.shippingEnabled && (await getLocaleSettings(env.DB)).country !== "US") return jsonResponse({ status: "error", message: NO_CARRIER_SHIPPING_MSG }, 400);
      if (body.shippingEnabled && !featureOn("shipping")) return jsonResponse({ status: "error", message: NO_SHIPPING_FEATURE_MSG }, 400);
      const newRush = shopRushOf_(body);
      if (newRush.error) return jsonResponse({ status: "error", message: newRush.error }, 400);
      const newAccess = await shopAccessOf_(body, body.orgId);
      if (newAccess.error) return jsonResponse({ status: "error", message: newAccess.error }, 400);
      const newDates = shopDeliveryDatesOf_(body);
      if (newDates.error) return jsonResponse({ status: "error", message: newDates.error }, 400);
      await createOrg(env.DB, {
        orgId: body.orgId, subdomain: body.subdomain, name: body.name,
        eyebrow: body.eyebrow || "", accent: body.accent || "#2563eb",
        desc: body.desc || "", ready: !!body.ready,
        shippingEnabled: !!body.shippingEnabled,
        enabledPayments: shopPaymentsOf_(body.enabledPayments, null),
        orderDeadline: body.orderDeadline || null,
        closedMessage: body.closedMessage || null,
        allowOrdersAfterDeadline: body.allowOrdersAfterDeadline !== false,
        designImageShirt: body.designImageShirtUrl || "",
        designImageCap: body.designImageCapUrl || "",
        designImageDetail: body.designImageDetailUrl || "",
        // "Show the soonest ship date in the cart" (phase 9); the cart shows it only while Scheduling is on (catalog.js).
        showShipEstimate: body.showShipEstimate === true,
        ...(newDates.skip ? {} : { deliveryJson: newDates.json }),
      });
      if (newDelivery) await setOrgDeliveryOptions(env.DB, body.orgId, newDelivery);
      if (!newRush.skip) await setOrgRushFee(env.DB, body.orgId, newRush.value);
      await saveShopAccess_(body.orgId, newAccess, false);
      // Its address works at once ("coming soon" until it opens): the shop list comes from the cached catalog,
      // which is keyed by the catalog version — without this a new shop was "not found" for up to 5 minutes.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      // Tax exemption is only touched when the form sends it (see setOrgTaxExemption).
      if (body.taxExempt !== undefined) {
        const certificate = String(body.taxExemptCertificate || "").trim().slice(0, 100);
        const expires = String(body.taxExemptExpires || "").trim();
        if (expires && !isRealDay(expires)) {
          return jsonResponse({ status: "error", message: "The exemption expiry must be a date like 2026-12-31." }, 400);
        }
        if (body.taxExempt && !certificate) {
          return jsonResponse({ status: "error", message: "A tax-exempt shop needs its exemption certificate number." }, 400);
        }
        await setOrgTaxExemption(env.DB, body.orgId, { taxExempt: !!body.taxExempt, certificate, expires });
        audit({ orgId: body.orgId, orderId: null, action: "org.tax_exemption_set",
          detail: { taxExempt: !!body.taxExempt, certificate, expires: expires || null } });
      }
      audit({ orgId: body.orgId, orderId: null, action: "org.created",
        detail: { changes: diff_(null, await getOrgById(env.DB, body.orgId), ORG_AUDIT_FIELDS) } });
      // The org exists either way; a domain failure is reported, not fatal, and can be retried
      // from the org's edit form (setupOrgDomain).
      const domain = await setUpDomain_(body.orgId, body.subdomain);
      return jsonResponse({ status: "ok", domain });
    }

    if (body.action === "setupOrgDomain" || body.action === "getOrgDomainStatus") {
      const org = (await getAllOrgs(env.DB)).find(o => o.orgId === body.orgId);
      if (!org) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      if (body.action === "setupOrgDomain") return jsonResponse({ status: "ok", domain: await setUpDomain_(org.orgId, org.subdomain) });
      try { return jsonResponse({ status: "ok", domain: await getOrgDomainStatus(env, org.subdomain) }); }
      catch (e) { return jsonResponse({ status: "ok", domain: { configured: true, error: e.userFacing ? e.message : "Cloudflare couldn't be reached." } }); }
    }

    // The shop form's "Next dates" (migrations/0131): the next few set delivery dates the form's settings give, each with
    // its order-by day — worked out by capacity.js, as the cart does, before anything is saved. Read-only.
    if (body.action === "previewDeliveryDates") {
      const checked = shopDeliveryDatesOf_({ deliveryDates: body.deliveryDates });
      if (checked.error) return jsonResponse({ status: "ok", dates: [], message: checked.error });
      const n = normalizeDeliverySettings(checked.json || "");
      if (!n) return jsonResponse({ status: "ok", dates: [] });
      const today = await localToday(env);
      const out = [];
      for (const d of deliveryDatesBetween(n, p9AddDays_(today, 1), p9AddDays_(today, 400))) {
        const orderBy = deliveryOrderBy(n, d);
        if (orderBy ? today > orderBy : false) continue;
        out.push({ day: d, orderBy });
        if (out.length >= 3) break;
      }
      return jsonResponse({ status: "ok", dates: out });
    }

    if (body.action === "updateOrg") {
      if (!body.orgId) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      const existingOrg = await getOrgById(env.DB, body.orgId);
      if (!existingOrg) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      // The name is what customers see at the top of the shop's page, so it can't be cleared (createOrg
      // requires one too). A caller that doesn't send it keeps the current one.
      if (body.name === undefined) body.name = existingOrg.name;
      else if (!(body.name = String(body.name).trim())) return jsonResponse({ status: "error", message: "The shop needs a name: it's what customers see at the top of its page." }, 400);
      // A blank subdomain keeps the current one. An unchanged subdomain isn't re-checked, so an
      // org whose stored subdomain wouldn't pass today's checks can still be edited.
      if (noDomainYet() && body.ready && !existingOrg.ready) return noDomainResponse();
      const subdomainChanged = !!body.subdomain && body.subdomain !== existingOrg.subdomain;
      if (!subdomainChanged) body.subdomain = existingOrg.subdomain;
      const orgCheck = validateOrgFields({ ...body, subdomain: subdomainChanged ? body.subdomain : "" }, false);
      if (orgCheck.error) return jsonResponse({ status: "error", message: orgCheck.error }, 400);
      if (subdomainChanged && adminSubdomains(env).includes(String(body.subdomain))) return jsonResponse({ status: "error", message: `“${body.subdomain}” is reserved — pick another web address.` }, 400);
      if (subdomainChanged && (await getAllOrgs(env.DB)).some(o => o.orgId !== existingOrg.orgId && o.subdomain === body.subdomain))
        return jsonResponse({ status: "error", message: `Another shop already uses the web address “${body.subdomain}”.` }, 409);
      Object.assign(body, orgCheck.fields);
      // Delivery / pickup options (migrations/0045). The form sends the whole list. A caller that only
      // knows the old "shipping enabled" switch still works: on a shop with a saved list the switch
      // adds or removes the list's shipping entry, so the two can't disagree.
      let newDelivery = null;
      if (body.deliveryOptions !== undefined) {
        const d = cleanDeliveryOptions(body.deliveryOptions);
        if (d.error) return jsonResponse({ status: "error", message: d.error }, 400);
        newDelivery = d.options;
      } else if (existingOrg.deliveryOptionsStored) {
        newDelivery = existingOrg.deliveryOptions.filter(o => o.type !== "shipping");
        if (body.shippingEnabled) newDelivery.push(defaultDeliveryOptions(true)[1]);
        if (!newDelivery.length) newDelivery = defaultDeliveryOptions(false);
      }
      if (newDelivery) body.shippingEnabled = newDelivery.some(o => o.type === "shipping");
      // Only when shipping is being turned ON: a shop that already had it (from before the country
      // changed) can still be edited; the storefront and order placement leave it out anyway.
      if (body.shippingEnabled && !existingOrg.shippingEnabled && (await getLocaleSettings(env.DB)).country !== "US") {
        return jsonResponse({ status: "error", message: NO_CARRIER_SHIPPING_MSG }, 400);
      }
      if (body.shippingEnabled && !existingOrg.shippingEnabled && !featureOn("shipping")) return jsonResponse({ status: "error", message: NO_SHIPPING_FEATURE_MSG }, 400);
      const newRush = shopRushOf_(body);
      if (newRush.error) return jsonResponse({ status: "error", message: newRush.error }, 400);
      const newAccess = await shopAccessOf_(body, body.orgId);
      if (newAccess.error) return jsonResponse({ status: "error", message: newAccess.error }, 400);
      const newDates = shopDeliveryDatesOf_(body);
      if (newDates.error) return jsonResponse({ status: "error", message: newDates.error }, 400);
      // Tax exemption is only touched when the form sends it (see setOrgTaxExemption). It is checked
      // here, before anything is written, so a refused exemption leaves the whole form unsaved.
      let exemption = null;
      if (body.taxExempt !== undefined) {
        const certificate = String(body.taxExemptCertificate || "").trim().slice(0, 100);
        const expires = String(body.taxExemptExpires || "").trim();
        if (expires && !isRealDay(expires)) {
          return jsonResponse({ status: "error", message: "The exemption expiry must be a date like 2026-12-31." }, 400);
        }
        if (body.taxExempt && !certificate) {
          return jsonResponse({ status: "error", message: "A tax-exempt shop needs its exemption certificate number." }, 400);
        }
        exemption = { taxExempt: !!body.taxExempt, certificate, expires };
      }
      await updateOrg(env.DB, body.orgId, {
        subdomain: body.subdomain,
        name: body.name, eyebrow: body.eyebrow || "", accent: body.accent || "#2563eb",
        desc: body.desc || "", ready: !!body.ready,
        shippingEnabled: !!body.shippingEnabled,
        enabledPayments: shopPaymentsOf_(body.enabledPayments, existingOrg.enabledPayments),
        orderDeadline: body.orderDeadline || null,
        closedMessage: body.closedMessage || null,
        allowOrdersAfterDeadline: body.allowOrdersAfterDeadline !== false,
        designImageShirt: body.designImageShirtUrl || "",
        designImageCap: body.designImageCapUrl || "",
        designImageDetail: body.designImageDetailUrl || "",
        // A form that doesn't send the tick (an older page) keeps what is saved.
        showShipEstimate: body.showShipEstimate === undefined ? !!existingOrg.showShipEstimate : body.showShipEstimate === true,
        ...(newDates.skip ? {} : { deliveryJson: newDates.json }),
      });
      if (newDelivery) await setOrgDeliveryOptions(env.DB, body.orgId, newDelivery);
      if (!newRush.skip) await setOrgRushFee(env.DB, body.orgId, newRush.value);
      await saveShopAccess_(body.orgId, newAccess, !!existingOrg.accessCodeSet);
      { const changes = diff_(existingOrg, await getOrgById(env.DB, body.orgId), ORG_AUDIT_FIELDS);
        if (Object.keys(changes).length) audit({ orgId: body.orgId, orderId: null, action: "org.updated", detail: { changes } }); }
      if (exemption) {
        await setOrgTaxExemption(env.DB, body.orgId, exemption);
        audit({ orgId: body.orgId, orderId: null, action: "org.tax_exemption_set",
          detail: { taxExempt: exemption.taxExempt, certificate: exemption.certificate, expires: exemption.expires || null } });
      }
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "listProducts") {
      // shipSurcharge (migrations/0132): dollars per piece the server adds to these prices, so the Local sale window shows what it charges.
      const [products, surchargeCents] = await Promise.all([getProductsByOrg(env.DB, body.org, false), getShipSurchargeCents(env.DB)]);
      return jsonResponse({ status: "ok", products: stripCosts_(products, "catalog.products", "products"), shipSurcharge: surchargeCents / 100 });
    }

    // Personalization setup (migrations/0032): every pick-list option must map to one of the shop's
    // designs (each option is its own hooping), and typed-in text stitched as its own hooping needs
    // a hoop. Returns an error message, or "" (and tidies body's fields).
    const checkPersonalization_ = async (body) => {
      if (body.personalizationMode === undefined && body.personalizationOptionDesigns === undefined) return "";
      const options = Array.isArray(body.personalizationOptions) ? body.personalizationOptions.map(o => String(o).trim()).filter(Boolean) : [];
      const map = body.personalizationOptionDesigns && typeof body.personalizationOptionDesigns === "object" ? body.personalizationOptionDesigns : {};
      const orgDesigns = new Set((await listDesigns(env.DB, body.org)).map(d => d.id));
      const clean = {};
      for (const o of options) {
        const id = Number(map[o]);
        if (!id) return `Pick a design for the pick-list option "${o}" — each option is its own hooping.`;
        if (!orgDesigns.has(id)) return `The design for "${o}" doesn't belong to this shop.`;
        clean[o] = id;
      }
      body.personalizationOptionDesigns = clean;
      body.personalizationMode = body.personalizationMode === "separate" ? "separate" : "combined";
      body.personalizationHoopId = body.personalizationHoopId ? Number(body.personalizationHoopId) : null;
      if (body.personalizationMode === "separate" && !options.length && body.personalizationPrice != null && !body.personalizationHoopId)
        return "Pick the hoop for the personalization's own hooping.";
      return "";
    };

    // The customer's own design (migrations/0054): how it's made, and an add-on of $0–$1,000 per
    // piece (blank = free). Only checked — and only saved — when the form sends it.
    // A version's name ("Long sleeve"): short, plain text.
    const checkVersionLabel_ = (label) => (label === undefined ? "" : (typeof label !== "string" || label.length > 40 || /[\u0000-\u001F\u007F]/.test(label))
      ? "A version's name is up to 40 characters of plain text (e.g. Long sleeve)." : "");
    // What versions of a product share — copied when a version is made, and by "Copy settings from the
    // other version". Never prices, sizes, weight, images, blanks, colors, mockups or stock: those belong
    // to each version's own blank. (The category is `type`; upload prices per location are in `locations`.)
    const versionSharedFrom_ = (p) => ({
      type: p.type, name: p.name, sub: p.sub, features: p.features, taxable: p.taxable,
      personalizationPrice: p.personalizationPrice, personalizationOptions: p.personalizationOptions,
      personalizationMode: p.personalizationMode, personalizationHoopId: p.personalizationHoopId, personalizationOptionDesigns: p.personalizationOptionDesigns,
      noDesignNeeded: p.noDesignNeeded, noBlankNeeded: p.noBlankNeeded, customDesign: p.customDesign, customDesignPrice: p.customDesignPrice,
      decorationType: p.decorationType,
      configurable: p.configurable, locations: p.locations, reorderQr: p.reorderQr, fixedTransfers: p.fixedTransfers, mockupGraphics: p.mockupGraphics,
    });
    // Embroidered graphics for mockups (migrations/0069): [{locationId, graphicId}] — this shop's EMBROIDERY graphic at a
    // location from the Locations list, once per location. Pictures only: never on an order line. Not sent = left as it is.
    const checkMockupGraphics_ = async (b) => {
      if (b.mockupGraphics === undefined) return "";
      if (b.mockupGraphics === null) { b.mockupGraphics = []; return ""; }
      if (!Array.isArray(b.mockupGraphics)) return "Embroidered graphics must be a list.";
      if (b.mockupGraphics.length > 10) return "A product can have at most 10 embroidered graphics for mockups.";
      const graphics = new Map((await listGraphics(env.DB, b.org)).map(g => [g.id, g]));
      const locations = new Map((await listLocations(env.DB).catch(() => [])).map(l => [Number(l.id), l]));
      const out = [], seen = new Set();
      for (const f of b.mockupGraphics) {
        const g = graphics.get(Number(f && f.graphicId));
        if (!g) return "Pick a graphic for each embroidered graphic.";
        if (g.kind !== "embroidery") return `“${g.name}” is a transfer — add it under Printed transfers instead.`;
        const loc = locations.get(Number(f.locationId));
        if (!loc) return `Pick a location for “${g.name}”.`;
        const key = loc.id + "|" + g.id;
        if (seen.has(key)) return `“${g.name}” is on ${loc.name} twice.`;
        seen.add(key);
        out.push({ locationId: Number(loc.id), graphicId: g.id });
      }
      b.mockupGraphics = out;
      return "";
    };
    // Printed transfers that are part of the product (migrations/0068): [{locationId, graphicId, ink}]. Each is one
    // of THIS shop's transfer graphics at a location from the Locations list, an ink it offers (or none), and the
    // same graphic once per location. Cleaned in place; not sent = left as it is.
    const checkFixedTransfers_ = async (b) => {
      if (b.fixedTransfers === undefined) return "";
      if (b.fixedTransfers === null) { b.fixedTransfers = []; return ""; }
      if (!Array.isArray(b.fixedTransfers)) return "Printed transfers must be a list.";
      if (b.fixedTransfers.length > 10) return "A product can have at most 10 printed transfers.";
      const graphics = new Map((await listGraphics(env.DB, b.org)).map(g => [g.id, g]));
      const locations = new Map((await listLocations(env.DB).catch(() => [])).map(l => [Number(l.id), l]));
      const out = [], seen = new Set();
      for (const f of b.fixedTransfers) {
        const g = graphics.get(Number(f && f.graphicId));
        if (!g) return "Pick a graphic for each printed transfer.";
        if (g.kind !== "transfer") return `“${g.name}” is embroidery — printed transfers take transfer graphics.`;
        const loc = locations.get(Number(f.locationId));
        if (!loc) return `Pick a location for “${g.name}”.`;
        const ink = String(f.ink || "");
        if (ink && !g.inkColors.includes(ink)) return `“${ink}” isn't an ink of “${g.name}”.`;
        const key = loc.id + "|" + g.id;
        if (seen.has(key)) return `“${g.name}” is on ${loc.name} twice.`;
        seen.add(key);
        out.push({ locationId: Number(loc.id), graphicId: g.id, ink });
      }
      b.fixedTransfers = out;
      return "";
    };
    const checkCustomDesign_ = (body) => {
      if (body.customDesign === undefined) return "";
      const kind = body.customDesign == null ? "" : String(body.customDesign);
      if (!CUSTOM_DESIGN_KINDS.includes(kind)) return "The customer's own design must be Off, Embroidery or Transfer.";
      // The uploads go to the private file storage; without it the shop page couldn't take one.
      if (kind && !env.DESIGNS) return "The customer's own design needs file storage (the DESIGNS bucket) — see docs/configuration.md.";
      body.customDesign = kind;
      const raw = body.customDesignPrice;
      if (raw == null || raw === "") { body.customDesignPrice = null; return ""; }
      const price = typeof raw === "number" ? raw : (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN);
      if (!Number.isFinite(price) || price < 0 || price > 1000) return "The add-on for the customer's own design must be between $0 and $1,000 (blank = free).";
      body.customDesignPrice = Math.round(price * 100) / 100;
      return "";
    };

    // ---- Decoration types (migrations/0118; the top of functions/_lib/db.js) ----
    // A decoration type as a record carries it ('' = none): a known key that is switched on in Global settings. A record
    // that already has the type (`keep`) may keep it after it is switched off — only choosing it anew is refused.
    // `both` is the product wizard's "Embroidery and DTF", offered when both are on. "" when it is fine, else the message.
    const DECORATION_OFF_MSG_ = "That decoration type is switched off in Global settings.";
    const decorationKeyProblem_ = async (key, { keep = "", both = false } = {}) => {
      const k = key == null ? "" : String(key);
      if (!k) return "";
      if (k === keep) return "";
      const known = DECORATION_KEYS.includes(k) || (both && k === "both");
      if (!known) return "That isn't a decoration type: " + k.slice(0, 40);
      const on = await getDecorationTypes(env.DB);
      if (k === "both") return on.includes("embroidery") && on.includes("dtf") ? "" : DECORATION_OFF_MSG_;
      return on.includes(k) ? "" : DECORATION_OFF_MSG_;
    };
    // A product's decoration type as sent (`decorationType`: '' = worked out from its design and transfers, or a known type
    // that is switched on; a product keeps one already saved). Not sent = left as it is.
    const checkDecorationType_ = async (b, before) => {
      if (b.decorationType === undefined) return "";
      if (b.decorationType === null) { b.decorationType = ""; return ""; }
      if (typeof b.decorationType !== "string") return "Pick a decoration type from the list.";
      return decorationKeyProblem_(b.decorationType, { keep: before && before.decorationType ? String(before.decorationType) : "" });
    };
    // The prices sent with the types (cents): only the fields each type has, whole cents from $0 to $1,000,000, most
    // colours 1 to 12, the stitch pricing tick a tick. Unknown types and fields are left out by normalizeDecorationPricing.
    const decorationPricingProblem_ = (p) => {
      if (!p || typeof p !== "object" || Array.isArray(p)) return "That isn't a valid set of decoration prices.";
      for (const t of DECORATION_TYPES) {
        const sent = p[t.key];
        if (sent === undefined) continue;
        if (!sent || typeof sent !== "object" || Array.isArray(sent)) return `The ${t.label} prices aren't valid.`;
        for (const f of Object.keys(DEFAULT_DECORATION_PRICING[t.key])) {
          const v = sent[f];
          if (v === undefined) continue;
          if (f === "stitchPricing") { if (typeof v !== "boolean") return `${t.label}: price by stitch count is on or off.`; }
          else if (f === "maxColors") { if (!Number.isInteger(v) || v < 1 || v > 12) return `${t.label}: the most colours is a whole number from 1 to 12.`; }
          else if (f === "minStitches") { if (!Number.isInteger(v) || v < 0 || v > 100000000) return `${t.label}: the minimum stitches is a whole number from 0 up.`; }
          else if (!Number.isInteger(v) || v < 0 || v > 100000000) return `${t.label}: prices are whole cents from $0 to $1,000,000.`;
        }
      }
      return "";
    };
    // What a cost field is: the per-piece costs belong with Money, costs and margins, as Pricing's do (costs.view).
    // Without it the costs are left out of an answer, and a save keeps the costs the shop has.
    const decorationPricingFor_ = (pricing) => seesPricing_() ? pricing
      : Object.fromEntries(Object.entries(pricing || {}).map(([k, v]) => { const { costCents, ...rest } = v || {}; return [k, rest]; }));
    // The Decoration types section as sent ({ types, pricing }, either may be left out = kept), checked and normalized
    // against `before` ({ types, pricing }): { types, pricing } or { error }.
    const decorationInput_ = (raw, before) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "That isn't a valid Decoration types section." };
      let types = before.types, pricing = before.pricing;
      if (raw.types !== undefined) {
        const list = Array.isArray(raw.types) ? raw.types : null;
        if (!list || !list.length) return { error: "Tick at least one decoration type." };
        const unknown = list.map(k => String(k)).find(k => !DECORATION_KEYS.includes(k));
        if (unknown !== undefined) return { error: "That isn't a decoration type: " + unknown.slice(0, 40) };
        types = normalizeDecorationTypes(list);
      }
      if (raw.pricing !== undefined) {
        const bad = decorationPricingProblem_(raw.pricing);
        if (bad) return { error: bad };
        pricing = normalizeDecorationPricing(raw.pricing);
        // A fields left out keeps what the shop has (a form that only changes one type sends that type).
        for (const t of DECORATION_TYPES) {
          const sent = raw.pricing[t.key] || {};
          for (const f of Object.keys(DEFAULT_DECORATION_PRICING[t.key])) if (sent[f] === undefined || (!seesPricing_() && f === "costCents")) pricing[t.key][f] = before.pricing[t.key][f];
        }
      }
      return { types, pricing };
    };
    // What a save changes: the types (switching one off takes things from the pickers: strict audit) and the prices.
    const decorationChanges_ = (before, after) => {
      const types = JSON.stringify(before.types) !== JSON.stringify(after.types) ? { from: before.types, to: after.types } : null;
      const prices = {};
      for (const t of DECORATION_TYPES) for (const f of Object.keys(DEFAULT_DECORATION_PRICING[t.key])) {
        const a = (before.pricing[t.key] || {})[f], b = (after.pricing[t.key] || {})[f];
        if (a !== b) prices[t.key + "." + f] = { from: a ?? null, to: b ?? null };
      }
      return { types, prices: Object.keys(prices).length ? prices : null };
    };
    // buildDecorationSettings's answer as a settings build the batch writer takes ({ stmts, value }).
    const decorationBuild_ = (r, input) => ({
      stmts: Array.isArray(r) ? r : (r && Array.isArray(r.stmts) ? r.stmts : []),
      after: r && !Array.isArray(r) && Array.isArray(r.after) ? r.after : [],
      value: { types: input.types, pricing: input.pricing },
    });
    const decorationAuditTypes_ = (changes) => ({ orgId: null, orderId: null, action: "settings.decoration_set", detail: { changes: { types: changes.types } } });
    const decorationAuditPrices_ = (changes) => audit({ orgId: null, orderId: null, action: "settings.decoration_prices_set", detail: { changes: changes.prices } });
    // Outside digitizing's cost shows to who may enter it or see costs (Production reads the record without it).
    const digitizingFor_ = (jobs) => seesPricing_() || can_("production.digitizing", "edit") ? jobs
      : (jobs || []).map(({ costCents, expenseId, ...rest }) => rest);


    // A configurable product's locations may each carry their own add-on for the customer's design
    // (blank = the product's). The form sends dollars (`customDesignPrice`); it's stored in whole cents
    // on the location (`customDesignPriceCents`, products.locationsJson), $0–$1,000.
    const cleanLocationPrices_ = (body) => {
      const long = body.sizePricing && typeof body.sizePricing === "object" && Object.keys(body.sizePricing).find(z => z.length > 40);   // a line keeps 40
      if (long) return `The size name "${long.slice(0, 60)}…" is too long: 40 characters at most, or it can't be ordered.`;
      if (!Array.isArray(body.locations)) return "";
      for (const loc of body.locations) {
        if (!loc || typeof loc !== "object") continue;
        if (loc.key != null && (typeof loc.key !== "string" || loc.key.length > 100 || /[<>"'`&]/.test(loc.key))) return "A location's key can't hold that.";
        const dollars = loc.customDesignPrice !== undefined ? loc.customDesignPrice
          : loc.customDesignPriceCents != null ? Number(loc.customDesignPriceCents) / 100 : null;
        delete loc.customDesignPrice; delete loc.customDesignPriceCents;
        if (dollars == null || dollars === "") continue;
        const n = typeof dollars === "number" ? dollars : (typeof dollars === "string" && dollars.trim() !== "" ? Number(dollars) : NaN);
        if (!Number.isFinite(n) || n < 0 || n > 1000) return `The add-on for the customer's own design at ${loc.label || loc.key || "a location"} must be between $0 and $1,000 (blank = the product's).`;
        loc.customDesignPriceCents = Math.round(n * 100);
      }
      return "";
    };

    // A product's category must be one from Catalog → Product categories (migrations/0056). An
    // existing product may keep a category that has since been removed from the list.
    const checkCategory_ = async (b, current) => {
      const type = String(b.type || "");
      if (current != null && type === current) return "";
      const cats = await listProductCategories(env.DB);
      if (cats.some(c => c.key === type)) return "";
      return `Pick a category for this product (${cats.map(c => c.name).join(", ")}).`;
    };

    if (body.action === "createProduct") {
      { const why = checkCosting_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = checkProductPrice_(body, null); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      { const why = await checkCategory_(body, null); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = colorGroupsProblem_(body, null); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkFixedTransfers_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkMockupGraphics_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = cleanLocationPrices_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkPersonalization_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = checkCustomDesign_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkDecorationType_(body, null); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      if (!PRODUCT_ID_RE.test(String(body.productId))) {
        return jsonResponse({ status: "error", message: "Product ID must be 1-40 lowercase letters, numbers, or hyphens." }, 400);
      }
      const imgCheck = validateProductImages(body.images);
      if (imgCheck.error) return jsonResponse({ status: "error", message: imgCheck.error }, 400);
      body.images = imgCheck.images;
      const breaks = productQtyBreaks_(body, null);
      if (breaks.error) return jsonResponse({ status: "error", message: breaks.error }, 400);
      if (!breaks.skip) body.qtyBreaks = breaks.breaks;
      { const why = checkMinQty_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      // A new product has no blanks linked yet, so only a product saved again under its id (createProduct replaces the
      // row; its links stay) can meet a MAP here.
      if (breaks.breaks && breaks.breaks.length) { const below = await qtyBreaksBelowMap_(body, breaks.breaks); if (below) return below; }
      await createProduct(env.DB, body.org, body);
      const created = await productOf_(body.org, body.productId);
      audit({ orgId: body.org, orderId: null, action: "product.created",
        detail: { productId: body.productId, changes: diff_(null, created, PRODUCT_AUDIT_FIELDS) } });
      // The breaks as they were saved, read back: a database without migrations/0109 keeps none, and logs none.
      const savedBreaks = qtyBreaksOfProduct_(created);
      if (savedBreaks.length) audit({ orgId: body.org, orderId: null, action: "product.qty_breaks_changed", detail: { productId: body.productId, from: [], to: savedBreaks } });
      return jsonResponse({ status: "ok" });
    }

    // ---- Versions of a product (migrations/0059): short / long sleeve, or any two named versions ----
    // A second version is its own product — own sizes and prices, blanks, colors, images, mockups,
    // stock — linked to this one so the shop page shows them as one card with a toggle. It starts as a
    // copy of the SHARED settings (versionSharedFrom_ + designs), hidden and right after this one.
    if (body.action === "createProductVersion") {
      const src = body.org && body.productId ? await productOf_(body.org, String(body.productId)) : null;
      if (!src) return jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
      const newId = String(body.newProductId || "").trim();
      if (!PRODUCT_ID_RE.test(newId)) return jsonResponse({ status: "error", message: "Product ID must be 1-40 lowercase letters, numbers, or hyphens." }, 400);
      if (await productOf_(body.org, newId)) return jsonResponse({ status: "error", message: `A product with the id “${newId}” already exists in this shop.` }, 409);
      const label = body.label === undefined ? (src.versionLabel || "Short sleeve") : String(body.label);
      const newLabel = body.newLabel === undefined ? "Long sleeve" : String(body.newLabel);
      for (const l of [label, newLabel]) { const why = checkVersionLabel_(l); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      if (!label.trim() || !newLabel.trim()) return jsonResponse({ status: "error", message: "Give each version a name (e.g. Short sleeve, Long sleeve)." }, 400);
      const group = src.versionGroup || src.productId;
      await createProduct(env.DB, body.org, Object.assign(versionSharedFrom_(src), {
        productId: newId, pricingMode: src.pricingMode, flatPrice: src.flatPrice, sizePricing: src.sizePricing, weightOz: src.weightOz, minQty: src.minQty,
        images: [], garmentColors: [], visible: false, sortOrder: (Number(src.sortOrder) || 0) + 1, versionGroup: group, versionLabel: newLabel.trim() }));
      await setProductVersion(env.DB, body.org, src.productId, { group, label: label.trim() });
      try { await setProductDesigns(env.DB, body.org, newId, (await listProductDesigns(env.DB, body.org, src.productId)).map(d => ({ designId: d.designId, placement: d.placement, isMain: d.isMain }))); }
      catch (e) { console.error("Copying designs to the new version failed:", e); }
      // Right after the source in the shop's order (the whole order is renumbered, as ↑ ↓ does).
      const ids = (await getProductsByOrg(env.DB, body.org, false)).map(x => x.productId).filter(id => id !== newId);
      ids.splice(ids.indexOf(src.productId) + 1, 0, newId);
      await setProductOrder(env.DB, body.org, ids);
      audit({ orgId: body.org, orderId: null, action: "product.version_created", detail: { productId: newId, from: src.productId, group, label: label.trim(), newLabel: newLabel.trim() } });
      return jsonResponse({ status: "ok", productId: newId, versionGroup: group });
    }

    if (body.action === "copyProductVersionSettings") {
      const me = body.org && body.productId ? await productOf_(body.org, String(body.productId)) : null;
      if (!me) return jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
      const from = body.fromProductId ? await productOf_(body.org, String(body.fromProductId)) : null;
      if (!from || !me.versionGroup || from.versionGroup !== me.versionGroup || from.productId === me.productId) {
        return jsonResponse({ status: "error", message: "That isn't another version of this product." }, 400);
      }
      // The whole product as it is, with the shared settings taken from the other version. Its category stays its own
      // (2026-12): a long-sleeve version may be listed under Long Sleeve Polo Shirts while its card sits with the polos.
      await updateProduct(env.DB, body.org, Object.assign({}, me, versionSharedFrom_(from), { productId: me.productId, type: me.type }));
      try { await setProductDesigns(env.DB, body.org, me.productId, (await listProductDesigns(env.DB, body.org, from.productId)).map(d => ({ designId: d.designId, placement: d.placement, isMain: d.isMain }))); }
      catch (e) { console.error("Copying designs between versions failed:", e); }
      audit({ orgId: body.org, orderId: null, action: "product.version_settings_copied", detail: { productId: me.productId, from: from.productId,
        changes: diff_(me, await productOf_(body.org, me.productId), PRODUCT_AUDIT_FIELDS) } });
      return jsonResponse({ status: "ok" });
    }

    // Takes a product out of its pair; the other one, left on its own, is a plain product again.
    if (body.action === "separateProductVersion") {
      const me = body.org && body.productId ? await productOf_(body.org, String(body.productId)) : null;
      if (!me) return jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
      if (!me.versionGroup) return jsonResponse({ status: "ok" });
      const group = me.versionGroup;
      await setProductVersion(env.DB, body.org, me.productId, { group: "", label: "" });
      const rest = (await getProductsByOrg(env.DB, body.org, false)).filter(x => x.versionGroup === group);
      if (rest.length === 1) await setProductVersion(env.DB, body.org, rest[0].productId, { group: "", label: "" });
      audit({ orgId: body.org, orderId: null, action: "product.version_separated", detail: { productId: me.productId, group, alsoSeparated: rest.length === 1 ? rest[0].productId : null } });
      return jsonResponse({ status: "ok" });
    }

    // Products → Copy from another shop: the picked products of `fromOrg`, each under the id, name,
    // subtitle, category, version name and visibility typed in the window, with or without their photos
    // (copyProductsFromOrg in db.js says what comes along). Nothing is written unless every copy is valid.
    if (body.action === "copyProductsFromOrg") {
      const to = String(body.org || ""), from = String(body.fromOrg || "");
      if (!to || !from) return jsonResponse({ status: "error", message: "Pick the shop to copy from." }, 400);
      if (to === from) return jsonResponse({ status: "error", message: "Pick a different shop to copy from." }, 400);
      if (!(await getOrgById(env.DB, from)) || !(await getOrgById(env.DB, to))) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      const rows = Array.isArray(body.products) ? body.products : [];
      if (!rows.length) return jsonResponse({ status: "error", message: "Tick at least one product to copy." }, 400);
      if (rows.length > 200) return jsonResponse({ status: "error", message: "Copy at most 200 products at a time." }, 400);
      const plain = (v, max) => typeof v === "string" && v.length <= max && !/[\u0000-\u001F\u007F]/.test(v);
      const clean = [];
      for (const r of rows) {
        const x = r || {};
        const productId = String(x.productId || "").trim(), name = typeof x.name === "string" ? x.name.trim() : "", sub = typeof x.sub === "string" ? x.sub.trim() : "";
        const label = `“${name || productId || x.fromProductId}”`;
        if (!PRODUCT_ID_RE.test(productId)) return jsonResponse({ status: "error", message: `${label}: the product ID must be 1-40 lowercase letters, numbers, or hyphens.` }, 400);
        if (!name || !plain(name, 120)) return jsonResponse({ status: "error", message: `${label}: give it a name (up to 120 characters).` }, 400);
        if (!plain(sub, 300)) return jsonResponse({ status: "error", message: `${label}: the subtitle is up to 300 characters.` }, 400);
        { const why = await checkCategory_({ type: x.type }, null); if (why) return jsonResponse({ status: "error", message: `${label}: ${why}` }, 400); }
        if (x.versionLabel !== undefined) { const why = checkVersionLabel_(x.versionLabel); if (why) return jsonResponse({ status: "error", message: `${label}: ${why}` }, 400); }
        clean.push({ fromProductId: String(x.fromProductId || ""), productId, name, sub, type: String(x.type),
          versionLabel: x.versionLabel === undefined ? undefined : String(x.versionLabel).trim(), visible: x.visible === true });
      }
      let copied;
      try { copied = await copyProductsFromOrg(env.DB, from, to, clean, { copyImages: body.copyImages === true }); }
      catch (e) { if (e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      for (const c of copied) audit({ orgId: to, orderId: null, action: "product.copied",
        detail: { productId: c.productId, fromOrg: from, fromProductId: c.fromProductId, copyImages: body.copyImages === true, notes: c.notes } });
      return jsonResponse({ status: "ok", copied });
    }

    if (body.action === "updateProduct") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      { const why = checkCosting_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = cleanLocationPrices_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkPersonalization_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = checkCustomDesign_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      const imgCheck = validateProductImages(body.images);
      if (imgCheck.error) return jsonResponse({ status: "error", message: imgCheck.error }, 400);
      body.images = imgCheck.images;
      const beforeProduct = await productOf_(body.org, body.productId);
      { const why = await checkDecorationType_(body, beforeProduct); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = checkProductPrice_(body, beforeProduct || {}); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkCategory_(body, beforeProduct ? beforeProduct.type : null); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = colorGroupsProblem_(body, beforeProduct); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkFixedTransfers_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkMockupGraphics_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      // MAP (migrations/0070): no price below the minimum advertised price of the blank sizes it's linked to — checked on
      // the prices being saved, before anything is written.
      // Quantity breaks (migrations/0109) are checked against the prices being saved, and the deepest one against MAP
      // with them (breaks not sent are checked as the product has them).
      const breaks = productQtyBreaks_(body, beforeProduct);
      if (breaks.error) return jsonResponse({ status: "error", message: breaks.error }, 400);
      if (!breaks.skip) body.qtyBreaks = breaks.breaks;
      { const why = checkMinQty_(body); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const below = await qtyBreaksBelowMap_(body, breaks.skip ? undefined : breaks.breaks); if (below) return below; }
      // Versions (migrations/0059): the label can be edited here; the group can only be LEFT ("" =
      // separate from the other versions) — a pair is made with createProductVersion.
      { const why = checkVersionLabel_(body.versionLabel); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      if (body.versionGroup !== undefined && body.versionGroup !== (beforeProduct && beforeProduct.versionGroup)) {
        return jsonResponse({ status: "error", message: "Versions are linked with “Add a version” and unlinked with “Separate” on the product, not by editing the product." }, 400);
      }
      if (beforeProduct && !beforeProduct.versionGroup) delete body.versionLabel;   // a label only means something on a version
      await updateProduct(env.DB, body.org, body);
      const afterProduct = await productOf_(body.org, body.productId);
      const changes = diff_(beforeProduct, afterProduct, PRODUCT_AUDIT_FIELDS);
      if (Object.keys(changes).length) audit({ orgId: body.org, orderId: null, action: "product.updated", detail: { productId: body.productId, changes } });
      if (!breaks.skip) {
        const from = qtyBreaksOfProduct_(beforeProduct), to = afterProduct && Array.isArray(afterProduct.qtyBreaks) ? qtyBreaksOfProduct_(afterProduct) : breaks.breaks;
        if (JSON.stringify(from) !== JSON.stringify(to)) audit({ orgId: body.org, orderId: null, action: "product.qty_breaks_changed", detail: { productId: body.productId, from, to } });
      }
      // New prices are set against the blanks' vendor prices as they are now (migrations/0062).
      const priceKey = (p) => p ? JSON.stringify([p.pricingMode, p.flatPrice, p.sizePricing, p.personalizationPrice, p.customDesignPrice, p.locations, p.colorGroups]) : "";
      const priceChanged = beforeProduct && priceKey(beforeProduct) !== priceKey(afterProduct);
      if (priceChanged) await confirmProductPrices(env.DB, body.org, body.productId).catch((e) => console.error("confirmProductPrices failed:", e));
      // A changed price (or run time / cost) comes back with the product's pricing analysis (migrations/0067).
      const costKey = (p) => p ? JSON.stringify([p.runMinutes, p.transferCost, p.suppliesCost, p.taxable, p.noBlankNeeded, p.reorderQr, p.fixedTransfers]) : "";
      const pricing = seesPricing_() && (priceChanged || (beforeProduct && costKey(beforeProduct) !== costKey(afterProduct)))
        ? ((await analyzePricing(env.DB, { orgId: body.org, productId: body.productId }).catch(() => ({ products: [] }))).products[0] || null) : null;
      return jsonResponse({ status: "ok", pricing });
    }

    // Products → Apply a design (2026-12): one design onto several of a shop's products at once — a printed transfer
    // or an embroidered graphic (pictures) at a location, or an embroidery design at a placement (Production on). Added
    // to what each product has, or (`replace`) in place of that kind. Each product is checked and saved the way its own
    // form saves it (checkFixedTransfers_ / checkMockupGraphics_ / setProductDesigns), so one that can't take it is
    // skipped with the reason and the rest go ahead. → { applied, unchanged, skipped: [{productId, why}] }.
    if (body.action === "applyDesignToProducts") {
      const ids = Array.isArray(body.productIds) ? [...new Set(body.productIds.map(String))] : [];
      if (!body.org || !ids.length) return jsonResponse({ status: "error", message: "Pick a shop and at least one product." }, 400);
      if (ids.length > 200) return jsonResponse({ status: "error", message: "Apply a design to at most 200 products at a time." }, 400);
      const kind = String(body.kind || ""), id = Number(body.id), replace = !!body.replace;
      if (!["transfer", "embroideryGraphic", "design"].includes(kind) || !id) return jsonResponse({ status: "error", message: "Pick a design." }, 400);
      if (kind === "design" && !(await getFeatures(env.DB)).production) return jsonResponse({ status: "error", message: "Embroidery designs need Production switched on (Global settings → Features)." }, 400);
      const placement = String(body.placement || "").trim().slice(0, 60);
      const asOption = kind !== "design" && !!body.asOption;
      let optGraphics = null, optLocations = null;
      const products = await getProductsByIds(env.DB, body.org, ids);
      const out = { applied: [], unchanged: [], skipped: [] };
      for (const productId of ids) {
        const before = products.find(p => p.productId === productId);
        if (!before) { out.skipped.push({ productId, why: "That product wasn't found." }); continue; }
        if (kind === "design") {
          const cur = (await listProductDesigns(env.DB, body.org, productId)).map(d => ({ designId: d.designId, placement: d.placement, isMain: d.isMain }));
          if (!replace && cur.some(d => d.designId === id && d.placement === placement)) { out.unchanged.push(productId); continue; }
          const list = (replace ? [] : cur).concat([{ designId: id, placement, isMain: replace || !cur.length }]);
          try { await setProductDesigns(env.DB, body.org, productId, list); }
          catch (e) { out.skipped.push({ productId, why: e.message }); continue; }
          audit({ orgId: body.org, orderId: null, action: "product.designs_set", detail: { productId, from: cur, to: list, bulk: true } });
          out.applied.push(productId); continue;
        }
        // A customer's choice (`asOption`): the graphic joins the product's menu at that location (products.locationsJson,
        // the form's "Graphics offered at each decoration location"), for a product that offers choices (configurable).
        // `replace` makes it that location's only choice. The location's own settings (its add-on) stay as they are.
        if (asOption) {
          if (!before.configurable) { out.skipped.push({ productId, why: "It doesn't offer choices: tick “This is a configurable product” in its form first." }); continue; }
          const g = (optGraphics || (optGraphics = new Map((await listGraphics(env.DB, body.org)).map(x => [Number(x.id), x])))).get(id);
          if (!g) { out.skipped.push({ productId, why: "That graphic isn't one of this shop's." }); continue; }
          const L = (optLocations || (optLocations = new Map((await listLocations(env.DB).catch(() => [])).map(l => [Number(l.id), l])))).get(Number(body.locationId));
          if (!L) return jsonResponse({ status: "error", message: "Pick a location." }, 400);
          const cur = (before.locations || []).map(l => ({ ...l, graphicIds: (l.graphicIds || []).map(Number) }));
          const at = cur.find(l => Number(l.locationId) === L.id);
          // A graphic limited to some locations (Graphics → where it may go) isn't offered anywhere else: the shop page
          // hides it there and an order is refused, so with Replace the location would be left with no choices at all.
          const allowed = Array.isArray(g.allowedLocations) ? g.allowedLocations.map(String) : [];
          if (allowed.length && !allowed.includes(String(at ? at.key : "loc" + L.id))) {
            out.skipped.push({ productId, why: `${g.name} isn't allowed at ${L.name} (Graphics → ${g.name} → where it may go). Nothing was changed.` }); continue;
          }
          if (at && at.graphicIds.includes(id) && (!replace || at.graphicIds.length === 1)) { out.unchanged.push(productId); continue; }
          const list = at ? cur.map(l => l === at ? { ...l, graphicIds: replace ? [id] : l.graphicIds.concat([id]) } : l)
            : cur.concat([{ key: "loc" + L.id, label: L.name, locationId: L.id, graphicIds: [id] }]);
          await setProductDecorLists(env.DB, body.org, productId, { locations: list });
          audit({ orgId: body.org, orderId: null, action: "product.updated",
            detail: { productId, changes: { locations: { from: before.locations || [], to: list } }, bulk: true } });
          out.applied.push(productId); continue;
        }
        const field = kind === "transfer" ? "fixedTransfers" : "mockupGraphics";
        const cur = before[field] || [];
        const entry = kind === "transfer" ? { locationId: Number(body.locationId), graphicId: id, ink: String(body.ink || "") } : { locationId: Number(body.locationId), graphicId: id };
        if (!replace && cur.some(f => Number(f.graphicId) === id && Number(f.locationId) === entry.locationId)) { out.unchanged.push(productId); continue; }
        const b = { org: body.org, [field]: (replace ? [] : cur).concat([entry]) };
        const why = kind === "transfer" ? await checkFixedTransfers_(b) : await checkMockupGraphics_(b);
        if (why) { out.skipped.push({ productId, why }); continue; }
        await setProductDecorLists(env.DB, body.org, productId, { [field]: b[field] });
        const after = (await getProductsByIds(env.DB, body.org, [productId]))[0];
        const changes = diff_(before, after, PRODUCT_AUDIT_FIELDS);
        if (Object.keys(changes).length) audit({ orgId: body.org, orderId: null, action: "product.updated", detail: { productId, changes, bulk: true } });
        out.applied.push(productId);
      }
      return jsonResponse({ status: "ok", ...out });
    }

    // Suggested color price groups from the blank prices behind each color (migrations/0064).
    if (body.action === "suggestColorGroups") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      const r = await suggestColorGroups(env.DB, body.org, String(body.productId));
      // Worked out from the blanks' costs: without costs.view or Edit on Blanks, the groups without what they cost.
      return r ? jsonResponse({ status: "ok", ...stripCosts_(r, "inventory.blanks", "colorGroups") }) : jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
    }

    // "Prices still OK": the product's prices are right for its blanks' current vendor prices.
    if (body.action === "confirmProductPrices") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      const pending = (await getProductPriceChanges(env.DB, { orgId: body.org })).find(p => p.productId === body.productId);
      const at = await confirmProductPrices(env.DB, body.org, body.productId);
      if (!at) return jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
      audit({ orgId: body.org, orderId: null, action: "product.prices_confirmed", detail: { productId: body.productId, changes: pending ? pending.changes : [] } });
      return jsonResponse({ status: "ok", pricesReviewedAt: at });
    }

    // ---- CSV import (Blanks → Import CSV, a shop's Products → Import CSV) ----
    // `dryRun` returns exactly what the import would do, row by row, without writing anything — the
    // preview the admin ticks rows in. The real run takes only the rows that were left ticked.
    if (body.action === "importBlanks" || body.action === "importProducts") {
      const rows = Array.isArray(body.rows) ? body.rows.filter(r => r && typeof r === "object") : [];
      if (!rows.length) return jsonResponse({ status: "error", message: "There are no rows to import." }, 400);
      if (rows.length > IMPORT_MAX_ROWS) return jsonResponse({ status: "error", message: `That's too many rows in one request (${rows.length}). Send up to ${IMPORT_MAX_ROWS} at a time.` }, 400);
      const dryRun = !!body.dryRun;
      // A long file arrives in batches: rowOffset keeps the row numbers right, seen = keys already sent.
      const batch = { dryRun, rowOffset: Number(body.rowOffset) || 0, seen: Array.isArray(body.seen) ? body.seen.slice(0, 5000).map(String) : [] };
      if (body.action === "importBlanks") {
        const result = await importBlanksCsv(env.DB, rows, { ...batch, actor: adminActor(request) });
        if (!dryRun) audit({ orgId: null, orderId: null, action: "blanks.imported",
          detail: { created: result.created, updated: result.updated, skipped: result.skipped,
            styles: result.results.filter(x => x.action !== "skip").map(x => x.style).slice(0, 200) } });
        return jsonResponse({ status: "ok", ...result });
      }
      if (!body.org || !(await getOrgById(env.DB, body.org))) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      // Graphics to offer at each new location must be this shop's own.
      let graphicIds = Array.isArray(body.graphicIds) ? body.graphicIds.map(Number).filter(Boolean) : [];
      if (graphicIds.length) {
        const own = new Set((await listGraphics(env.DB, body.org)).map(g => g.id));
        if (graphicIds.some(id => !own.has(id))) return jsonResponse({ status: "error", message: "One of those graphics doesn't belong to this shop." }, 400);
      }
      const result = await importProductsCsv(env.DB, body.org, rows, { ...batch, graphicIds });
      if (!dryRun) audit({ orgId: body.org, orderId: null, action: "products.imported",
        detail: { created: result.created, updated: result.updated, skipped: result.skipped, linked: result.linked,
          productIds: result.results.filter(x => x.action !== "skip").map(x => x.productId).slice(0, 200) } });
      // MAP (migrations/0070): imported products left below a blank's minimum advertised price are named (they're also
      // catalog errors, and can't be saved again until raised).
      if (!dryRun) {
        const ids = new Set(result.results.filter(x => x.action !== "skip").map(x => String(x.productId)));
        result.belowMap = ids.size ? (await analyzePricing(env.DB, { orgId: body.org }).catch(() => ({ products: [] }))).products
          .filter(a => ids.has(String(a.productId)) && a.belowMap).map(a => ({ productId: a.productId, name: a.name, problems: a.mapProblems })) : [];
      }
      return jsonResponse({ status: "ok", ...result });
    }

    if (body.action === "setProductVisible") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      await setProductVisible(env.DB, body.org, body.productId, !!body.visible);
      audit({ orgId: body.org, orderId: null, action: body.visible ? "product.shown" : "product.hidden", detail: { productId: body.productId } });
      return jsonResponse({ status: "ok" });
    }

    // The order the shop's products are listed in (Products → ↑ ↓): every product id, in order.
    if (body.action === "setProductOrder") {
      if (!body.org || !Array.isArray(body.productIds)) return jsonResponse({ status: "error", message: "Pick a shop and at least one product." }, 400);
      let changed;
      try { changed = await setProductOrder(env.DB, body.org, body.productIds); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 409); }
      if (changed) audit({ orgId: body.org, orderId: null, action: "products.reordered", detail: { products: body.productIds.length, moved: body.moved ? String(body.moved).slice(0, 60) : undefined } });
      return jsonResponse({ status: "ok", products: await getProductsByOrg(env.DB, body.org, false) });
    }

    if (body.action === "getGlobalSettings") {
      const settings = await getGlobalSettings(env.DB);
      return jsonResponse({ status: "ok", globalSettings: settings });
    }

    // ---- Setup status: which parts of the install are configured (functions/_lib/setupStatus.js).
    // Says only whether each thing is set — never a key, token or id.
    if (body.action === "getSetupStatus") {
      const items = await setupStatusItems_(env);
      return jsonResponse({ status: "ok", items, summary: setupSummary(items) });
    }

    // ---- Get started: the setup questions (phase 11; db.js getSetupWizard). The state, whether this is a new install
    // (the questions open on their own), the counts behind the review page's "turning this off" warnings, and which
    // services are ready — booleans from setup status only, never a key, token or id. Apply is saveGlobalSettingsAll
    // with its `setupWizard` section; this saves the draft, or { dismiss: true } (Skip), or { restart: true }.
    if (body.action === "getSetupWizard") {
      const safe = async (f, fallback) => { try { return await f(); } catch (e) { return fallback; } };
      const [state, fresh, inUse, items] = await Promise.all([safe(() => getSetupWizard(env.DB), null), setupWizardFresh_(env.DB, { autoOff: isDesktopEdition(env) ? DESKTOP_AUTO_OFF_FEATURES : [] }),
        safe(async () => setupWizardInUse_(env.DB, { today: await localToday(env) }), null), safe(() => setupStatusItems_(env), [])]);
      const isReady = (key) => !!(items.find(i => i.key === key) || {}).ready;
      const has = (v) => v != null && String(v).trim() !== "";
      const ready = { stripe: isReady("stripe"), shippo: isReady("shippo"), email: isReady("email"), turnstile: isReady("turnstile"),
        images: isReady("images"), desktop: isDesktopEdition(env), cloudflare: has(env.CF_API_TOKEN) && has(env.CF_ACCOUNT_ID) };
      return jsonResponse({ status: "ok", state, fresh, inUse, ready });
    }
    if (body.action === "saveSetupWizard") {
      try {
        const state = await saveSetupWizard(env.DB, body.state, { dismiss: body.dismiss === true, restart: body.restart === true, by: adminActor(request) });
        return jsonResponse({ status: "ok", state });
      } catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
    }

    // ---- The domain step of a Deploy-button install (functions/_lib/cloudflareSetup.js). Shown while the
    // site has no ROOT_DOMAIN and the admin is open on its workers.dev address.
    if (body.action === "getCloudflareSetup") {
      const site = await getSiteSetting(env.DB).catch(() => ({}));
      const host = new URL(request.url).hostname;
      return jsonResponse({ status: "ok", cloudflare: {
        hasDomain: !!env.ROOT_DOMAIN, onWorkersDev: !!workersDevParts(host),
        rootDomain: env.ROOT_DOMAIN ? rootDomain(env) : (site.rootDomain || ""),
        adminSubdomain: adminSubdomains(env)[0], adminHostSeen: site.adminHostSeen === true,
        tokenLink: cloudflareTokenLink(),
      } });
    }
    if (body.action === "connectCloudflare") {
      if (env.ROOT_DOMAIN) return jsonResponse({ status: "error", message: "This site already has its domain (" + rootDomain(env) + ")." }, 409);
      const host = new URL(request.url).hostname;
      if (!workersDevParts(host)) return jsonResponse({ status: "error", message: "Do this step on the admin's workers.dev address (the one Cloudflare gave you when you deployed)." }, 409);
      const wanted = String(body.domain || "").trim().toLowerCase().slice(0, 253);
      const refused = await auditStrict({ orgId: null, orderId: null, action: "site.domain_connect", detail: { domain: wanted || null } });
      if (refused) return refused;
      const adminLabel = adminSubdomains(env)[0];
      let done;
      // A signing secret the site keeps in the database (src/worker.js withSigningSecret) is saved on the Worker too.
      try { done = await connectCloudflare({ token: body.token, domain: wanted, hostname: host, adminSubdomain: adminLabel, signingSecret: env.SIGNING_SECRET_FROM_DB === true ? env.SIGNING_SECRET : "" }); }
      catch (e) {
        if (!e.userFacing) console.error("connectCloudflare failed:", e && e.message);
        audit({ orgId: null, orderId: null, action: "site.domain_connect_failed", detail: { domain: wanted || null, error: e.userFacing ? e.message : "unexpected" } });
        return jsonResponse({ status: "error", code: e.code || null, message: e.userFacing ? e.message : "Cloudflare couldn't be reached. Try again in a minute." }, e.userFacing ? 400 : 502);
      }
      if (done.status === "choose") return jsonResponse({ status: "ok", choose: done.zones });
      await setSiteDomain(env.DB, done.rootDomain, adminLabel);
      // Shops built in preview mode get their addresses now, with the settings just saved (this request's
      // env is from before them).
      const withDomain = { ...env, CF_API_TOKEN: done.cfg.token, CF_ACCOUNT_ID: done.cfg.accountId, CF_ZONE_ID: done.cfg.zoneId, CF_WORKER_NAME: done.cfg.service, ROOT_DOMAIN: done.rootDomain };
      const shops = [];
      for (const org of await getAllOrgs(env.DB)) {
        if (!org.subdomain) continue;
        try { const d = await ensureOrgDomain(withDomain, org.subdomain); shops.push({ orgId: org.orgId, hostname: d.hostname, ok: true }); }
        catch (e) { shops.push({ orgId: org.orgId, hostname: org.subdomain + "." + done.rootDomain, ok: false, error: e.userFacing ? e.message : "Cloudflare couldn't be reached." }); }
      }
      audit({ orgId: null, orderId: null, action: "site.domain_connected", detail: { rootDomain: done.rootDomain, adminHost: done.adminHost, steps: done.steps, shops } });
      return jsonResponse({ status: "ok", connected: { rootDomain: done.rootDomain, adminHost: done.adminHost, adminUrl: done.adminUrl, shops } });
    }

    // ---- Service keys set from the app (Get started, phase 11: functions/_lib/serviceKeys.js). Each key is checked
    // with its service and saved as a secret on the Worker through the owner's Cloudflare key. No key is stored in the
    // database, sent back, or written to the audit log (the mode and the last 4 characters at most).
    if (body.action === "getServiceKeysStatus") {
      if (isDesktopEdition(env)) return jsonResponse({ status: "ok", desktop: true, keys: { services: {}, tokenLink: "" } });
      const host = new URL(request.url).hostname;
      return jsonResponse({ status: "ok", keys: serviceKeysStatus(env, { hostname: host, rootDomain: env.ROOT_DOMAIN ? rootDomain(env) : "" }) });
    }
    if (body.action === "saveServiceKey" || body.action === "removeServiceKey") {
      const removing = body.action === "removeServiceKey";
      const service = String(body.service || "");
      if (!SERVICE_KEY_SERVICES.includes(service)) return jsonResponse({ status: "error", message: "That service isn't recognized." }, 400);
      if (isDesktopEdition(env)) return jsonResponse({ status: "error", code: "desktop", message: "On the desktop edition, keys are set in the desktop program, not here." }, 403);
      // The password again (as voids ask it), within the sign-in failure budgets: a borrowed session can't set a key.
      const me = typeof adminUser === "function" ? adminUser(request) : null;
      if (!me || me.id == null || me.bootstrap) return jsonResponse({ status: "error", code: "own_account", message: "Sign in with your own account first." }, 403);
      let user = null;
      try { user = await getUserById(env.DB, me.id); } catch (e) { console.error("saveServiceKey: could not read the user:", e && e.message); }
      if (!user) return jsonResponse({ status: "error", message: "Your session ended. Sign in again." }, 401);
      const wrongPassword = await checkCurrentPassword(env, request, user, String(body.password || ""));
      if (wrongPassword) return wrongPassword;
      const host = new URL(request.url).hostname;
      const root = env.ROOT_DOMAIN ? rootDomain(env) : "";
      // Remove: the Worker secret(s) deleted through the Cloudflare key (Stripe's webhook endpoint too, best effort).
      if (removing) {
        let gone;
        try {
          gone = await removeServiceKeyValue(env, { service, hostname: host, adminHost: root ? adminSubdomains(env)[0] + "." + root : "" });
        } catch (e) {
          if (!e || !e.userFacing) console.error("removeServiceKey failed:", service, e && e.name);
          return jsonResponse({ status: "error", code: (e && e.code) || null, message: e && e.userFacing ? e.message : "Cloudflare couldn't be reached. Try again in a minute." },
            e && e.userFacing ? (e.code === "timeout" ? 504 : 400) : 502);
        }
        audit({ orgId: null, orderId: null, action: "settings.service_key_removed", detail: { service } });
        return jsonResponse({ status: "ok", removed: gone, message: "Removed. The site stops using it within a few seconds." });
      }
      let done;
      try {
        done = await saveServiceKeyValue(env, { service, key: body.serviceKey, siteKey: body.siteKey, from: body.from, hostname: host, rootDomain: root,
          adminHost: root ? adminSubdomains(env)[0] + "." + root : "" });
      } catch (e) {
        if (!e || !e.userFacing) console.error("saveServiceKey failed:", service, e && e.name);
        audit({ orgId: null, orderId: null, action: "settings.service_key_failed", detail: { service, code: (e && e.code) || (e && e.userFacing ? "refused" : "unexpected") } });
        return jsonResponse({ status: "error", code: (e && e.code) || null, message: e && e.userFacing ? e.message : "The service couldn't be reached. Try again in a minute." },
          e && e.userFacing ? (e.code === "timeout" ? 504 : 400) : 502);
      }
      audit({ orgId: null, orderId: null, action: "settings.service_key_saved", detail: { service, mode: done.mode || "", last4: done.last4 || "" } });
      return jsonResponse({ status: "ok", saved: done, message: "Saved. The site starts using it within a few seconds." });
    }

    if (body.action === "updateGlobalSettings") {
      await setGlobalSettings(env.DB, body.globalSettings || {});
      return jsonResponse({ status: "ok" });
    }

    // ---- Rush fees (migrations/0082): the global rule every shop follows unless it has its own, and its tax ----
    if (body.action === "getRushSettings") {
      const r = await getRushSettings(env.DB);
      return jsonResponse({ status: "ok", rush: { rule: rushRuleView(r.rule), taxable: r.taxable } });
    }
    if (body.action === "updateRushSettings") {
      const b = body.rush || {};
      const before = await getRushSettings(env.DB);
      let saved;
      try { saved = await setRushSettings(env.DB, { rule: b.rule, taxable: b.taxable === true }); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      audit({ orgId: null, orderId: null, action: "settings.rush_fee_set",
        detail: { from: { ...rushRuleView(before.rule), taxable: before.taxable }, to: { ...rushRuleView(saved.rule), taxable: saved.taxable } } });
      // Shops show the rule straight away: the catalog the storefront reads moves to a new version.
      await bumpCatalogVersion(env.DB);
      return jsonResponse({ status: "ok", rush: { rule: rushRuleView(saved.rule), taxable: saved.taxable } });
    }

    // ---- Discount codes: may more than one be used on an order? (Global settings → Discount codes; phase 6) ----
    // Off = one code an order, as before. On = several (up to CODES_PER_ORDER_MAX_): their percents add up, then amounts
    // come off what is left (db.js planDiscountCodes). A gift card is a payment and works with codes either way.
    if (body.action === "getDiscountRules") {
      return jsonResponse({ status: "ok", discountRules: await getDiscountRules(env.DB) });
    }
    if (body.action === "updateDiscountRules") {
      if (typeof body.multiple !== "boolean") return jsonResponse({ status: "error", message: "Say whether more than one code can be used on an order." }, 400);
      const before = await getDiscountRules(env.DB);
      let saved;
      try { saved = await setDiscountRules(env.DB, { multiple: body.multiple }); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      audit({ orgId: null, orderId: null, action: "settings.discount_rules_set", detail: { from: before, to: saved } });
      // Checkout's code box follows the rule (catalog.js): the catalog moves to a new version.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      return jsonResponse({ status: "ok", discountRules: saved });
    }

    // ---- Gift cards: sell them online? which amounts? (Global settings → Gift cards; phase 6) ----
    if (body.action === "getGiftCardSettings") {
      return jsonResponse({ status: "ok", giftCards: { ...(await getGiftCardSettings(env.DB)), cardReady: await giftCardCardReady_(env) } });
    }
    if (body.action === "updateGiftCardSettings") {
      const input = giftCardSettingsInput_(body);
      if (input.error) return jsonResponse({ status: "error", message: input.error }, 400);
      if (input.value.sellOnline && !(await giftCardCardReady_(env))) return jsonResponse({ status: "error", message: GIFT_CARD_NEEDS_CARD_MSG_ }, 400);
      const before = await getGiftCardSettings(env.DB);
      let saved;
      try { saved = await setGiftCardSettings(env.DB, input.value); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      audit({ orgId: null, orderId: null, action: "settings.gift_cards_set", detail: { from: before, to: saved } });
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      return jsonResponse({ status: "ok", giftCards: saved });
    }

    // ---- Net 30 terms: the usual days to pay, and when they start (Global settings → Net 30 terms; migrations/0121) ----
    // startsAt: "invoice" (the first invoice sent; the order date when none was), "order" (the order date) or "completed"
    // (shipped or picked up). Due dates are worked out when read (db.js net30DueDate_), so a change applies to every
    // Net 30 order at once; an order's own days (or its customer's) still win over the usual.
    if (body.action === "getTermsSettings") {
      return jsonResponse({ status: "ok", terms: await getTerms(env.DB) });
    }
    if (body.action === "updateTermsSettings") {
      const input = termsSettingsInput_(body.terms && typeof body.terms === "object" ? body.terms : body);
      if (input.error) return jsonResponse({ status: "error", message: input.error }, 400);
      const before = await getTerms(env.DB);
      let saved;
      try { saved = await setTerms(env.DB, input.value); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      audit({ orgId: null, orderId: null, action: "settings.terms_set", detail: { from: before, to: saved } });
      return jsonResponse({ status: "ok", terms: saved });
    }

    // ---- Pricing awareness (migrations/0067): fees, supplies, targets, and the analysis itself ----
    if (body.action === "getPricingSettings") {
      const sr = ((await getShopRate(env.DB).catch(() => ({}))) || {}).result;
      const shopRate = sr && sr.ratePerHourCents != null ? { rate: sr.ratePerHourCents / 100, overheadPerHour: (sr.overheadPerHourCents || 0) / 100,
        target: Math.max(0, sr.ratePerHourCents - (sr.overheadPerHourCents || 0)) / 100 } : null;
      return jsonResponse({ status: "ok", pricing: { ...(await getPricingSettingsView(env.DB)), shopRate } });
    }
    // ---- Finance → Shop rate: the year's costs from the expenses (with the owner's overrides), and what an
    // hour of production must earn. Saving re-flags prices against it (analyzePricing).
    if (body.action === "getShopRate") {
      // With `shopRate` (the page's unsaved choices, e.g. another period): worked out from those, nothing saved.
      const saved = await getShopRate(env.DB);
      const input = body.shopRate && typeof body.shopRate === "object" ? { ...body.shopRate, result: saved.result } : null;
      return jsonResponse({ status: "ok", shopRate: { ...shopRateView_(await computeShopRate(env.DB, input, { today: new Date((await localToday(env)) + "T12:00:00Z") })), users: await shopRateUsers_(env.DB) }, input: saved });
    }
    if (body.action === "saveShopRate") {
      let r;
      try { r = await setShopRate(env.DB, body.shopRate || {}, { today: new Date((await localToday(env)) + "T12:00:00Z") }); }
      catch (e) { if (e && e.status === 400) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      audit({ orgId: null, orderId: null, action: "settings.shop_rate_set", detail: { overheadPerHourCents: r.overheadPerHourCents, ratePerHourCents: r.ratePerHourCents, hours: r.hours, period: r.period.key } });
      const all = await analyzePricing(env.DB);
      // Through belowFor_ as the other pricing saves: Shop rate Edit without Money, costs and margins hears no margins.
      const below = belowFor_(all.products.filter(p => p.visible && p.belowTarget).map(p => ({ orgId: p.orgId, productId: p.productId, name: p.name, problems: p.problems })));
      return jsonResponse({ status: "ok", shopRate: { ...shopRateView_(r), users: await shopRateUsers_(env.DB) }, input: await getShopRate(env.DB), belowTarget: below });
    }
    if (body.action === "updatePricingSettings") {
      // Fees, supplies and targets are costs: a Settings editor without Money, costs and margins can't see them,
      // so can't change them either.
      if (!can_("costs.view", "read")) return jsonResponse({ status: "error", code: "forbidden", section: "Pricing", message: "Your role can't change Pricing: it needs Money, costs and margins. Ask an admin." }, 403);
      let saved;
      try { saved = await setPricingSettings(env.DB, pricingInput_(body.pricing)); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      audit({ orgId: null, orderId: null, action: "settings.pricing_set", detail: saved });
      // The shop pages' prices carry the shipping surcharge (migrations/0132): show the new ones straight away.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      // A new fee, supplies cost or target re-flags products straight away: say which are now below a target.
      const all = await analyzePricing(env.DB);
      const below = belowFor_(all.products.filter(p => p.visible && p.belowTarget).map(p => ({ orgId: p.orgId, productId: p.productId, name: p.name, problems: p.problems })));
      return jsonResponse({ status: "ok", ...(seesPricing_() ? { pricing: all.settings } : {}), belowTarget: below });
    }
    // The analysis of one product (productId, optionally with the form's unsaved `draft`), one shop (org) or every shop.
    // What Run order will do for a product (the product form's box), from planHoopings_ on made-up lines.
    if (body.action === "previewProductHoopings") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      const preview = await planProductPreview(env.DB, String(body.org), String(body.productId));
      if (!preview) return jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
      return jsonResponse({ status: "ok", preview });
    }

    if (body.action === "analyzePricing") {
      const draft = body.draft && typeof body.draft === "object" && body.productId ? body.draft : null;
      if (draft) { const why = checkCosting_(draft); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      const r = await analyzePricing(env.DB, { orgId: body.org || null, productId: body.org && body.productId ? String(body.productId) : null, draft });
      return jsonResponse({ status: "ok", ...r });
    }

    if (body.action === "getMachineSettings") {
      return jsonResponse({ status: "ok", machineSettings: await getMachineSettings(env.DB) });
    }

    if (body.action === "updateMachineSettings") {
      await setMachineSettings(env.DB, body.machineSettings || {});
      audit({ orgId: null, orderId: null, action: "settings.machine_set", detail: body.machineSettings || {} });
      return jsonResponse({ status: "ok", machineSettings: await getMachineSettings(env.DB) });
    }

    // ---- Ship-from address (shipping labels/quotes) — see db.js for why
    // this lives here rather than as a Cloudflare env var ------------------
    if (body.action === "getBusinessProfile") {
      return jsonResponse({ status: "ok", business: await getBusinessProfile(env.DB) });
    }
    if (body.action === "updateBusinessProfile") {
      const before = await getBusinessProfile(env.DB);
      let business;
      try { business = await setBusinessProfile(env.DB, body.business || {}); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      const changes = {};
      for (const k of Object.keys(business)) if (business[k] !== before[k]) changes[k] = { from: before[k], to: business[k] };
      audit({ orgId: null, orderId: null, action: "settings.business_set", detail: { changes } });
      // The storefront reads the name and payment details from the cached catalog — refresh it.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      return jsonResponse({ status: "ok", business });
    }
    // ---- Customer emails (Global settings): the PDF setting, a preview of each email, a sample PDF ----
    // The preview is built by the same functions that send the real emails (email.js build…Email), from
    // a made-up order (sampleOrder_) priced with this install's sales tax and paid by the method picked —
    // nothing is saved. "Send me this sample" sends it to the owner's inbox, marked [Sample].
    // ---- Digital products (migrations/0086) ----
    if (body.action === "getDigitalSettings") return jsonResponse({ status: "ok", digital: await getDigitalSettings(env.DB) });
    if (body.action === "updateDigitalSettings") {
      const before = await getDigitalSettings(env.DB);
      const digital = await setDigitalSettings(env.DB, body.digital || {});
      audit({ orgId: null, orderId: null, action: "settings.digital_set", detail: { from: before, to: digital } });
      return jsonResponse({ status: "ok", digital });
    }
    if (body.action === "listProductFiles" || body.action === "deleteProductFile" || body.action === "addProductFileFromDesign") {
      const org = String(body.org || ""), productId = String(body.productId || "");
      const prod = await env.DB.prepare("SELECT digital FROM products WHERE orgId = ? AND productId = ?").bind(org, productId).first().catch(() => null);
      if (!prod) return jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
      if (body.action === "deleteProductFile") {
        const gone = await deleteProductFile(env.DB, org, productId, body.fileId);
        if (!gone) return jsonResponse({ status: "error", message: "That file isn't on this product." }, 404);
        // An upload of its own that nothing else uses (no other product, no order still able to download it) is deleted.
        if (!gone.stillUsed && gone.fileKey.startsWith("digital/") && env.DESIGNS && typeof env.DESIGNS.delete === "function") await env.DESIGNS.delete(gone.fileKey).catch(() => {});
        audit({ orgId: org, orderId: null, action: "product.file_removed", detail: { productId, file: gone.fileName } });
      }
      if (body.action === "addProductFileFromDesign") {
        if (!Number(prod.digital)) return jsonResponse({ status: "error", message: "Tick “Digital product” and save before adding files." }, 400);
        // A Designs library version's machine or design file, shared (not copied).
        // The version named, else the design's latest.
        const v = body.versionId
          ? await env.DB.prepare("SELECT id, fileKey, fileName, fileExt, designFileKey, designFileName, designFileExt FROM design_versions WHERE id = ?").bind(Number(body.versionId)).first()
          : await env.DB.prepare("SELECT id, fileKey, fileName, fileExt, designFileKey, designFileName, designFileExt FROM design_versions WHERE designId = ? ORDER BY uploadedAt DESC, id DESC LIMIT 1").bind(Number(body.designId)).first();
        if (!v) return jsonResponse({ status: "error", message: "That design version wasn't found." }, 404);
        const which = body.which === "design" && v.designFileKey ? { key: v.designFileKey, name: v.designFileName, ext: v.designFileExt } : { key: v.fileKey, name: v.fileName, ext: v.fileExt };
        if (!which.key) return jsonResponse({ status: "error", message: "That design version has no file." }, 400);
        const have = await listProductFiles(env.DB, org, productId);
        if (have.some(f => f.fileKey === which.key)) return jsonResponse({ status: "error", message: "That file is already on this product." }, 400);
        if (have.length >= 20) return jsonResponse({ status: "error", message: "A product can have at most 20 files." }, 400);
        let bytes = 0;
        try { const h = env.DESIGNS && typeof env.DESIGNS.head === "function" ? await env.DESIGNS.head(which.key) : null; bytes = h && h.size ? Number(h.size) : 0; } catch (e) { bytes = 0; }
        await addProductFile(env.DB, org, productId, { fileKey: which.key, fileName: which.name || ("design." + which.ext), fileExt: which.ext, bytes });
        audit({ orgId: org, orderId: null, action: "product.file_added", detail: { productId, file: which.name, fromDesignVersion: v.id } });
      }
      return jsonResponse({ status: "ok", files: await listProductFiles(env.DB, org, productId) });
    }
    if (body.action === "getOrderDownloads" || body.action === "resendDownloads" || body.action === "resetDownloads" || body.action === "revokeDownloads") {
      const orderId = String(body.orderId || "");
      if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
      const o = await getOrderById(env.DB, orderId);
      if (!o) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
      let sent = null;
      if (body.action === "resetDownloads") { await resetOrderDownloads(env.DB, orderId); audit({ orgId: o.orgId, orderId, action: "order.downloads_reset", detail: {} }); }
      if (body.action === "revokeDownloads") { const n = await revokeOrderDownloads(env.DB, orderId); audit({ orgId: o.orgId, orderId, action: "order.downloads_revoked", detail: { grants: n } }); }
      if (body.action === "resendDownloads") {
        // Net 30 with an accepted PO (migrations/0121) counts as paid for the files (db.js net30Cleared).
        if (!o.paid && !net30Cleared(o)) return jsonResponse({ status: "error", message: "The order isn't paid yet — the files go out once it is." }, 400);
        if (!o.contact || !o.contact.includes("@")) return jsonResponse({ status: "error", message: "No email address on this order." }, 400);
        const d = await deliverOrderDownloads(env, orderId, { resend: true, origin: new URL(request.url).origin });
        if (d.status !== "emailed") return jsonResponse({ status: "error", message: d.status === "none" ? "No files to send on this order." : "The email couldn't be sent — see Communications." }, 400);
        sent = { attached: d.attached || 0, tooBig: !!d.tooBig };
        audit({ orgId: o.orgId, orderId, action: "order.downloads_resent", detail: sent });
      }
      const grants = await listDownloadGrants(env.DB, orderId);
      return jsonResponse({ status: "ok", grants: grants.map(g => ({ ...g, blocked: grantBlocked(g) })), emailedAt: await getDownloadsEmailedAt(env.DB, orderId), ...(sent ? { sent } : {}) });
    }

    // A cloud install also says how it sends (Global settings → Email): a hosted service or the owner's
    // own mailbox (db.js getEmailMailbox; the password never leaves the server).
    if (body.action === "getEmailSettings") {
      const out = { status: "ok", emailSettings: await getEmailSettings(env.DB) };
      if (!isDesktopEdition(env)) Object.assign(out, await emailSendingView_(env));
      return jsonResponse(out);
    }
    if (body.action === "updateEmailSettings") {
      const before = await getEmailSettings(env.DB);
      const detail = {};
      // How to send (cloud only): checked — and for a mailbox, signed in to — before anything is saved.
      if (!isDesktopEdition(env) && body.mailbox && typeof body.mailbox === "object") {
        const r = await mailboxToSave_(env, body.mailbox);
        if (r.error) return jsonResponse({ status: "error", message: r.error }, 400);
        const was = await getEmailMailbox(env.DB);
        await setEmailMailbox(env.DB, r.mailbox);
        detail.sendVia = { from: was.via, to: r.mailbox.via };
        if (r.mailbox.via === "mailbox") Object.assign(detail, { mailbox: r.mailbox.from + " via " + r.mailbox.host + ":" + r.mailbox.port, passwordChanged: r.passwordChanged });
      }
      let emailSettings = before;
      // The per-email switches (migrations/0123) are checked before anything is saved; a refusal saves nothing.
      if (body.emailSettings && typeof body.emailSettings === "object") {
        try { emailSettings = await setEmailSettings(env.DB, body.emailSettings); }
        catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      }
      for (const k of ["attachPdf", "readyForPickup", "shipped"]) if (emailSettings[k] !== before[k]) detail[k] = { from: before[k], to: emailSettings[k] };
      audit({ orgId: null, orderId: null, action: "settings.email_set", detail });
      return jsonResponse({ status: "ok", emailSettings, ...(!isDesktopEdition(env) ? await emailSendingView_(env) : {}) });
    }
    // Signs in to a mailbox with the settings typed in Global settings → Email (the saved password when
    // none is typed), without saving or sending anything.
    if (body.action === "checkMailbox") {
      const m = body.mailbox && typeof body.mailbox === "object" ? body.mailbox : {};
      let settings;
      try { settings = smtpCleanSettings(m); } catch (e) { return jsonResponse({ status: "ok", ok: false, message: e.message }); }
      let password = String(m.password || "");
      if (!password) {
        const saved = await getEmailMailbox(env.DB);
        if (saved.password && !savedMailboxPasswordFits_(saved, settings)) return jsonResponse({ status: "ok", ok: false, message: SAVED_PASSWORD_OTHER_SERVER });
        try { password = saved.password ?((await decryptVendorCredentials(env, saved.password)) || {}).password || "" : ""; } catch (e) { password = ""; }
      }
      if (!password) return jsonResponse({ status: "ok", ok: false, message: "Enter the mailbox's password or app password." });
      const r = await smtpVerify(settings, password, { connect: env.__SMTP_CONNECT_FOR_TESTS });
      return jsonResponse({ status: "ok", ok: r.ok, message: r.message });
    }
    if (body.action === "previewCustomerEmail" || body.action === "sendSampleEmail" || body.action === "samplePdf") {
      const kind = ["received", "payment", "invoice", "shipped", "ready"].includes(body.kind) ? body.kind : "received";
      // "ready" (the ready for pickup email, migrations/0123) is always about a pickup order.
      const example = body.example === "pickup" || kind === "ready" ? "pickup" : "shipping";
      let salesTax = {};
      try { salesTax = await getSalesTaxSettings(env.DB); } catch (e) { salesTax = {}; }
      const order = sampleOrder_({ example, method: body.method, paid: kind === "payment" || kind === "shipped", salesTax });
      if (body.action === "samplePdf") {
        const file = await orderPdfFile(env, order, { kind: kind === "payment" || kind === "shipped" ? "receipt" : "invoice", orgName: "Sample shop" });
        return jsonResponse({ status: "ok", file });
      }
      const msg = kind === "payment" ? await buildPaymentReceivedEmail(env, order, order.paidAt)
        : kind === "invoice" ? await buildInvoiceEmail(env, { order, orgName: "Sample shop", invoiceUrl: "https://" + (env.ROOT_DOMAIN || "example.com") + "/?invoice=SAMPLE", allowDelivery: false })
        : kind === "shipped" ? buildShippedEmail(env, order, { carrier: "USPS", tracking: "9400100000000000000000" })
        : kind === "ready" ? await buildReadyForPickupEmail(env, order, { payUrl: isDesktopEdition(env) ? "" : "https://" + (env.ROOT_DOMAIN || "example.com") + "/?invoice=SAMPLE" })
        : await buildOrderReceivedEmail(env, order);
      if (body.action === "sendSampleEmail") {
        const rl = await rateLimited(env, "sample_email", request, 10);
        if (rl.blocked) return rateLimitResponse(rl.retryAfter);
        const sent = await sendSampleMessage(env, msg);
        return jsonResponse({ status: sent ? "ok" : "error", message: sent ? "Sent to your inbox." : "It couldn't be sent — Communications → Send a test email shows why." }, sent ? 200 : 502);
      }
      return jsonResponse({ status: "ok", preview: await previewMessage(env, msg) });
    }

    // ---- Region: time zone and country (db.js getLocaleSettings) ----
    if (body.action === "getLocaleSettings") {
      const locale = await getLocaleSettings(env.DB);
      // What's actually in force (saved, else the TIMEZONE variable, else UTC), so the form can say so.
      return jsonResponse({ status: "ok", locale, effectiveTimeZone: await resolveTimeZone(env), envTimeZone: env.TIMEZONE ? String(env.TIMEZONE) : "" });
    }
    if (body.action === "updateLocaleSettings") {
      const before = await getLocaleSettings(env.DB);
      const want = body.locale || {};
      let locale;
      try { locale = await setLocaleSettings(env.DB, { timeZone: want.timeZone, country: want.country }); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      const changes = {};
      for (const k of Object.keys(locale)) if (locale[k] !== before[k]) changes[k] = { from: before[k], to: locale[k] };
      audit({ orgId: null, orderId: null, action: "settings.locale_set", detail: { changes } });
      // The storefront reads the country (its address form) and the time zone (when a shop's deadline ends) from the
      // cached catalog — refresh it.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      return jsonResponse({ status: "ok", locale, effectiveTimeZone: await resolveTimeZone(env), envTimeZone: env.TIMEZONE ? String(env.TIMEZONE) : "" });
    }
    // ---- Features: which optional parts of the site are on (db.js FEATURES) ----
    // The desktop edition (hostConfig.js): the switches that need the internet are shown as locked
    // off, and turning one on is refused below — carrier shipping only until a Shippo key is set.
    const lockedFeatures_ = isDesktopEdition(env) ? desktopLockedFeatures(env) : [];
    // shippoKey: whether this install has a Shippo key (never the key) — Shipping can't be on without
    // one, and the Global settings page checks that before it saves anything.
    if (body.action === "getFeatures") {
      return jsonResponse({ status: "ok", features: await getFeatures(env.DB), list: FEATURES, locked: lockedFeatures_, shippoKey: !!env.SHIPPO_API_KEY });
    }
    // What a Features save would do, checked before anything is written (updateFeatures, saveGlobalSettingsAll):
    // { refused: { status, body } } — the answer to send — or { want, before, shipFrom, changes }: the switches as
    // sent, as they were, the ship-from address to save with them (null: none), and the audit's changes.
    // `country` is the Region the address is checked by (on Global settings, the one being saved with it).
    const featuresPlan_ = async (wantIn, shipFromIn, country) => {
      const before = await getFeatures(env.DB);
      const want = wantIn && typeof wantIn === "object" ? { ...wantIn } : {};
      const refused = (status, b) => ({ refused: { status, body: { status: "error", ...b } } });
      // The Customer-supplied garments panel's waiver line (text, not a switch): saved with the switches
      // (features.ownGarmentsWaiver, db.js normalizeFeatures). Left out = unchanged; "" = no waiver line on the slip.
      let waiver;
      if (Object.prototype.hasOwnProperty.call(want, "ownGarmentsWaiver")) {
        waiver = want.ownGarmentsWaiver;
        delete want.ownGarmentsWaiver;
        if (typeof waiver !== "string" || waiver.length > OWN_GARMENTS_WAIVER_MAX) return refused(400, { message: `The garment waiver is text of at most ${OWN_GARMENTS_WAIVER_MAX.toLocaleString("en-US")} characters.` });
        waiver = waiver.replace(/\r\n?/g, "\n").trim();
      }
      for (const k of Object.keys(want)) {
        if (!FEATURES.some(f => f.key === k)) return refused(400, { message: `"${String(k).slice(0, 40)}" isn't a feature.` });
        if (typeof want[k] !== "boolean") return refused(400, { message: "Each feature is either on (true) or off (false)." });
        if (want[k] && lockedFeatures_.includes(k)) return refused(400, { message: k === "shipping"
          ? "Carrier shipping needs a Shippo key — add it under Global settings → Carrier shipping (Shippo)."
          : k === "designVerification" ? "Design approval needs email — set up your mailbox under Global settings → Email."
          : `${featureLabel_(k)} isn't part of the desktop version.` });
      }
      // Shipping on (asked for in this request) needs what buying a label needs: a Shippo key and a
      // complete ship-from address. The address can come with the request (Global settings sends
      // it here, so the two are saved together), else the saved one is checked. Nothing is saved
      // while either is missing. A request that doesn't mention Shipping isn't held up by it.
      // Only switching Shipping ON is held to that: an install where it is already on (a new one starts that way,
      // key or not) saves the rest of Global settings as it is — buying a label still says what's missing.
      let shipFrom = null;
      if (want.shipping === true) {
        const sent = shipFromIn && typeof shipFromIn === "object" ? shipFromIn : null;
        const sentAny = !!sent && Object.values(sent).some(v => String(v == null ? "" : v).trim());
        if (sentAny) { const bad = shipFromFormatError_(sent, country); if (bad) return refused(400, { message: "Ship-from address: " + bad }); }
        const missing = before.shipping ? [] : shipFromMissing(sent || await getShipFromAddress(env.DB, env), country);
        if (!before.shipping && (!env.SHIPPO_API_KEY || missing.length)) {
          const need = [!env.SHIPPO_API_KEY ? (isDesktopEdition(env) ? "a Shippo key (Global settings → Carrier shipping (Shippo))" : "a Shippo key (the SHIPPO_API_KEY secret — see docs/configuration.md)") : "",
            missing.length ? "in the Ship-from address: " + missing.join(", ") : ""].filter(Boolean).join(", and ");
          return refused(400, { code: "shipping_setup", shippoKey: !!env.SHIPPO_API_KEY, missing,
            message: `Shipping needs ${need}. Fill ${missing.length && env.SHIPPO_API_KEY ? "them" : "it"} in, or untick Shipping.` });
        }
        shipFrom = sentAny ? sent : null;
      }
      const changes = {};
      for (const f of FEATURES) if (typeof want[f.key] === "boolean" && want[f.key] !== before[f.key]) changes[f.key] = { from: before[f.key], to: want[f.key] };
      // The waiver goes back with the switches (db.js buildFeatureSettings saves it), and in the audit when it changed.
      if (waiver !== undefined) want.ownGarmentsWaiver = waiver;
      if (waiver !== undefined && waiver !== before.ownGarmentsWaiver) changes.ownGarmentsWaiver = { from: before.ownGarmentsWaiver, to: waiver };
      return { want, before, shipFrom, changes };
    };
    if (body.action === "updateFeatures") {
      const country = (await getLocaleSettings(env.DB)).country;
      const plan = await featuresPlan_(body.features, body.shipFrom, country);
      if (plan.refused) return jsonResponse(plan.refused.body, plan.refused.status);
      if (plan.shipFrom) {
        const before = await getShipFromAddress(env.DB, env);
        const shipFrom = await setShipFromAddress(env.DB, plan.shipFrom, country);
        audit({ orgId: null, orderId: null, action: "settings.ship_from_set", detail: { from: before, to: shipFrom } });
      }
      // Audited FIRST: switching a feature off takes pages and actions away, so there's always a record.
      if (Object.keys(plan.changes).length) {
        const auditErr = await auditStrict({ orgId: null, orderId: null, action: "settings.features_set", detail: { changes: plan.changes } });
        if (auditErr) return auditErr;
      }
      const features = await setFeatures(env.DB, plan.want);
      // Everything reads the switches from the cached catalog — refresh it.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      return jsonResponse({ status: "ok", features, list: FEATURES, locked: lockedFeatures_, shippoKey: !!env.SHIPPO_API_KEY });
    }
    if (body.action === "getShipFromAddress") {
      const shipFrom = await getShipFromAddress(env.DB, env);
      return jsonResponse({ status: "ok", shipFrom });
    }
    if (body.action === "updateShipFromAddress") {
      const a = body.shipFrom || {};
      const { country } = await getLocaleSettings(env.DB);
      const bad = shipFromFormatError_(a, country);
      if (bad) return jsonResponse({ status: "error", message: bad }, 400);
      const before = await getShipFromAddress(env.DB, env);
      const shipFrom = await setShipFromAddress(env.DB, a, country);
      audit({ orgId: null, orderId: null, action: "settings.ship_from_set", detail: { from: before, to: shipFrom } });
      return jsonResponse({ status: "ok", shipFrom });
    }

    // ---- Sales tax: rate, home state, and whether prices include it (migrations/0007, 0052) ----
    if (body.action === "getSalesTaxSettings") {
      const salesTax = await getSalesTaxSettings(env.DB);
      return jsonResponse({ status: "ok", salesTax: { ...salesTax, ratePercent: salesTax.rateBps / 100, states: salesTaxStatesView_(salesTax) } });
    }
    if (body.action === "updateSalesTaxSettings") {
      // Checked as salesTaxInput_ says (the rate, the home state by Region, the mode).
      const input = salesTaxInput_(body, (await getLocaleSettings(env.DB)).country);
      if (input.error) return jsonResponse({ status: "error", message: input.error }, 400);
      const { jurisdiction } = input;
      const before = await getSalesTaxSettings(env.DB);
      let salesTax;
      try { salesTax = await setSalesTaxSettings(env.DB, input); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      // The storefront shows the rate and adds the tax itself when it's on top, so it must not keep
      // serving a cached catalog with the old rate or mode.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      audit({ orgId: null, orderId: null, action: "settings.sales_tax_set",
        detail: { from: { rateBps: before.rateBps, jurisdiction: before.jurisdiction, taxMode: before.taxMode, states: before.states }, to: { rateBps: salesTax.rateBps, jurisdiction, taxMode: salesTax.taxMode, states: salesTax.states } } });
      const all = await analyzePricing(env.DB).catch(() => ({ products: [] }));
      const belowTarget = belowFor_(all.products.filter(p => p.visible && p.belowTarget).map(p => ({ orgId: p.orgId, productId: p.productId, name: p.name, problems: p.problems })));
      return jsonResponse({ status: "ok", salesTax: { ...salesTax, ratePercent: salesTax.rateBps / 100, states: salesTaxStatesView_(salesTax) }, belowTarget });
    }

    // ---- Bookkeeping: the date an order counts as sold, for its revenue and its cost alike ----
    if (body.action === "getAccountingSettings") {
      return jsonResponse({ status: "ok", accounting: await getAccountingSettings(env.DB) });
    }
    if (body.action === "updateAccountingSettings") {
      const input = saleDateInput_(body.saleDate);
      if (input.error) return jsonResponse({ status: "error", message: input.error }, 400);
      const before = await getAccountingSettings(env.DB);
      const accounting = await setAccountingSettings(env.DB, { saleDate: input.saleDate });
      audit({ orgId: null, orderId: null, action: "settings.accounting_set", detail: { from: before, to: accounting } });
      return jsonResponse({ status: "ok", accounting });
    }

    // ---- Updates (functions/_lib/updateCheck.js): the version this install runs, whether it asks GitHub once a day for
    // a newer web release, and what the last check found. Saved on its own or with Global settings → Save.
    if (body.action === "getUpdateCheck") {
      return jsonResponse({ status: "ok", updates: await updateCheckStatus(env) });
    }
    if (body.action === "updateUpdateCheck") {
      let built;
      try { built = buildUpdateCheckSetting(env.DB, { on: body.on }); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      const before = await getUpdateCheckSetting(env.DB);
      await writeSettingBuilds(env.DB, [built]);
      audit({ orgId: null, orderId: null, action: "settings.update_check_set", detail: { from: before.on, to: built.value.on } });
      return jsonResponse({ status: "ok", updates: await updateCheckStatus(env) });
    }
    // Check now: asks GitHub at once instead of waiting for the next day's check (not twice within a minute). A check
    // that doesn't reach GitHub is still an answer: the page shows it as the last check, as it does the daily one's.
    if (body.action === "checkUpdatesNow") {
      const off = await updateCheckOff(env);
      if (off === "off") return jsonResponse({ status: "error", message: "Check for updates is off. Tick it and save, then check." }, 400);
      if (off) return jsonResponse({ status: "error", message: off === "dev" ? "This is a development build: it has no release to compare with, so it never checks." : "This install can't check for updates." }, 400);
      const ran = await runUpdateCheck(env, { force: true });
      return jsonResponse({ status: "ok", ran: ran.ran === true, reason: ran.reason || null, updates: await updateCheckStatus(env) });
    }

    // ---- Update now (functions/_lib/selfUpdate.js): settings.global at full (Admin by default), as keys are. Connecting
    // the copy and starting a run ask for the password again, as saving a key does; the steps carry the run's id. ----
    if (body.action === "getSelfUpdate") {
      return jsonResponse({ status: "ok", selfUpdate: await selfUpdateStatus(env, { hostname: new URL(request.url).hostname }) });
    }
    if (body.action === "connectSelfUpdate" || body.action === "disconnectSelfUpdate" || body.action === "startSelfUpdate" || body.action === "stepSelfUpdate" || body.action === "cancelSelfUpdate") {
      const hostname = new URL(request.url).hostname;
      const me = typeof adminUser === "function" ? adminUser(request) : null;
      if (!me || me.id == null || me.bootstrap) return jsonResponse({ status: "error", code: "own_account", message: "Sign in with your own account first." }, 403);
      if (body.action === "connectSelfUpdate" || body.action === "startSelfUpdate" || body.action === "disconnectSelfUpdate") {
        let user = null;
        try { user = await getUserById(env.DB, me.id); } catch (e) { console.error(body.action + ": could not read the user:", e && e.message); }
        if (!user) return jsonResponse({ status: "error", message: "Your session ended. Sign in again." }, 401);
        // No password at all isn't a guess: asked for, without counting against the sign-in failure budgets.
        if (!String(body.password || "")) return jsonResponse({ status: "error", code: "password_needed", message: "Type your password." }, 400);
        const wrongPassword = await checkCurrentPassword(env, request, user, String(body.password));
        if (wrongPassword) return wrongPassword;
      }
      try {
        if (body.action === "connectSelfUpdate") {
          const done = await connectSelfUpdate(env, { token: body.token, repo: body.repo, hostname });
          audit({ orgId: null, orderId: null, action: "settings.self_update_connected", detail: { repo: done.repo, branch: done.branch, last4: done.last4 } });
        } else if (body.action === "disconnectSelfUpdate") {
          await disconnectSelfUpdate(env, { hostname });
          audit({ orgId: null, orderId: null, action: "settings.self_update_disconnected", detail: {} });
        } else if (body.action === "startSelfUpdate") {
          const run = await startSelfUpdate(env, { by: me.id, hostname });
          audit({ orgId: null, orderId: null, action: "settings.self_update_started", detail: { from: run.from, to: run.target } });
        } else if (body.action === "cancelSelfUpdate") {
          const run = await cancelSelfUpdate(env);
          audit({ orgId: null, orderId: null, action: "settings.self_update_cancelled", detail: { to: run.target } });
        } else {
          const run = await stepSelfUpdate(env, { id: String(body.id || ""), replace: body.replace === true, hostname });
          if (run.phase === "failed") audit({ orgId: null, orderId: null, action: "settings.self_update_failed", detail: { to: run.target, code: run.code } });
          else if (run.did === "commit" && run.phase === "deploying") audit({ orgId: null, orderId: null, action: "settings.self_update_committed", detail: { to: run.target, commit: run.commit && run.commit.sha, backup: run.backup && run.backup.key } });
        }
      } catch (e) {
        if (!e || !e.userFacing) { console.error(body.action + " failed:", e && (e.message || e.name)); return jsonResponse({ status: "error", message: "That didn't work. Try again in a minute." }, 502); }
        return jsonResponse({ status: "error", code: e.code || null, message: e.message }, e.code === "timeout" ? 504 : e.code === "busy" || e.code === "running" ? 409 : 400);
      }
      return jsonResponse({ status: "ok", selfUpdate: await selfUpdateStatus(env, { hostname }) });
    }

    // ---- Global settings → Save: every section in one request, saved all together or not at all ----
    // `settings` holds the sections the page shows (GLOBAL_SETTINGS_SECTIONS_), each as its own action takes it:
    // locale, features (with shipFrom), payments (the enabledPayments boxes), salesTax, accounting ({ saleDate }),
    // business, email ({ attachPdf }), digital, machine, pricing, rush. A section left out is left as it is.
    // Each section needs what its own action needs (its permission, its feature switched on — as it will be after
    // this save), and every one is checked and built (db.js build…Settings) before anything is written: one
    // refusal and nothing is saved, the answer naming the section (`section`). Then one db.batch writes them all,
    // with the Features audit entry inside it (always on record, and never on record unless saved). After the
    // write, once: the other sections' audit entries, the catalog refresh, the pricing check. How a cloud install
    // sends email (its mailbox and password) and the desktop program's own settings stay their own requests.
    if (body.action === "saveGlobalSettingsAll") {
      const SECTIONS = GLOBAL_SETTINGS_SECTIONS_;
      const s = body.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? body.settings : {};
      const unknown = Object.keys(s).filter(k => !SECTIONS[k] && k !== "shipFrom");
      if (unknown.length) return jsonResponse({ status: "error", message: `"${String(unknown[0]).slice(0, 40)}" isn't a part of Global settings.` }, 400);
      const included = Object.keys(SECTIONS).filter(k => s[k] != null);
      if (!included.length) return jsonResponse({ status: "error", message: "Nothing to save." }, 400);
      const label = (k) => SECTIONS[k].label;
      const cannot = included.filter(k => !mayUse_(SECTIONS[k].action));
      if (cannot.length) return forbidden_(`Nothing was saved: your role can't change ${cannot.map(label).join(", ")}. Ask an admin.`);
      if (isDesktopEdition(env)) {
        const offline = included.find(k => DESKTOP_REFUSED_ACTIONS.has(SECTIONS[k].action));
        if (offline) return jsonResponse({ status: "error", code: "desktop", section: label(offline), message: DESKTOP_REFUSED_MSG }, 403);
      }
      const refuse = (k, message, status = 400, extra = {}) => jsonResponse({ status: "error", ...extra, section: label(k), message }, status);
      // Pricing is costs (fees, supplies, targets): only for a role with Money, costs and margins, as updatePricingSettings.
      if (s.pricing != null && !can_("costs.view", "read")) return refuse("pricing", "Nothing was saved: your role can't change Pricing (it needs Money, costs and margins). Ask an admin.", 403, { code: "forbidden" });
      const bad = included.find(k => typeof s[k] !== "object" || Array.isArray(s[k]));
      if (bad) return refuse(bad, "That isn't a valid " + label(bad) + " section.");
      // Every section's build: what it checks is refused (userFacing) here, before anything is written.
      const builds = {}, before = {};
      const build = async (k, fn) => {
        try { builds[k] = await fn(); return null; }
        catch (e) { if (e && e.userFacing) return refuse(k, e.message); throw e; }
      };
      let r;
      // Region first: the country decides how the ship-from address and the sales tax home state are checked.
      before.locale = await getLocaleSettings(env.DB);
      if (s.locale && (r = await build("locale", () => buildLocaleSettings(env.DB, { timeZone: s.locale.timeZone, country: s.locale.country })))) return r;
      const country = builds.locale ? builds.locale.value.country : before.locale.country;
      let plan = null;
      if (s.features) {
        plan = await featuresPlan_(s.features, s.shipFrom, country);
        if (plan.refused) return jsonResponse({ ...plan.refused.body, section: label("features") }, plan.refused.status);
        builds.features = await buildFeatureSettings(env.DB, plan.want);
        if (plan.shipFrom) {
          before.shipFrom = await getShipFromAddress(env.DB, env);
          builds.shipFrom = await buildShipFromAddress(env.DB, plan.shipFrom, country);
        }
      }
      // A section whose feature is off — as it will be once this is saved — is refused, as its own action would be.
      const featuresAfter = builds.features ? builds.features.value : await getFeatures(env.DB);
      for (const k of included) {
        const f = ACTION_FEATURE[SECTIONS[k].action];
        if (f && featuresAfter[f] === false) return refuse(k, `${featureLabel_(f)} is turned off. Turn it on under Settings → Global settings → Features.`, 403, { feature: f });
      }
      if (s.payments && (r = await build("payments", () => buildGlobalSettings(env.DB, { enabledPayments: s.payments })))) return r;
      if (s.salesTax) {
        const input = salesTaxInput_(s.salesTax, country);
        if (input.error) return refuse("salesTax", input.error);
        before.salesTax = await getSalesTaxSettings(env.DB);
        if ((r = await build("salesTax", () => buildSalesTaxSettings(env.DB, input)))) return r;
      }
      if (s.accounting) {
        const input = saleDateInput_(s.accounting.saleDate);
        if (input.error) return refuse("accounting", input.error);
        before.accounting = await getAccountingSettings(env.DB);
        builds.accounting = await buildAccountingSettings(env.DB, input);
      }
      if (s.business) {
        before.business = await getBusinessProfile(env.DB);
        if ((r = await build("business", () => buildBusinessProfile(env.DB, s.business)))) return r;
      }
      if (s.email) {
        before.email = await getEmailSettings(env.DB);
        if ((r = await build("email", () => buildEmailSettings(env.DB, { attachPdf: s.email.attachPdf, readyForPickup: s.email.readyForPickup, shipped: s.email.shipped })))) return r;
      }
      if (s.digital) {
        before.digital = await getDigitalSettings(env.DB);
        builds.digital = await buildDigitalSettings(env.DB, s.digital);
      }
      if (s.machine) builds.machine = await buildMachineSettings(env.DB, s.machine);
      if (s.pricing && (r = await build("pricing", () => buildPricingSettings(env.DB, pricingInput_(s.pricing))))) return r;
      if (s.rush) {
        before.rush = await getRushSettings(env.DB);
        if ((r = await build("rush", () => buildRushSettings(env.DB, { rule: s.rush.rule, taxable: s.rush.taxable === true })))) return r;
      }
      // Decoration types and their prices ({ types, pricing }, cents): checked as updateDecorationSettings checks them.
      let decorationChanges = null;
      if (s.decoration) {
        before.decoration = { types: await getDecorationTypes(env.DB), pricing: await getDecorationPricing(env.DB) };
        const input = decorationInput_(s.decoration, before.decoration);
        if (input.error) return refuse("decoration", input.error);
        let built;
        try { built = await buildDecorationSettings(env.DB, input); }
        catch (e) { if (e && e.userFacing) return refuse("decoration", e.message); throw e; }
        builds.decoration = decorationBuild_(built, input);
        decorationChanges = decorationChanges_(before.decoration, input);
      }

      // Discount code rules and gift card settings (phase 6): checked as updateDiscountRules / updateGiftCardSettings check them.
      if (s.discountRules) {
        if (typeof s.discountRules.multiple !== "boolean") return refuse("discountRules", "Say whether more than one code can be used on an order.");
        before.discountRules = await getDiscountRules(env.DB);
        if ((r = await build("discountRules", () => buildDiscountRules(env.DB, { multiple: s.discountRules.multiple })))) return r;
      }
      if (s.giftCards) {
        const input = giftCardSettingsInput_(s.giftCards);
        if (input.error) return refuse("giftCards", input.error);
        // Selling on the shop needs card payments: checked against the Payment methods boxes as this save leaves them.
        if (input.value.sellOnline && !(await giftCardCardReady_(env, builds.payments ? builds.payments.value.enabledPayments : null))) return refuse("giftCards", GIFT_CARD_NEEDS_CARD_MSG_);
        before.giftCards = await getGiftCardSettings(env.DB);
        if ((r = await build("giftCards", () => buildGiftCardSettings(env.DB, input.value)))) return r;
      }
      // Net 30 terms (phase 7): checked as updateTermsSettings checks them.
      if (s.terms) {
        const input = termsSettingsInput_(s.terms);
        if (input.error) return refuse("terms", input.error);
        before.terms = await getTerms(env.DB);
        if ((r = await build("terms", () => buildTermsSettings(env.DB, input.value)))) return r;
      }
      // Scheduling (phase 9): checked as updateCapacitySettings checks it (db.js buildCapacitySettings).
      if (s.capacity) {
        before.capacity = await getCapacitySettings(env.DB);
        if ((r = await build("capacity", () => buildCapacitySettings(env.DB, s.capacity)))) return r;
      }
      // Updates: "Check for updates" on or off (updateCheck.js).
      if (s.updates) {
        before.updates = await getUpdateCheckSetting(env.DB);
        if ((r = await build("updates", () => buildUpdateCheckSetting(env.DB, s.updates)))) return r;
      }
      // Get started's Apply (phase 11): { preset, answers } recorded as applied — last, so it is only ever on record
      // in the same write as every section above (db.js buildSetupWizard).
      if (s.setupWizard && (r = await build("setupWizard", () => buildSetupWizard(env.DB, s.setupWizard, { by: adminActor(request) })))) return r;

      // Everything checked: the write, all of it or none of it.
      const writes = Object.values(builds);
      if (plan && Object.keys(plan.changes).length) {
        writes.push({ stmts: [auditLogStatement(env.DB, auditEntry({ orgId: null, orderId: null, action: "settings.features_set", detail: { changes: plan.changes } }))] });
      }
      // Switching a decoration type off takes it from every picker: on record in the same write, as a feature is.
      if (decorationChanges && decorationChanges.types) writes.push({ stmts: [auditLogStatement(env.DB, auditEntry(decorationAuditTypes_(decorationChanges)))] });
      try { await writeSettingBuilds(env.DB, writes, { batch: true }); }
      catch (e) {
        console.error("Saving Global settings failed (nothing was saved):", e);
        return jsonResponse({ status: "error", message: "Nothing was saved: the database didn't take the change. Try again." }, 503);
      }

      // After the write: each section's audit entry, as its own action records it.
      const v = (k) => builds[k] && builds[k].value;
      const changed = (from, to) => { const c = {}; for (const k of Object.keys(to)) if (to[k] !== from[k]) c[k] = { from: from[k], to: to[k] }; return c; };
      if (builds.locale) audit({ orgId: null, orderId: null, action: "settings.locale_set", detail: { changes: changed(before.locale, v("locale")) } });
      if (builds.shipFrom) audit({ orgId: null, orderId: null, action: "settings.ship_from_set", detail: { from: before.shipFrom, to: v("shipFrom") } });
      if (builds.business) audit({ orgId: null, orderId: null, action: "settings.business_set", detail: { changes: changed(before.business, v("business")) } });
      if (builds.salesTax) {
        const a = before.salesTax, b = v("salesTax");
        audit({ orgId: null, orderId: null, action: "settings.sales_tax_set",
          detail: { from: { rateBps: a.rateBps, jurisdiction: a.jurisdiction, taxMode: a.taxMode, states: a.states }, to: { rateBps: b.rateBps, jurisdiction: b.jurisdiction, taxMode: b.taxMode, states: b.states } } });
      }
      if (builds.accounting) audit({ orgId: null, orderId: null, action: "settings.accounting_set", detail: { from: before.accounting, to: v("accounting") } });
      if (builds.email) {
        const detail = {};
        for (const k of ["attachPdf", "readyForPickup", "shipped"]) if (v("email")[k] !== before.email[k]) detail[k] = { from: before.email[k], to: v("email")[k] };
        audit({ orgId: null, orderId: null, action: "settings.email_set", detail });
      }
      if (builds.digital) audit({ orgId: null, orderId: null, action: "settings.digital_set", detail: { from: before.digital, to: v("digital") } });
      if (builds.machine) audit({ orgId: null, orderId: null, action: "settings.machine_set", detail: s.machine });
      if (builds.discountRules) audit({ orgId: null, orderId: null, action: "settings.discount_rules_set", detail: { from: before.discountRules, to: v("discountRules") } });
      if (builds.giftCards) audit({ orgId: null, orderId: null, action: "settings.gift_cards_set", detail: { from: before.giftCards, to: v("giftCards") } });
      if (builds.terms) audit({ orgId: null, orderId: null, action: "settings.terms_set", detail: { from: before.terms, to: v("terms") } });
      if (builds.capacity) audit({ orgId: null, orderId: null, action: "settings.capacity_set", detail: { from: before.capacity, to: v("capacity") } });
      if (builds.updates && before.updates.on !== v("updates").on) audit({ orgId: null, orderId: null, action: "settings.update_check_set", detail: { from: before.updates.on, to: v("updates").on } });
      if (builds.setupWizard) audit({ orgId: null, orderId: null, action: "settings.setup_wizard_applied",
        detail: { preset: v("setupWizard").preset || null, sectionsChanged: included.filter(k => k !== "setupWizard").map(label) } });
      if (decorationChanges && decorationChanges.prices) decorationAuditPrices_(decorationChanges);
      if (builds.pricing) audit({ orgId: null, orderId: null, action: "settings.pricing_set", detail: v("pricing") });
      if (builds.rush) {
        audit({ orgId: null, orderId: null, action: "settings.rush_fee_set",
          detail: { from: { ...rushRuleView(before.rush.rule), taxable: before.rush.taxable }, to: { ...rushRuleView(v("rush").rule), taxable: v("rush").taxable } } });
      }
      // The storefront reads the country, the switches, the tax rate and mode, the business's name and payment
      // details, the rush rule and the shipping surcharge (Pricing) from the cached catalog: one refresh for all of
      // them. (The payment-method boxes wait for Publish, as they always have.)
      if (["locale", "features", "salesTax", "business", "rush", "decoration", "discountRules", "giftCards", "pricing"].some(k => builds[k])) {
        try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      }
      // New fees, targets or a new tax rate re-check every product: which are now below a target.
      let belowTarget = [];
      if (builds.pricing || builds.salesTax) {
        const all = await analyzePricing(env.DB).catch(() => ({ products: [] }));
        belowTarget = belowFor_(all.products.filter(p => p.visible && p.belowTarget).map(p => ({ orgId: p.orgId, productId: p.productId, name: p.name, problems: p.problems })));
      }
      const saved = {};
      for (const k of included) saved[k] = v(k);
      if (builds.shipFrom) saved.shipFrom = v("shipFrom");
      if (saved.salesTax) saved.salesTax = { ...saved.salesTax, ratePercent: saved.salesTax.rateBps / 100, states: salesTaxStatesView_(saved.salesTax) };
      if (saved.rush) saved.rush = { rule: rushRuleView(saved.rush.rule), taxable: saved.rush.taxable };
      if (saved.decoration) saved.decoration = { types: saved.decoration.types, pricing: decorationPricingFor_(saved.decoration.pricing) };
      if (saved.setupWizard) saved.setupWizard = { appliedAt: saved.setupWizard.appliedAt, appliedBy: saved.setupWizard.appliedBy, preset: saved.setupWizard.preset || null };
      if (!seesPricing_()) delete saved.pricing;
      // A Region save also sends the time zone now in force (the Region's, else TIMEZONE, else UTC): the admin page
      // shows every date and "today" on it.
      const tz = builds.locale ? { effectiveTimeZone: await resolveTimeZone(env) } : {};
      return jsonResponse({ status: "ok", sections: included.map(label), settings: saved, belowTarget, ...tz });
    }

    if (body.action === "getBoxPresets") {
      const presets = await getBoxPresets(env.DB);
      return jsonResponse({ status: "ok", presets });
    }

    if (body.action === "setBoxPresets") {
      const presets = body.presets;
      if (!Array.isArray(presets)) return jsonResponse({ status: "error", message: "The presets must be a list." }, 400);
      await setBoxPresets(env.DB, presets);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "getInventory") {
      const items = await getAllInventory(env.DB);
      return jsonResponse({ status: "ok", items: stripCosts_(items, "inventory.blanks", "purchases") });
    }

    if (body.action === "createInventoryItem") {
      const result = await createInventoryItem(env.DB, body);
      return jsonResponse({ status: "ok", id: result.id, createdAt: result.createdAt });
    }

    if (body.action === "updateInventoryItem") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick an inventory item." }, 400);
      await updateInventoryItem(env.DB, id, body);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "deleteInventoryItem") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick an inventory item." }, 400);
      await deleteInventoryItem(env.DB, id);
      return jsonResponse({ status: "ok" });
    }

    // Inventory → Blanks to order: what to buy from each supplier for the open orders (read-only).
    if (body.action === "getBlanksToOrder") {
      const [report, shipping, restockOrders] = await Promise.all([getBlanksToOrder(env.DB, { includeUnpaid: !!body.includeUnpaid }), getVendorShipping(env.DB), listRestockOrders(env.DB)]);
      // Each supplier's free shipping (from the vendor list), and every vendor for blanks on the list (Start an order for…).
      for (const sup of report.suppliers) {
        sup.freeShipping = vendorShippingFor(shipping, sup.vendor);
        const v = shipping.find(x => x.name.toLowerCase() === String(sup.vendor || "").toLowerCase());
        sup.vendorId = v ? v.id : null;
      }
      const vendors = shipping.filter(v => v.forBlanks && !v.hidden).map(v => ({ id: v.id, vendor: v.name, freeShipping: v.freeShipping }));
      // Supplies running low (phase 13): the active supplies at or under their reorder level, while Supplies stock is on
      // and only to a role that can read Supplies; what they cost goes only to costs.view (supplyCostsFor_).
      let suppliesLow;
      if (featureOn("supplies") && can_("supplies.stock", "read")) {
        try { suppliesLow = supplyCostsFor_((await listSupplies(env.DB)).supplies.filter(s => s.low && s.active)); }
        catch (e) { console.error("Blanks to order: supplies running low couldn't be read; the list went on without them:", e); }
      }
      // Its prices and costs: costs.view, or Edit on Blanks to order (recording a restock order works from them).
      const out = stripCosts_({ status: "ok", ...report, vendors, restockOrders }, "inventory.blankorder", "blankOrder");
      return jsonResponse(suppliesLow ? { ...out, suppliesLow } : out);
    }
    // "Get me to free shipping" (2026-10): the vendor's blanks and their use, its threshold, and whether it can be
    // ordered through a connection. Works for any vendor name on a blank, connected or not.
    if (body.action === "freeShippingSuggestions") {
      const vendor = String(body.vendor || "").trim();
      if (!vendor) return jsonResponse({ status: "error", message: "Pick a vendor." }, 400);
      const [candidates, shipping] = await Promise.all([getFreeShippingCandidates(env.DB, vendor), getVendorShipping(env.DB)]);
      return jsonResponse({ status: "ok", vendor, freeShipping: vendorShippingFor(shipping, vendor), candidates: stripCosts_(candidates, "inventory.blankorder", "blankOrder") });
    }
    // ---- The vendor list (migrations/0084) — Manage… beside every vendor picker ----
    if (body.action === "listVendors") {
      return jsonResponse({ status: "ok", vendors: await listVendors(env.DB, { withUse: !!body.withUse }) });
    }
    if (body.action === "saveVendor") {
      try {
        const r = await saveVendor(env.DB, body.vendor || {});
        const fsText = (v) => v ? { forBlanks: v.forBlanks, forDigitizing: v.forDigitizing, hidden: v.hidden, freeShipping: v.freeShipping, noFreeShipping: v.noFreeShipping, leadDays: v.leadDays } : null;
        audit({ orgId: null, orderId: null, action: r.before ? "vendor.updated" : "vendor.created",
          detail: { id: r.vendor.id, name: r.vendor.name, ...(r.before && r.before.name !== r.vendor.name ? { renamedFrom: r.before.name, recordsRenamed: r.renamed } : {}),
            from: fsText(r.before), to: fsText(r.vendor) } });
        return jsonResponse({ status: "ok", vendor: r.vendor, renamed: r.renamed, vendors: await listVendors(env.DB, { withUse: true }) });
      } catch (e) {
        if (!e || !e.userFacing) throw e;
        return jsonResponse({ status: "error", message: e.message }, 400);
      }
    }
    if (body.action === "deleteVendor") {
      try {
        const v = await deleteVendor(env.DB, body.id);
        audit({ orgId: null, orderId: null, action: "vendor.deleted", detail: { id: v.id, name: v.name } });
        return jsonResponse({ status: "ok", vendors: await listVendors(env.DB, { withUse: true }) });
      } catch (e) {
        if (!e || !e.userFacing) throw e;
        return jsonResponse({ status: "error", message: e.message }, 409);
      }
    }
    if (body.action === "recordRestockOrder") {
      try {
        const r = await recordRestockOrder(env.DB, { vendor: body.vendor, reference: body.reference, lines: body.lines, actor: adminActor(request) });
        audit({ orgId: null, orderId: null, action: "blank.restock_ordered", detail: { id: r.id, vendor: String(body.vendor || ""), reference: String(body.reference || ""),
          lines: r.lines.map(l => `${l.blankId} ${l.color} ${l.size} ×${l.qty}`) } });
        return jsonResponse({ status: "ok", id: r.id });
      } catch (e) {
        if (!e || !e.userFacing) throw e;
        return jsonResponse({ status: "error", message: e.message }, 400);
      }
    }
    if (body.action === "cancelRestockOrder") {
      const ok = await cancelRestockOrder(env.DB, body.id);
      if (!ok) return jsonResponse({ status: "error", message: "That restock order wasn't found (or is already cancelled)." }, 404);
      audit({ orgId: null, orderId: null, action: "blank.restock_cancelled", detail: { id: Number(body.id) } });
      return jsonResponse({ status: "ok" });
    }

    // Blanks → Find duplicate photos: take the ticked photos off a blank's colors (the files stay in storage).
    if (body.action === "removeBlankImages") {
      const blankId = Number(body.blankId);
      if (!blankId || !Array.isArray(body.removals)) return jsonResponse({ status: "error", message: "Pick a blank and add photos." }, 400);
      const r = await removeBlankColorImages(env.DB, blankId, body.removals.slice(0, 200));
      if (r.removed) audit({ orgId: null, orderId: null, action: "inventory.blank_images_removed", detail: { blankId, removed: r.removed, removals: body.removals.slice(0, 200) } });
      return jsonResponse({ status: "ok", ...r });
    }
    // Settings → Orphaned images: files in the image store nothing points to. The scan runs in steps the page drives
    // (one request does a bounded share and answers with a scanId to carry on with — orphanImages.js); delete takes
    // only files that scan listed, checked again against references the page has just had read again.
    if (body.action === "findOrphanImages" || body.action === "deleteOrphanImages") {
      const idOf = (v) => /^[0-9a-f]{8,64}$/.test(String(v || "")) ? String(v) : "";
      const scanId = idOf(body.scanId);
      try {
        if (body.action === "findOrphanImages") return jsonResponse({ status: "ok", ...(await scanOrphanImages(env, env.DB, { scanId, recheck: !!scanId && body.recheck === true, replaces: idOf(body.replaces) })) });
        const r = await deleteOrphanImages(env, env.DB, body.keys, { scanId });
        if (r.deleted.length) audit({ orgId: null, orderId: null, action: "images.orphans_deleted", detail: { count: r.deleted.length, keys: r.deleted.slice(0, 500) } });
        return jsonResponse({ status: "ok", ...r });
      } catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
    }

    // Blanks → Import from PDF, when the layout reader can't make sense of the PDF: its text, read by a
    // Workers AI model (functions/_lib/invoiceAi.js). Nothing is saved — the answer only pre-fills the preview.
    if (body.action === "readInvoiceWithAi") {
      const rl = await rateLimited(env, "invoice_ai", request, 20);
      if (rl.blocked) return rateLimitResponse(rl.retryAfter);
      try { return jsonResponse({ status: "ok", ...(await readInvoiceWithAi(env, body.text)) }); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
    }

    if (body.action === "getBlanks") {
      // stockOnly (the Orders page's blank breakdown): each blank's sizes and how many are on hand, nothing else —
      // not the reservations, price checks, product uses and low-stock scans the Blanks screen needs.
      if (body.stockOnly) return listAnswer_("blanks", "blanks", (blanks) => blanks.map(b => ({ id: b.id, sizes: (b.sizes || []).map(z => ({ size: z.size, quantity: z.quantity })) })));
      // The blanks themselves come from the list cache (only "unchanged" when the page's copy is current); the
      // rest depends on orders and the date, so it is worked out every time. These four run together.
      const got = cachedList_("blanks");
      const [reserved, needsPriceCheck, products, lowStock] = await Promise.all([
        // Pieces set aside per "<blankId>|<color>|<size>" — still on the shelf, promised to orders.
        getBlankReservations(env.DB).catch((e) => { console.error("getBlankReservations failed:", e); return {}; }),
        // Blanks for sale on visible products whose vendor prices haven't been checked in 30 days (migrations/0062).
        getBlanksNeedingPriceCheck(env.DB).then(list => list.map(b => b.id), () => []),
        // The products each blank is used by (a blank not in the map isn't linked to any).
        getBlankProductUses(env.DB).catch((e) => { console.error("getBlankProductUses failed:", e); return {}; }),
        // Sizes below their reorder point (migrations/0074).
        getBlankLowStock(env.DB).catch((e) => { console.error("getBlankLowStock failed:", e); return {}; }),
      ]);
      return listAnswer_("blanks", "blanks", blankCostsFor_, { reserved, needsPriceCheck, products, lowStock }, got);
    }

    // A blank's needle type must be one from Threads → Needle settings ("" / null = not set).
    if ((body.action === "createBlank" || body.action === "updateBlank") && body.needleTypeId != null && body.needleTypeId !== "") {
      if (!(await needleTypeExists(env.DB, body.needleTypeId))) {
        return jsonResponse({ status: "error", message: "That needle type no longer exists — pick another." }, 400);
      }
    }

    // Stands in for (migrations/0134): checked before anything is written.
    if ((body.action === "createBlank" || body.action === "updateBlank") && body.standsInForIds !== undefined) {
      const problem = await blankStandsInProblem_(env.DB, body.action === "updateBlank" ? Number(body.id) : 0, body.standsInForIds);
      if (problem) return jsonResponse({ status: "error", message: problem }, 400);
    }

    if (body.action === "createBlank") {
      const result = await createBlank(env.DB, body, Array.isArray(body.sizes) ? body.sizes : [], { actor: adminActor(request) });
      if (result.priceChanges.length) audit({ orgId: null, orderId: null, action: "inventory.vendor_prices_changed", detail: { blankId: result.id, changes: vendorPriceAudit_(result.priceChanges) } });
      return jsonResponse({ status: "ok", id: result.id, createdAt: result.createdAt });
    }

    // Import from PDF → Receive order: an invoice line's color / size the blank doesn't have yet is added to it
    // (nothing in stock, no cost) so the line can be received — instead of left out of the order.
    if (body.action === "addBlankSizes") {
      const id = Number(body.blankId);
      if (!id || !(await env.DB.prepare("SELECT id FROM blanks WHERE id=?").bind(id).first())) return jsonResponse({ status: "error", message: "That blank wasn't found." }, 404);
      const list = Array.isArray(body.sizes) ? body.sizes : [];
      if (!list.length || list.length > 100) return jsonResponse({ status: "error", message: "Send 1 to 100 sizes." }, 400);
      const added = await addBlankSizes(env.DB, id, list);
      if (added) audit({ orgId: null, orderId: null, action: "inventory.blank_sizes_added", detail: { blankId: id, sizes: list.slice(0, 100).map(x => ({ color: String(x && x.color || ""), size: String(x && x.size || "") })) } });
      return jsonResponse({ status: "ok", added });
    }

    if (body.action === "updateBlank") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a blank." }, 400);
      // The for-testing flag moves the blank between inventory groups (migrations/0060) — audited when it changes.
      const before = body.forTesting !== undefined ? await env.DB.prepare("SELECT forTesting FROM blanks WHERE id=?").bind(id).first().catch(() => null) : null;
      // Stock on hand and average cost are Full's (Count stock, Write off, Recompute): with Edit, a save that would
      // change them is refused (db.js writeBlankColors_ keepStock).
      let priceChanges;
      try { priceChanges = await updateBlank(env.DB, id, body, Array.isArray(body.sizes) ? body.sizes : null, { actor: adminActor(request), keepStock: !can_("inventory.blanks", "full") }); }
      catch (e) { if (e && e.code === "forbidden") return forbidden_(e.message); throw e; }
      if (before && !!Number(before.forTesting) !== !!body.forTesting) audit({ orgId: null, orderId: null, action: "inventory.blank_testing_changed", detail: { blankId: id, forTesting: !!body.forTesting } });
      if (priceChanges.length) audit({ orgId: null, orderId: null, action: "inventory.vendor_prices_changed", detail: { blankId: id, changes: vendorPriceAudit_(priceChanges) } });
      // Products priced on the old vendor prices — the form offers to open them.
      const repricing = priceChanges.length ? (await getProductPriceChanges(env.DB).catch(() => [])).filter(p => p.changes.some(c => c.blankId === id)) : [];
      // A new vendor price or MAP (migrations/0070): the products using this blank now below a target or its MAP.
      const belowTarget = await belowForBlanks_([id]);
      return jsonResponse({ status: "ok", priceChanges: priceChanges.length, repricing: repricing.map(p => ({ orgId: p.orgId, productId: p.productId, name: p.name })), belowTarget });
    }

    // Vendor prices (migrations/0062). "The prices are current": checked with the vendor, nothing changed.
    if (body.action === "markBlankPricesChecked") {
      const id = Number(body.id);
      const at = id ? await markBlankPricesChecked(env.DB, id) : "";
      if (!at) return jsonResponse({ status: "error", message: "That blank wasn't found." }, 404);
      audit({ orgId: null, orderId: null, action: "inventory.vendor_prices_checked", detail: { blankId: id } });
      return jsonResponse({ status: "ok", pricesCheckedAt: at });
    }

    // Archive / Unarchive (migrations/0104): a retired blank leaves the Blanks screen, product linking and vendor
    // matching; its stock, history and reports stay.
    if (body.action === "setBlankArchived") {
      const id = Number(body.id);
      const at = id ? await setBlankArchived(env.DB, id, !!body.archived) : null;
      if (at === null) return jsonResponse({ status: "error", message: "That blank wasn't found." }, 404);
      audit({ orgId: null, orderId: null, action: body.archived ? "inventory.blank_archived" : "inventory.blank_unarchived", detail: { blankId: id } });
      return withList_({ status: "ok", archivedAt: at }, "blanks", "blanks", blankCostsFor_);
    }

    // ---- Vendor blanks (2026-10): complete blanks + per-color prices from a vendor product file ----
    // The browser reads the vendor's file and sends the styles picked, as vendor products (cleanVendorProduct_).
    if (body.action === "previewVendorBlanks" || body.action === "applyVendorBlanks") {
      const products = Array.isArray(body.products) ? body.products.slice(0, 51) : [];
      if (!products.length || products.length > 50) return jsonResponse({ status: "error", message: "Send 1 to 50 styles at a time." }, 400);
      const aliases = body.aliases && typeof body.aliases === "object" ? body.aliases : {};
      if (body.action === "previewVendorBlanks") return jsonResponse({ status: "ok", plans: stripCosts_(await planVendorBlanks(env.DB, products, { blankIds: body.blankIds || {}, aliases }), "inventory.blanks", "vendorPlan") });
      const selections = Array.isArray(body.selections) ? body.selections.slice(0, 50) : [];
      // Image addresses land in an <img src> — the same allowlist as every catalog image.
      for (const sel of selections) for (const im of (Array.isArray(sel && sel.images) ? sel.images : [])) {
        const clean = cleanImageUrl(im && im.url);
        if (!clean) return jsonResponse({ status: "error", message: "One of the image addresses isn't allowed." }, 400);
        im.url = clean;
      }
      const note = String(body.source || "Vendor file").replace(/[^\w &+.,()'-]/g, "").slice(0, 60) || "Vendor file";
      // A product fetched through a vendor connection carries its connectionId; only a connection that exists counts.
      if (products.some(p => p && p.connectionId != null)) {
        const known = new Set((await listVendorConnections(env.DB)).map(c => Number(c.id)));
        for (const p of products) if (p && p.connectionId != null && !known.has(Number(p.connectionId))) delete p.connectionId;
      }
      const results = await applyVendorBlanks(env.DB, products, selections, { actor: adminActor(request), note, aliases });
      for (const r of results) audit({ orgId: null, orderId: null, action: r.created ? "inventory.blank_created_from_vendor" : "inventory.blank_updated_from_vendor",
        detail: { ...r, source: note } });
      // Prices / new blanks just changed: the products using them that are now below a pricing target.
      const belowTarget = await belowForBlanks_(results.map(r => r.blankId));
      return withList_({ status: "ok", results, belowTarget }, "blanks", "blanks", blankCostsFor_);
    }

    // ---- Vendor connections through PromoStandards (migrations/0065) ----
    // The directory and the connection settings are the admin's; reading connections and fetching prices,
    // a manager's. Credentials are encrypted before they're stored and never sent back.
    if (body.action === "vendorDirectorySearch") {
      const q = String(body.q || "").trim();
      if (q.length < 2) return jsonResponse({ status: "error", message: "Type at least 2 letters." }, 400);
      try { return jsonResponse({ status: "ok", companies: await searchPsCompanies(q) }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The PromoStandards directory couldn't be reached." }, 502); }
    }
    if (body.action === "vendorDirectoryEndpoints") {
      const code = String(body.code || "").trim();
      if (!code) return jsonResponse({ status: "error", message: "Which company?" }, 400);
      try { return jsonResponse({ status: "ok", endpoints: await getPsEndpoints(code), labels: PS_OVERRIDES[code] || null, credentialsReady: vendorCredentialsReady(env) }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The PromoStandards directory couldn't be reached." }, 502); }
    }
    if (body.action === "listVendorConnections") {
      return jsonResponse({ status: "ok", connections: await listVendorConnections(env.DB), credentialsReady: vendorCredentialsReady(env), labels: PS_OVERRIDES });
    }
    if (body.action === "saveVendorConnection") {
      const okUrl = (u) => !u || (/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(:\d{2,5})?\/[^\s"'<>`]*$/i.test(String(u)) && String(u).length <= 300);
      const ep = body.endpoints && typeof body.endpoints === "object" ? body.endpoints : {};
      // Product Data and Pricing are required; Media, Inventory, Purchase Order and Order Shipment Notification optional
      // (the last three are what ordering from Blanks to order uses — migrations/0072).
      const EP_KEYS = ["product", "ppc", "media", "inv", "po", "osn"];
      const vers = ep.versions && typeof ep.versions === "object" ? ep.versions : null;
      const endpoints = { environment: ep.environment === "test" ? "test" : "production", versions: {} };
      for (const k of EP_KEYS) { endpoints[k] = String(ep[k] || ""); if (vers) endpoints.versions[k] = String(vers[k] || "").slice(0, 20); }
      if (!EP_KEYS.every(k => okUrl(endpoints[k])) || !endpoints.product || !endpoints.ppc) return jsonResponse({ status: "error", message: "Product Data and Pricing need https:// service addresses (and any other service, an https:// address)." }, 400);
      const name = String(body.name || "").trim(), code = String(body.companyCode || "").trim();
      if (!name || (!body.id && !code)) return jsonResponse({ status: "error", message: "Enter the name and the company." }, 400);
      const ov = body.overrides && typeof body.overrides === "object" ? body.overrides : {};
      const overrides = { productIdFormat: String(ov.productIdFormat || "").slice(0, 60), fobId: String(ov.fobId || "").slice(0, 40) };
      let credentialsEnc;
      if (body.clearCredentials) credentialsEnc = "";
      else if (body.credentials && (body.credentials.id || body.credentials.password)) {
        if (!vendorCredentialsReady(env)) return jsonResponse({ status: "error", message: "Set the VENDOR_CREDENTIALS_KEY variable (a long random string) in Cloudflare first — the vendor login is stored encrypted with it." }, 400);
        credentialsEnc = await encryptVendorCredentials(env, { id: String(body.credentials.id || "").slice(0, 200), password: String(body.credentials.password || "").slice(0, 500) });
      }
      const existingRow = body.id ? await getVendorConnectionRow(env.DB, body.id) : null;
      if (body.id && !existingRow) return jsonResponse({ status: "error", message: "That connection wasn't found." }, 404);
      // A saved login is only ever sent to the servers it was saved for: a service address on any other
      // server needs the login typed again, so whoever may edit this can't send it somewhere of their own.
      if (existingRow && credentialsEnc === undefined && existingRow.credentialsEnc) {
        const origin = (u) => { try { return new URL(u).origin.toLowerCase(); } catch (e) { return ""; } };
        let was = {};
        try { was = JSON.parse(existingRow.endpointsJson || "{}") || {}; } catch (e) { was = {}; }
        const known = new Set(EP_KEYS.map(k => origin(was[k])).filter(Boolean));
        if (EP_KEYS.some(k => endpoints[k] && !known.has(origin(endpoints[k])))) {
          return jsonResponse({ status: "error", message: "A service address now points to a different server: enter the vendor login again to save it." }, 400);
        }
      }
      const id = await saveVendorConnection(env.DB, { id: body.id ? Number(body.id) : null, companyCode: code, name, endpoints, overrides, credentialsEnc });
      audit({ orgId: null, orderId: null, action: body.id ? "vendor.connection_updated" : "vendor.connection_created",
        detail: { id, companyCode: code || undefined, name, endpoints, overrides, credentials: credentialsEnc === undefined ? "unchanged" : (credentialsEnc ? "set" : "cleared") } });
      return jsonResponse({ status: "ok", id, connections: await listVendorConnections(env.DB) });
    }
    if (body.action === "deleteVendorConnection") {
      const row = await getVendorConnectionRow(env.DB, body.id);
      if (!row) return jsonResponse({ status: "error", message: "That connection wasn't found." }, 404);
      await deleteVendorConnection(env.DB, row.id);
      audit({ orgId: null, orderId: null, action: "vendor.connection_deleted", detail: { id: row.id, name: row.name } });
      return jsonResponse({ status: "ok", connections: await listVendorConnections(env.DB) });
    }
    if (body.action === "linkVendorConnectionBlanks") {
      const row = await getVendorConnectionRow(env.DB, body.id);
      if (!row) return jsonResponse({ status: "error", message: "That connection wasn't found." }, 404);
      const n = await linkBlanksToVendorConnection(env.DB, row.id, Array.isArray(body.blankIds) ? body.blankIds : []);
      audit({ orgId: null, orderId: null, action: "vendor.blanks_linked", detail: { id: row.id, count: n } });
      return jsonResponse({ status: "ok", linked: n, connections: await listVendorConnections(env.DB) });
    }
    // A connection's log of vendor calls (vendorLog.js): newest first, then one call's full request + response.
    if (body.action === "listVendorApiLog") {
      if (!body.connectionId) return jsonResponse({ status: "error", message: "Which connection?" }, 400);
      return jsonResponse({ status: "ok", ...(await listVendorApiLog(env.DB, { connectionId: body.connectionId, beforeId: body.beforeId, errorsOnly: !!body.errorsOnly, action: String(body.logAction || ""), limit: body.limit })) });
    }
    if (body.action === "getVendorApiLogEntry") {
      const entry = await getVendorApiLogEntry(env, body.id);
      if (!entry) return jsonResponse({ status: "error", message: "That log entry is gone (logs are kept 30 days)." }, 404);
      return jsonResponse({ status: "ok", entry });
    }
    // Test connection / fetch products: the stored login is decrypted here, used for the calls, and dropped.
    if (body.action === "testVendorConnection" || body.action === "fetchVendorProducts") {
      const rl = await rateLimited(env, "vendor_api", request, 30);
      if (rl.blocked) return rateLimitResponse(rl.retryAfter);
      const row = await getVendorConnectionRow(env.DB, body.connectionId || body.id);
      if (!row) return jsonResponse({ status: "error", message: "That connection wasn't found." }, 404);
      let credentials;
      try { credentials = await decryptVendorCredentials(env, row.credentialsEnc); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
      if (!credentials) return jsonResponse({ status: "error", message: "This connection has no login yet — add it under Vendor integrations." }, 400);
      const conn = { id: row.id, name: row.name, companyCode: row.companyCode, endpoints: JSON.parse(row.endpointsJson || "{}"), overrides: JSON.parse(row.overridesJson || "{}"), credentials,
        fetch: vendorLogFetch(env, Number(row.id), { context: body.action, actor: adminActor(request), defer: (p) => context.waitUntil(p) }) };
      if (body.action === "testVendorConnection") {
        const style = String(body.style || "").trim().slice(0, 60);
        if (!style) return jsonResponse({ status: "error", message: "Which style should the test look up?" }, 400);
        try {
          const p = await fetchVendorProduct(conn, style, { brand: String(body.brand || "") });
          await setVendorConnectionStatus(env.DB, row.id, { ok: true, tested: true });
          audit({ orgId: null, orderId: null, action: "vendor.connection_tested", detail: { id: row.id, style, ok: true } });
          return jsonResponse({ status: "ok", product: p });
        } catch (e) {
          await setVendorConnectionStatus(env.DB, row.id, { ok: false, error: e.message, tested: true });
          return jsonResponse({ status: "error", message: e.message || "The test failed." }, 502);
        }
      }
      const styles = (Array.isArray(body.styles) ? body.styles : []).slice(0, 6).map(x => ({ style: String((x && x.style) || (typeof x === "string" ? x : "")).trim().slice(0, 60), brand: String((x && x.brand) || "").slice(0, 100) })).filter(x => x.style);
      if (!styles.length) return jsonResponse({ status: "error", message: "Send 1 to 6 styles at a time." }, 400);
      const products = [], errors = [];
      for (const x of styles) {
        // Each product says which connection it came from, so creating / updating a blank from it links the blank
        // to that connection (applyVendorBlanks) — what Order from <supplier> and Refresh from vendor go by.
        try { products.push({ ...(await fetchVendorProduct(conn, x.style, { brand: x.brand, media: body.media !== false })), connectionId: row.id }); }
        catch (e) { errors.push({ style: x.style, message: e.message || "That didn't go through." }); }
      }
      await setVendorConnectionStatus(env.DB, row.id, { ok: products.length > 0 || !errors.length, error: errors.length && !products.length ? errors[0].message : "", refreshed: products.length > 0 });
      return jsonResponse({ status: "ok", products: stripCosts_(products, "inventory.blanks", "vendorProducts"), errors });
    }

    // ---- Publish per shop (migrations/0076): what's unpublished, and a signed link to preview a shop's draft ----
    // { orgs: [ids] } asks for those shops only (the shop bar: the one it shows); none = every shop (Manage catalog).
    if (body.action === "getPublishState") return jsonResponse({ status: "ok", publishState: await getPublishState(env.DB, Array.isArray(body.orgs) ? body.orgs.slice(0, 1000).map(String) : null) });
    if (body.action === "getPreviewLink") {
      const org = await getOrgById(env.DB, String(body.org || ""));
      if (!org) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      const token = await signPreviewToken(env, org.orgId);
      if (!token) return jsonResponse({ status: "error", message: "Set the SIGNING_SECRET variable first — the preview link is signed with it." }, 400);
      if (noDomainYet()) return jsonResponse({ status: "ok", url: `https://${new URL(request.url).host}/?shop=${encodeURIComponent(org.orgId)}&preview=${encodeURIComponent(token)}`, expiresInMinutes: 60 });
      const root = rootDomain(env);   // the install's root domain (ROOT_DOMAIN), where every shop's address lives
      return jsonResponse({ status: "ok", url: `https://${org.subdomain}.${root}/?preview=${encodeURIComponent(token)}`, expiresInMinutes: 60 });
    }

    // ---- New shop setup wizard: where each shop's setup is, and building a product from a blank in one go ----
    if (body.action === "listShopWizards") return jsonResponse({ status: "ok", wizards: await listShopWizards(env.DB) });
    if (body.action === "getShopWizard" || body.action === "saveShopWizard" || body.action === "deleteShopWizard") {
      const org = await getOrgById(env.DB, String(body.org || ""));
      if (!org) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      if (body.action === "getShopWizard") return jsonResponse({ status: "ok", state: await getShopWizard(env.DB, org.orgId) });
      if (body.action === "deleteShopWizard") { await deleteShopWizard(env.DB, org.orgId); return jsonResponse({ status: "ok" }); }
      try { return jsonResponse({ status: "ok", state: await saveShopWizard(env.DB, org.orgId, body.state) }); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
    }
    // One product made from one blank, with its colors, sizes, prices, decoration and designs, and every color × size
    // linked to the blank — what the product form needs several screens and a call per link to do. Always saved
    // hidden (Go live / Publish shows it). The same checks as Create / Save product; a new product never takes the id
    // of one that exists. The prices are the wizard's; MAP is checked once the links exist, and a product below MAP
    // stays saved (hidden) with the problems returned so the wizard can say what to raise.
    if (body.action === "buildProductFromBlank") {
      const org = await getOrgById(env.DB, String(body.org || ""));
      if (!org) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      const blank = (await getAllBlanks(env.DB)).find(b => b.id === Number(body.blankId));
      if (!blank) return jsonResponse({ status: "error", message: "That blank wasn't found." }, 404);
      const list = (v) => Array.isArray(v) ? [...new Set(v.map(x => String(x == null ? "" : x).trim()).filter(Boolean))] : [];
      const colors = list(body.colors), sizes = list(body.sizes);
      if (!sizes.length) return jsonResponse({ status: "error", message: "Pick at least one size." }, 400);
      const all = await getProductsByOrg(env.DB, org.orgId, false);
      const before = body.productId ? all.find(p => p.productId === String(body.productId)) || null : null;
      if (body.productId && !before) return jsonResponse({ status: "error", message: "That product wasn't found." }, 404);
      const name = String(body.name || before && before.name || blank.name || "").trim().slice(0, 120);
      if (!name) return jsonResponse({ status: "error", message: "Give the product a name." }, 400);
      let productId = before ? before.productId : "";
      if (!productId) {
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "product";
        const used = new Set(all.map(p => p.productId));
        productId = base; for (let n = 2; used.has(productId); n++) productId = base + "-" + n;
      }
      // Any switched-on decoration type (embroidery, dtf, screenprint, vinyl, dtg, sublimation), or "both" = embroidery and
      // DTF when both are on. A type that is switched off is refused; something not a type at all is embroidery, as before.
      const decoration = [...DECORATION_KEYS, "both"].includes(body.decoration) ? body.decoration : "embroidery";
      { const why = await decorationKeyProblem_(decoration, { both: true, keep: before && before.decorationType ? before.decorationType : "" }); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      const p = {
        org: org.orgId, productId, name, sub: String(body.sub == null ? (before ? before.sub : "") : body.sub).slice(0, 300),
        type: String(body.type || (before && before.type) || blank.productType || ""),
        // The product's own weight is an optional override of its blank's (migrations/0077); kept unless sent.
        weightOz: body.weightOz !== undefined ? (body.weightOz === "" || body.weightOz == null || !(Number(body.weightOz) > 0) ? null : Math.min(1000, Number(body.weightOz)))
          : before ? before.weightOz : null,
        personalizationPrice: body.personalizationPrice === "" || body.personalizationPrice == null ? null : Number(body.personalizationPrice),
        personalizationOptions: before ? before.personalizationOptions || [] : [],
        pricingMode: body.pricingMode === "flat" ? "flat" : "sized",
        flatPrice: body.pricingMode === "flat" ? Number(body.flatPrice) : null,
        sizePricing: body.pricingMode === "flat" ? {} : Object.fromEntries(Object.entries(body.sizePricing || {}).filter(([k]) => sizes.includes(k)).map(([k, v]) => [k, Number(v)])),
        images: Array.isArray(body.images) ? body.images : (before ? before.images : []),
        features: before ? before.features || [] : (blank.features || []),
        // Shown while the shop isn't open yet (it says "Coming soon" to shoppers, and Preview needs them); in an open shop a
        // new product starts hidden and Go live / the Products page shows it.
        visible: !org.ready ? true : before ? !!before.visible : false,
        sortOrder: before ? before.sortOrder : (all.reduce((m, x) => Math.max(m, Number(x.sortOrder) || 0), 0) + 10),
        taxable: before ? before.taxable !== false : true,
        configurable: true,
        garmentColors: colors,
        locations: Array.isArray(body.locations) ? body.locations : [],
        fixedTransfers: Array.isArray(body.fixedTransfers) ? body.fixedTransfers : [],
        // The picture of its embroidery on the shop page (an embroidery graphic at a decoration location, migrations/0069).
        mockupGraphics: Array.isArray(body.mockupGraphics) ? body.mockupGraphics : (before ? before.mockupGraphics || [] : []),
        colorGroups: Array.isArray(body.colorGroups) ? body.colorGroups : [],
        // Embroidery and DTF are worked out from the design and transfers as always; the other types are the product's own.
        noDesignNeeded: decoration !== "embroidery" && decoration !== "both",
        decorationType: ["screenprint", "vinyl", "dtg", "sublimation"].includes(decoration) ? decoration : "",
      };
      if (p.pricingMode === "flat" && !sizes.includes("OSFA")) sizes.splice(0, sizes.length, "OSFA");
      { const why = checkProductPrice_(p, before); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkCategory_(p, before ? before.type : null); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = cleanLocationPrices_(p); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkPersonalization_(p); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = colorGroupsProblem_(p, before); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkFixedTransfers_(p); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      { const why = await checkMockupGraphics_(p); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      if (!PRODUCT_ID_RE.test(productId)) return jsonResponse({ status: "error", message: "That name doesn't make a usable product ID — add some letters or numbers." }, 400);
      const imgCheck = validateProductImages(p.images);
      if (imgCheck.error) return jsonResponse({ status: "error", message: imgCheck.error }, 400);
      p.images = imgCheck.images;
      if (before) await updateProduct(env.DB, org.orgId, p); else await createProduct(env.DB, org.orgId, p);
      const links = await setProductLinksFromBlank(env.DB, org.orgId, productId, blank, colors, sizes);
      if (Array.isArray(body.designs)) {
        try { await setProductDesigns(env.DB, org.orgId, productId, body.designs); }
        catch (e) { return jsonResponse({ status: "error", message: e.message, productId }, 400); }
      }
      const afterProduct = await productOf_(org.orgId, productId);
      audit({ orgId: org.orgId, orderId: null, action: before ? "product.updated" : "product.created",
        detail: { productId, changes: diff_(before, afterProduct, PRODUCT_AUDIT_FIELDS) } });
      audit({ orgId: org.orgId, orderId: null, action: "product.built_from_blank",
        detail: { productId, blankId: blank.id, colors: colors.length, sizes, linked: links.linked, missing: links.missing, decoration } });
      const pricing = (await analyzePricing(env.DB, { orgId: org.orgId, productId }).catch(() => ({ products: [] }))).products[0] || null;
      return jsonResponse({ status: "ok", productId, created: !before, linked: links.linked, missing: links.missing,
        belowMap: !!(pricing && pricing.belowMap), mapProblems: pricing && pricing.belowMap ? pricing.mapProblems : [], pricing });
    }

    if (body.action === "setOrgReady") {
      const before = await getOrgById(env.DB, String(body.orgId || ""));
      if (!before) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
      const ready = !!body.ready;
      if (ready && !before.ready && noDomainYet()) return noDomainResponse();
      if (!!before.ready !== ready) {
        await setOrgReady(env.DB, before.orgId, ready);
        audit({ orgId: before.orgId, orderId: null, action: "org.updated", detail: { changes: { ready: { from: !!before.ready, to: ready } } } });
        // Shoppers see it now (db.js setOrgReady changes the published copy too): the cached catalog is refreshed.
        try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      }
      return jsonResponse({ status: "ok", ready });
    }

    // ---- Brand rules: restricted brands and the supplier's logo approvals (migrations/0075) ----
    if (body.action === "getBrandRules") return jsonResponse({ status: "ok", rules: await getBrandRules(env.DB), defaults: DEFAULT_BRAND_RULES });
    if (body.action === "updateBrandRules") {
      let rules;
      try { rules = await setBrandRules(env.DB, body.rules); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      audit({ orgId: null, orderId: null, action: "settings.brand_rules_set", detail: { largeQty: rules.largeQty, brands: rules.brands.map(b => b.brand + (b.largeQty ? " " + b.largeQty : "")), concerns: rules.concerns } });
      return jsonResponse({ status: "ok", rules });
    }
    if (body.action === "listBrandApprovals") {
      return jsonResponse({ status: "ok", approvals: await listBrandApprovals(env.DB, { orgId: body.org || null, productId: body.productId || null }) });
    }
    if (body.action === "addBrandApproval") {
      const org = String(body.org || ""), brand = String(body.brand || "").trim();
      const productIds = (Array.isArray(body.productIds) ? body.productIds : []).map(x => String(x || "")).filter(Boolean).slice(0, 200);
      const key = String(body.fileKey || "");
      const approvedOn = String(body.approvedOn || "");
      const maxQty = body.maxQty === "" || body.maxQty == null ? null : Number(body.maxQty);
      if (!org || !productIds.length) return jsonResponse({ status: "error", message: "Which products does the approval cover?" }, 400);
      if (!brandRuleFor_(await getBrandRules(env.DB), brand)) return jsonResponse({ status: "error", message: "That brand isn't on the brand rules list." }, 400);
      if (!isRealDay(approvedOn) || approvedOn > await latestToday_()) return jsonResponse({ status: "error", message: "Enter the date the supplier approved it (not in the future)." }, 400);
      if (maxQty !== null && !(Number.isInteger(maxQty) && maxQty > 0 && maxQty <= 1000000)) return jsonResponse({ status: "error", message: "The approved quantity must be a whole number, or blank for any amount." }, 400);
      // The supplier's reply is required: a file already uploaded to the private receipts bucket (receipt.js).
      if (!/^receipts\/\d{4}\/[a-z0-9]{32}\.(jpg|png|webp|pdf)$/.test(key)) return jsonResponse({ status: "error", message: "Attach the supplier's approval (a PDF of the email, or a picture of it)." }, 400);
      if (env.RECEIPTS && typeof env.RECEIPTS.head === "function" && !(await env.RECEIPTS.head(key))) return jsonResponse({ status: "error", message: "The approval file wasn't found — attach it again." }, 400);
      const known = new Set((await getProductsByOrg(env.DB, org, false)).map(p => p.productId));
      const unknown = productIds.filter(p => !known.has(p));
      if (unknown.length) return jsonResponse({ status: "error", message: "These products weren't found: " + unknown.join(", ") }, 400);
      const ids = await addBrandApproval(env.DB, { orgId: org, productIds, brand, approvedOn, maxQty, note: String(body.note || "").trim(), fileKey: key, fileName: String(body.fileName || ""), createdBy: adminActor(request) });
      audit({ orgId: org, orderId: null, action: "brand.approval_added", detail: { ids, brand, productIds, approvedOn, maxQty, file: key } });
      return jsonResponse({ status: "ok", ids, approvals: await listBrandApprovals(env.DB, { orgId: org }) });
    }
    if (body.action === "revokeBrandApproval") {
      const a = await getBrandApproval(env.DB, body.id);
      if (!a) return jsonResponse({ status: "error", message: "That approval wasn't found." }, 404);
      const note = String(body.note || "").trim();
      if (note.length < 3) return jsonResponse({ status: "error", message: "Say why it's being revoked." }, 400);
      if (!(await revokeBrandApproval(env.DB, a.id, note))) return jsonResponse({ status: "error", message: "It's already revoked." }, 409);
      audit({ orgId: a.orgId, orderId: null, action: "brand.approval_revoked", detail: { id: a.id, brand: a.brand, productId: a.productId, note } });
      return jsonResponse({ status: "ok", approvals: await listBrandApprovals(env.DB, { orgId: a.orgId }) });
    }

    // ---- Ordering blanks from a supplier (migrations/0072, PromoStandards Purchase Order) ----
    // Admin only (ADMIN_ONLY_ACTIONS): it spends the shop's money. Everything about parts, prices and stock is
    // worked out here (planSupplierOrder), never taken from the browser.
    if (body.action === "listSupplierOrders") {
      const all = await listVendorConnections(env.DB);
      // Every connection's company (a blank links to one connection; any connection of the same company that can
      // take orders — production or the supplier's test service — can order it).
      const companies = Object.fromEntries(all.map(c => [c.id, c.companyCode]));
      const conns = all.filter(c => c.endpoints && c.endpoints.po)
        .map(c => ({ id: c.id, name: c.name, companyCode: c.companyCode, environment: c.endpoints.environment === "test" ? "test" : "production", hasCredentials: c.hasCredentials,
          stock: !!c.endpoints.inv, shipments: !!c.endpoints.osn, shipMethods: supplierShipMethods(c.companyCode) }));
      return jsonResponse({ status: "ok", orders: supplierOrderCostsFor_(await listSupplierOrders(env.DB, { limit: Number(body.limit) || 30 })), connections: conns, companies });
    }
    // What an order's lines cover as things stand now (an order line may have been edited since it was put together), kept
    // on it: the order lines it is for, and what it buys beyond them.
    const linesCovered_ = async (lines, itemIds, besides = 0) => {
      const rows = (await getBlanksToOrder(env.DB, { includeUnpaid: true, besides })).suppliers.flatMap(s => s.rows), waiting = new Set(rows.flatMap(r => r.items || []));
      const c = supplierOrderCovers(rows, lines, new Set(itemIds));
      return { itemIds: c.itemIds, short: c.short, gone: [...new Set(itemIds.map(Number))].filter(id => !waiting.has(id)), lines: lines.map(l => ({ ...l, restockQty: c.spareOf(l) })) };
    };
    // The list it was made from is out of date (somebody else ordered these blanks, a phone left open): buying them again
    // would be a second real order, so nothing is sent. null when there is nothing of the kind.
    const staleList_ = async (gone) => {
      const names = gone.length ? await blanksNoLongerNeeded(env.DB, gone) : [];
      return !names.length ? null : jsonResponse({ status: "error", code: "stale", message: `Nothing was ordered: this list is out of date. ${names.length === 1 ? "An order on it doesn't" : "Orders on it don't"} need these blanks any more: ${names.slice(0, 5).join("; ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}. Load Blanks to order again and order what is still on it.` }, 409);
    };
    const supplierOrderPlaced_ = async (order) => {
      const c = await linesCovered_(order.lines, order.itemIds, order.id);
      await setSupplierOrderLines(env.DB, order.id, c.lines);
      return markItemsBlankOrdered(env.DB, c.itemIds, { vendor: order.vendor, vendorOrderId: order.poNumber });
    };
    // An order that got no clear answer turned out to have gone through (staff looked on the supplier's site).
    if (body.action === "confirmSupplierOrder") {
      const o = await getSupplierOrder(env.DB, body.id);
      if (!o) return jsonResponse({ status: "error", message: "That supplier order wasn't found." }, 404);
      if (o.status !== "unknown" || o.cancelledAt || !(await claimSupplierOrderRetry(env.DB, o.id)))
        return jsonResponse({ status: "error", message: `Order ${o.poNumber} is ${o.cancelledAt ? "cancelled" : o.status}; only one that got no clear answer needs this.` }, 409);
      await setSupplierOrderResult(env.DB, o.id, { status: "placed", transactionId: o.transactionId });
      const marked = await supplierOrderPlaced_(o);
      audit({ orgId: null, orderId: null, action: "supplier_order.placed", detail: { id: o.id, poNumber: o.poNumber, vendor: o.vendor, confirmedByHand: true, linesMarked: marked.length } });
      return jsonResponse({ status: "ok", order: await getSupplierOrder(env.DB, o.id), marked: marked.length });
    }
    if (body.action === "previewSupplierOrder" || body.action === "placeSupplierOrder") {
      const rl = await rateLimited(env, "vendor_api", request, 30);
      if (rl.blocked) return rateLimitResponse(rl.retryAfter);
      const retry = body.action === "placeSupplierOrder" && body.retryId ? await getSupplierOrder(env.DB, body.retryId) : null;
      if (body.retryId && body.action === "placeSupplierOrder" && !retry) return jsonResponse({ status: "error", message: "That supplier order wasn't found." }, 404);
      const c = await supplierConnection(env, retry ? retry.connectionId : (body.connectionId || body.id), { context: body.action, actor: adminActor(request), defer: (p) => context.waitUntil(p) });
      if (c.error) return jsonResponse({ status: "error", message: c.error }, c.code);
      const conn = c.conn;
      if (!conn.endpoints.po) return jsonResponse({ status: "error", message: `${conn.name} has no Purchase Order service set up — add it under Settings → Vendor integrations (the supplier has to turn ordering on for your account first).` }, 400);
      const { shipTo, missing } = await supplierShipTo(env);
      const methods = supplierShipMethods(conn.companyCode);

      if (body.action === "previewSupplierOrder") {
        const plan = await planSupplierOrder(env, conn, body.lines);
        if (plan.error) return jsonResponse({ status: "error", message: plan.error }, 400);
        const brandCheck = await supplierOrderApprovalCheck(env, plan.lines, Array.isArray(body.itemIds) ? body.itemIds : []);
        return jsonResponse({ status: "ok", ...plan, brandCheck, shipTo, shipToMissing: missing, shipMethods: methods, environment: conn.environment, connection: { id: conn.id, name: conn.name },
          orderHelp: (PS_OVERRIDES[conn.companyCode] && PS_OVERRIDES[conn.companyCode].orderHelp) || "",
          poNumber: await nextSupplierPoNumber(env.DB, await supplierPoPrefix_(env.DB, conn)) });
      }

      // ---- placeSupplierOrder ----
      if (missing.length) return jsonResponse({ status: "error", message: `Fill in the shop's ship-from address first (Global settings → Ship-from address): ${missing.join(", ")}.` }, 400);
      let order, sendLines, brandCheck = null, overrideReason = "", short = 0;
      if (retry) {
        // Sending again an order the supplier refused or never answered: the same lines and PO number (a supplier
        // ignores a PO number it has already received), claimed so two retries can't both send.
        if (!["unknown", "failed"].includes(retry.status)) return jsonResponse({ status: "error", message: `That order is ${retry.status}; only one that failed or got no answer can be sent again.` }, 409);
        const old = await staleList_((await linesCovered_(retry.lines, retry.itemIds, retry.id)).gone);
        if (old) return old;
        if (!(await claimSupplierOrderRetry(env.DB, retry.id))) return jsonResponse({ status: "error", message: "That order is already being sent." }, 409);
        order = retry;
        sendLines = retry.lines;
      } else {
        const method = methods.find(m => m.carrier === body.carrier && m.service === body.service) || (!body.carrier && !body.service ? methods[0] : null);
        if (!method) return jsonResponse({ status: "error", message: "Pick a ship method." }, 400);
        const poNumber = body.poNumber ? String(body.poNumber).trim() : await nextSupplierPoNumber(env.DB, await supplierPoPrefix_(env.DB, conn));
        if (!/^[A-Za-z0-9-]{1,28}$/.test(poNumber)) return jsonResponse({ status: "error", message: "A PO number is 1–28 letters, digits or dashes." }, 400);
        const plan = await planSupplierOrder(env, conn, body.lines);
        if (plan.error) return jsonResponse({ status: "error", message: plan.error }, 400);
        if (plan.problems) return jsonResponse({ status: "error", code: "problems", message: "Some lines can't be ordered — see each line.", ...plan }, 409);
        // Restricted brands (migrations/0075): a large quantity needs the supplier's logo approval on file for each product,
        // unless an admin overrides it with a reason (audited).
        brandCheck = await supplierOrderApprovalCheck(env, plan.lines, Array.isArray(body.itemIds) ? body.itemIds : []);
        overrideReason = body.overrideApproval && typeof body.overrideApproval === "object" ? String(body.overrideApproval.reason || "").trim().slice(0, 300) : "";
        if (brandCheck.needsApproval.length && overrideReason.length < 5)
          return jsonResponse({ status: "error", code: "needsApproval", message: "The supplier's logo approval isn't on file for " +
            brandCheck.needsApproval.map(n => `${n.brand} ${n.style} ×${n.pieces} (${n.missing.map(m => m.name).join(", ")})`).join("; ") +
            ". Add the approval on the product, or override with a reason.", brandCheck }, 409);
        // The order lines it's for: only lines that are still waiting on exactly these blanks (Blanks to order's
        // rows, unpaid ones included since they can be bought on purpose) — whatever ids the browser sent — and only as
        // many as the quantity ordered is enough for: the others stay on Blanks to order.
        const want = new Set((Array.isArray(body.itemIds) ? body.itemIds : []).slice(0, 5000).map(Number).filter(Boolean));
        // restockQty: what a line buys beyond the order lines it's for (a reorder point / "get me to free shipping") —
        // counted as on its way so the restock isn't suggested again (restockOnOrder_ in db.js).
        const since = new Date().toISOString(), covers = await linesCovered_(plan.lines, [...want]), itemIds = covers.itemIds;
        const old = await staleList_(covers.gone);
        if (old) return old;
        short = covers.short;
        sendLines = covers.lines.map(l => ({ blankId: l.blankId, blank: l.blank, color: l.color, size: l.size, style: l.style, productId: l.productId, partId: l.partId, qty: l.qty, unitCents: l.unitCents, restockQty: l.restockQty }));
        const id = await insertSupplierOrder(env.DB, { connectionId: conn.id, vendor: await ensureVendor(env.DB, conn.name, { forBlanks: true }), environment: conn.environment, poNumber, carrier: method.carrier, service: method.service,
          shipTo, totalCents: plan.totalCents, lines: sendLines, itemIds, createdBy: adminActor(request) });
        if (!id) return jsonResponse({ status: "error", message: `PO number ${poNumber} has already been used — each order needs its own.` }, 409);
        const also = await dropIfAlsoSending(env.DB, id, [...want], since);
        if (also) return jsonResponse({ status: "error", code: "stale", message: `Nothing was ordered: somebody else is ordering blanks for the same orders right now (${also}). Load Blanks to order again in a minute and order what is still on it.` }, 409);
        order = await getSupplierOrder(env.DB, id);
      }
      let result;
      try {
        // On a supplier's test service, say so on the order itself — a supplier's "test" address may still process it.
        const r = await psSendPO(conn, { poNumber: order.poNumber, orderDate: new Date().toISOString(), carrier: order.carrier, service: order.service, shipTo: order.shipTo,
          comments: order.environment === "test" ? "TEST ORDER — DO NOT PROCESS OR SHIP" : "",
          lines: sendLines.map(l => ({ partId: l.partId, qty: l.qty, unitCents: l.unitCents, description: [l.style, l.color, l.size].filter(Boolean).join(" ") })) });
        result = { status: "placed", transactionId: r.transactionId };
      } catch (e) {
        // "Refused" only when the supplier said no, or nothing was sent. Anything else (no connection, a time-out, a 502, half
        // an answer): it may have the order, so it must not look safe to order again.
        const certain = !!(e && (e.refused || e.notSent));
        result = { status: certain ? "failed" : "unknown", error: (e && e.message) || "The supplier refused the order." };
        // Sent again and turned down: that says nothing about the first time (it may be why).
        if (retry && retry.status === "unknown") result.status = "unknown";
      }
      await setSupplierOrderResult(env.DB, order.id, result);
      let marked = [];
      if (result.status === "placed") marked = await supplierOrderPlaced_(order);
      if (brandCheck && brandCheck.needsApproval.length && overrideReason)
        audit({ orgId: null, orderId: null, action: "supplier_order.approval_overridden",
          detail: { id: order.id, poNumber: order.poNumber, reason: overrideReason, styles: brandCheck.needsApproval.map(n => ({ brand: n.brand, style: n.style, pieces: n.pieces, products: n.missing.map(m => m.productId) })) } });
      audit({ orgId: null, orderId: null, action: result.status === "placed" ? "supplier_order.placed" : "supplier_order.failed",
        detail: { id: order.id, poNumber: order.poNumber, vendor: conn.name, environment: conn.environment, status: result.status, total: order.total, error: result.error || undefined, retry: !!retry,
          lines: sendLines.map(l => `${l.style} ${l.color} ${l.size} ×${l.qty}`), linesMarked: marked.length } });
      const saved = await getSupplierOrder(env.DB, order.id);
      if (result.status !== "placed") return jsonResponse({ status: "error", code: result.status, message: result.status === "unknown"
        ? `${conn.name} didn't give a clear answer, so it isn't known whether order ${order.poNumber} went through.${result.error ? ` (${result.error})` : ""} Check your orders on the supplier's site before sending it again (sending again uses the same PO number).`
        : `${conn.name} refused order ${order.poNumber}: ${result.error}`, order: saved }, 502);
      return jsonResponse({ status: "ok", order: saved, marked: marked.length });
    }
    if (body.action === "cancelSupplierOrder") {
      const r = await cancelSupplierOrder(env.DB, body.id, { note: String(body.note || "").trim() });
      if (r.error) return jsonResponse({ status: "error", message: r.error }, r.code || 400);
      audit({ orgId: null, orderId: null, action: "supplier_order.cancelled",
        detail: { id: r.order.id, poNumber: r.order.poNumber, vendor: r.order.vendor, note: r.order.cancelNote || undefined, linesUnmarked: r.unmarked.length } });
      return jsonResponse({ status: "ok", order: r.order, unmarked: r.unmarked.length, orders: await listSupplierOrders(env.DB, { limit: 30 }) });
    }
    if (body.action === "checkSupplierOrderShipments") {
      const rl = await rateLimited(env, "vendor_api", request, 30);
      if (rl.blocked) return rateLimitResponse(rl.retryAfter);
      let one = null;
      if (body.id) { one = await getSupplierOrder(env.DB, body.id); if (!one) return jsonResponse({ status: "error", message: "That supplier order wasn't found." }, 404); }
      const r = await checkSupplierShipments(env, one ? { order: one, context: body.action, actor: adminActor(request) } : { limit: 10, keep: 4, context: body.action, actor: adminActor(request) });
      return jsonResponse(supplierOrderCostsFor_({ status: "ok", ...r, orders: await listSupplierOrders(env.DB, { limit: 30 }) }));
    }

    // An image a vendor lists that isn't in the downloaded image folder: fetched once into our image bucket.
    if (body.action === "copyVendorImage") {
      // Signed-in managers only; "download every image" on a big style can be a few hundred in a couple of minutes.
      const rl = await rateLimited(env, "vendor_image", request, 300);
      if (rl.blocked) return rateLimitResponse(rl.retryAfter);
      const r = await copyVendorImage(env, body.url);
      return r.ok ? jsonResponse({ status: "ok", url: r.url, id: r.id }) : jsonResponse({ status: "error", message: r.message }, 400);
    }

    if (body.action === "getBlankVendorPriceHistory") {
      return jsonResponse({ status: "ok", history: stripCosts_(await getBlankVendorPriceHistory(env.DB, Number(body.blankId)), "inventory.blanks", "blankPrices") });
    }

    // The average cost of what's on hand is worked out from the stock history, never typed. This rebuilds
    // it (and the on-hand count) from that history, for a blank whose stored figure drifted.
    if (body.action === "recomputeBlankAverageCosts") {
      const id = Number(body.id);
      if (!id || !(await env.DB.prepare("SELECT id FROM blanks WHERE id=?").bind(id).first())) return jsonResponse({ status: "error", message: "That blank wasn't found." }, 404);
      const changed = await recomputeBlankAverageCosts(env.DB, id);
      if (changed.length) audit({ orgId: null, orderId: null, action: "inventory.average_cost_recomputed", detail: { blankId: id, changes: changed } });
      return withList_({ status: "ok", changed }, "blanks", "blanks", blankCostsFor_);
    }

    if (body.action === "deleteBlank") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a blank." }, 400);
      await deleteBlank(env.DB, id);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "listThreads") {
      return listAnswer_("threads", "threads");
    }

    if (body.action === "saveThread") {
      const t = body.thread || {};
      if (!String(t.brand || "").trim() || !String(t.code || "").trim()) {
        return jsonResponse({ status: "error", message: "Enter the brand and the code." }, 400);
      }
      if (t.colorHex && !/^[0-9a-fA-F]{6}$/.test(t.colorHex)) {
        return jsonResponse({ status: "error", message: "The color must be a 6-digit hex code, like FF0000." }, 400);
      }
      try {
        if (t.id) { await updateThread(env.DB, Number(t.id), t); return jsonResponse({ status: "ok", id: Number(t.id) }); }
        const id = await createThread(env.DB, t);
        return jsonResponse({ status: "ok", id });
      } catch (e) {
        if (String(e.message || "").includes("UNIQUE")) return jsonResponse({ status: "error", message: "A thread with that brand + type + weight + code already exists." }, 400);
        throw e;
      }
    }

    if (body.action === "deleteThread") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a thread." }, 400);
      try { await deleteThread(env.DB, id); return jsonResponse({ status: "ok" }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
    }

    if (body.action === "listSpoolSizes") {
      return jsonResponse({ status: "ok", spoolSizes: await listSpoolSizes(env.DB) });
    }

    if (body.action === "saveSpoolSize") {
      const s = body.spoolSize || {};
      if (!String(s.description || "").trim()) return jsonResponse({ status: "error", message: "Enter a description." }, 400);
      if (Number(s.meters) < 0 || !Number.isFinite(Number(s.meters))) return jsonResponse({ status: "error", message: "The meters must be 0 or more." }, 400);
      const id = await saveSpoolSize(env.DB, s);
      return jsonResponse({ status: "ok", id, spoolSizes: await listSpoolSizes(env.DB) });
    }

    if (body.action === "deleteSpoolSize") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a spool size." }, 400);
      try { await deleteSpoolSize(env.DB, id); return jsonResponse({ status: "ok", spoolSizes: await listSpoolSizes(env.DB) }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
    }

    if (body.action === "saveThreadInventory") {
      const it = body.item || {};
      if (!it.id && !Number(it.threadId)) return jsonResponse({ status: "error", message: "Pick a thread." }, 400);
      const id = await saveThreadInventory(env.DB, it);
      return withList_({ status: "ok", id }, "threads", "threads");
    }

    if (body.action === "deleteThreadInventory") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a thread inventory item." }, 400);
      await deleteThreadInventory(env.DB, id);
      return withList_({ status: "ok" }, "threads", "threads");
    }

    // Needle settings (migrations/0044): needle size by thread weight + the needle types a blank
    // can pick. Every change answers with both lists, so the window redraws from one response.
    if (["getNeedleSettings", "saveNeedleSize", "deleteNeedleSize", "saveNeedleType", "deleteNeedleType"].includes(body.action)) {
      const settings = async () => ({ needleSizes: await listNeedleSizes(env.DB), needleTypes: await listNeedleTypes(env.DB) });
      try {
        if (body.action === "saveNeedleSize") await saveNeedleSize(env.DB, body.needleSize || {});
        else if (body.action === "deleteNeedleSize") await deleteNeedleSize(env.DB, body.weight);
        else if (body.action === "saveNeedleType") await saveNeedleType(env.DB, body.needleType || {});
        else if (body.action === "deleteNeedleType") {
          if (!Number(body.id)) return jsonResponse({ status: "error", message: "Pick a needle type." }, 400);
          await deleteNeedleType(env.DB, body.id);
        }
      } catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
      return jsonResponse({ status: "ok", ...(await settings()) });
    }

    if (body.action === "listHoops") {
      return listAnswer_("hoops", "hoops");
    }

    if (body.action === "saveHoop") {
      const h = body.hoop || {};
      if (!String(h.name || "").trim()) return jsonResponse({ status: "error", message: "Enter a name." }, 400);
      if (h.id) { await updateHoop(env.DB, Number(h.id), h); return jsonResponse({ status: "ok", id: Number(h.id) }); }
      const id = await createHoop(env.DB, h);
      return jsonResponse({ status: "ok", id });
    }

    if (body.action === "deleteHoop") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a hoop." }, 400);
      try { await deleteHoop(env.DB, id); return jsonResponse({ status: "ok" }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
    }

    // ---- Locations — global garment-location lookup (migrations/0041) ----
    if (body.action === "listLocations") {
      return listAnswer_("locations", "locations");
    }
    if (body.action === "saveLocation") {
      const l = body.location || {};
      if (!String(l.name || "").trim()) return jsonResponse({ status: "error", message: "Enter a name." }, 400);
      const id = await saveLocation(env.DB, l);
      return jsonResponse({ status: "ok", id });
    }
    if (body.action === "deleteLocation") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a location." }, 400);
      try { await deleteLocation(env.DB, id); return jsonResponse({ status: "ok" }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
    }

    // ---- Product categories — the managed list a product's type is picked from (migrations/0056) ----
    // Every change answers with the list (with how many products and blanks use each one) and makes
    // the storefront re-read the catalog, since its section headings and their order come from here.
    if (body.action === "listProductCategories") {
      return jsonResponse({ status: "ok", categories: await listProductCategories(env.DB, { withCounts: true }) });
    }
    if (body.action === "saveProductCategory" || body.action === "deleteProductCategory") {
      const c = body.category || {};
      try {
        if (body.action === "saveProductCategory") {
          const key = await saveProductCategory(env.DB, c);
          audit({ orgId: null, orderId: null, action: c.key ? "category.updated" : "category.created", detail: { key, name: String(c.name || "").trim() } });
        } else {
          // `categoryKey`, not `key`: every admin request's `key` field is the sign-in credential.
          if (!body.categoryKey) return jsonResponse({ status: "error", message: "Pick a category." }, 400);
          await deleteProductCategory(env.DB, body.categoryKey);
          audit({ orgId: null, orderId: null, action: "category.deleted", detail: { key: String(body.categoryKey) } });
        }
      } catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
      await bumpCatalogVersion(env.DB);
      invalidateCatalogVersionCache();
      return jsonResponse({ status: "ok", categories: await listProductCategories(env.DB, { withCounts: true }) });
    }

    // ---- Per-location graphic × color mockups for configurable products (migrations/0042) ----
    if (body.action === "listProductGraphicImages") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      return jsonResponse({ status: "ok", mockups: await listProductGraphicImages(env.DB, body.org, String(body.productId)),
        baseImages: await getProductLocationBaseImages(env.DB, body.org, String(body.productId)) });
    }
    if (body.action === "setProductGraphicImage") {
      const m = body.mockup || {};
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      try { await setProductGraphicImage(env.DB, { ...m, orgId: body.org }); return jsonResponse({ status: "ok" }); }
      catch (e) { return jsonResponse({ status: "error", message: e.userFacing ? e.message : "The mockup wasn't saved." }, e.userFacing ? 400 : 500); }
    }
    // The form's Move pictures (pictures saved under a location the product no longer uses): each moved to the new
    // location, keeping its graphic, color, picture and placement. A move, not a delete, so Edit on products is enough
    // (review, 2026-12-08: copying then deleting needed Full and left a copy behind for the Back office role). A cell
    // that already has a picture there keeps it, and the moved one stays where it was. → { moved, kept }.
    if (body.action === "moveProductGraphicImages") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      const moves = Array.isArray(body.moves) ? body.moves.slice(0, 1000) : [];
      let moved = 0, kept = 0;
      for (const mv of moves) {
        if (!mv || typeof mv !== "object") continue;
        const done = await moveProductGraphicImage(env.DB, { orgId: body.org, productId: String(body.productId), locationId: mv.locationId, graphicId: mv.graphicId,
          garmentColor: mv.garmentColor, toLocationId: mv.toLocationId });
        done ? moved++ : kept++;
      }
      return jsonResponse({ status: "ok", moved, kept });
    }
    if (body.action === "deleteProductGraphicImage") {
      const m = body.mockup || {};
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      await deleteProductGraphicImage(env.DB, { ...m, orgId: body.org });
      return jsonResponse({ status: "ok" });
    }

    // ---- Graphics / selectable options + tier prices (migrations/0036) ----
    if (body.action === "listGraphics") {
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      return jsonResponse({ status: "ok", graphics: await listGraphics(env.DB, body.org), ...(await getTierPrices(env.DB, body.org)) });
    }
    if (body.action === "saveGraphic") {
      const g = body.graphic || {};
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      if (!String(g.name || "").trim()) return jsonResponse({ status: "error", message: "Enter a name." }, 400);
      for (const u of [g.imageUrl, g.thumbUrl]) if (u && !cleanImageUrl(u)) return jsonResponse({ status: "error", message: "That image address isn't valid." }, 400);
      // An embroidery graphic can exist before its design (stitch file) — it's the picture shoppers pick; the design is
      // linked when it's digitized (Run order and the catalog check say what's missing until then).
      // A shop edits its own graphics and any global one (migrations/0078) — one edit updates it for every shop.
      const cur = g.id ? await getGraphic(env.DB, Number(g.id)) : null;
      if (g.id && (!cur || (cur.orgId !== body.org && !cur.isGlobal))) return jsonResponse({ status: "error", message: "That graphic wasn't found." }, 404);
      { const why = await graphicGlobalProblem(env.DB, cur, g); if (why) return jsonResponse({ status: "error", message: why }, 400); }
      // A printed graphic's type (migrations/0118: dtf, screenprint, vinyl, dtg, sublimation; "" and "dtf" are the same, as
      // before): only a switched-on type is chosen anew, and an embroidery graphic has none.
      if (g.decoration !== undefined) {
        const kind = g.kind !== undefined ? g.kind : (cur ? cur.kind : "");
        if (g.decoration === null) g.decoration = "";
        if (typeof g.decoration !== "string" || (g.decoration === "embroidery" && kind !== "embroidery")) return jsonResponse({ status: "error", message: "Pick a decoration type from the list." }, 400);
        if (kind === "embroidery" || g.decoration === "embroidery") g.decoration = "";
        else {
          const keep = cur && cur.kind !== "embroidery" && cur.decoration && cur.decoration !== "embroidery" ? cur.decoration : "";
          const why = await decorationKeyProblem_(g.decoration, { keep });
          if (why) return jsonResponse({ status: "error", message: why }, 400);
          if (g.decoration === "dtf") g.decoration = "";
        }
      }
      // The picture's background in the shop page's design filter (migrations/0130): light, dark, or "" for worked out.
      if (g.showOn !== undefined && (g.showOn === null ? (g.showOn = "", false) : !GRAPHIC_SHOW_ON.includes(g.showOn))) return jsonResponse({ status: "error", message: "Pick Auto, Light or Dark for the picture's background." }, 400);
      const globalChange = g.isGlobal !== undefined && !!g.isGlobal !== !!(cur ? cur.isGlobal : false);
      let id;
      if (g.id) { await updateGraphic(env.DB, Number(g.id), g); id = Number(g.id); audit({ orgId: body.org, orderId: null, action: "graphic.updated", detail: { id, name: g.name } }); }
      else { id = await createGraphic(env.DB, body.org, g); audit({ orgId: body.org, orderId: null, action: "graphic.created", detail: { id, name: g.name } }); }
      if (globalChange) audit({ orgId: body.org, orderId: null, action: g.isGlobal ? "graphic.made_global" : "graphic.made_shop_only", detail: { id, name: g.name, homeOrgId: cur ? cur.orgId : body.org } });
      return jsonResponse({ status: "ok", id });
    }
    if (body.action === "setProductGraphicColorBlocked") {
      if (!body.org || !body.productId || !body.graphicId) return jsonResponse({ status: "error", message: "Pick a shop, a product and a graphic." }, 400);
      let list;
      try { list = await setProductGraphicColorBlocked(env.DB, body.org, String(body.productId), Number(body.graphicId), body.color, body.blocked !== false); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The product wasn't updated." }, 400); }
      audit({ orgId: body.org, orderId: null, action: body.blocked !== false ? "product.graphic_color_blocked" : "product.graphic_color_allowed",
        detail: { productId: String(body.productId), graphicId: Number(body.graphicId), color: String(body.color || "") } });
      return jsonResponse({ status: "ok", blockedGraphicColors: list });
    }
    if (body.action === "deleteGraphic") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a graphic." }, 400);
      try { await deleteGraphic(env.DB, id); audit({ orgId: body.org || null, orderId: null, action: "graphic.deleted", detail: { id } }); return jsonResponse({ status: "ok" }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
    }
    if (body.action === "getTierPrices") {
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      return jsonResponse({ status: "ok", ...(await getTierPrices(env.DB, body.org)) });
    }
    if (body.action === "setTierPrices") {
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      // The shop's reorder QR code is a transfer it can use (migrations/0047); "" / null = none.
      let qrTransfer;
      if (body.reorderQrTransferId !== undefined) {
        qrTransfer = body.reorderQrTransferId == null || body.reorderQrTransferId === "" ? null : Number(body.reorderQrTransferId);
        if (qrTransfer != null && !(await listTransfers(env.DB, body.org)).some(t => t.id === qrTransfer)) {
          return jsonResponse({ status: "error", message: "That transfer isn't available to this shop — pick another." }, 400);
        }
      }
      await setTierPrices(env.DB, body.org, body.tiers || {});
      if (qrTransfer !== undefined) await setOrgReorderQrTransfer(env.DB, body.org, qrTransfer);
      else if (body.reorderQrGraphicId !== undefined) await setOrgReorderQr(env.DB, body.org, body.reorderQrGraphicId);   // the old way
      audit({ orgId: body.org, orderId: null, action: "org.tier_prices_set", detail: { tiers: body.tiers || {},
        ...(qrTransfer !== undefined ? { reorderQrTransferId: qrTransfer } : { reorderQrGraphicId: body.reorderQrGraphicId ?? null }) } });
      return jsonResponse({ status: "ok", ...(await getTierPrices(env.DB, body.org)) });
    }

    // ---- Transfer-sheet inventory (migrations/0036) ----
    if (body.action === "listTransfers") {
      return jsonResponse({ status: "ok", transfers: stripCosts_(await listTransfers(env.DB, body.org || null), "inventory.transfers", "purchases") });
    }
    if (body.action === "saveTransfer") {
      const t = body.transfer || {};
      if (!String(t.name || "").trim()) return jsonResponse({ status: "error", message: "Enter a name." }, 400);
      if (t.id) { await updateTransfer(env.DB, Number(t.id), t); audit({ orgId: null, orderId: null, action: "transfer.updated", detail: { id: Number(t.id), name: t.name } }); return jsonResponse({ status: "ok", id: Number(t.id) }); }
      const id = await createTransfer(env.DB, t);
      audit({ orgId: null, orderId: null, action: "transfer.created", detail: { id, name: t.name } });
      return jsonResponse({ status: "ok", id });
    }
    if (body.action === "deleteTransfer") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a transfer." }, 400);
      try { await deleteTransfer(env.DB, id); audit({ orgId: null, orderId: null, action: "transfer.deleted", detail: { id } }); return jsonResponse({ status: "ok" }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
    }
    // The checks a sheet must pass, received or edited (one set of rules, so the two can't drift apart). The sheet
    // is split three ways, each a percentage of it: rows (become inventory), WRITTEN OFF (an expense) and PERSONAL
    // use (an owner draw). The three must add up to 100% — nothing is spread over the rows by default, and nothing
    // is left unaccounted for. Written off / personal each need a description. Returns {error: Response} or the values.
    const checkTransferSheet_ = async (b) => {
      const bad = (message, status = 400, extra = {}) => ({ error: jsonResponse({ status: "error", message, ...extra }, status) });
      const date = String(b.receivedAt || "");
      if (!isRealDay(date)) return bad("Enter a date like 2026-12-31.");
      const rows = Array.isArray(b.rows) ? b.rows : [];
      if (!rows.length) return bad("Add at least one row.");
      const totalCents = Math.round((Number(b.total) || 0) * 100);
      const counted = rows.filter(r => Number(r.transferId) && Math.floor(Number(r.count) || 0) > 0);
      if (!counted.length) return bad("Add at least one row with a count.");
      const pcts = counted.map(r => Math.max(0, Number(r.pctOfSheet) || 0));
      const rowsPct = pcts.reduce((a, x) => a + x, 0);
      const wo = b.writeoff && typeof b.writeoff === "object" ? b.writeoff : {};
      const pe = b.personal && typeof b.personal === "object" ? b.personal : {};
      const woPct = Math.max(0, Number(wo.pct) || 0), pePct = Math.max(0, Number(pe.pct) || 0);
      const woWhat = String(wo.description || "").trim().slice(0, 200), peWhat = String(pe.description || "").trim().slice(0, 200);
      const allPct = rowsPct + woPct + pePct, fmtPct = (x) => (Math.round(x * 100) / 100).toString() + "%";
      if (woPct > 100 || pePct > 100 || allPct > 100 + SHEET_PCT_TOLERANCE) {
        return bad(`The rows${woPct || pePct ? ", written-off and personal parts" : ""} add up to ${fmtPct(allPct)} — more than the whole sheet. Reduce them to 100% in total.`);
      }
      if (allPct < 100 - SHEET_PCT_TOLERANCE) {
        return bad(`Only ${fmtPct(allPct)} of the sheet is accounted for. The rows, the written-off part and the personal part must add up to 100% — ${fmtPct(100 - allPct)} is left over.`);
      }
      if ((woPct > 0 || pePct > 0) && !featureOn("bookkeeping")) {
        return bad("A written-off or personal part of the sheet is recorded as an expense or an owner draw, which need Bookkeeping. It is turned off — turn it on under Settings → Global settings → Features, or put the whole sheet into stock.", 403, { feature: "bookkeeping" });
      }
      if (woPct > 0 && !woWhat) return bad("Describe what was written off (it's kept on the record).");
      if (pePct > 0 && !peWhat) return bad("Describe the personal part (it's kept on the record).");
      if ((woPct > 0 || pePct > 0) && !b.paidPersonally && !Number(b.accountId)) {
        return bad("Choose what the sheet was paid from, so the written-off / personal part can be recorded.");
      }
      let woCat = null;
      if (woPct > 0) {
        woCat = await getExpenseCategory(env.DB, Number(wo.categoryId));
        if (!woCat) return bad("Choose an expense category for the written-off part.");
      }
      return { date, rows, totalCents, pcts, woPct, pePct, woWhat, peWhat, woCat };
    };
    if (body.action === "receiveTransferSheet") {
      const locked = await periodGuard(body); if (locked) return locked;
      const chk = await checkTransferSheet_(body); if (chk.error) return chk.error;
      const { date, rows, totalCents, pcts, woPct, pePct, woWhat, peWhat, woCat } = chk;
      const { writeoffCents, personalCents } = transferSheetShares(pcts, woPct, pePct, totalCents);
      // Recorded once per Save of the form (requestKeyOf — migrations/0107): the same request again — a retry after
      // a dropped answer, or after a failure part-way — writes only what is missing (the rows by their own keys,
      // the written-off expense and the personal draw by the receipt group worked out from the key).
      const requestKey = requestKeyOf(body, "transferSheet");
      const receiptGroup = await receiptGroupFor_(requestKey);
      const { ids, written } = await receiveTransferSheetOnce(env.DB, { rows, totalCents, writeoffPct: woPct, personalPct: pePct, receiptGroup, requestKey,
        vendor: body.vendor, vendorRef: body.vendorRef, receivedAt: date,
        accountId: body.accountId, paidPersonally: !!body.paidPersonally, note: body.note, receiptKey: body.receiptKey, receiptName: body.receiptName });
      let wrote = written > 0;
      const sheet = transferSheetLabel(body.vendor, body.vendorRef);
      const accountId = body.paidPersonally ? null : Number(body.accountId);
      let woRecorded = null, peRecorded = null;
      if (woPct > 0) {
        woRecorded = { pct: Math.round(woPct * 100) / 100, amount: writeoffCents / 100, description: woWhat };
        if (writeoffCents > 0) {
          woRecorded.expenseId = requestKey ? await receiptEntryId(env.DB, "expenses", receiptGroup) : 0;
          if (!woRecorded.expenseId) {
            woRecorded.expenseId = await saveExpense(env.DB, 0, { date, description: `Transfer sheet written off — ${woWhat} (${sheet})`, categoryId: woCat.id, amount: writeoffCents / 100,
              vendor: String(body.vendor || "").trim().slice(0, 100), businessUsePct: 100, receiptKey: String(body.receiptKey || ""), receiptName: String(body.receiptName || "").slice(0, 200),
              placedInService: woCat.deductionType === "depreciation" ? date : null, depMethod: woCat.deductionType === "depreciation" ? "ask_cpa" : null,
              vendorChargedTax: true, accountId, paidPersonally: !!body.paidPersonally, receiptGroup });
            wrote = true;
          }
        }
      }
      if (pePct > 0) {
        peRecorded = { pct: Math.round(pePct * 100) / 100, amount: personalCents / 100, description: peWhat };
        if (body.paidPersonally) peRecorded.notRecorded = true; // paid with personal funds: not a business transaction at all
        else if (personalCents > 0) {
          peRecorded.ownerEntryId = requestKey ? await receiptEntryId(env.DB, "owner_transactions", receiptGroup) : 0;
          if (!peRecorded.ownerEntryId) {
            peRecorded.ownerEntryId = await saveMoneyEntry(env.DB, "owner", 0, { date, amount: personalCents / 100, kind: "draw", accountId, note: `Personal items — ${peWhat} (${sheet})`, receiptGroup });
            wrote = true;
          }
        }
      }
      if (wrote) audit({ orgId: null, orderId: null, action: "transfer.received", detail: { rows, total: Number(body.total) || 0, vendorRef: body.vendorRef || "",
        ...(woRecorded ? { writeoff: woRecorded } : {}), ...(peRecorded ? { personal: peRecorded } : {}) } });
      return jsonResponse({ status: "ok", ids, writeoff: woRecorded, personal: peRecorded, transfers: await listTransfers(env.DB, body.org || null) });
    }
    // One received sheet, read back as the Receive form's fields (Accounts & money → Edit sheet…, Transfers → History).
    if (body.action === "getTransferSheet") {
      const sheet = await getTransferSheet(env.DB, Number(body.movementId));
      if (!sheet) return jsonResponse({ status: "error", message: "That sheet wasn't found — it may have been voided." }, 404);
      return jsonResponse({ status: "ok", sheet: stripCosts_(sheet, "inventory.transfers", "transferSheet") });
    }
    // Correct a received sheet: its rows (item, count, % of sheet), total, written-off and personal parts, date,
    // vendor and payer. Held to the Receive rules (checkTransferSheet_) and to closed months (periodGuard: the
    // sheet's month and the new date's). With preview it only reports what would change: each row's per-item
    // price before → after, each transfer's average, and the order lines re-costed. The audit row goes first.
    if (body.action === "editTransferSheet") {
      const locked = await periodGuard(body); if (locked) return locked;
      const movementId = Number(body.movementId);
      if (!movementId || !Number.isInteger(movementId)) return jsonResponse({ status: "error", message: "Pick a count sheet." }, 400);
      const chk = await checkTransferSheet_(body); if (chk.error) return chk.error;
      const x = { rows: chk.rows, totalCents: chk.totalCents, writeoffPct: chk.woPct, personalPct: chk.pePct,
        writeoff: { description: chk.woWhat, categoryId: chk.woCat ? chk.woCat.id : null, deductionType: chk.woCat ? chk.woCat.deductionType : null },
        personal: { description: chk.peWhat }, date: chk.date,
        vendor: String(body.vendor || "").trim().slice(0, 100), vendorRef: String(body.vendorRef || "").trim().slice(0, 100),
        accountId: body.paidPersonally ? null : Number(body.accountId) || null, paidPersonally: !!body.paidPersonally,
        receiptKey: body.receiptKey ? String(body.receiptKey).slice(0, 300) : "", receiptName: String(body.receiptName || "").slice(0, 200) };
      try {
        const plan = await editTransferSheet(env.DB, movementId, x, { preview: true });
        if (body.preview) return jsonResponse({ status: "ok", preview: plan });
        const before = await getTransferSheet(env.DB, movementId);
        const refused = await auditStrict({ orgId: null, orderId: null, action: "transfer.sheet_edited", detail: { movementId,
          before: { date: before.date, vendor: before.vendor, vendorRef: before.vendorRef, total: before.total, rows: before.rows.map(r => ({ transferId: r.transferId, count: r.count, pctOfSheet: r.pctOfSheet })),
            writeoff: before.writeoff && { pct: before.writeoff.pct, amount: before.writeoff.amount }, personal: before.personal && { pct: before.personal.pct, amount: before.personal.amount } },
          after: { date: x.date, vendor: x.vendor, vendorRef: x.vendorRef, total: chk.totalCents / 100, rows: chk.rows.map(r => ({ transferId: Number(r.transferId), count: Math.floor(Number(r.count) || 0), pctOfSheet: Number(r.pctOfSheet) || 0 })),
            writeoff: chk.woPct ? { pct: chk.woPct, amount: plan.writeoffAfter } : null, personal: chk.pePct ? { pct: chk.pePct, amount: plan.personalAfter } : null },
          recost: { linesRecosted: plan.linesRecosted, cogsChange: plan.cogsChange, orders: plan.orders.slice(0, 200), skippedClosed: plan.skippedClosed, skippedFinished: plan.skippedFinished } } });
        if (refused) return refused;
        const result = await editTransferSheet(env.DB, movementId, x, { newReceiptGroup: newReceiptGroup_() });
        return jsonResponse({ status: "ok", result, transfers: await listTransfers(env.DB, body.org || null) });
      } catch (e) {
        if (e && e.sheetError) return jsonResponse({ status: "error", message: e.message }, 400);
        throw e;
      }
    }
    if (body.action === "writeOffTransfers") {
      const locked = await periodGuard(body); if (locked) return locked;
      if (!(Number(body.qty) > 0)) return jsonResponse({ status: "error", message: "Enter how many to write off." }, 400);
      const when = actionTime(body, "occurredAt");   // a date and time, or a bare date (it used to be stored unchecked)
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      await writeOffTransfers(env.DB, { transferId: Number(body.transferId), qty: Number(body.qty), note: body.note, occurredAt: when ? when.at : undefined });
      audit({ orgId: null, orderId: null, action: "transfer.writeoff", detail: { transferId: Number(body.transferId), qty: Number(body.qty), note: body.note || "" } });
      return jsonResponse({ status: "ok", transfers: await listTransfers(env.DB, body.org || null) });
    }
    // Count stock (transfers): the same as countBlankStock (setTransferCounts). rows: [{transferId, counted, onHand}].
    if (body.action === "countTransferStock") {
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (!rows.length) return jsonResponse({ status: "error", message: "There's nothing to correct." }, 400);
      if (rows.length > COUNT_ROWS_MAX) return jsonResponse({ status: "error", message: `That's too many rows at once. Send up to ${COUNT_ROWS_MAX}.` }, 400);
      if (rows.some(r => !r || !Number(r.transferId) || !Number.isInteger(Number(r.counted)) || Number(r.counted) < 0))
        return jsonResponse({ status: "error", message: "Enter a whole count of 0 or more on every row." }, 400);
      const when = actionTime(body);
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      { const locked = await periodGuard(body); if (locked) return locked; }
      const note = String(body.note || "").trim().slice(0, 200), done = [], failed = [];
      const list = rows.map(r => ({ transferId: Number(r.transferId), counted: Number(r.counted), onHand: Number(r.onHand) }));
      (await setTransferCounts(env.DB, list, { note, at: when ? when.at : null })).forEach((x, i) => {
        if (x.error) failed.push({ ...list[i], error: x.error }); else if (x.delta) done.push({ ...list[i], delta: x.delta });
      });
      if (done.length) audit({ orgId: null, orderId: null, action: "transfer.counted", detail: { rows: done, ...(note ? { note } : {}), occurredAt: when ? when.at : null } });
      return jsonResponse({ status: "ok", corrected: done, failed, transfers: await listTransfers(env.DB, body.org || null) });
    }
    if (body.action === "getTransferMovements") {
      return jsonResponse({ status: "ok", movements: movementCostsFor_(await getTransferMovements(env.DB, Number(body.transferId)), "inventory.transfers") });
    }
    // Void a mistaken transfer movement. Held to the same rules as voiding a blank movement: a closed month
    // refuses it (periodGuard), and the audit row is written FIRST — no record, no change.
    if (body.action === "voidTransferMovement") {
      const locked = await periodGuard(body); if (locked) return locked;
      const movementId = Number(body.movementId);
      if (!movementId || !Number.isInteger(movementId)) return jsonResponse({ status: "error", message: "That stock entry isn't valid." }, 400);
      const mv = await getTransferMovementById(env.DB, movementId);
      if (!mv) return jsonResponse({ status: "error", message: "That entry wasn't found." }, 404);
      if (mv.voidedAt) return jsonResponse({ status: "error", message: "That entry is already voided." }, 400);
      if (!transferMovementVoidable(mv)) {
        return jsonResponse({ status: "error", message: mv.kind === "consume" && mv.reason === "finished"
          ? "This was used making finished stock — its cost is in those pieces. Void the finished-stock entry instead."
          : "This entry was generated automatically and can't be voided here." }, 400);
      }
      const reason = String(body.reason || "Entered by mistake").trim().slice(0, 300);
      const auditErr = await auditStrict({ orgId: null, orderId: mv.orderId || null, action: "transfer.movement_voided",
        detail: { movementId, reason, transferName: mv.transferName, occurredAt: mv.occurredAt, unitCost: mv.unitCost, vendor: mv.vendor, vendorRef: mv.vendorRef,
          before: { transferId: mv.transferId, qtyDelta: mv.qtyDelta, kind: mv.kind, orderId: mv.orderId || null, itemId: mv.itemId } } });
      if (auditErr) return auditErr;
      let row;   // refused (userFacing) when the transfer's stock changed while this was being worked out
      try { row = await voidTransferMovement(env.DB, movementId, reason); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
      if (!row) return jsonResponse({ status: "error", message: "That entry was just changed — reload the history and try again." }, 409);
      return jsonResponse({ status: "ok", recosted: row.recosted || 0 });
    }

    // Undo a transfer void. Same safeguards as restoring a blank movement: closed months refuse it, the
    // audit row is written first, and restoring a write-off can't take stock below zero.
    if (body.action === "restoreTransferMovement") {
      const locked = await periodGuard(body); if (locked) return locked;
      const movementId = Number(body.movementId);
      if (!movementId || !Number.isInteger(movementId)) return jsonResponse({ status: "error", message: "That stock entry isn't valid." }, 400);
      const mv = await getTransferMovementById(env.DB, movementId);
      if (!mv) return jsonResponse({ status: "error", message: "That entry wasn't found." }, 404);
      const blocker = await getTransferRestoreBlocker(env.DB, mv);
      if (blocker) return jsonResponse({ status: "error", message: blocker }, mv.voidedAt ? 409 : 400);
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "transfer.movement_restored",
        detail: { movementId, transferId: mv.transferId, transferName: mv.transferName, qtyDelta: mv.qtyDelta, unitCost: mv.unitCost, kind: mv.kind,
          vendor: mv.vendor, vendorRef: mv.vendorRef, occurredAt: mv.occurredAt, wasVoidedAt: mv.voidedAt, wasVoidReason: mv.voidReason } });
      if (auditErr) return auditErr;
      let restored;
      try { restored = await restoreTransferMovement(env.DB, movementId); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
      if (!restored) return jsonResponse({ status: "error", message: "That entry was just changed — reload the history and try again." }, 409);
      return jsonResponse({ status: "ok", movements: await getTransferMovements(env.DB, mv.transferId), transfers: await listTransfers(env.DB, body.org || null) });
    }

    // ---- Run Transfer Sheets + gang sheet (migrations/0036) ----
    if (body.action === "getTransferQueue") {
      return jsonResponse({ status: "ok", ...(await getTransferQueue(env.DB)), paidUnrun: await getPaidUnrunOrders(env.DB) });
    }
    if (body.action === "getGangSheet") {
      return jsonResponse({ status: "ok", rows: await getGangSheet(env.DB) });
    }
    if (body.action === "setTransferReceived") {
      if (!body.itemId) return jsonResponse({ status: "error", message: "Pick a line." }, 400);
      const when = body.received !== false ? actionTime(body) : null;
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      if (when) { const [o0] = await getLineOrderDates(env.DB, [Number(body.itemId)]); const bad = o0 ? stageTimeError(o0, "transferReceived", when.at) : ""; if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
      await setTransferReceived(env.DB, Number(body.itemId), body.received !== false, when ? when.at : null);
      audit({ orgId: body.org || null, orderId: body.orderId || null, action: body.received !== false ? "order.transfer_received" : "order.transfer_unreceived", detail: { itemId: Number(body.itemId) } });
      return jsonResponse({ status: "ok" });
    }
    // Run Transfer Sheets → "Mark transfers applied" on a line that is also embroidered (and its undo).
    if (body.action === "setTransfersApplied") {
      if (!body.orderId || !body.itemId) return jsonResponse({ status: "error", message: "Pick an order and a line." }, 400);
      const when = body.applied !== false ? actionTime(body) : null;
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      if (when) { const bad = stageTimeError(await getOrderDates(env.DB, String(body.orderId)), "transfersApplied", when.at); if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
      try { await setTransfersApplied(env.DB, body.orderId, Number(body.itemId), body.applied !== false, when ? when.at : null); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The line wasn't updated." }, 400); }
      audit({ orgId: body.org || null, orderId: body.orderId, action: body.applied !== false ? "order.transfers_applied" : "order.transfers_unapplied", detail: { itemId: Number(body.itemId) } });
      return jsonResponse({ status: "ok", applied: body.applied !== false });
    }
    // Bring an order's lines up to date with the catalog (graphics fixed after it was placed, a reorder QR
    // turned on, a Printed transfer added) — a made or completed one too. `preview` only reports what would
    // change; `pick` ({itemId: [option key, …]}) applies exactly the ticked options, else every change that's on.
    if (body.action === "refreshOrderFromCatalog") {
      if (!body.orderId) return jsonResponse({ status: "error", message: "Pick an order." }, 400);
      let pick = null;
      if (!body.preview && body.pick && typeof body.pick === "object" && !Array.isArray(body.pick)) {
        pick = new Map();
        for (const [k, v] of Object.entries(body.pick).slice(0, 500)) {
          const keys = Array.isArray(v) ? v.map(String).filter(x => /^(drop:)?(qr|refresh|fixed:[\w-]{1,60}|graphic:[\w-]{1,60})$/.test(x)).slice(0, 50) : [];
          if (Number.isInteger(Number(k)) && Number(k) > 0 && keys.length) pick.set(Number(k), new Set(keys));
        }
        if (!pick.size) return jsonResponse({ status: "error", message: "Tick at least one change." }, 400);
      }
      let res;
      try { res = await refreshOrderLinesFromCatalog(env.DB, String(body.orderId), !body.preview, pick); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The order wasn't updated." }, 400); }
      if (!body.preview && res.lines.length) audit({ orgId: body.org || null, orderId: String(body.orderId), action: "order.lines_refreshed",
        detail: { lines: res.lines.map(l => ({ itemId: l.itemId, name: l.name, size: l.size, made: l.made, changes: l.changes })) } });
      return jsonResponse({ status: "ok", lines: res.lines, optional: res.optional, applied: !body.preview });
    }
    if (body.action === "makeTransferLine") {
      if (!body.orderId || !body.itemId) return jsonResponse({ status: "error", message: "Pick an order and a line." }, 400);
      const when = actionTime(body);
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      if (when) { const bad = stageTimeError(await getOrderDates(env.DB, String(body.orderId)), "manufactured", when.at); if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
      { const locked = await periodGuard(body); if (locked) return locked; }
      let res;
      // A line that's also embroidered isn't MADE from here — Run order makes it when its embroidery is
      // finished. From here only its transfers are marked applied (migrations/0048).
      if (await lineHasEmbroidery(env.DB, Number(body.itemId))) {
        try { await setTransfersApplied(env.DB, body.orderId, Number(body.itemId), true, when ? when.at : null); }
        catch (e) { return jsonResponse({ status: "error", message: e.message || "The transfers weren't marked applied." }, 400); }
        audit({ orgId: body.org || null, orderId: body.orderId, action: "order.transfers_applied", detail: { itemId: Number(body.itemId) } });
        return jsonResponse({ status: "ok", applied: true, orderComplete: false });
      }
      try { res = await makeTransferLine(env.DB, body.orderId, Number(body.itemId), when ? when.at : null); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "It wasn't marked made." }, 400); }
      audit({ orgId: body.org || null, orderId: body.orderId, action: "order.transfer_made", detail: { itemId: Number(body.itemId), orderComplete: !!res.orderComplete } });
      return jsonResponse({ status: "ok", orderComplete: !!res.orderComplete });
    }


    // ---- Decoration types: which the shop does, what each costs (migrations/0118) ----
    if (body.action === "getDecorationSettings") {
      // transferStockLeft (phase 9): any transfer still in stock, so the menu keeps Transfers while DTF is off and some
      // are left to use up (the reorder QR and other printed types use them too).
      const transferStockLeft = await env.DB.prepare("SELECT 1 AS x FROM transfers WHERE quantity > 0 LIMIT 1").first().then(r => !!r).catch(() => false);
      return jsonResponse({ status: "ok", types: await getDecorationTypes(env.DB), registry: DECORATION_TYPES, pricing: decorationPricingFor_(await getDecorationPricing(env.DB)), transferStockLeft });
    }
    if (body.action === "updateDecorationSettings") {
      const before = { types: await getDecorationTypes(env.DB), pricing: await getDecorationPricing(env.DB) };
      const input = decorationInput_(body, before);
      if (input.error) return jsonResponse({ status: "error", message: input.error }, 400);
      let built;
      try { built = decorationBuild_(await buildDecorationSettings(env.DB, input), input); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      const changes = decorationChanges_(before, input);
      // Switching a type off takes it from the pickers and the shop page: audited FIRST, as a feature is.
      if (changes.types) { const auditErr = await auditStrict(decorationAuditTypes_(changes)); if (auditErr) return auditErr; }
      try { await writeSettingBuilds(env.DB, [built], { batch: true }); }
      catch (e) {
        console.error("Saving the decoration types failed (nothing was saved):", e);
        return jsonResponse({ status: "error", message: "Nothing was saved: the database didn't take the change. Try again." }, 503);
      }
      if (changes.prices) decorationAuditPrices_(changes);
      // The shop page reads the types from the cached catalog.
      try { await bumpCatalogVersion(env.DB); invalidateCatalogVersionCache(); } catch (e) { console.error("catalog version bump failed:", e); }
      return jsonResponse({ status: "ok", types: input.types, registry: DECORATION_TYPES, pricing: decorationPricingFor_(input.pricing) });
    }
    // What a decoration costs the customer, from the saved prices: the quote editor, the Local sale and the product form
    // ask (stitches for embroidery; colors, locations and reorder for screen print; locations for the rest).
    if (body.action === "priceDecoration") {
      const type = String(body.type || "");
      if (!DECORATION_KEYS.includes(type)) return jsonResponse({ status: "error", message: "That isn't a decoration type: " + type.slice(0, 40) }, 400);
      const params = body.params === undefined || body.params === null ? {} : body.params;
      if (typeof params !== "object" || Array.isArray(params)) return jsonResponse({ status: "error", message: "The parameters must be an object." }, 400);
      return jsonResponse({ status: "ok", ...priceDecoration(type, params, await getDecorationPricing(env.DB)) });
    }

    // ---- The one Run order: every decoration type's work, by due date (migrations/0118) ----
    // The page opens for run.queue (embroidery) or transfer.queue (DTF); the other types need either. A role with one
    // half gets that half: the answer leaves out `embroidery` (and what only it uses) without run.queue, and
    // `transfers` without transfer.queue.
    if (body.action === "getRunQueue") {
      const queue = await getRunQueue(env.DB, { today: await localToday(env) });
      const embroidery = can_("run.queue", "read"), transfers = can_("transfer.queue", "read");
      const out = { status: "ok", ...queue, paidUnrun: await getPaidUnrunOrders(env.DB) };
      out.counts = { ...(queue.counts || {}) };
      if (embroidery) { out.waitingOnBlanks = await getOrdersAwaitingBlanks(env.DB); out.needleSizes = await listNeedleSizes(env.DB); }
      else { delete out.embroidery; out.counts.embroidery = 0; }
      if (!transfers) { delete out.transfers; out.counts.dtf = 0; }
      return jsonResponse(out);
    }
    // "Start" on a screen printed, vinyl, DTG or sublimated line (and its undo).
    if (body.action === "setDecorationStarted") {
      if (!body.orderId || !body.itemId) return jsonResponse({ status: "error", message: "Pick an order and a line." }, 400);
      const on = body.on !== false;
      const when = on ? actionTime(body) : null;
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      try { await setDecorationStarted(env.DB, String(body.orderId), Number(body.itemId), on, when ? when.at : null); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The line wasn't updated." }, 400); }
      audit({ orgId: body.org || null, orderId: String(body.orderId), action: on ? "order.decoration_started" : "order.decoration_unstarted", detail: { itemId: Number(body.itemId) } });
      // Time clock (phase 9): Start opens a job entry; its undo voids it (the work didn't start after all).
      await jobTime_(on ? "start" : "stop", { orderId: String(body.orderId), itemId: Number(body.itemId), ...(on ? {} : { voidIt: true }) });
      return jsonResponse({ status: "ok", started: on });
    }
    // "Mark made" on such a line: the pieces made and their blanks used — or, on a line that is also embroidered, only its
    // decoration done (the line is made when its embroidery is finished), as makeTransferLine does for transfers.
    if (body.action === "makeDecoratedLine") {
      if (!body.orderId || !body.itemId) return jsonResponse({ status: "error", message: "Pick an order and a line." }, 400);
      const when = actionTime(body);
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      if (when) { const bad = stageTimeError(await getOrderDates(env.DB, String(body.orderId)), "manufactured", when.at); if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
      { const locked = await periodGuard(body); if (locked) return locked; }
      let res;
      try { res = await makeDecoratedLine(env.DB, String(body.orderId), Number(body.itemId), when ? when.at : null); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "It wasn't marked made." }, 400); }
      audit({ orgId: body.org || null, orderId: String(body.orderId), action: "order.decoration_made",
        detail: { itemId: Number(body.itemId), orderComplete: !!res.orderComplete, ...(res.applied ? { applied: true } : {}), ...(res.alreadyDone ? { alreadyDone: true } : {}) } });
      await jobTime_("stop", { orderId: String(body.orderId), itemId: Number(body.itemId) });   // the job's time ends (phase 9)
      return jsonResponse({ status: "ok", orderComplete: !!res.orderComplete, ...(res.applied ? { applied: true } : {}), ...(res.alreadyDone ? { alreadyDone: true } : {}) });
    }

    // ---- Phase 9 (migrations/0122): the capacity calendar -------------------------------------------------------
    // The plan is worked out on every read (capacity.js planCapacity), never stored: the open work (cleared orders; with
    // includeUnpaid the unpaid ones too), the people and machines and their hours, and the Scheduling settings. startDay
    // (default today) and weeks (default 1) are the window shown; jobs are placed from today, at least the settings' plan
    // weeks ahead, so a later week still shows what earlier weeks couldn't fit.
    if (body.action === "getCapacityPlan") {
      const today = await localToday(env);
      const startDay = body.startDay == null || body.startDay === "" ? today : String(body.startDay);
      if (!p9Day_(startDay)) return jsonResponse({ status: "error", message: "Pick the first day as YYYY-MM-DD." }, 400);
      const weeks = body.weeks == null || body.weeks === "" ? 1 : Number(body.weeks);
      if (!Number.isInteger(weeks) || weeks < 1 || weeks > 12) return jsonResponse({ status: "error", message: "Show 1 to 12 weeks." }, 400);
      const got = await p9Call_(async () => {
        const settings = normalizeCapacitySettings(await getCapacitySettings(env.DB));
        const days = weeks * 7, viewEnd = p9AddDays_(startDay, days - 1), horizon = p9AddDays_(today, settings.planWeeks * 7 - 1);
        const from = startDay < today ? startDay : today, to = viewEnd > horizon ? viewEnd : horizon;
        const [jobs, resources, exceptions] = await Promise.all([getCapacityJobs(env.DB, {}), listCapacityResources(env.DB), listCapacityExceptions(env.DB, { from, to })]);
        const active = (resources || []).filter(p9Active_);
        const planned = (jobs || []).filter(j => body.includeUnpaid === true || j.cleared !== false);
        const typeLabels = Object.fromEntries(DECORATION_TYPES.map(t => [t.key, t.label]));   // warnings name the type by its label
        const plan = planCapacity({ jobs: planned, resources: active, exceptions, settings, startDay, days, today, typeLabels });
        return { plan, settings, resources: active, exceptions: (exceptions || []).filter(x => x && x.day >= startDay && x.day <= viewEnd) };
      });
      if (got.reply) return got.reply;
      const { plan, settings, resources, exceptions } = got.value;
      // resourceList / exceptions: the Availability panel's people and machines (their hours per weekday) and the
      // window's days off or extra hours, so the page draws both without another request.
      return jsonResponse({ status: "ok", today, startDay, weeks, includeUnpaid: body.includeUnpaid === true, ...plan, settings, resourceList: resources, exceptions });
    }
    if (body.action === "listCapacityResources") {
      const got = await p9Call_(() => listCapacityResources(env.DB));
      if (got.reply) return got.reply;
      return jsonResponse({ status: "ok", resources: got.value });
    }
    // Add or change a person or a machine ({ id?, kind, name, userId?, machineId?, decorationTypes, weekJson, sortOrder }).
    if (body.action === "saveCapacityResource") {
      const v = p9Input_(body, "resource");
      const got = await p9Call_(() => saveCapacityResource(env.DB, v));
      if (got.reply) return got.reply;
      audit({ orgId: null, orderId: null, action: "capacity.resource_saved", detail: { id: p9Id_(got.value) || Number(v.id) || null, kind: v.kind || "", name: String(v.name || "").slice(0, 80) } });
      return jsonResponse({ status: "ok", id: p9Id_(got.value) || Number(v.id) || null, resources: await listCapacityResources(env.DB) });
    }
    // Remove a person or machine from the plan: switched off (active = 0), so nothing that names it breaks.
    if (body.action === "deleteCapacityResource") {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id < 1) return jsonResponse({ status: "error", message: "Pick a person or machine." }, 400);
      const got = await p9Call_(() => deleteCapacityResource(env.DB, id));
      if (got.reply) return got.reply;
      audit({ orgId: null, orderId: null, action: "capacity.resource_removed", detail: { id } });
      return jsonResponse({ status: "ok", resources: await listCapacityResources(env.DB) });
    }
    // One day's hours for one person or machine, replacing the usual (minutes; null = back to the usual), with a note.
    if (body.action === "setCapacityException") {
      const resourceId = Number(body.resourceId), day = String(body.day || "");
      if (!Number.isInteger(resourceId) || resourceId < 1) return jsonResponse({ status: "error", message: "Pick a person or machine." }, 400);
      if (!p9Day_(day)) return jsonResponse({ status: "error", message: "Pick the day as YYYY-MM-DD." }, 400);
      const minutes = body.minutes === null || body.minutes === undefined || body.minutes === "" ? null : Number(body.minutes);
      if (minutes !== null && !(Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440)) return jsonResponse({ status: "error", message: "A day's time is 0 to 1,440 minutes." }, 400);
      const note = String(body.note || "").trim().slice(0, 200);
      const got = await p9Call_(() => setCapacityException(env.DB, { resourceId, day, minutes, note }));
      if (got.reply) return got.reply;
      audit({ orgId: null, orderId: null, action: minutes === null ? "capacity.exception_cleared" : "capacity.exception_set", detail: { resourceId, day, minutes, note } });
      return jsonResponse({ status: "ok", resourceId, day, minutes, note });
    }
    // Global settings → Scheduling: the chunk size, minutes per decoration type, default handling minutes and stitches per
    // minute, blank lead days, ship days and plan weeks (db.js buildCapacitySettings checks them).
    if (body.action === "getCapacitySettings") {
      const got = await p9Call_(() => getCapacitySettings(env.DB));
      if (got.reply) return got.reply;
      return jsonResponse({ status: "ok", capacity: got.value });
    }
    if (body.action === "updateCapacitySettings") {
      const input = body.capacity && typeof body.capacity === "object" && !Array.isArray(body.capacity) ? body.capacity : p9Input_(body, "");
      const before = await getCapacitySettings(env.DB).catch(() => null);
      const got = await p9Call_(() => setCapacitySettings(env.DB, input));
      if (got.reply) return got.reply;
      const saved = got.value && typeof got.value === "object" && got.value.value ? got.value.value : (got.value || await getCapacitySettings(env.DB));
      audit({ orgId: null, orderId: null, action: "settings.capacity_set", detail: { from: before, to: saved } });
      return jsonResponse({ status: "ok", capacity: saved });
    }

    // ---- Phase 9: supplies stock (backing, bobbins, needles, thread, ink…) ---------------------------------------
    // Counted items with reorder levels; making a piece takes what it uses (db.js makeItemPieces_). What they cost —
    // average cost, a movement's unit cost, a receipt's total — goes only to costs.view (supplyCostsFor_).
    if (body.action === "listSupplies") {
      const got = await p9Call_(() => listSupplies(env.DB, { includeInactive: body.includeInactive === true }));
      if (got.reply) return got.reply;
      return jsonResponse({ status: "ok", supplies: supplyCostsFor_(p9List_(got.value, "supplies")) });
    }
    if (body.action === "saveSupply") {
      const v = p9Input_(body, "supply");
      // A role without costs.view never sees the average cost, so it can't set one either: the stored one stays.
      if (!seesPricing_()) delete v.avgCostCents;
      const got = await p9Call_(() => saveSupply(env.DB, v));
      if (got.reply) return got.reply;
      const id = p9Id_(got.value) || Number(v.id) || null;
      audit({ orgId: null, orderId: null, action: "supply.saved", detail: { id, name: String(v.name || "").slice(0, 80), kind: v.kind || "", unit: v.unit || "", reorderLevel: v.reorderLevel ?? null, active: v.active ?? null } });
      return jsonResponse({ status: "ok", id, supply: supplyCostsFor_((got.value && got.value.supply) || null), supplies: supplyCostsFor_(p9List_(await listSupplies(env.DB, { includeInactive: true }), "supplies")) });
    }
    // Receive (a purchase: qty and what it all cost, which sets the average cost), Count (the counted figure replaces the
    // quantity) and Adjust (± with a note). Each is a movement; stock may go below zero (making a piece is never blocked).
    if (body.action === "receiveSupply" || body.action === "countSupply" || body.action === "adjustSupply") {
      const supplyId = Number(body.supplyId);
      if (!Number.isInteger(supplyId) || supplyId < 1) return jsonResponse({ status: "error", message: "Pick a supply." }, 400);
      const when = actionTime(body);
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      const at = when ? when.at : new Date().toISOString(), by = adminActor(request), note = String(body.note || "").trim().slice(0, 500);
      const num = (v) => v === null || v === undefined || v === "" ? NaN : Number(v);
      let run, detail;
      if (body.action === "receiveSupply") {
        const qty = num(body.qty);
        if (!(Number.isFinite(qty) && qty > 0 && qty <= 1e7)) return jsonResponse({ status: "error", message: "Enter how many came in (more than 0)." }, 400);
        // What it cost (cents, the whole receipt). Left out — a role that isn't shown costs has no box for it — it came in at
        // the current average cost, so receiving it doesn't move the average.
        let total = body.totalCostCents === null || body.totalCostCents === undefined || body.totalCostCents === "" ? null : Number(body.totalCostCents);
        if (total !== null && !(Number.isInteger(total) && total >= 0 && total <= 1e9)) return jsonResponse({ status: "error", message: "The total cost must be $0 or more, in cents." }, 400);
        if (total === null) {
          const row = await env.DB.prepare("SELECT avgCostCents FROM supplies WHERE id = ?").bind(supplyId).first().catch(() => null);
          total = Math.max(0, Math.round((Number(row && row.avgCostCents) || 0) * qty));
        }
        run = () => receiveSupply(env.DB, { supplyId, qty, totalCostCents: total, note, by, at });
        detail = { supplyId, qty, totalCostCents: total, note };
      } else if (body.action === "countSupply") {
        const counted = num(body.counted);
        if (!(Number.isFinite(counted) && counted >= 0 && counted <= 1e7)) return jsonResponse({ status: "error", message: "Enter the count (0 or more)." }, 400);
        run = () => countSupply(env.DB, { supplyId, counted, note, by, at });
        detail = { supplyId, counted, note };
      } else {
        const qty = num(body.qty);
        if (!(Number.isFinite(qty) && qty !== 0 && Math.abs(qty) <= 1e7)) return jsonResponse({ status: "error", message: "Enter how much to add (+) or take off (−)." }, 400);
        if (!note) return jsonResponse({ status: "error", message: "Say why in the note." }, 400);
        run = () => adjustSupply(env.DB, { supplyId, qty, note, by, at });
        detail = { supplyId, qty, note };
      }
      const got = await p9Call_(run);
      if (got.reply) return got.reply;
      audit({ orgId: null, orderId: null, action: { receiveSupply: "supply.received", countSupply: "supply.counted", adjustSupply: "supply.adjusted" }[body.action], detail });
      return jsonResponse({ status: "ok", supply: supplyCostsFor_((got.value && got.value.supply) || null), supplies: supplyCostsFor_(p9List_(await listSupplies(env.DB, { includeInactive: true }), "supplies")) });
    }
    if (body.action === "listSupplyMovements") {
      const f = {};
      if (body.supplyId != null && body.supplyId !== "") { f.supplyId = Number(body.supplyId); if (!Number.isInteger(f.supplyId) || f.supplyId < 1) return jsonResponse({ status: "error", message: "Pick a supply from the list." }, 400); }
      if (body.orderId != null && body.orderId !== "") { f.orderId = String(body.orderId); if (!ORDER_ID_RE.test(f.orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400); }
      if (body.limit != null && body.limit !== "") f.limit = Math.min(200, Math.max(1, Number(body.limit) || 50));
      if (body.before != null && body.before !== "") f.before = body.before;
      const got = await p9Call_(() => listSupplyMovements(env.DB, f));
      if (got.reply) return got.reply;
      return jsonResponse({ status: "ok", movements: supplyCostsFor_(p9List_(got.value, "movements")), next: (got.value && got.value.next) ?? null });
    }
    // Void a movement: its quantity goes back (a receipt's or a count's too).
    if (body.action === "voidSupplyMovement") {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id < 1) return jsonResponse({ status: "error", message: "Pick a stock entry." }, 400);
      const got = await p9Call_(() => voidSupplyMovement(env.DB, id, adminActor(request)));
      if (got.reply) return got.reply;
      audit({ orgId: null, orderId: null, action: "supply.movement_voided", detail: { id } });
      return jsonResponse({ status: "ok", supply: supplyCostsFor_((got.value && got.value.supply) || null), supplies: supplyCostsFor_(p9List_(await listSupplies(env.DB, { includeInactive: true }), "supplies")) });
    }
    // "How supplies are used": per piece (and per 1,000 stitches for embroidery), by decoration type or product.
    if (body.action === "listSupplyUsage") {
      const got = await p9Call_(() => listSupplyUsage(env.DB));
      if (got.reply) return got.reply;
      return jsonResponse({ status: "ok", usage: p9List_(got.value, "usage") });
    }
    if (body.action === "saveSupplyUsage") {
      if (!Array.isArray(body.rows)) return jsonResponse({ status: "error", message: "The rows must be a list." }, 400);
      const got = await p9Call_(() => saveSupplyUsage(env.DB, body.rows));
      if (got.reply) return got.reply;
      const usage = p9List_(got.value && (Array.isArray(got.value) || got.value.usage) ? got.value : await listSupplyUsage(env.DB), "usage");
      audit({ orgId: null, orderId: null, action: "supply.usage_set", detail: { rules: usage.length } });
      return jsonResponse({ status: "ok", usage });
    }

    // ---- Phase 9: staff time --------------------------------------------------------------------------------------
    // Clock in / out and "am I in?" are always the signed-in user's own (time.clock). Timesheets are everyone's
    // (time.manage). Hourly rates and labor cost go only to costs.view (timeCostsFor_). Off unless switched on.
    if (["clockIn", "clockOut", "myTimeStatus", "listTimeEntries", "getTimesheet", "saveTimeEntry", "voidTimeEntry"].includes(body.action) && !timeClockOn_()) return timeClockOff_();
    if (body.action === "clockIn" || body.action === "clockOut" || body.action === "myTimeStatus") {
      const userId = actorUserId_();
      if (!userId) return jsonResponse({ status: "error", message: "Sign in as yourself to use the time clock." }, 400);
      if (body.action !== "myTimeStatus") {
        const at = new Date().toISOString();
        const got = await p9Call_(() => body.action === "clockIn" ? clockIn(env.DB, { userId, at, note: String(body.note || "").trim().slice(0, 200) }) : clockOut(env.DB, { userId, at }));
        if (got.reply) return got.reply;
        audit({ orgId: null, orderId: null, action: body.action === "clockIn" ? "time.clocked_in" : "time.clocked_out", detail: { userId } });
      }
      const got = await p9Call_(() => myTimeStatus(env.DB, userId));
      if (got.reply) return got.reply;
      return jsonResponse({ status: "ok", time: timeCostsFor_(got.value) });
    }
    if (body.action === "listTimeEntries" || body.action === "getTimesheet") {
      const from = String(body.from || ""), to = String(body.to || "");
      if (!p9Day_(from) || !p9Day_(to) || to < from) return jsonResponse({ status: "error", message: "Pick the dates as YYYY-MM-DD, the first on or before the last." }, 400);
      if (p9AddDays_(from, 366) < to) return jsonResponse({ status: "error", message: "Up to a year at a time." }, 400);
      const f = { from, to };
      if (body.userId != null && body.userId !== "") { f.userId = Number(body.userId); if (!Number.isInteger(f.userId) || f.userId < 1) return jsonResponse({ status: "error", message: "Pick a user from the list." }, 400); }
      const got = await p9Call_(() => body.action === "getTimesheet" ? getTimesheet(env.DB, f) : listTimeEntries(env.DB, f));
      if (got.reply) return got.reply;
      // Timesheets: { from, to, days, people, totals } per person per day; entries: the list itself.
      if (body.action === "getTimesheet") return jsonResponse({ status: "ok", timesheet: timeCostsFor_(got.value) });
      return jsonResponse({ status: "ok", entries: timeCostsFor_(p9List_(got.value, "entries")) });
    }
    // A manager fixes an entry (its start, end and note) or voids it.
    if (body.action === "saveTimeEntry") {
      const v = p9Input_(body, "entry");
      delete v.rateCents;   // the rate is the person's when the entry closed (db.js), never typed here
      const got = await p9Call_(() => saveTimeEntry(env.DB, v, adminActor(request)));
      if (got.reply) return got.reply;
      audit({ orgId: null, orderId: null, action: "time.entry_saved", detail: { id: p9Id_(got.value) || Number(v.id) || null, startedAt: v.startedAt || null, endedAt: v.endedAt || null, note: String(v.note || "").slice(0, 200) } });
      return jsonResponse({ status: "ok", id: p9Id_(got.value) || Number(v.id) || null, entry: timeCostsFor_((got.value && got.value.entry) || null) });
    }
    if (body.action === "voidTimeEntry") {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id < 1) return jsonResponse({ status: "error", message: "Pick a time entry." }, 400);
      const got = await p9Call_(() => voidTimeEntry(env.DB, id, adminActor(request)));
      if (got.reply) return got.reply;
      audit({ orgId: null, orderId: null, action: "time.entry_voided", detail: { id } });
      return jsonResponse({ status: "ok" });
    }

    // ---- Phase 9: scanning and the job ticket ---------------------------------------------------------------------
    // findOrder: a scanned order number ("<orderId>" or "<orderId>/<itemId>") looked up across every shop → where it is,
    // so the Run order can open it on the Orders page. Exact case first, then any case (a scanner may shift letters).
    if (body.action === "findOrder") {
      const raw = String(body.orderId || "").trim();
      const orderId = raw.replace(/\/\d{1,12}$/, "");
      if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
      const row = await env.DB.prepare("SELECT orderId, orgId, placedAt FROM orders WHERE orderId = ? COLLATE NOCASE ORDER BY (orderId = ?) DESC LIMIT 1").bind(orderId, orderId).first();
      if (!row) return jsonResponse({ status: "error", message: "No order " + orderId + "." }, 404);
      return jsonResponse({ status: "ok", orderId: row.orderId, orgId: row.orgId, placedAt: row.placedAt || "" });
    }
    // getJobTicket: everything a printed work order shows — the order (shop, customer, dates, due, rush) and each live
    // line (product, colour, size and qty, decorations by location, their designs with stitch counts and thread colours,
    // customer-owned, personalization) — and the barcode texts: "<orderId>" for the order, "<orderId>/<itemId>" a line.
    // No prices or costs.
    if (body.action === "getJobTicket") {
      const orderId = String(body.orderId || "");
      if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
      const o = await getOrderById(env.DB, orderId);
      if (!o || (body.org && String(body.org) !== o.orgId)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
      return jsonResponse({ status: "ok", ticket: await jobTicket_(o) });
    }

    // ---- Designs sent to an outside digitizer, and what it cost (migrations/0118) ----
    if (body.action === "listDigitizingJobs") {
      const orderId = body.orderId ? String(body.orderId) : "";
      const estimateId = body.estimateId === undefined || body.estimateId === null || body.estimateId === "" ? null : Number(body.estimateId);
      if (estimateId !== null && (!Number.isInteger(estimateId) || estimateId < 1)) return jsonResponse({ status: "error", message: "Pick a quote from the list." }, 400);
      if (!orderId && estimateId === null) return jsonResponse({ status: "error", message: "Pick an order or a quote." }, 400);
      const filter = orderId ? { orderId } : { estimateId };
      return jsonResponse({ status: "ok", jobs: digitizingFor_(await listDigitizingJobs(env.DB, filter)) });
    }
    if (body.action === "saveDigitizingJob") {
      const j = body.job && typeof body.job === "object" && !Array.isArray(body.job) ? body.job : null;
      if (!j) return jsonResponse({ status: "error", message: "Enter the job." }, 400);
      const text = (v) => typeof v === "string" ? v.trim() : "";
      const day = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) && !isNaN(Date.parse(v.trim() + "T00:00:00Z")) && new Date(v.trim() + "T00:00:00Z").toISOString().slice(0, 10) === v.trim();
      if (!text(j.name)) return jsonResponse({ status: "error", message: "Say what was sent (its name)." }, 400);
      if (text(j.name).length > 200) return jsonResponse({ status: "error", message: "The name is up to 200 characters." }, 400);
      if (typeof j.vendor === "string" && j.vendor.trim().length > 120) return jsonResponse({ status: "error", message: "The vendor is up to 120 characters." }, 400);
      if (!day(j.sentAt)) return jsonResponse({ status: "error", message: "Enter the day it was sent, like 2026-12-31." }, 400);
      if (j.returnedAt != null && j.returnedAt !== "" && !day(j.returnedAt)) return jsonResponse({ status: "error", message: "Enter the day it came back, like 2026-12-31, or leave it empty." }, 400);
      if (day(j.returnedAt) && j.returnedAt.trim() < j.sentAt.trim()) return jsonResponse({ status: "error", message: "It can't come back before it was sent." }, 400);
      if (j.costCents !== undefined && j.costCents !== null && j.costCents !== "" && (!Number.isInteger(Number(j.costCents)) || Number(j.costCents) < 0 || Number(j.costCents) > 100000000))
        return jsonResponse({ status: "error", message: "The cost is whole cents from $0 to $1,000,000." }, 400);
      if (j.orderId && !(await getOrderById(env.DB, String(j.orderId)))) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
      // Recording the cost as an expense is an expense: it needs Expenses (Edit) and Bookkeeping, and a closed month refuses it.
      const wantsExpense = j.recordExpense === true && Number(j.costCents) > 0;
      if (wantsExpense) {
        if (!can_("finance.expenses", "edit")) return forbidden_("Your role can't record an expense. Untick “Record the cost as an expense”, or ask an admin.");
        if (!featureOn("bookkeeping")) return featureOffResponse("bookkeeping", featureLabel_("bookkeeping"));
      }
      { const locked = await periodGuard(body); if (locked) return locked; }
      const before = j.id ? (await listDigitizingJobs(env.DB, j.orderId ? { orderId: String(j.orderId) } : { estimateId: Number(j.estimateId) })).find(x => Number(x.id) === Number(j.id)) || null : null;
      let saved;
      try { saved = await saveDigitizingJob(env.DB, j, { by: adminActor(request) }); }
      catch (e) { if (e && e.userFacing) return jsonResponse({ status: "error", message: e.message }, 400); throw e; }
      const id = typeof saved === "number" ? saved : saved && (saved.id || (saved.job && saved.job.id)) || null;
      audit({ orgId: null, orderId: j.orderId ? String(j.orderId) : null, action: before ? "digitizing.updated" : "digitizing.sent",
        detail: { id, name: text(j.name), vendor: text(j.vendor), sentAt: text(j.sentAt), returnedAt: text(j.returnedAt) || null, costCents: Number(j.costCents) || 0, expenseRecorded: wantsExpense,
          ...(j.estimateId ? { estimateId: Number(j.estimateId) } : {}) } });
      const filter = j.orderId ? { orderId: String(j.orderId) } : j.estimateId ? { estimateId: Number(j.estimateId) } : null;
      return jsonResponse({ status: "ok", id, ...(filter ? { jobs: digitizingFor_(await listDigitizingJobs(env.DB, filter)) } : {}) });
    }
    if (body.action === "deleteDigitizingJob") {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id < 1) return jsonResponse({ status: "error", message: "Pick a digitizing job." }, 400);
      try { await deleteDigitizingJob(env.DB, id); }
      catch (e) {
        if (e && (e.userFacing || e.message === "Delete its expense first")) return jsonResponse({ status: "error", message: e.message }, 409);
        throw e;
      }
      audit({ orgId: null, orderId: body.orderId ? String(body.orderId) : null, action: "digitizing.deleted", detail: { id } });
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "listDesigns") {
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      return jsonResponse({ status: "ok", designs: await listDesigns(env.DB, body.org) });
    }

    if (body.action === "getDesign") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a design." }, 400);
      const design = await getDesign(env.DB, id);
      if (!design) return jsonResponse({ status: "error", message: "That design wasn't found." }, 404);
      const versions = await listDesignVersions(env.DB, id);
      return jsonResponse({ status: "ok", design, versions });
    }

    if (body.action === "saveDesign") {
      const d = body.design || {};
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      if (!String(d.name || "").trim()) return jsonResponse({ status: "error", message: "Enter a name." }, 400);
      const before = d.id ? await getDesign(env.DB, d.id) : null;
      let id;
      try { id = await saveDesign(env.DB, body.org, d); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
      // Making a design global (every shop) or shop-only again is worth a trail (migrations/0033).
      const after = await getDesign(env.DB, id);
      if (after && after.isGlobal !== (before ? before.isGlobal : false))
        audit({ orgId: body.org, orderId: null, action: after.isGlobal ? "design.made_global" : "design.made_shop_only",
          detail: { designId: id, name: after.name, homeOrgId: after.orgId } });
      return jsonResponse({ status: "ok", id });
    }

    if (body.action === "deleteDesign") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a design." }, 400);
      let gone;
      try { gone = await deleteDesign(env.DB, id); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
      await deleteDesignsFiles_(env, gone && gone.unusedFileKeys);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "setProductDesign") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      await setProductDesign(env.DB, body.org, body.productId, body.designId || null);
      return jsonResponse({ status: "ok" });
    }

    // What's missing in the catalog (⚠ markers on Manage catalog / Products / Designs).
    if (body.action === "getCatalogIssues") {
      return jsonResponse({ status: "ok", issues: await getCatalogIssues(env.DB, body.org || null) });
    }

    // "Ready to decorate": each product's linked blank, free stock per color + size (the Products list).
    if (body.action === "getBlankReadyCounts") {
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      return jsonResponse({ status: "ok", ready: await getBlankReadyByOrg(env.DB, body.org) });
    }

    // A product's designs in run order, one MAIN (migrations/0032).
    if (body.action === "listProductDesigns") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      return jsonResponse({ status: "ok", designs: await listProductDesigns(env.DB, body.org, body.productId) });
    }
    if (body.action === "setProductDesigns") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      const before = await listProductDesigns(env.DB, body.org, body.productId);
      try { await setProductDesigns(env.DB, body.org, body.productId, body.designs); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 400); }
      const after = await listProductDesigns(env.DB, body.org, body.productId);
      audit({ orgId: body.org, orderId: null, action: "product.designs_set", detail: { productId: body.productId,
        from: before.map(d => ({ designId: d.designId, placement: d.placement, isMain: d.isMain })),
        to: after.map(d => ({ designId: d.designId, placement: d.placement, isMain: d.isMain })) } });
      return jsonResponse({ status: "ok", designs: after });
    }

    // The order-specific design for a typed-in-personalization line (migrations/0032).
    if (body.action === "getOrderItemDesigns") {
      const itemId = Number(body.itemId);
      if (!itemId) return jsonResponse({ status: "error", message: "Pick a line." }, 400);
      return jsonResponse({ status: "ok", designs: await listOrderItemDesigns(env.DB, itemId) });
    }
    if (body.action === "saveOrderItemDesign") {
      const itemId = Number(body.itemId);
      if (!itemId) return jsonResponse({ status: "error", message: "Pick a line." }, 400);
      if (!/^order-files\/\d+\/[a-z0-9]{1,32}\.[a-z0-9]{1,10}$/.test(String(body.machineFileKey || ""))) return jsonResponse({ status: "error", message: "Pick a machine file." }, 400);
      if (body.designFileKey && !/^order-files\/\d+\/[a-z0-9]{1,32}\.[a-z0-9]{1,10}$/.test(String(body.designFileKey))) return jsonResponse({ status: "error", message: "That design file isn't valid." }, 400);
      const item = await getOrderItemById(env.DB, itemId);
      if (!item) return jsonResponse({ status: "error", message: "That line wasn't found." }, 404);
      // Which location of the line it's for (migrations/0055): one carrying the customer's own stitched
      // design, or '' for the line's one design (a typed-in name).
      const location = body.location == null ? "" : String(body.location);
      if (location && !((item.config && item.config.locations) || []).some(l => l && l.custom && l.kind === "embroidery" && String(l.location) === location))
        return jsonResponse({ status: "error", message: "That location doesn't have the customer's design on this item." }, 400);
      const id = await addOrderItemDesign(env.DB, itemId, { ...body, location });
      audit({ orgId: body.org || null, orderId: item.orderId || null, action: "order.item_design_uploaded",
        detail: { itemId, ...(location ? { location } : {}), machineFileName: body.machineFileName || "", threads: (body.threadColors || []).length } });
      return jsonResponse({ status: "ok", id });
    }

    // Records the files already uploaded to R2 via /api/design, plus this version's thread-color map and
    // notes. The upload and the DB write are two separate requests, same split as receipt.js's callers.
    // Only the machine file is required: the editable design file is optional (not every shop has it).
    if (body.action === "saveDesignVersion") {
      const designId = Number(body.designId);
      if (!designId) return jsonResponse({ status: "error", message: "Pick a design." }, 400);
      if (!String(body.machineFileKey || "").trim()) return jsonResponse({ status: "error", message: "Pick a machine file." }, 400);
      const id = await addDesignVersion(env.DB, designId, body);
      return jsonResponse({ status: "ok", id });
    }

    if (body.action === "updateDesignVersionColors") {
      const versionId = Number(body.versionId);
      if (!versionId) return jsonResponse({ status: "error", message: "Pick a design version." }, 400);
      await updateDesignVersionThreads(env.DB, versionId, Array.isArray(body.threadColors) ? body.threadColors : []);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "getOrderItemFiles") {
      const itemId = Number(body.itemId);
      if (!itemId) return jsonResponse({ status: "error", message: "Pick a line." }, 400);
      return jsonResponse({ status: "ok", files: await getOrderItemFiles(env.DB, itemId) });
    }

    if (body.action === "saveOrderItemFile") {
      const itemId = Number(body.itemId);
      if (!itemId) return jsonResponse({ status: "error", message: "Pick a line." }, 400);
      if (!String(body.fileKey || "").trim()) return jsonResponse({ status: "error", message: "Pick a file." }, 400);
      // A file added here is the shop's; only placing an order records a customer's (migrations/0054).
      const id = await addOrderItemFile(env.DB, itemId, { ...body, uploadedBy: "admin" });
      return jsonResponse({ status: "ok", id });
    }

    if (body.action === "deleteOrderItemFile") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a file." }, 400);
      // The customer's own design is what the line is made from (its copy of its options names it), so it stays.
      const f = await env.DB.prepare("SELECT uploadedBy FROM order_item_files WHERE id=?").bind(id).first();
      if (f && f.uploadedBy === "customer") return jsonResponse({ status: "error", message: "The customer's own design can't be deleted — it's what this item is made from." }, 409);
      const gone = await deleteOrderItemFile(env.DB, id);
      await deleteDesignsFiles_(env, gone && gone.unusedFileKeys);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "listMachines") {
      return listAnswer_("machines", "machines");
    }

    if (body.action === "getMachine") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a machine." }, 400);
      const machine = await getMachine(env.DB, id);
      if (!machine) return jsonResponse({ status: "error", message: "That machine wasn't found." }, 404);
      return jsonResponse({ status: "ok", machine });
    }

    if (body.action === "saveMachine") {
      const m = body.machine || {};
      if (!String(m.name || "").trim()) return jsonResponse({ status: "error", message: "Enter a name." }, 400);
      if (!m.needleCount || Number(m.needleCount) <= 0) return jsonResponse({ status: "error", message: "The needle count must be more than 0." }, 400);
      const id = await saveMachine(env.DB, m);
      return jsonResponse({ status: "ok", id });
    }

    if (body.action === "deleteMachine") {
      const id = Number(body.id);
      if (!id) return jsonResponse({ status: "error", message: "Pick a machine." }, 400);
      await deleteMachine(env.DB, id);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "setMachineHoop") {
      const machineId = Number(body.machineId);
      if (!machineId) return jsonResponse({ status: "error", message: "Pick a machine." }, 400);
      await setMachineHoop(env.DB, machineId, body.hoopId ?? null);
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "setMachineNeedle") {
      const machineId = Number(body.machineId), needle = Number(body.needle);
      if (!machineId || !needle) return jsonResponse({ status: "error", message: "Pick a machine and a needle." }, 400);
      await setMachineNeedle(env.DB, machineId, needle, body.threadId ?? null);
      return jsonResponse({ status: "ok" });
    }

    // The scanner (local agent's UDP discovery) reports what MACs are present at what IPs; this
    // matches them against stored machines by MAC and refreshes each one's IP + verifiedAt. Called
    // both from the Scan screen and from the auto-rediscovery that runs before a list/upload when a
    // machine's verifiedAt is stale. Returns the full, updated machine list so the client can act
    // on the fresh IPs immediately.
    if (body.action === "recordMachineDiscovery") {
      await recordMachineDiscovery(env.DB, body.discovered || []);
      return withList_({ status: "ok" }, "machines", "machines");
    }

    if (body.action === "getProductionQueue") {
      return jsonResponse({ status: "ok", queue: await getProductionQueue(env.DB), waitingOnBlanks: await getOrdersAwaitingBlanks(env.DB), paidUnrun: await getPaidUnrunOrders(env.DB),
        needleSizes: await listNeedleSizes(env.DB) });
    }

    // Marks ONE physical piece of a line item manufactured (per-piece, so a qty>1 line can be run
    // across machines and finished independently) — consumes one blank and bumps the line's
    // manufacturedQty; the order-level manufacturedAt is stamped only once every active line is
    // fully made (markItemPieceManufactured). If a machine was agreed on, its mounted hoop is
    // brought up to date with what was just run. The needle LOADOUT is deliberately NOT written:
    // a design's threadColors is a colour SEQUENCE, not a map of which physical needle holds which
    // colour, so the operator maintains the loadout on the Machines screen and readiness matches
    // colours to whatever needles actually carry them.
    if (body.action === "markManufacturedOnMachine") {
      if (!body.org || !body.orderId || !body.itemId) return jsonResponse({ status: "error", message: "Pick a shop, an order and a line." }, 400);
      let res;
      try { res = await markItemPieceManufactured(env.DB, body.orderId, Number(body.itemId)); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "It wasn't marked manufactured." }, 400); }
      audit({ orgId: body.org, orderId: body.orderId, action: "order.piece_manufactured",
        detail: { itemId: Number(body.itemId), orderComplete: !!res.orderComplete } });
      const machineId = Number(body.machineId) || 0;
      // The piece is marked made either way; changing a machine's mounted hoop is the Machines screen's (Edit).
      // Without it the hoop is left as it is and the answer says so.
      let hoopIgnored = false;
      if (machineId && body.hoopId !== undefined) {
        if (can_("production.machines", "edit")) {
          await setMachineHoop(env.DB, machineId, body.hoopId);
          audit({ orgId: body.org, orderId: body.orderId, action: "machine.run_update",
            detail: { machineId, hoopId: body.hoopId ?? null } });
        } else hoopIgnored = true;
      }
      return jsonResponse({ status: "ok", orderComplete: !!res.orderComplete, ...(hoopIgnored ? { hoopIgnored: true } : {}) });
    }

    // ---- Run tracking (migrations/0030) -----------------------------------
    if (body.action === "listAbortReasons") {
      return jsonResponse({ status: "ok", reasons: await listAbortReasons(env.DB) });
    }
    if (body.action === "saveAbortReason") {
      const r = body.reason || {};
      if (!String(r.label || "").trim()) return jsonResponse({ status: "error", message: "Enter a label." }, 400);
      if (r.id) await updateAbortReason(env.DB, r.id, r); else await createAbortReason(env.DB, r);
      audit({ orgId: null, orderId: null, action: "abort_reason." + (r.id ? "updated" : "created"), detail: { label: r.label } });
      return jsonResponse({ status: "ok", reasons: await listAbortReasons(env.DB) });
    }
    if (body.action === "deleteAbortReason") {
      await deleteAbortReason(env.DB, body.id);
      audit({ orgId: null, orderId: null, action: "abort_reason.deleted", detail: { id: Number(body.id) } });
      return jsonResponse({ status: "ok", reasons: await listAbortReasons(env.DB) });
    }
    if (body.action === "listActiveRuns") {
      return jsonResponse({ status: "ok", activeRuns: await listActiveRuns(env.DB) });
    }
    if (body.action === "startRun") {
      if (!body.org || !body.orderId || !body.itemId) return jsonResponse({ status: "error", message: "Pick a shop, an order and a line." }, 400);
      let started;
      try { started = await startHooping(env.DB, { orgId: body.org, orderId: body.orderId, itemId: Number(body.itemId), machineId: body.machineId,
        pieceNo: body.pieceNo, stepNo: body.stepNo, hoopId: body.hoopId }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The job didn't start." }, 400); }
      const runId = typeof started === "number" ? started : started.runId;
      audit({ orgId: body.org, orderId: body.orderId, action: "run.started", detail: { runId, itemId: Number(body.itemId), machineId: body.machineId ?? null,
        pieceNo: started.pieceNo ?? null, stepNo: started.stepNo ?? null } });
      await jobTime_("start", { orderId: String(body.orderId), itemId: Number(body.itemId), runId });   // time on the job (phase 9)
      return jsonResponse({ status: "ok", runId, pieceNo: started.pieceNo ?? null, stepNo: started.stepNo ?? null });
    }
    // What the finish prompt shows first: this run's start, and the design's usual time on this machine.
    if (body.action === "getRunStats") {
      if (!body.runId) return jsonResponse({ status: "error", message: "Pick a run." }, 400);
      try { return jsonResponse({ status: "ok", stats: await getRunStats(env.DB, Number(body.runId)), issueKinds: RUN_ISSUE_KINDS }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "That run wasn't found." }, 404); }
    }
    if (body.action === "completeRun") {
      if (!body.runId) return jsonResponse({ status: "error", message: "Pick a run." }, 400);
      let res;
      // issues / issueNote / finishedAt come from the finish prompt (migrations/0046); all optional.
      try { res = await completeProductionRun(env.DB, Number(body.runId), { issues: body.issues, issueNote: body.issueNote, finishedAt: body.finishedAt,
        readStitches: stitchReader_(env), actor: adminActor(request) }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The job wasn't finished." }, 400); }
      audit({ orgId: body.org || null, orderId: body.orderId || null, action: "run.completed", detail: { runId: Number(body.runId),
        pieceNo: res.pieceNo ?? null, stepNo: res.stepNo ?? null, pieceComplete: !!res.pieceComplete, orderComplete: !!res.orderComplete,
        ...(Object.keys(res.issues || {}).length ? { issues: res.issues } : {}), ...(res.issueNote ? { issueNote: res.issueNote } : {}),
        ...(res.counted ? { stitches: res.counted.stitches, seconds: res.counted.seconds } : {}) } });
      await jobTime_("stop", { runId: Number(body.runId) });   // the run's time ends (phase 9)
      return jsonResponse({ status: "ok", orderComplete: !!res.orderComplete, pieceComplete: !!res.pieceComplete,
        pieceNo: res.pieceNo ?? null, nextStepNo: res.nextStepNo ?? null, counted: res.counted || null });
    }
    // "Mark done (no timing)" for one hooping of one piece (pieceNo omitted = a new piece).
    if (body.action === "markHoopingDone") {
      if (!body.org || !body.orderId || !body.itemId) return jsonResponse({ status: "error", message: "Pick a shop, an order and a line." }, 400);
      // When it was done (untimed — default now): it has to fit the order's dates, and may finish the order.
      const when = actionTime(body);
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      if (when) { const bad = stageTimeError(await getOrderDates(env.DB, String(body.orderId)), "manufactured", when.at); if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409); }
      { const locked = await periodGuard(body); if (locked) return locked; }
      let res;
      try { res = await markHoopingDone(env.DB, { orgId: body.org, orderId: body.orderId, itemId: Number(body.itemId), machineId: body.machineId,
        pieceNo: body.pieceNo, stepNo: body.stepNo, hoopId: body.hoopId, readStitches: stitchReader_(env), actor: adminActor(request), at: when ? when.at : null }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "It wasn't marked done." }, 400); }
      audit({ orgId: body.org, orderId: body.orderId, action: "run.hooping_marked_done", detail: { itemId: Number(body.itemId),
        pieceNo: res.pieceNo, stepNo: res.stepNo, pieceComplete: !!res.pieceComplete, orderComplete: !!res.orderComplete, machineId: body.machineId ?? null,
        ...(res.counted ? { stitches: res.counted.stitches, seconds: res.counted.seconds, estimated: res.counted.estimated } : {}) } });
      return jsonResponse({ status: "ok", orderComplete: !!res.orderComplete, pieceComplete: !!res.pieceComplete, pieceNo: res.pieceNo, nextStepNo: res.nextStepNo ?? null,
        counted: res.counted || null });
    }
    if (body.action === "abortRun") {
      if (!body.runId) return jsonResponse({ status: "error", message: "Pick a run." }, 400);
      // How many stitches it got through (optional, migrations/0071): blank = none.
      const hasStitches = body.stitchesRun !== undefined && body.stitchesRun !== null && body.stitchesRun !== "";
      if (hasStitches && cleanStitchCount(body.stitchesRun) == null) return jsonResponse({ status: "error", message: "The stitches run must be a whole number." }, 400);
      let res;
      try { res = await abortProductionRun(env.DB, Number(body.runId), { abortReasonId: body.abortReasonId, abortNote: body.abortNote,
        stitchesRun: hasStitches ? body.stitchesRun : null, actor: adminActor(request) }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message || "The job wasn't aborted." }, 400); }
      audit({ orgId: body.org || null, orderId: body.orderId || null, action: "run.aborted", detail: { runId: Number(body.runId), abortReasonId: body.abortReasonId ?? null, abortNote: body.abortNote || "",
        ...(res && res.counted ? { stitches: res.counted.stitches, seconds: res.counted.seconds } : {}) } });
      await jobTime_("stop", { runId: Number(body.runId) });   // time spent counts, even on an aborted run (phase 9)
      return jsonResponse({ status: "ok", counted: (res && res.counted) || null });
    }
    // ---- Machine counters & maintenance (migrations/0071) -------------------
    // A reading typed from the machine's display (and optionally its run hours).
    if (body.action === "setMachineStitchCount") {
      const machineId = Number(body.machineId);
      if (!machineId) return jsonResponse({ status: "error", message: "Pick a machine." }, 400);
      let r;
      try { r = await setMachineStitchCount(env.DB, machineId, { reading: body.reading, runHours: body.runHours, note: body.note, actor: adminActor(request) }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, /not found|wasn't found/i.test(e.message) ? 404 : 400); }
      audit({ orgId: null, orderId: null, action: "machine.counter_reading", detail: { machineId, from: r.before, to: { stitchCount: r.stitchCount, runSeconds: r.runSeconds }, note: body.note || "" } });
      return withList_({ status: "ok", ...r }, "machines", "machines");
    }
    if (body.action === "listMaintenanceTasks") {
      return jsonResponse({ status: "ok", tasks: await listMaintenanceTasks(env.DB, body.machineId ? Number(body.machineId) : null) });
    }
    if (body.action === "saveMaintenanceTask") {
      const t = body.task || {};
      let id;
      try { id = await saveMaintenanceTask(env.DB, t); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, /not found|wasn't found/i.test(e.message) ? 404 : 400); }
      audit({ orgId: null, orderId: null, action: "machine.maintenance_task_saved", detail: { id, machineId: t.machineId ?? null, name: t.name || "",
        everyHours: t.everyHours ?? null, everyStitches: t.everyStitches ?? null, active: t.active !== false, created: !t.id } });
      return withList_({ status: "ok", id }, "machines", "machines");
    }
    if (body.action === "deleteMaintenanceTask") {
      let gone;
      try { gone = await deleteMaintenanceTask(env.DB, Number(body.taskId)); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, 404); }
      audit({ orgId: null, orderId: null, action: "machine.maintenance_task_deleted", detail: { id: gone.id, machineId: gone.machineId, name: gone.name } });
      return withList_({ status: "ok" }, "machines", "machines");
    }
    if (body.action === "recordMaintenance") {
      let r;
      try { r = await recordMaintenance(env.DB, { machineId: body.machineId, taskId: body.taskId, name: body.name, note: body.note, doneAt: body.doneAt, actor: adminActor(request) }); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, /not found|wasn't found/i.test(e.message) ? 404 : 400); }
      audit({ orgId: null, orderId: null, action: "machine.maintenance_done", detail: { machineId: Number(body.machineId), taskId: body.taskId ? Number(body.taskId) : null,
        task: r.taskName, doneAt: r.doneAt, stitchCountAt: r.stitchCountAt, runSecondsAt: r.runSecondsAt, note: body.note || "" } });
      return withList_({ status: "ok", entry: r }, "machines", "machines");
    }
    if (body.action === "getMaintenanceLog") {
      return jsonResponse({ status: "ok", ...(await getMaintenanceLog(env.DB, { machineId: body.machineId, from: body.from, to: body.to })),
        tasks: await listMaintenanceTasks(env.DB, body.machineId ? Number(body.machineId) : null) });
    }
    // A stitch count typed in for a design version (or an order design, `kind: "order"`) whose file can't be read.
    if (body.action === "setDesignVersionStitches") {
      const id = Number(body.versionId);
      if (!id) return jsonResponse({ status: "error", message: "Pick a design version." }, 400);
      let r;
      try { r = await setDesignStitchCount(env.DB, body.kind === "order" ? "order_item_designs" : "design_versions", id, body.stitchCount); }
      catch (e) { return jsonResponse({ status: "error", message: e.message }, /not found|wasn't found/i.test(e.message) ? 404 : 400); }
      audit({ orgId: body.org || null, orderId: null, action: "design.stitch_count_set", detail: { versionId: id, kind: body.kind === "order" ? "order" : "version", ...r } });
      return jsonResponse({ status: "ok", stitchCount: r.to });
    }
    // Reads the stitch count of every design file that has none yet (DST / DSB), a batch at a time.
    if (body.action === "fillDesignStitchCounts") {
      const read = stitchReader_(env);
      if (!read) return jsonResponse({ status: "error", message: "The designs bucket isn't set up here." }, 503);
      const todo = await listDesignsMissingStitches(env.DB, 40);
      let filled = 0, unreadable = 0;
      for (const d of todo) {
        let n = null;
        try { n = cleanStitchCount(await read(d)); } catch (e) { n = null; }
        if (n == null) { unreadable++; continue; }
        await setDesignStitchCount(env.DB, d.table, d.id, n); filled++;
      }
      return jsonResponse({ status: "ok", checked: todo.length, filled, unreadable, more: todo.length >= 40 && filled > 0 });
    }

    // The Run times report. `before` ({startedAt, id} of the last run shown): the run log's next page only (Load older).
    if (body.action === "getRunReportByDesign") {
      const before = body.before && typeof body.before === "object" ? { startedAt: String(body.before.startedAt || ""), id: Number(body.before.id) } : null;
      return jsonResponse({ status: "ok", report: await getRunReportByDesign(env.DB, { from: body.from, to: body.to, before }) });
    }

    if (body.action === "importThreadChart") {
      const rows = Array.isArray(body.rows) ? body.rows.slice(0, 5000) : [];
      if (!rows.length) return jsonResponse({ status: "error", message: "There are no rows to import." }, 400);
      for (const r of rows) {
        if (r.colorHex && !/^[0-9a-fA-F]{6}$/.test(r.colorHex)) return jsonResponse({ status: "error", message: `The color for ${r.brand || "?"} ${r.code || "?"} must be a 6-digit hex code, like FF0000.` }, 400);
      }
      const result = await importThreadChart(env.DB, rows);
      audit({ orgId: null, orderId: null, action: "threads.imported", detail: { count: rows.length, created: result.created, updated: result.updated } });
      return withList_({ status: "ok", ...result }, "threads", "threads");
    }

    // ---- Inventory movements & COGS (migrations/0009) ----------------------
    if (body.action === "receiveBlanks" || body.action === "receiveBlankOrder") {
      const locked = await periodGuard(body); if (locked) return locked;
    }
    if (body.action === "receiveBlankOrder") {
      // Blanks → Receive order: several blank types + R&D / personal parts in
      // one go — the same flow as Reconcile → Create… → Blank purchase.
      const bad = (message) => jsonResponse({ status: "error", message }, 400);
      const date = String(body.receivedAt || "");
      if (!isRealDay(date)) return bad("Enter a date like 2026-12-31.");
      if (date > await latestToday_()) return bad("The date can't be in the future.");
      const paidPersonally = body.paidPersonally === true;
      // Without Bookkeeping there are no accounts to pay from, and the R&D / personal parts (an
      // expense and an owner draw) can't be recorded: the order is received as stock only.
      const books = featureOn("bookkeeping");
      if (!books && (Number(body.rdAmount) > 0 || Number(body.personalAmount) > 0)) {
        return jsonResponse({ status: "error", feature: "bookkeeping", message: "The R&D / testing and personal parts are recorded as an expense and an owner draw, which need Bookkeeping. It is turned off — turn it on under Settings → Global settings → Features, or receive only the blanks." }, 403);
      }
      let accountId = null;
      if (!paidPersonally && (books || body.accountId)) {
        const acct = body.accountId ? await getAccount(env.DB, body.accountId) : null;
        if (!acct || !acct.active) return bad("Choose what it was paid from.");
        accountId = acct.id;
      }
      if (body.receiptKey && !/^receipts\/\d{4}\/[a-z0-9]{32}\.(jpg|png|webp|pdf)$/.test(String(body.receiptKey))) {
        return bad("That receipt isn't valid.");
      }
      const plan = await planBlankOrder_(body);
      if (plan.error) return bad(plan.error);
      if (!plan.groups.length && !plan.rdTotal && !(plan.personalTotal && !paidPersonally)) return bad("There's nothing to record. Enter blanks or an R&D part.");
      if (body.orderTotal != null && body.orderTotal !== "" && Math.round(Number(body.orderTotal) * 100) !== plan.totalCents) {
        return bad(`The parts add up to $${(plan.totalCents / 100).toFixed(2)}, but the order total is $${Number(body.orderTotal).toFixed(2)}.`);
      }
      // Recorded once per Save of the form (requestKeyOf): the same request again — a retry after a dropped answer,
      // or after a failure part-way — writes only what is missing, and is answered like the first.
      const { keys, parts, wrote } = await commitBlankOrder_(plan, { date, accountId, paidPersonally, fallbackName: "Blank order", source: { blankOrder: true },
        requestKey: requestKeyOf(body, "blankOrder") });
      if (wrote) audit({ orgId: null, orderId: null, action: "inventory.order_received", detail: { date, accountId, paidPersonally, keys, parts, total: plan.totalCents / 100 } });
      // The received blanks' average cost moved: products using them that are now below a pricing target.
      const belowTarget = await belowForBlanks_(plan.groups.map(g => g.blankId));
      return withList_({ status: "ok", parts, total: plan.totalCents / 100, belowTarget }, "blanks", "blanks", blankCostsFor_);
    }
    if (body.action === "receiveBlanks") {
      const blankId = Number(body.blankId);
      const lines = Array.isArray(body.lines) ? body.lines.filter(l => Number(l.qty) > 0) : [];
      if (!blankId || !lines.length) return jsonResponse({ status: "error", message: "Enter a quantity for at least one size." }, 400);
      if (lines.some(l => !(Number(l.unitCost) >= 0) || !Number.isInteger(Number(l.qty)) || Number(l.qty) > 10000)) {
        return jsonResponse({ status: "error", message: "Quantities must be whole numbers and costs zero or more." }, 400);
      }
      const receivedAt = body.receivedAt && isRealDay(body.receivedAt) ? dayStamp_(body.receivedAt) : undefined;
      const vendor = String(body.vendor || "").trim(), vendorRef = String(body.vendorRef || "").trim();
      const vendorChargedTax = body.vendorChargedTax === true;
      const paidPersonally = body.paidPersonally === true;
      let accountId = null;
      if (!paidPersonally && body.accountId) {
        const acct = await getAccount(env.DB, body.accountId);
        if (!acct || !acct.active) return jsonResponse({ status: "error", message: "Choose an active account." }, 400);
        accountId = acct.id;
      }
      // Shipping & other costs are added to the blanks' cost (landed cost),
      // spread over the sizes by value.
      const extraCost = Number(body.extraCost || 0);
      if (!(extraCost >= 0) || extraCost > 100000) return jsonResponse({ status: "error", message: "Shipping & other costs must be zero or more." }, 400);
      const landed = extraCost > 0
        ? landedCostLines(lines.map(l => ({ color: l.color || "", size: l.size, qty: Number(l.qty), cents: Number(l.qty) * Math.round(Number(l.unitCost) * 100) })), Math.round(extraCost * 100))
        : lines;
      // Recorded once per Save of the form (requestKeyOf — migrations/0107): the same request again writes nothing more.
      const requestKey = requestKeyOf(body, "receiveBlanks");
      const { written } = await receiveBlanksOnce(env.DB, { blankId, lines: landed, vendor, vendorRef, receivedAt, vendorChargedTax, accountId, paidPersonally,
        receiptGroup: await receiptGroupFor_(requestKey), requestKey,
        note: extraCost ? `Received (landed cost incl. $${extraCost.toFixed(2)} shipping & other costs)` : "Received" });
      if (written) audit({ orgId: null, orderId: null, action: "inventory.received", detail: { blankId, lines, extraCost, vendor, vendorRef, receivedAt: receivedAt || null, vendorChargedTax } });
      return withList_({ status: "ok" }, "blanks", "blanks", blankCostsFor_);
    }
    if (body.action === "writeOffBlanks") {
      const locked = await periodGuard(body); if (locked) return locked;
      const blankId = Number(body.blankId), qty = Number(body.qty), size = String(body.size || "");
      if (!blankId || !Number.isInteger(qty) || qty <= 0) return jsonResponse({ status: "error", message: "Enter how many to write off." }, 400);
      // Omitted color falls back to the blank's legacy scalar color (single-color blanks).
      const color = body.color != null ? String(body.color)
        : ((await env.DB.prepare("SELECT color FROM blanks WHERE id=?").bind(blankId).first()) || {}).color || "";
      const sizeRow = await env.DB.prepare("SELECT quantity FROM blank_sizes WHERE blankId=? AND color=? AND size=?").bind(blankId, color, size).first();
      if (!sizeRow) return jsonResponse({ status: "error", message: "Choose a size on file for this blank." }, 400);
      if (qty > sizeRow.quantity) return jsonResponse({ status: "error", message: `There are only ${sizeRow.quantity} on hand in that size.` }, 400);
      let occurredAt;
      if (body.occurredAt) {
        if (!isRealDay(body.occurredAt)) return jsonResponse({ status: "error", message: "Enter a date like 2026-12-31." }, 400);
        if (body.occurredAt > await latestToday_()) return jsonResponse({ status: "error", message: "The date can't be in the future." }, 400);
        occurredAt = dayStamp_(body.occurredAt);
      }
      const note = String(body.note || "Write-off").trim().slice(0, 300);
      // The reason (migrations/0060) — testing use is reported apart from damage and loss. An older page
      // that sends only the note gets the reason worked out from it.
      const reason = WRITEOFF_REASONS.includes(body.reason) ? body.reason
        : /test|sample|scrap/i.test(note) ? "testing" : /damage/i.test(note) ? "damaged" : /lost|miscount/i.test(note) ? "lost" : "other";
      await writeOffBlanks(env.DB, { blankId, color, size, qty, note, occurredAt, reason });
      audit({ orgId: null, orderId: null, action: "inventory.written_off", detail: { blankId, color, size, qty, note, reason, occurredAt: occurredAt || null } });
      return withList_({ status: "ok" }, "blanks", "blanks", blankCostsFor_);
    }
    // Count stock (blanks): each row's counted number, recorded as a correction for the difference
    // (setBlankCounts). rows: [{blankId, color, size, counted, onHand}] — one row from a row's Correct count,
    // many from Correct all remaining differences, at most COUNT_ROWS_MAX a request (the window sends more in
    // groups). A row that fails (its stock changed since the window read it) comes back in `failed`; the rest
    // still apply, in one batch, with one audit entry for the group.
    if (body.action === "countBlankStock") {
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (!rows.length) return jsonResponse({ status: "error", message: "There's nothing to correct." }, 400);
      if (rows.length > COUNT_ROWS_MAX) return jsonResponse({ status: "error", message: `That's too many rows at once. Send up to ${COUNT_ROWS_MAX}.` }, 400);
      if (rows.some(r => !r || !Number(r.blankId) || !Number.isInteger(Number(r.counted)) || Number(r.counted) < 0))
        return jsonResponse({ status: "error", message: "Enter a whole count of 0 or more on every row." }, 400);
      const when = actionTime(body);
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      { const locked = await periodGuard(body); if (locked) return locked; }
      const note = String(body.note || "").trim().slice(0, 200), done = [], failed = [];
      const list = rows.map(r => ({ blankId: Number(r.blankId), color: String(r.color ?? ""), size: String(r.size ?? ""), counted: Number(r.counted), onHand: Number(r.onHand) }));
      (await setBlankCounts(env.DB, list, { note, at: when ? when.at : null })).forEach((x, i) => {
        if (x.error) failed.push({ ...list[i], error: x.error }); else if (x.delta) done.push({ ...list[i], delta: x.delta });
      });
      if (done.length) audit({ orgId: null, orderId: null, action: "inventory.counted", detail: { rows: done, ...(note ? { note } : {}), occurredAt: when ? when.at : null } });
      return withList_({ status: "ok", corrected: done, failed }, "blanks", "blanks", blankCostsFor_);
    }
    if (body.action === "getBlankMovements") {
      return jsonResponse({ status: "ok", movements: movementCostsFor_(await getBlankMovements(env.DB, Number(body.blankId)), "inventory.blanks") });
    }
    if (body.action === "voidInventoryMovement") {
      const locked = await periodGuard(body); if (locked) return locked;
      const movementId = Number(body.movementId);
      if (!movementId || !Number.isInteger(movementId)) return jsonResponse({ status: "error", message: "That stock entry isn't valid." }, 400);
      const mv = await getInventoryMovementById(env.DB, movementId);
      if (!mv) return jsonResponse({ status: "error", message: "That entry wasn't found." }, 404);
      if (mv.voidedAt) return jsonResponse({ status: "error", message: "That entry is already voided." }, 400);
      if (!["purchase", "adjust", "writeoff"].includes(mv.kind)) {
        return jsonResponse({ status: "error", message: "This entry was generated automatically (from an order) and can't be voided here — fix the order instead." }, 400);
      }
      const reason = String(body.reason || "Entered by mistake").trim().slice(0, 300);
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "inventory.movement_voided",
        detail: { movementId, blankId: mv.blankId, blankName: mv.blankName, size: mv.size, qtyDelta: mv.qtyDelta, unitCost: mv.unitCost,
          kind: mv.kind, vendor: mv.vendor, vendorRef: mv.vendorRef, occurredAt: mv.occurredAt, reason } });
      if (auditErr) return auditErr;
      await voidInventoryMovement(env.DB, movementId, reason);
      return withList_({ status: "ok", movements: await getBlankMovements(env.DB, mv.blankId) }, "blanks", "blanks", blankCostsFor_);
    }
    // Undo a void: the entry counts again. Same guards as voiding (closed months, audit written first).
    if (body.action === "restoreInventoryMovement") {
      const locked = await periodGuard(body); if (locked) return locked;
      const movementId = Number(body.movementId);
      if (!movementId || !Number.isInteger(movementId)) return jsonResponse({ status: "error", message: "That stock entry isn't valid." }, 400);
      const mv = await getInventoryMovementById(env.DB, movementId);
      if (!mv) return jsonResponse({ status: "error", message: "That entry wasn't found." }, 404);
      const blocker = await getInventoryRestoreBlocker(env.DB, mv);
      if (blocker) return jsonResponse({ status: "error", message: blocker }, mv.voidedAt ? 409 : 400);
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "inventory.movement_restored",
        detail: { movementId, blankId: mv.blankId, blankName: mv.blankName, size: mv.size, qtyDelta: mv.qtyDelta, unitCost: mv.unitCost,
          kind: mv.kind, vendor: mv.vendor, vendorRef: mv.vendorRef, occurredAt: mv.occurredAt, wasVoidedAt: mv.voidedAt, wasVoidReason: mv.voidReason } });
      if (auditErr) return auditErr;
      const restored = await restoreInventoryMovement(env.DB, movementId);
      if (!restored) return jsonResponse({ status: "error", message: "That entry was just changed — reload the history and try again." }, 409);
      return withList_({ status: "ok", movements: await getBlankMovements(env.DB, mv.blankId) }, "blanks", "blanks", blankCostsFor_);
    }
    if (body.action === "previewBlankCatchUp") {
      const plan = await planBlankCatchUp(env.DB);
      const closed = new Set(), tz = await bizZone_();
      // The use is dated when the order was made (a date and time): the business's month of it, as the books count it.
      for (const l of plan.lines) { const m = monthOf(l.useDate, tz); if (!closed.has(m) && await isMonthClosed(env.DB, m)) closed.add(m); }
      return jsonResponse(stripCosts_({ status: "ok", lines: plan.lines.map(l => ({ ...l, unitCost: l.unitCostCents / 100, cost: l.costCents / 100, oldCost: l.oldCostCents == null ? null : l.oldCostCents / 100,
        locked: closed.has(monthOf(l.useDate, tz)) })),
        totalUnits: plan.totalUnits, total: plan.totalCents / 100, replacedEstimate: plan.replacedEstimateCents / 100, shortLines: plan.shortLines }, "inventory.blanks", "catchUp"));
    }
    if (body.action === "applyBlankCatchUp") {
      const ids = Array.isArray(body.itemIds) ? body.itemIds.map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 1000) : [];
      if (!ids.length) return jsonResponse({ status: "error", message: "Tick at least one order line." }, 400);
      const plan = await planBlankCatchUp(env.DB);
      const chosen = plan.lines.filter(l => ids.includes(l.itemId));
      if (!chosen.length) return jsonResponse({ status: "error", message: "There's nothing to apply. Those lines were already done or no longer qualify." }, 400);
      const tz = await bizZone_();
      for (const m of [...new Set(chosen.map(l => monthOf(l.useDate, tz)))]) {
        if (await isMonthClosed(env.DB, m)) {
          const label = new Date(m + "-15T12:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
          return jsonResponse({ status: "error", message: `${label} is closed (already filed). Reopen it under Periods & Export, or untick those lines.` }, 409);
        }
      }
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "inventory.catch_up",
        detail: { lines: chosen.map(l => ({ itemId: l.itemId, orderId: l.orderId, blankId: l.blankId, blankSize: l.blankSize, qty: l.qty, unitCostCents: l.unitCostCents, oldCostCents: l.oldCostCents, useDate: l.useDate })) } });
      if (auditErr) return auditErr;
      const r = await applyBlankCatchUp(env.DB, chosen.map(l => l.itemId));
      return withList_({ status: "ok", applied: r.applied.length, totalUnits: r.totalUnits, total: r.totalCents / 100 }, "blanks", "blanks", blankCostsFor_);
    }
    // Use transfers for past orders: made lines that never took their transfers out of stock (planTransferCatchUp).
    // The preview plans every line; the apply re-plans exactly the ticked ones, so the later uses it re-costs match them.
    // `uses` ({itemId: [transferId, …]}) names the ticked transfers of each line; `itemIds` alone takes all of a line's.
    if (body.action === "previewTransferCatchUp" || body.action === "applyTransferCatchUp") {
      const preview = body.action === "previewTransferCatchUp";
      let ids = null, pick = null;
      const posInt = (n) => Number.isInteger(n) && n > 0;
      if (!preview) {
        if (body.uses && typeof body.uses === "object" && !Array.isArray(body.uses)) {
          pick = new Map();
          for (const [k, v] of Object.entries(body.uses).slice(0, 1000)) {
            const tids = Array.isArray(v) ? v.map(Number).filter(posInt).slice(0, 50) : [];
            if (posInt(Number(k)) && tids.length) pick.set(Number(k), new Set(tids));
          }
          ids = [...pick.keys()];
        } else ids = Array.isArray(body.itemIds) ? body.itemIds.map(Number).filter(posInt).slice(0, 1000) : [];
        if (!ids.length) return jsonResponse({ status: "error", message: "Tick at least one order line." }, 400);
      }
      const plan = await planTransferCatchUp(env.DB, ids, pick);
      const money = (c) => c / 100;
      if (preview) return jsonResponse(stripCosts_({ status: "ok",
        lines: plan.lines.map(l => ({ ...l, cost: money(l.costCents), uses: l.uses.map(u => ({ ...u, unitCost: money(u.unitCostCents) })) })),
        totalUnits: plan.totalUnits, total: money(plan.totalCents), shortLines: plan.shortLines,
        recostLines: plan.recostLines, recostTotal: money(plan.recostCents), skippedClosed: plan.skippedClosed, skippedFinished: plan.skippedFinished }, "inventory.transfers", "catchUp"));
      if (!plan.lines.length) return jsonResponse({ status: "error", message: "There's nothing to apply. Those lines were already done or no longer qualify." }, 400);
      const locked = plan.lines.find(l => l.locked);
      if (locked) {
        const label = new Date(monthOf(locked.useDate) + "-15T12:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
        return jsonResponse({ status: "error", message: `${label} is closed (already filed). Reopen it under Periods & Export, or untick those lines.` }, 409);
      }
      const auditErr = await auditStrict({ orgId: null, orderId: null, action: "transfer.catch_up",
        detail: { lines: plan.lines.map(l => ({ itemId: l.itemId, orderId: l.orderId, source: l.source, useDate: l.useDate,
          uses: l.uses.map(u => ({ transferId: u.transferId, qty: u.qty, unitCostCents: u.unitCostCents, added: u.added })) })),
          recost: plan.recost.map(c => ({ movementId: c.movementId, itemId: c.itemId, oldUnit: c.oldUnit, newUnit: c.newUnit, qty: c.qty })) } });
      if (auditErr) return auditErr;
      const r = await applyTransferCatchUp(env.DB, plan);
      return jsonResponse({ status: "ok", applied: r.applied, totalUnits: r.totalUnits, total: money(r.totalCents), recostLines: r.recostLines, recostTotal: money(r.recostCents) });
    }
    if (body.action === "getInventoryReport") {
      const dateFrom = String(body.dateFrom || ""), dateTo = String(body.dateTo || "");
      if (!isRealDay(dateFrom) || !isRealDay(dateTo)) {
        return jsonResponse({ status: "error", message: "The dates must be like 2026-12-31." }, 400);
      }
      // Beginning inventory = end of the day before dateFrom; ending = end of dateTo (the business's days).
      const { fromIso, toIso } = await businessRange_(env.DB, dateFrom, dateTo);
      const dayBefore = new Date(Date.parse(fromIso) - 1).toISOString();
      // COGS goes by each order's sale date (Global settings → Bookkeeping); stock goes down when the order is
      // made. What sits between the two — used on orders not sold yet — is `notYetSold` at each end.
      const basis = await getSaleDateBasis(env.DB);
      // Each history (blanks, transfers, finished stock, costs not yet sold) is read once for both ends.
      const ends = [dayBefore, toIso];
      const [[beginning, ending], cogs, taxedResale, [tBeginning, tEnding], tCogs, [fBeginning, fEnding], [nysBeg, nysEnd]] = await Promise.all([
        getInventoryValuations(env.DB, ends),
        getCogsReport(env.DB, fromIso, toIso, { basis }),
        getTaxedResalePurchases(env.DB, fromIso, toIso),
        getTransferValuations(env.DB, ends),
        getTransferCogs(env.DB, fromIso, toIso, { basis }),
        getFinishedGoodsValuations(env.DB, ends),
        getOrderCostsNotYetSoldAt(env.DB, ends, { basis }),
      ]);
      const sum = (k) => Math.round(cogs.rows.reduce((a, r) => a + (r[k] || 0) * 100, 0)) / 100;
      const tsum = (k) => Math.round(tCogs.reduce((a, r) => a + r[k] * 100, 0)) / 100;
      // Transfer-sheet inventory is a parallel section (migrations/0036), same beginning/purchases −
      // COGS − write-offs = ending shape as blanks.
      const transfers = { beginning: tBeginning, ending: tEnding, cogs: tCogs,
        notYetSold: { beginning: nysBeg.transfersCents / 100, ending: nysEnd.transfersCents / 100 },
        totals: { cogs: tsum("cogs"), purchases: tsum("purchases"), writeoffs: tsum("writeoffs"), toFinished: tsum("toFinished") } };
      // The three inventory groups (migrations/0060): blanks for sale, blanks for testing / shop use, and
      // finished stock. Their roll-forward — beginning + purchases + corrections − COGS (on blanks and
      // finished stock; estimates have no stock movement, so they're left out) − write-offs = ending. Blanks
      // decorated into finished stock move between groups and net to $0. `check` is what doesn't add up
      // (a few cents of average-cost rounding is normal; more means stock went below zero somewhere).
      const totals = { cogs: sum("cogs"), estimatedPart: sum("estimatedPart"), purchases: sum("purchases"), writeoffs: sum("writeoffs"),
        cogsBlanks: sum("cogsBlanks"), cogsFinished: sum("cogsFinished"), writeoffsTesting: sum("writeoffsTesting"),
        writeoffsDamagedLost: sum("writeoffsDamagedLost"), writeoffsOther: sum("writeoffsOther"), toFinished: sum("toFinished"), corrections: sum("corrections") };
      const c = (x) => Math.round(Number(x || 0) * 100);
      // Blanks and finished stock used on orders not sold yet (notYetSold) count with the stock they came
      // from, so beginning + purchases − COGS − write-offs still equals ending.
      const nysB = nysBeg.blanksCents + nysBeg.finishedCents, nysE = nysEnd.blanksCents + nysEnd.finishedCents;
      const begAll = c(beginning.value) + c(fBeginning.value) + nysB, endAll = c(ending.value) + c(fEnding.value) + nysE;
      // Transfers used making finished stock (migrations/0081) come INTO this roll-forward from the transfer section.
      totals.transfersToFinished = transfers.totals.toFinished;
      const rollForward = { beginning: begAll / 100, ending: endAll / 100,
        check: (begAll + c(totals.purchases) + c(totals.corrections) + c(totals.transfersToFinished) - c(totals.cogsBlanks) - c(totals.cogsFinished) - c(totals.writeoffs) - endAll) / 100 };
      const groups = {
        forSale: { beginning: beginning.groups.forSale, ending: ending.groups.forSale },
        testing: { beginning: beginning.groups.testing, ending: ending.groups.testing },
        finished: { beginning: { units: fBeginning.units, value: fBeginning.value }, ending: { units: fEnding.units, value: fEnding.value } },
      };
      return jsonResponse({ status: "ok", dateFrom, dateTo, beginning, ending, cogs, taxedResale, transfers,
        finished: { beginning: fBeginning, ending: fEnding }, groups, rollForward, totals, saleDate: basis,
        notYetSold: { beginning: nysB / 100, ending: nysE / 100 } });
    }

    if (body.action === "getBlankLinks") {
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      const links = await getBlankLinks(env.DB, body.org);
      return jsonResponse({ status: "ok", links });
    }

    if (body.action === "setBlankLink") {
      const { org, productId, productColor, productSize, blankId, blankColor, blankSize } = body;
      if (!org || !productId || !blankId) return jsonResponse({ status: "error", message: "Pick a shop, a product and a blank." }, 400);
      // MAP (migrations/0070): a link may not put one of the product's prices below the blank's minimum advertised
      // price. Compared before / after, so a size that was already below MAP doesn't block linking another one.
      const mapCheck = async () => {
        const x = (await analyzePricing(env.DB, { orgId: org, productId: String(productId) }).catch(() => ({ products: [] }))).products[0] || { rows: [], mapProblems: [] };
        return { keys: new Set(x.rows.filter(r => r.flags.includes("map")).map(r => r.group + "|" + r.size)), problems: x.mapProblems || [] };
      };
      const before = await mapCheck();
      const prev = await env.DB.prepare("SELECT blankId, blankColor, blankSize FROM product_blank_links WHERE orgId=? AND productId=? AND productColor=? AND productSize=?")
        .bind(org, productId, String(productColor || ""), productSize || "").first();
      await setBlankLink(env.DB, org, productId, String(productColor || ""), productSize || "", Number(blankId), String(blankColor || ""), blankSize || "");
      const after = await mapCheck();
      if ([...after.keys].some(k => !before.keys.has(k))) {
        // Put the link back as it was.
        if (prev) await setBlankLink(env.DB, org, productId, String(productColor || ""), productSize || "", Number(prev.blankId), prev.blankColor || "", prev.blankSize || "");
        else await deleteBlankLink(env.DB, org, productId, String(productColor || ""), productSize || "");
        const why = after.problems.filter(t => !before.problems.includes(t)).join("; ") || "a price would be below this blank's MAP";
        return jsonResponse({ status: "error", code: "belowMap", message: `Not linked — ${why}. Raise the price first.` }, 409);
      }
      return jsonResponse({ status: "ok" });
    }

    // All of one product's link changes at once (the product form's Save): `set` [{productColor, productSize, blankId,
    // blankColor, blankSize}] and `remove` [{productColor, productSize}], written in one batch with ONE MAP check
    // before and after (setBlankLink above runs it per link). A change that would newly put a price below MAP puts
    // the product's links back exactly as they were and is refused.
    if (body.action === "saveBlankLinks") {
      const org = String(body.org || ""), productId = String(body.productId || "");
      if (!org || !productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      const set = Array.isArray(body.set) ? body.set : [], remove = Array.isArray(body.remove) ? body.remove : [];
      if (set.length + remove.length > 5000) return jsonResponse({ status: "error", message: "Too many links in one save." }, 400);
      const clean = (l) => ({ productColor: String((l && l.productColor) || "").slice(0, 80), productSize: String((l && l.productSize) || "").slice(0, 20),
        blankId: Number(l && l.blankId) || 0, blankColor: String((l && l.blankColor) || "").slice(0, 80), blankSize: String((l && l.blankSize) || "").slice(0, 20) });
      const sets = set.map(clean), removes = remove.map(clean);
      if (sets.some(l => !l.blankId)) return jsonResponse({ status: "error", message: "Every link needs a blank." }, 400);
      // Removing a link is a deletion (deleteBlankLink): Full on Blanks. Refused whole, before anything is written.
      if (removes.length && !can_("inventory.blanks", "full")) return forbidden_("Removing a product's blank link needs Full access to Blanks. Ask an admin, or link it to another blank.");
      if (!sets.length && !removes.length) return jsonResponse({ status: "ok", saved: 0, removed: 0 });
      const mapCheck = async () => {
        const x = (await analyzePricing(env.DB, { orgId: org, productId }).catch(() => ({ products: [] }))).products[0] || { rows: [], mapProblems: [] };
        return { keys: new Set(x.rows.filter(r => r.flags.includes("map")).map(r => r.group + "|" + r.size)), problems: x.mapProblems || [] };
      };
      const before = await mapCheck();
      const { results: prev } = await env.DB.prepare("SELECT productColor, productSize, blankId, blankColor, blankSize FROM product_blank_links WHERE orgId=? AND productId=?").bind(org, productId).all();
      const upsert = (l) => env.DB.prepare(`INSERT INTO product_blank_links (orgId, productId, productColor, productSize, blankId, blankColor, blankSize) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (orgId, productId, productColor, productSize) DO UPDATE SET blankId=excluded.blankId, blankColor=excluded.blankColor, blankSize=excluded.blankSize`)
        .bind(org, productId, l.productColor, l.productSize, Number(l.blankId), String(l.blankColor || ""), String(l.blankSize || ""));
      const del = (l) => env.DB.prepare("DELETE FROM product_blank_links WHERE orgId=? AND productId=? AND productColor=? AND productSize=?").bind(org, productId, l.productColor, l.productSize);
      await env.DB.batch([...removes.map(del), ...sets.map(upsert)]);
      const after = await mapCheck();
      if ([...after.keys].some(k => !before.keys.has(k))) {
        await env.DB.batch([env.DB.prepare("DELETE FROM product_blank_links WHERE orgId=? AND productId=?").bind(org, productId), ...prev.map(upsert)]);
        const why = after.problems.filter(t => !before.problems.includes(t)).join("; ") || "a price would be below a blank's MAP";
        return jsonResponse({ status: "error", code: "belowMap", message: `Not saved — ${why}. Raise the price first.` }, 409);
      }
      return jsonResponse({ status: "ok", saved: sets.length, removed: removes.length });
    }

    if (body.action === "deleteBlankLink") {
      const { org, productId, productColor, productSize } = body;
      if (!org || !productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      await deleteBlankLink(env.DB, org, productId, String(productColor || ""), productSize || "");
      return jsonResponse({ status: "ok" });
    }

    if (body.action === "mergeBlanks") {
      const targetId = Number(body.targetId);
      const sourceIds = Array.isArray(body.sourceIds) ? body.sourceIds.map(Number).filter(Boolean) : [];
      if (!targetId || !sourceIds.length) return jsonResponse({ status: "error", message: "Pick a target blank and at least one to merge in." }, 400);
      const before = await getAllBlanks(env.DB, { includeArchived: true });
      const names = before.filter(b => sourceIds.includes(b.id)).map(b => b.name || b.brand);
      const result = await mergeBlanks(env.DB, { targetId, sourceIds });
      audit({ orgId: null, orderId: null, action: "inventory.blanks_merged", detail: { targetId, sourceIds, mergedNames: names } });
      return withList_({ status: "ok", ...result }, "blanks", "blanks", blankCostsFor_);
    }

    // Finished stock (migrations/0060). getReadyToShip: the shop's AVAILABLE counts (what its site shows),
    // and with a productId that product's full picture for the Stock window (getFinishedStock). The pieces set aside
    // are read once for both.
    if (body.action === "getReadyToShip") {
      if (!body.org) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
      const held = await getFinishedSetAside(env.DB, body.org);
      const stock = await getReadyToShipByOrg(env.DB, body.org, { held });
      const finished = body.productId ? await getFinishedStock(env.DB, body.org, String(body.productId), { held }) : undefined;
      return jsonResponse({ status: "ok", stock, finished: stripCosts_(finished, "inventory.blanks", "stock") });
    }

    // Stock window → Correct count: the counted number, recorded as a correction (setFinishedCount).
    // A product with choices names its combination: `color` + `picks`, or `variant` (one already in stock).
    if (body.action === "setReadyToShipQty") {
      const combo = stockComboArgs_(body); if (combo.error) return jsonResponse({ status: "error", message: combo.error }, 400);
      const { org, productId, size, quantity } = body;
      if (!org || !productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      if (quantity == null || !Number.isInteger(Number(quantity)) || Number(quantity) < 0) return jsonResponse({ status: "error", message: "Enter a whole count of 0 or more." }, 400);
      const when = actionTime(body);
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      { const locked = await periodGuard(body); if (locked) return locked; }
      let r;
      try { r = await setFinishedCount(env.DB, { orgId: org, productId: String(productId), size: size ?? "", quantity: Number(quantity), note: body.note, at: when ? when.at : null, ...combo.args }); }
      catch (e) { if (e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
      if (r.delta) audit({ orgId: org, orderId: null, action: "inventory.finished_counted", detail: { productId, size: size ?? "", ...(r.variantLabel ? { combination: r.variantLabel } : {}), quantity: Number(quantity), delta: r.delta } });
      return jsonResponse({ status: "ok", delta: r.delta });
    }

    // Stock window → Make for stock: blanks decorated into finished pieces (makeForStock).
    if (body.action === "makeForStock") {
      const locked = await periodGuard(body); if (locked) return locked;
      const combo = stockComboArgs_(body); if (combo.error) return jsonResponse({ status: "error", message: combo.error }, 400);
      const { org, productId, size } = body, qty = Number(body.qty);
      if (!org || !productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      if (!Number.isInteger(qty) || qty <= 0 || qty > 10000) return jsonResponse({ status: "error", message: "Enter how many were made." }, 400);
      // When they were made: a date and time (or a bare date = that day), default now.
      const when = actionTime(body, "occurredAt");
      if (when && when.error) return jsonResponse({ status: "error", message: when.error }, 400);
      const occurredAt = when ? when.at : undefined;
      let r;
      try { r = await makeForStock(env.DB, { orgId: org, productId: String(productId), size: size ?? "", qty, occurredAt, ...combo.args }); }
      catch (e) { if (e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
      if (!r.claimed) return jsonResponse({ status: "error", message: "Those blanks were just used by something else — reopen the Stock window and try again." }, 409);
      audit({ orgId: org, orderId: null, action: "inventory.made_for_stock", detail: { productId, size: size ?? "", ...(r.variantLabel ? { combination: r.variantLabel } : {}), qty, unitCost: r.unitCost, blank: r.blank,
        ...(r.transfers.length ? { transfers: r.transfers.map(t => ({ transferId: t.transferId, name: t.name, used: t.used })) } : {}) } });
      return jsonResponse({ status: "ok", unitCost: r.unitCost, blank: r.blank, variant: r.variant, variantLabel: r.variantLabel, transfers: r.transfers });
    }

    if (body.action === "getFinishedGoodsMovements") {
      if (!body.org || !body.productId) return jsonResponse({ status: "error", message: "Pick a shop and a product." }, 400);
      return jsonResponse({ status: "ok", movements: stripCosts_(await getFinishedGoodsMovements(env.DB, body.org, String(body.productId)), "inventory.blanks", "stock") });
    }

    if (body.action === "voidFinishedGoodsMovement") {
      const locked = await periodGuard(body); if (locked) return locked;
      const reason = String(body.reason || "").trim();
      if (!body.movementId) return jsonResponse({ status: "error", message: "Pick a stock entry." }, 400);
      if (!reason) return jsonResponse({ status: "error", message: "Say why it's being voided." }, 400);
      let row;
      try { row = await voidFinishedGoodsMovement(env.DB, body.movementId, reason); }
      catch (e) { if (e.userFacing) return jsonResponse({ status: "error", message: e.message }, 409); throw e; }
      audit({ orgId: row.orgId, orderId: null, action: "inventory.finished_movement_voided", detail: { id: Number(row.id), kind: row.kind, productId: row.productId, size: row.size, qtyDelta: Number(row.qtyDelta), reason } });
      return jsonResponse({ status: "ok" });
    }
  }

  // ---- publish — bump the catalog version to invalidate the edge cache -------
  // Publish (migrations/0076): one shop ({org}), some ({orgs: [ids]}) or every shop (neither). Its current rows
  // become what shoppers see and orders are priced from; the cache version is bumped so the change shows at once.
  // At most PUBLISH_SHOPS_MAX shops a request — each takes a few queries, and one request may run only so many — so
  // "Publish all shops" sends them in groups (admin.js publishCatalog). The answer's publishState covers the shops
  // this request published; the page keeps the others' as it had them.
  if (body.action === "publish") {
    const denied = await requireAdmin(env, host, body.key, request, "Not available here.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const named = body.org ? [String(body.org)] : Array.isArray(body.orgs) ? [...new Set(body.orgs.map(String))] : null;
    const orgIds = named || (await getAllOrgs(env.DB)).map(o => o.orgId);
    if (orgIds.length > PUBLISH_SHOPS_MAX) return jsonResponse({ status: "error", message: `That's too many shops at once. Pick up to ${PUBLISH_SHOPS_MAX}.` }, 400);
    const published = [];
    for (const id of orgIds) { const r = await publishShop(env.DB, id, adminActor(request)); if (r) published.push(id); }
    if (named && !published.length) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
    const next = await bumpCatalogVersion(env.DB);
    invalidateCatalogVersionCache();
    audit({ orgId: body.org || null, orderId: null, action: "catalog.published", detail: { shops: published } });
    return jsonResponse({ status: "ok", version: next, published, publishState: await getPublishState(env.DB, published) });
  }

  // ---- Apply these prices (Brand rules → Show price impact): changes [{org, productId, group, size, price}] ----
  // All checked first; nothing is written if any is wrong. The products are drafts until each shop is published.
  if (body.action === "applyRulePrices") {
    const denied = await requireAdmin(env, host, body.key, request, "Not available here.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const list = Array.isArray(body.changes) ? body.changes.slice(0, 2000) : [];
    if (!list.length) return jsonResponse({ status: "error", message: "No prices to apply." }, 400);
    const byProduct = new Map();
    for (const c of list) { const k = String(c.org || "") + "\u0001" + String(c.productId || ""); (byProduct.get(k) || byProduct.set(k, []).get(k)).push(c); }
    // A dry run of every product first (applyProductPrices writes only when its own list is clean), then the real one.
    // Each price must be the one the SAVED price rule gives (MAP + the brand's rule, else the general one, worked out
    // here from the product's MAP as the window does), or that rounded up as the window offers: to the next whole
    // dollar or to .99. Brand approvals Edit applies the rule; it isn't a way to set any price (that's Products Edit).
    const rules = await getBrandRules(env.DB);
    const orgsAsked = [...new Set([...byProduct.keys()].map(k => k.split("\u0001")[0]))];
    const analysis = await analyzePricing(env.DB, orgsAsked.length === 1 ? { orgId: orgsAsked[0] } : {});
    const productOf = new Map(analysis.products.map(p => [p.orgId + "\u0001" + p.productId, p]));
    const groupKey = (g) => { const x = String(g || ""); return x === "Standard" ? "" : x; };   // "Standard" = the product's own prices
    const problems = [];
    for (const [k, cs] of byProduct) {
      const productId = k.split("\u0001")[1];
      const p = productOf.get(k);
      if (!p) { problems.push(`${productId || "?"}: no such product`); continue; }
      for (const c of cs) {
        const n = Number(c.price), group = groupKey(c.group), size = String(c.size || "");
        const where = `${p.name || productId}${group ? " " + group : ""}${size ? " " + size : ""}`;
        if (!Number.isFinite(n) || n < 0 || n > 10000) { problems.push(`${where}: not a price`); continue; }
        const row = p.rows.find(r => groupKey(r.group) === group && String(r.size || "") === size);
        if (!row) { problems.push(`${where}: ${p.rows.some(r => groupKey(r.group) === group) ? "the product doesn't sell that size" : "no such color price group"}`); continue; }
        const rule = row.map != null ? priceRuleFor_(rules, row.mapBrand) : null;
        if (!rule) { problems.push(`${where}: no price rule applies to it (no blank with a MAP, or no rule)`); continue; }
        const base = priceRuleMinCents_(Math.round(row.map * 100), rule);
        const allowed = [base, Math.ceil(base / 100) * 100, Math.ceil((base + 1) / 100) * 100 - 1];
        if (!allowed.includes(Math.round(n * 100))) problems.push(`${where}: $${n.toFixed(2)} isn't the saved price rule's price ($${(base / 100).toFixed(2)}, or that rounded up). Reload the price impact and try again`);
      }
    }
    if (problems.length) return jsonResponse({ status: "error", message: problems.slice(0, 5).join("; ") }, 400);
    const done = [], skipped = [];
    for (const [k, cs] of byProduct) {
      const [org, productId] = k.split("\u0001");
      const r = await applyProductPrices(env.DB, org, productId, cs);
      if (r.problems.length) { skipped.push(...r.problems); continue; }
      if (r.changed.length) {
        done.push({ org, productId, changed: r.changed });
        audit({ orgId: org, orderId: null, action: "product.prices_applied", detail: { productId, source: "price rule", changed: r.changed } });
      }
    }
    return jsonResponse({ status: "ok", products: done, prices: done.reduce((n, p) => n + p.changed.length, 0), skipped, publishState: await getPublishState(env.DB, [...new Set(done.map(p => p.org))]) });
  }

  // ---- Discard a shop's unpublished changes: back to what was last published (planDiscardShopChanges) ----
  if (body.action === "previewDiscardShopChanges" || body.action === "discardShopChanges") {
    const denied = await requireAdmin(env, host, body.key, request, "Not available here.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const org = String(body.org || "");
    if (body.action === "previewDiscardShopChanges") {
      const plan = await planDiscardShopChanges(env.DB, org);
      if (!plan) return jsonResponse({ status: "error", message: "This shop hasn't been published yet, so there's nothing to go back to." }, 409);
      const { snap, live, ...view } = plan;
      return jsonResponse({ status: "ok", plan: view });
    }
    const r = await discardShopChanges(env.DB, org);
    if (!r) return jsonResponse({ status: "error", message: "This shop hasn't been published yet, so there's nothing to go back to." }, 409);
    const { removedRows, ...res } = r;
    audit({ orgId: org, orderId: null, action: "catalog.changes_discarded", detail: { ...res, removedProducts: removedRows } });
    return jsonResponse({ status: "ok", ...res, publishState: await getPublishState(env.DB, [org]) });
  }

  // ---- sendDesignVerification — batch email design proofs to customers ---------
  if (body.action === "sendDesignVerification") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;

    const orderIds = Array.isArray(body.orderIds) ? body.orderIds.filter(id => ORDER_ID_RE.test(id)) : [];
    if (!orderIds.length) return jsonResponse({ status: "error", message: "None of those are order numbers." }, 400);
    // One request sends at most BULK_STAGE_MAX proofs (an email each); the admin sends a bigger selection in groups.
    if (body.orderIds.length > BULK_STAGE_MAX) {
      return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${BULK_STAGE_MAX}.` }, 400);
    }

    const message = String(body.message || "").trim().slice(0, 5000);
    if (!message) return jsonResponse({ status: "error", message: "Enter a message." }, 400);

    const imageUrls = Array.isArray(body.imageUrls)
      ? body.imageUrls.filter(u => typeof u === "string" && /^https?:\/\//i.test(u)).slice(0, 5)
      : [];
    // The desktop program: the customer can't open its pictures or a page on this computer, so the
    // pictures uploaded here go in the email as attachments, and the customer replies to it.
    const desktop = isDesktopEdition(env);
    const proof = desktop ? await proofAttachments_(env, imageUrls) : { linked: imageUrls, attachments: [] };
    if (proof.error) return jsonResponse({ status: "error", message: proof.error }, 400);

    let sent = 0, skipped = 0;
    const skippedReasons = [];

    // The orders in one read, and each of their shops once — not a full read of the order and its shop per email.
    const loaded = new Map((await getOrdersByIds(env.DB, orderIds)).map(o => [o.orderId, o]));
    const subdomains = new Map();
    await Promise.all([...new Set([...loaded.values()].map(o => o.orgId))].map(async (orgId) => {
      try { const org = await getOrgById(env.DB, orgId); subdomains.set(orgId, (org && org.subdomain) || ""); }
      catch (_) { subdomains.set(orgId, ""); }
    }));

    const toSend = [];
    for (const orderId of orderIds) {
      const order = loaded.get(orderId);
      if (!order) { skipped++; skippedReasons.push(orderId + ": not found"); continue; }
      if (!order.contact || !order.contact.includes("@")) {
        skipped++; skippedReasons.push(orderId + ": no email"); continue;
      }
      // The customer approves what will be stitched — so not before the typed-in names are digitized
      // and uploaded (migrations/0032), or an approval could land with nothing behind it.
      if (order.orderDesignsMissing > 0) {
        skipped++; skippedReasons.push(orderId + ": order design not uploaded yet"); continue;
      }

      const orgSubdomain = subdomains.get(order.orgId) || "";

      const token = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2))
        .replace(/[^a-z0-9]/gi, "").slice(0, 32).toLowerCase();

      const baseUrl = orgSubdomain
        ? `https://${orgSubdomain}.${rootDomain(env)}`
        : `https://${new URL(request.url).hostname}`;
      const verifyUrl = `${baseUrl}/?verify=${token}`;

      toSend.push({ order, orderId, token, verifyUrl });
    }
    // Every link is saved, together, before the first email goes.
    await createDesignVerifications(env.DB, toSend.map(({ order, orderId, token }) => ({ token, orgId: order.orgId, orderId, customerEmail: order.contact,
      customerName: order.customerName, message, imagesJson: JSON.stringify(imageUrls), sentAt: new Date().toISOString() })));

    for (const { order, orderId, verifyUrl } of toSend) {
      const emailSent = await sendDesignVerificationEmail(env, {
        customerName: order.customerName,
        customerEmail: order.contact,
        orderId,
        orgName: order.orgId,
        message,
        imageUrls: proof.linked,
        attachments: proof.attachments,
        verifyUrl: desktop ? "" : verifyUrl,
      });

      if (emailSent) sent++; else { skipped++; skippedReasons.push(orderId + ": email failed"); }
    }

    return jsonResponse({ status: "ok", sent, skipped, skippedReasons });
  }

  // The pictures for an emailed proof, in the desktop program: those stored here (R2_PUBLIC_BASE, the
  // IMAGES bucket) become attachments; any other https picture stays a link. At most 15 MB in all,
  // so the email stays inside what mailboxes accept (about 25 MB once encoded).
  async function proofAttachments_(env, urls) {
    const base = String(env.R2_PUBLIC_BASE || "").replace(/\/+$/, "") + "/";
    const attachments = [], linked = [];
    let total = 0;
    for (const u of urls) {
      if (!env.IMAGES || base === "/" || !u.startsWith(base)) { linked.push(u); continue; }
      const key = decodeURIComponent(u.slice(base.length).split(/[?#]/)[0]);
      const obj = await env.IMAGES.get(key);
      if (!obj) return { error: "A picture for the proof isn't stored any more: " + key + ". Upload it again." };
      const bytes = new Uint8Array(await obj.arrayBuffer());
      total += bytes.length;
      if (total > 15 * 1024 * 1024) return { error: "The pictures add up to more than 15 MB, too big for one email. Use smaller or fewer pictures." };
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const type = (obj.httpMetadata && obj.httpMetadata.contentType) || "image/jpeg";
      attachments.push({ filename: "proof-" + (attachments.length + 1) + "." + (type.split("/")[1] || "jpg").replace(/[^a-z0-9]/g, ""),
        contentType: type, contentBase64: btoa(bin), cid: "proof" + (attachments.length + 1) });
    }
    return { attachments, linked };
  }

  // A ship-from address's format, by Region: US ZIP and 2-letter state only in the US (elsewhere both
  // are free text), and an email that looks like one. "" when fine.
  function shipFromFormatError_(a, country) {
    if (country === "US" && a.zip && !/^\d{5}(-\d{4})?$/.test(String(a.zip).trim())) return "ZIP must be 5 digits (or ZIP+4)";
    if (country === "US" && a.state && !/^[A-Za-z]{2}$/.test(String(a.state).trim())) return "State must be a 2-letter code";
    if (a.email && !/^\S+@\S+\.\S+$/.test(String(a.email).trim())) return "That doesn't look like a valid email";
    return "";
  }

  // ---- listDesignVerifications — latest verification per order for an org -----
  if (body.action === "listDesignVerifications") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!env.DB) return jsonResponse({ status: "error", message: "The server isn't set up correctly." }, 500);
    const orgId = String(body.org || "").trim();
    if (!orgId) return jsonResponse({ status: "error", message: "Pick a shop first." }, 400);
    // The orders getOrders returns for the same dates (the page sends both), not the shop's whole history.
    const rows = await getLatestVerificationsByOrg(env.DB, orgId, { from: body.dateFrom, to: body.dateTo }, { limit: ORDERS_LIST_MAX + 1 });
    return jsonResponse({ status: "ok", verifications: proofsFor_(rows) });
  }

  // ---- setShippingInfo — admin adds/updates address + weight on an order ------
  if (body.action === "setShippingInfo") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    if (!env.DB) return jsonResponse({ status: "error", message: "The server isn't set up correctly." }, 500);

    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);

    const addr = body.shippingAddress;
    if (!addr || typeof addr !== "object") return jsonResponse({ status: "error", message: "Enter the shipping address." }, 400);

    // Whitelist + state-vs-ZIP check (the state decides sales tax; see cleanShippingAddress).
    // Outside the US (Region → country OTHER) the postal code and region are free text and the
    // address isn't stamped "US".
    const usFormats = (await getLocaleSettings(env.DB)).country === "US";
    const ac = cleanShippingAddress(usFormats ? { ...addr, country: addr.country || "US" } : addr, usFormats ? "US" : "OTHER");
    if (ac.error) return jsonResponse({ status: "error", message: ac.error }, 400);
    const sanitizedAddr = ac.address || {};
    if (!sanitizedAddr.line1 || !sanitizedAddr.city || !sanitizedAddr.zip) {
      return jsonResponse({ status: "error", message: usFormats ? "Enter the address's street, city and ZIP code." : "Enter the address's street, city and postal code." }, 400);
    }

    const totalWeightOz = Math.max(0, Number(body.totalWeightOz) || 0);
    const shippingCost = Math.max(0, Number(body.shippingCost) || 0);
    // Saving this form is the shop setting the order's shipping (at any amount, $0 included), so the
    // "Quote pending" note a quote-to-follow order was placed with never survives it.
    const shippingMethod = shownMethod_(String(body.shippingMethod || "").slice(0, 100));
    const parcelLength = Math.max(0, Number(body.parcelLength) || 0);
    const parcelWidth  = Math.max(0, Number(body.parcelWidth)  || 0);
    const parcelHeight = Math.max(0, Number(body.parcelHeight) || 0);
    // The label details (address, weight, box) are Shipping's; what the customer is charged is Payments'. A new
    // shipping charge, or a ship-to state that moves the sales tax, needs Payments too.
    if (!can_("orders.payments", "edit")) {
      const cur = await env.DB.prepare("SELECT shippingCostCents, shippingAddress FROM orders WHERE orderId=?").bind(orderId).first();
      if (cur) {
        let curAddr = null; try { curAddr = cur.shippingAddress ? JSON.parse(cur.shippingAddress) : null; } catch (e) { curAddr = null; }
        const curState = String((curAddr || {}).state || "").trim().toUpperCase();
        if (Math.round(shippingCost * 100) !== (Number(cur.shippingCostCents) || 0))
          return forbidden_("Your role can't change what the customer pays for shipping. Ask someone who handles payments.");
        if (String(sanitizedAddr.state || "").trim().toUpperCase() !== curState)
          return forbidden_("A different state changes the order's sales tax, so only someone who handles payments can change it.");
      }
    }

    await updateOrderShipping(env.DB, orderId, { shippingAddress: sanitizedAddr, totalWeightOz, shippingCost, shippingMethod, parcelLength, parcelWidth, parcelHeight });
    audit({ orgId: body.org || null, orderId, action: "order.shipping_set",
      detail: { shippingCost, shippingMethod, city: sanitizedAddr.city, state: sanitizedAddr.state } });
    return jsonResponse({ status: "ok", orderId, shippingAddress: sanitizedAddr, totalWeightOz, shippingCost, shippingMethod, parcelLength, parcelWidth, parcelHeight });
  }

  // ---- setShippingPaidAmount — admin manually corrects paid amount on an order -
  if (body.action === "setShippingPaidAmount") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }
    if (!env.DB) return jsonResponse({ status: "error", message: "The server isn't set up correctly." }, 500);
    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const amount = Math.max(0, Number(body.amount) || 0);
    await setShippingPaidAmount(env.DB, orderId, amount);
    return jsonResponse({ status: "ok", orderId, shippingPaidAmount: amount });
  }

  // ---- createShippingPaymentLink — Stripe session + email for shipping cost ---
  if (body.action === "createShippingPaymentLink") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!env.DB) return jsonResponse({ status: "error", message: "The server isn't set up correctly." }, 500);
    if (!env.STRIPE_SECRET_KEY) return jsonResponse({ status: "error", message: "Stripe isn't set up." }, 500);

    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);

    const order = await getOrderById(env.DB, orderId);
    if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (!order.contact || !order.contact.includes("@")) {
      return jsonResponse({ status: "error", message: "This order has no valid email address on file." }, 400);
    }
    // Prefer the client-supplied cost (avoids D1 cross-request read inconsistency when
    // setShippingInfo and createShippingPaymentLink are two back-to-back requests).
    const clientCost = body.shippingCost != null ? Math.max(0, Number(body.shippingCost) || 0) : null;
    const shippingCost = (clientCost != null && clientCost > 0) ? clientCost : order.shippingCost;
    if (!shippingCost || shippingCost <= 0) {
      return jsonResponse({ status: "error", message: "No shipping cost is set. Save a shipping rate first." }, 400);
    }

    // Only shipping that is still owed: what a code took off it and what was paid toward it come off, and it is never more
    // than the order owes in all (shipping is in the order's total, so an order paid in full has paid for it).
    if (order.voidedAt) return jsonResponse({ status: "error", message: "That order is voided." }, 409);
    const cents_ = (v) => Math.round((Number(v) || 0) * 100);
    const alreadyPaid = Number(order.shippingPaidAmount) || 0;
    const owingAmount = Math.min(cents_(shippingCost) - cents_(order.shippingDiscount) - cents_(alreadyPaid),
      cents_(order.balanceDue) + cents_(shippingCost) - cents_(order.shippingCost)) / 100;
    if (owingAmount <= 0) {
      return jsonResponse({ status: "error", message: "Nothing is owed for shipping on this order." }, 400);
    }

    // Build the success URL on the org's own subdomain
    let orgSubdomain = "";
    try {
      const org = await getOrgById(env.DB, order.orgId);
      if (org) orgSubdomain = org.subdomain || "";
    } catch (_) {}

    const origin = orgSubdomain
      ? `https://${orgSubdomain}.${rootDomain(env)}`
      : new URL(request.url).origin;
    const successUrl = origin + "/?stripe=success&orderId=" + encodeURIComponent(orderId) + "&org=" + encodeURIComponent(order.orgId);
    const cancelUrl  = origin + "/";

    const amountCents = Math.round(owingAmount * 100);
    const method = shownMethod_(order.shippingMethod) ? ` (${shownMethod_(order.shippingMethod)})` : "";
    const balanceNote = alreadyPaid > 0 ? ` — balance due ($${alreadyPaid.toFixed(2)} already paid)` : "";
    // The link lasts about a day, and a newer link (or the customer's own Pay by card) closes this one, so two
    // links for the order can't both be paid (db.js createCheckoutSession).
    const page = await createCheckoutSession(env, {
      orderId, orgId: order.orgId, amountCents, afterPaid: true, expiresInSec: CHECKOUT_LINK_SECONDS,
      name: "Shipping" + method, description: "Shipping for order " + orderId + balanceNote,
      // The webhook records it as shipping (resolveOrderRef + the type); refunds and disputes find it too.
      metadata: { type: "shipping_payment" }, customerEmail: order.contact, successUrl, cancelUrl,
    });
    if (page.error) return jsonResponse({ status: "error", message: "The payment page couldn't be opened: " + page.message }, page.error === "stripe" ? 500 : 409);
    const session = { url: page.url };

    const customBody = String(body.emailBody || "").trim().slice(0, 3000) || null;
    const emailSent = await sendShippingPaymentEmail(env, {
      customerName: order.customerName,
      customerEmail: order.contact,
      orderId,
      shippingCost: owingAmount,
      shippingMethod: shownMethod_(order.shippingMethod),
      paymentUrl: session.url,
      customBody,
    });

    return jsonResponse({ status: "ok", url: session.url, emailSent });
  }

  // ---- sendInvoice — email the customer a link to their invoice page -----------
  // The page (/?invoice=<token> on the shop's own address, functions/api/invoice.js) shows what's
  // owed, lets the customer choose how they'll get the order (unless `allowDelivery` is false) and
  // pay the balance. Sending again reuses the order's token, so an earlier email's link still works.
  // If the email can't be sent the invoice still exists — the answer carries the link to pass on.
  // ---- getInvoiceDocument — the desktop program's "Save invoice PDF…": the invoice as a printable
  // page (email.js invoiceDocument), which the program makes into a PDF and saves where it's asked.
  if (body.action === "getInvoiceDocument") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    if (!isDesktopEdition(env)) return jsonResponse({ status: "error", message: "Saving an invoice as a PDF is part of the desktop program." }, 400);
    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    { const no = invoiceDenied_(); if (no) return no; }
    const order = await getOrderById(env.DB, orderId);
    if (!order || (body.org && order.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (order.voidedAt) return jsonResponse({ status: "error", message: "This order was voided — there's nothing to invoice." }, 400);
    if (!(order.items || []).some(it => !it.cancelDate)) return jsonResponse({ status: "error", message: "Every item on this order is cancelled — there's nothing to invoice." }, 400);
    const org = await getOrgById(env.DB, order.orgId);
    return jsonResponse({ status: "ok", document: await invoiceDocument(env, order, { orgName: (org && org.name) || "" }) });
  }

  // ---- getOrderPdf — Orders → PDF: the order's invoice (something owed) or receipt (paid), drawn by
  // email.js orderPdf — the same PDF the customer's emails carry.
  if (body.action === "getOrderPdf") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    { const no = invoiceDenied_(); if (no) return no; }
    const order = await getOrderById(env.DB, orderId);
    if (!order || (body.org && order.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (!(order.items || []).some(it => !it.cancelDate)) return jsonResponse({ status: "error", message: "Every item on this order is cancelled — there's nothing to print." }, 400);
    const org = await getOrgById(env.DB, order.orgId);
    return jsonResponse({ status: "ok", file: await orderPdfFile(env, order, { orgName: (org && org.name) || "" }) });
  }

  if (body.action === "sendInvoice") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    { const no = invoiceDenied_(); if (no) return no; }
    let order = await getOrderById(env.DB, orderId);
    if (!order || (body.org && order.orgId !== body.org)) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    if (order.voidedAt) return jsonResponse({ status: "error", message: "This order was voided — there's nothing to invoice." }, 400);
    if (!(order.items || []).some(it => !it.cancelDate)) return jsonResponse({ status: "error", message: "Every item on this order is cancelled — there's nothing to invoice." }, 400);
    if (!(Number(order.balanceDue) > 0)) return jsonResponse({ status: "error", message: "This order is already paid in full." }, 400);
    // The address to send to: the one typed in the Send invoice window (which then becomes the
    // order's contact, so receipts and the shipped email reach the same person), else the order's.
    const typed = String(body.email || "").trim().slice(0, 200);
    const email = typed || String(order.contact || "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return jsonResponse({ status: "error", message: "Enter the customer's email address to send the invoice to." }, 400);
    if (typed && typed !== order.contact) { await updateOrderCustomerInfo(env.DB, orderId, { contact: typed }); order = await getOrderById(env.DB, orderId); }
    const org = await getOrgById(env.DB, order.orgId);
    if (!org) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
    // The desktop program isn't on the web, so its invoice has no page to open: the email carries
    // the whole invoice and how to pay, and the customer can't choose delivery online.
    const desktop = isDesktopEdition(env);
    const allowDelivery = !desktop && body.allowDelivery !== false;
    const newLink = body.newLink === true;
    const inv = await sendOrderInvoice(env.DB, { orderId, orgId: order.orgId, sentTo: email, message: body.message, allowDelivery, newLink });
    const base = org.subdomain ? `https://${org.subdomain}.${rootDomain(env)}` : new URL(request.url).origin;
    const url = desktop ? "" : `${base}/?invoice=${inv.token}`;
    const emailSent = await sendInvoiceEmail(env, { order: { ...order, manualShipping: inv.deliveryChoice === "shipping-quote" },
      orgName: org.name || "", invoiceUrl: url, message: inv.message, allowDelivery });
    audit({ orgId: order.orgId, orderId, action: "order.invoice_sent",
      detail: { to: email, emailSent: !!emailSent, balanceDue: order.balanceDue, allowDelivery, sendCount: inv.sendCount, ...(newLink ? { newLink: true } : {}) } });
    return jsonResponse({ status: "ok", url, emailSent: !!emailSent, sentTo: email, invoice: (await getOrderById(env.DB, orderId)).invoice });
  }

  // ---- updateOrderDate — admin edits the placedAt date on an order -------------
  // ---- setOrderDates — the order's Dates… window: change or clear any of its dates at once (2026-10) ------------
  // body.dates = {placedAt, blankOrderedAt, …, completedAt} (only the ones changed; ISO date-time, or null / "" to
  // clear), body.dueDate (YYYY-MM-DD or "" — optional). Every date must fit the others (out of order is refused,
  // saying which), none in the future; the order date and Manufactured can be changed but not cleared; a date that
  // moves money or cost of goods (order date, manufactured; shipped, delivered and completed when orders count as sold
  // when they ship) can't move into or out of a closed month. Audited first.
  if (body.action === "setOrderDates") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const order = await getOrderById(env.DB, orderId);
    if (!order) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    const NAMES = { placedAt: "The order date", blankOrderedAt: "Blank ordered", blankReceivedAt: "Blank received", digitizingCompleteAt: "Digitizing complete",
      designApprovedAt: "Design approved", manufacturedAt: "Manufactured", qaPackedAt: "QA and packed", readyForPickupAt: "Ready for pickup", shippedAt: "Shipped", deliveredAt: "Delivered", completedAt: "Completed" };
    const changes = {};
    const given = body.dates && typeof body.dates === "object" ? body.dates : {};
    for (const col of ORDER_DATE_FIELDS) {
      if (!(col in given)) continue;
      const raw = given[col];
      if (raw == null || raw === "") {
        if (col === "placedAt" || col === "manufacturedAt") return jsonResponse({ status: "error", message: `${NAMES[col]} can't be cleared — only changed.` }, 400);
        if (order[col]) changes[col] = null;
        continue;
      }
      const t = actionTime({ at: raw });
      if (t.error) return jsonResponse({ status: "error", message: `${NAMES[col]}: ${t.error}` }, 400);
      if (t.at !== order[col]) changes[col] = t.at;
    }
    // A step's date belongs to the half of the steps it is in, as moving the step does (stageDenied_): Edit on
    // order details opens this window, but changing when it shipped needs the later steps. The order date is the order's own.
    for (const col of Object.keys(changes)) {
      if (col === "placedAt") continue;
      const no = stageDenied_(col.replace(/At$/, ""));
      if (no) return no;
    }
    let dueChange;
    if ("dueDate" in body) {
      const d = String(body.dueDate || "").trim();
      if (d && !isRealDay(d)) return jsonResponse({ status: "error", message: "The due date must be a date like 2026-12-31." }, 400);
      if ((d || null) !== (order.dueDate || null)) dueChange = d || null;
    }
    if (!Object.keys(changes).length && dueChange === undefined) return jsonResponse({ status: "ok", order: orderCostsFor_([order])[0], changed: 0 });
    if (changes.manufacturedAt && !order.manufacturedAt) return jsonResponse({ status: "error", message: "Manufactured is set by marking the order made (stage menu or Run order), not here." }, 400);
    // Ready for pickup (migrations/0123) is set from the stage menu, which checks it's a pickup order and sends the email.
    if (changes.readyForPickupAt && !order.readyForPickupAt) return jsonResponse({ status: "error", message: "Ready for pickup is set by marking the order ready (stage menu), not here." }, 400);
    const merged = { ...order, ...changes };
    const bad = orderDatesError(merged);
    if (bad) return jsonResponse({ status: "error", message: bad + "." }, 409);
    if (changes.completedAt && !order.completedAt) {
      const why = whyNotCompletable_({ ...order, deliveredAt: merged.deliveredAt, completedAt: null, activeItems: (order.items || []).filter(i => !i.cancelDate).length });
      if (why) return jsonResponse({ status: "error", message: `It can't be completed: ${why}.` }, 409);
    }
    // Closed months: the order date and Manufactured move money / cost of goods between months. With orders counted
    // as sold when they ship (Global settings → Bookkeeping), Shipped, Delivered and Completed are the sale date: they
    // move the order's revenue and COGS, and its cost "made, not yet shipped" at each month's end, between months.
    const guarded = ["placedAt", "manufacturedAt"];
    if (["shippedAt", "deliveredAt", "completedAt"].some(c => c in changes) && await getSaleDateBasis(env.DB) === "shipped") guarded.push("shippedAt", "deliveredAt", "completedAt");
    // Each date's month is the business's (its time zone), as the reports count it: an order placed the evening of
    // 31 March in New York is in March there, though it is already April in UTC.
    const tz = await bizZone_();
    for (const col of guarded) {
      if (!(col in changes)) continue;
      for (const m of [order[col], changes[col]].filter(Boolean).map(v => monthOf(v, tz))) {
        if (await isMonthClosed(env.DB, m)) {
          const label = new Date(m + "-15T12:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
          return jsonResponse({ status: "error", message: `${label} is closed (already filed) — ${NAMES[col].toLowerCase()} can't move into or out of it. Reopen it under Periods & Export first.` }, 409);
        }
      }
    }
    const from = Object.fromEntries(Object.keys(changes).map(k => [k, order[k] || null]));
    if (dueChange !== undefined) from.dueDate = order.dueDate || null;
    const to = { ...changes, ...(dueChange !== undefined ? { dueDate: dueChange } : {}) };
    const auditErr = await auditStrict({ orgId: order.orgId, orderId, action: "order.dates_changed", detail: { from, to } });
    if (auditErr) return auditErr;
    await setOrderDates(env.DB, orderId, changes);
    if (dueChange !== undefined) await setOrderDueDate(env.DB, orderId, dueChange);
    return jsonResponse({ status: "ok", order: orderCostsFor_([await getOrderById(env.DB, orderId)])[0], changed: Object.keys(to).length });
  }

  if (body.action === "updateOrderDate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    { const locked = await periodGuard(body); if (locked) return locked; }

    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);

    const dateStr = String(body.date || "").trim();
    if (!isRealDay(dateStr)) {
      return jsonResponse({ status: "error", message: "Enter a date like 2026-12-31." }, 400);
    }
    const parsed = new Date(dateStr + "T12:00:00Z");
    if (isNaN(parsed.getTime())) {
      return jsonResponse({ status: "error", message: "Enter a date like 2026-12-31." }, 400);
    }
    const placedAt = parsed.toISOString();
    const prevOrder = await getOrderById(env.DB, orderId);
    if (!prevOrder) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    const auditErr = await auditStrict({ orgId: prevOrder.orgId, orderId, action: "order.date_changed",
      detail: { from: prevOrder.placedAt, to: placedAt } });
    if (auditErr) return auditErr;
    await updateOrderPlacedAt(env.DB, orderId, placedAt);
    return jsonResponse({ status: "ok", orderId, placedAt });
  }

  // ---- setOrderDueDate — admin sets/clears the optional due date ---------------
  if (body.action === "setOrderDueDate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const orderId = String(body.orderId || "").trim();
    if (!ORDER_ID_RE.test(orderId)) return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
    const raw = body.dueDate == null ? "" : String(body.dueDate).trim();
    if (raw && !isRealDay(raw)) return jsonResponse({ status: "error", message: "Enter a date like 2026-12-31." }, 400);
    const prev = await getOrderById(env.DB, orderId);
    if (!prev) return jsonResponse({ status: "error", message: "That order wasn't found." }, 404);
    const dueDate = await setOrderDueDate(env.DB, orderId, raw || null);
    audit({ orgId: prev.orgId, orderId, action: "order.due_date_set", detail: { from: prev.dueDate || "", to: dueDate || "" } });
    return jsonResponse({ status: "ok", orderId, dueDate: dueDate || "" });
  }

  // ---- bulkSetDueDate — set/clear the due date on several orders at once -------
  if (body.action === "bulkSetDueDate") {
    const denied = await requireAdmin(env, host, body.key, request, "Admin access is only available from the admin subdomain.", ACTION_PERM_[body.action]);
    if (denied) return denied;
    const raw = body.dueDate == null ? "" : String(body.dueDate).trim();
    if (raw && !isRealDay(raw)) return jsonResponse({ status: "error", message: "Enter a date like 2026-12-31." }, 400);
    const orderIds = Array.isArray(body.orderIds) ? [...new Set(body.orderIds.map(String).filter(id => ORDER_ID_RE.test(id)))] : [];
    if (!orderIds.length) return jsonResponse({ status: "error", message: "Pick at least one order." }, 400);
    if (orderIds.length > BULK_ORDERS_MAX) return jsonResponse({ status: "error", message: `That's too many orders at once. Pick up to ${BULK_ORDERS_MAX}.` }, 400);
    // The due dates before, for the audit: one read for the lot, not a full order read each.
    const { results: prevRows } = await env.DB.prepare("SELECT orderId, orgId, dueDate FROM orders WHERE orderId IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(orderIds)).all();
    const prevById = byId_();
    for (const r of prevRows) prevById[r.orderId] = r;
    const known = orderIds.filter(id => prevById[id]);
    const dueDate = known.length ? await setOrderDueDates(env.DB, known, raw || null) : null;
    auditEach_(known.map(orderId => ({ orgId: prevById[orderId].orgId, orderId, action: "order.due_date_set", detail: { from: prevById[orderId].dueDate || "", to: dueDate || "" } })));
    return jsonResponse({ status: "ok", updated: known.length, dueDate: raw });
  }

  // ---- Order submission -------------------------------------------------------
  // (checkGiftCard, below, is the one customer-side action the admin's own pages also use: the order's Payments
  // window and the Local sale window check a card number with it.)
  if (host.kind === "admin" && body.action !== "checkGiftCard") {
    return jsonResponse({ status: "error", message: "Not available here." }, 403);
  }
  // ---- A shop's access code (migrations/0123) ----
  // The shop a storefront request is for: its own address's, else (localhost, a developer's machine) the request's.
  // null anywhere else — the admin host (checkGiftCard) and the bare domain, which the actions below refuse themselves.
  const storefrontShopId_ = () => {
    if (host.kind === "locked") return host.orgId;
    const h = new URL(request.url).hostname;
    return (h === "localhost" || h === "127.0.0.1") && typeof body.orgId === "string" && body.orgId ? body.orgId : null;
  };
  // unlockShop {orgId, code}: the shop page's "Open the shop". The customer's side, named by a constant like
  // checkDiscountCode. Right → { ok: true } and the odd_shop_<orgId> cookie (30 days; http.js); wrong → { ok: false } with
  // one sentence, 200. A shop with no code answers ok (nothing to open). Neither answer says anything else about the shop.
  // A try is counted before its code is checked, so tries sent at the same moment are all counted, and given back when the
  // code is right: only wrong codes use up a limit. Two limits per shop, 429 past either until its window ends:
  //   - one address: 10 in 15 minutes;
  //   - everyone together: 100 in 5 minutes. A try refused by the first limit never reaches this one, so one address can
  //     use at most 10 of the 100. It is roomy for a whole school typing a code at once, and the short window means that
  //     when it does fill up, new visitors wait 5 minutes at most. Visitors who already opened the shop aren't held up.
  const STOREFRONT_UNLOCK_SHOP_ = "unlockShop", UNLOCK_TRIES_PER_VISITOR_ = 10, UNLOCK_TRIES_ALL_ = 100;
  if (body.action === STOREFRONT_UNLOCK_SHOP_) {
    if (host.kind !== "locked") {
      const h = new URL(request.url).hostname;
      if (h !== "localhost" && h !== "127.0.0.1") return jsonResponse({ status: "error", message: "Orders are placed from a shop's own page." }, 403);
    }
    const shopId = storefrontShopId_();
    if (!shopId || shopId.length > 100) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 400);
    const code = typeof body.code === "string" ? body.code : "";
    let row = null;
    try { row = await env.DB.prepare("SELECT accessCodeHash, accessCodeSetAt FROM orgs WHERE orgId=?").bind(shopId).first(); }
    catch (e) {
      if (!/no such column/i.test(String(e && e.message))) {
        console.error("Reading the shop's access code failed:", e);
        return jsonResponse({ status: "error", message: "We couldn't check the code just now — please try again in a moment." }, 503);
      }
      row = { accessCodeHash: null };
    }
    if (!row) return jsonResponse({ status: "error", message: "That shop wasn't found." }, 404);
    if (!row.accessCodeHash) return jsonResponse({ status: "ok", ok: true });
    const mine = await rateLimitReserve(env, "shop_unlock_" + shopId.replace(/[^A-Za-z0-9_-]/g, "_"), request, UNLOCK_TRIES_PER_VISITOR_, 15 * 60);
    if (mine.blocked) { await rateLimitRelease(env, mine); return rateLimitResponse(mine.retryAfter); }
    const all = await rateLimitReserve(env, "shop_unlock_all", "shop:" + shopId, UNLOCK_TRIES_ALL_, 5 * 60);
    const giveBack = async () => { await rateLimitRelease(env, mine); await rateLimitRelease(env, all); };
    if (all.blocked) { await giveBack(); return rateLimitResponse(all.retryAfter); }
    const norm = normalizeShopAccessCode(code);
    const right = norm.length >= 1 && norm.length <= 200 && await checkShopAccessCode(env, shopId, norm, row.accessCodeHash);
    const token = right ? await signShopAccessToken(env, shopId, row.accessCodeSetAt || "") : null;
    if (!right || !token) return jsonResponse({ status: "ok", ok: false, message: "That code isn't right." });
    await giveBack();
    const res = jsonResponse({ status: "ok", ok: true });
    res.headers.append("Set-Cookie", shopAccessCookieHeader(shopId, token, request));
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  // Every other public action for a shop with a code needs this visitor to have opened it: placing an order (no action),
  // checking a code, a gift card or Net 30, the ship-date estimate, the large order discount and buying a
  // gift card. A Set, not a list, so the back-office action lists (tests 106, 115) don't take these for theirs.
  const SHOP_GATED_ACTIONS_ = new Set(["checkDiscountCode", "checkGiftCard", "checkNet30", "estimateShipDate", "largeOrderDiscount", "buyGiftCard"]);
  // (The typeof is for the oldest tests, which paste this file in with stand-ins for only some of db.js.)
  if ((!body.action || SHOP_GATED_ACTIONS_.has(body.action)) && typeof shopAccessDenied === "function") {
    const denied = await shopAccessDenied(request, env, storefrontShopId_());
    if (denied) return denied;
  }
  // A storefront cart priced on the server, as the order is: the published shop's prices, quantity breaks
  // (migrations/0109) counting the pieces of each product across the whole cart. → { pricedItems, subtotal } (dollars);
  // throws (a userFacing error for the customer's own mistakes).
  const priceCart_ = async (cartOrgId, cartItems, customByLine, lookups) => {
    let subtotal = 0;
    const cartBreakQty = orderBreakQty_(cartItems);
    const pricedItems = await Promise.all(
      cartItems.map(async (it, n) => {
        const qty = lineQty(it.qty);
        const priced = await priceItem(
          env.DB, cartOrgId, it.productId, it.size, qty, !!it.personalized, it.config, { custom: customByLine[n], lookups, cart: cartItems, breakQty: cartBreakQty.get(it.productId) || qty }
        );
        if (priced.needsCustomUpload) throw Object.assign(new Error(`Upload your design to order ${priced.name || "this item"}.`), { userFacing: true });
        const { unitPrice, personalizationFee, name, type } = priced;
        const lineTotal = (unitPrice + personalizationFee) * qty;
        subtotal += lineTotal;
        return {
          productId: it.productId,
          // name/type from the catalog row, never from the request.
          name: name || String(it.productId), type: type || "",
          size: String(it.size || "").slice(0, 40),
          qty, unitPrice, personalized: !!it.personalized,
          persName: String(it.persName || "").slice(0, 200), personalizationFee, lineTotal,
          // Configurable line snapshot (built + validated server-side); stored in order_items.configJson.
          ...(priced.config ? { config: priced.config } : {}),
          // The customer's files, recorded on the line (order_item_files, uploadedBy 'customer').
          customFiles: customFilesOf_(priced.config),
          // The shipping surcharge inside the line's price (migrations/0132): per piece × pieces.
          ...(priced.surchargeCents > 0 ? { surchargeCents: priced.surchargeCents * qty } : {}),
        };
      })
    );
    return { pricedItems, subtotal };
  };
  // The large order discount for a shop's cart (migrations/0132), in cents: the whole cart's shipping surcharge when the
  // setting is on and the blanks the cart would have to buy reach free shipping at every vendor they come from
  // (db.js largeOrderQualifies); 0 otherwise. `rawItems` as the cart sent them (size and color pick the blanks).
  const largeOrderCentsFor_ = async (cartOrgId, rawItems, pricedLines, lookups) => {
    const sur = (pricedLines || []).reduce((t, l) => t + (Number(l && l.surchargeCents) || 0), 0);
    if (!(sur > 0)) return 0;
    if ((await getPricingSettings(env.DB)).largeOrderDiscount === false) return 0;
    const inputs = await getShipEstimateInputs(env.DB, cartOrgId, (rawItems || []).map(it => ({ productId: it.productId, qty: lineQty(it.qty),
      ...(typeof it.size === "string" && it.size ? { size: it.size.slice(0, 40) } : {}),
      ...(it.config && typeof it.config === "object" && !Array.isArray(it.config) ? { config: it.config } : {}) })), { lookups, buysOnly: true });
    return largeOrderQualifies(inputs && inputs.buys, await listVendors(env.DB, { lookups })) ? sur : 0;
  };
  // A database without 0115 (deploys and migrations aren't atomic): no codes to check yet — db.js answers { notReady }.
  const DISCOUNTS_OFF_MSG = "Discount codes aren't available right now.";

  // ---- checkDiscountCode — the storefront's Apply: is this code good for this cart (and email)? ----
  // The customer's side, not a back-office action: no ACTION_PERM or FEATURE_ACTIONS entry (it checks the storefront
  // and discounts switches itself), and named by a constant so the back-office action lists (tests 106, 115) leave it out.
  const STOREFRONT_CHECK_DISCOUNT_ = "checkDiscountCode";
  // No sign-in: anyone at the shop's checkout. The cart is priced here as the order will be, so the discount shown is
  // the one the order gets (the order checks the code again and the server decides). The answer never says who a
  // code is for, how many uses it has or who used it.
  if (body.action === STOREFRONT_CHECK_DISCOUNT_) {
    if (!featureOn("storefront") || !featureOn("discounts")) return jsonResponse({ status: "error", message: DISCOUNTS_OFF_MSG }, 400);
    let checkOrgId = body.orgId;
    if (host.kind === "locked") checkOrgId = host.orgId;
    else {
      // The shop is the one whose address this is, as for an order (localhost keeps the request's, for development).
      const h = new URL(request.url).hostname;
      if (h !== "localhost" && h !== "127.0.0.1") return jsonResponse({ status: "error", message: "Orders are placed from a shop's own page." }, 403);
    }
    const rl = await rateLimited(env, "discount_check", request, 30);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    const bad = (message) => jsonResponse({ status: "error", message }, 400);
    if (typeof checkOrgId !== "string" || !checkOrgId) return bad("That shop wasn't found.");
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!code) return bad("Enter a discount code.");
    if (code.length > 64) return bad("This code isn't valid.");
    const email = typeof body.email === "string" ? body.email.trim().slice(0, 254) : "";
    const cart = body.items;
    if (!Array.isArray(cart) || cart.length === 0 || cart.length > 20) return bad("Add something to your cart first.");
    if (cart.some((it) => !it || typeof it !== "object" || Array.isArray(it) || lineQty(it.qty) === null)) return bad(QTY_MESSAGE);
    if (cart.some((it) => typeof it.productId !== "string" || !it.productId)) return bad("Those items aren't valid.");
    const lookups = priceLookups();
    const orgRow = await getPublishedOrg(env.DB, checkOrgId, lookups);
    if (!orgRow || !orgRow.ready) return jsonResponse({ status: "error", message: "This shop is not currently accepting orders." }, 403);
    let subtotal, pricedLines;
    try {
      const customByLine = await customDesignsForCart_(env.DB, checkOrgId, cart);
      ({ subtotal, pricedItems: pricedLines } = await priceCart_(checkOrgId, cart, customByLine, lookups));
    } catch (e) {
      if (!e || !e.userFacing) console.error("Pricing a cart for a discount code failed:", e);
      return bad(e && e.userFacing ? e.message : "We couldn't price your cart — please refresh the page and try again.");
    }
    // `others`: the codes already applied at this checkout (phase 6). The shop's rule (one code, or several) and the same
    // code twice are checked against them; `combined` in the answer is what they all take off together, and
    // `freeShipping` says a code takes the shipping off (the page shows it as $0.00 with the code's name).
    const others = codeOthersOf_(body.others);
    if (others === null) return bad("Those codes aren't valid.");
    // `shipping` (dollars, optional): the shipping charge at this checkout, so a free-shipping code can say what it takes off.
    const shipping = body.shipping == null || body.shipping === "" ? 0 : Number(body.shipping);
    if (!Number.isFinite(shipping) || shipping < 0 || shipping > 10000) return bad("The shipping charge isn't valid.");
    // The large order discount comes off first (migrations/0132): the code's discount is worked out on what is left.
    let largeCents = 0;
    try { largeCents = Math.min(await largeOrderCentsFor_(checkOrgId, cart, pricedLines), Math.round(subtotal * 100)); }
    catch (e) { console.error("Large order discount for a code check failed:", e); largeCents = 0; }
    const r = await checkDiscountCode(env.DB, { code, orgId: checkOrgId, email, subtotal, shipping, today: await localToday(env), others,
      goodsCents: Math.round(subtotal * 100) - largeCents });
    if (!r || r.notReady) return bad(DISCOUNTS_OFF_MSG);
    if (!r.ok) return bad(r.reason || "This code isn't valid.");
    if (r.personal && (await emailCodesOn_(env))) {
      const em = email.toLowerCase();
      const ask = await emailCodeAnswer_(env, { codeId: r.code.id, code: r.code.code, email: em, body, orgName: orgRow.name || "", request });
      if (ask) return ask;
      return jsonResponse(codeCheckAnswer_(r, { emailProof: await signEmailProof(env, r.code.id, em) }));
    }
    return jsonResponse(codeCheckAnswer_(r));
  }

  // ---- checkGiftCard — "Check" on a gift card number: does it work, and what is on it? (phase 6) ----
  // The customer's side, not a back-office action (named by a constant, as checkDiscountCode is). A card belongs to the
  // business, not one shop, so any of its addresses (a shop's, or the admin's payment form) may ask. No sign-in, so it is
  // rate-limited per address (10 a minute) and a wrong number, a voided card and a number nobody has all get the same
  // answer. It never says whose a card is.
  const STOREFRONT_CHECK_GIFT_ = "checkGiftCard";
  if (body.action === STOREFRONT_CHECK_GIFT_) {
    if (host.kind === "locked" && !featureOn("storefront")) return jsonResponse({ status: "error", message: GIFT_CARDS_OFF_MSG_ }, 400);
    if (!(await giftCardsAvailable_(null))) return jsonResponse({ status: "error", message: GIFT_CARDS_OFF_MSG_ }, 400);
    const rl = await rateLimited(env, "giftcard_check", request, 10);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    if (typeof body.code !== "string" || !body.code.trim()) return jsonResponse({ status: "error", message: "Enter the gift card number." }, 400);
    if (body.code.length > 64) return jsonResponse({ status: "ok", ok: false, reason: "That gift card number isn't right.", message: "That gift card number isn't right." });
    const r = await checkGiftCard(env.DB, body.code);
    if (!r || !r.ok) { const reason = (r && r.reason) || "That gift card number isn't right."; return jsonResponse({ status: "ok", ok: false, reason, message: reason }); }
    return jsonResponse({ status: "ok", ok: true, last4: r.card.last4, balance: r.card.balance });
  }
  // ---- checkNet30 — does this shop's checkout offer Net 30? (migrations/0121, 0128) ----
  // The customer's side, not a back-office action (named by a constant, as checkDiscountCode is). It used to answer per
  // email, which told anyone which addresses belong to customers allowed Net 30; now the email isn't looked at at all.
  // `{ ok: true }` when the shop takes Net 30 (Global settings and the shop's own Payment methods, the Storefront on, the
  // shop published), else `{ ok: false }` — the same answer for every address. Whether an order really goes on Net 30 is
  // decided after it is placed: it is held until the customer confirms it from a link emailed to the address on their
  // record, or staff confirm it (net30HoldFor_ below, db.js confirmNet30Hold). No sign-in, so rate-limited per address.
  const STOREFRONT_CHECK_NET30_ = "checkNet30";
  // Whether this published shop's checkout may take Net 30 at all (nothing about who is ordering).
  const net30ShopOn_ = async (orgRow) => !!(featureOn("storefront") && orgRow && orgRow.ready && (await net30AllowedFor_(env.DB, orgRow)));
  if (body.action === STOREFRONT_CHECK_NET30_) {
    const no = () => jsonResponse({ status: "ok", ok: false });
    let checkOrgId = body.orgId;
    if (host.kind === "locked") checkOrgId = host.orgId;
    else {
      const h = new URL(request.url).hostname;
      if (h !== "localhost" && h !== "127.0.0.1") return jsonResponse({ status: "error", message: "Orders are placed from a shop's own page." }, 403);
    }
    const rl = await rateLimited(env, "net30_check", request, 10);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    if (typeof checkOrgId !== "string" || !checkOrgId || checkOrgId.length > 100) return no();
    let orgRow = null;
    try { orgRow = await getPublishedOrg(env.DB, checkOrgId, priceLookups()); } catch (_) { orgRow = null; }
    return (await net30ShopOn_(orgRow)) ? jsonResponse({ status: "ok", ok: true }) : no();
  }

  // ---- confirmNet30Order — the customer's emailed link confirms a held Net 30 order (migrations/0128) ----
  // /?net30confirm=<token> on the shop's own address shows a Confirm button that sends { token }. The token is
  // "<orderId>.<secret>": the secret's SHA-256 must match the order's (compared in constant time), the order must still
  // be held, the link sent within NET30_CONFIRM_TTL_DAYS, the shop must still take Net 30 and the order's customer must
  // still be allowed it. The confirming UPDATE names the hash it checked, so the link works once. No sign-in (the token
  // is the credential), rate-limited per address. A GET never confirms: mail scanners open links.
  const STOREFRONT_CONFIRM_NET30_ = "confirmNet30Order";
  if (body.action === STOREFRONT_CONFIRM_NET30_) {
    if (host.kind !== "locked") {
      const h = new URL(request.url).hostname;
      if (h !== "localhost" && h !== "127.0.0.1") return jsonResponse({ status: "error", message: "Open the link from your email on the shop's own page." }, 403);
    }
    const rl = await rateLimited(env, "net30_confirm", request, 10);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    const INVALID = "This confirmation link isn't valid — it may have been used already. If your order still needs confirming, please contact us.";
    const got = typeof body.token === "string" && body.token.length <= 200 ? await checkNet30ConfirmToken(env.DB, body.token) : { error: "invalid" };
    if (got.error === "expired") return jsonResponse({ status: "error", message: "This confirmation link has expired. Please contact us and we'll confirm your order." }, 410);
    if (got.error === "voided") return jsonResponse({ status: "error", message: "This order was cancelled, so there's nothing to confirm." }, 410);
    if (got.error || (host.kind === "locked" && got.row.orgId !== host.orgId)) return jsonResponse({ status: "error", message: INVALID }, 404);
    const row = got.row;
    let stillAllowed = false;
    try {
      const org = await getOrgById(env.DB, row.orgId);
      const cust = row.customerId ? await env.DB.prepare("SELECT allowNet30 FROM customers WHERE id = ? AND mergedIntoId IS NULL AND archivedAt IS NULL").bind(row.customerId).first() : null;
      stillAllowed = !!(cust && Number(cust.allowNet30)) && (await net30AllowedFor_(env.DB, org));
    } catch (e) { console.error("Checking a Net 30 confirmation failed for", row.orderId, e); stillAllowed = false; }
    if (!stillAllowed) return jsonResponse({ status: "error", message: "We can't confirm this order online — please contact us about it." }, 409);
    const r = await confirmNet30Hold(env.DB, row.orderId, { hash: got.hash });
    if (r.error) return jsonResponse({ status: "error", message: "We couldn't confirm your order just now — please try again in a moment." }, 503);
    if (!r.ok) return jsonResponse({ status: "error", message: INVALID }, 404);
    await insertAuditLog(env.DB, { orgId: row.orgId, orderId: row.orderId, action: "order.net30_confirmed", actor: null, ip: request.headers.get("CF-Connecting-IP") || null,
      detail: { by: "customer link", linkSentAt: row.net30ConfirmSentAt || null } }).catch((e) => console.error("AUDIT WRITE FAILED:", "order.net30_confirmed", row.orderId, e));
    return jsonResponse({ status: "ok", orderId: row.orderId, confirmed: true });
  }

  // ---- estimateShipDate — the cart's "Soonest ship date" (phase 9, migrations/0122) ----
  // The customer's side, not a back-office action (named by a constant, as checkNet30 is). Only for a shop that shows it
  // (its "Show the soonest ship date" tick) with Scheduling on: the cart's lines are planned AFTER all the work already
  // cleared to start (capacity.js estimateShipDate), from today plus the blank lead days when the cart needs blanks the
  // shop doesn't have. The answer is the day alone and the note — never anything about other orders — or `{ ok: false }`
  // for anything that can't be worked out (no error: the cart then just shows nothing). Never blocks checkout. No
  // sign-in, so it is rate-limited per address (20 a minute).
  const STOREFRONT_ESTIMATE_SHIP_ = "estimateShipDate";
  if (body.action === STOREFRONT_ESTIMATE_SHIP_) {
    const no = () => jsonResponse({ status: "ok", ok: false });
    let shopId = body.orgId;
    if (host.kind === "locked") shopId = host.orgId;
    else {
      const h = new URL(request.url).hostname;
      if (h !== "localhost" && h !== "127.0.0.1") return jsonResponse({ status: "error", message: "Orders are placed from a shop's own page." }, 403);
    }
    const rl = await rateLimited(env, "ship_estimate", request, 20);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    if (!featureOn("storefront") || !featureOn("scheduling")) return no();
    if (typeof shopId !== "string" || !shopId || shopId.length > 100) return no();
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) return no();
    const items = [];
    for (const it of body.items) {
      if (!it || typeof it !== "object" || typeof it.productId !== "string" || !it.productId || it.productId.length > 100) return no();
      const qty = Number(it.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 10000) return no();
      const config = it.config && typeof it.config === "object" && !Array.isArray(it.config) && JSON.stringify(it.config).length <= 20000 ? it.config : undefined;
      // The line's size (as checkout reads it, priceCart_): in-stock blanks are matched by size, so without it every line
      // would count as blanks to buy.
      const size = typeof it.size === "string" ? it.size.slice(0, 40) : "";
      items.push({ productId: it.productId, qty, ...(size ? { size } : {}), ...(config ? { config } : {}) });
    }
    try {
      const lookups = priceLookups();
      const orgRow = await getPublishedOrg(env.DB, shopId, lookups);
      if (!orgRow || !orgRow.ready || !orgRow.showShipEstimate) return no();
      const got = await cartDeliveryPlan_(shopId, orgRow, items, lookups);
      if (!got || got.full) return no();
      const { est, dates, d } = got;
      if (dates) {
        if (!p9Day_(d.deliveryDay)) return dates.allowShipping ? jsonResponse({ status: "ok", ok: true, shipDay: est.shipDay, note: SHIP_ESTIMATE_NOTE_ }) : no();
        return jsonResponse({ status: "ok", ok: true, ...(dates.allowShipping ? { shipDay: est.shipDay } : {}), note: SHIP_ESTIMATE_NOTE_,
          delivery: { day: d.deliveryDay, orderBy: d.orderBy, nextDay: d.nextDay, label: dates.label, movedForCapacity: d.movedForCapacity } });
      }
      return jsonResponse({ status: "ok", ok: true, shipDay: est.shipDay, note: SHIP_ESTIMATE_NOTE_ });
    } catch (e) {
      console.error("Ship-date estimate failed:", e);
      return no();
    }
  }
  // The cart's plan (shared by the estimate above and checkout's check of a delivery date): the cart's work placed after
  // the shop's current queue → { est: { shipDay, finishDay }, dates (the shop's set delivery dates, or null), d (the
  // first date the order can make: estimateDeliveryDate) } or null when it can't be planned. items: [{ productId, qty,
  // size?, config? }]. A cart with nothing to make (all from finished stock, say) is ready as soon as its blanks are.
  async function cartDeliveryPlan_(shopId, orgRow, items, lookups) {
    {
      const baseOf = env.DB.requestBase || env.DB;   // kept for the binding, not for this one request's view of it
      let base = SHIP_ESTIMATE_BASE_.get(baseOf);
      if (!base || Date.now() - base.at > SHIP_ESTIMATE_BASE_MS_) {
        const today = await localToday(env);
        const settings = normalizeCapacitySettings(await getCapacitySettings(env.DB));
        // The window covers the slowest vendor a cart could wait on (60 business days at most, migrations/0131).
        const [jobs, resources, exceptions] = await Promise.all([getCapacityJobs(env.DB, { includeUnpaid: false, lookups, alsoOrgs: [shopId] }), listCapacityResources(env.DB),
          listCapacityExceptions(env.DB, { from: today, to: p9AddDays_(today, settings.planWeeks * 7 + 60 * 2 + 14) })]);
        const active = (resources || []).filter(p9Active_);
        // Only the work cleared to start holds the shop's time: an unpaid order may never come in.
        const plan = planCapacity({ jobs: jobs || [], resources: active, exceptions, settings, startDay: today, days: settings.planWeeks * 7, today });
        base = { at: Date.now(), today, settings, resources: active, exceptions, plan };
        SHIP_ESTIMATE_BASE_.set(baseOf, base);
      }
      const inputs = await getShipEstimateInputs(env.DB, shopId, items, { lookups });
      const cartJobs = (inputs && inputs.cartJobs) || [];
      // Nothing known to make or buy (no product the shop sells): nothing to plan.
      if (!inputs || !inputs.known) return null;
      // The slowest vendor whose blanks must be bought (its own shipping time, else the default; migrations/0131).
      const est = estimateShipDate({ plan: base.plan, cartJobs, resources: base.resources, exceptions: base.exceptions, settings: base.settings,
        today: base.today, needsBlanks: !!(inputs && inputs.needsBlanks), blankLeadDays: slowestBlankLead(inputs && inputs.blankLeads, base.settings.blankLeadDays) });
      if (!est || !p9Day_(est.shipDay)) {
        // The schedule has no room for it in the planning window: no date can be promised (full). Anything else (no
        // people or machines set up) leaves nothing to go on.
        if (est && /Not enough time/.test(String(est.reason || ""))) return { est, dates: normalizeDeliverySettings(orgRow.deliveryDates), d: { deliveryDay: "" }, full: true };
        return null;
      }
      // A shop with set delivery dates (migrations/0131): the first date the order is still in time for and the work
      // can be done by. The ship date goes with it only when customers may choose shipping instead.
      const dates = normalizeDeliverySettings(orgRow.deliveryDates);
      const d = dates ? estimateDeliveryDate({ finishDay: est.finishDay, settings: dates, today: base.today, shipDays: base.settings.shipDays }) : null;
      return { est, dates, d };
    }
  }

  // ---- largeOrderDiscount — the cart's large order discount (migrations/0132) ----
  // The customer's side, like estimateShipDate: no sign-in, rate-limited, named by a constant so the back-office action
  // lists leave it out. The cart is priced as the order will be; the answer is the discount in cents alone ({ ok, cents })
  // — never the surcharge, the blanks or a vendor. The order works it out again when it is placed.
  const STOREFRONT_LARGE_ORDER_ = "largeOrderDiscount";
  if (body.action === STOREFRONT_LARGE_ORDER_) {
    const none = () => jsonResponse({ status: "ok", ok: true, cents: 0 });
    let shopId = body.orgId;
    if (host.kind === "locked") shopId = host.orgId;
    else {
      const h = new URL(request.url).hostname;
      if (h !== "localhost" && h !== "127.0.0.1") return jsonResponse({ status: "error", message: "Orders are placed from a shop's own page." }, 403);
    }
    const rl = await rateLimited(env, "large_order", request, 20);
    if (rl.blocked) return rateLimitResponse(rl.retryAfter);
    if (!featureOn("storefront")) return none();
    if (typeof shopId !== "string" || !shopId || shopId.length > 100) return none();
    const cart = body.items;
    if (!Array.isArray(cart) || !cart.length || cart.length > 50) return none();
    if (cart.some((it) => !it || typeof it !== "object" || Array.isArray(it) || typeof it.productId !== "string" || !it.productId || lineQty(it.qty) === null)) return none();
    try {
      const lookups = priceLookups();
      const orgRow = await getPublishedOrg(env.DB, shopId, lookups);
      if (!orgRow || !orgRow.ready) return none();
      const customByLine = await customDesignsForCart_(env.DB, shopId, cart);
      const { pricedItems } = await priceCart_(shopId, cart, customByLine, lookups);
      return jsonResponse({ status: "ok", ok: true, cents: await largeOrderCentsFor_(shopId, cart, pricedItems, lookups) });
    } catch (e) {
      if (!e || !e.userFacing) console.error("Large order discount failed:", e);
      return none();
    }
  }

  // ---- buyGiftCard — a customer buys a gift card online (phase 6) ----
  // Makes an ordinary order in the shop for the buyer — one line, productId "__giftcard__", the gift's details in its
  // configJson — and answers what the storefront needs to start Stripe Checkout exactly as for a card order (orderId,
  // orgId and checkoutToken, to /api/checkout). The card itself is made and emailed to the recipient once the payment
  // is in (stripe-webhook.js), never before. Needs Gift cards on, selling online on (Global settings → Gift cards), card
  // payments on and Stripe set up. The amount is one of the buttons or within the minimum and maximum; the line is
  // never taxed. Named by a constant, as checkDiscountCode is: the customer's side, not a back-office action.
  const STOREFRONT_BUY_GIFT_ = "buyGiftCard";
  if (body.action === STOREFRONT_BUY_GIFT_) {
    if (!featureOn("storefront")) return jsonResponse({ status: "error", feature: "storefront", message: "Online ordering isn't available here." }, 403);
    let buyOrgId = body.orgId;
    if (host.kind === "locked") buyOrgId = host.orgId;
    else {
      const h = new URL(request.url).hostname;
      if (h !== "localhost" && h !== "127.0.0.1") return jsonResponse({ status: "error", message: "Orders are placed from a shop's own page." }, 403);
    }
    const buyRl = await rateLimited(env, "order_submit", request, 20);
    if (buyRl.blocked) return rateLimitResponse(buyRl.retryAfter);
    const buyBot = await verifyTurnstile(env, body.turnstileToken, request);
    if (!buyBot.ok) return jsonResponse({ status: "error", message: buyBot.message }, 403);
    const bad = (message, status = 400) => jsonResponse({ status: "error", message }, status);
    if (typeof buyOrgId !== "string" || !buyOrgId) return bad("That shop wasn't found.");
    const buyOrg = await getPublishedOrg(env.DB, buyOrgId, priceLookups());
    if (!buyOrg || !buyOrg.ready) return bad("This shop is not currently accepting orders.", 403);
    const gcSettings = await getGiftCardSettings(env.DB);
    if (!(await giftCardsAvailable_(buyOrg)) || !gcSettings || !gcSettings.sellOnline) return bad("Gift cards aren't sold online right now.");
    // The card is paid by card (Checkout): card payments on for the install and this shop, and Stripe set up.
    let cardsOn = !!env.STRIPE_SECRET_KEY && !(buyOrg.enabledPayments && buyOrg.enabledPayments.card === false);
    try { if (((await getGlobalSettings(env.DB)).enabledPayments || {}).card === false) cardsOn = false; } catch (_) { /* unreadable: leave it as is */ }
    if (!cardsOn) return bad("Gift cards are bought by card, and card payments aren't available right now.");
    const amountCents = Number(body.amountCents);
    const amounts = Array.isArray(gcSettings.amounts) ? gcSettings.amounts.map(Number) : [];
    if (!Number.isInteger(amountCents) || !(amounts.includes(amountCents) || (amountCents >= Number(gcSettings.minCents) && amountCents <= Number(gcSettings.maxCents)))) {
      const whole$ = (c) => "$" + (Number(c) / 100).toFixed(2).replace(/\.00$/, "");
      return bad(`Pick an amount from ${whole$(gcSettings.minCents)} to ${whole$(gcSettings.maxCents)}.`);
    }
    const clean = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
    const recipientName = clean(body.recipientName, 100), recipientEmail = clean(body.recipientEmail, 200);
    const buyerName = clean(body.buyerName, 200), buyerEmail = clean(body.buyerEmail, 200);
    const message = String(body.message == null ? "" : body.message).trim().slice(0, 300);
    if (!recipientName) return bad("Enter who the gift card is for.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipientEmail)) return bad("Enter the email address to send the gift card to.");
    if (!buyerName) return bad("Enter your name.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(buyerEmail)) return bad("Enter your email address.");
    // One order per Save: the form's requestId names the order, so a double click or a retry after a lost answer finds
    // the first one's order and answers it (its checkout token) instead of making a second.
    const buyPrefix = buyOrgId.replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase() || "ORD";
    const buyKey = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.requestId || "")) ? String(body.requestId).replace(/[^A-Za-z0-9]/g, "").slice(0, 20).toUpperCase() : "";
    const buyOrderId = buyKey ? buyPrefix + "-GC-" + buyKey : buyPrefix + "-GC-" + Date.now().toString(36).toUpperCase() + crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    const buyAnswer = async (extra = {}) => {
      const checkoutToken = await signOrderToken(env, buyOrderId);
      let emailOn = true;
      try { if (typeof emailCanSend === "function") emailOn = await emailCanSend(env); } catch (_) {}
      return jsonResponse({ status: "ok", orderId: buyOrderId, orgId: buyOrgId, checkoutToken, total: amountCents / 100, giftCard: true, emailOn, ...extra });
    };
    const priorBuy = await env.DB.prepare("SELECT orgId, contact, voidedAt FROM orders WHERE orderId = ?").bind(buyOrderId).first();
    if (priorBuy) {
      const same = priorBuy.orgId === buyOrgId && String(priorBuy.contact || "").toLowerCase() === buyerEmail.toLowerCase() && !priorBuy.voidedAt;
      return same ? buyAnswer({ duplicate: true }) : bad("This order has already been received.", 409);
    }
    const amount = amountCents / 100;
    const giftLine = { productId: "__giftcard__", name: ("Gift card for " + recipientName).slice(0, 200), type: "giftcard", size: "", qty: 1, unitPrice: amount,
      personalized: false, persName: "", personalizationFee: 0, lineTotal: amount, taxable: false,
      config: { giftCard: { recipientName, recipientEmail, message } } };
    const giftOrder = { orderId: buyOrderId, orgId: buyOrgId, customerName: buyerName, contact: buyerEmail, paymentMethod: "Card", subtotal: amount, shippingCost: 0, total: amount,
      shippingMethod: "Digital delivery", shippingAddress: null, totalWeightOz: 0, placedAt: new Date().toISOString() };
    try { await insertOrder(env.DB, giftOrder, [giftLine], {}); }
    catch (e) {
      if (/UNIQUE constraint failed: orders\.orderId/i.test(String(e && e.message))) return buyAnswer({ duplicate: true });
      throw e;
    }
    // The buyer's "order received" email, after the answer (as an order's): its gift card note says where the card goes.
    const buyReceived = (async () => {
      let saved = null;
      try { saved = await getOrderById(env.DB, buyOrderId); } catch (_) {}
      if (saved && await sendOrderReceivedEmail(env, saved)) await setOrderEmailTimestamp(env.DB, buyOrderId, "receivedEmailAt", new Date().toISOString());
    })().catch((e) => console.error("Order-received email failed for", buyOrderId, e));
    if (typeof context.waitUntil === "function") context.waitUntil(buyReceived); else await buyReceived;
    return buyAnswer();
  }

  if (body.action) {
    return jsonResponse({ status: "error", message: "That action isn't recognized." }, 400);
  }
  // Storefront switched off: no customer orders. (Orders the admin enters — local sale, test
  // transaction — are named actions handled above and never reach this point.)
  if (!featureOn("storefront")) return jsonResponse({ status: "error", feature: "storefront", message: "Online ordering isn't available here." }, 403);
  if (host.kind === "locked") {
    body.orgId = host.orgId;
  } else {
    // An order is placed from the shop's own address, which is what says which shop it's for — the
    // same rule the catalog and the customer's design uploads follow. Taking the shop from the request
    // on the bare domain would let shop ids be guessed and an order dropped into any shop. One answer
    // whether or not the shop exists. (localhost keeps it, for running the site on a developer's machine.)
    const h = new URL(request.url).hostname;
    if (h !== "localhost" && h !== "127.0.0.1") {
      return jsonResponse({ status: "error", message: "Orders are placed from a shop's own page." }, 403);
    }
  }

  const orderRl = await rateLimited(env, "order_submit", request, 20);
  if (orderRl.blocked) return rateLimitResponse(orderRl.retryAfter);

  const bot = await verifyTurnstile(env, body.turnstileToken, request);
  if (!bot.ok) return jsonResponse({ status: "error", message: bot.message }, 403);

  // NOTE: shippingCost, shippingMethod, subtotal, total and placedAt from the
  // client are deliberately NOT read — shipping comes only from a signed
  // quote (see quoteToken.js) and placedAt is always server time, so an
  // order can't be underpriced or backdated by editing the request.
  const { orderId, orgId, customerName, contact, paymentMethod, items, shippingAddress, shippingQuoteToken } = body;
  // "TEST-" is reserved for admin test transactions (excluded from sales).
  // …and so is any name every object answers to ("constructor", "toString"): the id is used as a
  // key in the admin's own lists as well as here.
  if (typeof orderId !== "string" || !ORDER_ID_RE.test(orderId) || /^TEST-/i.test(orderId) || orderId in Object.prototype) {
    return jsonResponse({ status: "error", message: "That isn't an order number." }, 400);
  }
  if (typeof orgId !== "string" || !orgId) {
    return jsonResponse({ status: "error", message: "That shop wasn't found." }, 400);
  }
  if (typeof customerName !== "string" || !customerName.trim() || customerName.length > 200) {
    return jsonResponse({ status: "error", message: "Enter a name." }, 400);
  }
  if (typeof contact !== "string" || contact.length > 254) {
    return jsonResponse({ status: "error", message: "Enter a valid email address." }, 400);
  }

  // Org must exist, be open for orders, and not past a hard deadline —
  // enforced here, not just in the browser.
  // The shop as PUBLISHED (migrations/0076): open / deadline / delivery fees are what the shopper saw.
  // The shop's published catalog is read once for the whole order (priceLookups): its row here, every line's product below.
  const lookups = priceLookups();
  const orgRow = await getPublishedOrg(env.DB, orgId, lookups);
  if (!orgRow || !orgRow.ready) {
    return jsonResponse({ status: "error", message: "This shop is not currently accepting orders." }, 403);
  }
  if (orgRow.orderDeadline && orgRow.allowOrdersAfterDeadline === false) {
    // The end of the deadline day in the business's time zone (Global settings → Region): 11:59:59 pm there, the
    // moment the storefront's banner names and its catalog closes (catalog.js orderClosing_), with no grace period.
    const closesAt = Date.parse(localDayEndInstant(orgRow.orderDeadline, await resolveTimeZone(env)) || "");
    if (Number.isFinite(closesAt) && Date.now() > closesAt) {
      return jsonResponse({ status: "error", message: orgRow.closedMessage || "Ordering for this shop has closed." }, 403);
    }
  }
  if (!contact || !contact.includes("@") || !contact.includes(".")) {
    return jsonResponse({ status: "error", message: "Enter a valid email address." }, 400);
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 20) {
    return jsonResponse({ status: "error", message: "Those items aren't valid." }, 400);
  }
  // Each line's quantity is read once, by the same rule the rate quote used (lineQty in db.js):
  // what is priced, what the signed quote covers and what ships are one number. A quantity that
  // isn't a whole number from 1 to 50 is refused, never rounded or capped into one.
  if (items.some((it) => !it || typeof it !== "object" || Array.isArray(it) || lineQty(it.qty) === null)) {
    return jsonResponse({ status: "error", message: QTY_MESSAGE }, 400);
  }
  // The storefront keeps one order id per checkout until it hears back (storefront.js placeOrder), so an id already
  // saved is usually its retry after the first answer was lost. The very same order — same shop, name, email and
  // lines, placed in the last day, not voided — gets the answer the first one would have (ok, with its checkout
  // token), so the customer sees the confirmation and card step for THAT order and no second one is made. Asked
  // before anything else is re-checked (stock now held by the first try, a quote since expired…), and again if the
  // insert below meets the id. Anything else under that id is refused (409).
  const answerRepeatOrder = async () => {
    // (Can't tell — the database unreadable: carry on; the insert's own UNIQUE check still catches a repeat.)
    let prior = null;
    try {
      if (await env.DB.prepare("SELECT 1 AS x FROM orders WHERE orderId = ?").bind(orderId).first()) prior = await getOrderById(env.DB, orderId, { brief: true });
    } catch (_) { prior = null; }
    if (!prior) return null;
    const norm = (s) => String(s || "").trim().toLowerCase();
    const lines = (list) => (list || []).map(i => [i.productId || "", i.size || "", Number(i.qty) || 0].join("|")).sort().join(",");
    const same = !prior.voidedAt && prior.orgId === orgId && norm(prior.customerName) === norm(customerName) && norm(prior.contact) === norm(contact)
      && lines(prior.items) === lines(items) && Date.now() - Date.parse(prior.placedAt) < 24 * 3600e3;
    if (!same) return jsonResponse({ status: "error", message: "This order has already been received." }, 409);
    const checkoutToken = await signOrderToken(env, orderId);
    // A code used on it: the same discount, total and what's still owed the first answer gave.
    const withCode = prior.discountCode ? { discount: prior.discountAmount, discountCode: prior.discountCode, discountCodes: prior.discountCodes || [], total: prior.effectiveTotal, owed: prior.balanceDue } : {};
    // Gift cards already spent on it: what is still to pay is the first answer's too (the card step is skipped when nothing is).
    if (Number(prior.amountReceived) > 0 && !prior.discountCode) Object.assign(withCode, { owed: prior.balanceDue, paid: !!prior.paid });
    try { withCode.emailOn = typeof emailCanSend === "function" ? await emailCanSend(env) : true; } catch (_) { withCode.emailOn = true; }   // as the first answer
    return jsonResponse(prior.taxMode === "exclusive"
      ? { status: "ok", duplicate: true, taxMode: "exclusive", salesTax: prior.salesTax, total: prior.total, checkoutToken, ...withCode }
      : { status: "ok", duplicate: true, checkoutToken, ...withCode });
  };
  { const again = await answerRepeatOrder(); if (again) return again; }
  // …and its product is named by a string, as the catalog has it. (A number such as 101 would be
  // the same product to the database and a different key to a lookup — one reading there too.)
  if (items.some((it) => typeof it.productId !== "string" || !it.productId)) {
    return jsonResponse({ status: "error", message: "Those items aren't valid." }, 400);
  }

  // The customer's own designs (migrations/0054): each upload named in the cart must be one made on
  // this shop, for this line's product, in the last 24 hours. The same upload may be on several lines
  // (the same art in M and L). Looked up here, priced by priceItem, recorded on the order by insertOrder.
  let customByLine;
  try { customByLine = await customDesignsForCart_(env.DB, orgId, items); }
  catch (e) {
    if (!e || !e.userFacing) console.error("Looking up the customer's designs failed:", e);
    return jsonResponse({ status: "error", message: e && e.userFacing ? e.message : "We couldn't find your uploaded design — please upload it again." }, 400);
  }

  // Server-side pricing (priceCart_ above: the same pricing a discount code's check uses).
  let pricedItems;
  let subtotal = 0;
  try {
    ({ pricedItems, subtotal } = await priceCart_(orgId, items, customByLine, lookups));
  } catch (e) {
    // Only deliberate pricing messages ("Size XL not available…") reach the
    // customer; an internal error's text is logged, never echoed back.
    if (!e || !e.userFacing) console.error("Order pricing failed:", e);
    return jsonResponse({ status: "error", message: e && e.userFacing ? e.message : "We couldn't price your order — please refresh the page and try again." }, 400);
  }
  // Minimum order quantities (migrations/0123): pieces of each product across all its lines, against the published
  // product's minimum — the storefront's order is refused below it (staff orders are only warned).
  {
    let why = "";
    try { why = await cartMinQtyProblem_(env.DB, orgId, items, lookups); }
    catch (e) { console.error("Checking minimum quantities failed:", e); why = ""; }
    if (why) return jsonResponse({ status: "error", code: "belowMinQty", message: why }, 400);
  }

  // The cart's products as the catalog has them now (weights for the box and the parcel): read once, and only those.
  let cartProducts_ = null;
  const cartProducts = () => cartProducts_ || (cartProducts_ = getProductsByIds(env.DB, orgId, pricedItems.map(it => it.productId), { cart: lookups }));

  // Digital products (migrations/0086) aren't delivered: a cart of only those needs no delivery choice, and they add
  // nothing to a mixed cart's parcel.
  const digitalIds = new Set((await cartProducts().catch(() => [])).filter(p => p.digital).map(p => String(p.productId)));
  const digitalOnly = pricedItems.length > 0 && pricedItems.every(it => digitalIds.has(String(it.productId)));
  const digitalLines = pricedItems.filter(it => digitalIds.has(String(it.productId)));
  if (digitalLines.length && !featureOn("digital")) return jsonResponse({ status: "error", message: "Downloads aren't available right now — please contact the shop." }, 400);
  // A digital product with no file to send isn't shown in the shop (catalog.js); one still in a cart can't be ordered.
  if (digitalLines.length) {
    let withFiles = new Set();
    try {
      const { results: fr } = await env.DB.prepare("SELECT DISTINCT productId FROM product_files WHERE orgId = ?").bind(orgId).all();
      withFiles = new Set((fr || []).map(r => String(r.productId)));
    } catch (e) { withFiles = new Set(); }
    const empty = digitalLines.find(it => !withFiles.has(String(it.productId)));
    if (empty) return jsonResponse({ status: "error", message: `“${empty.name || "A download"}” isn't available right now — please remove it from your cart.` }, 400);
  }

  // A shop's set delivery dates (migrations/0131), in force while the shop shows its date and Scheduling is on (as the
  // cart offers them, catalog.js). A date picked is "At the <label>": the order is brought there, so it has no carrier
  // shipping, no ship-to address and no delivery option's fee. It must be one of the shop's dates, still open by its
  // order-by day, and one the cart's work can be ready for (the same plan the cart's estimate shows). A shop whose
  // customers can't choose shipping instead takes no order without a date.
  const shopDates = !digitalOnly && orgRow.showShipEstimate && featureOn("scheduling") && orgRow.deliveryDates
    ? normalizeDeliverySettings(orgRow.deliveryDates) : null;
  let deliveryDate = "", deliveryLabel = "";
  if (shopDates && body.deliveryDate != null && body.deliveryDate !== "") {
    const d = String(body.deliveryDate), today = await localToday(env);
    const open = isRealDay(d) && d > today && deliveryDatesBetween(shopDates, d, d).length === 1;
    const orderBy = open ? deliveryOrderBy(shopDates, d) : "";
    if (!open || (orderBy && today > orderBy)) {
      return jsonResponse({ status: "error", message: "That delivery date is no longer open for orders. Refresh the page to see the next one." }, 400);
    }
    let plan = null;
    try {
      plan = await cartDeliveryPlan_(orgId, orgRow, items.filter(it => it && !digitalIds.has(String(it.productId))).map(it => ({ productId: it.productId, qty: lineQty(it.qty),
        ...(typeof it.size === "string" && it.size ? { size: it.size.slice(0, 40) } : {}),
        ...(it.config && typeof it.config === "object" && !Array.isArray(it.config) ? { config: it.config } : {}) })), lookups);
    } catch (e) { console.error("Planning a delivery date failed:", e); plan = null; }   // unsure: the date's own checks stand
    if (plan) {
      const first = plan.d && p9Day_(plan.d.deliveryDay) ? plan.d.deliveryDay : "";
      if (!first || d < first) {
        return jsonResponse({ status: "error", code: "delivery_date_too_soon", message: first
          ? `This order can't be ready for the ${shopDates.label} on ${d}. The first one it can make is ${first}. Refresh the page to see it.`
          : plan.full ? `Our schedule is too full to plan this order for a ${shopDates.label} right now. Please contact the shop.`
          : `This order can't be ready for any ${shopDates.label} on our calendar yet. Please contact the shop.` }, 400);
      }
    }
    deliveryDate = d; deliveryLabel = shopDates.label;
  } else if (shopDates && !shopDates.allowShipping) {
    return jsonResponse({ status: "error", code: "delivery_date_needed", message: `Please pick the ${shopDates.label} you'd like this order at. Refresh the page if none shows.` }, 400);
  }
  const atMeeting = !!deliveryDate;

  // Shipping: a carrier rate is only accepted via a signed quote bound to
  // this org, this cart and this ZIP. No token = no carrier charge (either
  // local pickup, or a manual quote the admin bills separately later).
  let serverShippingCost = 0;
  let serverShippingMethod = "";
  // The ship-to address, whitelisted and with its state checked against the ZIP — the state
  // decides sales tax, and the quote below only binds the ZIP (cleanShippingAddress).
  // Region → country: "US" checks the formats; "OTHER" takes postal code and region as free text.
  const { country } = await getLocaleSettings(env.DB);
  const addrCheck = cleanShippingAddress(shippingAddress, country);
  if (addrCheck.error) return jsonResponse({ status: "error", message: addrCheck.error }, 400);
  let cleanAddr = addrCheck.address;
  // What this shop offers (migrations/0045): local pickup, carrier shipping, and its own flat-fee
  // options. The fee and wording of a custom option come from the shop's list, never the request.
  const delivery = Array.isArray(orgRow.deliveryOptions) && orgRow.deliveryOptions.length ? orgRow.deliveryOptions
    : [{ id: "pickup", type: "pickup", label: "Local pickup", fee: 0 }].concat(orgRow.shippingEnabled ? [{ id: "shipping", type: "shipping", label: "Shipping", fee: null }] : []);
  // Carrier rates are quoted by US ZIP only, so outside the US the shipping option isn't offered,
  // whatever the shop's list says (pickup and the shop's own options still are).
  // The same goes for an install with the Shipping feature switched off.
  const offersShipping = country === "US" && featureOn("shipping") && delivery.some(o => o.type === "shipping");
  // "Shipping, quote to follow": the cart fits no box, so there is no carrier rate to sign and the
  // shop sets the shipping afterwards. Only the server decides that (below) — the request merely asks.
  const manualShipping = !digitalOnly && !atMeeting && !shippingQuoteToken && !!body.manualShipping && !!cleanAddr;
  if (!atMeeting && (shippingQuoteToken || manualShipping) && !offersShipping) {
    return jsonResponse({ status: "error", message: country === "US" ? "This shop doesn't offer shipping — please choose another delivery option."
      : "Carrier shipping isn't available for this shop's region — please choose another delivery option." }, 400);
  }
  if (manualShipping) {
    // The same box picker /api/shipping runs, on the catalog's own types and weights. A cart that
    // fits a box can be quoted, so it must be: otherwise sending manualShipping:true would be a way
    // to have any order placed with no shipping charge at all.
    let fitsABox = true;
    try {
      const products = (await cartProducts()).filter(p => p.visible);
      const weightOf = new Map(products.map(p => [String(p.productId), p.weightOz]));
      let presets = null, packAs = null;
      try { presets = await getBoxPresets(env.DB); } catch (_) {}
      // The same package-size limits /api/shipping uses (product categories, migrations/0056).
      try { packAs = await getCategoryPackMap(env.DB); } catch (_) {}
      fitsABox = !!selectBox(pricedItems.map(it => ({
        type: it.type, qty: it.qty, weightOz: typeof weightOf.get(it.productId) === "number" ? weightOf.get(it.productId) : 0,
      })), presets, packAs);
    } catch (e) {
      console.error("Could not check the box for a quote-to-follow order:", e);
    }
    if (fitsABox) {
      return jsonResponse({ status: "error", message: "Shipping for this cart can be quoted now — please enter your ZIP and choose a shipping rate." }, 400);
    }
    // The address is where the parcel will go, and its state decides the sales tax — so it has to
    // be one the shop can ship to (street, city) with a ZIP the state check can vouch for
    // (cleanShippingAddress matched the two).
    if (!cleanAddr.line1 || !cleanAddr.city) {
      return jsonResponse({ status: "error", message: "Please enter the full shipping address — street, city, state and ZIP." }, 400);
    }
    if (!cleanAddr.zip || !zipStates(cleanAddr.zip).length) {
      return jsonResponse({ status: "error", message: "Please enter a valid ZIP code for the shipping address." }, 400);
    }
    serverShippingMethod = SHIPPING_QUOTE_PENDING;
  }
  if (digitalOnly) {
    // Nothing to ship or pick up: no address kept (it would only decide the tax of something that isn't sent).
    serverShippingMethod = "Digital delivery";
    cleanAddr = null;
  }
  if (atMeeting) {
    // Brought to the shop's delivery date: nothing to ship, no fee, and no address kept (the tax is the shop's own, as
    // for pickup).
    serverShippingMethod = ("At the " + deliveryLabel).slice(0, 100);
    cleanAddr = null;
  }
  if (!digitalOnly && !atMeeting && !shippingQuoteToken && !manualShipping) {
    const wanted = body.deliveryOptionId == null ? "" : String(body.deliveryOptionId);
    const choices = delivery.filter(o => o.type !== "shipping");
    // No id = a page loaded before the list existed: it could only mean local pickup.
    const pick = wanted ? choices.find(o => o.id === wanted) : (choices.find(o => o.type === "pickup") || (choices.length === 1 ? choices[0] : null));
    if (!pick) {
      return jsonResponse({ status: "error", message: wanted ? "That delivery option is no longer offered — please refresh the page and choose again."
        : (choices.length ? "Please choose a delivery option."
          : (offersShipping ? "Please enter your ZIP and choose a shipping rate." : "This shop has no delivery option available right now — please contact the shop.")) }, 400);
    }
    if (pick.type === "custom") { serverShippingCost = Number(pick.fee) || 0; serverShippingMethod = pick.label; }
    // Pickup and the shop's own options have no ship-to address — the storefront doesn't ask for
    // one. The ship-to state decides sales tax, so an address sent along with one of them is not
    // kept: a made-up out-of-state address on a pickup order would otherwise drop the order's tax.
    cleanAddr = null;
  }
  if (shippingQuoteToken && !digitalOnly && !atMeeting) {
    const q = await verifyQuote(env, shippingQuoteToken);
    if (!q.ok) return jsonResponse({ status: "error", message: q.reason }, 400);
    const cartKey = canonicalItems(items);
    if (!cartKey || q.orgId !== orgId || q.items !== cartKey) {
      return jsonResponse({ status: "error", message: "Your cart changed since shipping was quoted — please refresh shipping rates." }, 400);
    }
    if (!cleanAddr || cleanAddr.zip !== q.zip) {
      return jsonResponse({ status: "error", message: "Shipping ZIP doesn't match the quoted ZIP — please refresh shipping rates." }, 400);
    }
    // The state decides the tax and is only checked against the ZIP's prefix, so the ZIP has to be
    // one the table knows: an unassigned prefix would let the address name any state it liked.
    if (!zipStates(cleanAddr.zip).length) {
      return jsonResponse({ status: "error", message: "Please enter a valid ZIP code for the shipping address." }, 400);
    }
    serverShippingCost = q.amountCents / 100;
    serverShippingMethod = String(q.method || "").slice(0, 100);
  }
  // Rush (migrations/0082): asked for with the order, priced on the server from the shop's rule as published (its own,
  // else the global one) — never from the request. "To follow" means no fee yet: the shop sets it on the order and
  // collects it afterwards, so it doesn't hold up paying for the rest.
  let rush = null;
  if (body.rush === true) {
    const rushSettings = await getRushSettings(env.DB);
    const rule = resolveRushRule(orgRow, rushSettings);
    if (!rule) return jsonResponse({ status: "error", message: "This shop doesn't offer rush orders — please refresh the page." }, 400);
    const fee = rushFeeFor(rule, Math.round(Number(subtotal) * 100));
    rush = { cents: fee.cents, pending: fee.pending, taxable: rushSettings.taxable, rule };
  }
  // An optional "needed by" date becomes the order's due date (run queues put it first): today to a year out.
  let dueDate = "";
  if (body.neededBy != null && body.neededBy !== "") {
    const d = String(body.neededBy);
    const today = new Date().toISOString().slice(0, 10), yearOut = new Date(Date.now() + 366 * 86400000).toISOString().slice(0, 10);
    if (!isRealDay(d) || d < new Date(Date.now() - 86400000).toISOString().slice(0, 10) || d > yearOut) {
      return jsonResponse({ status: "error", message: "Please pick a 'needed by' date between today and a year from now." }, 400);
    }
    dueDate = d < today ? today : d;
  }
  // The delivery date picked (above): the order's due date becomes the day the work must be done by (the earlier of that
  // and any "needed by" date).
  if (deliveryDate) {
    const today = await localToday(env);
    const doneBy = deliveryWorkDoneBy(shopDates, deliveryDate, (normalizeCapacitySettings(await getCapacitySettings(env.DB))).shipDays);
    const due = doneBy < today ? today : doneBy;
    if (!dueDate || due < dueDate) dueDate = due;
  }
  const total = subtotal + serverShippingCost + (rush ? rush.cents / 100 : 0);
  // Full payment due by (migrations/0083): the rule's "days before" the needed-by date, never before today
  // (the business's own day — Region time zone).
  const rushPayBy = rush && dueDate ? rushPayByFor(rush.rule, dueDate, await localToday(env)) : "";

  // Weight from the catalog, not the client (used later for label purchase).
  let serverWeightOz = 0;
  try {
    const products = await cartProducts();
    const byId = Object.fromEntries(products.map(p => [p.productId, p]));
    serverWeightOz = pricedItems.reduce((sum, it) => {
      if (digitalIds.has(String(it.productId))) return sum;
      const w = productShipWeightOz(byId[it.productId], it.size);
      return sum + (w > 0 ? w : 8) * it.qty;
    }, 0);
  } catch (_) {}

  const order = {
    orderId, orgId, customerName: customerName.trim(), contact, paymentMethod: String(paymentMethod || "").slice(0, 40),
    subtotal, shippingCost: serverShippingCost, total,
    shippingMethod: serverShippingMethod,
    shippingAddress: cleanAddr,
    totalWeightOz: serverWeightOz,
    placedAt: new Date().toISOString(),
    ...(rush ? { rushRequested: true, rushFee: rush.cents / 100, rushFeePending: rush.pending, rushFeeTaxable: rush.taxable } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(rushPayBy ? { rushPayBy } : {}),
    ...(deliveryDate ? { deliveryDate, deliveryLabel } : {}),
  };

  // Discount codes (migrations/0115; more than one when the shop allows it, phase 6): each checked again here with this
  // order's email and the goods as priced above (the storefront's Apply only showed them), then together (percents add up,
  // amounts come off what is left, free shipping once — db.js planDiscountCodes), then one use of each claimed for this
  // order id — one conditional insert each, all or none, so two orders racing for a code's last use can't both have it.
  // What they take off is booked like a manual discount (order.discount).
  let discountUse = null;
  const wantedCodes = discountCodesOf_(body);
  if (wantedCodes.error) return jsonResponse({ status: "error", message: wantedCodes.error }, 400);
  // Gift cards (migrations/0120) are PAYMENTS, not discounts: they work with codes whatever the one-code rule says, take
  // what is owed after the codes, the shipping and the tax, and are spent once the order is saved (below). Asked for and
  // checked before anything is claimed, so a refusal leaves nothing behind.
  const wantedCards = giftCardsOf_(body);
  if (wantedCards.error) return jsonResponse({ status: "error", message: wantedCards.error }, 400);
  if (wantedCards.cards.length && !(await giftCardsAvailable_(orgRow))) return jsonResponse({ status: "error", message: GIFT_CARDS_OFF_MSG_ }, 400);
  // Net 30 (migrations/0121, 0128): at a shop that takes it, the order is saved HELD — not on terms, waiting like any
  // unpaid order — because the email typed proves nothing about who typed it. If that email belongs to a customer whose
  // record allows Net 30, a one-time confirm link goes to the address on the record (after the response, below); staff
  // can confirm or refuse it from the order either way. The answer is the same whether or not the email is such a
  // customer's: nothing here tells anyone who is one. The PO they typed is kept for when it is confirmed.
  let net30Hold = null;
  if (String(paymentMethod || "").trim() === "Net 30") {
    const po = poNumberOf_(body.poNumber);
    if (po.error) return jsonResponse({ status: "error", message: po.error }, 400);
    if (!(await net30ShopOn_(orgRow)) || !(await net30HoldReady(env.DB))) return jsonResponse({ status: "error", message: NET30_NOT_AVAILABLE_MSG_ }, 400);
    net30Hold = { customer: await net30CustomerFor_(env.DB, contact) };
    order.paymentMethod = "Net 30";
    order.net30Held = true;
    if (po.value) order.poNumber = po.value;
  }
  // The large order discount (migrations/0132): the order's shipping surcharge back when its blanks to buy reach every
  // vendor's free shipping. It comes off first; codes then work on what is left (a percent code never takes a share of
  // the surcharge the large order discount gives back). Worked out here, never taken from the page.
  let largeCents = 0;
  try { largeCents = Math.min(await largeOrderCentsFor_(orgId, items, pricedItems, lookups), Math.round(subtotal * 100)); }
  catch (e) { console.error("Large order discount failed:", e); largeCents = 0; }   // no discount rather than no order
  if (wantedCodes.codes.length) {
    if (!featureOn("discounts")) return jsonResponse({ status: "error", message: DISCOUNTS_OFF_MSG }, 400);
    const got = await resolveDiscountCodes_(env.DB, { codes: wantedCodes.codes, orgId, email: contact.trim(), goodsCents: Math.round(subtotal * 100) - largeCents,
      minGoodsCents: Math.round(subtotal * 100), shippingCents: Math.round(serverShippingCost * 100), today: await localToday(env) });
    if (got.notReady) return jsonResponse({ status: "error", message: DISCOUNTS_OFF_MSG }, 400);
    if (got.error) return jsonResponse({ status: "error", message: got.error }, 400);
    // One person's code: the page must have confirmed the address (checkDiscountCode's emailed number).
    let emailUnconfirmed = false;
    if (got.personal.length) {
      if (await emailCodesOn_(env)) {
        for (const p of got.personal) {
          if (!(await hasEmailProof(env, p.codeId, contact, body.discountProofs))) {
            return jsonResponse({ status: "error", code: "discount_email_code", discountCode: p.code,
              message: `Confirm your email for code ${p.code}: remove it, press Apply and type the number we email you.` }, 400);
          }
        }
      } else emailUnconfirmed = true;
    }
    const claim = await claimResolvedCodes_(env.DB, orderId, contact, got);
    if (!claim || !claim.ok) {
      // The same order sent twice at once: the first try holds this order id's uses, so this is its repeat.
      { const again = await answerRepeatOrder(); if (again) return again; }
      return jsonResponse({ status: "error", message: (claim && claim.reason) || "This code has reached its limit." }, 400);
    }
    // `already`: this order id held live uses of these codes before this request (the same order sent twice at once),
    // so those uses are the other try's, not ours to give back if the insert fails.
    discountUse = { ...got, claimedHere: !claim.already };
    order.discount = { cents: got.goodsOffCents, note: got.note + (emailUnconfirmed ? EMAIL_UNCONFIRMED_NOTE_ : ""), ...(got.shippingOffCents ? { shippingCents: got.shippingOffCents } : {}) };
  }
  // Booked with the order's discount, its note saying so first, and kept apart in orders.largeOrderCents.
  if (largeCents > 0) {
    const codeCents = order.discount ? Math.round(Number(order.discount.cents) || 0) : 0;
    const note = order.discount && order.discount.note ? LARGE_ORDER_NOTE_ + "; " + order.discount.note : LARGE_ORDER_NOTE_;
    order.discount = { ...(order.discount || {}), cents: largeCents + codeCents, note };
    order.largeOrderCents = largeCents;
  }

  // What the order comes to, as recorded (insertOrder works the tax out per line; with tax added
  // on top it's part of the total). The storefront shows these figures, never its own estimate.
  let placed;
  try {
    // A line for a product + size in the shop's finished stock is filled from it (migrations/0060).
    placed = (await insertOrder(env.DB, order, pricedItems, { fillFromStock: true, lookups })) || {};
  } catch (e) {
    // No order, so the use claimed above for it is given back (only one this request took) — unless another copy of
    // this order (sent twice at once) has just written it with the discount: the use is keyed by the order id, so it
    // is that order's now.
    let keepUse = false;
    if (discountUse && discountUse.claimedHere && /UNIQUE constraint failed: orders\.orderId/i.test(String(e && e.message))) {
      try {
        keepUse = Number(((await env.DB.prepare("SELECT discountCents FROM orders WHERE orderId = ?").bind(orderId).first()) || {}).discountCents) > 0;
        // …or a free-shipping code's discount (migrations/0120; the column may not be there yet).
        if (!keepUse) keepUse = Number(((await env.DB.prepare("SELECT shippingDiscountCents FROM orders WHERE orderId = ?").bind(orderId).first().catch(() => null)) || {}).shippingDiscountCents) > 0;
      }
      catch (_) { keepUse = false; }
    }
    if (discountUse && discountUse.claimedHere && !keepUse) {
      try { await releaseDiscountCodeUse(env.DB, orderId, new Date().toISOString()); }
      catch (re) { console.error("Giving back a discount code's use failed for", orderId, re); }
    }
    // The same order id twice (a double click, a retry after a lost answer): the order is already
    // there, so say so plainly instead of failing with an error page.
    if (/UNIQUE constraint failed: orders\.orderId/i.test(String(e && e.message))) {
      const again = await answerRepeatOrder();
      if (again) return again;
      return jsonResponse({ status: "error", message: "This order has already been received." }, 409);
    }
    throw e;
  }

  // Shop news and discounts (migrations/0117): the box at checkout, sent only when it was shown. A failure here
  // never fails the order.
  if (typeof body.marketingOptIn === "boolean" && featureOn("emailCampaigns") && typeof setMarketingChoice === "function") {
    try { await setMarketingChoice(env.DB, contact, body.marketingOptIn, "checkout"); }
    catch (e) { console.error("Saving the marketing choice failed for", orderId, e); }
  }

  // The saved order, for the card results, the emails and the Net 30 link: read once, after the cards are spent.
  let saved_ = null;
  const savedOrder = async () => {
    try { return await (saved_ || (saved_ = (async () => {
      const o = await getOrderById(env.DB, orderId, { brief: true });
      return o && { ...o, shop: await getOrgById(env.DB, orgId, lookups).catch(() => null) };   // the shop's own row, already read
    })())); } catch (_) { saved_ = null; return null; }
  };

  // Gift cards typed at checkout: spent now, in order, after the codes, shipping and tax, each up to its amount and what
  // is still owed (db.js redeemGiftCard: one conditional update each, with the payment). A card that is refused is
  // reported and the rest of the order goes on as chosen — it is paid by the method picked, for what the cards didn't
  // cover. Done before the confirmation email is read back, so the email shows them as payments.
  let cardResults = null, cardAfter = null;
  if (wantedCards.cards.length) {
    cardResults = await redeemOrderGiftCards_(env.DB, { orderId, cards: wantedCards.cards, by: "customer" });
    cardAfter = await savedOrder();
    if (cardAfter && cardAfter.paid) await deliverDigital_(orderId);
  }

  // The customer's "order received" email goes out AFTER the response: sending can take a second
  // or more, and the customer shouldn't wait on it — the order is already saved. waitUntil keeps
  // the Worker alive until it finishes; receivedEmailAt is only stamped on a confirmed send, so a
  // failure still shows as "—" in the admin (and the Resend button works).
  // The owner hears about new orders in the 6 AM daily roll-up (/api/daily-digest).
  const sendReceived = (async () => {
    // The tax recorded for this order (backed out per line in insertOrder), so
    // the receipt shows exactly what's on the books.
    // The saved order is what the email shows: each line's own tax (so prices read before tax), the
    // totals and balance as booked. Only if it can't be read back does the email fall back to what was sent.
    const saved = await savedOrder();
    const receivedSent = await sendOrderReceivedEmail(env, saved ? { ...saved, manualShipping: manualShipping || saved.shippingPending }
      : { ...order, items: pricedItems, manualShipping });
    if (receivedSent) {
      await setOrderEmailTimestamp(env.DB, orderId, "receivedEmailAt", new Date().toISOString());
    }
    // The owner's own copy, right away, when Communications says so (live "New orders"); otherwise the roll-up lists it.
    // Its own try: a failure here never touches the customer's email or the order (send_ records it as an email problem).
    try { await sendOwnerNewOrderEmail(env, saved ? { ...saved, items: saved.items || pricedItems } : { ...order, items: pricedItems }); }
    catch (e) { console.error("The new-order email to the owner failed for", orderId, e); }
  })().catch((e) => console.error("Order-received email failed for", orderId, e));
  if (typeof context.waitUntil === "function") context.waitUntil(sendReceived);
  else await sendReceived;

  // Held for Net 30 (migrations/0128) with an email that is an approved customer's: the confirm link goes to the address
  // on that customer's record, after the response (so the answer takes the same time either way). Not on the desktop
  // edition (no site for the link to open) nor without email set up: then staff confirm it from the order.
  if (net30Hold && net30Hold.customer && !isDesktopEdition(env)) {
    const sendConfirm = (async () => {
      if (typeof emailCanSend === "function" && !(await emailCanSend(env))) return;
      const token = await newNet30ConfirmToken(env.DB, orderId);
      if (!token) return;
      const base = orgRow.subdomain ? `https://${orgRow.subdomain}.${rootDomain(env)}` : new URL(request.url).origin;
      const saved = await savedOrder();
      const sent = await sendNet30ConfirmEmail(env, { to: net30Hold.customer.email, customerName: customerName.trim(), orderId, orgName: orgRow.name || "",
        confirmUrl: `${base}/?net30confirm=${encodeURIComponent(token)}`, days: NET30_CONFIRM_TTL_DAYS, total: saved ? saved.effectiveTotal : null });
      // Not sent: no link is on record as sent (the order says none was), and staff confirm it.
      if (!sent) await clearNet30ConfirmLink(env.DB, orderId);
    })().catch((e) => console.error("Net 30 confirm email failed for", orderId, e));
    if (typeof context.waitUntil === "function") context.waitUntil(sendConfirm);
    else await sendConfirm;
  }

  // checkoutToken: what lets THIS customer start a card payment for this order (see http.js).
  const checkoutToken = await signOrderToken(env, orderId);
  // emailOn: whether this install can email at all, so the confirmation promises a copy only when one can go.
  let emailOn = true;
  try { if (typeof emailCanSend === "function") emailOn = await emailCanSend(env); } catch (_) {}
  // With a code: the discount, the total after it and what's still to pay (all of it: nothing is paid yet), whatever
  // the tax mode, so the confirmation and the card step use the server's figures.
  let withCode = {};
  if (discountUse) {
    const discount = placed.discount != null ? Number(placed.discount) : discountUse.goodsOffCents / 100;
    const owed = placed.total != null ? Number(placed.total) : Math.max(0, Math.round(total * 100) - discountUse.goodsOffCents - discountUse.shippingOffCents) / 100;
    withCode = { discount, discountCode: discountUse.names.join(", "), discountCodes: discountUse.names, total: owed, owed,
      ...(discountUse.shippingOffCents ? { shippingDiscount: discountUse.shippingOffCents / 100 } : {}) };
  }
  // Gift cards (spent above): `giftCards` lists each card's result, with its reason when it was refused. `owed` is what is
  // still to pay (0 when the cards covered it all: the page skips the card step, and `paid` is true); `total` stays what
  // the order comes to.
  if (cardResults) {
    withCode = { ...withCode, giftCards: cardResults,
      ...(cardAfter ? { owed: Number(cardAfter.balanceDue), paid: !!cardAfter.paid, ...(withCode.total == null ? { total: Number(cardAfter.effectiveTotal) } : {}) } : {}) };
  }
  // Net 30: no card step — the thank-you page says the order waits for Net 30 to be confirmed (net30Held). The same
  // answer for every email: no days, nothing about whether the address is an approved customer's.
  if (net30Hold) withCode = { ...withCode, net30: true, net30Held: true };
  return jsonResponse(placed.taxMode === "exclusive"
    ? { status: "ok", taxMode: "exclusive", salesTax: placed.salesTax, total: placed.total, checkoutToken, emailOn, ...withCode }
    : { status: "ok", checkoutToken, emailOn, ...withCode });
}

export async function onRequestGet() {
  return jsonResponse({ status: "error", message: "Use POST for this endpoint." }, 405);
}

// The customer's own designs named in a storefront cart → one `opts.custom` per line (priceItem): an
// ordinary line names its upload as `customUploadId`, a configurable line on each custom location
// (`{location, custom: true, uploadId}`). Every upload must belong to this shop and this line's
// product and be under 24 hours old. Throws a customer-facing error otherwise.
const UPLOAD_ID_RE = /^[a-f0-9]{32}$/;
const UPLOAD_MAX_AGE_MS = 24 * 3600 * 1000;
async function customDesignsForCart_(db, orgId, items) {
  const wanted = items.map((it) => {
    const m = new Map();
    if (it.customUploadId != null) m.set(CUSTOM_PLAIN_LOCATION, it.customUploadId);
    const locs = it.config && Array.isArray(it.config.locations) ? it.config.locations : [];
    for (const l of locs) if (l && (l.custom === true || l.graphicId === "custom") && l.uploadId != null && l.location != null) m.set(String(l.location), l.uploadId);
    return m;
  });
  const ids = [...new Set(wanted.flatMap((m) => [...m.values()]))];
  if (!ids.length) return items.map(() => ({}));
  if (ids.some((id) => typeof id !== "string" || !UPLOAD_ID_RE.test(id)) || ids.length > 40) throw userError_("We couldn't find your uploaded design — please upload it again.");
  let rows = [];
  try {
    ({ results: rows } = await db.prepare("SELECT * FROM customer_design_uploads WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all());
  } catch (e) { if (!/no such table/i.test(String(e && e.message))) throw e; }
  const byId = new Map(rows.map((r) => [r.id, r]));
  return wanted.map((m, n) => {
    const out = {};
    for (const [loc, id] of m) {
      const r = byId.get(id);
      if (!r || r.orgId !== orgId || r.productId !== items[n].productId) throw userError_("We couldn't find your uploaded design — please upload it again.");
      if (!(Date.now() - Date.parse(r.createdAt) < UPLOAD_MAX_AGE_MS)) throw userError_("Your uploaded design has expired — please upload it again.");
      out[loc] = { uploadId: r.id, fileKey: r.fileKey, fileName: r.fileName, fileExt: r.fileExt };
    }
    return out;
  });
}
const userError_ = (message) => Object.assign(new Error(message), { userFacing: true });
// The files a line's custom entries name, once each.
function customFilesOf_(config) {
  const seen = new Set(), out = [];
  for (const l of (config && Array.isArray(config.locations) ? config.locations : [])) {
    if (!l || !l.custom || !l.fileKey || seen.has(l.fileKey)) continue;
    seen.add(l.fileKey);
    out.push({ fileKey: l.fileKey, fileName: l.fileName || "", fileExt: l.fileExt || "" });
  }
  return out;
}
