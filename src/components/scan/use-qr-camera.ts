"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Camera capture and QR decoding.
 *
 * ── The WASM is served from our own origin, on purpose ───────────────────────
 *
 * `zxing-wasm` fetches its decoder from a CDN by default. In a door scanner that is a bug: the
 * first scan of the evening would need the internet, in the one building where there is none.
 * `public/zxing_reader.wasm` is a vendored copy and `locateFile` points at it, so the decoder
 * is same-origin, cacheable by the service worker, and available offline like everything else.
 *
 * ── Decoding on a timer, not every frame ─────────────────────────────────────
 *
 * A phone camera produces 30–60 frames a second and decoding each one would flatten the
 * battery and the main thread for no gain — nobody presents a ticket faster than a human can
 * hold up a phone. ~6 attempts a second is comfortably faster than the queue moves.
 *
 * The video is drawn to a small offscreen canvas first: decoding a 1080p frame is several
 * times the work of decoding a 640px one, and a QR filling a third of the viewfinder survives
 * the downscale easily.
 *
 * ── Starts on its own, and stops when nobody is looking (F4) ─────────────────
 *
 * With `enabled`, the camera starts as soon as the screen can use it. The screen withholds
 * `enabled` until an operator has tapped **Start camera** once on this device (U13,
 * `camera-consent.ts`) — after that, no tap stands between a volunteer and the first scan, on
 * this load or any later one. It stops when the tab is hidden (the phone locked, the
 * volunteer switched apps) and starts again when it comes back: a camera left running in a
 * background tab keeps the privacy light on and the battery draining for nothing. A refusal is
 * never retried on its own — prompting again after "Block" is a loop, so that waits for a tap.
 *
 * ── Torch and camera switch are feature-detected ─────────────────────────────
 *
 * Torch is a track capability that Android Chrome exposes and iOS Safari does not; the button is
 * shown only where `getCapabilities().torch` says it will work. The switch appears only when the
 * device reports more than one camera.
 */

export type CameraState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "running" }
  /** Stopped because the tab was hidden. Restarts by itself when the tab is visible again. */
  | { status: "paused" }
  | { status: "denied"; message: string }
  | { status: "unavailable"; message: string };

export type Facing = "environment" | "user";

const DECODE_INTERVAL_MS = 160;
const DECODE_WIDTH = 640;

/** `torch` is not in TypeScript's DOM lib yet; this is the shape Chrome implements. */
type TorchCapabilities = MediaTrackCapabilities & { torch?: boolean };
type TorchConstraintSet = MediaTrackConstraintSet & { torch?: boolean };

