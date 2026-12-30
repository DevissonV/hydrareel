import { Injectable } from '@nestjs/common';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import {
  CaptionOptions,
  CaptionStyle,
  MagicEditPlan,
  RenderingPort,
  RenderOptions,
} from '../application/rendering.port';
import { Transcript, TranscriptWord } from '../../transcription/domain/transcript';
import { ClipCandidate } from '../../clip-brain/domain/clip-candidate';
import {
  buildCompositionPlan,
  CompositionPlan,
  EditorialRole,
  editorialRoleForCue,
  PlatformTarget,
} from '../domain/composition';

function run(command: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], signal });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-3500); });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0
      ? resolve(stderr)
      : reject(new Error(`${command} failed (${signal ?? `exit ${code}`}): ${stderr.slice(-3500)}`)));
  });
}

function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const hh = Math.floor(cs / 360000);
  const mm = Math.floor((cs % 360000) / 6000);
  const ss = Math.floor((cs % 6000) / 100);
  const cc = cs % 100;
  return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cc).padStart(2, '0')}`;
}

function escapeAss(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\n/g, ' ');
}

function normalizeWord(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9$%]+/g, '');
}

function emphasisTokens(terms: string[]): Set<string> {
  const tokens = new Set<string>();
  for (const term of terms) {
    for (const token of term.split(/\s+/)) {
      const normalized = normalizeWord(token);
      if (normalized.length >= 2) tokens.add(normalized);
    }
  }
  return tokens;
}

const connectors=new Set('a al con contra de del desde en entre hacia hasta para por sin sobre tras y e o u que se un una el la los las my a the and or of to in on for with from'.split(' '));
const connector=(s:string)=>connectors.has(normalizeWord(s.replace(/\{[^}]+\}/g,'')));

function wrapTokens(tokens: string[]): string {
  if (tokens.length < 2) return tokens.join(' ');
  const visible = tokens.join(' ').replace(/\{[^}]+\}/g, '');
  if (visible.length <= 17) return tokens.join(' ');

  let bestBreak = 1;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (let i = 1; i < tokens.length; i += 1) {
    const left = tokens.slice(0, i).join(' ').replace(/\{[^}]+\}/g, '').length;
    const right = tokens.slice(i).join(' ').replace(/\{[^}]+\}/g, '').length;
    const delta = Math.abs(left - right) + (connector(tokens[i-1]) ? 8 : 0);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestBreak = i;
    }
  }
  return `${tokens.slice(0, bestBreak).join(' ')}\\N${tokens.slice(bestBreak).join(' ')}`;
}

function wrapWords(words: string[]): string {
  return wrapTokens(words.map(escapeAss));
}

export interface CaptionCue {
  start: number;
  end: number;
  words: TranscriptWord[];
  text: string;
}

export function buildCaptionCues(words: TranscriptWord[], clip: ClipCandidate): CaptionCue[] {
  const inside = words.filter((word) => word.word.trim() && Number.isFinite(word.start) && Number.isFinite(word.end) && word.end>=word.start && (word.end>clip.startSeconds || word.start===clip.startSeconds) && word.start < clip.endSeconds).sort((a,b)=>a.start-b.start);
  const cues: CaptionCue[] = [];
  let current: TranscriptWord[] = [];

  const flush = () => {
    if (!current.length) return;
    cues.push({
      start: Math.max(0, current[0].start - clip.startSeconds),
      end: Math.min(clip.endSeconds - clip.startSeconds, Math.max(...current.map(word=>word.end)) - clip.startSeconds),
      words: current,
      text: wrapWords(current.map((word) => word.word)),
    });
    current = [];
  };

  for (const word of inside) {
    const previous = current.at(-1);
    const latestEnd=current.length?Math.max(...current.map(item=>item.end)):word.start;
    const gap = word.start-latestEnd;
    const projected = [...current, word];
    const text = projected.map((item) => item.word).join(' ');
    const duration = projected.at(-1)!.end - projected[0].start;
    const shouldBreak =
      current.length >= 5 ||
      text.length > 30 ||
      duration > 2.35 ||
      (previous && /[.!?…]$/.test(previous.word.trim())) ||
      (gap > 0.33 && current.length >= 2);

    // Coincident/overlapping Whisper word times are legal. Keep those
    // spoken tokens together rather than creating a zero-length subtitle.
    if (shouldBreak && gap>=0 && (!previous || word.start>previous.start)) {
      // Avoid stranded articles/prepositions when a hard length limit splits a phrase.
      // Do not pull a connector across a sizeable pause or sentence boundary.
      if(current.length>=3 && previous && gap<=.33 && connector(previous.word) &&
        !/[.!?…]$/.test(previous.word.trim())) {
        const carry=current.pop()!;
        flush();
        current.push(carry);
      } else flush();
    }
    current.push(word);
  }
  flush();
  // An isolated instantaneous word has no interval to animate; merge its
  // text into the closest actual timed speech instead of dropping it.
  const joined:CaptionCue[]=[];
  let pending:TranscriptWord[]=[];
  for(const cue of cues){
    if(cue.end<=cue.start){
      pending.push(...cue.words);
      continue;
    }
    const group=[...pending,...cue.words];pending=[];
    joined.push({...cue,words:group,text:wrapWords(group.map(w=>w.word))});
  }
  if(pending.length && joined.length){
    const last=joined.at(-1)!;
    last.words.push(...pending);last.text=wrapWords(last.words.map(w=>w.word));
  }
  return joined.map((cue,index,all)=>{
    const next=all[index+1]?.start ?? clip.endSeconds-clip.startSeconds;
    const hold=/[.!?…]$/.test(cue.words.at(-1)!.word) ? .15 : .12;
    return {...cue,end:Math.max(cue.end,Math.min(next,cue.end+hold))};
  });
}

function mapSourceToOutput(sourceTime: number, plan: MagicEditPlan): number {
  const first = plan.segments[0];
  if (!first) return 0;
  if (sourceTime <= first.sourceStart) return 0;

  for (const segment of plan.segments) {
    if (sourceTime >= segment.sourceStart && sourceTime <= segment.sourceEnd) {
      return segment.outputStart + (sourceTime - segment.sourceStart);
    }
    if (sourceTime < segment.sourceStart) return segment.outputStart;
  }

  return plan.outputDuration;
}

export function buildMagicEditPlan(
  transcript: Transcript,
  clip: ClipCandidate,
  platform: PlatformTarget = 'tiktok',
): MagicEditPlan {
  const inside = transcript.words.filter(word=>word.word.trim()&&Number.isFinite(word.start)&&Number.isFinite(word.end)&&
    word.end>=word.start&&word.end>clip.startSeconds&&word.start<clip.endSeconds).sort((a,b)=>a.start-b.start);

  const cutRanges: Array<{ start: number; end: number }> = [];
  let frontier=inside[0];
  for (let i=1;i<inside.length && cutRanges.length<8;i+=1){
    const previous=frontier;
    const current=inside[i];
    const gap=current.start-previous.end;
    if(current.end>frontier.end) frontier=current;
    if(gap<.9) continue; // Never cut inside any overlapping spoken interval.


    // Preserve a short delivery beat at the end of a sentence or before a payoff.
    const sentenceBeat = /[.!?…]$/.test(previous.word.trim());
    const cutStart = Math.max(clip.startSeconds, previous.end + (sentenceBeat ? 0.30 : 0.10));
    const cutEnd = Math.min(clip.endSeconds, current.start - (sentenceBeat ? 0.18 : 0.12));
    if (cutEnd - cutStart >= 0.42) cutRanges.push({ start: cutStart, end: cutEnd });
  }

  const rawSegments: Array<{ sourceStart: number; sourceEnd: number }> = [];
  let cursor = clip.startSeconds;
  for (const cut of cutRanges) {
    if (cut.start > cursor + 0.04) rawSegments.push({ sourceStart: cursor, sourceEnd: cut.start });
    cursor = Math.max(cursor, cut.end);
  }
  if (clip.endSeconds > cursor + 0.04) {
    rawSegments.push({ sourceStart: cursor, sourceEnd: clip.endSeconds });
  }
  if (!rawSegments.length) {
    rawSegments.push({ sourceStart: clip.startSeconds, sourceEnd: clip.endSeconds });
  }

  let outputCursor = 0;
  const segments = rawSegments.map((segment) => {
    const duration = Math.max(0, segment.sourceEnd - segment.sourceStart);
    const result = {
      ...segment,
      outputStart: outputCursor,
      outputEnd: outputCursor + duration,
    };
    outputCursor += duration;
    return result;
  });

  const removedSeconds = Math.max(
    0,
    (clip.endSeconds - clip.startSeconds) - outputCursor,
  );

  const terms = clip.emphasisTerms ?? [];
  // A sparse, bounded timeline of intent-led accents. Map through the silence
  // cuts before animating, so no zoom occurs in a removed section.
  const punchIns: Array<{ start: number; end: number }> = [];
  const emphasized = emphasisTokens(terms);
  const timingPlan = { segments, outputDuration: outputCursor } as MagicEditPlan;
  for (const word of inside) {
    if (!emphasized.has(normalizeWord(word.word)) || punchIns.length >= 3) continue;
    const start = Math.max(0, mapSourceToOutput(word.start, timingPlan) - 0.18);
    const end = Math.min(outputCursor, Math.max(start + 1.0, mapSourceToOutput(word.end, timingPlan) + 0.35));
    if (end - start < 0.65 || punchIns.some(p => start < p.end + 1.5)) continue;
    punchIns.push({ start, end });
  }

  return {
    segments,
    silenceCuts: cutRanges.length,
    removedSeconds: Number(removedSeconds.toFixed(3)),
    punchIns,
    emphasisTerms: terms,
    outputDuration: Number(outputCursor.toFixed(3)),
    audioPolished: true,
    colorPolished: true,
    composition: buildCompositionPlan(transcript, clip, platform),
  };
}

function escapeSubtitlePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function captionPalette(style: CaptionStyle) {
  if (style === 'clean') return { fontSize: 64, accent: '&H00C6E9FF', outline: 5, shadow: 1, back: '&H850F1015', hook: '&H00E4F1FF' };
  if (style === 'neon') return { fontSize: 70, accent: '&H00B7F35A', outline: 6, shadow: 2, back: '&H70102008', hook: '&H00B7F35A' };
  return { fontSize: 68, accent: '&H0079D4FF', outline: 6, shadow: 1, back: '&H801B1124', hook: '&H0099DBFF' };
}

// Estimate the actual proportional DejaVu Sans Bold advance rather than
// treating every glyph as a full em. Conservative reserves include outlines.
function glyphUnits(line: string): number {
  return [...line.replace(/\{[^}]+\}/g,'')].reduce((sum,ch) => sum + (
    /[ilI1.,!:' ]/.test(ch) ? .46 : /[MWmw@%&]/.test(ch) ? 1.05 : /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch) ? 1.1 :
    /[A-ZÁÉÍÓÚÑ]/.test(ch) ? .9 : /[\p{L}\p{N}]/u.test(ch) ? .76 : 1.15
  ),0);
}

function fitCaptionFont(cue: CaptionCue, style: CaptionStyle, role: EditorialRole, maxWidth: number, maxHeight: number): number {
  const longest = Math.max(...cue.text.split('\\N').map(glyphUnits));
  // Reserve proportional width and the full two-line reading height, including outline.
  const maxFont = Math.floor(Math.min((maxWidth - 48) / Math.max(1, longest),(maxHeight-18)/(1.22*cue.text.split('\\N').length)));
  return Math.max(12, Math.min(maxFont, captionPalette(style).fontSize + (role === 'PUNCHLINE' ? 12 : role === 'DIALOGUE' ? 0 : 6)));
}

interface KineticRange { start:number;end:number;activeIndex?:number;spokenThrough:number; }
function semanticPhrase(cue: CaptionCue, terms: string[], style: CaptionStyle, range: KineticRange, role: EditorialRole): string {
  const palette=captionPalette(style);
  const tokens=emphasisTokens(terms);
  // All words remain legible and occupy the same slots. For a meaningful
  // phrase, upcoming words stay neutral until their own spoken beat.
  const build=role!=='DIALOGUE' && cue.words.length>=3 && cue.end-cue.start>=.8;
  return wrapTokens(cue.words.map((word,i)=>{
    const safe=escapeAss(word.word);
    if(i===range.activeIndex || i<=range.spokenThrough && tokens.has(normalizeWord(word.word)))
      return `{\\c${palette.accent}\\b1}${safe}{\\c&H00FFFFFF\\b1}`;
    if(build && i>range.spokenThrough) return `{\\c&H00D7D7D7}${safe}{\\c&H00FFFFFF}`;
    return safe;
  }));
}

/** Word-level accents and holds use the real edit-mapped speech clock. */
export function kineticRanges(cue: CaptionCue, clip: ClipCandidate, plan: MagicEditPlan): KineticRange[] {
  const cueStart = mapSourceToOutput(clip.startSeconds + cue.start, plan);
  const cueEnd = mapSourceToOutput(clip.startSeconds + cue.end, plan);
  const result: KineticRange[] = [];
  let cursor=cueStart;
  let spokenThrough=-1;
  for (const [activeIndex, word] of cue.words.entries()) {
    const start=Math.min(cueEnd,Math.max(cursor,cueStart,mapSourceToOutput(word.start,plan)));
    const end=Math.min(cueEnd,mapSourceToOutput(word.end,plan));
    if(end<=start+.03) {
      if(start>cursor+.03) result.push({start:cursor,end:start,spokenThrough});
      cursor=start;spokenThrough=activeIndex;continue;
    }
    if(start>cursor+.03) result.push({start:cursor,end:start,spokenThrough});
    result.push({start,end,activeIndex,spokenThrough:activeIndex});
    cursor=end;spokenThrough=activeIndex;
  }
  if(cueEnd>cursor+.03) result.push({start:cursor,end:cueEnd,spokenThrough});
  return result;
}

function hookPresentation(
  hook: string,
  maxWords: number,
  maxChars: number,
): { text: string; fontSize: number } {
  const rawWords = hook.trim().split(/\s+/).filter(Boolean).slice(0, maxWords);
  const words: string[] = [];
  for (const word of rawWords) {
    const projected = [...words, word].join(' ');
    if (projected.length > maxChars && words.length >= 3) break;
    words.push(word);
  }

  const visible = words.join(' ');
  const fontSize = visible.length <= 34 ? 64 : visible.length <= 52 ? 58 : 52;
  if (words.length <= 1 || visible.length <= 18) {
    return { text: words.map(escapeAss).join(' '), fontSize };
  }

  let bestBreak = 1;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (let i = 1; i < words.length; i += 1) {
    const left = words.slice(0, i).join(' ').length;
    const right = words.slice(i).join(' ').length;
    const delta = Math.abs(left - right);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestBreak = i;
    }
  }

  return {
    text: `${words.slice(0, bestBreak).map(escapeAss).join(' ')}\\N${words.slice(bestBreak).map(escapeAss).join(' ')}`,
    fontSize,
  };
}

function roleStyle(role: EditorialRole): string {
  if (role === 'EMPHASIS') return 'HydraEmphasis';
  if (role === 'PUNCHLINE') return 'HydraPunchline';
  if (role === 'REACTION') return 'HydraReaction';
  return 'HydraDialogue';
}

function roleY(composition: CompositionPlan, role: EditorialRole): number {
  if (role === 'EMPHASIS') return composition.caption.emphasisY;
  if (role === 'PUNCHLINE') return composition.caption.punchlineY;
  if (role === 'REACTION') return composition.caption.reactionY;
  return composition.caption.dialogueY;
}

function punchExpression(plan: MagicEditPlan): string | undefined {
  if (!plan.punchIns.length) return undefined;
  const events = plan.punchIns.map(({ start, end }) =>
    `if(between(on/30,${start.toFixed(3)},${end.toFixed(3)}),(0.5-0.5*cos(PI*max(0,min(1,min((on/30-${start.toFixed(3)})/0.22,(${end.toFixed(3)}-on/30)/0.24))))),0)`,
  );
  return events.reduce((acc, event) => acc ? `max(${acc},${event})` : event, '');
}

export function buildRenderArgs(
  source: string,
  destination: string,
  subtitlesPath: string,
  clip: ClipCandidate,
  options: RenderOptions = { sourceWidth: 1080, sourceHeight: 1920 },
): string[] {
  const plan = options.plan ?? {
    segments: [{
      sourceStart: clip.startSeconds,
      sourceEnd: clip.endSeconds,
      outputStart: 0,
      outputEnd: clip.endSeconds - clip.startSeconds,
    }],
    silenceCuts: 0,
    removedSeconds: 0,
    punchIns: [],
    emphasisTerms: clip.emphasisTerms ?? [],
    outputDuration: clip.endSeconds - clip.startSeconds,
    audioPolished: true,
    colorPolished: true,
  };

  const coarseStart = Math.max(0, (plan.segments[0]?.sourceStart ?? clip.startSeconds) - 3);
  const filters: string[] = [];
  const pairs: string[] = [];

  plan.segments.forEach((segment, index) => {
    const start = Math.max(0, segment.sourceStart - coarseStart);
    const end = Math.max(start + 0.01, segment.sourceEnd - coarseStart);
    filters.push(
      `[0:v]trim=start=${start.toFixed(3)}:end=${end.toFixed(3)},setpts=PTS-STARTPTS[sv${index}]`,
    );
    const seamDuration=end-start;
    const fades=seamDuration>=.1 ? [
      ...(index>0 ? ['afade=t=in:st=0:d=0.02'] : []),
      ...(index<plan.segments.length-1 ? [`afade=t=out:st=${(seamDuration-.02).toFixed(3)}:d=0.02`] : []),
    ] : [];
    filters.push(
      `[0:a]atrim=start=${start.toFixed(3)}:end=${end.toFixed(3)},asetpts=PTS-STARTPTS${fades.length?','+fades.join(','):''}[sa${index}]`,
    );
    pairs.push(`[sv${index}][sa${index}]`);
  });

  if (plan.segments.length === 1) {
    filters.push('[sv0]null[basev]');
    filters.push('[sa0]anull[basea]');
  } else {
    filters.push(`${pairs.join('')}concat=n=${plan.segments.length}:v=1:a=1[basev][basea]`);
  }

  const aspect = options.sourceHeight > 0 ? options.sourceWidth / options.sourceHeight : 9 / 16;
  const subjectSafe = aspect > 0.82;
  const zoom = !subjectSafe && options.premiumMotion !== false ? punchExpression(plan) : undefined;

  if (subjectSafe) {
    filters.push('[basev]split=2[bg][fg]');
    filters.push('[bg]scale=360:640:force_original_aspect_ratio=increase,crop=360:640,gblur=sigma=18,scale=1080:1920[bg2]');
    filters.push('[fg]scale=1080:1920:force_original_aspect_ratio=decrease[fg2]');
    filters.push('[bg2][fg2]overlay=(W-w)/2:(H-h)/2[framed]');
  } else {
    filters.push('[basev]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920[framed]');
  }

  if (zoom) {
    // fps normalization prevents zoompan from altering timing of VFR/24fps clips.
    filters.push(`[framed]fps=30,zoompan=z='1+0.065*(${zoom})':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=1080x1920:fps=30[motion]`);
  }
  filters.push(`[${zoom ? 'motion' : 'framed'}]eq=contrast=1.035:saturation=1.045:brightness=0.004,unsharp=5:5:0.22:5:5:0[look]`);

  filters.push(`[look]subtitles='${escapeSubtitlePath(subtitlesPath)}'[v]`);
  filters.push('[basea]aresample=async=1:first_pts=0,highpass=f=70,acompressor=threshold=0.10:ratio=2.4:attack=20:release=250:makeup=1.35,loudnorm=I=-16:TP=-1.5:LRA=11[a]');

  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1',
    '-ss', coarseStart.toFixed(3),
    '-i', source,
    '-filter_complex', filters.join(';'),
    '-map', '[v]',
    '-map', '[a]',
    '-c:v', 'libx264', '-threads:v', '1', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    destination,
  ];
}

/** Verify the actual output before any caller may upload it. */
export async function verifyRenderedMp4(file: string, expectedSeconds: number, signal?: AbortSignal): Promise<void> {
  const { stdout } = await promisify(execFile)('ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file,
  ], { signal, maxBuffer: 512 * 1024 });
  const info = JSON.parse(stdout);
  const video = info.streams?.find((stream: any) => stream.codec_type === 'video');
  const audio = info.streams?.find((stream: any) => stream.codec_type === 'audio');
  const duration = Number(info.format?.duration);
  const tolerance = Math.max(0.75, expectedSeconds * 0.1);
  if (!Number.isFinite(expectedSeconds) || expectedSeconds <= 0 || !Number.isFinite(duration) ||
      duration <= 0 || Math.abs(duration - expectedSeconds) > tolerance ||
      video?.codec_name !== 'h264' || video.width !== 1080 || video.height !== 1920 ||
      audio?.codec_name !== 'aac' || !String(info.format?.format_name).split(',').includes('mp4')) {
    throw new Error('MP4 generado no cumple duración, resolución o códecs esperados');
  }
  // Decode both streams with bounded FFmpeg threading; nonzero exit rejects corrupt media.
  const report=await run('ffmpeg',['-hide_banner','-nostats','-loglevel','info','-xerror',
    '-threads','1','-i',file,'-map','0:v:0','-map','0:a:0',
    '-af','ebur128=peak=true:framelog=verbose','-f','null','-'],signal);
  // AAC can raise peaks; inspect the decoded stream during the mandatory
  // integrity pass. Allow silence, but reject audible encoding overshoot.
  const peak=report.match(/True peak:\s*Peak:\s*(-?inf|[-+]?\d+(?:\.\d+)?)\s*dBFS/i);
  if(!peak) throw new Error('No se pudo verificar el pico real del audio decodificado');
  if(Number(peak[1]) > .2) throw new Error('MP4 generado supera el pico real de audio permitido');
}

@Injectable()
export class FfmpegRenderingAdapter implements RenderingPort {
  createPlan(
    transcript: Transcript,
    clip: ClipCandidate,
    platform: PlatformTarget = 'tiktok',
  ): MagicEditPlan {
    return buildMagicEditPlan(transcript, clip, platform);
  }

  async writeSubtitles(
    path: string,
    transcript: Transcript,
    clip: ClipCandidate,
    options: CaptionOptions,
  ): Promise<number> {
    const plan = options.plan ?? buildMagicEditPlan(transcript, clip, options.platform ?? 'tiktok');
    const composition = plan.composition ?? buildCompositionPlan(
      transcript,
      clip,
      options.platform ?? 'tiktok',
    );
    const style = options.captionStyle ?? composition.identity;
    const palette = captionPalette(style);
    const allCues = buildCaptionCues(transcript.words, clip);
    let hookEnd = options.hook?.trim()
      ? Math.min(composition.hook.durationSeconds, plan.outputDuration)
      : 0;
    const hookTokens = (options.hook ?? '').split(/\s+/).map(normalizeWord).filter(Boolean);
    const opening = allCues.flatMap(cue => cue.words).map(word => normalizeWord(word.word)).filter(Boolean);
    const repeatedOpening = hookTokens.length >= 2 && hookTokens.every((token, i) => opening[i] === token);
    // Avoid duplicating the same spoken sentence in both the top hook and caption.
    if ((plan.outputDuration < 4 && allCues.length) || repeatedOpening) hookEnd = 0;
    const cues = allCues
      .map((cue, index) => ({
        cue,
        index,
        role: editorialRoleForCue(cue.words, cue.start, cue.end, clip),
      })); // Never drop actual spoken phrases to make an edit look dynamic.

    const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
ScaledBorderAndShadow: yes
WrapStyle: 2

[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: HydraDialogue,DejaVu Sans,${palette.fontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,${palette.back},-1,0,0,0,100,100,0,0,1,${palette.outline},${palette.shadow},2,72,220,420,1
Style: HydraEmphasis,DejaVu Sans,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H22000000,-1,0,0,0,100,100,0,0,1,5,0.8,2,72,220,420,1
Style: HydraPunchline,DejaVu Sans,72,&H00FFFFFF,&H00FFFFFF,&H00000000,&H26000000,-1,0,0,0,100,100,0,0,1,6,1.0,2,72,220,420,1
Style: HydraReaction,DejaVu Sans,66,&H00FFFFFF,&H00FFFFFF,&H00000000,&H22000000,-1,0,0,0,100,100,0,0,1,5,0.8,2,72,220,420,1
Style: HydraHook,DejaVu Sans,48,${palette.hook},&H00FFFFFF,&H00110B1D,${palette.back},-1,0,0,0,100,100,0,0,3,7,0,8,72,220,240,1

[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
`;

    const events: string[] = [];
    if (options.hook?.trim() && hookEnd > 0.5) {
      const hook = hookPresentation(
        options.hook,
        composition.hook.maxWords,
        composition.hook.maxChars,
      );
      const hookMax = Math.max(...hook.text.split('\\N').map(glyphUnits));
      const hookSize = Math.max(12, Math.min(hook.fontSize, Math.floor(Math.min((composition.hook.maxWidth-28)/Math.max(1,hookMax),(composition.subjectCorridor.top-composition.hook.y-18)/(1.22*hook.text.split('\\N').length)))));
      events.push(
        `Dialogue: 1,0:00:00.00,${assTime(hookEnd)},HydraHook,,0,0,0,,{\\an8\\pos(${composition.hook.x},${composition.hook.y})\\fs${hookSize}\\fad(100,160)}${hook.text}`,
      );
    }

    let renderedCueCount = 0;
    const renderCues = cues;
    for (const item of renderCues) {
      const cue = item.cue;
      const sourceStart = clip.startSeconds + cue.start;
      const sourceEnd = clip.startSeconds + cue.end;
      const start = mapSourceToOutput(sourceStart, plan);
      const end = mapSourceToOutput(sourceEnd, plan);
      if (end <= start + 0.04) continue;
      const y = roleY(composition, item.role);
      const fontSize = fitCaptionFont(cue,style,item.role,composition.caption.maxWidth,y-composition.subjectCorridor.bottom);
      const ranges = kineticRanges(cue, clip, plan);
      for (const range of ranges) {
        // Stable word highlights avoid flickering or moving the line from word to word.
        const entry = item.role !== 'DIALOGUE' && range === ranges[0] && range.end-range.start >= .15
          ? '\\fscx96\\fscy96\\t(0,100,0.65,\\fscx100\\fscy100)' : '';
        events.push(`Dialogue: 0,${assTime(range.start)},${assTime(range.end)},${roleStyle(item.role)},,0,0,0,,{\\an2\\pos(${composition.caption.x},${y})\\fs${fontSize}\\bord${palette.outline}\\shad${palette.shadow}${entry}}${semanticPhrase(cue,plan.emphasisTerms,style,range,item.role)}`);
      }
      renderedCueCount += 1;
    }

    if (!events.length) throw new Error('No hay timestamps para generar subtítulos');
    await writeFile(path, header + events.join('\n') + '\n', 'utf8');
    return renderedCueCount;
  }

  async render(
    source: string,
    destination: string,
    subtitlesPath: string,
    clip: ClipCandidate,
    options: RenderOptions,
  ): Promise<void> {
    const expected = options.plan?.outputDuration ?? clip.endSeconds - clip.startSeconds;
    const canAnimate = options.premiumMotion !== false && !!options.plan?.punchIns.length &&
      options.sourceHeight > 0 && options.sourceWidth / options.sourceHeight <= 0.82;
    if (!canAnimate && options.plan) options.plan.punchIns = [];
    try {
      await run('ffmpeg', buildRenderArgs(source, destination, subtitlesPath, clip, options), options.signal);
      await verifyRenderedMp4(destination, expected, options.signal);
    } catch (error) {
      if (!canAnimate || options.signal?.aborted) throw error;
      // Preserve the proven static FFmpeg path if optional motion fails.
      if (options.plan) options.plan.punchIns = [];
      await run('ffmpeg', buildRenderArgs(source, destination, subtitlesPath, clip, { ...options, premiumMotion: false }), options.signal);
      await verifyRenderedMp4(destination, expected, options.signal);
    }
  }
}
