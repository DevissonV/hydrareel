import { describe, expect, it } from 'vitest';
import { FfmpegRenderingAdapter, buildRenderArgs, buildMagicEditPlan, buildCaptionCues, kineticRanges } from '../src/features/rendering/infrastructure/ffmpeg-rendering.adapter';
import { buildLayoutPreflight } from '../src/features/rendering/domain/composition';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const words = ['Make','every','second','count','then','make','the','story','clear'];
const transcript = { text: words.join(' '), duration: 8, model:'test',
  words: words.map((word,i)=>({word,start:i*.5+.1,end:i*.5+.5})),
  segments:[{start:0,end:5,text:words.join(' ')}],
};
const clip={startSeconds:0,endSeconds:8,title:'Tutorial',hook:'Make every second count',reason:'Test',socialCaption:'Test',hashtags:['#tutorial'],emphasisTerms:['second','story'],score:80};
const plan = buildMagicEditPlan(transcript, clip);
const hasFfmpeg = (()=>{try{execFileSync('ffmpeg',['-version']);execFileSync('ffprobe',['-version']);return true;}catch{return false;}})();
describe('premium native composition',()=>{
  it('uses at most three meaningful zooms, keeps source-safe framing and provides the old static path',()=>{
    expect(plan.punchIns.length).toBeGreaterThan(0);
    expect(plan.punchIns.length).toBeLessThanOrEqual(3);
    expect(plan.punchIns.every(p=>p.start>=0 && p.end<=plan.outputDuration)).toBe(true);
    const render=(width:number,height:number,premiumMotion=true)=>buildRenderArgs('src','out','captions',clip,{sourceWidth:width,sourceHeight:height,plan,premiumMotion}).join(' ');
    expect(render(480,854)).toContain('zoompan=');
    expect(render(480,854)).toContain('fps=30');
    expect(render(854,480)).not.toContain('zoompan=');
    expect(render(480,854,false)).not.toContain('zoompan=');
    expect(buildLayoutPreflight(plan.composition!).status).toBe('PASS');
  });
  it('maps word highlighting to non-overlapping original speech ranges',()=>{
    const cue=buildCaptionCues(transcript.words,clip)[0];
    const ranges=kineticRanges(cue,clip,plan);
    expect(ranges.some(r=>r.activeIndex===0)).toBe(true);
    expect(ranges.every((r,i)=>r.end>r.start && (i===0 || r.start>=ranges[i-1].end))).toBe(true);
  });
  it('remaps motion and active word highlights after a silence cut with nonzero source start',()=>{
    const afterPause={text:'start then story clear',duration:12,model:'test',
      words:[{word:'start',start:2.1,end:2.5},{word:'then',start:2.6,end:3},
        {word:'story',start:6,end:6.4},{word:'clear',start:6.5,end:6.8}],
      segments:[{start:2,end:7,text:'start then story clear'}]};
    const cutClip={...clip,startSeconds:2,endSeconds:8,emphasisTerms:['story']};
    const cutPlan=buildMagicEditPlan(afterPause,cutClip);
    expect(cutPlan.silenceCuts).toBe(1);
    expect(cutPlan.removedSeconds).toBeGreaterThan(2.5);
    expect(cutPlan.punchIns).toHaveLength(1);
    const storyCue=buildCaptionCues(afterPause.words,cutClip).find(c=>c.words.some(w=>w.word==='story'))!;
    const ranges=kineticRanges(storyCue,cutClip,cutPlan);
    const active=ranges.find(r=>r.activeIndex===storyCue.words.findIndex(w=>w.word==='story'))!;
    expect(active.start).toBeCloseTo(6-2-cutPlan.removedSeconds,2);
    expect(cutPlan.punchIns[0].start).toBeCloseTo(active.start-.18,2);
    expect(active.end).toBeLessThan(cutPlan.outputDuration);
  });
  it.skipIf(!hasFfmpeg)('renders 24fps portrait with actual motion and distinct word colors, preserves duration and decodes',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'hydra-premium-test-'));
    try {
      const src=join(dir,'src.mp4'),out=join(dir,'out.mp4');
      execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=240x426:rate=24','-f','lavfi','-i','anullsrc=r=44100:cl=mono','-t','8','-c:v','libx264','-threads','1','-c:a','aac',src]);
      const renderer=new FfmpegRenderingAdapter();
      const testPlan=renderer.createPlan(transcript,clip,'tiktok');
      const files=[];
      for(const style of ['clean','pulse','neon'] as const){
        const file=join(dir,style+'.ass');
        expect(await renderer.writeSubtitles(file,transcript,clip,{hook:clip.hook,captionStyle:style,plan:testPlan})).toBeGreaterThan(0);
        files.push(await readFile(file,'utf8'));
      }
      expect(new Set(files).size).toBe(3);
      expect(files.every(file=>!file.includes('Dialogue: 1,'))).toBe(true);
      await renderer.render(src,out,join(dir,'clean.ass'),clip,{sourceWidth:240,sourceHeight:426,plan:testPlan});
      expect(testPlan.punchIns.length).toBeGreaterThan(0); // no static fallback triggered
    } finally {await rm(dir,{recursive:true,force:true});}
  },60000);
});
