import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import * as engine from '../assets/workbench/workflow.mjs';
import { completeSyntheticSession } from './workflow.test.mjs';

const source = readFileSync(new URL('../assets/workbench/app.mjs', import.meta.url), 'utf8');
const example = JSON.parse(readFileSync(new URL('../assets/workbench/little-red.json', import.meta.url), 'utf8'));
class Element {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.events = new Map(); this.dataset = {}; this.value = ''; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(type, listener) { this.events.set(type, listener); }
  get textContent() { return this.children.map(c => c instanceof Element ? c.textContent : String(c)).join(''); }
  set textContent(text) { this.children = [String(text)]; }
  all() { return this.children.filter(c => c instanceof Element).flatMap(c => [c, ...c.all()]); }
  querySelector(selector) { return this.all().find(c => selector.startsWith('#') ? c.attrs.id === selector.slice(1) : c.tag === selector) || null; }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  async fire(type, event = {}) { assert.ok(this.events.has(type), `${this.tag}缺少${type}`); return this.events.get(type)({ target: this, preventDefault() {}, ...event }); }
}
function setup(initial = null) {
  const root = new Element('main'), notice = new Element('p'), memory = new Map();
  if (initial) memory.set('story-idea-workflow:v1', JSON.stringify(initial));
  const document = { querySelector: selector => selector === '#app' ? root : selector === '#notice' ? notice : root.querySelector(selector), createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: text => String(text), body: new Element('body') };
  const context = { ...engine, document, Node: Element, localStorage: { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) }, crypto: { randomUUID }, navigator: { clipboard: { async writeText() {} } }, fetch: async () => ({ ok: true, json: async () => structuredClone(example) }), structuredClone, setTimeout, Blob, URL };
  runInNewContext(`${source.replace(/^import[^\n]+\n/, '')}\nglobalThis.currentState = () => state;`, context);
  const button = label => { const found = root.all().find(e => e.tag === 'button' && e.textContent === label); assert.ok(found, `按钮不存在：${label}`); return found; };
  return { root, notice, button, state: () => context.currentState(), memory };
}

test('页面实际按钮路径：载入示例→三张卡→只选一个→只解锁开场请求', async () => {
  const ui = setup(); await ui.button('载入小红帽测试（仅三个候选）').fire('click');
  assert.equal(ui.state().status, 'awaiting_selection');
  assert.equal(ui.root.all().filter(e => e.tag === 'article' && e.attrs.class?.includes('idea-card')).length, 3);
  const first = ui.root.all().find(e => e.tag === 'button' && e.textContent === '跳过评分并选中'); await first.fire('click');
  assert.equal(ui.state().status, 'awaiting_opening'); assert.equal(ui.state().opening, null);
  assert.ok(ui.root.textContent.includes('只写开场')); assert.ok(!ui.root.textContent.includes('通过这版开场，进入扩写'));
});
test('页面正常导入/通过/重写/情绪轮与导演节点，错误结果停留原状态', async () => {
  const full = completeSyntheticSession(), selected = full.history.find(s => s.status === 'awaiting_opening');
  const ui = setup({ ...structuredClone(selected), history: [] });
  async function apply(content) {
    const s = ui.state(), area = ui.root.all().find(e => e.tag === 'textarea' && e.attrs['aria-label'] === '粘贴本阶段JSON结果');
    area.value = JSON.stringify({ requestId: engine.requestId(s), stage: engine.pendingStage(s), candidateId: s.selectedId, content });
    await ui.button('校验并导入本阶段结果').fire('click');
  }
  await apply({ duration: 999, scenes: [] }); assert.equal(ui.state().status, 'awaiting_opening'); assert.equal(ui.notice.dataset.error, 'true');
  await apply(full.opening); assert.equal(ui.state().status, 'opening_review'); assert.equal(ui.state().script, null);
  await ui.button('通过这版开场，进入扩写').fire('click'); await apply(full.script);
  assert.equal(ui.state().status, 'script_review');
  await ui.button('通过这版剧本，进入导演').fire('click'); await apply(full.director);
  assert.equal(ui.state().status, 'complete'); assert.ok(ui.root.all().some(e => e.tag === 'svg'));
  assert.equal(ui.root.all().filter(e => e.tag === 'button' && /^第\d+场$/.test(e.textContent)).length, 3);
  await ui.button('第2场').fire('click'); assert.ok(ui.root.textContent.includes('结构事件s2'));
  ui.root.querySelector('#revision-reason').value = '换一个更清楚的钩子';
  await ui.button('回改开场').fire('click'); assert.equal(ui.state().status, 'awaiting_opening'); assert.equal(ui.state().director, null); assert.ok(ui.state().history.at(-1).director);
});
test('页面将参考内容作为文本节点；不把导入文字插入HTML', async () => {
  const ui = setup(); await ui.button('载入小红帽测试（仅三个候选）').fire('click');
  const cards = ui.root.all().filter(e => e.tag === 'article'); assert.ok(cards.every(card => card.children.some(c => c instanceof Element)));
  assert.ok(!ui.root.all().some(e => e.tag === 'script' || e.tag === 'img'));
});
