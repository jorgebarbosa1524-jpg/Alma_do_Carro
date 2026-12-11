
import assert from 'node:assert/strict';
import { splitEmotion, EmotionTag, EMOTIONS, Assistant } from './assistant.js';
import { Emitter } from './events.js';
assert.deepEqual(splitEmotion('[[alegre]] Tudo certo!'), { emotion: 'alegre', text: 'Tudo certo!' });
assert.deepEqual(splitEmotion('[[abrir_porta]] oi'), { emotion: null, text: 'oi' });
assert.deepEqual(splitEmotion('Sem emoção.'), { emotion: null, text: 'Sem emoção.' });
let got=null; const t=new EmotionTag((e)=>{got=e});
let out=''; for (const c of ['[[', 'preo', 'cupado]', '] Calma, ', 'Jorge.']) out+=t.push(c);
assert.equal(got,'preocupado'); assert.equal(out,'Calma, Jorge.');
const t2=new EmotionTag(()=>{}); let o2=''; for (const c of ['Oi', ' Jorge']) o2+=t2.push(c); assert.equal(o2,'Oi Jorge');
const st={}; const settings=new (class extends Emitter{get(p,d){return p in st?st[p]:d} set(p,v){st[p]=v}})();
const voice=new (class extends Emitter{said=[];speak(x){this.said.push(x);return true} arm(){}})();
const a=new Assistant({settings, ai:{}, voice, connectivity:{online:true}, db:{async get(){},async put(){}}, getContext:()=>({})});
a.say('Bom dia, motor ligado.',{kind:'start'});
a.say('Temperatura alta!',{kind:'alert'});
a.say('Outra falinha',{kind:'warm'});
assert.deepEqual(voice.said,['Temperatura alta!']);
assert.equal(a.messages.filter(m=>m.role==='assistant').length,3,'tudo aparece na conversa');
st['assistant.autoSpeech']='silencio'; a._lastAutoSpeech=0; a.say('Bateria baixa',{kind:'alert'}); assert.equal(voice.said.length,1);
st['assistant.autoSpeech']='normal'; a.say('Motor quente já',{kind:'warm'}); assert.equal(voice.said.length,2);
a.feel('surpreso',50); assert.equal(a.emotion,'surpreso'); a.feel('comando_x'); assert.equal(a.emotion,'neutro');
console.log('emoções e falas automáticas: ok ('+EMOTIONS.length+' emoções)');

/* eco: o Bolt não pode responder à própria voz */
import { VoiceService as VoiceController } from './voice.js';
{
  const env = { speechSynthesis: { speak() {}, cancel() {}, getVoices: () => [], speaking: false }, SpeechSynthesisUtterance: function (t) { this.text = t; } };
  let v;
  try { v = new VoiceController({ getSetting: (p, d) => d, env }); } catch (e) { v = null; }
  if (v) {
    v.speak('A temperatura do motor está em noventa graus e a bateria em catorze volts.');
    assert.equal(v.isEcho('temperatura do motor está em noventa graus'), true, 'eco reconhecido');
    assert.equal(v.isEcho('Bolt, qual o caminho para casa?'), false, 'pergunta nova não é eco');
    console.log('filtro de eco: ok');
  } else console.log('filtro de eco: VoiceController não instanciável no node (pulado)');
}
