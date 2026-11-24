/**
 * preload 暴露给 renderer 的 `window.fundet` API 契约（纯类型，无运行时代码）。
 * preload 实现它，renderer 的 fundet.d.ts 引用它。
 */
import type {
  AgentEvent,
  InteractionDecision,
  InteractionRequest,
  SessionMeta,
  Effort,
  PermissionMode,
} from '@fundet/agent-core';
import type { ImBotsStatus, ImChannelId, ImSaveInput } from './im-bots.ts';
import type { OfficeCliProvider } from './office-cli.ts';
export type { ImBotsStatus, ImChannelId, ImChannelStatus, ImSaveInput } from './im-bots.ts';
export type { OfficeCliProvider } from './office-cli.ts';
import type { BrowserStatus } from './browser-settings.ts';
export type { BrowserStatus } from './browser-settings.ts';
import type { ComputerStatus } from './computer-settings.ts';
export type { ComputerStatus } from './computer-settings.ts';
import type { MemoryRecordView, MemoryScopeView } from './memory.ts';
export type { MemoryRecordView, MemoryScopeView } from './memory.ts';
import type { PromptTemplateInput, PromptTemplateView } from './prompt-templates.ts';
export type { PromptTemplateInput, PromptTemplateView } from './prompt-templates.ts';

export type ProviderApi = 'anthropic-messages' | 'openai-responses' | 'openai-completions';

export interface ProviderModelSpec {
  id: string;
  reasoning?: boolean;
  /** 思考档位映射（推理模型必配，缺了 zai 系端点不发 thinking 会 1210） */
  thinkingLevelMap?: Record<string, string | null>;
  contextWindow?: number;
  maxTokens?: number;
  /** false = 不出现在模型选择器（Cindy 式「Shown in Model Picker」） */
  enabled?: boolean;
  /** 显式声明的输入模态；只信库值（预设标注 / 编辑对话框勾选） */
  input?: Array<'text' | 'image'>;
}

export interface ProviderView {
  id: string;
  name: string;
  api: ProviderApi;
  baseUrl: string;
  models: ProviderModelSpec[];
  createdAt: number;
}

export interface ProviderInput {
  name: string;
  api: ProviderApi;
  baseUrl: string;
  models: ProviderModelSpec[];
}

export interface DiscoveredModel {
  id: string;
  name: string;
  contextWindow?: number;
}

export interface FetchModelsInput {
  baseUrl: string;
  api: ProviderApi;
  apiKey?: string;
  providerId?: string;
}

export interface FetchModelsResult {
  ok: boolean;
  models?: DiscoveredModel[];
  error?: string;
}

export interface SessionCreateInput {
  workDir: string;
  providerId: string;
  model: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
  title?: string;
  /** 指定后复用该 id（DB 已有行则不新建 row） */
  sessionId?: string;
}

/** 草稿预热入参（renderer 建草稿/改工作目录时后台预建会话） */
export interface PrewarmInput {
  sessionId: string;
  providerId: string;
  model: string;
  workDir: string;
}

/** 发给 Pi 的用户附件：image 走多模态，file 走路径引用。 */
export interface SessionAttachment {
  path: string;
  name: string;
  kind: 'image' | 'file';
  mimeType?: string;
  size?: number;
}

export interface SessionSendInput {
  sessionId: string;
  text: string;
  attachments?: SessionAttachment[];
  /** sessionId 对应的会话不在内存（或不存在）时的 lazy-create 参数 */
  create?: SessionCreateInput;
  /** true = 自动重试重发：消息已在库里，main 跳过 insertMessage/自动标题（不重复入历史） */
  retry?: boolean;
}

