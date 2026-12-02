import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const source = app.slice(app.indexOf('function voiceProvider('), app.indexOf('function showAddVoice('));
const walk = tree => typeof tree === 'object' && tree ? [tree, ...tree.children.flatMap(walk)] : [];

function fixture() {
  const requests = [], notices = [], created = [], revoked = [], observers = [], modalListeners = new Map();
  const context = {
    state: { csrfToken: 'test-csrf' }, busy: false, Headers,
    node(tag, attrs = {}, ...children) {
      const element = {
        tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false),
        value: attrs.value ?? '', hidden: !!attrs.hidden, disabled: !!attrs.disabled,
        isConnected: true, src: attrs.src || '', paused:true, playCount: 0, pauseCount: 0,
        append(...items) { this.children.push(...items.flat(Infinity)); },
        replaceChildren(...items) { assert.ok(items.every(item=>!Array.isArray(item)), 'DOM replaceChildren requires individual nodes'); this.children = items; if(this.tag==='select')this.value=(walk(this).find(item=>item.tag==='option'&&item.attrs.selected)||walk(this).find(item=>item.tag==='option'))?.value||''; },
        setAttribute(name, value) { this.attrs[name] = value; },
        removeAttribute(name) { delete this.attrs[name]; if (name === 'src') this.src = ''; },
        contains(element) { return walk(this).includes(element); },
        querySelectorAll(tag) { return walk(this).filter(element => element.tag === tag); },
        async play() { this.playCount++; if (context.playError) throw context.playError;this.paused=false;this.attrs.onPlay?.(); },
        pause() { this.pauseCount++;const wasPlaying=this.paused===false;this.paused=true;if(wasPlaying)this.attrs.onPause?.(); }, load() {},
        addEventListener(name, action) { const previous=this.attrs['on'+name];this.attrs['on'+name]=previous?(...args)=>{previous(...args);action(...args);}:action; },
        removeEventListener(name) { delete this.attrs['on' + name]; },
      };
      if(tag==='select')element.value=(walk(element).find(item=>item.tag==='option'&&item.attrs.selected)||walk(element).find(item=>item.tag==='option'))?.value||'';
      return element;
    },
    button(label, action, className, attrs = {}) { return context.node('button', { onClick: action, class: className, ...attrs }, label); },
    notify(message, error) { notices.push({ message, error }); },
    async perform(action) {
      if (context.busy) return;
      context.busy = true;
      try { return await action(); }
      catch (error) { context.notify(error.message, true); return null; }
      finally { context.busy = false; }
    },
    async fetch(path, options) {
      requests.push({ path, options });
      return context.response;
    },
    response: { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'audio/mpeg' }), async blob() { return { type: 'audio/mpeg', size: 12 }; } },
    URL: {
      createObjectURL(blob) { created.push(blob); return 'blob:preview-' + created.length; },
      revokeObjectURL(url) { revoked.push(url); },
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {} disconnect() { this.disconnected = true; }
    },
    document: { body: {}, querySelectorAll: () => [] },
    modal: {
      open: true, contains: () => context.inModal,
      addEventListener(name, action) { if(!modalListeners.has(name))modalListeners.set(name,new Set());modalListeners.get(name).add(action); },
      removeEventListener(name, action) { modalListeners.get(name)?.delete(action); },
    },
    inModal: false,
  };
  runInNewContext(source, context);
  let voiceId = 'voice_1234';
  const voiceControl=context.node('select');
  const tree = context.renderVoicePreview(() => voiceId,voiceControl);
  const input = walk(tree).find(element => element.tag === 'input' || element.tag === 'textarea');
  const emotion=walk(tree).find(element=>element.attrs['aria-label']==='语音情绪');
  const audition = walk(tree).find(element => element.tag === 'button');
  const audio = walk(tree).find(element => element.tag === 'audio');
  const click = () => audition.attrs.onClick({ target: audition, currentTarget: audition });
  return {
    context, tree, input, emotion, audition, audio, click, requests, notices, created, revoked,
    voice(value) { voiceId = value;voiceControl.attrs.onchange?.(); },
    disconnect() { tree.isConnected = false; for (const observer of observers) observer.callback([]); },
    closeModal() { context.modal.open = false;for(const action of modalListeners.get('close')||[])action(); },
  };
}

