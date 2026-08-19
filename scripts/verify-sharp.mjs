/**
 * Assert that `sharp` can actually rasterize here — and fail a Vercel build if it cannot.
 *
 * `src/lib/qr-label/` imports sharp dynamically inside a try/catch and returns `null` when it
 * will not load, so both callers fall back to a plain QR. That trade is deliberate and stays:
 * an unlabelled QR scans, a missing one does not. Its cost is that a broken sharp is *silent* —
 * tickets keep minting, keep delivering and keep scanning, and nothing in the product says the
 * caption is gone.
 *
 * It went silent for seven hours on 2026-08-19. Vercel moved from CLI 58.1.0 to 59.1.4, the
 * newer npm reconciled the restored build cache and pruned six packages, and
 * `@img/sharp-libvips-linux-x64` was among them. Every ticket emailed after 07:11 carried a bare
 * square: `ERR_DLOPEN_FAILED: libvips-cpp.so.8.18.3: cannot open shared object file`. Nothing
 * failed. The only reason it surfaced at all is that somebody looked at a downloaded PNG.
 *
 * So the check is a build gate, which is the last place it is still cheap to notice. Same posture
 * as `build-label-fonts.mjs`, which verifies its own output and exits non-zero rather than
 * emitting a font that renders nothing.
 *
 * **Fatal only on Vercel** (`process.env.VERCEL`), a warning everywhere else. The failure this
 * guards is "the deployed linux-x64 bundle lost its native binary", which reproduces on Vercel's
 * builder and nowhere else. A bare clone with no image toolchain must still `npm run build` — CI's
 * bare job exists precisely to prove the app boots with every integration unset, and blocking it
 * here would trade a silent caption regression for a broken front door.
 *
 * It *renders* rather than merely importing. The dlopen happens at module evaluation, so an
 * import alone would catch today's failure — but a one-pixel encode also proves libvips answers,
 * and that is the property the ticket path actually depends on.
 */

const FATAL = Boolean(process.env.VERCEL);

async function main() {
  const sharp = (await import("sharp")).default;

  // 1×1 white pixel, raw → PNG. Nothing about it touches the filesystem or a font.
  const png = await sharp({
    create: { width: 1, height: 1, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .png()
    .toBuffer();

  // The eight-byte PNG signature, checked in full for the same reason `src/lib/blob.ts` checks
  // it in full: a four-byte prefix passes on anything that merely begins `PNG`.
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!png.subarray(0, 8).equals(signature)) {
    throw new Error(`sharp produced ${png.length} bytes that are not a PNG`);
  }

  console.log(`sharp ${sharp.versions.sharp} (libvips ${sharp.versions.vips}) — ok`);
}

main().catch((err) => {
  const detail = err instanceof Error ? err.message : String(err);

  if (!FATAL) {
    console.warn(
      `warn: sharp will not rasterize here, so ticket QRs render without their caption.\n` +
        `      ${detail}\n` +
        `      Not fatal off Vercel — the app runs, qr-label falls back to a plain QR.`,
    );
    return;
  }

  console.error(
    `\nsharp cannot rasterize on this builder, so every ticket QR would ship uncaptioned.\n\n` +
      `  ${detail}\n\n` +
      `The usual cause is a pruned platform binary — @img/sharp-linux-x64 or its libvips\n` +
      `sibling missing from node_modules. Both are pinned in optionalDependencies for that\n` +
      `reason. Redeploy with the build cache cleared, then check they survived the install.\n`,
  );
  process.exit(1);
});
