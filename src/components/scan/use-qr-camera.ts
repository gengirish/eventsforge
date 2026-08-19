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
 */

export type CameraState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "running" }
  | { status: "denied"; message: string }
  | { status: "unavailable"; message: string };

const DECODE_INTERVAL_MS = 160;
const DECODE_WIDTH = 640;

export function useQrCamera(onDecode: (text: string) => void) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  // Kept in a ref so the decode loop never closes over a stale callback. Synced in an effect
  // rather than assigned during render — a render can be thrown away or replayed, and a ref
  // written during one is a side effect React has not agreed to.
  const onDecodeRef = useRef(onDecode);
  useEffect(() => {
    onDecodeRef.current = onDecode;
  }, [onDecode]);

  const [state, setState] = useState<CameraState>({ status: "idle" });

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setState({ status: "idle" });
  }, []);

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

    setState({ status: "starting" });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          // The back camera. `ideal` rather than `exact` so a laptop with only a front camera
          // still works instead of throwing.
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      streamRef.current = stream;

      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      // Required for iOS, which otherwise takes the video fullscreen and hides the UI.
      video.setAttribute("playsinline", "true");
      await video.play();

      setState({ status: "running" });

      const { readBarcodesFromImageData, prepareZXingModule } = await import("zxing-wasm/reader");
      await prepareZXingModule({
        overrides: { locateFile: (path: string) => (path.endsWith(".wasm") ? "/zxing_reader.wasm" : path) },
        fireImmediately: true,
      });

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
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setState({
          status: "denied",
          message:
            "Camera access was refused. Allow it in your browser settings, or type the code below.",
        });
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        setState({ status: "unavailable", message: "No camera found on this device." });
      } else {
        setState({
          status: "unavailable",
          message: "The camera could not be started. Type the code below instead.",
        });
      }
    }
  }, []);

  // Release the camera on unmount. A scanner that keeps the torch-adjacent camera light on
  // after the volunteer navigates away drains the phone they need for the rest of the night.
  useEffect(() => stop, [stop]);

  return { videoRef, canvasRef, state, start, stop };
}
