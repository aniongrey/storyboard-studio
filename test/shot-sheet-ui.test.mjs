import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { mediaRatio, ratioValue } from '../public/storyboard.mjs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const sheetSource = app.slice(app.indexOf('function shotSheetRows('), app.indexOf('function renderWorkspace('));
const helpers = ['text', 'mediaUrl', 'adoptedId', 'adoptedMedia', 'sceneTitleOf', 'inCurrentEpisode']
  .map(name => app.match(new RegExp(`^function ${name}\\([^\\n]+$`, 'm'))[0]).join('\n');
const editorSource = app.slice(app.indexOf('function openShotEditor('), app.indexOf('function previewStage('));
const modalCloseSource = app.match(/^modal\.addEventListener\('close',.*shot-sheet-player.*$/m)[0];
const beforeUnloadSource = app.match(/^window\.addEventListener\('beforeunload',.*$/m)[0];
const node = (tag, attrs = {}, ...children) => ({
  tag, attrs, children: children.flat(Infinity).filter(item => item != null && item !== false),
  value: attrs.value ?? '', paused: true, pauses: 0, isConnected: true,
  get textContent() { return this.children.map(textOf).join(''); },
  set textContent(value) { this.children = [value]; },
  getAttribute(key) { return this.attrs[key] ?? null; },
  setAttribute(key, value) { this.attrs[key] = value; },
  removeAttribute(key) { delete this.attrs[key]; },
  append(...items) { this.children.push(...items.flat(Infinity).filter(item => item != null && item !== false)); },
  replaceChildren(...items) {
    assert.ok(items.every(item => !Array.isArray(item)), 'Pass spread nodes to native replaceChildren; arrays would become text');
    this.children = items;
  },
  pause() { this.paused = true; this.pauses++; },
});
const walk = tree => typeof tree === 'object' && tree ? [tree, ...tree.children.flatMap(walk)] : [];
const textOf = tree => typeof tree === 'object' && tree
  ? tree.textContent ?? tree.children.map(textOf).join('') : String(tree);
const find = (tree, predicate) => walk(tree).find(predicate);
const findButton = (tree, label) => find(tree, item => item.tag === 'button' && textOf(item) === label);
const rows = tree => walk(tree).filter(item => item.attrs['data-shot-id']);
const media = (id, kind) => ({ id, kind, sha256: `${id}-hash` });
const plain = value => JSON.parse(JSON.stringify(value));
const control = (tree, label) => find(tree, item => item.attrs['aria-label'] === label);
const input = (element, value) => { element.value = value; return element.attrs.onInput({ target: element }); };
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function fixture() {
  const first = { id: 's1', type: 'shot', order: 1, code: '01-A', name: '推门',
    data: { sceneId: 'indoors', duration: 4, composition: '门框构图', action: '推门迎向晨光', dialogue: '甲：你好。', shotSize: '中景', camera: '缓慢推进', characterIds: ['c1'] },
    media: [media('i1', 'image'), media('v1', 'video'), media('new-i1', 'image'), media('new-v1', 'video')], adoptedMediaIds: { image: 'i1', video: 'v1' } };
  const empty = { id: 's2', type: 'shot', order: 2, code: '02-B', name: '等待',
    data: { sceneId: 'indoors', duration: 3, action: '望向窗外' },
    media: [media('candidate-image', 'image'), media('candidate-video', 'video')], adoptedMediaIds: {} };
  const legacy = { id: 's3', type: 'shot', order: 3, code: '03-C', name: '告别',
    data: { sceneId: 'outdoors', duration: 6, dialogue: '明天见。' }, media: [media('legacy-image', 'image')], adoptedMediaId: 'legacy-image' };
  const stale = { id: 's4', type: 'shot', order: 4, code: '04-D', name: '留白', data: {},
    media: [media('unadopted-image', 'image')], adoptedMediaIds: { image: 'missing-image' } };
  for (const shot of [first, empty, legacy, stale]) { shot.currentVersion = `saved_${shot.id}`; shot.versions = [{ id: shot.currentVersion, data: plain(shot.data) }]; }
  return { id: 'project_1', shots: [legacy, first, stale, empty],
    assets: [{ id: 'c1', type: 'character', name: '角色甲' }],
    storyScenes: [{ id: 'indoors', title: '第一场：室内' }, { id: 'outdoors', title: '第二场：街头' }],
    storyboards: [{ id: 'board', type: 'storyboard', data: { shotIds: ['s1', 's2', 's3', 's4'] }, media: [media('group-video', 'video')], adoptedMediaIds: { video: 'group-video' } }] };
}

function contextFor(project = fixture()) {
  const container = node('main'), modal = node('dialog');
  const modalListeners = new Map();
  const windowListeners = new Map();
  const timers = new Map(); let timerId = 0, revision = 0;
  const projects = new Map([[project.id, project]]);
  const context = {
    node, json: JSON.stringify, structuredClone, mediaRatio, ratioValue,
    button: (label, onClick, className, attrs) => node('button', { onClick, class: className, ...attrs }, label),
    badge: (label, tone) => node('span', { class: `badge ${tone || ''}` }, label),
    state: { project }, search: '', shotSheetScene: 'all', currentEpisode: 'all', drafts: new Map(), shotSheetDrafts: new Map(), sourceAnnotationDrafts: new Map(),
    // 分镜表有两套显示方式：这里固定表格模式，总览由 check 脚本在真实浏览器里覆盖。
    shotSheetLayout: 'table', shotGalleryScale: 1, shotGalleryRatio: 16 / 9,
    localStorage: { getItem: () => null, setItem: () => {} },
    draft: null, dirty: false, busy: false, preview: null, previewEpoch: 0, operationId: null,
    finalPrompt: '', promptLoadedKey: null, promptEdited: false, videoEditorKey: null,
    episodeNumber: shot => shot.data?.episodeNumber || 1,
    view: 'shot', shotView: 'table', selectedId: null, requests: [],
    api: async (path, options = {}) => {
      context.requests.push({ path, ...plain(options) });
      if (context.respond) return context.respond(path, options);
      const project = projects.get(options.body.projectId), shot = project.shots.find(shot => path.endsWith(`/${shot.id}`));
      return { entity: { ...plain(shot), data: { ...plain(shot.data), ...plain(options.body.data) }, currentVersion: `revision_${++revision}` } };
    },
    projects, timers,
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    flushAutoSave: async () => { const pending = [...timers.values()]; timers.clear(); await Promise.all(pending.map(timer => timer.callback())); await settle(); },
    notify: message => { context.lastNotice = message; },
    invalidatePreview() { context.invalidations = (context.invalidations || 0) + 1; },
    selected: () => context.state.project.shots.find(shot => shot.id === context.selectedId),
    syncGenerationActions() {},
    currentVersion: entity => entity.currentVersion,
    window: { addEventListener: (event, callback) => windowListeners.set(event, callback) },
    beforeUnload() { const event = { prevented: false, preventDefault() { this.prevented = true; } }; windowListeners.get('beforeunload')(event); return event; },
    $: (selector, root = container) => find(root, item => item.attrs.id === selector.slice(1)),
    modal,
    openModal(title, body) { context.modalTitle = title; modal.replaceChildren(body); modal.open = true; },
    stopPreviewPlayback() { context.stops = (context.stops || 0) + 1; },
    resetSelection(id) { context.selectedId = id; },
    renderApp() { context.renders = (context.renders || 0) + 1; },
  };
  modal.addEventListener = (event, callback) => modalListeners.set(event, callback);
  modal.close = () => { context.closed = (context.closed || 0) + 1; modal.open = false; modalListeners.get('close')?.(); };
  runInNewContext(`${helpers}\n${sheetSource}\n${editorSource}\n${modalCloseSource}\n${beforeUnloadSource}`, context);
  return { context, container, modal };
}

test('sheet keeps every shot in order, leaves the saved order unchanged and does not replace members with group media', () => {
  const project = fixture(), before = project.shots.map(shot => shot.id);
  const { context, container } = contextFor(project);
  context.renderShotSheet(container);
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s1', 's2', 's3', 's4']);
  assert.deepEqual(walk(container).filter(item => item.tag === 'th').map(textOf), ['镜号 / 画面', '镜头 / 场次', '画面与动作', '景别 / 运镜', '对白', '计划时长']);
  assert.ok(rows(container).every(row => row.children.length === 6));
  assert.deepEqual(project.shots.map(shot => shot.id), before);
  assert.match(textOf(context.$('#shot-sheet-count')), /4 \/ 4 镜.*13 秒/);
  assert.doesNotMatch(textOf(container), /group-video/);
  assert.deepEqual(context.requests, []);
});

test('episode filtering limits sheet rows, counts and scene options, including an empty episode', () => {
  const project = fixture();
  project.shots.find(shot => shot.id === 's3').data.episodeNumber = 2;
  const { context, container } = contextFor(project);
  context.currentEpisode = 2;
  context.renderShotSheet(container);
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s3']);
  assert.match(textOf(context.$('#shot-sheet-count')), /1 \/ 1 镜.*6 秒/);
  const sceneOptions = walk(container).filter(item => item.tag === 'option').map(textOf);
  assert.deepEqual(sceneOptions, ['全部场次', '第二场：街头']);
  context.currentEpisode = 3;
  container.replaceChildren();
  context.renderShotSheet(container);
  assert.equal(rows(container).length, 0);
  assert.match(textOf(context.$('#shot-sheet-count')), /0 \/ 0 镜/);
  assert.match(textOf(container), /当前范围还没有镜头，请先导入分镜/);
  assert.equal(find(container, item => item.tag === 'td').attrs.colspan, 6);
  assert.deepEqual(context.requests, []);
});

test('sheet thumbnails use only adopted images/videos, including legacy adoption and missing IDs', () => {
  const { context, container } = contextFor();
  context.drafts.set('s1', {});
  context.renderShotSheet(container);
  const images = walk(container).filter(item => item.tag === 'img');
  assert.deepEqual(images.map(image => image.attrs.src), ['/api/media/i1?v=i1-hash&thumbnail=1', '/api/media/legacy-image?v=legacy-image-hash&thumbnail=1']);
  assert.ok(images.every(image => image.attrs.loading === 'lazy' && image.attrs.decoding === 'async'));
  for (const id of ['s2', 's4']) {
    const row = rows(container).find(row => row.attrs['data-shot-id'] === id);
    assert.match(textOf(row), /暂无采用画面/);
    assert.equal(control(row, `预览镜头 ${id === 's2' ? '02-B' : '04-D'}`).attrs.disabled, true);
  }
  const first = rows(container)[0];
  for (const expected of ['门框构图', '中景', '角色甲', '有未保存草稿']) assert.ok(textOf(first).includes(expected));
  assert.equal(control(first, '01-A 画面与动作').value, '推门迎向晨光');
  assert.equal(control(first, '01-A 对白').value, '甲：你好。');
  assert.equal(control(first, '01-A 运镜').value, '缓慢推进');
  const legacy = context.state.project.shots.find(shot => shot.id === 's3');
  assert.equal(context.adoptedMedia(legacy, 'image').id, 'legacy-image');
  assert.equal(context.adoptedMedia(legacy, 'video'), null);
  assert.deepEqual(context.requests, []);
});

test('sheet frame ratio comes from the first adopted image in the current episode and survives filtering', () => {
  const project = fixture();
  project.aspectRatio = '9:16';
  const first = project.shots.find(shot => shot.id === 's1');
  const portrait = project.shots.find(shot => shot.id === 's3');
  first.media[0].metadata = { width: 1280, height: 720 };
  first.media[2].metadata = { width: 720, height: 1280 };
  portrait.media[0].metadata = { width: 720, height: 1280 };
  portrait.data.episodeNumber = 2;
  project.shots.find(shot => shot.id === 's2').order = 0;
  const { context, container } = contextFor(project);
  const ratio = () => find(container, item => item.tag === 'table').attrs.style;
  context.renderShotSheet(container);
  assert.equal(ratio(), `--shot-sheet-thumb-ratio:${16 / 9}`);
  input(control(container, '搜索分镜表'), '02-B');
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s2']);
  assert.equal(ratio(), `--shot-sheet-thumb-ratio:${16 / 9}`);

  project.aspectRatio = '16:9';
  delete portrait.media[0].metadata;
  context.currentEpisode = 2;
  context.search = '';
  let legacyImage;
  context.node = (...args) => {
    const element = node(...args);
    if (element.tag === 'img' && element.attrs.onLoad) legacyImage = element;
    return element;
  };
  container.replaceChildren();
  context.renderShotSheet(container);
  assert.equal(ratio(), `--shot-sheet-thumb-ratio:${16 / 9}`);
  assert.equal(legacyImage.attrs.src, '/api/media/legacy-image?v=legacy-image-hash&thumbnail=1');
  legacyImage.attrs.onLoad({ currentTarget: { naturalWidth: 720, naturalHeight: 1280 } });
  assert.equal(ratio(), `--shot-sheet-thumb-ratio:${9 / 16}`);
});

test('search and scene controls filter saved shot content together without rebuilding the search field', () => {
  const { context, container } = contextFor();
  context.renderShotSheet(container);
  const search = find(container, item => item.attrs['aria-label'] === '搜索分镜表');
  const scene = find(container, item => item.attrs['aria-label'] === '按场次筛选分镜表');
  search.attrs.onInput({ target: { value: '晨光' } });
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s1']);
  assert.equal(find(container, item => item.attrs['aria-label'] === '搜索分镜表'), search);
  search.attrs.onInput({ target: { value: '明天见' } });
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s3']);
  scene.attrs.onChange({ target: { value: 'indoors' } });
  assert.equal(rows(container).length, 0);
  assert.match(textOf(container), /没有符合筛选的镜头/);
  assert.match(textOf(context.$('#shot-sheet-count')), /0 \/ 4 镜/);
  search.attrs.onInput({ target: { value: '' } });
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s1', 's2']);
  scene.attrs.onChange({ target: { value: 'unassigned' } });
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s4']);
  scene.attrs.onChange({ target: { value: 'all' } });
  search.attrs.onInput({ target: { value: '  01-a  ' } });
  assert.deepEqual(rows(container).map(row => row.attrs['data-shot-id']), ['s1']);
  assert.deepEqual(context.requests, []);
});

test('empty projects retain the table and show an import hint, and obsolete scene filters reset', () => {
  const { context, container } = contextFor({ ...fixture(), shots: [] });
  context.shotSheetScene = 'missing';
  context.renderShotSheet(container);
  assert.equal(context.shotSheetScene, 'all');
  assert.ok(find(container, item => item.tag === 'table'));
  assert.match(textOf(container), /当前范围还没有镜头，请先导入分镜/);
  assert.match(textOf(context.$('#shot-sheet-count')), /0 \/ 0 镜/);
});

test('preview starts with adopted video, switches to image and visits every filtered shot including empty slots', () => {
  const { context, container, modal } = contextFor();
  context.renderShotSheet(container);
  control(rows(container)[0], '预览镜头 01-A').attrs.onClick();
  const video = find(modal, item => item.tag === 'video');
  assert.equal(video.attrs.src, '/api/media/v1?v=v1-hash');
  assert.equal(video.attrs.controls, true);
  assert.equal(findButton(modal, '← 上一镜').attrs.disabled, true);
  findButton(modal, '采用图片').attrs.onClick();
  assert.equal(video.pauses, 1);
  assert.equal(find(modal, item => item.tag === 'img').attrs.src, '/api/media/i1?v=i1-hash');
  findButton(modal, '下一镜 →').attrs.onClick();
  assert.match(context.modalTitle, /02-B/);
  assert.match(textOf(modal), /本镜尚未采用图片或视频/);
  assert.equal(findButton(modal, '采用图片').attrs.disabled, true);
  assert.equal(findButton(modal, '采用视频').attrs.disabled, true);
  assert.equal(find(modal, item => item.tag === 'img' || item.tag === 'video'), undefined);
  findButton(modal, '下一镜 →').attrs.onClick();
  assert.equal(find(modal, item => item.tag === 'img').attrs.src, '/api/media/legacy-image?v=legacy-image-hash');
  findButton(modal, '下一镜 →').attrs.onClick();
  assert.match(context.modalTitle, /04-D/);
  assert.equal(findButton(modal, '下一镜 →').attrs.disabled, true);
  assert.deepEqual(context.requests, []);
});

test('preview navigation stays inside the current scene filter and missing shots do not open a different one', () => {
  const { context, modal } = contextFor();
  context.shotSheetScene = 'indoors';
  context.showShotSheetPreview('s1');
  findButton(modal, '下一镜 →').attrs.onClick();
  assert.match(context.modalTitle, /02-B/);
  assert.equal(findButton(modal, '下一镜 →').attrs.disabled, true);
  const title = context.modalTitle;
  context.showShotSheetPreview('s3');
  assert.equal(context.modalTitle, title);
  assert.deepEqual(context.requests, []);
});

test('closing the preview modal pauses its active player without changing the project or adoption', () => {
  const { context, modal } = contextFor();
  const before = JSON.stringify(context.state.project);
  context.showShotSheetPreview('s1');
  const video = find(modal, item => item.tag === 'video');
  video.paused = false;
  modal.close();
  assert.equal(video.paused, true);
  assert.equal(video.pauses, 1);
  assert.equal(modal.open, false);
  assert.equal(JSON.stringify(context.state.project), before);
  assert.deepEqual(context.requests, []);
  context.showShotSheetPreview('s2');
  assert.doesNotThrow(() => modal.close());
});

test('table and modal editing return to the existing shot editor without writing or adopting media', () => {
  const { context, container, modal } = contextFor();
  context.renderShotSheet(container);
  control(rows(container)[1], '编辑镜头 02-B').attrs.onClick();
  assert.equal(context.view, 'shot');
  assert.equal(context.shotView, 'list');
  assert.equal(context.selectedId, 's2');
  context.shotView = 'table';
  context.showShotSheetPreview('s1');
  const video = find(modal, item => item.tag === 'video');
  findButton(modal, '编辑本镜').attrs.onClick();
  assert.equal(video.pauses, 2);
  assert.equal(context.closed, 1);
  assert.equal(context.selectedId, 's1');
  assert.equal(context.shotView, 'list');
  assert.equal(context.renders, 2);
  assert.deepEqual(context.requests, []);
});

test('inline edits debounce all four fields into one partial versioned save without replacing inputs or media', async () => {
  const { context: c, container } = contextFor();
  c.renderShotSheet(container);
  const row = rows(container)[0], action = control(row, '01-A 画面与动作');
  const before = plain(c.state.project.shots.find(shot => shot.id === 's1'));
  input(action, '扶门停下\n回头');
  input(control(row, '01-A 运镜'), '缓慢拉远');
  input(control(row, '01-A 对白'), '甲：等一下。\n乙：好。');
  input(control(row, '01-A 计划时长（秒）'), '4.5');
  assert.equal(c.requests.length, 0);
  assert.equal(c.timers.size, 1);
  assert.equal([...c.timers.values()][0].delay, 600);
  await c.flushAutoSave();
  assert.deepEqual(c.requests, [{ path: '/api/entities/s1', method: 'PATCH', body: {
    projectId: 'project_1', baseVersion: 'saved_s1', data: { action: '扶门停下\n回头', camera: '缓慢拉远', dialogue: '甲：等一下。\n乙：好。', duration: 4.5 },
  } }]);
  const saved = c.state.project.shots.find(shot => shot.id === 's1');
  assert.equal(saved.currentVersion, 'revision_1');
  assert.equal(saved.data.composition, before.data.composition);
  assert.deepEqual(saved.adoptedMediaIds, before.adoptedMediaIds);
  assert.deepEqual(saved.media, before.media);
  assert.equal(control(container, '01-A 画面与动作'), action);
  assert.equal(rows(container)[0], row);
  assert.equal(c.renders || 0, 0);
  assert.match(textOf(row), /已保存/);
});

test('Chinese composition waits for completion and blur immediately saves the final text', async () => {
  const { context: c, container } = contextFor();
  c.renderShotSheet(container);
  const camera = control(container, '01-A 运镜');
  input(camera, '准备修改');
  camera.attrs.onCompositionstart({ target: camera });
  input(camera, '推');
  await c.flushAutoSave();
  assert.equal(c.requests.length, 0);
  camera.attrs.onBlur({ target: camera });
  await c.flushAutoSave();
  assert.equal(c.requests.length, 0);
  input(camera, '推进到人物面部');
  camera.attrs.onCompositionend({ target: camera });
  camera.attrs.onBlur({ target: camera });
  if (c.timers.size) assert.equal([...c.timers.values()][0].delay, 0);
  await c.flushAutoSave();
  assert.equal(c.requests.length, 1);
  assert.equal(c.requests[0].body.data.camera, '推进到人物面部');
});

test('edits made while a save is pending use the returned version and keep the latest input', async () => {
  const { context: c, container } = contextFor();
  c.renderShotSheet(container);
  let finish;
  const shot = plain(c.state.project.shots.find(shot => shot.id === 's1'));
  c.respond = (path, options) => c.requests.length === 1
    ? new Promise(resolve => { finish = () => resolve({ entity: { ...shot, data: { ...shot.data, ...plain(options.body.data) }, currentVersion: 'revision_pending' } }); })
    : { entity: { ...shot, data: { ...shot.data, ...plain(options.body.data) }, currentVersion: 'revision_latest' } };
  const action = control(container, '01-A 画面与动作');
  input(action, '第一次动作');
  const saving = c.flushAutoSave();
  await settle();
  input(action, '保存期间继续写的新动作');
  input(control(container, '01-A 对白'), '甲：新对白。');
  await c.flushAutoSave();
  assert.equal(c.requests.length, 1);
  finish(); await saving; await c.flushAutoSave();
  assert.equal(c.requests.length, 2);
  assert.equal(c.requests[1].body.baseVersion, 'revision_pending');
  assert.equal(c.requests[1].body.data.action, '保存期间继续写的新动作');
  assert.equal(c.requests[1].body.data.dialogue, '甲：新对白。');
  assert.equal(action.value, '保存期间继续写的新动作');
  assert.equal(c.state.project.shots.find(shot => shot.id === 's1').data.action, action.value);
});

test('failed saves retain edits and show a retry, while a version conflict never overwrites current data', async () => {
  const { context: c, container } = contextFor();
  c.renderShotSheet(container);
  const row = rows(container)[0], camera = control(row, '01-A 运镜');
  c.respond = () => { throw new Error('连接中断'); };
  input(camera, '横移跟拍');
  await c.flushAutoSave();
  assert.equal(camera.value, '横移跟拍');
  assert.match(textOf(row), /连接中断/);
  const retry = findButton(row, '重试保存');
  assert.ok(retry);
  c.respond = null;
  await retry.attrs.onClick(); await c.flushAutoSave();
  assert.equal(c.state.project.shots.find(shot => shot.id === 's1').data.camera, '横移跟拍');
  c.respond = () => { throw Object.assign(new Error('该条目已有更新；未覆盖现有编辑。'), { status: 409, details: { code: 'VERSION_CONFLICT' } }); };
  input(camera, '冲突中的新运镜');
  await c.flushAutoSave();
  assert.equal(camera.value, '冲突中的新运镜');
  assert.equal(c.state.project.shots.find(shot => shot.id === 's1').data.camera, '横移跟拍');
  assert.match(textOf(row), /已有更新/);
  assert.ok(c.shotSheetDrafts.get('project_1:s1'));
});

test('duration accepts zero and decimal seconds but never saves empty, negative or non-finite input', async () => {
  const { context: c, container } = contextFor();
  c.renderShotSheet(container);
  const duration = control(container, '01-A 计划时长（秒）');
  for (const value of ['', '-1', 'Infinity', 'invalid']) {
    const before = c.requests.length;
    input(duration, value); await c.flushAutoSave();
    assert.equal(c.requests.length, before, value);
    assert.equal(duration.value, value);
  }
  for (const value of ['0', '2.75']) {
    input(duration, value); await c.flushAutoSave();
    assert.equal(c.requests.at(-1).body.data.duration, Number(value));
    assert.equal(c.state.project.shots.find(shot => shot.id === 's1').data.duration, Number(value));
  }
});

test('pending edits stay attached to their project when the selected project changes', async () => {
  const { context: c, container } = contextFor();
  c.renderShotSheet(container);
  const original = c.state.project, other = { ...fixture(), id: 'project_2' };
  c.projects.set(other.id, other);
  input(control(container, '01-A 对白'), '原作品对白');
  c.state.project = other;
  await c.flushAutoSave();
  assert.equal(c.requests[0].body.projectId, 'project_1');
  assert.equal(c.state.project, other);
  assert.equal(other.shots.find(shot => shot.id === 's1').data.dialogue, '甲：你好。');
  assert.equal(original.shots.find(shot => shot.id === 's1').data.dialogue, '原作品对白');
});

test('different rows save independently and preserve unrelated manual editor draft fields', async () => {
  const { context: c, container } = contextFor();
  const source = c.state.project.shots.find(shot => shot.id === 's1');
  c.drafts.set(source.id, { id: source.id, name: source.name, code: source.code, baseVersion: source.currentVersion, data: { ...plain(source.data), mood: '详情页中尚未保存的情绪' } });
  c.renderShotSheet(container);
  input(control(container, '01-A 运镜'), '向左摇');
  input(control(container, '02-B 画面与动作'), '抬手敲门');
  await c.flushAutoSave();
  assert.equal(c.requests.length, 2);
  assert.deepEqual(c.requests.map(request => request.path).sort(), ['/api/entities/s1', '/api/entities/s2']);
  assert.equal(c.state.project.shots.find(shot => shot.id === 's2').data.action, '抬手敲门');
  assert.equal(c.drafts.get(source.id).data.mood, '详情页中尚未保存的情绪');
  assert.equal(c.drafts.get(source.id).data.camera, '向左摇');
  assert.equal(c.drafts.get(source.id).baseVersion, c.state.project.shots.find(shot => shot.id === source.id).currentVersion);
  assert.ok(c.requests.every(request => !Object.hasOwn(request.body.data, 'mood')));
});

test('leaving the page warns for pending or in-flight table edits and stops warning after a successful save', async () => {
  const { context: c, container } = contextFor();
  c.renderShotSheet(container);
  assert.equal(c.beforeUnload().prevented, false);
  input(control(container, '01-A 运镜'), '慢慢推进');
  assert.equal(c.beforeUnload().prevented, true);
  assert.equal(c.beforeUnload().returnValue, '');
  let finish;
  const source = plain(c.state.project.shots.find(shot => shot.id === 's1'));
  c.respond = (path, options) => new Promise(resolve => { finish = () => resolve({ entity: { ...source, data: { ...source.data, ...plain(options.body.data) }, currentVersion: 'saved_again' } }); });
  const saving = c.flushAutoSave();
  await settle();
  assert.equal(c.shotSheetDrafts.get('project_1:s1').saving, true);
  assert.equal(c.beforeUnload().prevented, true);
  finish(); await saving;
  assert.deepEqual(plain(c.shotSheetDrafts.get('project_1:s1').values), {});
  assert.equal(c.beforeUnload().prevented, false);
  const entry = c.shotSheetDrafts.get('project_1:s1');
  entry.saving = true;
  assert.equal(c.beforeUnload().prevented, true);
  entry.saving = false;
  assert.equal(c.beforeUnload().prevented, false);
});

test('conflict retry compares latest values without writing, then explicitly saves only local fields against the latest version', async () => {
  const { context: c, container, modal } = contextFor();
  c.renderShotSheet(container);
  const row = rows(container)[0], camera = control(row, '01-A 运镜');
  const remote = plain(c.state.project), remoteShot = remote.shots.find(shot => shot.id === 's1');
  Object.assign(remoteShot.data, { camera: '另一页面保存的摇镜', action: '另一页面保存的动作', mood: '另一页面保存的情绪' });
  remoteShot.currentVersion = 'remote_latest';
  c.respond = (path, options) => {
    if (path === '/api/state?projectId=project_1') return { project: remote };
    if (options.body.baseVersion !== remoteShot.currentVersion) throw Object.assign(new Error('该条目已有更新'), { status: 409 });
    return { entity: { ...plain(remoteShot), data: { ...plain(remoteShot.data), ...plain(options.body.data) }, currentVersion: 'confirmed_revision' } };
  };
  input(camera, '本次希望保存的拉远');
  await c.flushAutoSave();
  assert.equal(c.requests.length, 1);
  assert.equal(c.shotSheetDrafts.get('project_1:s1').conflict, true);
  await findButton(row, '重试保存').attrs.onClick();
  assert.equal(c.requests.length, 2);
  assert.deepEqual(c.requests[1], { path: '/api/state?projectId=project_1' });
  assert.match(c.modalTitle, /比较修改/);
  assert.match(textOf(modal), /另一页面保存的摇镜/);
  assert.match(textOf(modal), /本次希望保存的拉远/);
  assert.equal(c.requests.filter(request => request.method === 'PATCH').length, 1);
  assert.equal(c.shotSheetDrafts.get('project_1:s1').baseVersion, 'saved_s1');
  assert.equal(camera.value, '本次希望保存的拉远');
  await findButton(modal, '保存本次修改为新版本').attrs.onClick();
  assert.deepEqual(c.requests.at(-1), { path: '/api/entities/s1', method: 'PATCH', body: {
    projectId: 'project_1', baseVersion: 'remote_latest', data: { camera: '本次希望保存的拉远' },
  } });
  const saved = c.state.project.shots.find(shot => shot.id === 's1');
  assert.equal(saved.currentVersion, 'confirmed_revision');
  assert.equal(saved.data.camera, '本次希望保存的拉远');
  assert.equal(saved.data.action, '另一页面保存的动作');
  assert.equal(saved.data.mood, '另一页面保存的情绪');
  assert.deepEqual(saved.media, remoteShot.media);
  assert.equal(c.beforeUnload().prevented, false);
});

test('saving edits that no longer match the search keeps the visible row count and updated duration until filtering again', async () => {
  const { context: c, container } = contextFor();
  c.search = '晨光';
  c.renderShotSheet(container);
  const row = rows(container)[0], action = control(row, '01-A 画面与动作');
  assert.match(textOf(c.$('#shot-sheet-count')), /1 \/ 4 镜.*4 秒/);
  input(action, '关门坐下');
  input(control(row, '01-A 计划时长（秒）'), '7.5');
  await c.flushAutoSave();
  assert.equal(c.shotSheetRows().length, 0);
  assert.equal(rows(container)[0], row);
  assert.equal(control(row, '01-A 画面与动作'), action);
  assert.match(textOf(c.$('#shot-sheet-count')), /1 \/ 4 镜.*7.5 秒/);
  control(container, '搜索分镜表').attrs.onInput({ target: { value: '晨光' } });
  assert.equal(rows(container).length, 0);
  assert.match(textOf(c.$('#shot-sheet-count')), /0 \/ 4 镜.*0 秒/);
});
