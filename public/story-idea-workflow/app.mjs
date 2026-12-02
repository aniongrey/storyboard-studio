import { AXES, EMOTIONS, DIMENSIONS, STATUS, createSession, pendingStage, requestId, transition, buildPrompt, emotionPoint, exportMarkdown } from './workflow.mjs';

const key = 'story-idea-workflow:v1', root = document.querySelector('#app');
let state = null, selectedScene = null, selectedCharacter = null;
function notice(message, error = false) { const box = document.querySelector('#notice'); box.textContent = message; box.dataset.error = String(error); }
function act(fn) { return async (...args) => { try { await fn(...args); } catch (error) { notice(error.message, true); } }; }
function el(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) element.addEventListener(k.slice(2).toLowerCase(), act(v));
    else if (k === 'text') element.textContent = v;
    else if (['value', 'checked', 'disabled'].includes(k)) element[k] = v;
    else element.setAttribute(k, String(v));
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) element.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return element;
}
const button = (label, handler, cls = '', attrs = {}) => el('button', { type: 'button', class: cls, onClick: handler, ...attrs }, label);
const panel = (...children) => el('section', { class: 'panel panel-pad stack' }, ...children);
const field = (label, input, cls = '') => el('label', { class: `field ${cls}` }, label, input);
const pretty = data => JSON.stringify(data, null, 2);
const details = (label, data) => el('details', {}, el('summary', {}, label), el('pre', {}, typeof data === 'string' ? data : pretty(data)));
function save(next) {
  localStorage.setItem(key, pretty(next));
  state = next; render(); notice('已保存本入口草稿');
}
function send(event) { save(transition(state, { ...event, actor: 'user' })); }
function download(name, content, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type })), a = el('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function start(brief) {
  const next = createSession(brief);
  if (state) { const snapshot = structuredClone(state); delete snapshot.history; next.history = [...state.history, snapshot]; }
  save(next);
}
function briefForm() {
  const brief = state?.brief || { genre: '童话荒诞喜剧', reference: '小红帽×大灰狼', targetEmotion: '荒诞、爆笑', avoid: '' };
  const genre = el('input', { value: brief.genre, required: true }), reference = el('textarea', { value: brief.reference, required: true, rows: 3 });
  const target = el('input', { value: brief.targetEmotion }), avoid = el('input', { value: brief.avoid, placeholder: '例如：不要说教，不要靠天降救援' });
  return el('form', { class: 'idea-form', onSubmit: event => { event.preventDefault(); start({ genre: genre.value, reference: reference.value, targetEmotion: target.value, avoid: avoid.value, duration: 90 }); } },
    field('题材', genre), field('希望观众最后感到什么', target), field('参考故事或一句话想法', reference, 'full'), field('保留/排除偏好（可空）', avoid, 'full'),
    el('div', { class: 'idea-controls full' }, el('button', { type: 'submit', class: 'primary' }, state ? '以这些输入新建一轮' : '开始孵化'), button('载入小红帽测试（仅三个候选）', loadExample)),
    el('p', { class: 'idea-help full' }, '新一轮会保留旧状态快照。默认9:16、90秒；选定方向前只讨论创意。'));
}
async function loadExample() {
  const response = await fetch('./little-red.json'); if (!response.ok) throw new Error('示例读取失败');
  const data = await response.json(), next = createSession(data.brief);
  if (state) { const snapshot = structuredClone(state); delete snapshot.history; next.history = [...state.history, snapshot]; }
  save(transition(next, { type: 'IMPORT', packet: { requestId: requestId(next), stage: 'candidates', content: data.content } }));
  notice('已载入固定测试示例，等待你选一个方向；没有生成开场');
}
function candidateView() {
  const tree = el('div', { class: 'idea-tree' });
  for (const [axis, label] of Object.entries(AXES)) {
    const words = state.candidates.associationTree[axis].map(item => el('li', {}, item.word,
      item.children.length ? el('ul', {}, item.children.map(w => el('li', {}, w))) : null));
    tree.append(el('section', {}, el('h3', {}, label), el('ul', {}, words)));
  }
  return el('div', { class: 'stack' }, el('details', {}, el('summary', {}, '展开六维联想词树与碰撞过程'), tree, details('强制关联 / SCAMPER / 反向假设', state.candidates.collisions)),
    el('div', { class: 'idea-grid' }, state.candidates.candidates.map(candidateCard)),
    button('保存偏好，重新孵化三个方向', () => send({ type: 'REROLL' })));
}
function candidateCard(c, index) {
  const saved = state.ratings[c.id], inputs = {};
  const ratings = el('div', { class: 'idea-ratings' });
  for (const [k, label] of Object.entries(DIMENSIONS)) {
    const select = el('select', { 'aria-label': `${c.title} ${label}` }, el('option', { value: '' }, '未评分'), [1, 2, 3, 4, 5].map(n => el('option', { value: n }, n)));
    select.value = saved?.scores[k] ?? ''; inputs[k] = select;
    ratings.append(el('label', {}, label, select));
  }
  const veto = el('input', { type: 'checkbox', checked: saved?.veto || false }), reason = el('input', { value: saved?.reason || '', placeholder: '喜欢/不喜欢的具体原因', 'aria-label': `${c.title} 反馈理由` });
  const collect = skippedByUser => ({ type: 'RATE', candidateId: c.id, scores: Object.fromEntries(Object.entries(inputs).map(([k, input]) => [k, input.value === '' ? null : Number(input.value)])), veto: veto.checked, reason: reason.value, skippedByUser });
  function choose(skippedByUser) {
    const rated = transition(state, { ...collect(skippedByUser), actor: 'user' });
    save(transition(rated, { type: 'SELECT', candidateId: c.id, actor: 'user' }));
  }
  return el('article', { class: 'panel panel-pad idea-card' }, el('p', { class: 'eyebrow' }, `方向 ${index + 1}`), el('h2', {}, c.title),
    el('dl', {}, [['前3秒画面', c.hook3s], ['核心笑点', c.joke], ['升级方向', c.escalation], ['结尾回收', c.payoff]].map(([title, text]) => [el('dt', {}, title), el('dd', {}, text)])),
    details('查看欲望、阻碍、代价与逻辑排错', c.logic), ratings, el('label', { class: 'idea-veto' }, veto, '否决这个方向（高分也不采用）'), reason,
    el('div', { class: 'idea-controls' }, button('保存评分/否决', () => send(collect(false))), button('选这个，只试写开场', () => choose(false), 'primary'), button('跳过评分并选中', () => choose(true), 'small')),
    saved ? el('p', { class: 'idea-help' }, saved.veto ? `已否决：${saved.reason}` : '已有评分记录，可继续修改') : null);
}
const dialogueText = lines => lines.length ? lines.map(d => `${d.speaker}（${d.source}，${d.tone}）：${d.line}`).join('\n') : '无对白';
function scriptView(content, title) {
  return panel(el('h2', {}, `${title} · ${content.duration}秒`), content.scenes.map(s => el('article', { class: 'idea-scene' },
    el('h3', {}, `${s.start}–${s.end}秒 · ${s.event}`), el('p', {}, s.action), el('p', { class: 'idea-dialogue' }, dialogueText(s.dialogue)),
    details('节拍 / 人物目标 / 前提', s))), details('逻辑检查', content.logicChecks));
}
function reviewControls() {
  const opening = state.status === 'opening_review', stage = opening ? 'opening' : 'script';
  const reason = el('input', { placeholder: opening ? '例如：前3秒不够直观' : '例如：第二次升级没有增加代价', 'aria-label': '修改意见' });
  return panel(el('p', {}, opening ? '先看这20–30秒。通过后才会解锁完整剧本。' : '确认这版剧本后，才进入双情绪线与分镜。'),
    el('div', { class: 'idea-controls' }, button(opening ? '通过这版开场，进入扩写' : '通过这版剧本，进入导演', () => send({ type: opening ? 'APPROVE_OPENING' : 'APPROVE_SCRIPT', revision: state.revision }), 'primary')),
    field('需要修改时写一句原因', reason), button('按意见重写本阶段', () => send({ type: 'REVISE', stage, reason: reason.value })));
}
function requestPanel() {
  const stage = pendingStage(state), section = panel(el('h2', {}, stage ? '交给当前对话创作' : '当前阶段已停下，等你决定'));
  if (!stage) { section.append(el('p', { class: 'idea-help' }, '先在上方选择一个方向，或通过当前开场/剧本。导入结果不能替你做选择。')); return section; }
  const prompt = buildPrompt(state), promptArea = el('textarea', { class: 'idea-prompt', readOnly: true, value: prompt, 'aria-label': '本阶段创作请求' });
  section.append(el('p', { class: 'idea-help' }, '1. 复制请求发到当前 Codex 对话。2. Skill只创作当前阶段，返回JSON文件。3. 在下方导入该文件。评分和通过由你操作；这里不会另连收费接口。'),
    button('复制本阶段创作请求', async () => { try { await navigator.clipboard.writeText(prompt); notice('已复制，请发到当前Codex对话'); } catch { promptArea.focus(); promptArea.select(); notice('已选中文本，请手动复制'); } }, 'primary'),
    el('details', {}, el('summary', {}, '查看请求文字'), promptArea));
  const packet = el('textarea', { class: 'idea-packet', 'aria-label': '粘贴本阶段JSON结果', placeholder: '粘贴Skill返回的完整JSON结果包' });
  const apply = raw => { if (raw.length > 2_000_000) throw new Error('结果过大，请缩小到2MB以内'); send({ type: 'IMPORT', packet: JSON.parse(raw) }); };
  const file = el('input', { type: 'file', accept: '.json,application/json', class: 'idea-file', 'aria-label': '导入本阶段JSON文件', onChange: async event => {
    const selected = event.target.files[0]; if (!selected) return;
    if (selected.size > 2_000_000) throw new Error('结果文件超过2MB'); apply(await selected.text());
  } });
  section.append(el('div', { class: 'idea-io', onDragover: e => e.preventDefault(), onDrop: async e => {
    e.preventDefault(); const f = e.dataTransfer.files[0]; if (!f) return;
    if (f.size > 2_000_000) throw new Error('结果文件超过2MB'); apply(await f.text());
  } }, field('导入JSON文件（也可拖到这里）', file), packet, button('校验并导入本阶段结果', () => apply(packet.value))));
  return section;
}
function svg(tag, attrs = {}, text = '') {
  const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, value);
  if (text) item.textContent = text;
  return item;
}
function wheel(d, character) {
  const chart = svg('svg', { viewBox: '0 0 400 400', class: 'idea-wheel', role: 'img', 'aria-label': `八情绪轮；观众实线与${character}虚线，场次数字见下方表格，强度越高越靠中心` });
  chart.append(svg('title', {}, '观众和角色情绪按场次顺序连接，缺席角色断线'));
  const defs = svg('defs');
  for (const [id, color] of [['audience', '#d5b56a'], ['character', '#54b6d3']]) {
    const marker = svg('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
    marker.append(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: color })); defs.append(marker);
  }
  chart.append(defs);
  for (const strength of [1, 5, 10]) chart.append(svg('circle', { cx: 200, cy: 200, r: 150 - 12 * strength, fill: 'none', stroke: '#4d493e', 'stroke-dasharray': '2 4' }));
  EMOTIONS.forEach(([name, label, color], index) => {
    const p = emotionPoint(name, 1), theta = -Math.PI / 2 + index * Math.PI / 4;
    chart.append(svg('line', { x1: 200, y1: 200, x2: p.x, y2: p.y, stroke: color, opacity: 0.3 }));
    chart.append(svg('text', { x: 200 + Math.cos(theta) * 174, y: 205 + Math.sin(theta) * 174, fill: color, 'text-anchor': 'middle', 'font-size': 13 }, label));
  });
  for (const [track, color] of [['audience', '#d5b56a'], ['character', '#54b6d3']]) {
    let previous = null;
    d.emotions.forEach((row, i) => {
      const value = track === 'audience' ? row.audience : row.characters[character];
      if (!value) { previous = null; return; }
      const p = emotionPoint(value.emotion, value.intensity);
      if (previous) chart.append(svg('line', { x1: previous.x, y1: previous.y, x2: p.x, y2: p.y, stroke: color, 'stroke-width': 2, 'stroke-dasharray': track === 'audience' ? '' : '6 4', 'marker-end': `url(#${track})` }));
      const point = svg('circle', { cx: p.x, cy: p.y, r: row.sceneId === selectedScene ? 8 : 5, fill: color, stroke: '#101112', 'stroke-width': 2 });
      point.append(svg('title', {}, `第${i + 1}场 ${track === 'audience' ? '观众' : character}：${value.emotion} ${value.intensity}/10`)); chart.append(point);
      chart.append(svg('text', { x: p.x + 7, y: p.y + (track === 'audience' ? -7 : 14), fill: color, 'font-size': 12 }, String(i + 1)));
      previous = p;
    });
  }
  return chart;
}
function directorView() {
  const d = state.director;
  if (!d.emotions.some(e => e.sceneId === selectedScene)) selectedScene = d.emotions[0].sceneId;
  if (!d.cast.some(c => c.name === selectedCharacter)) selectedCharacter = d.cast[0].name;
  const select = el('select', { 'aria-label': '选择角色情绪线', onChange: e => { selectedCharacter = e.target.value; render(); } }, d.cast.map(c => el('option', { value: c.name }, c.name)));
  select.value = selectedCharacter;
  const left = panel(el('h2', {}, '双情绪线'), field('角色线', select), wheel(d, selectedCharacter),
    el('div', { class: 'idea-legend' }, el('span', {}, '━ 观众'), el('span', {}, `┄ ${selectedCharacter}`)),
    el('p', { class: 'idea-caption' }, '数字=场次；向内强度更高（1–10）。未出场/未知记空，角色线在此断开。配色与刻度仅用于创作。'),
    details('逐场文字记录（含触发与知情）', d.emotions), details('因果与伏笔连线（独立于情绪线）', d.edges));
  const idx = d.emotions.findIndex(e => e.sceneId === selectedScene), emotion = d.emotions[idx], node = d.nodes[idx];
  const right = panel(el('h2', {}, '剧情 · 白话 · 表演 · 摄影'),
    el('nav', { class: 'idea-scenes', 'aria-label': '选择剧情场次' }, d.nodes.map((n, i) => button(`第${i + 1}场`, () => { selectedScene = n.sceneId; render(); }, '', { 'aria-pressed': n.sceneId === selectedScene }))),
    el('h3', {}, state.script.scenes[idx].event), el('p', {}, node.action), el('p', { class: 'idea-help' }, `观众 ${emotion.audience.emotion} ${emotion.audience.intensity}/10：${emotion.audience.trigger}`),
    el('p', { class: 'idea-dialogue' }, dialogueText(node.dialogue)), details('人物表演', node.performance),
    d.shots.filter(s => s.sceneId === selectedScene).map(s => el('article', { class: 'idea-shot' }, el('h3', {}, `${s.id} · ${s.duration}秒 · ${s.shotSize}`), el('p', {}, s.composition), el('p', {}, s.action), el('p', {}, `START ${s.camera.start}\nPATH ${s.camera.path}\nEND ${s.camera.end}\nCUT ${s.camera.cut}\n用途 ${s.camera.reason}`), details('表演、声音、接点和提示词', s))));
  return el('div', { class: 'idea-director' }, left, right);
}
function render() {
  const header = el('header', { class: 'idea-header' }, el('div', {}, el('p', { class: 'eyebrow' }, 'STORYBOARD STUDIO / IDEA LAB'), el('h1', {}, '情绪驱动创意孵化'), el('p', { class: 'muted' }, '先找到喜欢的方向，再让情绪、剧情与镜头连起来。')), el('a', { href: '/' }, '返回分镜工作台'));
  const contents = [header];
  if (!state) contents.push(panel(el('h2', {}, '给一个题材就可以开始'), briefForm()));
  else {
    contents.push(el('div', { class: 'idea-steps' }, el('span', { class: 'badge good' }, STATUS[state.status]), el('span', { class: 'badge' }, `版本 ${state.revision}`), el('span', { class: 'badge' }, state.brief.genre)),
      el('details', {}, el('summary', {}, '题材与偏好 / 新建一轮'), briefForm()));
    if (state.status === 'awaiting_selection') contents.push(candidateView());
    if (state.selectedId) {
      const c = state.candidates.candidates.find(c => c.id === state.selectedId);
      contents.push(panel(el('h2', {}, `已选：${c.title}`), el('p', {}, c.premise), button('回到三选一（保留旧稿快照）', () => send({ type: 'BACK_TO_SELECTION' }))));
    }
    if (state.opening) contents.push(scriptView(state.opening, '开场实验'));
    if (state.script) contents.push(scriptView(state.script, '完整剧本'));
    if (['opening_review', 'script_review'].includes(state.status)) contents.push(reviewControls());
    if (state.director) contents.push(directorView());
    if (state.status !== 'complete') contents.push(requestPanel());
    else {
      const revisions = ['opening', 'script', 'director'].map((stage, i) =>
        button(['回改开场', '回改剧本', '回改导演稿'][i], () => send({ type: 'REVISE', stage, reason: document.querySelector('#revision-reason').value })));
      contents.push(panel(el('h2', {}, '导出到现有工作台'),
        el('p', { class: 'idea-help' }, '导出文件兼容现有分镜导入器。真正导入前，让当前对话按项目规范检查作品、集数和制作输入；此按钮只下载文件。'),
        button('下载分镜 Markdown', () => download('storyboard.md', exportMarkdown(state), 'text/markdown'), 'primary'),
        field('需改上游时写一句原因', el('input', { id: 'revision-reason', placeholder: '例如：改开场钩子，同时重做受影响的下游' })),
        el('div', { class: 'idea-controls' }, revisions)));
    }
    contents.push(el('div', { class: 'idea-controls' }, button('下载完整草稿与评分记录', () => download('story-idea-session.json', pretty(state))), details('查看阶段操作记录', state.audit)));
  }
  root.replaceChildren(...contents);
}
try {
  const saved = localStorage.getItem(key);
  if (saved) { const parsed = JSON.parse(saved); if (parsed.schemaVersion !== 1 || !STATUS[parsed.status] || !Array.isArray(parsed.history)) throw new Error('旧草稿格式不兼容'); state = parsed; }
} catch (error) {
  const raw = (() => { try { return localStorage.getItem(key); } catch { return null; } })();
  root.replaceChildren(panel(el('h1', {}, '原草稿需要检查'), el('p', {}, error.message), el('p', {}, '原记录保留；先下载，再以新题材创建。'), button('下载原草稿', () => download('story-idea-recovery.txt', raw || '', 'text/plain')), briefForm()));
}
if (!root.querySelector('h1') || state) render();
