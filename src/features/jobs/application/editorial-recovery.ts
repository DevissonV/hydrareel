import { ClipBrainPort, ClipBrainResult } from '../../clip-brain/application/clip-brain.port';
import { ClipCandidate, validateAndNormalizeCandidates } from '../../clip-brain/domain/clip-candidate';
import { Transcript } from '../../transcription/domain/transcript';

export interface EditorialSelectionResult {
  selected: ClipBrainResult;
  reviewed: ClipBrainResult;
  recovery?: { selected: ClipBrainResult; reviewed: ClipBrainResult; initialReview: ClipBrainResult };
}

/**
 * A deterministic last resort for short spoken footage when selection yields
 * nothing. Use only real timed words; never invent captions or fill silence.
 */
export function shortTranscriptFallback(transcript: Transcript): ClipBrainResult | undefined {
  if (!Number.isFinite(transcript.duration) || transcript.duration < 2 || transcript.duration >= 60) return;
  const words = transcript.words.filter(w => w.word.trim() && Number.isFinite(w.start) &&
    Number.isFinite(w.end) && w.start >= 0 && w.end > w.start && w.end <= transcript.duration)
    .sort((a, b) => a.start - b.start);
  for (let i = 0; i + 2 < words.length; i++) {
    const start = Math.max(0, words[i].start - 0.25);
    const included = words.slice(i).filter(w => w.end <= Math.min(transcript.duration, start + 30));
    if (included.length < 3) continue;
    const end = Math.min(transcript.duration, start + 30, Math.max(start + 2, included.at(-1)!.end + 0.25));
    if (end - start < 2) continue;
    const phrase = included.slice(0, 6).map(w => w.word.trim()).join(' ').slice(0, 100);
    return {
      clips: [{ startSeconds: start, endSeconds: end, title: phrase, hook: phrase,
        reason: 'Recuperación técnica de fragmento hablado; sin aprobación editorial.',
        socialCaption: phrase, score: 0, emphasisTerms: [], hashtags: ['#video', '#shorts'] }],
      usage: { mode: 'best_effort', reason: 'short_timed_transcript_fallback' },
    };
  }
}

/**
 * Editorial score is a ranking signal, not a reason to discard usable footage.
 * Recover ONE already-selected moment only when it contains speech and its
 * word-aligned bounds are technically valid. Rendering, TikTok safe zones and
 * MP4 checks remain exactly the same as for regular clips.
 */
export function bestEffortClip(transcript: Transcript, candidates: ClipCandidate[]): ClipBrainResult | undefined {
  const maxSeconds = Math.min(transcript.duration, transcript.duration < 60 ? 30 : 60);
  if (!Number.isFinite(maxSeconds) || maxSeconds < 8) return undefined;

  const usable = candidates
    .flatMap((clip) => {
      if (!Number.isFinite(clip.startSeconds) || !Number.isFinite(clip.endSeconds)) return [];
      const words = transcript.words.filter(
        (word) => word.word.trim() && word.end > clip.startSeconds && word.start < clip.endSeconds,
      );
      const segments = transcript.segments.filter(
        (segment) => segment.text.trim() && segment.end > clip.startSeconds && segment.start < clip.endSeconds,
      );
      const speech = words.length
        ? words.map((word) => word.word).join(' ')
        : segments.map((segment) => segment.text).join(' ');
      // No hallucinated content or mute/empty filler to satisfy a quota.
      if (speech.trim().split(/\s+/).filter(Boolean).length < 3) return [];

      const first = words[0];
      const last = words.at(-1);
      const expanded = first && last ? {
        ...clip,
        startSeconds: Math.max(0, Math.min(clip.startSeconds, first.start - 0.08)),
        endSeconds: Math.min(transcript.duration, Math.max(clip.endSeconds, last.end + 0.12)),
      } : clip;
      const normalized = validateAndNormalizeCandidates(
        { clips: [expanded] }, 8, maxSeconds, transcript.duration, 1,
      );
      return normalized;
    })
    .sort((a, b) => b.score - a.score);

  if (!usable.length) return undefined;
  return {
    clips: [usable[0]],
    usage: { mode: 'best_effort', reason: 'usable_footage_below_editorial_threshold' },
  };
}

/**
 * Preserve high-quality editorial approval when available. On short uploads,
 * avoid a second paid AI request for material that cannot yield distinct clips.
 * For longer videos, try one alternative before falling back to the best usable
 * candidate. Zero clips is reserved for truly unusable material.
 */
export async function selectWithEditorialRecovery(
  brain: Pick<ClipBrainPort, 'select' | 'selectMore' | 'review'>,
  transcript: Transcript,
  visualContext?: string,
): Promise<EditorialSelectionResult> {
  const localFallback = shortTranscriptFallback(transcript);
  if (transcript.duration < 8) {
    const skipped = { clips: [], usage: { skipped: 'below_ai_selection_minimum' } };
    return { selected: skipped, reviewed: localFallback ?? skipped };
  }
  const selected = await brain.select(transcript, visualContext);
  const reviewed = await brain.review(transcript, selected.clips);
  if (reviewed.clips.length) return { selected, reviewed };

  const rescue = bestEffortClip(transcript, selected.clips) ?? localFallback;
  if (transcript.duration < 60 && rescue) {
    return {
      selected, reviewed: rescue,
      recovery: {
        selected: { clips: [], usage: { skipped: 'short_video_no_distinct_alternatives' } },
        reviewed: rescue, initialReview: reviewed,
      },
    };
  }

  const alternatives = await brain.selectMore(transcript, selected.clips, 2);
  if (!alternatives.clips.length) {
    const outcome = rescue ?? { clips: [], usage: { skipped: 'no_usable_alternatives' } };
    return {
      selected, reviewed: outcome,
      recovery: { selected: alternatives, reviewed: outcome, initialReview: reviewed },
    };
  }

  const secondReview = await brain.review(transcript, alternatives.clips);
  const outcome = secondReview.clips.length
    ? secondReview
    : bestEffortClip(transcript, [...selected.clips, ...alternatives.clips]) ?? secondReview;
  return {
    selected, reviewed: outcome,
    recovery: { selected: alternatives, reviewed: outcome, initialReview: reviewed },
  };
}
