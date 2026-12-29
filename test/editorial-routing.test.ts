import { describe, expect, it, vi, afterEach } from 'vitest';
import { deterministicShortClip, selectWithEditorialRecovery, approvalTranscriptHash, canReuseApprovedCandidates } from '../src/features/jobs/application/editorial-recovery';
import { OpenAiClipBrainAdapter } from '../src/features/clip-brain/infrastructure/openai-clip-brain.adapter';

const words='Esta frase original contiene una explicación completa y clara para mostrar que un fragmento breve no requiere selección editorial adicional y conserva su sentido natural sin inventar datos.'.split(' ');
const short={ duration:20,text:words.join(' '),model:'test',
  words:words.map((word,i)=>({word,start:.2+i*.58,end:.65+i*.58})),
  segments:[{start:.2,end:18,text:words.join(' ')}] };
const makeBrain=()=>({select:vi.fn(async()=>({clips:[]})),review:vi.fn(async()=>({clips:[]})),selectMore:vi.fn(async()=>({clips:[]}))});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
describe('cost-aware routing',()=>{
  it('uses direct truthful timed speech for a dense short source with zero editorial model calls',async()=>{
    const brain=makeBrain();const result=await selectWithEditorialRecovery(brain,short);
    expect(result.reviewed.usage).toMatchObject({mode:'deterministic_short',editorialAiCalls:0});
    expect(result.reviewed.clips[0].hook).toBe(words.slice(0,6).join(' '));
    expect(brain.select).not.toHaveBeenCalled();expect(brain.review).not.toHaveBeenCalled();expect(brain.selectMore).not.toHaveBeenCalled();
  });
  it('does not treat sparse or long sources as a coherent direct selection',()=>{
    expect(deterministicShortClip({...short,duration:120})).toBeUndefined();
    expect(deterministicShortClip({...short,words:short.words.slice(0,4)})).toBeUndefined();
  });
  it('does not consume editorial QA when selection returns zero clips and recovers trustworthy short source',async()=>{
    const brain=makeBrain();
    const result=await selectWithEditorialRecovery(brain,{...short,words:short.words.slice(0,4)});
    expect(result.reviewed.clips).toHaveLength(1);
    expect(brain.select).toHaveBeenCalledOnce();expect(brain.review).not.toHaveBeenCalled();
  });
  it('preserves the explicitly configured runtime model and low reasoning for normal selection without paid invocation',async()=>{
    const mock=vi.fn().mockResolvedValue({ok:true,text: async()=>JSON.stringify({model:'gpt-6-luna',output_text:JSON.stringify({clips:[]})})});
    vi.stubGlobal('fetch',mock);
    const adapter=new OpenAiClipBrainAdapter({openaiApiKey:'dummy',openaiBaseUrl:'https://api.openai.com/v1',openaiClipModel:'gpt-6-luna',minClipSeconds:8,maxClipSeconds:60,maxClipsPerJob:3} as any);
    const result=await adapter.select({...short,duration:120});
    expect(result.clips).toEqual([]);
    const body=JSON.parse(mock.mock.calls[0][1].body);
    expect(body).toMatchObject({model:'gpt-6-luna',reasoning:{effort:'low'}});
    expect(body.text.format.schema.properties.clips.minItems).toBe(0);
  });
  it('sends only neighboring QA segments with original indices and keeps the original candidate when a distant adjustment is proposed',async()=>{
    const mock=vi.fn().mockResolvedValue({ok:true,text:async()=>JSON.stringify({output_text:JSON.stringify({clips:[{candidateIndex:0,approved:true,startSegmentIndex:0,endSegmentIndex:0,title:'Test',reason:'ok',score:80}]})})});
    vi.stubGlobal('fetch',mock);
    const adapter=new OpenAiClipBrainAdapter({openaiApiKey:'dummy',openaiBaseUrl:'https://api.openai.com/v1',openaiClipModel:'gpt-6-luna',minClipSeconds:8,maxClipSeconds:60,maxClipsPerJob:3} as any);
    const candidate={startSeconds:40,endSeconds:55,title:'Test',hook:'Test',reason:'Test',socialCaption:'Test',hashtags:['#test'],emphasisTerms:[],score:80};
    const t={text:'test',duration:120,model:'test',words:[],segments:[{start:0,end:10,text:'unrelated'},{start:41,end:54,text:'inside'},{start:90,end:100,text:'unrelated2'}]};
    const result=await adapter.review(t,[candidate]);
    const payload=JSON.parse(JSON.parse(mock.mock.calls[0][1].body).input[1].content);
    expect(payload.timeline.map((s:any)=>s.index)).toEqual([1]);
    expect(result.clips[0].startSeconds).toBe(40);
  });
  it('shortens only silent outer margins without model calls when all timed speech and segments are preserved',async()=>{
    const fetchMock=vi.fn();vi.stubGlobal('fetch',fetchMock);
    const adapter=new OpenAiClipBrainAdapter({openaiApiKey:'dummy',openaiBaseUrl:'https://api.openai.com/v1',openaiClipModel:'gpt-6-luna',minClipSeconds:8,maxClipSeconds:60,maxClipsPerJob:3} as any);
    const candidate={startSeconds:0,endSeconds:24,title:'Test',hook:'Test',reason:'Test',socialCaption:'Test',hashtags:['#test'],emphasisTerms:[],score:80};
    const t={text:'speech',duration:24,model:'test',words:Array.from({length:10},(_,i)=>({word:'spoken',start:6+i,end:6+i+.5})),segments:[{start:6,end:15.5,text:'speech'}]};
    const result=await adapter.regenerate(t,candidate,'shorter');
    expect(result.usage).toMatchObject({mode:'deterministic_silence_trim',editorialAiCalls:0});
    expect(result.clip.startSeconds).toBeLessThan(6);expect(result.clip.endSeconds).toBeGreaterThan(15.5);expect(fetchMock).not.toHaveBeenCalled();
  });
  it('trusts only schema-valid editorial cache tied to the exact current transcript',()=>{
    const candidate={startSeconds:0,endSeconds:12,title:'Test',hook:'Test',reason:'Test',socialCaption:'Test',hashtags:['#test'],emphasisTerms:[],score:80};
    const marker=approvalTranscriptHash(short);
    expect(canReuseApprovedCandidates([candidate],marker,short)).toBe(true);
    expect(canReuseApprovedCandidates([candidate],undefined,short)).toBe(false);
    expect(canReuseApprovedCandidates([candidate],marker,{...short,text:'corrected'})).toBe(false);
    expect(canReuseApprovedCandidates([{...candidate,endSeconds:120}],marker,short)).toBe(false);
    expect(canReuseApprovedCandidates([{...candidate,score:200}],marker,short)).toBe(false);
  });
});