export interface SessionListItem {
  id: string;
  title: string;
  workDir: string;
  model: string;
  effort: string | null;
  permissionMode: string | null;
  status: string;
  /** 置顶段（列表置顶 + 可拖拽排序） */
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MessageView {
  id: string;
  role: string;
  /** JSON 字符串 */
  content: string;
  createdAt: number;
}

export interface SessionDetail {
  meta: SessionListItem;
  messages: MessageView[];
}

export interface AgentEventPayload {
  sessionId: string;
  event: AgentEvent;
}

export interface StatusChangedPayload {
  sessionId: string;
  status: string;
}

/** 钉钉工作台（dws CLI）：已登录身份 */
export interface DwsProfileView {
  /** 稳定身份 corpId:userId */
  id: string;
  org?: string;
  user?: string;
  isCurrent?: boolean;
  /** dws v1.0.62+ 返回：active / expired（access token 过期）。老版本无此字段 */
  status?: string;
}

/**
 * 办公工作台状态（主进程是唯一真源；按当前供应商走 host/wecom-cli.ts 或 host/dws.ts）。
 * 历史命名沿用 Dws 前缀——这张面现在是企业微信 / 钉钉两家共用。
 */
export interface DwsStatusView {
  /** 当前办公 CLI 供应商（缺省企业微信） */
  provider: OfficeCliProvider;
  installed: boolean;
  version?: string;
  loggedIn: boolean;
  profiles: DwsProfileView[];
  /** 已装配的官方技能目录名（用户技能根下：wecomcli-* 或 dingtalk-*） */
  skills: string[];
  /** 办公集成总开关（dws.enabled，默认 true）：关=隐藏工作台+对话不注入命令速查 */
  enabled: boolean;
  /** 企业微信：已授权的机器人 Bot ID（auth show 的 Bot ID） */
  botId?: string;
  /** 扫码登录进行态（仅企业微信；钉钉走浏览器授权没有此态） */
  login?: OfficeLoginState;
}

/** 企业微信扫码登录进行态：主进程持有 `auth init` 进程，面板轮询状态 */
export type OfficeLoginState =
  /** 二维码已生成，等用户用企业微信扫 */
  | { state: 'waiting'; qrDataUrl?: string; pageUrl?: string; expiresAt: number }
  | { state: 'succeeded' }
  /** 5 分钟内没扫，CLI 自行超时退出 */
  | { state: 'expired' }
  | { state: 'failed'; message: string };

/** 办公工作台动作结果（安装 / 登录引导 / 技能装配） */
export interface DwsActionResult {
  ok: boolean;
  output: string;
  /** 登录输出里的授权 URL（浏览器没自动弹时手动打开） */
  url?: string;
  /** 企业微信扫码登录：二维码 PNG 的 data URL（面板直接展示） */
  qrDataUrl?: string;
}

/* ---------- 钉钉组件（灵动岛数据面） ---------- */

/** 今日日程（dws calendar event list 归一化） */
export interface DwsCalendarEventView {
  id: string;
  title: string;
  startMs: number | null;
  endMs: number | null;
  isAllDay: boolean;
  location?: string;
  /** 已订会议室名（meetingRooms[0].roomName） */
  roomName?: string;
  organizer?: string;
  /** 参会人名（不含自己；点开详情用） */
  attendees: string[];
  /** 描述前若干字（点开详情用） */
  description?: string;
}

/** 我的待办（dws todo task list 归一化） */
export interface DwsTodoView {
  taskId: string;
  subject: string;
  dueMs: number | null;
  /** dws 原始优先级（数值小=高） */
  priority: number;
}

/** 待我审批（dws oa approval list-pending 归一化；非空形状未实测，字段宽容提取） */
export interface DwsApprovalPendingView {
  id: string;
  title?: string;
  initiator?: string;
  createTimeMs?: number;
}

/** 未读会话（dws chat message list-unread-conversations 归一化） */
export interface DwsUnreadConversationView {
  id: string;
  title: string;
  unread: number;
  lastMsgMs: number | null;
  singleChat: boolean;
}

/** 组件板快照：主进程 dws-widgets 聚合器唯一真源，push 到渲染层 */
export interface DwsWidgetsSnapshot {
  /** disabled=未安装/未登录（reason 说明）；ready=数据面可用 */
  state: 'disabled' | 'ready';
  /** disabled 的类别：UI 据此给不同入口——未装/未登录 → 去工作台；
   *  失效/过期 → 灵动岛亮警示（原本能用、突然没了最容易被误读成「今天没事」） */
  disabledKind?: 'not-installed' | 'not-logged-in' | 'expired' | 'auth-failed';
  reason?: string;
  fetchedAt: number;
  /** 这份快照来自哪家 CLI；缺省（老版本主进程）按钉钉解读 */
  provider?: OfficeCliProvider;
  calendar: DwsCalendarEventView[];
  todos: DwsTodoView[];
  approvals: DwsApprovalPendingView[];
  unread: DwsUnreadConversationView[];
  unreadTotal: number;
  /** 单组件刷新失败（保留上次好数据，卡片角标提示重试） */
  errors: { calendar?: string; todos?: string; approvals?: string; unread?: string };
}

/** 未读会话点开查看的最近消息（按需拉取，不进快照轮询） */
export interface DwsChatMessageView {
  id: string;
  sender?: string;
  /** 正文摘要（主进程截断） */
  text: string;
  timeMs: number | null;
}

/** 应用更新状态（主进程 updater.ts 是唯一真源） */
export interface UpdateState {
  currentVersion: string;
  /** idle / checking / latest / downloading / ready(已下载待重启) / manual(mac 去页面下载) / error */
  status: 'idle' | 'checking' | 'latest' | 'downloading' | 'ready' | 'manual' | 'error';
  /** 新版本号（有更新时） */
  version?: string;
  /** 下载进度 0-100（仅 Windows 自动下载） */
  progress?: number;
  error?: string;
  /** Release 页地址（mac 手动下载用） */
  releaseUrl: string;
}

export interface InteractionRequestPayload {
  sessionId: string;
  request: InteractionRequest;
}

export interface InteractionDismissedPayload {
  sessionId: string;
  requestId: string;
  reason: string;
}

export interface SendResult {
  accepted: boolean;
  reason?: string;
}

/** 会话待发队列条目（主进程 outbox 快照推送/查询）。 */
export interface SessionOutboxItem {
  id: string;
  sessionId: string;
  seq: number;
  /** queued / sending / failed / outcome_unknown / cancelled */
  state: string;
  text: string;
  attachmentNames: string[];
  attempt: number;
  autoRetryCount: number;
  nextAttemptAt: number | null;
  lastError: string | null;
  userMessageCreatedAt: number | null;
  createdAt: number;
}

export interface SessionOutboxChangedPayload {
  sessionId: string;
  items: SessionOutboxItem[];
}

/** 知识库导入进度（kb:import-progress push） */
export interface KbImportProgress {
  kbId: string;
  /** 已完成的文件数（current 正在处理第 completed+1 个） */
  completed: number;
  total: number;
  current: string;
}

export type McpServerType = 'stdio' | 'http';

export interface McpServerView {
  id: string;
  name: string;
  type: McpServerType;
  command: string | null;
  args: string[];
  url: string | null;
  headers: Record<string, string>;
  enabled: boolean;
  createdAt: number;
}

export interface McpServerInput {
  name: string;
  type: McpServerType;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

/** MCP server 连通性探测结果（initialize 握手一次） */
export interface McpStatusResult {
  ok: boolean;
  error?: string;
}

/** 本地知识库（纯 FTS5 关键词检索） */
import type {
  KnowledgeBaseParams,
  KnowledgeBaseView,
  KnowledgeDocView,
  KnowledgeSearchResult,
  KnowledgeImportResult,
  KnowledgeSessionBinding,
} from './knowledge.js';
import type {
  SkillhubDetailView,
  SkillhubInstallResult,
  SkillhubSkillView,
  SkillhubSort,
  SkillhubUpdateView,
} from './skillhub.js';
import type { AutomationInput, AutomationRunView, AutomationView } from './automations.ts';
export type {
  KnowledgeBaseParams,
  KnowledgeBaseView,
  KnowledgeDocView,
  KnowledgeSearchResult,
  KnowledgeImportResult,
  KnowledgeSessionBinding,
} from './knowledge.js';

export interface SkillView {
  name: string;
  description: string;
  scope: 'user' | 'repo';
  /** false = 已停用（目录在 skills.disabled/ 下，新会话不加载） */
  enabled?: boolean;
  path: string;
  workDir?: string;
  bundled?: boolean;
}

export type SearchEngineId = 'tavily' | 'brave' | 'bocha' | 'zhipu';

export interface SearchEngineStatus {
  id: SearchEngineId;
  name: string;
  hint: string;
  signupUrl: string;
  hasKey: boolean;
}

export interface SearchStatus {
  engines: SearchEngineStatus[];
  defaultEngine: SearchEngineId | null;
}

export interface SearchTestResult {
  ok: boolean;
  engine?: SearchEngineId;
  results?: Array<{ title: string; url: string; snippet: string }>;
  error?: string;
}

/** 页内搜索结果（webContents found-in-page 事件转发） */
export interface FindResultPayload {
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

/** 会话搜索命中（标题 LIKE + 正文 FTS5） */
export interface SessionSearchHit {
  sessionId: string;
  title: string;
  updatedAt: number;
  snippet: string;
}

/** 正文搜索入参（session:search-content）：<2 字符渲染层已拦，主进程同样返回空 */
export interface SessionContentSearchInput {
  query: string;
  /** 结果上限（按会话数，默认 20） */
  limit?: number;
}

/** 正文搜索结果：同会话聚合（最优匹配段作 snippet），按会话 updatedAt 倒序 */
export interface SessionContentSearchResult {
  sessions: SessionSearchHit[];
}

/** 会话快照（每轮发送前对工作目录的 git 快照；git 不可用则列表恒空） */
export interface CheckpointInfo {
  sha: string;
  createdAt: number;
  label: string;
}

export interface RewindPreview {
  restore: string[];
  remove: string[];
}

export interface RewindResult extends RewindPreview {
  preRollbackSha: string | null;
}

/** 目录清单条目（composer @ 文件引用用） */
export interface DirEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

export interface FundetApi {
  createSession(input: SessionCreateInput): Promise<SessionMeta>;
  /** 草稿预热：后台预建 pi 会话（失败静默，发送路径自动回落 lazy-create） */
  sessionPrewarm(input: PrewarmInput): Promise<{ ok: boolean }>;
  /** 弃预热：关闭预建会话并清理零消息行（删草稿时调） */
  sessionPrewarmDiscard(sessionId: string): Promise<{ ok: boolean }>;
  listSessions(): Promise<SessionListItem[]>;
  getSession(id: string): Promise<SessionDetail | null>;
  /** 手动压缩上下文（上下文圆环点击）：null=无 live 会话；{noop:true}=内容太少无可压缩 */
  compactSession(id: string): Promise<{ noop?: boolean; tokensBefore?: number; estimatedTokensAfter?: number } | null>;
  deleteSession(id: string): Promise<void>;
  sendMessage(input: SessionSendInput): Promise<SendResult>;
  /** 在独立窗口打开会话只读/搜索视图（静态全量转录，原生 findInPage 全文可达） */
  openSessionPopout(sessionId: string): Promise<void>;
  /**
   * 入待发队列（持久 outbox）：排队/自动重试全部主进程持有；userMessageId 由
   * 渲染层预生成（乐观气泡与历史按它去重），重复入队幂等。
   */
  enqueueOutbox(input: Omit<SessionSendInput, 'retry'> & { userMessageId: string }): Promise<SessionOutboxItem>;
  /** 队列快照；不带 sessionId = 全部会话的未终态行（重启恢复后台队列） */
  listOutbox(sessionId?: string): Promise<SessionOutboxItem[]>;
  /** 手动重试 failed/outcome_unknown 队首（outcome_unknown 由 UI 先确认） */
  retryOutbox(sessionId: string, id: string): Promise<SessionOutboxItem[]>;
  /** 移除未发送条目（sending 不可移除，须 abort） */
  removeOutbox(sessionId: string, id: string): Promise<SessionOutboxItem[]>;
  /** 取消全部未发送条目（sending 行仅打取消标记，随 abort 终态收口） */
  cancelAllOutbox(sessionId: string): Promise<SessionOutboxItem[]>;
  abortSession(id: string): Promise<void>;
  closeSession(id: string): Promise<void>;
  sessionClose(id: string): Promise<void>;
  deleteTurn(sessionId: string, afterCreatedAt: number, untilCreatedAt: number): Promise<void>;
  forkSession(sessionId: string, upToCreatedAt: number): Promise<string>;
  setSessionModel(id: string, model: string, providerId?: string): Promise<void>;
  setSessionEffort(id: string, effort: Effort | null): Promise<void>;
  setSessionPermissionMode(id: string, mode: PermissionMode): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  /** 置顶/取消置顶（置顶段置顶显示，可拖拽排序） */
  setSessionPinned(id: string, pinned: boolean): Promise<void>;
  /** 持久化置顶段的手动顺序（ids 按从上到下） */
  reorderSessions(ids: string[]): Promise<void>;
  /** 搜索会话（标题 + 消息正文）；空串返回空 */
  searchSessions(query: string): Promise<SessionSearchHit[]>;
  /** 搜索会话消息正文（FTS5，同会话聚合）；<2 字符返回空 */
  searchSessionContent(input: SessionContentSearchInput): Promise<SessionContentSearchResult>;
  /** 导出会话为独立 HTML（保存对话框 → pi 原生 export_html 落盘 → 打开所在文件夹）；null = 用户取消 */
  exportSessionHtml(sessionId: string): Promise<{ path: string } | null>;
  getSessionPlan(sessionId: string): Promise<string | null>;
  listCheckpoints(sessionId: string): Promise<CheckpointInfo[]>;
  previewRewind(sessionId: string, sha: string): Promise<RewindPreview>;
  rewindTo(sessionId: string, sha: string): Promise<RewindResult>;

