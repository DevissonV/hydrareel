import { ClipCandidate, normalizeHashtags } from './clip-candidate';
import { Transcript } from '../../transcription/domain/transcript';

const stop = new Set('ahora antes aqui alla algo cada como cuando donde quien cual para porque pero esto esta este estas estos esos esas eso solo toda todo todos todas tiene tengo hacer hecho luego sobre entre desde hasta mucho mucha veces puede pueden pueden ser sido siempre mismo misma otro otra otros otras palabra palabras frase frases habla hablar video clip short conversación story make every second count that this with from your what have been will would could should about there their they were and the for you are not very just'.split(' '));
const plain=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const normalized = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
export function spokenWords(transcript: Transcript, clip: Pick<ClipCandidate,'startSeconds'|'endSeconds'>): string[] {
  const words=transcript.words.filter(w=>w.start>=clip.startSeconds-.05 && w.end<=clip.endSeconds+.05 && w.word.trim())
    .map(w=>w.word.trim());
  if(words.length) return words;
  return transcript.segments.filter(s=>s.start>=clip.startSeconds-.05 && s.end<=clip.endSeconds+.05)
    .flatMap(s=>s.text.trim().split(/\s+/));
}

export function contextualKeywords(words: string[]): string[] {
  const counts=new Map<string,{term:string;count:number;last:number}>();
  words.forEach((word,i)=>{
    const term=word.replace(/[^\p{L}\p{N}]/gu,'');
    const key=normalized(term);
    if(key.length<4 || stop.has(key) || /^\d+$/.test(key)) return;
    const existing=counts.get(key);
    counts.set(key,{term:existing?.term??term.toLowerCase(),count:(existing?.count??0)+1,last:i});
  });
  return [...counts.values()].sort((a,b)=>b.count-a.count || b.last-a.last).map(x=>x.term).slice(0,5);
}

/** No invented joke or topic when semantic service fails: quote the actual point and use spoken keywords. */
export function fallbackPackaging(transcript: Transcript, clip: ClipCandidate): ClipCandidate {
  const words=spokenWords(transcript,clip);
  if (!words.length) return {...clip,hashtags:normalizeHashtags(clip.hashtags)};
  const keywords=contextualKeywords(words);
  const ending=words.slice(-Math.min(8,Math.max(1,Math.floor(words.length*.6)))).join(' ').slice(0,100).replace(/[.!?…]+$/,'');
  const opening=words.slice(0,6).join(' ').slice(0,80);
  const question=words.findIndex(w=>/[?]$/.test(w));
  const asked=question>=0? words.slice(Math.max(0,question-10),question+1).join(' '):'';
  return {...clip,title:opening,hook:opening,
    socialCaption:asked && plain(asked)!==plain(opening) && plain(asked)!==plain(words.join(' ')) ? asked : ending || opening,
    hashtags:normalizeHashtags(keywords), emphasisTerms:keywords.slice(0,3)};
}


function genericBait(text:string): boolean {
  const stripped=plain(text);
  return /^(que opinas|que piensas|que te parece|estas de acuerdo|comenta|comenta abajo|comenta si estas de acuerdo|deja tu comentario|dale like|dale me gusta|comparte|comenta y comparte|comenta y dale like|comenta tu opinion|tu que opinas|y tu que opinas|cuentame que opinas|que opinan ustedes)( y (comenta|comparte|dale like))?$/.test(stripped);
}
function topicalTag(tag:string, words:string[]):boolean {
  const t=normalized(tag);
  if(t.length<4) return false;
  return words.map(normalized).filter(w=>w.length>=4 && !stop.has(w))
    .some(w=>w===t || w.length>=5 && (t.startsWith(w)||w.startsWith(t)) && Math.abs(w.length-t.length)<=5 ||
      t===w+'s'||w===t+'s'||t===w+'es'||w===t+'es');
}

function groundedTagSet(tags:string[],words:string[]):boolean {
  const evidence=tags.filter(tag=>topicalTag(tag,words)).length;
  return tags.length>=2 && evidence>=Math.max(2,Math.ceil(tags.length/2));
}
export function validatePackaging(raw: unknown, transcript: Transcript, clip: ClipCandidate, repairCachedTags=false): ClipCandidate | undefined {
  if(!raw || typeof raw!=='object') return;
  const x=raw as Record<string,unknown>;
  if(typeof x.title!=='string'||typeof x.hook!=='string'||typeof x.socialCaption!=='string'||
    !x.title.trim()||!x.hook.trim()||!x.socialCaption.trim()||!Array.isArray(x.hashtags)||!Array.isArray(x.emphasisTerms)) return;
  if(x.title.length>80 || x.hook.length>80 || x.socialCaption.length>300 || x.hashtags.length>5 || x.emphasisTerms.length>6 ||
    !x.hashtags.every(t=>typeof t==='string') || !x.emphasisTerms.every(t=>typeof t==='string')) return;
  let hashtags=normalizeHashtags(x.hashtags as string[]);
  const words=spokenWords(transcript,clip);
  if(genericBait(x.socialCaption)) return;
  if(!groundedTagSet(hashtags,words)){
    if(!repairCachedTags) return;
    // Trusted exact-transcript cache can retain its already-validated copy
    // while outdated tags alone are repaired locally. No padding or paid retry.
    hashtags=fallbackPackaging(transcript,clip).hashtags;
  }
  const spoken=new Set(words.map(normalized));
  const emphasisTerms=(x.emphasisTerms as string[]).filter(term=>term.length<=40 && term.trim().split(/\s+/).every(word=>spoken.has(normalized(word))));
  const caption=plain(x.socialCaption);
  if(caption===plain(x.hook)||caption===plain(x.title)||caption===plain(words.join(' '))) return;
  return {...clip,title:x.title.trim(),hook:x.hook.trim(),socialCaption:x.socialCaption.trim(),hashtags,
    emphasisTerms:emphasisTerms.length?emphasisTerms:clip.emphasisTerms};
}

/** Local safeguard for normal selection/review/regeneration, without an extra AI call. */
export function repairSocialPackaging(transcript: Transcript, clip: ClipCandidate): ClipCandidate {
  const words=spokenWords(transcript,clip);
  if(!words.length) return {...clip,hashtags:normalizeHashtags(clip.hashtags)};
  const fallback=fallbackPackaging(transcript,clip);
  const tags=normalizeHashtags(clip.hashtags);
  const caption=plain(clip.socialCaption);
  const duplicated=caption===plain(clip.hook)||caption===plain(clip.title)||caption===plain(words.join(' '))||genericBait(clip.socialCaption);
  return {...clip,
    hashtags:groundedTagSet(tags,words)?tags:fallback.hashtags,
    socialCaption:duplicated?fallback.socialCaption:clip.socialCaption,
  };
}