test('voice audition uses default text, the current unsaved voice ID, CSRF and browser-playable MP3', async () => {
  const f = fixture();
  assert.equal(f.input.value, '你在叫我吗？');
  assert.equal(f.audio.hidden, true);
  assert.equal(f.audio.attrs.controls, true);
  f.voice('  changed_voice  ');
  await f.click();
  assert.equal(f.requests.length, 1);
  const { path, options } = f.requests[0];
  assert.equal(path, '/api/voice/synthesize');
  assert.equal(options.method, 'POST');
  assert.equal(new Headers(options.headers).get('X-Studio-Token'), 'test-csrf');
  assert.equal(new Headers(options.headers).get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(options.body), { text: '你在叫我吗？', provider: 'fish', voiceId: 'changed_voice', format: 'mp3', download: true });
  assert.equal(f.audio.src, 'blob:preview-1');
  assert.equal(f.audio.hidden, false);
  assert.equal(f.audio.playCount, 1);
  assert.match(f.audio.attrs['aria-label'], /changed_voice.*你在叫我吗？/);
});

test('voice audition replays the same sample and regenerates when its text or voice ID changes', async () => {
  const f = fixture();
  await f.click();
  await f.click();
  assert.equal(f.requests.length, 1);
  assert.equal(f.audio.playCount, 2);
  f.input.value = '再叫我一次。';
  await f.click();
  assert.equal(f.requests.length, 2);
  assert.equal(JSON.parse(f.requests[1].options.body).text, '再叫我一次。');
  assert.ok(f.revoked.includes('blob:preview-1'));
  f.voice('another_voice');
  await f.click();
  assert.equal(f.requests.length, 3);
  assert.equal(JSON.parse(f.requests[2].options.body).voiceId, 'another_voice');
});

test('MiniMax audition accepts official voice IDs and includes its saved preset and provider', async () => {
  const f=fixture();
  f.voice({id:'minimax_voice',provider:'minimax',voiceId:'Chinese (Mandarin)_Lyrical_Voice'});
  await f.click();
  assert.equal(f.requests.length,1);
  assert.deepEqual(JSON.parse(f.requests[0].options.body),{text:'你在叫我吗？',provider:'minimax',voiceId:'Chinese (Mandarin)_Lyrical_Voice',voicePresetId:'minimax_voice',format:'mp3',download:true});
  assert.match(f.audio.attrs['aria-label'],/MiniMax/);
});

test('the same voice ID on another provider generates a separate audition', async () => {
  const f=fixture();
  await f.click();
  f.voice({provider:'minimax',voiceId:'voice_1234'});
  await f.click();
  assert.equal(f.requests.length,2);
  assert.equal(JSON.parse(f.requests[0].options.body).provider,'fish');
  assert.equal(JSON.parse(f.requests[1].options.body).provider,'minimax');
});

test('MiniMax emotion is a separate request parameter and each emotion has its own audition', async () => {
  const f=fixture();
  f.voice({provider:'minimax',voiceId:'minimax_voice'});
  assert.equal(f.emotion.disabled,false);
  assert.equal(f.emotion.value,'');
  f.input.value='我才不是特意等你。';
  f.emotion.value='angry';
  await f.click();await f.click();
  assert.equal(f.requests.length,1);
  assert.equal(f.audio.playCount,2);
  assert.equal(JSON.parse(f.requests[0].options.body).emotion,'angry');
  assert.equal(JSON.parse(f.requests[0].options.body).text,'我才不是特意等你。');
  f.emotion.value='happy';
  await f.click();
  assert.equal(f.requests.length,2);
  assert.equal(JSON.parse(f.requests[1].options.body).emotion,'happy');
  f.emotion.value='';
  await f.click();
  assert.equal(f.requests.length,3);
  assert.equal(Object.hasOwn(JSON.parse(f.requests[2].options.body),'emotion'),false);
});

test('switching from MiniMax to Fish Audio disables and omits emotion', async () => {
  const f=fixture();
  assert.equal(f.emotion.disabled,true);
  f.voice({provider:'minimax',voiceId:'shared_voice'});
  f.emotion.value='sad';await f.click();
  f.voice({provider:'fish',voiceId:'shared_voice'});
  assert.equal(f.emotion.disabled,true);
  assert.equal(f.emotion.value,'');
  f.emotion.value='angry';await f.click();
  assert.equal(f.requests.length,2);
  assert.equal(JSON.parse(f.requests[1].options.body).provider,'fish');
  assert.equal(Object.hasOwn(JSON.parse(f.requests[1].options.body),'emotion'),false);
});

