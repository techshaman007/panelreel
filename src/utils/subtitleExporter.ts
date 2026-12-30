/**
 * @fileoverview SubRip (`.srt`) and WebVTT (`.vtt`) subtitle exporters built from {@link TimelinePlan}.
 *
 * Filters out non-finite timestamps, escapes WebVTT entities/arrows, and enforces strictly
 * monotonic non-overlapping cue ranges so media players and MP4 muxers never drop captions.
 */
import type { TimelinePlan } from './timelineEngine';

function pad2(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(2, '0');
}

function pad3(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(3, '0');
}

function formatCueTime(sec: number, decimalSep: ',' | '.'): string {
  const safeMs = Number.isFinite(sec) ? Math.max(0, Math.round(sec * 1000)) : 0;
  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  const seconds = Math.floor((safeMs % 60_000) / 1000);
  const millis = safeMs % 1000;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}${decimalSep}${pad3(millis)}`;
}

interface CueEntry {
  startSec: number;
  endSec: number;
  speaker: string;
  text: string;
}

function sanitizeSubtitleText(raw: string, format: 'srt' | 'vtt'): string {
  let clean = raw
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/-->/g, '—>')
    .trim();
  if (format === 'vtt') {
    clean = clean.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  return clean;
}

function collectCues(plan: TimelinePlan): CueEntry[] {
  const cues: CueEntry[] = [];
  for (const seg of plan.segments) {
    for (const span of seg.dialogueSpans) {
      if (!Number.isFinite(span.startSec) || !Number.isFinite(span.endSec)) continue;
      const cleaned = span.line.text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!cleaned) continue;
      cues.push({
        startSec: Math.max(0, span.startSec),
        endSec: Math.max(span.startSec + 0.25, span.endSec),
        speaker: span.line.speaker_name.replace(/[\r\n]+/g, ' ').trim(),
        text: cleaned,
      });
    }
  }
  cues.sort((a, b) => a.startSec - b.startSec);

  // Enforce non-overlapping monotonic timestamps so players & validators never drop captions
  for (let i = 1; i < cues.length; i++) {
    const prev = cues[i - 1];
    const cur = cues[i];
    if (cur.startSec < prev.endSec) {
      const midpoint = Math.max(prev.startSec + 0.12, cur.startSec - 0.01);
      prev.endSec = Math.min(prev.endSec, midpoint);
      if (cur.startSec < prev.endSec) {
        cur.startSec = prev.endSec;
      }
      if (cur.endSec < cur.startSec + 0.15) {
        cur.endSec = cur.startSec + 0.15;
      }
    }
  }
  return cues;
}

/**
 * Generates a standards-compliant SubRip (.srt) caption file synced to the millisecond
 * with the mastered motion-comic soundtrack (ready for YouTube, Premiere Pro, Final Cut, and Reels).
 */
export function buildSrtFromTimelinePlan(plan: TimelinePlan): string {
  const cues = collectCues(plan);
  if (cues.length === 0) return '';

  return cues
    .map((cue, idx) => {
      const start = formatCueTime(cue.startSec, ',');
      const end = formatCueTime(cue.endSec, ',');
      const speaker = sanitizeSubtitleText(cue.speaker, 'srt');
      const text = sanitizeSubtitleText(cue.text, 'srt');
      const line = speaker ? `${speaker}: ${text}` : text;
      return `${idx + 1}\n${start} --> ${end}\n${line}\n`;
    })
    .join('\n');
}

/**
 * Generates a valid WebVTT (.vtt) caption stream for native MP4 closed-caption track muxing
 * via Vanilagy/mediabunny `TextSubtitleSource('webvtt')`.
 */
export function buildWebVttFromTimelinePlan(plan: TimelinePlan): string {
  const cues = collectCues(plan);
  if (cues.length === 0) return '';

  const body = cues
    .map((cue) => {
      const start = formatCueTime(cue.startSec, '.');
      const end = formatCueTime(cue.endSec, '.');
      const speaker = sanitizeSubtitleText(cue.speaker, 'vtt');
      const text = sanitizeSubtitleText(cue.text, 'vtt');
      const line = speaker ? `${speaker}: ${text}` : text;
      return `${start} --> ${end}\n${line}\n`;
    })
    .join('\n');

  return `WEBVTT\n\n${body}`;
}
