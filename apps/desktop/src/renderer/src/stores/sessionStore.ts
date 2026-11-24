/**
 * sessionStore — 模块级多会话状态分片（Map<sessionId, slice>）+ useSyncExternalStore。
 *
 * 关键设计：
 * - `initGlobalListeners()` 在 App 启动时调用一次，全局订阅 window.fundet 的
 *   agent:event / interaction 推送，按 sessionId 分发到各自 slice。
 *   多会话并行跑、切换页面不杀后台 turn 全靠这层与 React 树解耦。
 * - 切会话时 `ensureHistory()` 从 IPC 拉 DB 历史重建 items（只建一次）。
 * - 高频事件（text/thinking delta）32ms 合帧通知，低频事件立即通知。
 *
 * slice 内 items 是按时间序的显示项（用户消息 / 助手文本 / 思考 / 工具卡 / 错误卡），
 * 流式文本未 final 时放在 streamingText，由 MessageStream 渲染成临时气泡。
 */
import { useSyncExternalStore } from 'react';
import { friendlyError, friendlyProviderError } from '../../../shared/friendly-error.ts';
import { isComposerTypingRecently } from '../lib/composerTypingActivity';
import { settleRunningThinking } from '../lib/thinkingSettlement';
import { hiddenPlaceholderDbIds, promotableDraftIds } from '../lib/draftPromotion';
import { toast } from '../components/ui/toast';
import { playCompletionChime } from '../lib/chime';
import { pushAgentIntent } from './agentIntents';
import type { AgentEvent, InteractionRequest, UsageSnapshot } from '@fundet/agent-core';
import type { SessionOutboxItem } from '../../../shared/fundet-api.ts';
import type {
  MessageView,
  SessionAttachment,
  SessionCreateInput,
  SessionListItem,
  SessionSendInput,
} from '../../../shared/fundet-api.js';

// ---------------------------------------------------------------------------
// 显示项
// ---------------------------------------------------------------------------

export type DisplayItem =
  | { kind: 'user'; id: string; text: string; createdAt?: number; attachments?: SessionAttachment[] }
  | {
      kind: 'assistant';
      id: string;
      text: string;
      createdAt?: number;
      usage?: { tokenUsage: number; contextTokens: number; costUsd: number };
    }
  | { kind: 'thinking'; id: string; text: string; running: boolean; durationMs?: number; createdAt?: number }
  | {
      kind: 'tool';
      id: string;
      toolName: string;
      input: Record<string, unknown>;
      resultText?: string;
      isError?: boolean;
      done: boolean;
      createdAt?: number;
    }
  | {
      /** 子 agent 任务进度（agent_task_update 实时事件；不落库，历史重建无此卡） */
      kind: 'task';
      id: string;
      taskId: string;
      title: string;
      description?: string;
      summary?: string;
      status: 'running' | 'completed' | 'failed' | 'stopped';
      model?: string | null;
    }
  | { kind: 'error'; id: string; message: string }
  | { kind: 'notice'; id: string; text: string }
  | {
      /** 轮末扫描产物（主进程 turn:artifacts 落库回放 / live push 追加）：
       *  bash/python 等脚本生成的文件，绝对路径。不渲染气泡，只供
       *  lib/generatedFiles.ts 合并进轮末产出卡 */
      kind: 'turnArtifacts';
      id: string;
      paths: string[];
    };

export interface SessionSlice {
  items: DisplayItem[];
  /** 当前未 final 的流式助手文本 */
  streamingText: string;
  isRunning: boolean;
  statusText: string;
  usage: UsageSnapshot;
  pendingInteraction: InteractionRequest | null;
  /** DB 历史是否已重建进 items */
  historyLoaded: boolean;
  /** 历史拉取在途（切进会话 → getSession 返回之间）。与「真空会话」区分：
   *  不在途且 items 为空才是真首页；在途时要显示加载占位，否则切进有历史的
   *  会话会先闪一屏「新对话」品牌页再整块替换（用户实报的跳动） */
  historyLoading: boolean;
  /** 侧栏关注态：turn 在非注视下完成（绿）/ 终态出错（红）；注视即清除 */
  attention: 'done' | 'error' | null;
}

const EMPTY_USAGE: UsageSnapshot = {
  tokenUsage: 0,
  contextTokens: 0,
  contextWindow: 0,
  costUsd: 0,
  outputTokens: 0,
  generationDurationMs: 0,
  generationTimingReliable: true,
};

const EMPTY_SLICE: SessionSlice = {
  items: [],
  streamingText: '',
  isRunning: false,
  statusText: '',
  usage: EMPTY_USAGE,
  pendingInteraction: null,
  historyLoaded: false,
  historyLoading: false,
  attention: null,
};

// ---------------------------------------------------------------------------
// 模块级状态
// ---------------------------------------------------------------------------

const slices = new Map<string, SessionSlice>();
/** sessionId → 该 slice 的订阅者 */
const sliceListeners = new Map<string, Set<() => void>>();
/** 会话列表（sidebar）的订阅者 */
const listListeners = new Set<() => void>();
let sessionList: SessionListItem[] = [];

// ---------------------------------------------------------------------------
// 本地草稿会话（Fundet：新建会话不触 main、不 spawn pi；
// 首条消息 send 时由 main 侧 lazy-create 落 DB + 起进程）
// ---------------------------------------------------------------------------

interface DraftSession {
  item: SessionListItem;
  /** 草稿建会话时选定的 provider（首条消息 lazy-create 的 create 参数用） */
  providerId: string;
}

/** 草稿只活在 renderer 内存：切换/删除都是纯本地操作，无任何 main 侧副作用 */
const drafts = new Map<string, DraftSession>();
/** sidebar 快照：有对话内容的草稿 + DB 会话。空草稿不进列表（对齐 Cindy）。 */
let combinedList: SessionListItem[] = [];

function draftHasDialogue(id: string): boolean {
  const s = slices.get(id);
  return Boolean(s && s.items.length > 0);
}

function rebuildCombinedList(): void {
  // DB 已有同 id 行 = 草稿已落库（prewarm 预落行，或首条消息 lazy-create 完成）：
  // 以 DB 行为准，草稿行不再参与渲染。缺这道闸，首条消息一有内容就是两行
  //（草稿「新对话」+ DB 行），2026-10-20 用户实报。
  const dbIds = new Set(sessionList.map((s) => s.id));
  const visibleDrafts = Array.from(drafts.values())
    .filter((d) => draftHasDialogue(d.item.id) && !dbIds.has(d.item.id))
    .map((d) => d.item);
  // 空草稿的 prewarm 占位行同样不显示：建草稿即预落的零消息行在首条消息
  // 发出前不该出现在侧栏（2026-11-24 用户实报，判定见 lib/draftPromotion）
  const hiddenDbIds = hiddenPlaceholderDbIds({
    draftIds: drafts.keys(),
    hasDialogue: draftHasDialogue,
    dbIds,
  });
  // 置顶段最前（服务端已按 pinned/sortOrder 排好），草稿其次，其余按更新时间
  const pinned = sessionList.filter((s) => s.pinned && !hiddenDbIds.has(s.id));
  const rest = sessionList.filter((s) => !s.pinned && !hiddenDbIds.has(s.id));
  combinedList = [...pinned, ...visibleDrafts, ...rest];
}

