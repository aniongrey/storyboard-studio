import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AXES, DIMENSIONS, createSession, pendingStage, requestId, transition, buildPrompt, emotionPoint, exportMarkdown, validateContent } from '../assets/workbench/workflow.mjs';

const example = JSON.parse(readFileSync(new URL('../assets/workbench/little-red.json', import.meta.url), 'utf8'));
const scores = Object.fromEntries(Object.keys(DIMENSIONS).map(k => [k, 5]));
const checks = () => ['动机', '替代方案', '前提', '回收'].map(question => ({ question, answer: '结构测试答复；不代表内容质量通过', pass: true }));
const user = (state, event) => transition(state, { ...event, actor: 'user' });
const packet = (s, content) => ({ requestId: requestId(s), stage: pendingStage(s), candidateId: s.selectedId, content });
const imported = (s, content) => transition(s, { type: 'IMPORT', packet: packet(s, content) });
function candidateFixture() {
  return {
    associationTree: Object.fromEntries(Object.keys(AXES).map(k => [k, [{ word: `${k}甲`, children: [`${k}子词`] }, { word: `${k}乙`, children: [] }]])),
    collisions: [1, 2, 3].map(i => ({ id: `c${i}`, words: ['锁', '交易'], forcedAssociation: '合成关联', scamper: 'R', reverseHypothesis: '合成反向假设' })),
    candidates: [1, 2, 3].map(i => ({ id: `idea${i}`, title: `结构测试${i}`, collisionId: `c${i}`, hook3s: '门锁扣上', joke: '合成笑点', escalation: '合成升级', payoff: '钥匙回收', premise: '仅供程序测试', logic: { desire: '打开门', obstacle: '门锁上', cost: '错过约定', constraint: '甲主动选择留下修锁', causalChain: [1, 2].map(() => ({ because: '锁坏', action: '修理', therefore: '需要钥匙' })), checks: checks() } })),
  };
}
function startFixture() { return imported(createSession({ genre: '结构测试', reference: '合成数据，不是创作方向' }, 'fixture'), candidateFixture()); }
function selectedFixture() { let s = startFixture(); s = user(s, { type: 'RATE', candidateId: 'idea1', scores }); return user(s, { type: 'SELECT', candidateId: 'idea1' }); }
const line = () => ({ speaker: '甲', line: '先把门打开。', tone: '急切', source: '画内，门口' });
function scene(id, start, end, previous) {
  const dialogue = [line()];
  const beats = start === 0 ? [{ start: 0, end: 3, action: '锁扣合上', sound: '门口咔哒声', dialogue: [] }, { start: 3, end, action: '甲反复试锁（合成占时）', sound: '锁芯摩擦声', dialogue }] : [{ start, end, action: '甲修锁（合成占时）', sound: '工具声', dialogue }];
  return { id, start, end, event: `结构事件${id}`, goal: '开门', obstacle: '门锁损坏', action: '试锁', result: '获得线索', requires: previous ? [previous] : [], dialogue, beats };
}
function openingFixture() { return { duration: 25, scenes: [scene('s1', 0, 25)], logicChecks: checks() }; }
function scriptFixture(opening) { return { duration: 90, scenes: [...structuredClone(opening.scenes), scene('s2', 25, 60, 's1'), scene('s3', 60, 90, 's2')], logicChecks: checks() }; }
const acting = () => [{ character: '甲', objective: '开门', tactic: '试探', eyes: '看锁孔', body: '抬起钥匙', reaction: '停顿后重试' }];
function directorFixture(script) {
  const e = (emotion, intensity) => ({ emotion, intensity, trigger: '钥匙位置可见', knowledge: '知道钥匙在门边' });
  const shots = [];
  for (const scene of script.scenes) {
    let left = scene.end - scene.start, index = 0;
    while (left > 0) {
      const duration = Math.min(15, left);
      shots.push({ id: `${scene.id}-shot${++index}`, sceneId: scene.id, locationCode: 'A', duration, shotSize: '中近景', composition: '9:16，人物位于画面中下部', action: '甲伸手碰锁（结构占位）', dialogue: index === 1 ? structuredClone(scene.dialogue) : [], performance: acting(), camera: { start: '门边中近景', path: '侧移揭示锁孔', end: '钥匙和眼睛同框', cut: '钥匙触锁时', reason: '提供新线索' }, continuity: '右手持钥匙，面朝左侧', sound: '画内钥匙碰锁声', videoPrompt: '9:16，甲在门边试锁，不新增背景音乐。' });
      left -= duration;
    }
  }
  return {
    aspectRatio: '9:16', cast: [{ name: '甲', desire: '开门', description: '合成人物，无实际媒体' }, { name: '乙', desire: '等门打开', description: '未出场状态用于null测试' }], locations: [{ code: 'A', name: '门口', description: '门口，白天' }],
    emotions: script.scenes.map((s, i) => ({ sceneId: s.id, audience: e(['anticipation', 'fear', 'joy'][i], [3, 7, 8][i]), characters: { 甲: e('trust', 5), 乙: null } })),
    nodes: script.scenes.map((s, i) => ({ id: `n${i + 1}`, sceneId: s.id, goal: s.goal, action: s.action, result: s.result, requires: i ? [`n${i}`] : [], dialogue: structuredClone(s.dialogue), performance: acting() })),
    edges: [{ from: 'n1', to: 'n2', type: 'cause', note: '前一结果触发下一行动' }, { from: 'n2', to: 'n3', type: 'payoff', note: '钥匙回收' }], shots,
  };
}
export function completeSyntheticSession() {
  let s = selectedFixture();
  s = imported(s, openingFixture()); s = user(s, { type: 'APPROVE_OPENING', revision: s.revision });
  s = imported(s, scriptFixture(s.opening)); s = user(s, { type: 'APPROVE_SCRIPT', revision: s.revision });
  return imported(s, directorFixture(s.script));
}