  resolveInteraction(requestId: string, decision: InteractionDecision): Promise<void>;
  getPendingInteractions(): Promise<InteractionRequestPayload[]>;

  listProviders(): Promise<ProviderView[]>;
  createProvider(input: ProviderInput): Promise<ProviderView>;
  updateProvider(id: string, patch: Partial<ProviderInput>): Promise<ProviderView>;
  deleteProvider(id: string): Promise<void>;
  setProviderKey(providerId: string, key: string): Promise<void>;
  hasProviderKey(providerId: string): Promise<boolean>;
  fetchProviderModels(input: FetchModelsInput): Promise<FetchModelsResult>;

  listKnowledgeBases(): Promise<KnowledgeBaseView[]>;
  createKnowledgeBase(name: string, params?: Partial<KnowledgeBaseParams>): Promise<KnowledgeBaseView>;
  updateKnowledgeBaseParams(id: string, params: Partial<KnowledgeBaseParams>): Promise<void>;
  importKnowledgeDir(kbId: string, dirPath: string): Promise<KnowledgeImportResult[]>;
  deleteKnowledgeBase(id: string): Promise<void>;
  listKnowledgeDocs(kbId: string): Promise<KnowledgeDocView[]>;
  removeKnowledgeDoc(docId: string): Promise<void>;
  saveKnowledgeNote(kbId: string, noteId: string | null, title: string, content: string): Promise<KnowledgeDocView>;
  getKnowledgeNoteContent(docId: string): Promise<string | null>;
  snapshotKnowledgeUrl(kbId: string, url: string): Promise<KnowledgeDocView>;
  importKnowledgeFiles(kbId: string, paths: string[]): Promise<KnowledgeImportResult[]>;
  searchKnowledge(kbIds: string[], query: string, limit?: number): Promise<KnowledgeSearchResult[]>;
  pickKnowledgeFiles(): Promise<string[]>;
  getSessionKnowledgeBinding(sessionId: string): Promise<KnowledgeSessionBinding>;
  setSessionKnowledgeBinding(sessionId: string, binding: { ids: string[]; auto: boolean; dingtalk?: boolean }): Promise<void>;

