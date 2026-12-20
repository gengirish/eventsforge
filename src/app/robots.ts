import type { MetadataRoute } from "next";

import { siteUrl } from "@/lib/site-url";

/**
 * The `Disallow` list is the bearer-token and staff-only surfaces.
 *
 * Each of them already sets `robots: { index: false }` in its own metadata — but a meta tag is
 * only read by a crawler that has **already fetched the URL**, and for `/t/<token>` the fetch
 * *is* the exposure. This stops it one step earlier. The existing meta tags stay as defence in
 * depth.
 *
 * The paths are not secrets: `/t/…` appears in every ticket email. The *token* is the secret,
 * and no token appears here.
 *
 * Worth knowing for anyone editing this: `Disallow` and `noindex` do not compose — a page a
 * crawler is told not to fetch can never be crawled to discover its `noindex`, so a disallowed
 * URL can still surface as a bare link if something external points at it. For unguessable
 * bearer-token URLs that trade is right: we never want them fetched at all.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/t/", // ticket wallet — the path is the bearer credential
        "/receipt/", // payment receipt — the path is the bearer credential
        "/refund/", // refund destination claim links
        "/transfer/", // ticket transfer claim links
        "/scan", // door scanner, staff only
        "/offline", // service-worker fallback, meaningless to a crawler
        "/dashboard/",
        "/admin", // operator console, staff only
        "/sign-in",
        "/sign-up",
        "/api/",
      ],
    },
    sitemap: `${siteUrl()}/sitemap.xml`,
  };
}
