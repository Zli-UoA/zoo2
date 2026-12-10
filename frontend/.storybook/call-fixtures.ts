import { useEffect, useState } from "react";

/** A painted test pattern: label, hue, and size (default 640×360). */
export type Paint = [label: string, hue: number, width?: number, height?: number];

/**
 * A live video track drawn on a canvas, so the call stories need no camera or screen permission.
 * Returns a function that stops the drawing and the track.
 */
export function paintedTrack([label, hue, width = 640, height = 360]: Paint): {
  track: MediaStreamTrack | null;
  stop: () => void;
} {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof canvas.captureStream !== "function") return { track: null, stop: () => {} };
  const draw = () => {
    ctx.fillStyle = `hsl(${hue} 45% 35%)`;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "white";
    ctx.font = `${Math.round(height / 8)}px sans-serif`;
    ctx.fillText(label, width / 12, height / 2);
  };
  draw();
  const track = canvas.captureStream(5).getVideoTracks()[0] ?? null;
  // captureStream sends a frame only after a draw; keep drawing so the track stays live.
  const timer = window.setInterval(draw, 200);
  return {
    track,
    stop: () => {
      window.clearInterval(timer);
      track?.stop();
    },
  };
}

/**
 * Replaces `track` on each tile that has a `paint` with a painted track, while the story is mounted.
 * The tracks stop when the story goes away.
 */
export function usePaintedTiles<T extends { key: string; track: MediaStreamTrack | null }>(
  tiles: (T & { paint?: Paint })[],
): T[] {
  const [painted, setPainted] = useState<Map<string, MediaStreamTrack | null>>(new Map());
  useEffect(() => {
    const made = tiles
      .filter((tile) => tile.paint)
      .map((tile) => ({ key: tile.key, ...paintedTrack(tile.paint!) }));
    setPainted(new Map(made.map(({ key, track }) => [key, track])));
    return () => {
      for (const { stop } of made) stop();
    };
  }, [tiles]);
  return tiles.map(({ paint, ...tile }) =>
    paint
      ? ({ ...tile, track: painted.get(tile.key) ?? null } as unknown as T)
      : (tile as unknown as T),
  );
}

/** ぼかした背景の確認用のアバター（外部の画像を読まない）。 */
export const avatarDataUrl = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#f59e0b"/><circle cx="32" cy="26" r="12" fill="#fff7ed"/><rect x="14" y="42" width="36" height="22" rx="11" fill="#fff7ed"/></svg>',
)}`;
