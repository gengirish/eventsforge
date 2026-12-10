"use client";

import type { RefObject } from "react";
import {
  Camera,
  CameraOff,
  Loader2,
  SwitchCamera,
  TriangleAlert,
  UtensilsCrossed,
  Zap,
  ZapOff,
} from "lucide-react";
import { SCAN_MODE_COPY, type ScanMode } from "@/components/scan/scan-mode";
import type { CameraState } from "@/components/scan/use-qr-camera";

/**
 * The viewfinder and everything that can stand in for it.
 *
 * In order of precedence, because each one makes the next meaningless:
 *
 * 1. **No list** — every scan would be refused, so this takes the whole box and offers the one
 *    action that helps. It is not a footnote under a camera that implies otherwise.
 * 2. **Food mode with no coupons on the list** — looks like a working scanner and would refuse
 *    everything, so it is said out loud with both causes (old list / event sells no meals).
 * 3. **Camera refused or missing** — a card pointing at the manual bar below, with a retry.
 * 4. **Camera paused** — it stopped while the app was in the background.
 * 5. **Camera not started on this device** (U13) — a **Start camera** button, and a line saying
 *    the code box and Search by name work without it. No `getUserMedia` call has been made yet,
 *    so a laptop that opened the scanner to watch progress never sees a permission prompt.
 * 6. The live camera, with torch and camera switch where the device supports them.
 *
 * The `<video>` is always mounted, under any overlay, so the camera hook can attach to it the
 * moment it starts.
 */
