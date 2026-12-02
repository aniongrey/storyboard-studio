import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { storyboardShots, storyboardSource, storyboardFinalPrompt, composeStoryboardPrompt, storyboardSummary } from '../public/storyboard.mjs';
import { activeAssets, referenceGroups, automaticReferences, videoPromptBlocks, assembleVideoPrompt } from '../public/video-editor.mjs';

const app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('function renderStoryboardEdit('),app.indexOf('async function reorderShot('))+
  app.slice(app.indexOf('function getDraft('),app.indexOf('function showCreateStoryboard('))+
  app.slice(app.indexOf('function storyboardGenerationKey('),app.indexOf('function renderStoryboardGeneration('))+
  app.slice(app.indexOf('function refreshVideoPrompt('),app.indexOf('function rebuildVideoBlocks('));
const plain=value=>JSON.parse(JSON.stringify(value));
const walk=tree=>tree&&typeof tree==='object'?[tree,...tree.children.flatMap(walk)]:[];
const content=tree=>typeof tree==='object'&&tree?tree.children.map(content).join(''):String(tree??'');
const settle=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};

function fixture(kind='location'){
  let context;
  const match=(element,selector)=>selector.startsWith('#')?element.attrs.id===selector.slice(1):selector.startsWith('.')?String(element.attrs.class||'').split(' ').includes(selector.slice(1)):selector.startsWith('[')?(()=>{const [,key,value]=/^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector)||[];return key&&(value===undefined?Object.hasOwn(element.attrs,key):element.attrs[key]===value);})():element.tag===selector;
  const node=(tag,attrs={},...children)=>{
    const element={tag,attrs,children:[],parentNode:null,value:attrs.value??'',disabled:!!attrs.disabled,open:!!attrs.open,scrollTop:0,scrollLeft:0,selectionStart:0,selectionEnd:0,
      get textContent(){return content(this);},set textContent(value){this.replaceChildren(value);},
      append(...items){for(const item of items.flat(Infinity).filter(item=>item!=null&&item!==false)){this.children.push(item);if(typeof item==='object')item.parentNode=this;}},
      replaceChildren(...items){for(const item of this.children)if(typeof item==='object')item.parentNode=null;this.children=[];this.append(...items);},
      replaceWith(next){const index=this.parentNode?.children.indexOf(this);if(index>=0){this.parentNode.children[index]=next;next.parentNode=this.parentNode;this.parentNode=null;}},
      querySelectorAll(selector){const choices=selector.split(',');return walk(this).filter(item=>item!==this&&choices.some(part=>match(item,part)));},
      querySelector(selector){return this.querySelectorAll(selector)[0]||null;},
      closest(selector){for(let item=this;item;item=item.parentNode)if(match(item,selector))return item;return null;},
      contains(item){return walk(this).includes(item);},getAttribute(key){return this.attrs[key]??null;},setAttribute(key,value){this.attrs[key]=String(value);},
      focus(){context.document.activeElement=this;},setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;},
      get classList(){return {toggle:(name,enabled)=>{
        const names=new Set(String(attrs.class||'').split(' ').filter(Boolean));
        if(enabled)names.add(name);else names.delete(name);
        attrs.class=[...names].join(' ');
      }};},
    };element.append(...children);return element;
  };
  const shot={id:'shot',type:'shot',name:'开场',code:'01-A',currentVersion:'shot-v1',versions:[{id:'shot-v1'}],media:[],data:{episodeNumber:1,duration:5,shotSize:'中景',action:'原动作',dialogue:'甲：你好。',characterIds:[],locationIds:[],propIds:[]}};
  const board={id:'board',type:'storyboard',name:'本组',code:'SB-1',currentVersion:'board-v1',versions:[{id:'board-v1'}],media:[],data:{shotIds:[shot.id],imageRequirements:'',videoRequirements:'',finalPrompt:'原最终稿'}};
  const asset={id:'asset',type:'location',name:'原地点',code:'L-1',currentVersion:'asset-v1',versions:[{id:'asset-v1'}],media:[{id:'media',baseVersion:'asset-v1',kind:'image',stale:false}],data:{description:'原描述',visualPrompt:'原提示',seedPrompt:'',notes:''}};
  const server={id:'project',title:'测试作品',episodes:[1,2],assets:[asset],shots:[shot],storyboards:[board],storyScenes:[],summaryDuration:5};
  const project=plain(server),entity=kind==='storyboard'?project.storyboards[0]:kind==='shot'?project.shots[0]:project.assets[0];
  const root=node('main'),list=node('div',{id:'entity-list'}),listArea=node('section',{class:'workspace-list'},list),editor=node('section',{id:'editor'},[]);root.append(listArea,editor);
  const requests=[],notices=[];let revision=1;
  context={node,structuredClone,json:JSON.stringify,text:value=>value==null?'':typeof value==='string'?value:JSON.stringify(value),
    button:(label,onClick,className,attrs)=>node('button',{onClick,class:className,...attrs},label),badge:label=>node('span',{class:'badge'},label),row:(...items)=>node('div',{class:'row'},items),typeNames:{location:'地点',shot:'镜头',storyboard:'故事板'},
    state:{project,projects:[{id:project.id,title:project.title}],promptPreferences:{}},drafts:new Map(),draft:null,dirty:false,busy:false,editorTab:kind==='storyboard'?'video':'edit',generationKind:'video',selectedId:entity.id,
    videoConfig:{mode:'reference',duration:'9',referenceBindings:[{nodeId:'141',fieldName:'image',mediaId:'manual-image'}]},referenceIds:new Set(['manual-image']),videoEditorKey:null,finalPrompt:'',promptLoadedKey:'old',promptEdited:false,promptLoading:false,preview:null,previewEpoch:0,operationId:null,
    view:kind==='location'?'location':'shot',shotView:kind==='storyboard'?'boards':'list',currentEpisode:1,
    document:{activeElement:null,querySelectorAll:selector=>root.querySelectorAll(selector)},$: (selector,base=root)=>base?.querySelector(selector),
    currentVersion:item=>typeof item.currentVersion==='object'?item.currentVersion.id:item.currentVersion,adoptedId:()=>null,episodeLabel:number=>`第${number}集`,
    selected:()=>[...(context.state.project.assets||[]),...(context.state.project.shots||[]),...(context.state.project.storyboards||[])].find(item=>item.id===context.selectedId),
    activeAssets,storyboardShots,storyboardSource,storyboardFinalPrompt,composeStoryboardPrompt,storyboardSummary,automaticReferences:()=>[],
    markDirty(){context.dirty=true;if(context.draft)context.drafts.set(context.draft.id,context.draft);context.invalidatePreview();const label=context.$('#dirty-label');if(label)label.textContent='有未保存的修改';const save=context.$('#save-entity');if(save)save.disabled=false;},
    invalidatePreview(){context.preview=null;context.previewEpoch++;context.operationId=null;},syncGenerationActions(){},syncVideoSummary(){},
    renderApp(){throw new Error('Saving must not rebuild the app');},renderEntityList(target){context.listRenders=(context.listRenders||0)+1;target.replaceChildren(...context.state.project.assets.map(item=>node('button',{'data-entity-id':item.id},item.name)));listArea.scrollTop=0;},
    renderGeneration(body,item){context.finalPrompt=storyboardFinalPrompt(context.state.project,item,context.videoConfig);body.append(context.renderStoryboardFinalPrompt(item));},
    notify(message,error){notices.push({message,error});},
    async perform(action){if(context.busy)return;context.busy=true;try{return await action();}catch(error){context.notify(error.message,true);return null;}finally{context.busy=false;}},
    async api(path,options={}){
      requests.push({path,...plain(options)});
      if(options.method==='PATCH'){
        if(context.beforePatch)await context.beforePatch();
        if(context.patchError)throw context.patchError;
        const target=[...server.assets,...server.shots,...server.storyboards].find(item=>item.id===path.split('/').at(-1));
        if(options.body.baseVersion!==target.currentVersion)throw Object.assign(new Error('版本冲突'),{status:409});
        target.data={...target.data,...plain(options.body.data)};target.name=options.body.name.trim();target.code=options.body.code;target.currentVersion=`saved-${++revision}`;target.versions.push({id:target.currentVersion});
        return {entity:plain(target)};
      }
      if(context.beforeRead)await context.beforeRead();
      if(context.readError)throw context.readError;
      const fresh=plain(server);for(const item of fresh.assets)for(const media of item.media)media.stale=media.baseVersion!==item.currentVersion;
      return {project:fresh,projects:[{id:server.id,title:server.title}]};
    },
    showCreateStoryboard(){},switchEditorTab(){},formatStoryboardFinalPrompt:()=>'',
  };
  runInNewContext(source,context);context.renderEntityList(list);context.renderEditor(editor);
  if(kind==='storyboard')context.videoEditorKey=context.storyboardGenerationKey(entity);
  return {context,root,editor,list,listArea,server,entity,requests,notices,node,
    body:()=>editor.querySelector('.editor-body'),
    field(label){const wrapper=walk(editor).find(item=>item.tag==='label'&&item.children[0]===label);return wrapper&&walk(wrapper).find(item=>['input','textarea'].includes(item.tag));},
    input(control,value){control.value=value;control.attrs.onInput({target:control});},
  };
}

