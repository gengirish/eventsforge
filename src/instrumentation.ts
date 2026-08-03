import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("../sentry.server.config");

    // Registers the ticket-delivery handler `fulfillOrder()` calls after a payment commits.
    // Imported for its side effect, and only here: `src/lib/checkout.ts` deliberately knows
    // nothing about the email stack, so the money path never drags an SDK into a unit test.
    // Node runtime only — it touches Prisma and the AgentMail client.
    await import("@/lib/ticket-delivery");
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("../sentry.edge.config");
  }
}

// No-op when Sentry.init was never called (no DSN configured).
export const onRequestError = Sentry.captureRequestError;
