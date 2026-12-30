import { createHash } from 'node:crypto';
import { ClipBrainPort, ClipBrainResult } from '../../clip-brain/application/clip-brain.port';
import { ClipCandidate, clipSelectionSchema, validateAndNormalizeCandidates } from '../../clip-brain/domain/clip-candidate';
import { fallbackPackaging, validatePackaging } from '../../clip-brain/domain/social-packaging';
import { Transcript } from '../../transcription/domain/transcript';

export interface ShortPackagingCache { version: 1; transcriptHash: string; clip: ClipCandidate; }

export interface EditorialSelectionResult {
  selected: ClipBrainResult;
  reviewed: ClipBrainResult;
  recovery?: { selected: ClipBrainResult; reviewed: ClipBrainResult; initialReview: ClipBrainResult };
}

/** Versioned provenance ties approved editorial cache to the exact spoken input. */
export function approvalTranscriptHash(transcript: Transcript): string {
  return createHash('sha256').update(JSON.stringify({
    duration: transcript.duration, text: transcript.text, words: transcript.words, segments: transcript.segments,
  })).digest('hex');
}

export function canReuseApprovedCandidates(candidates: ClipCandidate[], marker: string | undefined, transcript: Transcript): boolean {
  if (!marker || marker !== approvalTranscriptHash(transcript) || !candidates.length) return false;
  if (!clipSelectionSchema.safeParse({ clips: candidates }).success) return false;
  return candidates.every(c => Number.isFinite(c.startSeconds) && Number.isFinite(c.endSeconds) &&
    c.startSeconds >= 0 && c.endSeconds <= transcript.duration &&
    c.endSeconds - c.startSeconds >= 8 && c.endSeconds - c.startSeconds <= 60);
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
      clips: [fallbackPackaging(transcript, { startSeconds: start, endSeconds: end, title: phrase, hook: phrase,
        reason: 'Recuperación técnica de fragmento hablado; sin aprobación editorial.',
        socialCaption: phrase, score: 0, emphasisTerms: [], hashtags: [] })],
      usage: { mode: 'best_effort', reason: 'short_timed_transcript_fallback' },
    };
  }
}

/**
 * Bypass editorial model selection only for a short, continuous, speech-dense
 * source. This is a technical heuristic, not an assertion of semantic quality.
 * Preserve the actual spoken interval rather than inventing a highlight.
 */
export function deterministicShortClip(transcript: Transcript): ClipBrainResult | undefined {
  if (!Number.isFinite(transcript.duration) || transcript.duration < 8 || transcript.duration > 30) return;
  const words = transcript.words.filter(w => w.word.trim() && Number.isFinite(w.start) &&
    Number.isFinite(w.end) && w.start >= 0 && w.end > w.start && w.end <= transcript.duration)
    .sort((a, b) => a.start - b.start);
  if (words.length < Math.max(8, transcript.duration * 1.1)) return;
  const first = words[0], last = words.at(-1)!;
  if (last.end - first.start < transcript.duration * .55) return;
  let spoken = 0, previousEnd = first.start;
  for (const w of words) {
    if (w.start - previousEnd > 1.8) return;
    spoken += Math.max(0, w.end - Math.max(w.start, previousEnd));
    previousEnd = Math.max(previousEnd, w.end);
  }
  if (spoken < transcript.duration * .3) return;
  if (transcript.segments.length > 1 && !/[.!?…]$/.test(transcript.text.trim())) return;
  const candidate = shortTranscriptFallback(transcript);
  if (!candidate?.clips.length) return;
  return {
    clips: candidate.clips.map(clip => ({ ...clip,
      reason: 'Edición directa de fragmento corto con habla continua; sin puntuación editorial de IA.' })),
    usage: { mode: 'deterministic_short', reason: 'continuous_timed_speech', editorialAiCalls: 0 },
  };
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
  brain: Pick<ClipBrainPort, 'select' | 'selectMore' | 'review' | 'packageShort'>,
  transcript: Transcript,
  visualContext?: string,
  shortPackagingCache?: ShortPackagingCache,
): Promise<EditorialSelectionResult> {
  const localFallback = shortTranscriptFallback(transcript);
  const packageDirect = async (direct: ClipBrainResult): Promise<ClipBrainResult> => {
    if (!brain.packageShort || !direct.clips.length) return direct;
    const clip=direct.clips[0];
    if (shortPackagingCache?.version===1 && shortPackagingCache.transcriptHash===approvalTranscriptHash(transcript) &&
      shortPackagingCache.clip?.startSeconds===clip.startSeconds && shortPackagingCache.clip?.endSeconds===clip.endSeconds) {
      const cached=validatePackaging(shortPackagingCache.clip,transcript,clip,true);
      if(cached) return {clips:[cached],usage:{...direct.usage as object,packaging:{mode:'semantic_packaging_cached'},editorialAiCalls:0}};
    }
    // A single small contextual request for social copy; selection is still deterministic.
    if (transcript.words.filter(w=>w.start>=clip.startSeconds && w.end<=clip.endSeconds).length < 5) return direct;
    try {
      const packaged=await brain.packageShort(transcript,clip);
      return {clips:[packaged.clip],usage:{...direct.usage as object,packaging:packaged.usage,editorialAiCalls:(packaged.usage as any)?.mode==='fallback'?0:1}};
    } catch {
      return {...direct,usage:{...direct.usage as object,packaging:'unavailable',editorialAiCalls:1}};
    }
  };
  if (transcript.duration < 8) {
    const skipped = { clips: [], usage: { skipped: 'below_ai_selection_minimum' } };
    return { selected: skipped, reviewed: localFallback ? await packageDirect(localFallback) : skipped };
  }
  const direct = deterministicShortClip(transcript);
  if (direct) return { selected: { clips: [], usage: { skipped: 'deterministic_short' } }, reviewed: await packageDirect(direct) };
  let selected: ClipBrainResult;
  try {
    selected = await brain.select(transcript, visualContext);
  } catch (error) {
    if (!localFallback) throw error;
    return { selected: { clips: [], usage: { unavailable: true } }, reviewed: localFallback };
  }
  let reviewed: ClipBrainResult;
  try {
    reviewed = selected.clips.length ? await brain.review(transcript, selected.clips) : { clips: [] };
  } catch (error) {
    if (!localFallback) throw error;
    return { selected, reviewed: localFallback };
  }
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