  listMcpServers(): Promise<McpServerView[]>;
  createMcpServer(input: McpServerInput): Promise<McpServerView>;
  updateMcpServer(id: string, patch: Partial<McpServerInput>): Promise<McpServerView>;
  deleteMcpServer(id: string): Promise<void>;
  /** 对 server 跑一次 initialize 握手，返回连通性（stdio 冷启动最长等 10s） */
  checkMcpServer(id: string): Promise<McpStatusResult>;

  listSkills(workDir?: string): Promise<SkillView[]>;
  pickSkillFile(): Promise<string | null>;
  importSkill(filePath: string, scope: 'user' | 'project', workDir?: string): Promise<SkillView>;
  uninstallSkill(skillDir: string): Promise<void>;
  /** 停用/启用：把技能目录在 skills/ 与 skills.disabled/ 之间移动（pi 只扫 skills/） */
  setSkillEnabled(skillDir: string, enabled: boolean): Promise<void>;

  /** SkillHub 集市（skillhub.cn）：浏览/搜索（参数同后端缓存键） */
  skillhubList(params: { keyword?: string; sort?: SkillhubSort; category?: string; limit?: number }): Promise<SkillhubSkillView[]>;
  skillhubDetail(slug: string): Promise<SkillhubDetailView | null>;
  /** 安装（replace=更新场景覆盖已装目录）；返回落盘目录 */
  skillhubInstall(slug: string, replace?: boolean): Promise<SkillhubInstallResult>;
  /** 检查已装 skillhub 技能的版本更新 */
  skillhubUpdates(): Promise<SkillhubUpdateView[]>;