test('saving keeps the form, focus, details, audio and scroll while advancing the same draft for repeated saves',async()=>{
  const f=fixture(),c=f.context,body=f.body(),description=f.field('设定描述'),local=c.draft;
  const details=f.node('details',{open:true}),audio=f.node('audio');audio.paused=false;body.append(details,audio);
  body.scrollTop=184;body.scrollLeft=7;f.listArea.scrollTop=231;description.focus();description.setSelectionRange(3,3);
  f.input(description,'第一次编辑');assert.equal(await c.saveEntity(),true);
  assert.equal(f.body(),body);assert.equal(c.draft,local);assert.equal(c.document.activeElement,description);assert.equal(description.selectionStart,3);
  assert.equal(details.open,true);assert.equal(audio.paused,false);assert.equal(body.scrollTop,184);assert.equal(body.scrollLeft,7);assert.equal(f.listArea.scrollTop,231);
  assert.equal(c.dirty,false);assert.equal(c.drafts.has(f.entity.id),false);assert.equal(local.baseVersion,'saved-2');
  assert.match(content(f.editor.querySelector('[data-editor-tab="versions"]')),/版本 2/);assert.equal(f.entity.media[0].stale,true);
  f.input(description,'第二次编辑');assert.equal(await c.saveEntity(),true);
  assert.equal(f.requests.filter(item=>item.method==='PATCH')[1].body.baseVersion,'saved-2');assert.equal(f.server.assets[0].data.description,'第二次编辑');
});