function notifyList(): void {
  for (const l of listListeners) l();
}

// ---------------------------------------------------------------------------
// 当前会话 + composer 草稿（模块级）
//
// 它们是「用户的当前位置」，不是 ChatPage 组件的私有状态：进设置页会卸载整个
// ChatPage（路由切换），放组件 state 里等于「去趟设置就把正在聊的会话和没发出去
// 的半句话一起丢掉」。放模块级后路由来回切、面板开关都不受影响。
// ---------------------------------------------------------------------------

let activeSessionId: string | null = null;
const activeSessionListeners = new Set<() => void>();

export function getActiveSessionId(): string | null {
  return activeSessionId;
}

export function setActiveSessionId(sessionId: string | null): void {
  if (activeSessionId === sessionId) return;
  activeSessionId = sessionId;
  for (const l of activeSessionListeners) l();
}

/** 当前会话 id（useSyncExternalStore：路由切换不丢） */
export function useActiveSessionId(): string | null {
  return useSyncExternalStore(
    (cb) => {
      activeSessionListeners.add(cb);
      return () => activeSessionListeners.delete(cb);
    },
    () => activeSessionId,
  );
}

/** composer 草稿（按会话分桶；空串也记，切回同一会话能恢复没发出去的内容） */
const composerDrafts = new Map<string, string>();
const composerListeners = new Set<() => void>();

export function getComposerDraft(sessionId: string | null): string {
  return sessionId ? (composerDrafts.get(sessionId) ?? '') : '';
}

export function setComposerDraft(sessionId: string | null, text: string): void {
  if (!sessionId) return;
  if ((composerDrafts.get(sessionId) ?? '') === text) return;
  if (text) composerDrafts.set(sessionId, text);
  else composerDrafts.delete(sessionId);
  for (const l of composerListeners) l();
}

export function useComposerDraft(sessionId: string | null): string {
  return useSyncExternalStore(
    (cb) => {
      composerListeners.add(cb);
      return () => composerListeners.delete(cb);
    },
    () => getComposerDraft(sessionId),
    () => getComposerDraft(sessionId),
  );
}

/** 乐观更新：立即改本地会话列表某个字段（不等服务器回包）——权限/模型
 *  切换的 chip 标签即时更新（用户实报 toast 弹了但标签不变，2026-10-04） */
export function patchSessionInList(sessionId: string, patch: Partial<SessionListItem>): void {
  sessionList = sessionList.map((s) => (s.id === sessionId ? { ...s, ...patch } : s));
  rebuildCombinedList();
  notifyList();
}

/** 删除会话的乐观更新：立即从列表移除（主进程清 DB/杀进程/删快照仓均后台异步，
 *  不再等 invoke 返回——删除卡顿的渲染层半边，2026-10-07）。连带清会话级内存态
 *  防有界泄漏。 */
export function removeSessionFromList(sessionId: string): void {
  sessionList = sessionList.filter((s) => s.id !== sessionId);
  if (drafts.has(sessionId)) drafts.delete(sessionId);
  slices.delete(sessionId);
  outboxBySession.delete(sessionId);
  autoAllowTools.delete(sessionId);
  userAborts.delete(sessionId);
  rebuildCombinedList();
  notifyList();
}

/** 任意 slice 变化的订阅者（sidebar 呼吸点等跨会话视图用） */
const anyListeners = new Set<() => void>();
/** 运行中 sessionId 集合快照（useSyncExternalStore 需要引用稳定） */
let runningSnapshot: ReadonlySet<string> = new Set();
/** 侧栏关注态快照（sessionId → done/error）；与 runningSnapshot 同点重算 */
let attentionSnapshot: ReadonlyMap<string, 'done' | 'error'> = new Map();
/** 当前注视（打开）的会话：其 turn 完成不打未读标记 */
let focusedSessionId: string | null = null;

/** 「本会话总允许」工具白名单（pi 的 permission decision 只认 allow/deny，
 *  会话级规则由 renderer 侧自动放行实现） */
const autoAllowTools = new Map<string, Set<string>>();

// ---------------------------------------------------------------------------
// 会话待发队列（durable outbox）：排队/自动重试全在主进程（SQLite 持久），
// 渲染层只持快照视图（onOutboxChanged push + 初载），不拥有定时器。
// ---------------------------------------------------------------------------

/** sessionId → 未终态 outbox 条目快照（cancelled/succeeded 不展示） */
const outboxBySession = new Map<string, SessionOutboxItem[]>();
const EMPTY_OUTBOX_ITEMS: SessionOutboxItem[] = [];

export function getOutboxItems(sessionId: string): SessionOutboxItem[] {
  // 引用稳定（内存批回归热修）：空队列必须返回同一个空数组——useSyncExternalStore
  // 按对象身份判变化，每次新建 [] 会被判定永变 → Maximum update depth exceeded
  return outboxBySession.get(sessionId) ?? EMPTY_OUTBOX_ITEMS;
}

export function useSessionOutbox(sessionId: string | null): SessionOutboxItem[] {
  return useSyncExternalStore(
    (cb) => {
      if (!sessionId) return () => undefined;
      let set = sliceListeners.get(sessionId);
      if (!set) {
        set = new Set();
        sliceListeners.set(sessionId, set);
      }
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    },
    () => (sessionId ? getOutboxItems(sessionId) : EMPTY_OUTBOX),
  );
}
const EMPTY_OUTBOX: SessionOutboxItem[] = [];

function setOutboxItems(sessionId: string, items: SessionOutboxItem[]): void {
  const visible = items.filter((i) => i.state !== 'cancelled');
  outboxBySession.set(sessionId, visible);
  notifySlice(sessionId);
}

