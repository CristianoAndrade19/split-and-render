import type { TextOverlayClip } from '../../types/editor';
import { getActiveTextClipsAtTime } from '../math/timelineOps';

/**
 * Draws active subtitle/text overlays cleanly onto a 2D canvas context.
 * Shared between real-time PreviewStage and 1080p60 MP4 export for pixel-identical results.
 */
export function drawTextOverlays(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  textClips: TextOverlayClip[] | undefined,
  timeSec: number,
) {
  const active = getActiveTextClipsAtTime(textClips, timeSec);
  if (active.length === 0) return;

  const scaleFactor = Math.min(width, height) / 720;

  for (const { clip, opacity } of active) {
    if (!clip.text.trim() || opacity <= 0.005) continue;

    ctx.save();
    ctx.globalAlpha = opacity;

    const fontPx = Math.max(14, Math.round(clip.fontSize * scaleFactor));
    ctx.font = `800 ${fontPx}px "Inter", -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const maxLineW = width * 0.86;
    const rawLines = clip.text.split('\n');
    const lines: string[] = [];

    for (const raw of rawLines) {
      const words = raw.split(/\s+/);
      let current = '';
      for (const word of words) {
        const test = current ? `${current} ${word}` : word;
        if (ctx.measureText(test).width > maxLineW && current) {
          lines.push(current);
          current = word;
        } else {
          current = test;
        }
      }
      if (current) lines.push(current);
    }

    const lineHeight = fontPx * 1.24;
    const cx = clip.x * width;
    const cy = clip.y * height;
    const totalH = lines.length * lineHeight;
    const startY = cy - totalH / 2 + lineHeight / 2;

    // Optional rounded backdrop box
    if (clip.stylePreset === 'box-dark') {
      let maxW = 0;
      for (const l of lines) {
        maxW = Math.max(maxW, ctx.measureText(l).width);
      }
      const padX = fontPx * 0.45;
      const padY = fontPx * 0.25;
      const bx = cx - maxW / 2 - padX;
      const by = cy - totalH / 2 - padY;
      const bw = maxW + padX * 2;
      const bh = totalH + padY * 2;
      const r = Math.min(12 * scaleFactor, bh / 2);

      ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, r);
      ctx.fill();
    }

    lines.forEach((line, idx) => {
      const y = startY + idx * lineHeight;
      if (clip.stylePreset === 'classic-outline' || clip.stylePreset === 'yellow-sub') {
        ctx.lineWidth = Math.max(3, fontPx * 0.14);
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.92)';
        ctx.strokeText(line, cx, y);
      } else if (clip.stylePreset === 'cyan-bold') {
        ctx.lineWidth = Math.max(3, fontPx * 0.12);
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
        ctx.strokeText(line, cx, y);
      }

      if (clip.stylePreset === 'yellow-sub') {
        ctx.fillStyle = '#FFE600';
      } else if (clip.stylePreset === 'cyan-bold') {
        ctx.fillStyle = '#00E5DF';
      } else {
        ctx.fillStyle = '#FFFFFF';
      }

      if (clip.stylePreset === 'clean-white') {
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 8 * scaleFactor;
        ctx.shadowOffsetY = 2 * scaleFactor;
      }
      ctx.fillText(line, cx, y);
    });

    ctx.restore();
  }
}
