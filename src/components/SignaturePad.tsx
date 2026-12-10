"use client";
import { useEffect, useRef } from "react";

/** Finger / stylus signature pad (pointer events; works with touch, pen and mouse). */
export function SignaturePad({ onChange }: { onChange: (png: string | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const inked = useRef(false);
  useEffect(() => {
    const c = ref.current!;
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    const w = c.clientWidth;
    const h = c.clientHeight;
    c.width = w * ratio;
    c.height = h * ratio;
    const g = c.getContext("2d")!;
    g.scale(ratio, ratio);
    g.lineWidth = 2.2;
    g.lineCap = "round";
    g.lineJoin = "round";
    g.strokeStyle = "#111";
  }, []);
  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  return (
    <div className="sig-pad">
      <canvas
        ref={ref}
        aria-label="Signature area: sign with a finger or stylus"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drawing.current = true;
          const [x, y] = pos(e);
          const g = e.currentTarget.getContext("2d")!;
          g.beginPath();
          g.moveTo(x, y);
        }}
        onPointerMove={(e) => {
          if (!drawing.current) return;
          const [x, y] = pos(e);
          const g = e.currentTarget.getContext("2d")!;
          g.lineTo(x, y);
          g.stroke();
          inked.current = true;
        }}
        onPointerUp={(e) => {
          drawing.current = false;
          if (inked.current) {
            // White background so the signature prints cleanly.
            const c = e.currentTarget;
            const out = document.createElement("canvas");
            out.width = c.width;
            out.height = c.height;
            const g = out.getContext("2d")!;
            g.fillStyle = "#fff";
            g.fillRect(0, 0, out.width, out.height);
            g.drawImage(c, 0, 0);
            onChange(out.toDataURL("image/png"));
          }
        }}
      />
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => {
          const c = ref.current!;
          c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
          inked.current = false;
          onChange(null);
        }}
      >
        Clear
      </button>
    </div>
  );
}