test('emotion choices follow the backend model and reset unsupported selections', () => {
  const f=fixture();
  f.context.state.voiceProviders={minimax:{emotions:[{id:'calm',label:'中性'},{id:'whisper',label:'低语'}]}};
  f.voice({provider:'minimax',voiceId:'minimax_voice'});
  assert.deepEqual(f.emotion.children.map(item=>item.value),['','calm','whisper']);
  f.emotion.value='whisper';
  f.context.state.voiceProviders.minimax.emotions=[{id:'calm',label:'中性'}];
  f.emotion.attrs.onFocus();
  assert.deepEqual(f.emotion.children.map(item=>item.value),['','calm']);
  assert.equal(f.emotion.value,'');
});

test('MiniMax audition rejects empty, oversized and control-character voice IDs', async () => {
  for(const voiceId of ['', 'x'.repeat(257), 'Chinese\nVoice']){
    const f=fixture();f.voice({provider:'minimax',voiceId});await f.click();
    assert.equal(f.requests.length,0);
    assert.ok(f.notices.length);
  }
});

test('invalid audition IDs and empty or oversized text never call Fish Audio', async () => {
  for (const value of ['', 'short', 'bad voice ID', 'a'.repeat(65)]) {
    const f = fixture();
    f.voice(value);
    await f.click();
    assert.equal(f.requests.length, 0);
    assert.ok(f.notices.length);
    assert.equal(f.audition.disabled, false);
  }
  for (const text of ['', '   ', '字'.repeat(8001)]) {
    const f = fixture();
    f.input.value = text;
    await f.click();
    assert.equal(f.requests.length, 0);
    assert.ok(f.notices.length);
  }
});

test('an audition in progress ignores repeated clicks and releases the button after completion', async () => {
  const f = fixture();
  let finish;
  const response = f.context.response;
  f.context.response = new Promise(resolve => { finish = resolve; });
  const first = f.click();
  assert.equal(f.audition.disabled, true);
  await f.click();
  assert.equal(f.requests.length, 1);
  finish(response);
  await first;
  assert.equal(f.audition.disabled, false);
});

test('provider errors are visible and the next audition can retry', async () => {
  const f = fixture();
  const successful = f.context.response;
  f.context.response = { ok: false, status: 409, async json() { return { error: '未配置 Fish Audio API Key。' }; } };
  await f.click();
  assert.ok(f.notices.some(notice => /未配置 Fish Audio API Key/.test(notice.message)));
  assert.equal(f.audition.disabled, false);
  assert.equal(f.created.length, 0);
  f.context.response = successful;
  await f.click();
  assert.equal(f.requests.length, 2);
  assert.equal(f.audio.hidden, false);
});

test('blocked autoplay leaves controls available for manual playback', async () => {
  const f = fixture();
  f.context.playError = new Error('Autoplay denied');
  await f.click();
  assert.equal(f.audio.hidden, false);
  assert.equal(f.audio.src, 'blob:preview-1');
  assert.ok(f.notices.some(notice => /播放|试听/.test(notice.message)));
  assert.equal(f.audition.disabled, false);
});

test('playing an audition pauses other audition players', () => {
  const f = fixture();
  const other = f.context.node('audio');
  f.context.document.querySelectorAll = () => [f.audio, other];
  f.audio.attrs.onPlay();
  assert.equal(f.audio.pauseCount, 0);
  assert.equal(other.pauseCount, 1);
});

test('removing an audition or closing its containing modal releases its sample', async () => {
  for (const inModal of [false, true]) {
    const f = fixture();
    f.context.inModal = inModal;
    await f.click();
    const before = f.audio.pauseCount;
    if (inModal) f.closeModal(); else f.disconnect();
    assert.deepEqual(f.revoked, ['blob:preview-1']);
    assert.equal(f.audio.pauseCount, before + 1);
    f.disconnect();
    assert.deepEqual(f.revoked, ['blob:preview-1']);
  }
});

test('an audition response arriving after removal or modal close never starts playback', async () => {
  for (const inModal of [false, true]) {
    const f = fixture();
    f.context.inModal = inModal;
    let finish;
    const response = f.context.response;
    f.context.response = new Promise(resolve => { finish = resolve; });
    const request = f.click();
    if (inModal) f.closeModal(); else f.disconnect();
    finish(response);
    await request;
    assert.equal(f.created.length, 0);
    assert.equal(f.audio.playCount, 0);
  }
});

