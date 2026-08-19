import type { MDXComponents } from "mdx/types";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { HelpLink } from "@/components/help/help-link";

import { Callout } from "./callout";
import { Diagram } from "./diagram";
import { Figure } from "./figure";
import { HelpProseLink, Kbd, Num } from "./inline";
import { Step, Steps } from "./steps";
import { VerdictList } from "./verdict-list";

/**
 * Everything an article may reach for.
 *
 * The primitives are the *same objects the product uses*, not lookalikes — an article showing a
 * "Paid" chip renders the identical `Badge` the orders table renders, so a reader matching the
 * page to their screen is matching the real thing. A second set of doc-only components is how
 * a help centre starts describing a product that no longer looks like that.
 *
 * `a` is overridden so internal links become client-side transitions and external ones get
 * `rel` and a spoken "(opens in a new tab)". Everything else — headings, paragraphs, lists,
 * `code`, `pre`, `kbd`, `hr`, tables — is left to the element defaults, styled once by
 * `.prose prose-forge` in `globals.css` (DESIGN.md §10). Mapping them to components here would
 * split that styling across two files and guarantee they drift.
 */
export const HELP_MDX_COMPONENTS: MDXComponents = {
  a: HelpProseLink,

  // Article furniture.
  Callout,
  Steps,
  Step,
  Diagram,
  Figure,
  Num,
  Kbd,
  VerdictList,

  // Product primitives, shared with the app.
  Badge,
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Separator,
  HelpLink,
};