/** 手动重试 failed/outcome_unknown 队首；outcome_unknown 由调用方先确认。 */
export async function retryOutboxItem(sessionId: string, id: string): Promise<void> {
  try {
    setOutboxItems(sessionId, await window.fundet.retryOutbox(sessionId, id));
  } catch (err) {
    toast.error(`重试失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 移除未发送条目（队列 chip 的 ×）。 */
export async function removeOutboxItem(sessionId: string, id: string): Promise<void> {
  try {
    setOutboxItems(sessionId, await window.fundet.removeOutbox(sessionId, id));
  } catch (err) {
    toast.error(`移除失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadAllOutbox(): Promise<void> {
  try {
    const items = await window.fundet.listOutbox();
    const bySession = new Map<string, SessionOutboxItem[]>();
    for (const item of items) {
      const list = bySession.get(item.sessionId) ?? [];
      list.push(item);
      bySession.set(item.sessionId, list);
    }
    for (const [sessionId, list] of bySession) setOutboxItems(sessionId, list);
  } catch {
    /* outbox 不可用时静默退化为无队列视图 */
  }
}

let idSeq = 0;
function nextId(prefix: string): string {
  return `${prefix}-${++idSeq}`;
}

function getSlice(sessionId: string): SessionSlice {
  return slices.get(sessionId) ?? EMPTY_SLICE;
}

function notifySlice(sessionId: string): void {
  for (const l of sliceListeners.get(sessionId) ?? []) l();
  notifyAny();
}

/** 重算运行中集合与关注态快照并通知跨会话视图 */
function notifyAny(): void {
  const nextRunning = new Set<string>();
  const nextAttention = new Map<string, 'done' | 'error'>();
  for (const [id, s] of slices) {
    if (s.isRunning) nextRunning.add(id);
    if (s.attention) nextAttention.set(id, s.attention);
  }
  // 成员不变时保留旧快照对象：useSyncExternalStore 按对象身份比较，后台会话的
  // 32ms 合帧每次换新 Set/Map 会把 ChatPage/Sidebar 全量重渲染（多会话并流时的
  // 打字卡顿放大器，Cindy #5a5004446 同病）。徽章 IPC 同只在真正变化时发送。
  const sameRunning =
    runningSnapshot.size === nextRunning.size && [...nextRunning].every((id) => runningSnapshot.has(id));
  const sameAttention =
    attentionSnapshot.size === nextAttention.size &&
    [...nextAttention].every(([id, v]) => attentionSnapshot.get(id) === v);
  if (!sameRunning) runningSnapshot = nextRunning;
  if (!sameAttention) attentionSnapshot = nextAttention;
  if (!sameRunning) window.fundet?.setRunningBadge?.(nextRunning.size);
  for (const l of anyListeners) l();
}

function patchSlice(sessionId: string, patch: Partial<SessionSlice>): void {
  slices.set(sessionId, { ...getSlice(sessionId), ...patch });
}

function appendItem(sessionId: string, item: DisplayItem): void {
  const s = getSlice(sessionId);
  patchSlice(sessionId, { items: [...s.items, item] });
}

function updateItem(sessionId: string, id: string, patch: Partial<DisplayItem>): void {
  const s = getSlice(sessionId);
  patchSlice(sessionId, {
    items: s.items.map((it) => (it.id === id ? ({ ...it, ...patch } as DisplayItem) : it)),
  });
}

// ---------------------------------------------------------------------------
// 事件节流：text / thinking delta 走 32ms 帧级批量通知（对齐 Cindy
// TEXT_DELTA_BATCH_INTERVAL_MS），其余立即。状态写入始终同步，节流只压通知频率。
// ---------------------------------------------------------------------------

const pendingFlush = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const FLUSH_MS = 32;
// 打字优先（Cindy #5a5004446）：用户输入期间合帧拉长，键盘响应优先于流式刷新粒度。
// 延迟在定时器装填时决定：打字窗口内的后续 tick 最多再等 250ms，窗口过期后恢复 32ms。
const TYPING_FLUSH_MS = 250;

function scheduleFlush(sessionId: string): void {
  pendingFlush.add(sessionId);
  if (flushTimer) return;
  flushTimer = setTimeout(
    () => {
      flushTimer = null;
      const targets = [...pendingFlush];
      pendingFlush.clear();
      for (const id of targets) notifySlice(id);
    },
    isComposerTypingRecently() ? TYPING_FLUSH_MS : FLUSH_MS,
  );
}

// ---------------------------------------------------------------------------
// AgentEvent → slice 归约
// ---------------------------------------------------------------------------

function applyEvent(sessionId: string, event: AgentEvent): 'immediate' | 'throttled' {
  // 自动化隔离会话（auto- 前缀）无 UI 展示：直接丢弃事件，避免为它建孤儿
  // slice（每次定时任务一个，永不清理的内存泄漏；主进程侧已落库可溯源）
  if (sessionId.startsWith('auto-')) return 'immediate';
  const s = getSlice(sessionId);
  switch (event.type) {
    case 'text': {
      const data = event.data as { text?: string; isFinal?: boolean };
      if (data.isFinal) {
        // 整条消息全文校准：封口成 assistant 项，清空流式缓冲
        const items = data.text
          ? [
              ...s.items,
              {
                kind: 'assistant' as const,
                id: nextId('a'),
                text: data.text,
                createdAt: Date.now(),
              },
            ]
          : s.items;
        patchSlice(sessionId, { items, streamingText: '' });
        return 'immediate';
      }
      if (data.text) {
        patchSlice(sessionId, { streamingText: s.streamingText + data.text });
        return 'throttled';
      }
      return 'throttled';
    }

    case 'thinking': {
      const data = event.data as {
        stage?: string;
        blockId?: string;
        text?: string;
        durationMs?: number;
      };
      const blockId = data.blockId || 'think';
      const existing = s.items.find((it) => it.kind === 'thinking' && it.id === blockId);
      if (data.stage === 'start') {
        if (!existing) {
          appendItem(sessionId, { kind: 'thinking', id: blockId, text: '', running: true, createdAt: Date.now() });
        }
        return 'immediate';
      }
      if (data.stage === 'delta' && data.text) {
        if (existing && existing.kind === 'thinking') {
          updateItem(sessionId, blockId, { text: existing.text + data.text });
        } else {
          appendItem(sessionId, { kind: 'thinking', id: blockId, text: data.text, running: true, createdAt: Date.now() });
        }
        return 'throttled';
      }
      if (data.stage === 'final') {
        if (existing) {
          updateItem(sessionId, blockId, {
            text: data.text ?? (existing.kind === 'thinking' ? existing.text : ''),
            running: false,
            durationMs: data.durationMs,
          });
        } else if (data.text) {
          appendItem(sessionId, {
            kind: 'thinking',
            id: blockId,
            text: data.text,
            running: false,
            durationMs: data.durationMs,
            createdAt: Date.now(),
          });
        }
        return 'immediate';
      }
      if (data.stage === 'redacted') {
        if (existing) updateItem(sessionId, blockId, { text: '[思考内容已隐藏]', running: false });
        else appendItem(sessionId, { kind: 'thinking', id: blockId, text: '[思考内容已隐藏]', running: false });
        return 'immediate';
      }
      return 'throttled';
    }

    case 'tool_use': {
      const data = event.data as { toolUseId?: string; toolName?: string; input?: unknown };
      appendItem(sessionId, {
        kind: 'tool',
        id: data.toolUseId || nextId('t'),
        toolName: data.toolName || 'tool',
        input: (data.input ?? {}) as Record<string, unknown>,
        done: false,
        createdAt: Date.now(),
      });
      return 'immediate';
    }

    case 'agent_task_update': {
      const data = event.data as {
        taskId?: string;
        status?: 'running' | 'completed' | 'failed' | 'stopped';
        title?: string;
        description?: string;
        summary?: string;
        model?: string | null;
      };
      if (!data.taskId) return 'immediate';
      const id = `task-${data.taskId}`;
      const existing = s.items.find((it) => it.kind === 'task' && it.id === id);
      if (existing && existing.kind === 'task') {
        updateItem(sessionId, id, {
          title: data.title ?? existing.title,
          description: data.description ?? existing.description,
          summary: data.summary ?? existing.summary,
          status: data.status ?? existing.status,
          model: data.model !== undefined ? data.model : existing.model,
        });
      } else {
        appendItem(sessionId, {
          kind: 'task',
          id,
          taskId: data.taskId,
          title: data.title || '子任务',
          description: data.description,
          summary: data.summary,
          status: data.status ?? 'running',
          model: data.model,
        });
      }
      return 'immediate';
    }

    case 'tool_result_full': {
      const data = event.data as { toolUseId?: string; fullText?: string; isError?: boolean };
      if (data.toolUseId) {
        updateItem(sessionId, data.toolUseId, {
          resultText: data.fullText || '',
          isError: data.isError === true,
          done: true,
        });
      }
      return 'immediate';
    }

    case 'tool_result': {
      const data = event.data as { summary?: string; toolUseIds?: string[] };
      for (const id of data.toolUseIds ?? []) {
        const it = s.items.find((x) => x.kind === 'tool' && x.id === id);
        // tool_result_full 已带全文时保留，这里只兜底标 done
        if (it && it.kind === 'tool' && !it.done) updateItem(sessionId, id, { done: true });
      }
      return 'immediate';
    }

    case 'status': {
      const data = event.data as Partial<UsageSnapshot> & { status?: string; isRunning?: boolean };
      const wasRunning = s.isRunning;
      patchSlice(sessionId, {
        items: data.isRunning === false ? settleRunningThinking(s.items) : s.items,
        statusText: data.status ?? s.statusText,
        isRunning: data.isRunning ?? s.isRunning,
        usage: {
          tokenUsage: data.tokenUsage ?? s.usage.tokenUsage,
          contextTokens: data.contextTokens ?? s.usage.contextTokens,
          contextWindow: data.contextWindow ?? s.usage.contextWindow,
          costUsd: data.costUsd ?? s.usage.costUsd,
          // 运行态 TPS 三件套（Cindy 口径：速率=输出生成 token ÷ 生成时长）
          outputTokens: data.outputTokens ?? s.usage.outputTokens,
          generationDurationMs: data.generationDurationMs ?? s.usage.generationDurationMs,
          generationTimingReliable: data.generationTimingReliable ?? s.usage.generationTimingReliable,
        },
      });
      // 运行中的心跳刷新帧（isRunning true→true，携带 usage/TPS）走合帧队列：
      // pi 心跳采样会连续发这类帧，即时通知等于绕过 32ms 合帧白做（Cindy
      // #5a5004446 同构）。轮次起落（false→true / true→false）保持即时——
      // 运行态切换的 UI 反馈不能等。
      if (data.isRunning === true && wasRunning === true) return 'throttled';
      return 'immediate';
    }

    case 'done': {
      // 兜底：万一有没有 final 校准的残留流式文本，封口别丢
      let items = s.streamingText
        ? [
            ...s.items,
            {
              kind: 'assistant' as const,
              id: nextId('a'),
              text: s.streamingText,
              createdAt: Date.now(),
            },
          ]
        : s.items;
      const usageSnap = {
        tokenUsage: s.usage.tokenUsage,
        contextTokens: s.usage.contextTokens,
        costUsd: s.usage.costUsd,
      };
      let lastAi = -1;
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kind === 'assistant') {
          lastAi = i;
          break;
        }
      }
      const lastItem = lastAi >= 0 ? items[lastAi] : undefined;
      if (lastItem?.kind === 'assistant') {
        const next = items.slice();
        next[lastAi] = { ...lastItem, usage: usageSnap };
        items = next;
      }
      patchSlice(sessionId, {
        items: settleRunningThinking(items),
        streamingText: '',
        isRunning: false,
        statusText: 'Done',
        // 注视中的会话完成不打未读；先前 error 被成功的下一轮覆盖
        attention: sessionId === focusedSessionId ? null : 'done',
      });
      userAborts.delete(sessionId);
      void refreshSessionList();
      return 'immediate';
    }

    case 'error': {
      const data = event.data as { message?: string; isTerminal?: boolean; willRetry?: boolean };
      const terminal = data.isTerminal ?? data.willRetry !== true;
      const message = friendlyProviderError(data.message || '未知错误');
      // 用户主动停止后的 abort 类「错误」是正常中断：中性提示、不打错误卡、
      // 不自动重试、不标未读 error（2026-10-09 用户实报对齐 Cindy）
      if (terminal && userAborts.delete(sessionId) && isAbortLike(message)) {
        appendItem(sessionId, { kind: 'notice', id: nextId('n'), text: '已停止' });
        patchSlice(sessionId, { items: settleRunningThinking(getSlice(sessionId).items), isRunning: false, streamingText: '', attention: null });
        return 'immediate';
      }
      userAborts.delete(sessionId);
      const s0 = getSlice(sessionId);
      if (terminal) {
        // 终态错误卡每轮只保留一张：重复错误替换末尾卡片文案（对齐 Cindy「终态错误横幅只弹一次」）
        const last = s0.items[s0.items.length - 1];
        if (last && last.kind === 'error') {
          const items = s0.items.slice();
          items[items.length - 1] = { ...last, message };
          patchSlice(sessionId, { items: settleRunningThinking(items), streamingText: '', isRunning: false, attention: 'error' });
        } else {
          appendItem(sessionId, { kind: 'error', id: nextId('e'), message });
          patchSlice(sessionId, { items: settleRunningThinking(getSlice(sessionId).items), isRunning: false, streamingText: '', attention: 'error' });
        }
        // 自动重试已由主进程 outbox 接管（带 nextAttemptAt 快照 + 3 次封顶）；
        // 渲染层只保留终态错误卡作轮记录，重试入口在队列 chip。
      } else {
        // 瞬时重试提示原地更新（1/3 → 2/3 不堆多条）
        const last = s0.items[s0.items.length - 1];
        if (last && last.kind === 'notice') {
          const items = s0.items.slice();
          items[items.length - 1] = { ...last, text: message };
          patchSlice(sessionId, { items });
        } else {
          appendItem(sessionId, { kind: 'notice', id: nextId('n'), text: message });
        }
      }
      return 'immediate';
    }

    case 'compact_boundary': {
      appendItem(sessionId, { kind: 'notice', id: nextId('n'), text: '上下文已压缩' });
      return 'immediate';
    }

    default:
      return 'immediate';
  }
}

// ---------------------------------------------------------------------------
// 全局监听器（App 启动装一次）
// ---------------------------------------------------------------------------

let listenersInstalled = false;

export function initGlobalListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;

  window.fundet.onAgentEvent(({ sessionId, event }) => {
    const mode = applyEvent(sessionId, event);
    if (mode === 'immediate') {
      pendingFlush.delete(sessionId);
      notifySlice(sessionId);
    } else {
      scheduleFlush(sessionId);
    }
  });

  // 主进程侧的兜底恢复（abort 复核 / stall 看门狗）会把卡死会话 close 掉。
  // 不订阅这个事件的话 isRunning 恒 true：停止按钮点了没反应、UI 永久转圈。
  window.fundet.onStatusChanged(({ sessionId, status }) => {
    if (status !== 'closed' && status !== 'error') return;
    const s = getSlice(sessionId);
    const items = settleRunningThinking(s.items);
    if (!s.isRunning && !s.pendingInteraction && items === s.items) return;
    patchSlice(sessionId, {
      items,
      isRunning: false,
      streamingText: '',
      statusText: '',
      pendingInteraction: null,
      attention: 'error',
    });
    appendItem(sessionId, {
      kind: 'notice',
      id: nextId('n'),
      text: '会话连接已重置，重新发送即可继续。',
    });
    notifySlice(sessionId);
    void refreshSessionList();
  });

  // 主进程 outbox 快照：队列 chip / 自动重试倒计时 / failed·outcome_unknown 重试入口
  window.fundet.onOutboxChanged(({ sessionId, items }) => {
    setOutboxItems(sessionId, items);
  });
  void loadAllOutbox();

  window.fundet.onInteractionRequest(({ sessionId, request }) => {
    // 「本会话总允许」命中：直接自动放行，不弹卡
    if (request.kind === 'permission' && autoAllowTools.get(sessionId)?.has(request.toolName)) {
      void window.fundet.resolveInteraction(request.requestId, {
        kind: 'permission',
        behavior: 'allow',
      });
      return;
    }
    patchSlice(sessionId, { pendingInteraction: request });
    notifySlice(sessionId);
  });

  window.fundet.onInteractionDismissed(({ sessionId, requestId }) => {
    const s = getSlice(sessionId);
    if (s.pendingInteraction?.requestId === requestId) {
      patchSlice(sessionId, { pendingInteraction: null });
      notifySlice(sessionId);
    }
  });

  // 重启后补拉悬挂的审批（10 分钟兜底超时前仍有效）
  void window.fundet.getPendingInteractions().then((pending) => {
    for (const { sessionId, request } of pending) {
      patchSlice(sessionId, { pendingInteraction: request });
      notifySlice(sessionId);
    }
  });

  void refreshSessionList();
  window.fundet.onSessionListChanged(() => {
    void refreshSessionList();
  });
  // 完成提醒提示音（主窗渲染层播放；主进程已按开关与失焦态门控并节流）
  window.fundet.onNotifyChime(() => playCompletionChime());

  // 跨路由 agent 意图（2026-11-24 修复）：桌宠/系统通知的点击事件此前只挂在
  // ChatPage 上，停在设置页时无人接收。这里全局捕获进中转 store；会话切换是
  // store 层能力当场做掉，其余由 ChatPage 消费、main.tsx 负责导航回聊天页。
  window.fundet.onPetScreenshot?.((payload) => {
    if (payload?.base64) pushAgentIntent({ type: 'pet-screenshot', base64: payload.base64 });
  });
  window.fundet.onPetNewChat?.(() => {
    pushAgentIntent({ type: 'pet-new-chat' });
  });
  window.fundet.onNotifyOpenSession?.(({ sessionId }) => {
    if (!sessionId) return;
    markSessionSeen(sessionId);
    setActiveSessionId(sessionId);
    pushAgentIntent({ type: 'notify-open-session', sessionId });
  });
}