function localFixture(preview={status:'ready',url:'/api/voice/presets/local_one/preview?v=one'}){
  const f=fixture(),c=f.context,control=c.node('select');
  let preset={id:'local_one',name:'本地音色',provider:'minimax',voiceId:'local_voice',preview};
  const tree=c.renderLocalVoicePreview(()=>preset,control),audio=walk(tree).find(item=>item.tag==='audio'),play=walk(tree).find(item=>item.tag==='button');
  c.document.querySelectorAll=()=>[audio,f.audio];
  return {...f,localTree:tree,localAudio:audio,localButton:play,localClick:()=>play.attrs.onClick(),
    choose(next){preset=next;control.attrs.onchange?.();},
    removeLocal(){tree.isConnected=false;f.disconnect();},
  };
}

test('a local sample only plays after its button is clicked and never calls synthesis', async()=>{
  const f=localFixture();
  assert.equal(f.localAudio.src,'');assert.equal(f.localAudio.playCount,0);
  assert.equal(f.localButton.disabled,false);
  assert.match(f.localButton.attrs.title,/固定样音.*不扣云端额度/);
  f.choose({id:'local_two',name:'第二音色',preview:{status:'ready',url:'/api/voice/presets/local_two/preview'}});
  assert.equal(f.localAudio.playCount,0);assert.equal(f.requests.length,0);
  await f.localClick();
  assert.equal(f.localAudio.src,'/api/voice/presets/local_two/preview');
  assert.equal(f.localAudio.playCount,1);assert.equal(f.localButton.attrs['aria-pressed'],'true');
  await f.localClick();
  assert.equal(f.localAudio.paused,true);assert.equal(f.localButton.attrs['aria-pressed'],'false');
  f.input.value='改变云端台词';f.emotion.value='angry';
  await f.localClick();
  assert.equal(f.localAudio.src,'/api/voice/presets/local_two/preview');
  assert.equal(f.requests.length,0);
});

test('changing the selected preset stops its sample and waits for another local play click', async()=>{
  const f=localFixture();await f.localClick();
  const before=f.localAudio.pauseCount;
  f.choose({id:'next_voice',preview:{status:'ready',url:'/api/voice/presets/next_voice/preview'}});
  assert.equal(f.localAudio.paused,true);assert.equal(f.localAudio.src,'');
  assert.ok(f.localAudio.pauseCount>before);assert.equal(f.localAudio.playCount,1);
  await f.localClick();
  assert.equal(f.localAudio.src,'/api/voice/presets/next_voice/preview');
  assert.equal(f.requests.length,0);
});

test('missing or failed local samples are disabled and never generate on selection or play', async()=>{
  for(const preview of [undefined,{status:'missing'},{status:'generating'},{status:'failed',error:'鉴权失败'},{status:'submission_unknown',error:'请核对结果'}]){
    const f=localFixture(preview===undefined?null:preview);
    assert.equal(f.localButton.disabled,true);
    await f.localClick();
    assert.equal(f.localAudio.playCount,0);assert.equal(f.requests.length,0);
  }
});

test('closing or removing a local player stops audio and releases its source', async()=>{
  for(const inModal of [false,true]){
    const f=localFixture();f.context.inModal=inModal;await f.localClick();
    if(inModal)f.closeModal();else f.removeLocal();
    assert.equal(f.localAudio.src,'');assert.equal(f.localAudio.paused,true);
    await f.localClick();assert.equal(f.localAudio.playCount,1);
    assert.equal(f.requests.length,0);
  }
});

test('local and cloud samples pause each other', async()=>{
  const f=localFixture();
  await f.localClick();assert.equal(f.localAudio.paused,false);
  await f.click();assert.equal(f.localAudio.paused,true);assert.equal(f.audio.paused,false);
  await f.localClick();assert.equal(f.localAudio.paused,false);assert.equal(f.audio.paused,true);
  assert.equal(f.requests.length,1);
});

