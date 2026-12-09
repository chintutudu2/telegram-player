"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

interface SubtitleOverlayProps {
  cues: VTTCue[];
  /** Lift the text above the control bar while it's showing. */
  controlsVisible: boolean;
  videoWidth: number;
  videoHeight: number;
}

/** Room the bottom control bar takes, phone / wider. */
const CONTROLS_CLEARANCE = { phone: 96, wide: 132 };

/**
 * Draws the active subtitle cues on the picture (not on the black bars),
 * above the controls when they're up. The browser's own rendering can't be
 * moved, so the track is "hidden" and the cues are drawn here (see useVideo).
 */
export function SubtitleOverlay({ cues, controlsVisible, videoWidth, videoHeight }: SubtitleOverlayProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLParagraphElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setBox({ width: entry.contentRect.width, height: entry.contentRect.height }),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Cue text may carry <i>/<b> markup; the browser's cue parser turns it
  // into safe nodes (getCueAsHTML), so no HTML strings are involved.
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const nodes = cues.flatMap((cue, index) => {
      const content = typeof cue.getCueAsHTML === "function" ? cue.getCueAsHTML() : document.createTextNode(cue.text);
      return index ? [document.createElement("br"), content] : [content];
    });
    text.replaceChildren(...nodes);
  }, [cues]);

  // The picture's box inside the frame (the video is letterboxed to fit).
  const scale = videoWidth && videoHeight ? Math.min(box.width / videoWidth, box.height / videoHeight) : 0;
  const pictureHeight = scale ? videoHeight * scale : box.height;
  const pictureWidth = scale ? videoWidth * scale : box.width;
  const pictureBottom = (box.height - pictureHeight) / 2;
  const side = (box.width - pictureWidth) / 2 + pictureWidth * 0.04;
  const clearance = box.width < 640 ? CONTROLS_CLEARANCE.phone : CONTROLS_CLEARANCE.wide;
  const bottom = Math.max(pictureBottom + pictureHeight * 0.06, controlsVisible ? clearance : 0);
  const fontSize = Math.min(Math.max(pictureHeight * 0.05, 15), 44);

  return (
    <div ref={boxRef} className="pointer-events-none absolute inset-0 z-[5]">
      <div
        className="absolute flex justify-center transition-[bottom] duration-300"
        style={{ bottom, left: side, right: side, fontSize }}
        hidden={cues.length === 0}
      >
        <p
          ref={textRef}
          className="text-center leading-snug font-semibold text-white [text-shadow:0_0_3px_#000,0_0_3px_#000,0_2px_8px_rgb(0_0_0/0.9)]"
        />
      </div>
    </div>
  );
}
