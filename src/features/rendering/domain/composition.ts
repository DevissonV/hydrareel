import { ClipCandidate } from '../../clip-brain/domain/clip-candidate';
import { Transcript, TranscriptWord } from '../../transcription/domain/transcript';

export type PlatformTarget = 'tiktok' | 'reels' | 'shorts';
export type CaptionPolicy = 'FULL' | 'REDUCED' | 'KEY_MOMENTS' | 'HOOK_ONLY' | 'NONE';
export type EditorialRole = 'DIALOGUE' | 'EMPHASIS' | 'PUNCHLINE' | 'REACTION';
export type VisualIdentity = 'pulse' | 'clean' | 'neon';

export interface LayoutPreflightCheck {
  id: 'HOOK_SAFE' | 'CAPTION_SAFE' | 'RIGHT_RAIL_CLEAR' | 'BOTTOM_UI_CLEAR' | 'SUBJECT_CORRIDOR_CLEAR';
  label: string;
  passed: boolean;
}

export interface LayoutPreflightReport {
  version: 'layout-preflight-v1';
  platform: PlatformTarget;
  status: 'PASS' | 'WARN';
  checks: LayoutPreflightCheck[];
}

export interface CompositionPlan {
  version: 'adaptive-editorial-v1';
  platform: PlatformTarget;
  captionPolicy: CaptionPolicy;
  identity: VisualIdentity;
  safeZone: {
    top: number;
    right: number;
    bottom: number;
    left: number;
  };
  subjectCorridor: {
    left: number;
    right: number;
    top: number;
    bottom: number;
  };
  hook: {
    x: number;
    y: number;
    maxWidth: number;
    maxWords: number;
    maxChars: number;
    durationSeconds: number;
  };
  caption: {
    x: number;
    dialogueY: number;
    emphasisY: number;
    punchlineY: number;
    reactionY: number;
    maxWidth: number;
  };
}

const PLATFORM_LAYOUTS: Record<PlatformTarget, Omit<CompositionPlan, 'version' | 'captionPolicy' | 'identity'>> = {
  tiktok: {
    platform: 'tiktok',
    safeZone: { top: 240, right: 220, bottom: 430, left: 72 },
    subjectCorridor: { left: 250, right: 830, top: 430, bottom: 1160 },
    hook: { x: 430, y: 330, maxWidth: 700, maxWords: 10, maxChars: 68, durationSeconds: 2.2 },
    caption: { x: 430, dialogueY: 1300, emphasisY: 1300, punchlineY: 1300, reactionY: 1300, maxWidth: 700 },
  },
  reels: {
    platform: 'reels',
    safeZone: { top: 210, right: 165, bottom: 410, left: 68 },
    subjectCorridor: { left: 245, right: 835, top: 400, bottom: 1170 },
    hook: { x: 455, y: 305, maxWidth: 740, maxWords: 10, maxChars: 70, durationSeconds: 2.2 },
    caption: { x: 455, dialogueY: 1315, emphasisY: 1315, punchlineY: 1315, reactionY: 1315, maxWidth: 740 },
  },
  shorts: {
    platform: 'shorts',
    safeZone: { top: 185, right: 180, bottom: 330, left: 68 },
    subjectCorridor: { left: 245, right: 835, top: 385, bottom: 1210 },
    hook: { x: 450, y: 285, maxWidth: 730, maxWords: 10, maxChars: 70, durationSeconds: 2.25 },
    caption: { x: 450, dialogueY: 1380, emphasisY: 1380, punchlineY: 1380, reactionY: 1380, maxWidth: 730 },
  },
};

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function wordsInside(transcript: Transcript, clip: ClipCandidate): TranscriptWord[] {
  return transcript.words.filter(
    (word) => word.end > clip.startSeconds && word.start < clip.endSeconds,
  );
}

function speechCoverage(words: TranscriptWord[], clip: ClipCandidate): number {
  const duration = Math.max(0.1, clip.endSeconds - clip.startSeconds);
  if (!words.length) return 0;

  let occupied = 0;
  let cursor = Math.max(clip.startSeconds, words[0].start);
  let end = Math.min(clip.endSeconds, words[0].end);

  for (const word of words.slice(1)) {
    const start = Math.max(clip.startSeconds, word.start);
    const wordEnd = Math.min(clip.endSeconds, word.end);
    if (start - end <= 0.24) {
      end = Math.max(end, wordEnd);
      continue;
    }
    occupied += Math.max(0, end - cursor);
    cursor = start;
    end = wordEnd;
  }
  occupied += Math.max(0, end - cursor);
  return Math.min(1, occupied / duration);
}

export function decideCaptionPolicy(transcript: Transcript, clip: ClipCandidate): CaptionPolicy {
  const words = wordsInside(transcript, clip);
  const duration = Math.max(0.1, clip.endSeconds - clip.startSeconds);
  const wordsPerSecond = words.length / duration;
  const coverage = speechCoverage(words, clip);

  if (words.length < 4 || wordsPerSecond < 0.28) return 'HOOK_ONLY';
  if (wordsPerSecond < 0.75 || coverage < 0.22) {
    return clip.emphasisTerms.length ? 'KEY_MOMENTS' : 'HOOK_ONLY';
  }
  if (wordsPerSecond < 1.45 || coverage < 0.42) return 'REDUCED';
  return 'FULL';
}

