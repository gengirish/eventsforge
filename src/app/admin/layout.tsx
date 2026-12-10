import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ClerkBoundary } from "@/components/clerk-boundary";
import { Toaster } from "@/components/ui/sonner";

/**
 * The platform operator's console. Staff only: out of search results (and `robots.ts` disallows
 * the path) even though the server is what guards it. ClerkProvider is mounted here for the same
 * reason the dashboard mounts it in its own layout rather than the root one.
 */
export const metadata: Metadata = {
  title: "Operator console",
  robots: { index: false, follow: false },
};

export default function AdminLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <ClerkBoundary>
      <div className="flex min-h-dvh flex-col">
        {children}
        <Toaster />
      </div>
    </ClerkBoundary>
  );
}
