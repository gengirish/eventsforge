import { NextResponse } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import { PLAN_LIMIT_CODE, type PlanRefusal } from "@/lib/plans";

/**
 * The one response shape for a plan refusal: 409 with `code: "PLAN_LIMIT"` and the human
 * sentence from `src/lib/plans.ts`. 409 rather than 402/403 for the reason `GATEWAY_RETIRED`
 * uses it: the request is well-formed and authorized, and conflicts with the org's current state.
 */
export function planLimitResponse(refusal: PlanRefusal): NextResponse {
  return NextResponse.json<ApiResponse<never>>(
    { success: false, code: PLAN_LIMIT_CODE, error: refusal.message },
    { status: 409 }
  );
}