function settingsFixture(presets = [
  { id:'one',name:'音色一',voiceId:'voice_one' },
  { id:'two',name:'音色二',voiceId:'voice_two',note:'旁白' },
]) {
  const f=fixture(), c=f.context;
  f.apiRequests=[];
  Object.assign(c, { videoConfig:{workflowId:'test-workflow'}, editorTab:'edit',
    concurrencyLimits:()=>({min:1,max:10}),videoConcurrency:()=>1,accountSummary:()=>'',
    json:JSON.stringify, row:(...children)=>c.node('div',{},children), badge:label=>c.node('span',{},label),
    openModal(title,body,className) { f.dialog={title,body,className}; },
    async api(path,options) {
      f.apiRequests.push({path,options});
      const providers={fish:{configured:true},minimax:{configured:false},doubao:{configured:false}};
      if(path==='/api/voice/presets'){
        if(c.createError)throw c.createError;
        if(c.createResponse!==undefined)return c.createResponse;
        const preset={id:'created_voice',...options.body,preview:{status:'ready',url:'/api/voice/presets/created_voice/preview'}};
        return {providers,preset,createdPresetId:preset.id,voicePresets:[...c.state.voicePresets,preset]};
      }
      if(options?.method==='DELETE')return {providers,voicePresets:c.state.voicePresets.filter(preset=>path!==`/api/voice/presets/${encodeURIComponent(preset.id)}`)};
      return {voicePresets:options?.body.voicePresets||c.state.voicePresets,providers};
    },
  });
  Object.assign(c.state,{capabilities:{},settings:{},voicePresets:presets});
  runInNewContext(app.slice(app.indexOf('function showSettings('),app.indexOf('async function importFile(')),c);
  c.showSettings();
  f.find=label=>walk(f.dialog.body).find(element=>element.attrs['aria-label']===label);
  f.openAdd=()=>{
    const toggle=walk(f.dialog.body).find(item=>item.attrs['aria-controls']==='voice-library-add-form');
    toggle.attrs.onClick();
    return walk(f.dialog.body).find(item=>item.attrs.id==='voice-library-add-form');
  };
  return f;
}

test('settings share one audition field and only send the selected voice ID after a click', async () => {
  const f=settingsFixture(), nodes=walk(f.dialog.body);
  assert.equal(nodes.filter(element=>element.attrs['aria-label']==='试听文本').length,1);
  assert.equal(nodes.filter(element=>element.attrs['aria-label']==='音色试听播放器').length,1);
  assert.equal(nodes.filter(element=>element.attrs.class==='voice-lib-row').length,2);
  const select=f.find('选择试听音色 ID'), audition=nodes.find(element=>element.tag==='button'&&element.children.includes('云端试听'));
  await audition.attrs.onClick();
  assert.equal(f.requests.length,0);
  select.value='two';
  assert.equal(f.requests.length,0);
  await audition.attrs.onClick();
  assert.equal(f.requests.length,1);
  assert.equal(JSON.parse(f.requests[0].options.body).voiceId,'voice_two');
  assert.equal(JSON.parse(f.requests[0].options.body).voicePresetId,'two');
  select.value='one';
  assert.equal(f.requests.length,1);
  await audition.attrs.onClick();
  assert.equal(JSON.parse(f.requests[1].options.body).voiceId,'voice_one');
});

test('settings navigation preserves unsaved inputs and pauses a hidden audition', () => {
  const f=settingsFixture(), nodes=walk(f.dialog.body);
  const panels=nodes.filter(element=>element.attrs.class==='settings-panel');
  const navigation=nodes.find(element=>element.attrs.class==='settings-nav').children;
  const config=f.find('全局工作流配置'), text=f.find('试听文本');
  const audio=nodes.find(element=>element.attrs['aria-label']==='音色试听播放器');
  config.value='尚未保存的工作流';text.value='尚未发送的台词';
  assert.deepEqual(panels.map(panel=>panel.hidden),[false,true,true]);
  navigation[1].attrs.onClick();
  assert.deepEqual(panels.map(panel=>panel.hidden),[true,false,true]);
  navigation[2].attrs.onClick();
  assert.deepEqual(panels.map(panel=>panel.hidden),[true,true,false]);
  assert.equal(audio.pauseCount,1);
  assert.equal(config.value,'尚未保存的工作流');
  assert.equal(text.value,'尚未发送的台词');
  assert.equal(navigation[2].attrs['aria-pressed'],'true');
  assert.equal(f.requests.length,0);
});

test('an empty voice library has a visible placeholder and cannot send an audition', async () => {
  const f=settingsFixture([]), select=f.find('选择试听音色 ID');
  assert.ok(select.children.some(option=>option.children.includes('请先新增音色')));
  const audition=walk(f.dialog.body).find(element=>element.tag==='button'&&element.children.includes('云端试听'));
  await audition.attrs.onClick();
  assert.equal(f.requests.length,0);
});