  automationsList(): Promise<AutomationView[]>;
  automationsCreate(input: AutomationInput): Promise<AutomationView>;
  automationsUpdate(id: string, input: AutomationInput): Promise<AutomationView>;
  automationsDelete(id: string): Promise<void>;
  automationsRunNow(id: string): Promise<void>;
  automationsRuns(id: string, limit?: number): Promise<AutomationRunView[]>;
  automationsSetPaused(id: string, paused: boolean): Promise<AutomationView[]>;

  searchStatus(): Promise<SearchStatus>;
  /** 语音转写：wav（base64）→ 文本（网关 ASR） */
  voiceTranscribe(wavBase64: string): Promise<{ text: string }>;
  /** 网关连通性（ASR 通即 ok） */
  voiceGatewayStatus(): Promise<{ ok: boolean; detail: string; url: string }>;
  voiceGatewaySetUrl(url: string): Promise<{ ok: boolean }>;
  /** 语音输入开关（含查询） */
  voiceEnabled(): Promise<boolean>;
  voiceSetEnabled(enabled: boolean): Promise<void>;
  setSearchEngineKey(id: SearchEngineId, key: string): Promise<void>;
  clearSearchEngineKey(id: SearchEngineId): Promise<void>;
  setDefaultSearchEngine(id: SearchEngineId | null): Promise<void>;
  testSearch(query: string, engine?: SearchEngineId): Promise<SearchTestResult>;