// ---------------------------------------------------------------------------
// 会话列表（sidebar）
// ---------------------------------------------------------------------------

export async function refreshSessionList(): Promise<void> {
  try {
    sessionList = await window.fundet.listSessions();
    // 草稿转正：首条消息派发后 DB 行已存在（并被自动标题改名），同 id 草稿必须
    // 摘掉，否则侧栏同 id 两行（草稿「新对话」+ DB「你好」）；isDraftSession 也会
    // 永远为 true，弹窗/分叉/回滚入口全被误禁。0.3.48 outbox 批丢了 pending 版
    // 本的 drafts.delete，2026-10-20 用户实报。
    dropPromotedDrafts(sessionList);
    rebuildCombinedList();
    notifyList();
  } catch {
    // 列表拉取失败不致命，保持旧值
  }
}

/** DB 列表为权威：有对话内容的草稿一旦同名落库，就地摘除（纯判定见 lib/draftPromotion） */
function dropPromotedDrafts(rows: SessionListItem[]): void {
  const dbIds = new Set(rows.map((r) => r.id));
  const promoted = promotableDraftIds({
    draftIds: drafts.keys(),
    hasDialogue: draftHasDialogue,
    dbIds,
  });
  for (const id of promoted) {
    drafts.delete(id);
    // 草稿转正后历史由 DB 承担；slice 保留（直播态不能重建，覆盖会丢流式内容）
  }
}

