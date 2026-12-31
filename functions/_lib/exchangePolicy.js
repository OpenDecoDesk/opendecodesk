// The original action still enforces the user's permissions, password proof,
// payment balance and checkout-session expiry before a web cancellation.
const allowed = new Set(["voidOrder","bulkVoidOrders","getStaleUnpaidOrders","cancelLineItem","bulkCancelLineItems",
  "priceDecoration","getDiscountRules","resendEmail","resendDownloads","resetDownloads","revokeDownloads","getOrderForReorder",
  "getReceiptEmailState","backfillStripeFees","saveBoardView","deleteBoardView","setBoardViewRoles","resetBoardView"]);
const blocked = new Set(["getBranchJobs","saveBranchScope","saveSetupWizard","updateGiftCardSettings","updateTermsSettings","buyGiftCard","checkGiftCard","confirmNet30Order","checkNet30","updateAccountingSettings","updateMachineSettings",
  "updateCapacitySettings","saveVendorConnection","linkVendorConnectionBlanks","deleteVendorConnection","createTestTransaction"]);
const operational = /^(orders|run|transfer|inventory|production|scheduling|finance|supplies|time|quotes|giftcards)\./;

export function desktopOwns(action, permissions) {
  if (allowed.has(action)) return false;
  if (blocked.has(action)) return true;
  return Array.isArray(permissions) && permissions.some(([area,level]) =>
    (operational.test(area) && level!=="read") || /^(reports|finance)\./.test(area));
}