  usageHistory(days?: number): Promise<Array<{ day: string; model: string; tokens: number; costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }>>;

  browserStatus(): Promise<BrowserStatus>;
  setBrowserEnabled(enabled: boolean): Promise<void>;
  /** 打开/拉起托管浏览器窗口（登录用）：start + focus，绝不新开 tab */
  openBrowserForLogin(): Promise<void>;
  realLoginsStatus(): Promise<{ enabled: boolean; source: string | null }>;
  /** 开=拷系统浏览器登录态进托管浏览器；关=清除。需停托管浏览器后操作 */
  setRealLogins(enabled: boolean): Promise<void>;

  computerStatus(): Promise<ComputerStatus>;
  setComputerEnabled(enabled: boolean): Promise<void>;

  openExternal(url: string): Promise<void>;

  imStatus(): Promise<ImBotsStatus>;
  imSave(input: ImSaveInput): Promise<void>;
  imClear(id: ImChannelId): Promise<void>;
  imConnect(id: ImChannelId): Promise<void>;
  imDisconnect(id: ImChannelId): Promise<void>;
  imWechatQrStart(): Promise<string>;
  imWechatQrCancel(): Promise<void>;
  imSetDefaults(patch: { workDir?: string; providerId?: string; model?: string }): Promise<void>;

  /**
   * 办公工作台（企业微信 wecom-cli / 钉钉 dws，按当前供应商分派）：
   * 探测安装/登录/技能装配状态
   */
  dwsStatus(): Promise<DwsStatusView>;
  dwsSetEnabled(enabled: boolean): Promise<{ ok: boolean; enabled: boolean }>;
  /** 切换办公 CLI 供应商（持久化；组件板立即按新供应商刷新） */
  officeCliSetProvider(provider: OfficeCliProvider): Promise<{ ok: boolean; provider: OfficeCliProvider }>;
  /**
   * 安装官方 CLI。钉钉：gitee（自建镜像，默认）/ github；企业微信：mirror（npmmirror，
   * 默认）/ npm（官方源）——各取所需，不认识的取值按该供应商的默认源
   */
  dwsInstall(source: 'gitee' | 'github' | 'mirror' | 'npm'): Promise<DwsActionResult>;
  /** 登录：钉钉后台跑 auth login 抓浏览器授权链接；企业微信后台跑扫码并取回二维码 */
  dwsLogin(): Promise<DwsActionResult>;
  /** 退出登录：钉钉 dws auth logout；企业微信删除本机凭据文件（CLI 无退出命令） */
  dwsLogout(): Promise<DwsActionResult>;
  /** 装配官方技能包到用户技能根（wecomcli-* / dingtalk-* 前缀目录） */
  dwsSkillSetup(): Promise<DwsActionResult>;

