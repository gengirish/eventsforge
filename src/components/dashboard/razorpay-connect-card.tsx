"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { api } from "@/components/api-client";
import { formatDate } from "@/components/format";
import { HelpLink } from "@/components/help/help-link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { RazorpayConnectDto } from "@/app/api/_dto";
import {
  DEFAULT_TIMEZONE,
  RAZORPAY_CONNECT_OUTCOMES,
  RAZORPAY_DASHBOARD_URL,
  type RazorpayConnectOutcome,
} from "@/lib/constants";

/**
 * Settings → Payments → Razorpay.
 *
 * **Connect is a plain navigation, not a fetch.** `GET /api/org/razorpay/connect` answers a 303
 * to Razorpay's consent page, and a fetch cannot follow a redirect to another origin into a
 * top-level page. So it is an `<a href>`, styled as a button.
 *
 * **The `?razorpay=` outcome is parsed on the server** (`parseRazorpayOutcome`, a plain module,
 * because a function exported from this client file cannot be called by the page) and arrives
 * here as an enum. The toast fires once, then the param is stripped so a refresh does not repeat
 * it. A toast is not a `setState`, so it sits in an effect without tripping the lint rule.
 *
 * Detail below OWNER is `null` in the DTO. The settings page is OWNER-only today, but this
 * component renders on `configured` / `connected` alone when the rest is absent.
 */

const CONNECT_HREF = "/api/org/razorpay/connect";

const WARNING_BOX =
  "space-y-2 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-3 py-2 text-sm";

export function RazorpayConnectCard({
  connect,
  outcome,
  reconnectDue,
  connectedByYou,
}: {
  connect: RazorpayConnectDto;
  outcome: RazorpayConnectOutcome | null;
  /** Computed by the server (`reconnectDue`): it needs the clock. */
  reconnectDue: boolean;
  /** Whether the signed-in admin is the one who connected. Names are not resolved. */
  connectedByYou: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!outcome) return;
    const o = RAZORPAY_CONNECT_OUTCOMES[outcome];
    if (o.tone === "success") toast.success(o.text);
    else if (o.tone === "info") toast.info(o.text);
    else toast.error(o.text);
    router.replace(pathname, { scroll: false });
  }, [outcome, pathname, router]);

  async function disconnect() {
    if (pending) return;
    setPending(true);
    setError(null);
    const res = await api.del<{ disconnected: boolean; wasConnected: boolean }>("/api/org/razorpay");
    setPending(false);
    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/settings");
        return;
      }
      // Verbatim: the 409 names how many live events still depend on the connection.
      setError(res.error);
      return;
    }
    setConfirming(false);
    toast.success("Razorpay account disconnected");
    router.refresh();
  }

  const connectedAtLabel = connect.connectedAt
    ? formatDate(connect.connectedAt, DEFAULT_TIMEZONE)
    : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Payments — Razorpay</CardTitle>
        <CardDescription>
          Take payments straight into your own Razorpay account. Events opt in under &ldquo;How
          buyers pay&rdquo; by choosing &ldquo;Your Razorpay account&rdquo;.{" "}
          <HelpLink to="organizers/connect-razorpay" label="How connecting works" />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!connect.configured && !connect.connected ? (
          <p className="text-sm text-[var(--ink-muted)]">
            Connecting your own Razorpay account is not available on this platform yet. Events can
            still sell through the Razorpay gateway or direct UPI.
          </p>
        ) : !connect.connected ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild>
                <a href={CONNECT_HREF}>Connect Razorpay</a>
              </Button>
            </div>
            <p className="text-xs text-[var(--ink-muted)]">
              No Razorpay account? You can sign up inside the Connect flow.
            </p>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="positive">Connected</Badge>
              {connect.mode ? (
                <Badge variant={connect.mode === "live" ? "default" : "warning"}>
                  {connect.mode === "live" ? "Live mode" : "Test mode"}
                </Badge>
              ) : null}
            </div>

            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
              {connect.accountId ? (
                <>
                  <dt className="text-[var(--ink-muted)]">Account</dt>
                  <dd className="numeric break-all">{connect.accountId}</dd>
                </>
              ) : null}
              {connectedAtLabel ? (
                <>
                  <dt className="text-[var(--ink-muted)]">Connected</dt>
                  <dd>
                    {connectedAtLabel}
                    {connectedByYou ? " by you" : ""}
                  </dd>
                </>
              ) : null}
            </dl>

            {connect.issue === "ACCOUNT" ? (
              <div role="status" className={WARNING_BOX}>
                <p className="text-[var(--warning)]">
                  Razorpay refused a payment because this account is not fully activated, so
                  buyers cannot check out on events using it.
                </p>
                <Button asChild variant="outline" size="sm">
                  <a href={RAZORPAY_DASHBOARD_URL} target="_blank" rel="noopener noreferrer">
                    Finish activating your Razorpay account
                  </a>
                </Button>
              </div>
            ) : null}

            {reconnectDue ? (
              <div role="status" className={WARNING_BOX}>
                <p className="text-[var(--warning)]">
                  {connect.issue === "AUTH"
                    ? "Razorpay no longer accepts this connection. Reconnect to keep selling on events that use it."
                    : "This connection is close to expiring. Reconnect to renew it before buyers are affected."}
                </p>
                <Button asChild variant="outline" size="sm">
                  <a href={CONNECT_HREF}>Reconnect Razorpay</a>
                </Button>
              </div>
            ) : null}

            {confirming ? (
              <div
                role="group"
                aria-label="Confirm disconnect"
                className="space-y-3 rounded-[var(--radius-base)] border border-[var(--critical)] px-3 py-3"
              >
                <p className="text-sm">
                  Disconnect this Razorpay account? Events on &ldquo;Your Razorpay account&rdquo;
                  stop taking payments, and refunds for payments already taken must then be made
                  from Razorpay&rsquo;s own dashboard.
                </p>
                {error ? (
                  <p role="alert" className="text-sm text-[var(--critical)]">
                    {error}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => void disconnect()}
                    disabled={pending}
                    aria-busy={pending}
                  >
                    {pending ? (
                      <>
                        <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                        Disconnecting…
                      </>
                    ) : (
                      "Yes, disconnect"
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setConfirming(false);
                      setError(null);
                    }}
                    disabled={pending}
                  >
                    Keep connected
                  </Button>
                </div>
              </div>
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(true)}>
                Disconnect
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