test('小红帽初始示例正常调用，只到三选一，没有选中/开场/剧本', () => {
  const s = imported(createSession(example.brief, 'red-test'), example.content);
  assert.equal(s.candidates.candidates.length, 3); assert.equal(s.status, 'awaiting_selection');
  for (const k of ['selectedId', 'opening', 'script', 'director']) assert.equal(s[k], null);
  assert.throws(() => buildPrompt(s), /先完成/); assert.throws(() => exportMarkdown(s), /完成/);
});
test('候选数量、六维二级联想、因果、逻辑检查和越级正文会拦截', () => {
  const mutations = [c => c.candidates.pop(), c => c.candidates.push(c.candidates[0]), c => delete c.associationTree.social, c => Object.values(c.associationTree).flat().forEach(x => x.children = []), c => c.candidates[0].logic.constraint = '', c => c.candidates[0].logic.causalChain.pop(), c => c.candidates[0].logic.checks[0].pass = false, c => c.script = { scenes: [] }];
  for (const mutate of mutations) { const c = candidateFixture(); mutate(c); assert.throws(() => validateContent('candidates', c)); }
});
test('模型导入不能替用户选中、打分或通过；越级与过期请求拒绝', () => {
  const s = startFixture();
  assert.throws(() => transition(s, { type: 'SELECT', candidateId: 'idea1' }), /用户/);
  assert.throws(() => transition(s, { type: 'APPROVE_OPENING' }), /用户/);
  assert.throws(() => imported(s, openingFixture()), /当前阶段/);
  const initial = createSession({ genre: '测试', reference: '测试' }, 'test');
  const p = packet(initial, candidateFixture()); p.selectedId = 'idea1';
  assert.throws(() => transition(initial, { type: 'IMPORT', packet: p }), /不得携带/);
  p.selectedId = undefined; delete p.selectedId; p.requestId = 'old';
  assert.throws(() => transition(initial, { type: 'IMPORT', packet: p }), /旧版本/);
});
test('高分不自动选择，否决覆盖高分，跳过评分必须是用户显式操作', () => {
  let s = startFixture(); s = user(s, { type: 'RATE', candidateId: 'idea1', scores, veto: true, reason: '不喜欢此机制' });
  assert.equal(s.status, 'awaiting_selection'); assert.throws(() => user(s, { type: 'SELECT', candidateId: 'idea1' }), /已否决/);
  s = user(s, { type: 'RATE', candidateId: 'idea2', scores: {} }); assert.throws(() => user(s, { type: 'SELECT', candidateId: 'idea2' }), /五项/);
  s = user(s, { type: 'RATE', candidateId: 'idea2', scores: {}, skippedByUser: true }); s = user(s, { type: 'SELECT', candidateId: 'idea2' });
  assert.equal(s.status, 'awaiting_opening'); assert.equal(s.opening, null);
  const prompt = buildPrompt(s); assert.ok(prompt.includes('结构测试2')); assert.ok(!prompt.includes('结构测试1')); assert.ok(prompt.includes('20–30秒'));
});
test('只对所选ID写开场；开场时长/3秒钩子/对白/时间断层有效', () => {
  const s = selectedFixture(), wrong = packet(s, openingFixture()); wrong.candidateId = 'idea2';
  assert.throws(() => transition(s, { type: 'IMPORT', packet: wrong }), /选中方向/);
  for (const change of [c => c.duration = 31, c => c.scenes[0].beats[0].end = 4, c => c.scenes[0].start = 1, c => c.scenes[0].dialogue = [], c => c.scenes[0].requires = ['future'], c => c.script = { duration: 90 }]) {
    const c = openingFixture(); change(c); assert.throws(() => imported(s, c));
  }
  const next = imported(s, openingFixture()); assert.equal(next.status, 'opening_review'); assert.equal(next.script, null);
  assert.throws(() => imported(next, scriptFixture(next.opening)), /当前阶段/);
  assert.throws(() => user(next, { type: 'APPROVE_OPENING', revision: 0 }), /过期/);
});
test('开场通过才解锁扩写，已通过对白原样保留', () => {
  let s = imported(selectedFixture(), openingFixture()); s = user(s, { type: 'APPROVE_OPENING', revision: s.revision });
  assert.equal(s.status, 'awaiting_script');
  const wrong = scriptFixture(s.opening); wrong.scenes[0].dialogue[0].line = '偷偷改了';
  wrong.scenes[0].beats[1].dialogue = structuredClone(wrong.scenes[0].dialogue);
  assert.throws(() => imported(s, wrong), /原样保留/);
  const short = scriptFixture(s.opening); short.duration = 45; assert.throws(() => imported(s, short), /60–120/);
  s = imported(s, scriptFixture(s.opening)); assert.equal(s.status, 'script_review'); assert.throws(() => buildPrompt(s));
});
test('合成全路径到情绪、表演与分镜；不伪造用户对小红帽的确认', () => {
  const s = completeSyntheticSession(); assert.equal(s.status, 'complete'); assert.equal(s.script.duration, 90);
  assert.equal(s.director.emotions.length, s.script.scenes.length); assert.equal(s.director.emotions[0].characters.乙, null);
  assert.ok(s.audit.some(a => a.type === 'APPROVE_OPENING' && a.actor === 'user'));
  assert.ok(!JSON.stringify(s).includes('小红帽')); assert.equal(s.director.shots.reduce((v, x) => v + x.duration, 0), 90);
  assert.match(exportMarkdown(s), /#### 镜头 01-A｜/);
});
test('导演阶段拒绝未知情绪、缺席误填、错序、错对白、缺依赖、错误时长与身份', () => {
  const complete = completeSyntheticSession(), state = { ...complete, status: 'awaiting_director', director: null };
  const changes = [d => d.emotions[0].audience.emotion = '爆笑', d => d.emotions[0].audience.intensity = 11, d => delete d.emotions[0].characters.乙, d => d.shots.reverse(), d => d.shots[0].dialogue[0].line = '改词', d => d.edges = [], d => d.shots[0].duration = 14, d => d.shots[0].performance[0].character = '陌生人', d => d.shots[0].locationCode = 'Z', d => d.nodes[0].action = '擅自改写已通过行动'];
  for (const change of changes) { const d = structuredClone(complete.director); change(d); assert.throws(() => validateContent('director', d, state)); }
});
test('回退/重写清除下游，保留旧状态；旧包不能套进新版本', () => {
  const s = completeSyntheticSession(), next = user(s, { type: 'REVISE', stage: 'opening', reason: '钩子不够清楚' });
  assert.equal(next.status, 'awaiting_opening'); for (const k of ['opening', 'script', 'director']) assert.equal(next[k], null);
  assert.ok(next.history.at(-1).director); assert.ok(s.director);
  const stale = packet(next, openingFixture()), rewritten = imported(next, openingFixture());
  const retry = user(rewritten, { type: 'REVISE', stage: 'opening', reason: '再改一次' });
  assert.throws(() => transition(retry, { type: 'IMPORT', packet: stale }), /旧版本/);
  const back = user(s, { type: 'BACK_TO_SELECTION' }); assert.equal(back.status, 'awaiting_selection'); assert.equal(back.selectedId, null); assert.equal(back.director, null);
});
test('全否决再孵化保存理由，仅保留当前一组三个方向', () => {
  let s = startFixture(); for (const c of s.candidates.candidates) s = user(s, { type: 'RATE', candidateId: c.id, scores, veto: true, reason: '不够新鲜' });
  s = user(s, { type: 'REROLL' }); assert.equal(s.status, 'awaiting_candidates'); assert.equal(s.candidates, null);
  assert.equal(s.feedback.length, 3); assert.ok(buildPrompt(s).includes('不够新鲜'));
  s = imported(s, candidateFixture()); assert.equal(s.candidates.candidates.length, 3); assert.equal(s.opening, null);
});
test('八情绪位置、相对关系及强度向内，坐标非法时拒绝', () => {
  const joy = emotionPoint('joy', 5), sadness = emotionPoint('sadness', 5);
  assert.ok(Math.abs(joy.x + sadness.x - 400) < 0.001); assert.ok(Math.abs(joy.y + sadness.y - 400) < 0.001);
  assert.ok(emotionPoint('joy', 10).y > emotionPoint('joy', 1).y);
  assert.throws(() => emotionPoint('tension', 5)); assert.throws(() => emotionPoint('joy', 0));
});
test('错误输入不改变原状态；HTML/代码仅作为文字，不执行', () => {
  const s = selectedFixture(), previous = JSON.stringify(s);
  assert.throws(() => user(s, { type: 'APPROVE_SCRIPT', revision: s.revision })); assert.equal(JSON.stringify(s), previous);
  const result = openingFixture(); result.scenes[0].event = '<img src=x onerror=alert(1)>'; const next = imported(s, result);
  assert.equal(next.opening.scenes[0].event, result.scenes[0].event);
});