export function selectVisualIdentity(clip: ClipCandidate): VisualIdentity {
  const tags = clip.hashtags.map((tag) => normalize(tag));
  const searchable = [
    normalize(clip.title),
    normalize(clip.hook),
    ...tags,
  ].join(' ');

  if (/(humor|meme|comedia|gracioso|risa)/.test(searchable)) return 'pulse';
  if (/(tutorial|educa|aprende|datos|finanza|negocio|tecnologia|tech|explica)/.test(searchable)) return 'clean';
  if (/(futbol|deporte|gaming|musica|reaccion|reaction|partido|gol)/.test(searchable)) return 'neon';
  return /[!?¡¿]/.test(clip.hook) ? 'pulse' : 'clean';
}

export function buildCompositionPlan(
  transcript: Transcript,
  clip: ClipCandidate,
  platform: PlatformTarget = 'tiktok',
): CompositionPlan {
  const layout = PLATFORM_LAYOUTS[platform];
  const plan: CompositionPlan = {
    version: 'adaptive-editorial-v1',
    ...layout,
    captionPolicy: wordsInside(transcript, clip).length ? 'FULL' : decideCaptionPolicy(transcript, clip),
    identity: selectVisualIdentity(clip),
  };
  assertCompositionSafe(plan);
  return plan;
}

export function editorialRoleForCue(
  words: TranscriptWord[],
  cueStart: number,
  cueEnd: number,
  clip: ClipCandidate,
): EditorialRole {
  const text = words.map((word) => word.word).join(' ').trim();
  const tokens = new Set(words.map((word) => normalize(word.word)).filter(Boolean));
  const emphasis = clip.emphasisTerms
    .flatMap((term) => term.split(/\s+/))
    .map(normalize)
    .filter(Boolean);
  const hasEmphasis = emphasis.some((token) => tokens.has(token));
  const duration = Math.max(0.1, clip.endSeconds - clip.startSeconds);
  const relativeEnd = cueEnd / duration;

  if (hasEmphasis && (relativeEnd >= 0.58 || /[!…]$/.test(text))) return 'PUNCHLINE';
  if (words.length <= 3 && /[!?¡¿…]$/.test(text)) return 'REACTION';
  if (hasEmphasis) return 'EMPHASIS';
  return 'DIALOGUE';
}

export function shouldRenderCue(
  policy: CaptionPolicy,
  role: EditorialRole,
  index: number,
): boolean {
  if (policy === 'NONE' || policy === 'HOOK_ONLY') return false;
  if (policy === 'FULL') return true;
  if (policy === 'KEY_MOMENTS') return role !== 'DIALOGUE';
  return role !== 'DIALOGUE' || index % 2 === 0;
}

export function buildLayoutPreflight(plan: CompositionPlan): LayoutPreflightReport {
  const rightLimit = 1080 - plan.safeZone.right;
  const bottomLimit = 1920 - plan.safeZone.bottom;
  const hookLeft = plan.hook.x - plan.hook.maxWidth / 2;
  const hookRight = plan.hook.x + plan.hook.maxWidth / 2;
  const captionLeft = plan.caption.x - plan.caption.maxWidth / 2;
  const captionRight = plan.caption.x + plan.caption.maxWidth / 2;
  const captionYs = [
    plan.caption.dialogueY,
    plan.caption.emphasisY,
    plan.caption.punchlineY,
    plan.caption.reactionY,
  ];

  const checks: LayoutPreflightCheck[] = [
    {
      id: 'HOOK_SAFE',
      label: 'Hook dentro de zona segura',
      passed:
        plan.hook.y >= plan.safeZone.top &&
        hookLeft >= plan.safeZone.left &&
        hookRight <= rightLimit,
    },
    {
      id: 'CAPTION_SAFE',
      label: 'Subtítulos dentro de zona segura',
      passed:
        captionLeft >= plan.safeZone.left &&
        captionRight <= rightLimit &&
        captionYs.every((y) => y < bottomLimit),
    },
    {
      id: 'RIGHT_RAIL_CLEAR',
      label: 'Rail derecho de la plataforma despejado',
      passed: hookRight <= rightLimit && captionRight <= rightLimit,
    },
    {
      id: 'BOTTOM_UI_CLEAR',
      label: 'Descripción y audio no tapan texto',
      passed: captionYs.every((y) => y < bottomLimit),
    },
    {
      id: 'SUBJECT_CORRIDOR_CLEAR',
      label: 'Texto fuera del corredor principal del sujeto',
      passed: captionYs.every((y) => y > plan.subjectCorridor.bottom),
    },
  ];

  return {
    version: 'layout-preflight-v1',
    platform: plan.platform,
    status: checks.every((check) => check.passed) ? 'PASS' : 'WARN',
    checks,
  };
}

export function assertCompositionSafe(plan: CompositionPlan): void {
  const { safeZone, hook, caption } = plan;
  const rightLimit = 1080 - safeZone.right;
  const bottomLimit = 1920 - safeZone.bottom;

  const hookLeft = hook.x - hook.maxWidth / 2;
  const hookRight = hook.x + hook.maxWidth / 2;
  if (hook.y < safeZone.top || hookLeft < safeZone.left || hookRight > rightLimit) {
    throw new Error(`Hook fuera de safe zone ${plan.platform}`);
  }

  const captionLeft = caption.x - caption.maxWidth / 2;
  const captionRight = caption.x + caption.maxWidth / 2;
  const captionYs = [
    caption.dialogueY,
    caption.emphasisY,
    caption.punchlineY,
    caption.reactionY,
  ];
  if (
    captionLeft < safeZone.left ||
    captionRight > rightLimit ||
    captionYs.some((y) => y <= plan.subjectCorridor.bottom || y >= bottomLimit)
  ) {
    throw new Error(`Captions fuera de safe zone ${plan.platform}`);
  }
}