test('voice library filters by provider and searches name, ID or note; deletion targets only one preset', async () => {
  const f=settingsFixture([
    {id:'fish_one',name:'Fish 旁白',voiceId:'fish_voice'},
    {id:'legacy_doubao',name:'广西男口音',voiceId:'zh_male_guangxiyuanzhou_moon_bigtts',provider:'doubao',resourceId:'seed-tts-1.0',note:'市集对白'},
  ]);
  const panel=walk(f.dialog.body).find(item=>item.attrs.class==='voice-settings');
  assert.match(panel.children[0].attrs.class,/voice-library-panel/);
  assert.equal(panel.children[2].tag,'details');
  const rows=()=>walk(panel).filter(item=>item.attrs.class==='voice-lib-row');
  const filter=walk(panel).find(item=>item.attrs.class==='voice-library-filter'&&item.children.includes('豆包语音'));
  const search=f.find('搜索音色');
  assert.equal(rows().length,2);
  filter.attrs.onClick();
  assert.equal(filter.attrs['aria-pressed'],'true');
  for(const value of ['广西','MOON_BIGTTS','对白']){
    search.value=value;search.attrs.onInput();
    assert.equal(rows().length,1);
  }
  search.value='Fish';search.attrs.onInput();
  assert.equal(rows().length,0);
  assert.ok(walk(panel).some(item=>item.attrs.class==='voice-library-empty'&&item.children.includes('未找到匹配的音色。')));
  assert.ok(walk(f.find('选择试听音色 ID')).some(item=>item.value==='fish_one'));
  search.value='';search.attrs.onInput();
  assert.ok(walk(rows()[0]).some(item=>item.children.includes('系统音色 1.0')));
  await f.find('删除音色 广西男口音').attrs.onClick();
  const request=f.apiRequests.at(-1);
  assert.equal(request.path,'/api/voice/presets/legacy_doubao');
  assert.equal(request.options.method,'DELETE');
  assert.equal(request.options.body,undefined);
  assert.equal(request.options.headers['X-Studio-Token'],'test-csrf');
  assert.deepEqual(f.context.state.voicePresets.map(item=>item.id),['fish_one']);
});

test('voice selectors group providers and keep distinct presets with the same voice ID', async () => {
  const f=settingsFixture([{id:'fish_one',name:'旧音色',voiceId:'shared_voice'},{id:'minimax_one',name:'新音色',voiceId:'shared_voice',provider:'minimax'}]);
  const select=f.find('选择试听音色 ID');
  assert.deepEqual(select.children.filter(item=>item.tag==='optgroup').map(item=>item.attrs.label),['Fish Audio','MiniMax']);
  select.value='minimax_one';select.attrs.onchange();
  const tag=walk(f.dialog.body).find(item=>item.attrs.class==='badge voice-provider minimax');
  assert.ok(tag);
  const audition=walk(f.dialog.body).find(item=>item.tag==='button'&&item.children.includes('云端试听'));
  await audition.attrs.onClick();
  assert.equal(JSON.parse(f.requests[0].options.body).provider,'minimax');
  assert.equal(JSON.parse(f.requests[0].options.body).voicePresetId,'minimax_one');
});

test('a missing character preset remains selected until the user chooses a replacement', () => {
  const f=fixture();
  const options=f.context.voicePresetOptions([{id:'different',name:'其他',voiceId:'other_voice'}],'missing_voice');
  const missing=options.find(item=>item.value==='missing_voice');
  assert.equal(missing.attrs.selected,true);
  assert.match(missing.children[0],/音色已缺失.*missing_voice/);
  assert.equal(options.find(item=>item.value==='').attrs.selected,false);
});

test('adding a MiniMax voice preserves its supplier and permits the same ID on Fish Audio', async () => {
  const f=settingsFixture([{id:'old_fish',name:'Fish 旧音色',voiceId:'shared_voice'}]);
  const form=f.openAdd();
  f.find('音色供应商').value='minimax';f.find('音色名称').value='MiniMax 新音色';f.find('音色 ID').value='shared_voice';
  await form.attrs.onSubmit({preventDefault(){}});
  const request=f.apiRequests.find(item=>item.path==='/api/voice/presets');
  assert.equal(request.options.body.provider,'minimax');
  assert.equal(request.options.body.voiceId,'shared_voice');
  assert.equal(f.context.state.voicePresets.length,2);
  assert.ok(walk(f.dialog.body).some(item=>item.tag==='h4'&&item.children.includes('MiniMax')));
  assert.equal(f.apiRequests.filter(item=>item.path==='/api/voice/presets').length,1);
  assert.equal(f.apiRequests.filter(item=>item.path==='/api/voice/settings').length,0);
  assert.equal(f.requests.length,0);
});