test('adopting a candidate image updates the badges and thumbnail without remounting the media tab',async()=>{
  const f=fixture(),c=f.context;
  f.entity.media.push({id:'new-image',kind:'image'},{id:'voice',kind:'audio'});
  f.entity.adoptedMediaIds={image:'media',audio:'voice'};
  f.entity.adoptedMediaId='media';
  const mediaUrl=(media,thumbnail)=>`/${media.id}${thumbnail?'?thumbnail=1':''}`;
  Object.assign(c,{
    editorTab:'media',mediaUrl,mediaCaption:()=>null,date:()=>'',
    badge:(label,tone='')=>f.node('span',{class:`badge ${tone}`},label),
    mediaElement:(_,media)=>f.node(media.kind==='audio'?'audio':'img',{src:mediaUrl(media)}),
    async api(path,options){
      f.requests.push({path,...plain(options)});
      return {entity:{...plain(f.entity),adoptedMediaId:'new-image',adoptedMediaIds:{image:'new-image',audio:'voice'}}};
    },
  });
  runInNewContext(app.slice(app.indexOf('function entities('),app.indexOf('function currentVersion('))+
    app.slice(app.indexOf('async function reorderShot('),app.indexOf('async function uploadMedia(')),c);
  c.renderEditor(f.editor);
  const thumbnail=f.node('img',{src:mediaUrl(f.entity.media[0],true)});
  const assetStatus=f.node('span',{class:'asset-status'},'已采用');
  const asset=f.node('button',{class:'asset-card','data-entity-id':f.entity.id},f.node('div',{class:'asset-visual'},thumbnail,assetStatus));
  f.list.replaceChildren(asset);

  const body=f.body(),rows=body.querySelectorAll('[data-media-adoption]');
  const controls=id=>rows.find(row=>row.getAttribute('data-media-adoption')===id);
  const candidate=controls('new-image'),old=controls('media'),voice=controls('voice');
  const button=candidate.querySelector('button'),details=body.querySelector('details'),audio=body.querySelector('audio');
  body.scrollTop=184;f.listArea.scrollTop=231;details.open=true;audio.paused=false;
  await button.attrs.onClick({currentTarget:button});

  assert.deepEqual(f.requests,[{path:'/api/adopt',method:'POST',body:{projectId:'project',entityId:f.entity.id,mediaId:'new-image'}}]);
  assert.equal(f.body(),body);assert.equal(f.list.children[0],asset);
  assert.equal(body.querySelector('details'),details);assert.equal(details.open,true);
  assert.equal(body.querySelector('audio'),audio);assert.equal(audio.paused,false);
  assert.equal(body.scrollTop,184);assert.equal(f.listArea.scrollTop,231);
  assert.equal(candidate.querySelector('button'),button);assert.equal(button.disabled,true);
  assert.equal(content(candidate.querySelector('.badge')),'已采用');
  assert.equal(content(button),'正在使用');
  assert.equal(content(old.querySelector('.badge')),'候选');assert.equal(old.querySelector('button').disabled,false);
  assert.equal(content(voice.querySelector('.badge')),'已采用');
  assert.equal(f.entity.adoptedMediaIds.image,'new-image');assert.equal(f.entity.adoptedMediaIds.audio,'voice');
  assert.equal(asset.querySelector('img'),thumbnail);
  assert.equal(thumbnail.getAttribute('src'),mediaUrl(f.entity.media[1],true));
});

