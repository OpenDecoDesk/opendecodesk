// No mode flag in a browser or a request can transfer ownership.
export async function exchangeSide(db) {
  try {
    return (await db.prepare("SELECT side FROM exchange_pair WHERE id=1").first())?.side || "";
  } catch (e) {
    if (/no such table: (?:main\.)?exchange_pair/i.test(String(e.message))) return "";
    throw e;
  }
}

const allowed = new Set(["resendEmail","resendDownloads","resetDownloads","revokeDownloads","getOrderForReorder",
  "getReceiptEmailState","backfillStripeFees","saveBoardView","deleteBoardView","setBoardViewRoles","resetBoardView"]);
const blocked = new Set(["saveSetupWizard","updateGiftCardSettings","updateTermsSettings","buyGiftCard","checkGiftCard","confirmNet30Order","checkNet30","updateAccountingSettings","updateMachineSettings",
  "updateCapacitySettings","saveVendorConnection","linkVendorConnectionBlanks","deleteVendorConnection","createTestTransaction"]);
const operational = /^(orders|run|transfer|inventory|production|scheduling|finance|supplies|time|quotes|giftcards)\./;

export function desktopOwns(action, permissions) {
  if (allowed.has(action)) return false;
  if (blocked.has(action)) return true;
  return Array.isArray(permissions) && permissions.some(([area,level]) =>
    (operational.test(area) && level!=="read") || /^(reports|finance)\./.test(area));
}