export function useSessionList(): SessionListItem[] {
  return useSyncExternalStore(
    (cb) => {
      listListeners.add(cb);
      return () => listListeners.delete(cb);
    },
    () => combinedList,
  );
}

/** 正在跑 turn 的 sessionId 集合（sidebar 呼吸点） */
export function useRunningIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    (cb) => {
      anyListeners.add(cb);
      return () => anyListeners.delete(cb);
    },
    () => runningSnapshot,
  );
}

/** 侧栏关注态（sessionId → done 未读绿 / error 红）；ChatPage 切会话时 markSessionSeen */
export function useSessionAttentionMap(): ReadonlyMap<string, 'done' | 'error'> {
  return useSyncExternalStore(
    (cb) => {
      anyListeners.add(cb);
      return () => anyListeners.delete(cb);
    },
    () => attentionSnapshot,
  );
}

/** 注视会话（切进即看）：清未读关注态；此后该会话 turn 完成不再打标 */
export function markSessionSeen(sessionId: string | null): void {
  focusedSessionId = sessionId;
  if (!sessionId) return;
  const s = slices.get(sessionId);
  if (s?.attention) {
    patchSlice(sessionId, { attention: null });
    notifyAny();
  }
}

/** 当前注视会话（prop 链路之外的读取方用，如 MessageStream 的入场账本清理） */
export function getFocusedSessionId(): string | null {
  return focusedSessionId;
}