test('edits typed during an asynchronous save remain unsaved and the request snapshot is unchanged',async()=>{
  const f=fixture(),c=f.context,input=f.field('设定描述');let release;c.beforePatch=()=>new Promise(resolve=>{release=resolve;});
  f.input(input,'提交的文字');const pending=c.saveEntity();await settle();
  f.input(input,'等待期间继续输入');assert.equal(f.requests[0].body.data.description,'提交的文字');release();
  assert.equal(await pending,false);assert.equal(input.value,'等待期间继续输入');assert.equal(c.draft.data.description,'等待期间继续输入');assert.equal(c.draft.baseVersion,'saved-2');
  assert.equal(c.dirty,true);assert.equal(c.drafts.get(f.entity.id),c.draft);assert.equal(c.$('#save-entity').disabled,false);assert.match(c.$('#dirty-label').textContent,/未保存/);
  c.beforePatch=null;assert.equal(await c.saveEntity(),true);assert.equal(f.requests.filter(item=>item.method==='PATCH')[1].body.baseVersion,'saved-2');
});

test('failed and conflicting saves retain the original draft and do not pretend a global busy action succeeded',async()=>{
  for(const status of [500,409]){
    const f=fixture(),c=f.context,local=c.draft;f.input(f.field('设定描述'),'保留草稿');c.patchError=Object.assign(new Error('保存失败'),{status});
    assert.equal(await c.saveEntity(),false);assert.equal(c.draft,local);assert.equal(local.baseVersion,'asset-v1');assert.equal(local.data.description,'保留草稿');assert.equal(c.dirty,true);assert.equal(c.drafts.get(f.entity.id),local);
  }
  const f=fixture();f.context.busy=true;assert.equal(await f.context.saveEntity(),false);assert.equal(f.requests.length,0);
});

