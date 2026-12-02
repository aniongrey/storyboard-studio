import { randomUUID } from 'node:crypto';
import { createVoicePreviewService } from './voice-previews.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

export function createVoiceService({ fish, minimax, doubao, dataDir, previewOptions = {} }) {
  const providers = { fish, minimax, ...(doubao ? { doubao } : {}) };
  const getPreset = id => {
    const preset = fish.publicState().voicePresets.find(item => item.id === id);
    if (!preset) throw fail('所选音色已不存在，请重新选择。', 404);
    return preset;
  };
  const publicState = () => {
    const { voicePresets, ...fishState } = fish.publicState();
    return { providers: { fish: fishState, minimax: minimax.publicState(), ...(doubao ? { doubao: doubao.publicState() } : {}) }, voicePresets: previews ? voicePresets.map(preset => ({ ...preset, preview: previews.state(preset) })) : voicePresets };
  };
  const save = (body = {}) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('语音设置必须是对象。');
    const { provider = 'fish', voicePresets, ...settings } = body;
    if (!Object.hasOwn(providers, provider)) throw fail('未知的语音供应商。');
    if (voicePresets !== undefined && Object.keys(settings).length) throw fail('请分别保存音色库和供应商设置。');
    if (voicePresets !== undefined) fish.save({ voicePresets });
    if (Object.keys(settings).length) providers[provider].save(settings);
    return publicState();
  };
  const fishState = () => {
    const current = fish.publicState();
    return { ...current, voicePresets: publicState().voicePresets.filter(preset => preset.provider === 'fish') };
  };
  const saveFishSettings = (body = {}) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('语音设置必须是对象。');
    const { voicePresets, ...settings } = body;
    if (voicePresets === undefined) fish.save(settings);
    else {
      if (!Array.isArray(voicePresets)) throw fail('音色库必须是数组。');
      const otherPresets = fish.publicState().voicePresets.filter(preset => preset.provider !== 'fish');
      const incoming = voicePresets.filter(preset => !otherPresets.some(existing => existing.id === preset?.id));
      if (incoming.some(preset => preset?.provider && preset.provider !== 'fish')) throw fail('其他供应商音色请使用统一语音设置保存。');
      fish.save({ ...settings, voicePresets: [...incoming, ...otherPresets] });
    }
    return fishState();
  };
  const synthesize = async (body = {}) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('语音合成请求必须是对象。');
    let { text, voicePresetId, provider, voiceId, referenceId, emotion, resourceId, format = 'mp3' } = body;
    if (typeof text !== 'string' || !text.trim()) throw fail('台词文本为空。');
    let preset;
    if (voicePresetId !== undefined) {
      preset = fish.publicState().voicePresets.find(item => item.id === voicePresetId);
      if (!preset) throw fail('所选音色已不存在，请重新选择。', 409);
      if (provider !== undefined && provider !== preset.provider || voiceId !== undefined && voiceId !== preset.voiceId) throw fail('音色与供应商不匹配，请刷新后重新选择。', 409);
      if (resourceId !== undefined && resourceId !== preset.resourceId) throw fail('豆包音色类型不匹配，请刷新后重新选择。', 409);
    }
    provider = preset?.provider || provider || 'fish';
    voiceId = preset?.voiceId || voiceId || referenceId;
    if (!Object.hasOwn(providers, provider)) throw fail('未知的语音供应商。');
    if (!['mp3', 'wav', 'pcm'].includes(format)) throw fail('音频格式必须是 mp3 / wav / pcm。');
    if (provider === 'fish') {
      if (emotion !== undefined && emotion !== '') throw fail('MiniMax 情绪选项不能用于 Fish Audio。');
      if (text.length > 8000) throw fail('Fish Audio 台词文本超过 8,000 字符。');
      if (typeof voiceId !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(voiceId)) throw fail('Fish Audio 音色 ID 无效。');
      return fish.synthesize({ text, referenceId: voiceId, format });
    }
    if (provider === 'doubao') {
      if (emotion !== undefined && emotion !== '') throw fail('MiniMax 情绪选项不能用于豆包语音。');
      return doubao.synthesize({ text, voiceId, resourceId: preset?.resourceId || resourceId || 'seed-icl-2.0', format,
        interpretEmotionTag: body.interpretEmotionTag === true });
    }
    return minimax.synthesize({ text, voiceId, emotion, format });
  };
  const previews = dataDir ? createVoicePreviewService({ dataDir, getPreset, providerState: provider => providers[provider].publicState(), synthesize, ...previewOptions }) : null;
  const presetResponse = id => {
    const current = publicState();
    return { ...current, createdPresetId: id, preset: current.voicePresets.find(item => item.id === id) };
  };
  const createPreset = async (body = {}, { preview, generatePreview = true } = {}) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('音色预设必须是对象。');
    const { name, voiceId, provider = 'fish', note = '', resourceId } = body;
    if (typeof name !== 'string' || !name.trim() || typeof voiceId !== 'string' || !voiceId.trim() || !Object.hasOwn(providers, provider)) throw fail('请填写有效的音色名称、供应商及音色 ID。');
    const current = fish.publicState().voicePresets;
    let preset = current.find(item => item.provider === provider && item.voiceId === voiceId.trim());
    if (preset && provider === 'doubao' && resourceId !== undefined && resourceId !== preset.resourceId) throw fail('该豆包音色已有不同的音色类型，请先核对原记录。', 409);
    if (!preset) {
      const id = body.id ?? `voice_${randomUUID().replaceAll('-', '')}`;
      if (current.some(item => item.id === id)) throw fail('音色预设 ID 已被其他音色占用。', 409);
      fish.save({ voicePresets: [...current, { id, name: name.trim(), voiceId: voiceId.trim(), provider, note, ...(provider === 'doubao' ? { resourceId: resourceId || 'seed-icl-2.0' } : {}) }] });
      preset = getPreset(id);
    }
    if (previews && preview) await previews.importAudio(preset.id, preview);
    else if (previews && generatePreview) await previews.generate(preset.id);
    return presetResponse(preset.id);
  };
  const deletePreset = id => {
    const current = fish.publicState().voicePresets;
    const voicePresets = current.filter(preset => preset.id !== id);
    if (voicePresets.length !== current.length) fish.save({ voicePresets });
    return publicState();
  };
  const generatePreview = async id => { if (!previews) throw fail('本地样音未启用。', 503); await previews.generate(id); return presetResponse(id); };
  const importPreview = async (id, body) => { if (!previews) throw fail('本地样音未启用。', 503); await previews.importAudio(id, body); return presetResponse(id); };
  return { publicState, save, synthesize, fishState, saveFishSettings, createPreset, deletePreset, generatePreview, importPreview, previewFile: id => previews.fileFor(id) };
}