  /** 办公组件板：取快照（超过 TTL 自动触发一轮刷新；force=true 立即刷） */
  dwsWidgets(force?: boolean): Promise<DwsWidgetsSnapshot>;
  onDwsWidgetsChanged(cb: (snapshot: DwsWidgetsSnapshot) => void): () => void;
  onDwsEnabledChanged(cb: (enabled: boolean) => void): () => void;
  /** 办公 CLI 供应商已切换（设置页与聊天页据此换文案/刷新） */
  onOfficeCliProviderChanged(cb: (provider: OfficeCliProvider) => void): () => void;
  /** CLI 安装增量输出（重装/安装时的实时进度） */
  onDwsInstallProgress(cb: (chunk: string) => void): () => void;
  /** 组件卡条目点开查看（v1 仅 unread：最近消息） */
  dwsWidgetsDetail(kind: 'unread', id: string): Promise<DwsChatMessageView[]>;

  updateStatus(): Promise<UpdateState>;
  checkUpdate(): Promise<void>;
  /** pi 内核版本：随包版本 + 上游最新（上游探测失败为 null） */
  getPiVersionInfo(): Promise<{ bundled: string; upstream: string | null }>;
  /** Windows：重启并安装已下载的更新；macOS：打开 Release 下载页 */
  installUpdate(): Promise<void>;

  /** 页内搜索（Electron findInPage，全文高亮） */
  /** 系统开机自启（打包版；dev 态恒 false 且不可开启） */
  loginItemEnabled(): Promise<boolean>;
  setLoginItemEnabled(enabled: boolean): Promise<void>;
  /** 上次使用的模型选择同步到主进程（IM 会话默认模型解析第二档依据） */
  rememberModelChoice(providerId: string, model: string): Promise<void>;
  findInPage(text: string, opts?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }): Promise<void>;
  /** 停止搜索并清除高亮 */
  stopFindInPage(): Promise<void>;

  userHome(): Promise<string>;
  pickDirectory(): Promise<string | null>;
  pickFiles(): Promise<string[] | null>;
  pickImageDataUrl(): Promise<string | null>;
  stageFiles(workDir: string, paths: string[]): Promise<SessionAttachment[]>;
  stageBytes(workDir: string, name: string, data: ArrayBuffer): Promise<SessionAttachment>;
  /** Electron 拖入的 File 的本地路径；没有路径时返回空串。 */
  getPathForFile(file: Blob): string;
  readTextFile(filePath: string, workDir: string): Promise<string>;
  readFileDataUrl(filePath: string, workDir: string): Promise<string>;
  /**
   * 签发 longma-file 预览能力 URL（HTML 文档=目录根授权、其余=单文件授权）。
   * deny-list 拒绝时抛错；渲染层不得自行拼造 longma-file URL（协议只认主进程 token）。
   */
  createPreviewUrl(filePath: string, workDir?: string): Promise<string>;
  /** 列目录（deny-list 策略同预览；跳隐藏/node_modules；上限 500 条） */
  listDir(dir: string): Promise<DirEntry[]>;
  openPath(filePath: string, workDir?: string): Promise<void>;
  platform: NodeJS.Platform;
  windowMinimize(): void;
  windowMaximize(): void;
  windowClose(): void;
  /** 任务栏/Dock 徽标：正在跑 turn 的会话数（0 清除） */
  setRunningBadge(count: number): void;
  copyText(text: string): Promise<void>;
  copyImageRect(rect: { x: number; y: number; width: number; height: number }): Promise<void>;
  /** 分享卡片：PNG 字节 + 可选纯文本备选，一次写入剪贴板（主进程校验 PNG） */
  copyPngToClipboard(png: ArrayBuffer, plainText?: string): Promise<void>;

