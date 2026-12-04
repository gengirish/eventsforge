import { isSecretBoxConfigured } from "@/lib/secret-box";
import { isRazorpayOauthConfigured } from "@/lib/razorpay-oauth";
import { getConnectionStatus } from "@/lib/razorpay-connect";
import type { RazorpayConnectDto } from "@/app/api/_dto";

/**
 * The Razorpay Connect block of `OrgDto`. Built from `getConnectionStatus()`, which selects no
 * token column to begin with, so nothing here can leak one.
 *
 * Detail (account id, mode, issue, expiry, who/when) is OWNER-only; `configured` and
 * `connected` go to every admin because "Publish now" depends on them.
 */
export async function loadRazorpayConnectDto(
  orgId: string,
  isOwner: boolean
): Promise<RazorpayConnectDto> {
  const configured = isRazorpayOauthConfigured() && isSecretBoxConfigured();
  const status = await getConnectionStatus(orgId);
  const detail = isOwner && status;
  return {
    configured,
    connected: status?.connected ?? false,
    accountId: detail ? status.accountId : null,
    mode: detail ? status.mode : null,
    issue: detail ? status.issue : null,
    refreshExpiresAt: detail ? status.refreshExpiresAt.toISOString() : null,
    connectedAt: detail ? status.connectedAt.toISOString() : null,
    connectedByAdminId: detail ? status.connectedByAdminId : null,
  };
}
