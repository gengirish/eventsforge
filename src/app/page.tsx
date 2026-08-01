import Link from "next/link";
import { CITIES } from "@/lib/constants";

// Placeholder landing page. Phase 8 replaces this with the real discovery surface
// (featured events + city picker, SSR + ISR). Keep it dependency-free: it must render
// with no database and no Clerk keys.
export default function Home() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-3xl flex-col justify-center gap-8 px-6 py-16">
      <div className="space-y-3">
        <p className="text-sm font-medium tracking-widest text-muted-foreground uppercase">
          EventsForge
        </p>
        <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
          Sell tickets, collect registrations, scan at the door.
        </h1>
        <p className="text-lg text-muted-foreground text-pretty">
          Conferences, workshops, marathons, treks, meetups. Free events stay free.
        </p>
      </div>

      <nav aria-label="Browse by city" className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">Browse by city</h2>
        <ul className="flex flex-wrap gap-2">
          {CITIES.map((city) => (
            <li key={city.slug}>
              <Link
                href={`/${city.slug}`}
                className="inline-block rounded-full border border-border px-3 py-1 text-sm hover:bg-muted"
              >
                {city.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </main>
  );
}