test('adding a voice disables repeated submissions while its one sample is being created', async()=>{
  const f=settingsFixture([]),c=f.context;
  const form=f.openAdd();
  f.find('音色名称').value='新音色';f.find('音色 ID').value='new_voice';
  const submit=walk(form).find(item=>item.tag==='button'&&item.attrs.type==='submit');
  let finish;c.createResponse=new Promise(resolve=>{finish=resolve;});
  const first=form.attrs.onSubmit({preventDefault(){}});
  assert.equal(submit.disabled,true);
  await form.attrs.onSubmit({preventDefault(){}});
  assert.equal(f.apiRequests.filter(item=>item.path==='/api/voice/presets').length,1);
  const preset={id:'created_voice',name:'新音色',voiceId:'new_voice',provider:'fish',preview:{status:'ready',url:'/api/voice/presets/created_voice/preview'}};
  finish({preset,createdPresetId:preset.id,voicePresets:[preset]});await first;
  assert.equal(submit.disabled,false);assert.equal(c.state.voicePresets.length,1);
  assert.equal(f.requests.length,0);
});

test('failed or unknown sample generation keeps the created preset and reports its saved state', async()=>{
  for(const status of ['failed','submission_unknown']){
    const f=settingsFixture([]),c=f.context;
    const form=f.openAdd();
    const preset={id:'created_voice',name:'已保存音色',voiceId:'new_voice',provider:'fish',preview:{status,error:'请核对供应商结果'}};
    c.createResponse={preset,createdPresetId:preset.id,voicePresets:[preset]};
    f.find('音色名称').value=preset.name;f.find('音色 ID').value=preset.voiceId;
    await form.attrs.onSubmit({preventDefault(){}});
    assert.equal(c.state.voicePresets.length,1);assert.equal(c.state.voicePresets[0].preview.status,status);
    assert.ok(f.notices.some(item=>/音色已保存/.test(item.message)&&/样音生成/.test(item.message)));
    assert.equal(f.apiRequests.filter(item=>item.path==='/api/voice/presets').length,1);
    assert.equal(f.requests.length,0);
    assert.ok(walk(f.dialog.body).some(item=>item.tag==='button'&&item.attrs.class?.includes('voice-local-play')&&item.disabled));
  }
});

test('the character add-voice dialog also creates the preset and sample in one request', async()=>{
  const f=settingsFixture([]),c=f.context;
  c.$=()=>null;c.modal.close=()=>{f.closed=true;};
  runInNewContext(app.slice(app.indexOf('function showAddVoice('),app.indexOf('function showSettings(')),c);
  c.showAddVoice();
  f.find('音色名称').value='角色新音色';f.find('音色 ID').value='character_voice';
  const form=walk(f.dialog.body).find(item=>item.tag==='form');
  await form.attrs.onSubmit({preventDefault(){}});
  assert.equal(f.apiRequests.filter(item=>item.path==='/api/voice/presets').length,1);
  assert.equal(c.state.voicePresets.length,1);assert.equal(f.closed,true);
  assert.equal(f.requests.length,0);
});

test('provider key forms send to the selected supplier and clear their password inputs', async () => {
  const f=settingsFixture();
  for(const [provider,label] of [['fish','Fish Audio'],['minimax','MiniMax'],['doubao','豆包语音']]){
    const input=f.find(`${label} API Key`);
    assert.equal(input.attrs.type,'password');
    input.value='test-only-key';
    const card=walk(f.dialog.body).find(item=>item.attrs.class==='settings-section voice-connection'&&walk(item).includes(input));
    await walk(card).find(item=>item.tag==='form').attrs.onSubmit({preventDefault(){}});
    assert.equal(input.value,'');
    assert.equal(f.apiRequests.at(-1).path,'/api/voice/settings');
    assert.equal(f.apiRequests.at(-1).options.body.provider,provider);
  }
});