// ---------------------------------------------------------------------------
// 对外 hook 与动作
// ---------------------------------------------------------------------------

export function useSessionSlice(sessionId: string | null): SessionSlice {
  return useSyncExternalStore(
    (cb) => {
      if (!sessionId) return () => undefined;
      let set = sliceListeners.get(sessionId);
      if (!set) {
        set = new Set();
        sliceListeners.set(sessionId, set);
      }
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    },
    () => (sessionId ? getSlice(sessionId) : EMPTY_SLICE),
  );
}

/** 切进会话时调用：首次从 DB 重建历史 items（直播中不重建，避免覆盖流式态） */
export async function ensureHistory(sessionId: string): Promise<void> {
  // 草稿在 DB 里没有行，纯本地，不触 main
  if (drafts.has(sessionId)) return;
  const s = getSlice(sessionId);
  if (s.historyLoaded) return;
  // 标记前置，防止并发重复拉取；historyLoading 让 UI 显示占位而不是「新对话首页」
  patchSlice(sessionId, { historyLoaded: true, historyLoading: true });
  notifySlice(sessionId);
  try {
    const detail = await window.fundet.getSession(sessionId);
    if (!detail) {
      patchSlice(sessionId, { historyLoading: false });
      notifySlice(sessionId);
      return;
    }
    const current = getSlice(sessionId);
    // 等待期间已有直播事件进来（流式/审批中），跳过重建以免覆盖
    if (current.items.length > 0 || current.isRunning) {
      patchSlice(sessionId, { historyLoading: false });
      notifySlice(sessionId);
      return;
    }
    patchSlice(sessionId, { items: rebuildItems(detail.messages), historyLoading: false });
    notifySlice(sessionId);
  } catch {
    // 拉取失败：保持空，下次切回重试
    patchSlice(sessionId, { historyLoaded: false, historyLoading: false });
    notifySlice(sessionId);
  }
}

/**
 * 轮末扫描产物 live 追加（turn:artifacts push → 轮末产出卡实时更新）。
 * 会话尚未在 UI 展开时跳过：不建只含一条产物的孤儿 slice（会挡住
 * ensureHistory 的空态判定）——落库行在切进会话时由 rebuildItems 重建。
 */
export function appendTurnArtifacts(sessionId: string, paths: string[]): void {
  if (sessionId.startsWith('auto-') || paths.length === 0) return;
  const s = slices.get(sessionId);
  if (!s || s.items.length === 0) return;
  appendItem(sessionId, { kind: 'turnArtifacts', id: nextId('ta'), paths });
  notifySlice(sessionId);
}

