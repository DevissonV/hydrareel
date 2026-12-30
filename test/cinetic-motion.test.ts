import { describe,expect,it } from 'vitest';
import { buildCaptionCues,buildMagicEditPlan,buildRenderArgs,kineticRanges,FfmpegRenderingAdapter } from '../src/features/rendering/infrastructure/ffmpeg-rendering.adapter';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const words='Pedí un café sin azúcar. El postre llegó a negociar. Y mi fuerza de voluntad pidió vacaciones.'.split(' ');
const transcript={text:words.join(' '),duration:13,model:'test',
 words:words.map((word,i)=>({word,start:.2+i*.44+(i>=5?1.4:0),end:.53+i*.44+(i>=5?1.4:0)})),
 segments:[{start:0,end:13,text:words.join(' ')}]};
const clip={startSeconds:0,endSeconds:12,title:'Mi dieta',hook:'Una visita inesperada',reason:'Prueba',
 socialCaption:'¿Café solo o con postre?',hashtags:['#cafe','#postre','#humor'],emphasisTerms:['postre','vacaciones'],score:75};
describe('Cinetic-inspired phrase continuity',()=>{
 it('keeps phrases whole and holds readable ink briefly without crossing the next cue',()=>{
   const cues=buildCaptionCues(transcript.words,clip);
   expect(cues[0].words.map(w=>w.word).join(' ')).toBe('Pedí un café sin azúcar.');
   expect(cues[0].end).toBeGreaterThan(cues[0].words.at(-1)!.end);
   expect(cues.flatMap(c=>c.words.map(w=>w.word))).toEqual(words);
   expect(cues.every((c,i)=>i===cues.length-1 || c.end<=cues[i+1].start)).toBe(true);
 });
 it('preserves zero-width and coincident spoken tokens without inventing active duration',()=>{
   const timing=[
      {word:'Hola.',start:0,end:.4},{word:'Mundo',start:0,end:.7},
      {word:'bonito',start:.75,end:1.2},{word:'ahí',start:1.3,end:1.3},
      {word:'está',start:1.45,end:1.75},{word:'fin.',start:1.8,end:1.8}
   ];
   const cues=buildCaptionCues(timing,{...clip,endSeconds:2});
   expect(cues.flatMap(c=>c.words.map(w=>w.word))).toEqual(timing.map(w=>w.word));
   expect(cues.every(c=>c.end>c.start)).toBe(true);
   expect(cues[0].end).toBeGreaterThanOrEqual(.7);
   const plan=buildMagicEditPlan({...transcript,words:timing}, {...clip,endSeconds:2});
   expect(cues.flatMap(c=>kineticRanges(c,{...clip,endSeconds:2},plan).map(r=>r.activeIndex===undefined?undefined:c.words[r.activeIndex].word)).filter(Boolean)).not.toContain('ahí');
   const isolated=[{word:'Uno',start:0,end:.3},{word:'dos.',start:.4,end:.7},{word:'final',start:2.5,end:2.5}];
   const longClip={...clip,endSeconds:4};
   const isolatedCue=buildCaptionCues(isolated,longClip)[0];
   const staticPlan=buildMagicEditPlan({...transcript,words:isolated.slice(0,2)},longClip);
   expect(isolatedCue.words.map(w=>w.word)).toEqual(['Uno','dos.','final']);
   expect(kineticRanges(isolatedCue,longClip,staticPlan).every(r=>r.end<=isolatedCue.end)).toBe(true);
 });
 it('does not trim overlapping timed speech even if the preceding short token appears to leave a gap',()=>{
   const timing=[{word:'Hola',start:0,end:3},{word:'Mundo',start:0,end:.2},{word:'bonito',start:2,end:2.5}];
   const plan=buildMagicEditPlan({...transcript,words:timing},{...clip,endSeconds:4});
   expect(plan.silenceCuts).toBe(0);
   expect(plan.outputDuration).toBe(4);
 });
 it('eases picture motion on true speech and keeps seam audio fades inside actual removed silence',()=>{
   const plan=buildMagicEditPlan(transcript,clip);
   const args=buildRenderArgs('src','out','caption',clip,{sourceWidth:480,sourceHeight:854,plan}).join(' ');
   expect(plan.silenceCuts).toBe(1);
   expect(args).toContain('afade=t=out');
   expect(args).toContain('afade=t=in:st=0:d=0.02');
   expect(args).toContain('cos(PI*');
   const post=buildCaptionCues(transcript.words,clip).find(c=>c.words.some(w=>w.word==='postre'))!;
   const ranges=kineticRanges(post,clip,plan);
   const active=ranges.find(r=>r.activeIndex===post.words.findIndex(w=>w.word==='postre'))!;
   expect(active.start).toBeCloseTo(transcript.words.find(w=>w.word==='postre')!.start-plan.removedSeconds,2);
   expect(ranges.every((range,i)=>i===0||range.start>=ranges[i-1].end)).toBe(true);
   expect(ranges.at(-1)?.spokenThrough).toBe(post.words.length-1);
 });
 it('renders stable ink geometry, real reading hold and semantic color progression with bounded sizes',async()=>{
   const dir=await mkdtemp(join(tmpdir(),'hydra-cinetic-'));
   try{
    const renderer=new FfmpegRenderingAdapter(),plan=renderer.createPlan(transcript,clip);
    const file=join(dir,'captions.ass');
    const count=await renderer.writeSubtitles(file,transcript,clip,{hook:clip.hook,plan});
    expect(count).toBe(buildCaptionCues(transcript.words,clip).length);
    const ass=await readFile(file,'utf8');
    expect(ass).toContain('\\c&H00D7D7D7');
    expect(ass).toContain('\\pos(430,1375)');
    expect(ass).toContain('\\pos(430,250)');
    expect(ass).toContain('\\fscx96');
    expect(ass).not.toContain('\\fscx91');
    for(const line of ass.split('\n').filter(l=>l.startsWith('Dialogue:'))) {
      const size=Number(line.match(/\\fs(\d+)/)?.[1]);
      expect(size).toBeGreaterThanOrEqual(32);
      expect(size).toBeLessThanOrEqual(82);
    }
   } finally{await rm(dir,{recursive:true,force:true});}
 });
});