export function CameraPanel({
  mode,
  videoRef,
  canvasRef,
  camera,
  hasList,
  mealCount,
  listAge,
  syncing,
  syncError,
  onDownload,
  cameraRequested,
  onStartCamera,
  onRetryCamera,
  torch,
  onToggleTorch,
  canSwitch,
  onSwitchCamera,
}: {
  mode: ScanMode;
  videoRef: RefObject<HTMLVideoElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  camera: CameraState;
  hasList: boolean;
  mealCount: number;
  listAge: string;
  syncing: boolean;
  syncError: string | null;
  onDownload: () => void;
  /** The operator has asked for the camera on this device (`camera-consent.ts`). */
  cameraRequested: boolean;
  /** The first start: records the request, which is what lets the camera hook run at all. */
  onStartCamera: () => void;
  onRetryCamera: () => void;
  torch: { supported: boolean; on: boolean };
  onToggleTorch: () => void;
  canSwitch: boolean;
  onSwitchCamera: () => void;
}) {
  const running = camera.status === "running";
  const overlay = !hasList ? (
    <Fallback
      icon={<TriangleAlert aria-hidden="true" className="size-8 text-verdict-repeat" />}
      title="No attendee list on this phone"
      body={
        syncError ??
        "Download it while you have signal. After that, scanning keeps working with no connection."
      }
      action={syncing ? "Downloading…" : "Download attendee list"}
      busy={syncing}
      onAction={onDownload}
    />
  ) : mode === "food" && mealCount === 0 ? (
    <Fallback
      icon={<UtensilsCrossed aria-hidden="true" className="size-8 text-brand" />}
      title="No meal coupons on this phone"
      body={`${listAge} Either the list predates the coupons, or this event has none — in which case switch back to Entry.`}
      action={syncing ? "Downloading…" : "Re-download the list"}
      busy={syncing}
      onAction={onDownload}
    />
  ) : camera.status === "denied" || camera.status === "unavailable" ? (
    <Fallback
      icon={<CameraOff aria-hidden="true" className="size-8 text-scan-muted" />}
      title={camera.status === "denied" ? "Camera blocked" : "No camera"}
      body={camera.message}
      action="Try the camera again"
      onAction={onRetryCamera}
    />
  ) : camera.status === "paused" ? (
    <Fallback
      icon={<CameraOff aria-hidden="true" className="size-8 text-scan-muted" />}
      title="Camera paused"
      body="It stopped while the app was in the background."
      action="Start camera"
      onAction={onRetryCamera}
    />
  ) : !cameraRequested ? (
    <Fallback
      icon={<Camera aria-hidden="true" className="size-8 text-scan-muted" />}
      title="Camera is off"
      body={`Start it to scan QR codes. ${SCAN_MODE_COPY[mode].codeLabel} entry and Search by name work without it.`}
      action="Start camera"
      onAction={onStartCamera}
    />
  ) : !running ? (
    <div className="absolute inset-0 flex items-center justify-center bg-scan-sunken">
      <Loader2 aria-hidden="true" className="size-6 animate-spin text-scan-muted" />
      <span className="sr-only">Starting the camera</span>
    </div>
  ) : null;

  return (
    <section
      aria-label="Camera"
      className="relative mx-4 mt-3 min-h-[200px] flex-1 overflow-hidden rounded-[20px] border border-scan-track bg-scan-sunken"
    >
      <video
        ref={videoRef}
        className="absolute inset-0 size-full object-cover"
        muted
        playsInline
        aria-label="Camera viewfinder"
      />
      <canvas ref={canvasRef} className="hidden" />

      {overlay ?? (
        <>
          {/* The aiming frame. Corner brackets, tinted to the mode, purely visual. */}
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3">
            <div className="relative aspect-square w-[min(56vw,240px)]">
              {(["tl", "tr", "bl", "br"] as const).map((c) => (
                <span
                  key={c}
                  className={`absolute size-10 ${mode === "food" ? "border-brand" : "border-scan-ink"} ${
                    c === "tl"
                      ? "left-0 top-0 rounded-tl-[14px] border-l-4 border-t-4"
                      : c === "tr"
                        ? "right-0 top-0 rounded-tr-[14px] border-r-4 border-t-4"
                        : c === "bl"
                          ? "bottom-0 left-0 rounded-bl-[14px] border-b-4 border-l-4"
                          : "bottom-0 right-0 rounded-br-[14px] border-b-4 border-r-4"
                  }`}
                />
              ))}
            </div>
            <p className="rounded-full bg-black/50 px-3 py-1 text-[14px] text-scan-overlay-ink">
              {SCAN_MODE_COPY[mode].aimHint}
            </p>
          </div>

          {torch.supported ? (
            <button
              type="button"
              onClick={onToggleTorch}
              aria-pressed={torch.on}
              aria-label={torch.on ? "Turn off torch" : "Turn on torch"}
              className="absolute left-3 top-3 flex size-11 items-center justify-center rounded-full bg-scan-bar-line/90 text-scan-ink focus-visible:outline-2 focus-visible:outline-scan-accent"
            >
              {torch.on ? <ZapOff aria-hidden="true" className="size-5" /> : <Zap aria-hidden="true" className="size-5" />}
            </button>
          ) : null}
          {canSwitch ? (
            <button
              type="button"
              onClick={onSwitchCamera}
              aria-label="Switch camera"
              className="absolute right-3 top-3 flex size-11 items-center justify-center rounded-full bg-scan-bar-line/90 text-scan-ink focus-visible:outline-2 focus-visible:outline-scan-accent"
            >
              <SwitchCamera aria-hidden="true" className="size-5" />
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

function Fallback({
  icon,
  title,
  body,
  action,
  busy,
  onAction,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  action: string;
  busy?: boolean;
  onAction: () => void;
}) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-scan-canvas px-6 text-center">
      {icon}
      <p className="text-lg font-bold">{title}</p>
      <p className="max-w-xs text-[15px] text-scan-muted">{body}</p>
      <button
        type="button"
        onClick={onAction}
        disabled={busy}
        className="flex min-h-12 items-center justify-center gap-2 rounded-[12px] bg-scan-accent-strong px-5 text-[15px] font-bold text-white disabled:opacity-60"
      >
        {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
        {action}
      </button>
    </div>
  );
}