  /** push 订阅；均返回解订阅函数 */
  onAgentEvent(cb: (payload: AgentEventPayload) => void): () => void;
  onStatusChanged(cb: (payload: StatusChangedPayload) => void): () => void;
  onInteractionRequest(cb: (payload: InteractionRequestPayload) => void): () => void;
  onInteractionDismissed(cb: (payload: InteractionDismissedPayload) => void): () => void;
  onSessionListChanged(cb: () => void): () => void;
  /** 会话待发队列快照变化（outbox push）：payload 含该会话全量未终态条目 */
  onOutboxChanged(cb: (payload: SessionOutboxChangedPayload) => void): () => void;
  /** 完成提醒：点击系统通知 → 切到该会话（主进程已聚焦主窗） */
  onNotifyOpenSession(cb: (payload: { sessionId: string }) => void): () => void;
  /** 完成提醒提示音（渲染层 WebAudio 播放） */
  onNotifyChime(cb: () => void): () => void;
  /** 轮末改动文件统计（对齐 Cindy TurnChangesCard，仅最新一轮）；baseSha=轮前快照（撤销目标，null=不可撤销） */
  onTurnChanges(cb: (payload: { sessionId: string; files: Array<{ path: string; additions: number; deletions: number }>; baseSha: string | null }) => void): () => void;
  /** 轮末产物扫描：bash/python 等脚本生成的文件（write 工具面收不到）补充进 Canvas 产物列表 */
  onTurnArtifacts(cb: (payload: { sessionId: string; paths: string[] }) => void): () => void;
  /** 完成提醒开关（设置 → 桌宠） */
  notifyEnabledGet(): Promise<{ enabled: boolean }>;
  notifyEnabledSet(enabled: boolean): Promise<{ ok: boolean }>;
  memoryScopes(): Promise<MemoryScopeView[]>;
  memoryList(absWorkdir: string): Promise<MemoryRecordView[]>;
  memoryGet(absWorkdir: string, filename: string): Promise<MemoryRecordView>;
  memorySave(absWorkdir: string, input: { type: string; name: string; title: string; description: string; body: string; mode?: 'create' | 'update' | 'append' }): Promise<{ filename: string }>;
  memoryDelete(absWorkdir: string, filename: string): Promise<{ ok: boolean }>;
  memorySearch(absWorkdir: string, query: string): Promise<Array<{ filename: string; type: string; title: string; snippet: string }>>;
  memoryEnabledGet(): Promise<{ enabled: boolean }>;
  memoryEnabledSet(enabled: boolean): Promise<{ ok: boolean }>;
  memoryOpenFolder(absWorkdir?: string): Promise<{ ok: boolean }>;
  /** 提示词模板（常用提示词）：composer 一键插入的数据源；save 空 id=新建、带 id=编辑 */
  listPromptTemplates(): Promise<PromptTemplateView[]>;
  savePromptTemplate(input: PromptTemplateInput): Promise<PromptTemplateView>;
  deletePromptTemplate(id: string): Promise<void>;
  checkpointDiskUsage(): Promise<{ bytes: number }>;
  checkpointPurge(): Promise<{ ok: boolean; bytes: number }>;
  onImStatusChanged(cb: (payload: ImBotsStatus) => void): () => void;
  onKbImportProgress(cb: (payload: KbImportProgress) => void): () => void;
  onKbEmbedProgress(cb: (payload: KbImportProgress) => void): () => void;

  // ---------- 桌宠（pet.html 窗口专用） ----------
  onPetState(cb: (state: string) => void): () => void;
  onPetScreenshot(cb: (payload: { base64: string }) => void): () => void;
  onPetNewChat(cb: () => void): () => void;
  petReady(): void;
  petNewChat(): void;
  petSetHover(hovering: boolean): void;
  petDragStart(): void;
  petDragEnd(): void;
  petScreenshot(): void;
  petToggle(show: boolean): Promise<{ ok: boolean }>;
  petVisible(): Promise<boolean>;
  onFindResult(cb: (payload: FindResultPayload) => void): () => void;
  onUpdateStatusChanged(cb: (payload: UpdateState) => void): () => void;
}
