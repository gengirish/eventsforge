import Image from "next/image";

/**
 * An image with a caption, on the same matte as `Diagram`.
 *
 * **Shipped with zero product screenshots, on purpose.** A screenshot of a dashboard is the
 * fastest-rotting thing a help centre can hold: it dates the moment a button moves, and a stale
 * one actively misleads — a reader trusts a picture over the prose beside it. Reserve this for
 * illustrations that cannot go out of date (the white QR plate, printed collateral), and only
 * add product screenshots once there is a process for refreshing them.
 */
export function Figure({
  src,
  alt,
  caption,
  width,
  height,
}: {
  src: string;
  alt: string;
  caption?: string;
  width: number;
  height: number;
}) {
  return (
    <figure className="not-prose my-8">
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface-sunk)] p-4 sm:p-6">
        <Image
          src={src}
          alt={alt}
          width={width}
          height={height}
          className="mx-auto h-auto max-w-full"
        />
      </div>
      {caption ? (
        <figcaption className="mt-3 text-xs text-[var(--ink-faint)]">{caption}</figcaption>
      ) : null}
    </figure>
  );
}
