import { describe,it,expect,vi,afterEach } from 'vitest';
import { OpenAiClipBrainAdapter } from '../src/features/clip-brain/infrastructure/openai-clip-brain.adapter';
import { approvalTranscriptHash, selectWithEditorialRecovery, deterministicShortClip } from '../src/features/jobs/application/editorial-recovery';
import { buildCaptionCues, buildMagicEditPlan, FfmpegRenderingAdapter } from '../src/features/rendering/infrastructure/ffmpeg-rendering.adapter';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const words='Pedí un café sin azúcar. Después vi el postre de chocolate y mi fuerza de voluntad pidió vacaciones. ¿A ustedes también les pasa?'.split(' ');
const transcript={duration:12,text:words.join(' '),model:'fixture',
  words:words.map((word,i)=>({word,start:.1+i*.48,end:.52+i*.48})),
  segments:[{start:.1,end:11.5,text:words.join(' ')}]};
const packaging={title:'Mi dieta duró un café',hook:'El postre llegó a negociar',socialCaption:'La fuerza de voluntad se fue de vacaciones 🍫 ¿Café solo o con postre?',hashtags:['#cafe','#postres','#chocolate','#humorcotidiano'],emphasisTerms:['chocolate','vacaciones']};
const adapter=()=>new OpenAiClipBrainAdapter({openaiApiKey:'dummy',openaiBaseUrl:'https://api.openai.com/v1',openaiClipModel:'gpt-6-luna',minClipSeconds:8,maxClipSeconds:60,maxClipsPerJob:3} as any);
const response=(payload:any)=>({ok:true,text:async()=>JSON.stringify({output_text:JSON.stringify(payload),usage:{input_tokens:321,output_tokens:150}})});
afterEach(()=>vi.unstubAllGlobals());
describe('engaging grounded social packaging',()=>{
 it('uses one bounded contextual request for short direct output, never selection/review, preserves exact bounds and model',async()=>{
  const mock=vi.fn().mockResolvedValue(response(packaging));vi.stubGlobal('fetch',mock);
  const direct=deterministicShortClip(transcript)!.clips[0];
  const result=await selectWithEditorialRecovery(adapter(),transcript);
  expect(mock).toHaveBeenCalledOnce();
  expect(result.reviewed.clips[0]).toMatchObject({...packaging,startSeconds:direct.startSeconds,endSeconds:direct.endSeconds,score:direct.score});
  const req=JSON.parse(mock.mock.calls[0][1].body);
  expect(req).toMatchObject({model:'gpt-6-luna',reasoning:{effort:'low'},max_output_tokens:700,text:{format:{name:'hydrareel_short_packaging'}}});
  expect(JSON.parse(req.input[1].content).spokenText).toContain('chocolate');
 });
 it('reuses only cached packaging for exact speech and bounds, without another model request',async()=>{
  const mock=vi.fn().mockResolvedValue(response(packaging));vi.stubGlobal('fetch',mock);
  const result=await selectWithEditorialRecovery(adapter(),transcript);
  const marker={version:1 as const,transcriptHash:approvalTranscriptHash(transcript),clip:result.reviewed.clips[0]};
  const cached=await selectWithEditorialRecovery(adapter(),transcript,undefined,marker);
  expect(cached.reviewed.clips[0]).toEqual(result.reviewed.clips[0]);expect(mock).toHaveBeenCalledOnce();
  await selectWithEditorialRecovery(adapter(),transcript,undefined,{...marker,transcriptHash:'stale'});
  expect(mock).toHaveBeenCalledTimes(2);
 });
 it('rejects weak duplicated copy or generic hashtags and falls back to grounded terms, no extra calls',async()=>{
  const mock=vi.fn().mockResolvedValue(response({...packaging,hashtags:['#viral','#fyp','#video']}));
  vi.stubGlobal('fetch',mock);
  const result=await selectWithEditorialRecovery(adapter(),transcript);
  const clip=result.reviewed.clips[0];
  expect(mock).toHaveBeenCalledOnce();expect(clip.hashtags).not.toContain('#viral');
  expect(clip.hashtags).not.toContain('#video');expect(clip.hashtags.length).toBeGreaterThanOrEqual(3);
  expect(clip.emphasisTerms.length).toBeGreaterThan(0);expect(clip.socialCaption).not.toBe(clip.hook);
  mock.mockRejectedValue(new Error('429'));const unavailable=await selectWithEditorialRecovery(adapter(),transcript);
  expect(unavailable.reviewed.clips).toHaveLength(1);expect(mock).toHaveBeenCalledTimes(2);
 });
 it('rejects context-free engagement bait and unrelated tags while accepting relevant creative variants',async()=>{
  const mock=vi.fn().mockResolvedValueOnce(response({...packaging,socialCaption:'¿Qué opinas?'}))
    .mockResolvedValueOnce(response({...packaging,hashtags:['#montañas','#bicicletas','#tecnologia']}))
    .mockResolvedValueOnce(response(packaging));
  vi.stubGlobal('fetch',mock);
  const badCaption=await selectWithEditorialRecovery(adapter(),transcript);
  expect(badCaption.reviewed.clips[0].socialCaption).not.toBe('¿Qué opinas?');
  const badTags=await selectWithEditorialRecovery(adapter(),transcript);
  expect(badTags.reviewed.clips[0].hashtags).not.toContain('#bicicletas');
  const good=await selectWithEditorialRecovery(adapter(),transcript);
  expect(good.reviewed.clips[0].socialCaption).toBe(packaging.socialCaption);
  expect(mock).toHaveBeenCalledTimes(3);
 });
 it('allows two specific tags without padding and rejects a lone topical anchor surrounded by random tags',async()=>{
  const mock=vi.fn().mockResolvedValueOnce(response({...packaging,hashtags:['#cafe','#chocolate']}))
    .mockResolvedValueOnce(response({...packaging,hashtags:['#cafe','#montañas','#bicicletas']}))
    .mockResolvedValueOnce(response({...packaging,hashtags:['#cafe','#bicicletas']}));
  vi.stubGlobal('fetch',mock);
  const two=await selectWithEditorialRecovery(adapter(),transcript);
  expect(two.reviewed.clips[0].hashtags).toEqual(['#cafe','#chocolate']);
  expect(two.reviewed.clips[0].socialCaption).toBe(packaging.socialCaption);
  const mixed=await selectWithEditorialRecovery(adapter(),transcript);
  expect(mixed.reviewed.clips[0].hashtags).not.toContain('#bicicletas');
  expect(mixed.reviewed.clips[0].socialCaption).not.toBe(packaging.socialCaption);
  const badTwo=await selectWithEditorialRecovery(adapter(),transcript);
  expect(badTwo.reviewed.clips[0].hashtags).not.toContain('#bicicletas');
  expect(mock).toHaveBeenCalledTimes(3);
 });
 it('repairs legacy cached hashtags without paying again, preserving valid copy',async()=>{
  const mock=vi.fn();vi.stubGlobal('fetch',mock);
  const clip={...deterministicShortClip(transcript)!.clips[0],...packaging,hashtags:['#cafe','#montañas','#bicicletas']};
  const marker={version:1 as const,transcriptHash:approvalTranscriptHash(transcript),clip};
  const result=await selectWithEditorialRecovery(adapter(),transcript,undefined,marker);
  expect(mock).not.toHaveBeenCalled();
  expect(result.reviewed.clips[0].socialCaption).toBe(packaging.socialCaption);
  expect(result.reviewed.clips[0].hashtags).not.toContain('#bicicletas');
 });
 it('retains every word, uses punctuation-aware cues and actual timed semantic accents',async()=>{
  const clip={...deterministicShortClip(transcript)!.clips[0],...packaging};
  const cues=buildCaptionCues(transcript.words,clip);
  expect(cues.flatMap(c=>c.words.map(w=>w.word))).toEqual(words);
  expect(cues[0].words.map(w=>w.word).join(' ')).toBe('Pedí un café sin azúcar.');
  const plan=buildMagicEditPlan(transcript,clip);expect(plan.punchIns.length).toBeGreaterThan(0);
  const dir=await mkdtemp(join(tmpdir(),'hydra-social-test-'));
  try{
    const renderer=new FfmpegRenderingAdapter(),ass=join(dir,'test.ass');
    expect(await renderer.writeSubtitles(ass,transcript,clip,{hook:clip.hook,plan})).toBe(cues.length);
    const subtitle=await readFile(ass,'utf8');
    expect(subtitle).toContain('\\t(0,100,');
    expect(subtitle).toContain('vacaciones.');
    expect(subtitle).toMatch(/HydraHook,,0,0,0,,.*\\fs(?:5[0-9]|6[0-9])/);
  }finally{await rm(dir,{recursive:true,force:true});}
 });
});