test('a save response cannot switch back to an old selection or replace a newly selected project',async()=>{
  for(const anotherProject of [false,true]){
    const f=fixture(),c=f.context;let release;c.beforePatch=()=>new Promise(resolve=>{release=resolve;});
    f.input(f.field('设定描述'),'保存旧条目');const pending=c.saveEntity();await settle();
    const other={id:'other',type:'location',name:'另一条目',data:{description:'另一份草稿'},currentVersion:'other-v1',versions:[],media:[]};
    if(anotherProject)c.state.project={id:'another-project',assets:[other],shots:[],storyboards:[]};else{c.state.project.assets.push(other);f.server.assets.push(plain(other));}
    c.selectedId=other.id;c.draft={id:other.id,name:other.name,code:'',data:plain(other.data),baseVersion:other.currentVersion};c.drafts.set(other.id,c.draft);c.dirty=true;c.finalPrompt='另一页的手工提示词';
    const activeDraft=c.draft;release();assert.equal(await pending,false);
    assert.equal(c.selectedId,other.id);assert.equal(c.draft,activeDraft);assert.equal(c.dirty,true);assert.equal(c.finalPrompt,'另一页的手工提示词');assert.equal(c.state.project.id,anotherProject?'another-project':'project');
  }
});

test('a failed background state read still acknowledges the saved PATCH version',async()=>{
  const f=fixture(),c=f.context;f.input(f.field('设定描述'),'已提交');c.readError=new Error('读取超时');
  assert.equal(await c.saveEntity(),true);assert.equal(c.draft.baseVersion,'saved-2');assert.equal(f.entity.data.description,'已提交');assert.equal(c.dirty,false);assert.match(f.notices.at(-1).message,/已保存.*暂未刷新/);
});

test('a later state read cannot advance the draft beyond its own saved version',async()=>{
  const f=fixture(),c=f.context;f.input(f.field('设定描述'),'我的版本');c.beforeRead=()=>{f.server.assets[0].currentVersion='another-session-version';f.server.assets[0].data.description='另一个会话的版本';};
  assert.equal(await c.saveEntity(),false);assert.equal(c.draft.baseVersion,'saved-2');assert.equal(f.entity.currentVersion,'another-session-version');assert.equal(c.draft.data.description,'我的版本');assert.equal(c.dirty,true);
});

test('storyboard prompt saving preserves manual references, parameters and textarea, including a tab change while waiting',async()=>{
  for(const switchTab of [false,true]){
    const f=fixture('storyboard'),c=f.context,input=f.field('最终提示词全文（实际发送）'),body=f.body(),refs=c.referenceIds,config=c.videoConfig;
    f.input(input,'新的最终提示词');let release;c.beforePatch=()=>new Promise(resolve=>{release=resolve;});const pending=c.saveEntity();await settle();
    if(switchTab)c.editorTab='edit';release();assert.equal(await pending,true);
    assert.equal(f.body(),body);assert.equal(c.referenceIds,refs);assert.equal(c.videoConfig,config);assert.equal(input.value,'新的最终提示词');assert.equal(c.videoEditorKey,c.storyboardGenerationKey(c.selected()));
    c.applyDurationDefault=()=>{throw new Error('Manual configuration must not reset');};c.autoBindReferences=()=>{throw new Error('Manual references must not reset');};c.initializeStoryboardGeneration(c.selected());
    assert.equal(c.referenceIds,refs);assert.equal(c.videoConfig,config);
  }
});

