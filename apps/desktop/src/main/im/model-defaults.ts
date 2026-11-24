/**
 * IM 会话默认模型解析（纯逻辑，单测覆盖）。
 *
 * 兜底顺序（2026-11-24 微信 401 实报后重排）：IM 显式配置 → 用户上次在桌面端
 * 使用的供应商（app.lastProviderId，rememberModelChoice 同步来的）→ 第一个有
 * key 的供应商。旧版直接落第三档，「第一个有 key 的」常是历史遗留的过期直连
 * 供应商——IM 消息全变成 401 身份验证失败，且报错只回在 IM 里很难定位。
 */

export interface ProviderLike {
  id: string;
  models: Array<{ id: string; enabled?: boolean }>;
}

export interface ImModelDefaultsInput {
  /** IM 面板显式配置（im.providerId / im.model） */
  savedPid: string;
  savedModel: string;
  /** 桌面端上次使用（app.lastProviderId / app.lastModel） */
  lastPid: string;
  lastModel: string;
  providers: ProviderLike[];
  hasKey: (providerId: string) => boolean;
}

export interface ImModelDefaults {
  providerId: string;
  model: string;
}

function pickModel(
  provider: ProviderLike,
  preferred: string,
): string | null {
  if (preferred && provider.models.some((m) => m.id === preferred)) return preferred;
  return provider.models.find((m) => m.enabled !== false)?.id ?? provider.models[0]?.id ?? null;
}

export function pickImModelDefaults(input: ImModelDefaultsInput): ImModelDefaults | null {
  const { savedPid, savedModel, lastPid, lastModel, providers, hasKey } = input;
  // 显式配置优先：用户在 IM 面板选了什么就用什么（key 坏了也用——错误可见
  // 好过静默换供应商）
  if (savedPid) {
    const p = providers.find((x) => x.id === savedPid);
    if (p) {
      const model = pickModel(p, savedModel);
      if (model) return { providerId: p.id, model };
    }
  }
  // 上次使用的供应商：启发式默认，必须真的有 key 才可信
  if (lastPid) {
    const p = providers.find((x) => x.id === lastPid);
    if (p && hasKey(p.id)) {
      const model = pickModel(p, lastModel);
      if (model) return { providerId: p.id, model };
    }
  }
  // 最后兜底：第一个有 key 且有可用模型的供应商
  for (const p of providers) {
    if (!hasKey(p.id)) continue;
    const model = pickModel(p, '');
    if (model) return { providerId: p.id, model };
  }
  return null;
}