test('Doubao is a peer provider in settings, groups and auditions; resource changes use separate samples', async () => {
  const f=settingsFixture([{id:'doubao_one',name:'豆包复刻',provider:'doubao',voiceId:'studio_test_voice',resourceId:'seed-icl-2.0'}]);
  assert.ok(f.find('豆包语音 API Key'));
  assert.deepEqual(f.find('选择试听音色 ID').children.filter(item=>item.tag==='optgroup').map(item=>item.attrs.label),['豆包语音']);
  f.find('选择试听音色 ID').value='doubao_one';
  f.find('试听文本').value='[生气]这里写台词';
  const audition=walk(f.dialog.body).find(item=>item.tag==='button'&&item.children.includes('云端试听'));
  await audition.attrs.onClick();
  const request=JSON.parse(f.requests[0].options.body);
  assert.equal(request.provider,'doubao');assert.equal(request.resourceId,'seed-icl-2.0');
  assert.equal(request.text,'[生气]这里写台词');
  assert.equal(request.interpretEmotionTag,true);
  assert.equal(Object.hasOwn(request,'emotion'),false);
  const form=f.openAdd();
  const provider=f.find('音色供应商');provider.value='doubao';provider.attrs.onchange();
  const resource=f.find('豆包音色类型');
  assert.equal(walk(f.dialog.body).find(item=>item.tag==='label'&&item.children.includes(resource)).hidden,false);
  resource.value='seed-tts-2.0';f.find('音色名称').value='豆包系统';f.find('音色 ID').value='zh_female_test_bigtts';
  await form.attrs.onSubmit({preventDefault(){}});
  const created=f.apiRequests.find(item=>item.path==='/api/voice/presets').options.body;
  assert.equal(created.provider,'doubao');assert.equal(created.resourceId,'seed-tts-2.0');
  const cloud=fixture();cloud.voice({provider:'doubao',voiceId:'studio_test_voice',resourceId:'seed-icl-2.0'});await cloud.click();
  cloud.voice({provider:'doubao',voiceId:'studio_test_voice',resourceId:'seed-tts-2.0'});await cloud.click();
  assert.equal(cloud.requests.length,2);assert.equal(cloud.emotion.disabled,true);
});

test('manual Doubao add requires a resource and preserves the chosen 1.0 type on failure', async () => {
  const f=settingsFixture([]),form=f.openAdd(), submit=()=>form.attrs.onSubmit({preventDefault(){}});
  const provider=f.find('音色供应商'),resource=f.find('豆包音色类型'),name=f.find('音色名称'),id=f.find('音色 ID');
  provider.value='doubao';provider.attrs.onchange();
  name.value='广西男口音';id.value='zh_male_guangxiyuanzhou_moon_bigtts';
  assert.equal(form.hidden,false);
  assert.equal(resource.value,'');
  await submit();
  assert.equal(f.apiRequests.filter(item=>item.path==='/api/voice/presets').length,0);
  assert.match(f.notices.at(-1).message,/类型/);
  assert.ok(resource.children.some(item=>item.value==='seed-tts-1.0'&&item.children.includes('系统音色 1.0')));
  resource.value='seed-tts-1.0';
  f.context.createError=Object.assign(new Error('检查输入后重试。'),{status:409});
  await submit();
  assert.equal(form.hidden,false);
  assert.equal(id.value,'zh_male_guangxiyuanzhou_moon_bigtts');
  assert.equal(resource.value,'seed-tts-1.0');
  f.context.createError=null;
  await submit();
  const saved=f.context.state.voicePresets[0];
  assert.equal(saved.voiceId,'zh_male_guangxiyuanzhou_moon_bigtts');
  assert.equal(saved.resourceId,'seed-tts-1.0');
  assert.equal(resource.value,'');
  assert.equal(form.hidden,true);
});

test('character add-voice audition blocks a missing Doubao type and uses the explicitly selected 1.0 type', async () => {
  const f=settingsFixture([]),c=f.context;
  c.$=()=>null;c.modal.close=()=>{f.closed=true;};
  runInNewContext(app.slice(app.indexOf('function showAddVoice('),app.indexOf('function showSettings(')),c);
  c.showAddVoice();
  const provider=f.find('音色供应商');provider.value='doubao';provider.attrs.onchange();
  f.find('音色名称').value='广西男口音';f.find('音色 ID').value='zh_male_guangxiyuanzhou_moon_bigtts';
  const audition=walk(f.dialog.body).find(item=>item.tag==='button'&&item.children.includes('云端试听'));
  await audition.attrs.onClick();
  assert.equal(f.requests.length,0);
  const resource=f.find('豆包音色类型');resource.value='seed-tts-1.0';
  await audition.attrs.onClick();
  assert.equal(JSON.parse(f.requests[0].options.body).resourceId,'seed-tts-1.0');
  await walk(f.dialog.body).find(item=>item.tag==='form').attrs.onSubmit({preventDefault(){}});
  assert.equal(c.state.voicePresets[0].resourceId,'seed-tts-1.0');
  assert.equal(f.closed,true);
});
