/**
 * IM 默认模型解析兜底顺序回归（2026-11-24 用户实报：微信消息全 401 身份验证失败
 * ——IM 落到第一个有 key 的供应商，恰是 key 已过期的智谱直连，而用户实际在用
 * 自建网关。桌面端的「上次使用」此前只存 localStorage，主进程看不见）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickImModelDefaults } from './model-defaults.ts';

const PROVIDERS = [
  { id: 'zhipu-old', models: [{ id: 'glm-5.3' }, { id: 'glm-5.4' }] },
  { id: 'gateway', models: [{ id: 'Fundet-CN-V1-flash' }, { id: 'glm-5.3' }] },
];

describe('pickImModelDefaults（IM 默认模型兜底顺序）', () => {
  it('无任何配置 → 第一个有 key 的供应商（旧行为兜底不变）', () => {
    assert.deepEqual(
      pickImModelDefaults({
        savedPid: '', savedModel: '', lastPid: '', lastModel: '',
        providers: PROVIDERS, hasKey: () => true,
      }),
      { providerId: 'zhipu-old', model: 'glm-5.3' },
    );
  });

  it('实报场景：IM 未配置、桌面上次用自建网关 → 跟随上次使用，不再落过期直连', () => {
    assert.deepEqual(
      pickImModelDefaults({
        savedPid: '', savedModel: '',
        lastPid: 'gateway', lastModel: 'Fundet-CN-V1-flash',
        providers: PROVIDERS, hasKey: () => true,
      }),
      { providerId: 'gateway', model: 'Fundet-CN-V1-flash' },
    );
  });

  it('IM 面板显式配置最高优先（key 坏也不静默换供应商，错误可见）', () => {
    assert.deepEqual(
      pickImModelDefaults({
        savedPid: 'zhipu-old', savedModel: 'glm-5.4',
        lastPid: 'gateway', lastModel: 'Fundet-CN-V1-flash',
        providers: PROVIDERS, hasKey: () => true,
      }),
      { providerId: 'zhipu-old', model: 'glm-5.4' },
    );
  });

  it('上次使用的供应商没有 key（被清/失效启发式不采信）→ 回落第一个有 key', () => {
    assert.deepEqual(
      pickImModelDefaults({
        savedPid: '', savedModel: '',
        lastPid: 'gateway', lastModel: 'Fundet-CN-V1-flash',
        providers: PROVIDERS, hasKey: (pid) => pid === 'zhipu-old',
      }),
      { providerId: 'zhipu-old', model: 'glm-5.3' },
    );
  });

  it('上次使用的模型不在该供应商名下 → 用其首个启用模型', () => {
    assert.deepEqual(
      pickImModelDefaults({
        savedPid: '', savedModel: '',
        lastPid: 'gateway', lastModel: 'not-exist',
        providers: PROVIDERS, hasKey: () => true,
      }),
      { providerId: 'gateway', model: 'Fundet-CN-V1-flash' },
    );
  });

  it('savedPid 指向已删除供应商 → 跳过走后续档位', () => {
    assert.deepEqual(
      pickImModelDefaults({
        savedPid: 'gone', savedModel: 'x',
        lastPid: 'gateway', lastModel: 'Fundet-CN-V1-flash',
        providers: PROVIDERS, hasKey: () => true,
      }),
      { providerId: 'gateway', model: 'Fundet-CN-V1-flash' },
    );
  });

  it('没有任何供应商有 key → null（调用方报人话错误）', () => {
    assert.equal(
      pickImModelDefaults({
        savedPid: '', savedModel: '', lastPid: '', lastModel: '',
        providers: PROVIDERS, hasKey: () => false,
      }),
      null,
    );
  });

  it('第一个有 key 的供应商没有模型 → 继续找下一个而非放弃', () => {
    assert.deepEqual(
      pickImModelDefaults({
        savedPid: '', savedModel: '', lastPid: '', lastModel: '',
        providers: [{ id: 'empty', models: [] }, ...PROVIDERS],
        hasKey: () => true,
      }),
      { providerId: 'zhipu-old', model: 'glm-5.3' },
    );
  });
});