test('inline storyboard member saves update the captured local version without replacing the group form',async()=>{
  const f=fixture('storyboard'),c=f.context;c.editorTab='edit';c.renderEditor(f.editor);
  const body=f.body(),form=walk(body).find(item=>item.attrs.class==='storyboard-shot-editor');
  const field=walk(form).find(item=>item.tag==='label'&&item.children[0]==='画面与动作');const input=walk(field).find(item=>item.tag==='textarea');
  f.input(input,'成员镜头修改');await form.attrs.onSubmit({preventDefault(){}});assert.equal(f.body(),body);assert.equal(c.drafts.has('shot'),false);
  f.input(input,'成员镜头再次修改');await form.attrs.onSubmit({preventDefault(){}});
  assert.equal(f.requests.filter(item=>item.method==='PATCH')[1].body.baseVersion,'saved-2');assert.equal(f.server.shots[0].data.action,'成员镜头再次修改');assert.equal(f.body(),body);
});

test('saving a shot from its video tab refreshes changed role references and source blocks while retaining manual text and controls',async()=>{
  const f=fixture('shot'),c=f.context;
  const characters=['old','new'].map(id=>({id,type:'character',name:id==='old'?'旧角色':'新角色',data:{},media:[{id:id+'-image',kind:'image'}],adoptedMediaIds:{image:id+'-image'}}));
  for(const project of [c.state.project,f.server]){project.assets.push(...plain(characters));project.shots[0].data.characterIds=['old'];project.shots[0].media=[{id:'frame',kind:'image'}];}
  c.draft.data.characterIds=['new'];f.input(f.field('画面与动作'),'保存后的新动作');
  Object.assign(c,{referenceGroups,automaticReferences,videoPromptBlocks,assembleVideoPrompt,isFrameMode:()=>false,mediaFilename:media=>media.id,mediaUrl:media=>media.id,referenceTag:()=>'',
    referenceIds:new Set(['frame','old-image']),videoBlocks:[],videoBlockEdits:new Map([['shot',{camera:'手工运镜稿'}]]),
    renderBindings(){c.boundReferences=[...c.referenceIds];},syncVideoConfigText(){},syncReferenceLabels(){},
    renderGeneration(body,shot){body.append(c.renderReferenceControls(shot),f.node('div',{id:'reference-bindings'}),c.renderVideoBlocks(),f.node('pre',{id:'assembled-video-prompt'}));},
  });
  c.state.promptPreferences={detailed_description:true,camera:true};
  c.videoBlocks=videoPromptBlocks(c.state.project,c.selected(),[],c.videoConfig).map(block=>({...block,text:block.id==='camera'?'手工运镜稿':block.text}));
  runInNewContext(app.slice(app.indexOf('function allReferenceMedia('),app.indexOf('function switchEditorTab('))+
    app.slice(app.indexOf('function orderedVideoReferences('),app.indexOf('function referenceTag('))+
    app.slice(app.indexOf('function renderReferenceControls('),app.indexOf('function renderGeneration('))+
    app.slice(app.indexOf('function rebuildVideoBlocks('),app.indexOf('function renderVideoParameters(')),c);
  c.editorTab='video';c.renderEditor(f.editor);const body=f.body(),config=c.videoConfig,details=body.querySelector('details');details.open=true;
  const camera=body.querySelectorAll('textarea').find(item=>item.attrs['aria-label']==='运镜编辑');camera.focus();camera.setSelectionRange(2,4);
  await c.saveEntity();
  assert.equal(f.body(),body);assert.equal(c.videoConfig,config);assert.deepEqual([...c.referenceIds],['frame']);
  const refs=c.$('#video-reference-controls');assert.match(content(refs),/新角色/);assert.doesNotMatch(content(refs),/旧角色/);
  assert.equal(c.videoBlocks.find(block=>block.id==='camera').text,'手工运镜稿');assert.match(c.finalPrompt,/保存后的新动作/);assert.match(c.finalPrompt,/手工运镜稿/);
  assert.equal(body.querySelector('details').open,true);assert.equal(c.document.activeElement.getAttribute('aria-label'),'运镜编辑');assert.equal(c.document.activeElement.selectionStart,2);
});