/** DB messages → 显示项（content 为 JSON 字符串，形状见 main/db/messages.ts） */
function rebuildItems(messages: MessageView[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  for (const m of messages) {
    let content: unknown;
    try {
      content = JSON.parse(m.content);
    } catch {
      continue;
    }
    const c = content as Record<string, unknown>;
    switch (m.role) {
      case 'user':
        if (typeof c.text === 'string') {
          const attachments = Array.isArray(c.attachments)
            ? (c.attachments as SessionAttachment[])
            : undefined;
          items.push({
            kind: 'user',
            id: m.id,
            text: c.text,
            createdAt: m.createdAt,
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
          });
        }
        break;
      case 'assistant':
        if (typeof c.text === 'string') {
          items.push({ kind: 'assistant', id: m.id, text: c.text, createdAt: m.createdAt });
        }
        break;
      case 'thinking':
        if (typeof c.text === 'string') {
          items.push({ kind: 'thinking', id: m.id, text: c.text, running: false, createdAt: m.createdAt });
        }
        break;
      case 'tool': {
        const kind = c.kind as string;
        const data = (c.data ?? {}) as Record<string, unknown>;
        if (kind === 'tool_use') {
          items.push({
            kind: 'tool',
            id: (data.toolUseId as string) || m.id,
            toolName: (data.toolName as string) || 'tool',
            input: (data.input ?? {}) as Record<string, unknown>,
            done: false,
            createdAt: m.createdAt,
          });
        } else if (kind === 'tool_result_full') {
          // 全文结果：挂回对应工具卡（知识库引用角标重载后仍可点的前提；
          // 0.3.6 前未落库此事件——存量会话的【n】重载后仍是纯文本）
          const tid = data.toolUseId as string | undefined;
          const it = tid ? items.find((x) => x.kind === 'tool' && x.id === tid) : undefined;
          if (it && it.kind === 'tool') {
            Object.assign(it, {
              resultText: (data.fullText as string) || '',
              isError: data.isError === true,
              done: true,
            });
          }
        } else if (kind === 'tool_result') {
          // 历史里只有 summary 没有全文：把对应工具卡标 done
          for (const id of (data.toolUseIds as string[]) ?? []) {
            const it = items.find((x) => x.kind === 'tool' && x.id === id);
            if (it && it.kind === 'tool' && !it.done) {
              Object.assign(it, { done: true });
            }
          }
        }
        break;
      }
      case 'error':
        items.push({
          kind: 'error',
          id: m.id,
          message: (c.message as string) || '未知错误',
        });
        break;
      case 'turn_artifacts': {
        // 轮末扫描产物（register.ts captureAndPushTurnArtifacts 落库）：
        // 重建为 turnArtifacts 条目进轮末产出卡，不渲染气泡
        if (Array.isArray(c.paths) && c.paths.every((p) => typeof p === 'string')) {
          items.push({ kind: 'turnArtifacts', id: m.id, paths: c.paths as string[] });
        }
        break;
      }
      default:
        break; // done 等不落显示
    }
  }
  return items;
}

/**
 * 发送消息：走主进程 durable outbox（排队/自动重试持久化）。
 * 乐观气泡用预生成 userMessageId 作 id——与主进程幂等落库的 user 行同 id，
 * 历史重建（rebuildItems 按 m.id）天然去重。返回 false = 入队失败（调用方
 * 应恢复 composer 草稿），错误详情已就地展示。
 */
export async function sendMessage(
  sessionId: string,
  text: string,
  create?: SessionCreateInput,
  attachments?: SessionAttachment[],
): Promise<boolean> {
  const userMessageId = crypto.randomUUID();
  appendItem(sessionId, {
    kind: 'user',
    id: userMessageId,
    text,
    createdAt: Date.now(),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
  });
  // 用户正在与会话交互：清关注态（空闲首发立即派发；忙时排队等轮末）
  patchSlice(sessionId, { isRunning: true, statusText: 'Working…', attention: null });
  notifySlice(sessionId);
  if (drafts.has(sessionId)) {
    rebuildCombinedList();
    notifyList();
  }
  try {
    const item = await window.fundet.enqueueOutbox({
      sessionId,
      text,
      create,
      attachments,
      userMessageId,
    });
    setOutboxItems(sessionId, [
      ...getOutboxItems(sessionId).filter((i) => i.id !== item.id),
      item,
    ]);
    return true;
  } catch (err) {
    // 入队失败：摘乐观气泡（错误卡自带原文可查），交还草稿
    const s = getSlice(sessionId);
    patchSlice(sessionId, {
      items: s.items.filter((it) => it.id !== userMessageId),
      isRunning: s.items.some((it) => it.id === userMessageId) ? false : s.isRunning,
    });
    appendItem(sessionId, {
      kind: 'error',
      id: nextId('e'),
      message: `发送失败：${friendlyError(err instanceof Error ? err.message : String(err))}`,
    });
    patchSlice(sessionId, { isRunning: false });
    notifySlice(sessionId);
    if (drafts.has(sessionId)) {
      rebuildCombinedList();
      notifyList();
    }
    return false;
  }
}

/**
 * 终态错误卡「重新发送」（旧版错误/非 outbox 轮的兜底通道）：原文已在库里，
 * 不重插用户气泡，retry:true 跳过重复插入。新发送的自动/手动重试由 outbox 承担。
 */
export async function resendTurn(
  sessionId: string,
  text: string,
  create?: SessionCreateInput,
  attachments?: SessionAttachment[],
): Promise<void> {
  patchSlice(sessionId, { isRunning: true, statusText: 'Working…', attention: null });
  notifySlice(sessionId);
  try {
    const result = await window.fundet.sendMessage({ sessionId, text, create, attachments, retry: true });
    if (result.accepted) {
      void refreshSessionList();
    } else {
      appendItem(sessionId, {
        kind: 'error',
        id: nextId('e'),
        message: `发送未接受：${result.reason ?? '未知原因'}`,
      });
      patchSlice(sessionId, { isRunning: false });
      notifySlice(sessionId);
    }
  } catch (err) {
    appendItem(sessionId, {
      kind: 'error',
      id: nextId('e'),
      message: `重新发送失败：${friendlyError(err instanceof Error ? err.message : String(err))}`,
    });
    patchSlice(sessionId, { isRunning: false });
    notifySlice(sessionId);
  }
}

/** 用户主动停止标记（abort 类错误渲染为中性「已停止」而非错误卡，对齐 Cindy） */
const userAborts = new Set<string>();
const isAbortLike = (message: string): boolean => /abort/i.test(message);

export async function abortSession(sessionId: string): Promise<void> {
  // 即时反馈：pi 侧若卡死，abort RPC 要等主进程复核兜底（约 15s）才真正收口，
  // 期间不能让「正在中断」看起来像没点到。停止同时取消未发送的排队条目
  //（sending 行打取消标记，随 abort 终态在 outbox 收口）。
  userAborts.add(sessionId);
  patchSlice(sessionId, { statusText: '正在中断…' });
  notifySlice(sessionId);
  void window.fundet
    .cancelAllOutbox(sessionId)
    .then((items) => setOutboxItems(sessionId, items))
    .catch(() => undefined);
  await window.fundet.abortSession(sessionId);
}

/** 删除某条 AI 回复所在轮的中间过程 + 该回复；其后的消息保留。 */
export async function deleteAssistantTurn(sessionId: string, assistantId: string): Promise<void> {
  const s = getSlice(sessionId);
  const idx = s.items.findIndex((it) => it.kind === 'assistant' && it.id === assistantId);
  if (idx < 0) return;
  let from = idx;
  for (let i = idx - 1; i >= 0; i--) {
    if (s.items[i].kind === 'user') {
      from = i + 1;
      break;
    }
    if (i === 0) from = 0;
  }
  const target = s.items[idx];
  const afterUser = from > 0 ? s.items[from - 1] : null;
  const afterTs = afterUser && 'createdAt' in afterUser ? afterUser.createdAt : undefined;
  const untilTs = target.kind === 'assistant' ? target.createdAt : undefined;
  if (untilTs && !isDraftSession(sessionId)) {
    await window.fundet.deleteTurn(sessionId, afterTs ?? 0, untilTs);
  }
  const items = s.items.filter((_, i) => i < from || i > idx);
  patchSlice(sessionId, { items });
  notifySlice(sessionId);
}

/** 编辑重发用：删除某条用户消息（含）之后的本地条目（无 createdAt 的临时项保留）。 */
export function truncateItemsFrom(sessionId: string, fromCreatedAt: number): void {
  const s = getSlice(sessionId);
  patchSlice(sessionId, {
    items: s.items.filter((it) => {
      if (!('createdAt' in it)) return true;
      const ts = (it as { createdAt?: number }).createdAt;
      return ts === undefined || ts < fromCreatedAt;
    }),
  });
  notifySlice(sessionId);
}

export async function forkSessionAt(sessionId: string, upToCreatedAt: number): Promise<string> {
  const id = await window.fundet.forkSession(sessionId, upToCreatedAt);
  await refreshSessionList();
  return id;
}

/** 审批：允许一次 / 本会话总允许 / 拒绝 */
export async function resolvePermission(
  sessionId: string,
  request: Extract<InteractionRequest, { kind: 'permission' }>,
  behavior: 'allow' | 'deny' | 'allow-session',
): Promise<void> {
  if (behavior === 'allow-session') {
    let set = autoAllowTools.get(sessionId);
    if (!set) {
      set = new Set();
      autoAllowTools.set(sessionId, set);
    }
    set.add(request.toolName);
  }
  await window.fundet.resolveInteraction(request.requestId, {
    kind: 'permission',
    behavior: behavior === 'deny' ? 'deny' : 'allow',
    ...(behavior === 'deny' ? { reason: '用户拒绝' } : {}),
  });
  // dismissed 广播会清 pendingInteraction；这里同步清一次让 UI 即时反馈
  const s = getSlice(sessionId);
  if (s.pendingInteraction?.requestId === request.requestId) {
    patchSlice(sessionId, { pendingInteraction: null });
    notifySlice(sessionId);
  }
}

/** 问答：提交全部答案（单选=标签串、多选=JSON 数组串、跳过=空串） */
export async function resolveAskUser(
  sessionId: string,
  request: Extract<InteractionRequest, { kind: 'ask_user_question' }>,
  answers: Record<string, string>,
): Promise<void> {
  await window.fundet.resolveInteraction(request.requestId, { kind: 'ask_user_question', answers });
  const s = getSlice(sessionId);
  if (s.pendingInteraction?.requestId === request.requestId) {
    patchSlice(sessionId, { pendingInteraction: null });
    notifySlice(sessionId);
  }
}

/** 新建会话后登记一个空 slice，避免首次渲染闪烁 */
export function touchSlice(sessionId: string): void {
  if (!slices.has(sessionId)) slices.set(sessionId, { ...EMPTY_SLICE });
}

// ---------------------------------------------------------------------------
// 草稿会话动作（全部纯本地，不走 IPC）
// ---------------------------------------------------------------------------

/**
 * 新建草稿会话：只进 renderer 内存，不调 session:create、不 spawn pi。
 * 空草稿不进 sidebar；首条消息 send 时才出现在会话列表，并由 main lazy-create。
 * id 用真实 UUID 预铸——落 DB 后 id 不变，activeId / slice 无需迁移。
 */
export function createDraftSession(input: {
  workDir: string;
  providerId: string;
  model: string;
  title: string;
}): SessionListItem {
  const now = Date.now();
  const item: SessionListItem = {
    id: crypto.randomUUID(),
    title: input.title,
    workDir: input.workDir,
    model: input.model,
    effort: null,
    permissionMode: null,
    status: 'draft',
    createdAt: now,
    updatedAt: now,
  };
  drafts.set(item.id, { item, providerId: input.providerId });
  touchSlice(item.id);
  rebuildCombinedList();
  notifyList();
  return item;
}

/** 复用已有空草稿，避免点「新对话」就往会话列表堆空会话。 */
export function ensureDraftSession(input: {
  workDir: string;
  providerId: string;
  model: string;
  title: string;
}): SessionListItem {
  let kept: string | null = null;
  for (const id of [...drafts.keys()]) {
    if (draftHasDialogue(id)) continue;
    if (!kept) {
      kept = id;
      updateDraftSession(id, {
        providerId: input.providerId,
        model: input.model,
        workDir: input.workDir,
      });
      const draft = drafts.get(id);
      if (draft) {
        draft.item = { ...draft.item, title: input.title };
        drafts.set(id, draft);
      }
    } else {
      deleteDraftSession(id);
    }
  }
  if (kept) {
    const draft = drafts.get(kept);
    if (draft) {
      rebuildCombinedList();
      notifyList();
      return draft.item;
    }
  }
  return createDraftSession(input);
}

export function getDraftSession(sessionId: string | null): SessionListItem | undefined {
  if (!sessionId) return undefined;
  return drafts.get(sessionId)?.item;
}

export function isDraftSession(sessionId: string): boolean {
  return drafts.has(sessionId);
}

/** 草稿建会话时选定的 providerId（send 组 create 参数用，比按 model 反查精确） */
export function getDraftProviderId(sessionId: string): string | undefined {
  return drafts.get(sessionId)?.providerId;
}

/** 改会话标题。草稿只改本地；已落库的走 IPC。空标题视为取消（调用方应先 trim）。 */
export async function renameSession(sessionId: string, title: string): Promise<void> {
  const trimmed = title.replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!trimmed) throw new Error('标题不能为空');
  const draft = drafts.get(sessionId);
  if (draft) {
    drafts.set(sessionId, { ...draft, item: { ...draft.item, title: trimmed } });
    rebuildCombinedList();
    notifyList();
    return;
  }
  await window.fundet.renameSession(sessionId, trimmed);
  sessionList = sessionList.map((s) => (s.id === sessionId ? { ...s, title: trimmed } : s));
  rebuildCombinedList();
  notifyList();
}

