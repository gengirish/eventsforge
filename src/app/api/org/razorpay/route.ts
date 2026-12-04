import { NextResponse } from "next/server";
import { apiOk, requireRole, withApiErrors } from "@/lib/auth";
import type { ApiResponse } from "@/lib/api-response";
import { prisma } from "@/lib/prisma";
import { disconnect } from "@/lib/razorpay-connect";

/**
 * DELETE /api/org/razorpay — disconnect the organization's Razorpay account. OWNER only.
 *
 * Refused while any PUBLISHED, not-yet-ended event sells on the connected rail: disconnecting
 * would make it unsellable mid-sale. Past events do not block it. The refusal is a 409 with
 * code `CONNECTED_EVENTS_LIVE` so the UI can branch on it, and the message names how many.
 */
export type RazorpayDisconnectDto = { disconnected: true; wasConnected: boolean };

export const DELETE = withApiErrors(async (): Promise<Response> => {
  const session = await requireRole("OWNER");

  const live = await prisma.event.count({
    where: {
      orgId: session.orgId,
      paymentMode: "RAZORPAY_CONNECT",
      status: "PUBLISHED",
      endsAt: { gt: new Date() },
    },
  });
  if (live > 0) {
    return NextResponse.json<ApiResponse<never>>(
      {
        success: false,
        code: "CONNECTED_EVENTS_LIVE",
        error:
          live === 1
            ? "1 live event sells through this Razorpay account. Move it to another payment method or unpublish it before disconnecting."
            : `${live} live events sell through this Razorpay account. Move them to another payment method or unpublish them before disconnecting.`,
      },
      { status: 409 }
    );
  }

  const result = await disconnect(session.orgId);
  return apiOk<RazorpayDisconnectDto>({ disconnected: true, wasConnected: result.wasConnected });
});