export function useQrCamera(
  onDecode: (text: string) => void,
  options: { enabled?: boolean } = {}
) {
  const enabled = options.enabled ?? false;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  /** Bumped by every start and stop, so a `getUserMedia` that resolves late is discarded. */
  const generation = useRef(0);
  const facingRef = useRef<Facing>("environment");
  // Kept in a ref so the decode loop never closes over a stale callback. Synced in an effect
  // rather than assigned during render — a render can be thrown away or replayed, and a ref
  // written during one is a side effect React has not agreed to.
  const onDecodeRef = useRef(onDecode);
  useEffect(() => {
    onDecodeRef.current = onDecode;
  }, [onDecode]);

  const [state, setState] = useState<CameraState>({ status: "idle" });
  const stateRef = useRef<CameraState>(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const [torch, setTorch] = useState<{ supported: boolean; on: boolean }>({
    supported: false,
    on: false,
  });
  const [canSwitch, setCanSwitch] = useState(false);

  const release = useCallback(() => {
    generation.current += 1;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setTorch({ supported: false, on: false });
  }, []);

  const stop = useCallback(() => {
    release();
    setState({ status: "idle" });
  }, [release]);

  const start = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setState({
        status: "unavailable",
        // "the code below" rather than "the ticket code": this same viewfinder serves a food
        // counter, where the thing to type is a coupon code. The input directly beneath is
        // labelled for whichever mode is active, so pointing at it is right in both.
        message: "This browser cannot open a camera. Type the code below instead.",
      });
      return;
    }

    release();
    const gen = generation.current;
    setState({ status: "starting" });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          // The back camera by default. `ideal` rather than `exact` so a laptop with only a
          // front camera still works instead of throwing.
          facingMode: { ideal: facingRef.current },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      if (gen !== generation.current) {
        // Stopped (tab hidden, unmounted, switched) while the permission prompt was open.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;

      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      // Required for iOS, which otherwise takes the video fullscreen and hides the UI.
      video.setAttribute("playsinline", "true");
      await video.play();
      if (gen !== generation.current) return;

      setState({ status: "running" });

      const track = stream.getVideoTracks()[0];
      const caps = track?.getCapabilities?.() as TorchCapabilities | undefined;
      setTorch({ supported: Boolean(caps?.torch), on: false });
      void navigator.mediaDevices
        .enumerateDevices?.()
        .then((devices) => setCanSwitch(devices.filter((d) => d.kind === "videoinput").length > 1))
        .catch(() => setCanSwitch(false));

      const { readBarcodesFromImageData, prepareZXingModule } = await import("zxing-wasm/reader");
      await prepareZXingModule({
        overrides: { locateFile: (path: string) => (path.endsWith(".wasm") ? "/zxing_reader.wasm" : path) },
        fireImmediately: true,
      });
      if (gen !== generation.current) return;

      timerRef.current = window.setInterval(async () => {
        if (busyRef.current) return;
        const v = videoRef.current;
        const canvas = canvasRef.current;
        if (!v || !canvas || v.readyState < 2) return;

        busyRef.current = true;
        try {
          const scale = DECODE_WIDTH / (v.videoWidth || DECODE_WIDTH);
          canvas.width = DECODE_WIDTH;
          canvas.height = Math.round((v.videoHeight || DECODE_WIDTH) * scale);

          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (!ctx) return;
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);

          const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const results = await readBarcodesFromImageData(image, {
            formats: ["QRCode"],
            tryHarder: false,
          });

          const text = results.find((r) => r.text)?.text;
          if (text) onDecodeRef.current(text);
        } catch {
          // A single undecodable frame is the normal case, not an error.
        } finally {
          busyRef.current = false;
        }
      }, DECODE_INTERVAL_MS);
    } catch (err) {
      if (gen !== generation.current) return;
      // A failure after getUserMedia succeeded (`play()` rejecting, the decoder failing to load)
      // used to leave the stream attached: "Camera blocked" on screen, camera light still on.
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setState({
          status: "denied",
          message:
            "Camera access was refused. Allow it in your browser settings, or type the code below.",
        });
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        setState({ status: "unavailable", message: "No camera found on this device. Type the code below." });
      } else {
        setState({
          status: "unavailable",
          message: "The camera could not be started. Type the code below instead.",
        });
      }
    }
  }, [release]);

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torch.on;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as TorchConstraintSet] });
      setTorch({ supported: true, on: next });
    } catch {
      // The capability said yes and the device said no. Hide the button rather than leave a
      // control that does nothing.
      setTorch({ supported: false, on: false });
    }
  }, [torch.on]);

  const switchCamera = useCallback(async () => {
    facingRef.current = facingRef.current === "environment" ? "user" : "environment";
    await start();
  }, [start]);

  // ── Auto-start (F4) ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!enabled) {
      if (streamRef.current || stateRef.current.status === "starting") stop();
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    // Only from rest. A refusal waits for a tap; a running camera needs nothing.
    if (stateRef.current.status === "idle" || stateRef.current.status === "paused") {
      // Deferred a tick so the <video> element this hook attaches to has mounted.
      const t = window.setTimeout(() => void start(), 0);
      return () => window.clearTimeout(t);
    }
  }, [enabled, start, stop]);

  // ── Pause while hidden ────────────────────────────────────────────────────
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        const s = stateRef.current.status;
        if (s === "running" || s === "starting") {
          release();
          setState({ status: "paused" });
        }
      } else if (stateRef.current.status === "paused" && enabled) {
        void start();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [enabled, release, start]);

  // Release the camera on unmount. A scanner that keeps the camera light on after the volunteer
  // navigates away drains the phone they need for the rest of the night.
  useEffect(() => release, [release]);

  return { videoRef, canvasRef, state, start, stop, torch, toggleTorch, canSwitch, switchCamera };
}