/** 草稿上切模型 / 权限档位：只改本地（会话还不存在，没有 main 侧可同步） */
export function updateDraftSession(
  sessionId: string,
  patch: { providerId?: string; model?: string; permissionMode?: string; workDir?: string; effort?: string | null },
): void {
  const draft = drafts.get(sessionId);
  if (!draft) return;
  if (patch.providerId !== undefined) draft.providerId = patch.providerId;
  drafts.set(sessionId, {
    ...draft,
    item: {
      ...draft.item,
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
      ...(patch.workDir !== undefined ? { workDir: patch.workDir } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    },
  });
  rebuildCombinedList();
  notifyList();
}

/** 置顶/取消置顶：先就地更新（即时反馈），再拉服务端权威序 */
export async function setSessionPinned(sessionId: string, pinned: boolean): Promise<void> {
  await window.fundet.setSessionPinned(sessionId, pinned);
  sessionList = sessionList.map((s) => (s.id === sessionId ? { ...s, pinned } : s));
  sessionList = [
    ...sessionList.filter((s) => s.pinned),
    ...sessionList.filter((s) => !s.pinned),
  ];
  rebuildCombinedList();
  notifyList();
  void refreshSessionList();
}

/** 思考档位：草稿只改本地；已落库走 IPC（死会话只落库，lazy-create 带上） */
export async function setSessionEffortLevel(sessionId: string, effort: string | null): Promise<void> {
  const draft = drafts.get(sessionId);
  if (draft) {
    updateDraftSession(sessionId, { effort });
    return;
  }
  await window.fundet.setSessionEffort(sessionId, effort as Parameters<typeof window.fundet.setSessionEffort>[1]);
  sessionList = sessionList.map((s) => (s.id === sessionId ? { ...s, effort } : s));
  rebuildCombinedList();
  notifyList();
}

/** 持久化置顶段手动顺序（ids 从上到下） */
export async function reorderSessions(ids: string[]): Promise<void> {
  await window.fundet.reorderSessions(ids);
  void refreshSessionList();
}

/** 删除草稿：纯本地移除，main/DB 里本来就没有它 */
export function deleteDraftSession(sessionId: string): void {
  if (!drafts.delete(sessionId)) return;
  slices.delete(sessionId);
  rebuildCombinedList();
  notifyList();
}
