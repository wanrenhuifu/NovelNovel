/**
 * NovelStore：小说数据在文件系统上的读写。
 *
 * 字段语义沿用领域层（src/domain/types.ts），存储形式换成工作区文件：
 * 字符串 id、一章一个 .md、一张卡一个 .json + 图片头像文件。
 * 提示词组装/搜索/排序/导出等纯逻辑直接复用 src/domain，不在这里重写。
 */
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { LoreEntry, Preset } from "./domain/types";
import { parseCharacterBytes } from "./domain/cardImport";
import { buildCharacterPng, buildNovelDocument, safeName } from "./domain/export";
import { parsePresetFile } from "./domain/presetImport";
import {
  channelCounts,
  classifyEntries,
  decomposeCard,
  formatImportReport,
  INJECTABLE_CHANNELS,
  joinRules,
  parseWorldBook,
  pickInitvar,
  type DecomposedSource,
} from "./domain/sourceImport";
import { normalizeLoreKeys } from "./domain/prompt";
import { computeReorder } from "./domain/reorder";
import {
  applyPatch,
  extractUpdateBlocks,
  parseInitvar,
  parseUpdateBlock,
  renderState,
  type StateTree,
} from "./domain/stateUpdate";
import { searchChapters, type SearchMatch } from "./domain/search";
import { countWords, uid } from "./domain/utils";
import type {
  AgentsService,
  Context,
  SessionLike,
  SessionModule,
  ToolRunContext,
  WorkspaceEntity,
  WorkspaceRegistryService,
} from "./contract";
import { loadHarnessModule } from "./harness";
import { FsOps, isStaleVersion, withStaleRetry, type FsSession, type VersionBasis } from "./fsx";
import {
  WORKSPACE_VERSION,
  type Chapter,
  type ChapterIndex,
  type ChapterMeta,
  type ChapterReview,
  type NovelProject,
  type PresetFile,
  type StoredCharacter,
  type WorkspaceFile,
} from "./types";
import type { SourceRecord, StoredSource } from "./types";

export interface NovelConfig {
  /** 数据根目录（相对工作目录） */
  dataDir: string;
  defaultPrevChapterCount: number;
  defaultPrevChapterChars: number;
  defaultRecentChars: number;
  /** 简报一次最多带多少章前文 */
  maxPrevChapterCount: number;
  /** 单章最多摘多少字 */
  maxPrevChapterChars: number;
  /** 自检的字数下限；0 = 不设下限（不误伤短篇/小品） */
  minChapterChars: number;
  /** 与前一章尾部连续重合多少字算「重复」 */
  maxRepeatRunChars: number;
  /** 自检是否检查正文里混进的标题/元话语 */
  reviewFormatChecks: boolean;
  /** 同一章连续判不合格几次就停下来交给作者；0 = 不设上限 */
  maxReviewAttempts: number;
  /** 命中词条的注入条数上限（常驻条目不占额度）；0 = 不限 */
  maxInjectedLoreEntries: number;
  /** 命中词条的注入字符预算；0 = 不限 */
  maxInjectedLoreChars: number;
  /** 自检子 agent 的模型路由覆盖（留空 = 继承当前会话的默认路由） */
  reviewProvider?: string;
  reviewModel?: string;
}

export interface ProjectSummary {
  project: NovelProject;
  chapterCount: number;
  words: number;
  active: boolean;
}

/** 读不出 project.json 的作品目录（损坏或被外部改写）：跳过而不是让整个插件失败 */
export interface UnreadableProject {
  /** 目录名 */
  id: string;
  error: string;
}

/** 解析作品引用所需的最小信息（不含章节统计，读一条作品只花 2 次文件读取） */
export interface ProjectRef {
  id: string;
  title: string;
  createdAt: number;
  active: boolean;
}

export interface ProjectRefListing {
  projects: ProjectRef[];
  unreadable: UnreadableProject[];
  /** workspace.json 读不出来时的原因（不致命，但会影响「当前作品」） */
  workspaceError?: string;
}

export interface ProjectListing {
  projects: ProjectSummary[];
  unreadable: UnreadableProject[];
  /** workspace.json 读不出来时的原因（不是致命错误，但会影响「当前作品」） */
  workspaceError?: string;
}

/**
 * 写作进度（`chapterProgress`）。自动写作循环靠它判断"写完了没有、下一章是谁"，
 * 所以只统计**有没有正文**，不含字数——字数是另一条按大小缓存的路径。
 */
export interface ChapterProgress {
  total: number;
  written: number;
  /** 还没有正文的章节（按排序），第一个即"下一章" */
  pending: ChapterMeta[];
}

export interface ImportedCharacterResult {
  character: StoredCharacter;
  /** 从卡内世界书并入项目 lorebook 的词条数（已去重） */
  mergedLoreEntries: number;
  /** 因与现有词条重复而跳过的数量 */
  skippedLoreEntries: number;
  /** 头像没能取到时说明原因（例如卡里存的是外链 URL） */
  avatarNote?: string;
}

export interface ExportResult {
  /** 相对工作目录的路径（给模型/用户展示用） */
  path: string;
  bytes: number;
  chapters: number;
  words: number;
}

const MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  webp: "image/webp",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  json: "application/json",
};

function mediaTypeOf(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MEDIA_TYPES[ext] ?? "";
}

/** 头像落盘用的扩展名：媒体类型 → 扩展名，未知类型按 PNG（嵌卡只认 PNG，非 PNG 头像再导出时会退回占位图） */
function extensionForMediaType(mediaType: string): string {
  const normalized = mediaType.toLowerCase();
  if (normalized.includes("webp")) return "webp";
  if (normalized.includes("jpeg") || normalized.includes("jpg")) return "jpg";
  if (normalized.includes("apng")) return "apng";
  return "png";
}

function isDestructiveConfirmed(value: boolean | undefined): boolean {
  return value === true;
}

/**
 * 章节 id 的安全字符集。
 *
 * 为什么必须有这道闸：id 会被直接当路径段拼进 `<dataDir>/projects/<pid>/chapters/<id>.md`。
 * 索引是**给人手改的普通文件**，把某条改成 `{"id":"../../other-novel/abc"}`，
 * 就能读到另一个作品的正文、甚至工作区外任意 `*.md`（后缀固定追加 `.md`）；
 * 同一个 id 还会流进 `deleteChapter` / 写正文——`assertInsideWorkspace` 只挡工作区**外**，
 * `../other-novel/x` 落在工作区内，会真的删掉别的作品。
 *
 * 生成 id 是 `uid().replace(/-/g,"").slice(0,10)`（小写十六进制），所以这个集合足够宽。
 */
const CHAPTER_ID_PATTERN = /^[A-Za-z0-9_$.-]+$/;

function isValidChapterId(id: unknown): id is string {
  return typeof id === "string" && id !== "." && id !== ".." && CHAPTER_ID_PATTERN.test(id);
}

/**
 * 索引里不合规的条目直接**丢掉**，只留合规的。
 *
 * 选择丢而不是整份报错：索引是给人手改的，一条写坏不该让整本书打不开；
 * 而放行这条路是真实的安全问题（见上）。被丢掉的条目会在读取时报出来。
 */
function sanitizeChapterIndex(index: ChapterIndex): ChapterIndex {
  if (!Array.isArray(index.items)) return { ...index, items: [] };
  const kept: ChapterMeta[] = [];
  const dropped: string[] = [];
  for (const item of index.items) {
    if (isValidChapterId(item?.id)) kept.push(item);
    else dropped.push(typeof item?.id === "string" ? item.id : String(item?.title ?? "?"));
  }
  if (dropped.length > 0) {
    throw new Error(
      `chapters/index.json contains ${String(dropped.length)} entry(ies) whose id cannot be used as a file name: ` +
        `${dropped.map((d) => JSON.stringify(d)).join(", ")}. ` +
        "Ids must match ^[A-Za-z0-9_$.-]+$ (and not be \".\" or \"..\"); fix the index before reading this project.",
    );
  }
  return { ...index, items: kept };
}

/**
 * 全书目标字数的归一化：`null` / `0` / `undefined` 都表示"没有目标"（返回 undefined），
 * 其余必须是正的整数。
 *
 * 为什么在 store 里校验而不是各调用方：工具与面板写路由是两条入口，
 * 规则只能有一份——否则面板能写进一个 `-1` 或 `1e9`，而工具拒绝，两边对不上。
 */
function normalizeTargetWords(value: number | null | undefined): number | undefined {
  if (value === undefined || value === null || value === 0) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    // 带 code：Web 路由要把它翻成 400（调用方的输入问题），而不是落到 500「插件内部出错」
    throw Object.assign(new Error("targetWords must be a positive integer (0 clears it)"), {
      code: "NN_BAD_TARGET_WORDS",
    });
  }
  if (value > 100_000_000) {
    throw Object.assign(new Error("targetWords is unreasonably large (at most 100000000)"), {
      code: "NN_BAD_TARGET_WORDS",
    });
  }
  return value;
}

/** 面板可选的工作区（来自 DSH 的登记表，以及本进程真会话用过的目录） */
export interface WorkspaceInfo {
  /** 登记表里的 id；未登记（只有会话用过）时就是目录本身 */
  id: string;
  path: string;
  title: string;
  /** 是否在 DSH 的工作区登记表里（决定重启后是否还在侧栏） */
  registered: boolean;
  status: "ok" | "missing-dir" | "unknown";
}

export interface WorkspaceListing {
  workspaces: WorkspaceInfo[];
  active: WorkspaceInfo | null;
  /** 部署默认目录（只在没有任何工作区时作为提示，不自动往里写） */
  defaultDirectory?: string;
  /** 这个组合里有没有工作区登记表（没有时面板只能列出会话用过的目录） */
  canCreate: boolean;
}

/** 面板请求携带的工作区引用（二选一；id 优先） */
export interface WorkspaceRef {
  id?: string;
  cwd?: string;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** realpath 失败（目录不存在/无权限）时返回原路径：后续校验会把它判成未登记 */
function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** 比较用的路径键：Windows 大小写不敏感，两种分隔符视为同一个 */
function pathKey(path: string): string {
  const normalized = canonicalPath(path).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

/** 稳定的短 id（FNV-1a）：同一工作目录每次拿到同一个合成会话 id */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function titleOfPath(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function cwdOfAgent(agent: { readonly session: { readonly header: { readonly cwd?: string } } }): string | undefined {
  const cwd = agent.session.header.cwd;
  return typeof cwd === "string" && cwd.trim() !== "" ? cwd : undefined;
}

export class NovelStore {
  private readonly ops: FsOps;
  private readonly ctx: Context;

  /**
   * 面板的**合成会话**：`sandboxPolicy.resolve` 要读会话的 projection，`{header:{cwd}}`
   * 的伪体会直接 TypeError。没有活会话的工作区因此造一个真的 `Session`（空日志），
   * 按目录缓存——它的 `header.cwd` 就是沙箱边界，写入仍然受部署默认 mode 约束。
   */
  private readonly panelSessions = new Map<string, SessionLike>();
  private sessionModulePromise: Promise<SessionModule | undefined> | undefined;

  /**
   * 本进程里会话真正用过的工作目录 → **那个会话的真品**。
   *
   * 用途：Web 面板的 `/api/novel.*` 路由没有会话上下文，cwd 只能由前端告知，
   * 而「前端说什么就照什么找」等于把任意目录读取开放出去，所以只认这里记录过的目录。
   *
   * 存 Session **真品**而不是 cwd 字符串：`ctx.sandboxPolicy.resolve({ session })` 会去读
   * 会话的 projection（`session.snapshotEvents()`），喂一个 `{ header: { cwd } }` 的伪造对象
   * 会直接抛 `TypeError: session.snapshotEvents is not a function`——三条路由会全部 500/400。
   */
  private readonly workspaces = new Map<string, { readonly header: { readonly cwd?: string } }>();

  constructor(
    ctx: Context,
    private readonly config: NovelConfig,
  ) {
    this.ctx = ctx;
    this.ops = new FsOps(ctx);
  }

  /** 由工具执行上下文得到文件会话（工作目录 + 取消信号 + 沙箱策略） */
  sessionOf(exec: ToolRunContext): FsSession {
    const session = this.ops.sessionOf(exec);
    this.remember(session.cwd, exec.agent?.session);
    return session;
  }

  /** 由命令处理器等没有 exec 的场景构造文件会话 */
  sessionFor(
    session: { readonly header: { readonly cwd?: string } } | undefined,
    signal?: AbortSignal,
  ): FsSession {
    const built = this.ops.sessionFor(session, signal);
    this.remember(built.cwd, session);
    return built;
  }

  /**
   * 记下「这个工作目录被哪个会话用过」。
   *
   * 只在**真有 Session** 时记：`sessionFor(undefined)` 会兜底到 `process.cwd()`，
   * 那条不该进白名单（否则面板可能去读一个没有任何会话用过的工作区，
   * 或把「单工作区自动解析」打掉变成 403）。
   */
  private remember(cwd: string, session: { readonly header: { readonly cwd?: string } } | undefined): void {
    if (session === undefined || session.header.cwd === undefined) return;
    this.workspaces.set(cwd, session);
  }

  /**
   * 解析 Web 面板请求要用的文件会话。
   *
   * 复用**当初记下的那个真 Session**（沙箱策略要读它的 projection，伪造不出来）。
   * `cwd` 不传时的语义：本进程只见过一个工作目录就直接用它（前端不必知道路径），
   * 见过多个则不猜——返回 undefined 由调用方要求前端明确指定，避免写错作品。
   */
  workspaceOf(cwd: string | null | undefined): FsSession | undefined {
    const key =
      cwd === null || cwd === undefined || cwd === ""
        ? this.workspaces.size === 1
          ? [...this.workspaces.keys()][0]
          : undefined
        : this.workspaces.has(cwd)
          ? cwd
          : undefined;
    if (key === undefined) return undefined;
    const session = this.workspaces.get(key);
    if (session === undefined) return undefined;
    return this.ops.sessionFor(session);
  }

  /**
   * 面板**写入**要用的文件会话：与 `workspaceOf` 同一个白名单，但**多带一个 actor**。
   *
   * 为什么必须带：写入后 `fsx` 会 `emit('fs/observed', target, …, actor)`，而
   * 「先读后写」策略取 owner 的方式是 `actor?.agent?.session`
   * （`dsh-fs-observation-policy/lib/index.js:29`）。HTTP 路由没有 exec，所以
   * `workspaceOf` 返回的会话 `actor` 是空的 → 面板写过的文件不会记账 →
   * 模型随后用首方 `write`/`edit` 会被要求"先读一遍"（写入明明刚发生过）。
   * 这里复用的正是记进白名单的**那个真 Session 对象**，所以策略照常记账——
   * 不需要新机制，也不留"面板是例外"这种口径。
   */
  writeWorkspaceOf(cwd: string | null | undefined): FsSession | undefined {
    const session = this.workspaceOf(cwd);
    if (session === undefined) return undefined;
    const header = session.cwd;
    const real = this.workspaces.get(header);
    return real === undefined ? session : { ...session, actor: { agent: { session: real } } };
  }

  /** 已知工作目录清单（供前端在 403 时自助纠正） */
  knownWorkspaces(): string[] {
    return [...this.workspaces.keys()];
  }

  // ── 工作区绑定（面板启动 / 无会话场景）─────────────────────────────
  // 旧版面板要求"先在本会话里跑一次 novel_* 工具"才能取数：HTTP 路由没有会话上下文，
  // 而白名单只记工具用过的目录。现在改成认 DSH 的**工作区登记表**（用户显式登记过的目录），
  // 并且按目录找活会话 / 合成会话——面板因此可以零前置地打开。

  private workspaceRegistry(): WorkspaceRegistryService | undefined {
    return this.ctx.get<WorkspaceRegistryService>("workspaceRegistry");
  }

  private liveAgents(): readonly {
    readonly session: { readonly header: { readonly cwd?: string } };
  }[] {
    return this.ctx.get<AgentsService>("agents")?.list() ?? [];
  }

  private findRecordedCwd(cwd: string): string | undefined {
    for (const known of this.workspaces.keys()) {
      if (samePath(known, cwd)) return known;
    }
    return undefined;
  }

  /** 这个目录有没有活着的真会话（优先用它：沙箱 mode 覆盖与观察记账都对得上） */
  private liveSessionFor(cwd: string): SessionLike | undefined {
    for (const agent of this.liveAgents()) {
      const agentCwd = cwdOfAgent(agent);
      if (agentCwd !== undefined && samePath(agentCwd, cwd)) {
        return agent.session as unknown as SessionLike;
      }
    }
    return undefined;
  }

  private async sessionModule(): Promise<SessionModule | undefined> {
    this.sessionModulePromise ??= loadHarnessModule<SessionModule>("@deepseek-ai/dsh-session").catch(
      (error: unknown) => {
        this.ctx.logger.warn(
          `dsh-novelnovel: panel sessions unavailable (${(error as Error).message})`,
        );
        return undefined;
      },
    );
    return this.sessionModulePromise;
  }

  /**
   * 没有活会话时造一个**真的** Session（空日志）并按目录缓存。
   *
   * 为什么不能只造 `{ header: { cwd } }`：`sandboxPolicy.resolve` 的 override 读取会调
   * `session.snapshotEvents()`（见 `dsh-session-projection` 的 `cellFor`），伪体会 TypeError。
   * 合成会话的 mode 是部署默认——面板不给自己提权，这正是期望的边界。
   */
  private async panelSessionFor(cwd: string): Promise<SessionLike> {
    const key = pathKey(cwd);
    const cached = this.panelSessions.get(key);
    if (cached !== undefined) return cached;
    const module = await this.sessionModule();
    if (module === undefined) {
      throw codedError(
        "NN_NO_SESSION",
        "this workspace has no live session and the plugin cannot create one in this composition; " +
          "open a conversation in that workspace first",
      );
    }
    const id = module.SessionId(`novel-panel-${shortHash(key)}`);
    const session = module.Session.create(id, [], {
      version: module.SESSION_FORMAT_VERSION,
      id,
      createdAt: Date.now(),
      cwd,
      isSeeded: false,
    });
    this.panelSessions.set(key, session);
    return session;
  }

  private async sessionForCwd(cwd: string): Promise<SessionLike> {
    const recorded = this.findRecordedCwd(cwd);
    if (recorded !== undefined) {
      const session = this.workspaces.get(recorded);
      if (session !== undefined) return session as unknown as SessionLike;
    }
    const live = this.liveSessionFor(cwd);
    if (live !== undefined) return live;
    return this.panelSessionFor(cwd);
  }

  private async isAllowedCwd(cwd: string): Promise<boolean> {
    if (this.findRecordedCwd(cwd) !== undefined) return true;
    if (this.liveSessionFor(cwd) !== undefined) return true;
    const registry = this.workspaceRegistry();
    if (registry !== undefined) {
      if (registry.list().some((workspace) => samePath(workspace.path, cwd))) return true;
      try {
        if ((await registry.resolveByPath(cwd)) !== undefined) return true;
      } catch {
        // 目录不存在时 resolveByPath 会 reject；按"未登记"处理
      }
    }
    return false;
  }

  /**
   * 解析面板请求要用的工作目录。
   *
   * 信任顺序：登记表 id → 本进程会话用过的目录 → 活会话目录。**不认任意路径**：
   * 前端能说的只是"哪个工作区"，能不能读写由这里判定（fence 只保证请求来自本页，
   * 不保证它没被改坏）。解析不出来时用带 code 的错误，路由层翻成 403/400。
   */
  private async resolveWorkspaceCwd(ref: WorkspaceRef): Promise<string> {
    const registry = this.workspaceRegistry();
    let candidate: string | undefined;
    let trusted = false;

    if (ref.id !== undefined && ref.id !== "") {
      const entity = registry?.get(ref.id);
      if (entity !== undefined) {
        candidate = entity.path;
        trusted = true;
      } else if (this.findRecordedCwd(ref.id) !== undefined) {
        candidate = ref.id;
        trusted = true;
      }
    }
    if (candidate === undefined && ref.cwd !== undefined && ref.cwd !== "") {
      candidate = ref.cwd;
    }
    if (candidate === undefined) {
      // 没带参数：只见过一个目录就它；否则活会话唯一时用它；再否则登记表第一个。
      const recorded = [...this.workspaces.keys()];
      if (recorded.length === 1) {
        candidate = recorded[0];
        trusted = true;
      } else {
        const liveCwds = this.liveAgents()
          .map(cwdOfAgent)
          .filter((cwd): cwd is string => cwd !== undefined);
        const distinct = [...new Map(liveCwds.map((cwd) => [pathKey(cwd), cwd])).values()];
        if (distinct.length === 1) {
          candidate = distinct[0];
          trusted = true;
        } else {
          const first = registry?.list()[0];
          if (first !== undefined) {
            candidate = first.path;
            trusted = true;
          } else if (recorded.length > 0) {
            candidate = recorded[recorded.length - 1];
            trusted = true;
          }
        }
      }
    }
    if (candidate === undefined) {
      throw codedError(
        "NN_NO_WORKSPACE",
        "no workspace is available yet: open a folder in the panel to start writing",
      );
    }
    if (!isAbsolute(candidate)) {
      throw codedError("NN_BAD_REQUEST", "workspace path must be absolute");
    }
    if (!trusted && !(await this.isAllowedCwd(candidate))) {
      throw codedError(
        "NN_UNKNOWN_WORKSPACE",
        "this directory is not a workspace known to this harness: pick it from the workspace list first",
      );
    }
    return canonicalPath(candidate);
  }

  /**
   * 面板请求的文件会话。`write` 时把真会话放进 actor，让「先读后写」策略照常记账
   * （与工具写入同一条路径；面板不是例外）。
   */
  async bindWorkspace(ref: WorkspaceRef = {}, write = false): Promise<FsSession> {
    const cwd = await this.resolveWorkspaceCwd(ref);
    const session = await this.sessionForCwd(cwd);
    const base = this.ops.sessionFor(session as unknown as { readonly header: { readonly cwd?: string } });
    if (!write) return base;
    return { ...base, actor: { agent: { session } } };
  }

  private async statusOf(workspace: WorkspaceEntity): Promise<WorkspaceInfo["status"]> {
    try {
      return await workspace.status();
    } catch {
      return "unknown";
    }
  }

  private async infoFor(cwd: string, registeredId?: string): Promise<WorkspaceInfo> {
    const registry = this.workspaceRegistry();
    const entity =
      registeredId === undefined
        ? registry?.list().find((workspace) => samePath(workspace.path, cwd))
        : registry?.get(registeredId);
    if (entity !== undefined) {
      return {
        id: entity.id,
        path: entity.path,
        title: entity.title || titleOfPath(entity.path),
        registered: true,
        status: await this.statusOf(entity),
      };
    }
    return {
      id: cwd,
      path: cwd,
      title: titleOfPath(cwd),
      registered: false,
      status: existsSync(cwd) ? "ok" : "missing-dir",
    };
  }

  /** 面板的工作区清单：登记表在前（侧栏顺序），再补本进程会话用过的目录 */
  async listWorkspaces(): Promise<WorkspaceListing> {
    const registry = this.workspaceRegistry();
    const infos = new Map<string, WorkspaceInfo>();
    for (const workspace of registry?.list() ?? []) {
      infos.set(pathKey(workspace.path), {
        id: workspace.id,
        path: workspace.path,
        title: workspace.title || titleOfPath(workspace.path),
        registered: true,
        status: await this.statusOf(workspace),
      });
    }
    const extras = [...this.workspaces.keys()];
    for (const agent of this.liveAgents()) {
      const cwd = cwdOfAgent(agent);
      if (cwd !== undefined) extras.push(cwd);
    }
    for (const cwd of extras) {
      const key = pathKey(cwd);
      if (infos.has(key)) continue;
      infos.set(key, await this.infoFor(cwd));
    }
    const workspaces = [...infos.values()];
    return {
      workspaces,
      active: await this.activeWorkspace(workspaces),
      ...(this.ctx.get<{ readonly defaultDirectory: string }>("workingDirectory") !== undefined
        ? {
            defaultDirectory: this.ctx.get<{ readonly defaultDirectory: string }>("workingDirectory")!
              .defaultDirectory,
          }
        : {}),
      canCreate: registry !== undefined,
    };
  }

  /** 面板当前绑定的是哪个工作区（给项目列表回显用） */
  async describeWorkspace(cwd: string): Promise<WorkspaceInfo> {
    return this.infoFor(cwd);
  }

  /**
   * 一个作品的**轻量指纹**：只 stat 几个索引文件 + 列一次 characters 目录，不读任何正文。
   *
   * 面板用它做自动刷新检测。`ctx.fs` 的 version 是 `dev:ino:size:mtimeNs:ctimeNs` 字符串，
   * 内容改动（哪怕字节数不变）也会变；所以这个指纹足够判断"磁盘上有没有人写过"。
   * 章节正文的改动会先经过 `patchChapter` 写索引，因此索引文件覆盖了 append/write；
   * 直接手改 `.md` 而不动索引的情况不在这个指纹里（面板仍可用「刷新」强制重取）。
   */
  async projectRevision(session: FsSession, projectId: string): Promise<string> {
    const files = [
      this.projectFile(projectId),
      this.lorebookFile(projectId),
      this.presetsFile(projectId),
      this.chapterIndexFile(projectId),
      this.stateFile(projectId),
      this.sourcesIndexFile(projectId),
    ];
    const parts: string[] = [];
    for (const file of files) {
      const target = await this.ops.resolve(file, session);
      const info = await this.ctx.fs.stat(target, session.signal);
      parts.push(`${file}:${info === undefined ? "absent" : String(info.version)}`);
    }
    const characters = await this.ops.listDir(this.charactersDir(projectId), session);
    parts.push(
      `characters:${characters
        .map((entry) => `${entry.name}:${entry.version === undefined ? "" : String(entry.version)}`)
        .sort()
        .join(",")}`,
    );
    return shortHash(parts.join("|"));
  }

  private async activeWorkspace(known?: WorkspaceInfo[]): Promise<WorkspaceInfo | null> {
    const workspaces = known ?? (await this.listWorkspaces()).workspaces;
    if (workspaces.length === 0) return null;
    // 只有一个活会话时它就是"当前"——多会话时没有请求级会话可依附，交给前端显示选择器
    const liveCwds = this.liveAgents()
      .map(cwdOfAgent)
      .filter((cwd): cwd is string => cwd !== undefined);
    const distinct = [...new Map(liveCwds.map((cwd) => [pathKey(cwd), cwd])).values()];
    if (distinct.length === 1) {
      return workspaces.find((workspace) => samePath(workspace.path, distinct[0])) ?? null;
    }
    return workspaces[0] ?? null;
  }

  /** 把一个已存在的目录登记成 DSH 工作区（面板的"打开文件夹"） */
  async createWorkspace(path: string): Promise<WorkspaceInfo> {
    const registry = this.workspaceRegistry();
    if (registry === undefined) {
      throw codedError(
        "NN_UNSUPPORTED",
        "this composition has no workspace registry, so the panel cannot add a folder",
      );
    }
    const trimmed = path.trim();
    if (trimmed === "" || !isAbsolute(trimmed)) {
      throw codedError("NN_BAD_REQUEST", "workspace path must be an absolute directory path");
    }
    let workspace: WorkspaceEntity;
    try {
      workspace = await registry.create(trimmed);
    } catch (error) {
      // 目录不存在/不是目录/realpath 失败：这是用户输入问题，不是插件内部错误
      throw codedError(
        "NN_BAD_REQUEST",
        `cannot add this workspace: ${(error as Error).message}`,
      );
    }
    return {
      id: workspace.id,
      path: workspace.path,
      title: workspace.title || titleOfPath(workspace.path),
      registered: true,
      status: await this.statusOf(workspace),
    };
  }

  /** 读工作区外的文本文件（预设/卡片导入用），文件不存在即报错 */
  async readTextFile(path: string, session: FsSession): Promise<string> {
    return this.ops.readText(path, session);
  }

  /**
   * 读 JSON 并带上 CAS 基准。所有「读-改-写」都必须走这里：
   * 先读后改的窗口内被别处改过时，写入必须失败而不是静默覆盖。
   */
  private async readJsonVersioned<T>(
    path: string,
    session: FsSession,
  ): Promise<{ value: T | null; basis: VersionBasis }> {
    const read = await this.ops.readTextVersioned(path, session);
    if (read === null) return { value: null, basis: { existed: false } };
    const basis: VersionBasis = { existed: true, version: read.version };
    try {
      // 数据文件是给人手改的（Notepad 等编辑器会写 BOM），解析前先去掉
      return { value: JSON.parse(read.text.replace(/^\uFEFF/, "")) as T, basis };
    } catch {
      throw new Error(`file is not valid JSON: ${path}`);
    }
  }

  // ── 路径 ──────────────────────────────────────────────────────────────

  private root(): string {
    return this.config.dataDir;
  }

  private projectsRoot(): string {
    return `${this.root()}/projects`;
  }

  private projectDir(id: string): string {
    return `${this.projectsRoot()}/${id}`;
  }

  /** 作品数据目录（相对工作目录），用于给用户/模型展示 */
  projectPath(id: string): string {
    return this.projectDir(id);
  }

  private projectFile(id: string): string {
    return `${this.projectDir(id)}/project.json`;
  }

  private lorebookFile(id: string): string {
    return `${this.projectDir(id)}/lorebook.json`;
  }

  private presetsFile(id: string): string {
    return `${this.projectDir(id)}/presets.json`;
  }

  private sourcesDir(id: string): string {
    return `${this.projectDir(id)}/sources`;
  }

  private sourcesIndexFile(id: string): string {
    return `${this.sourcesDir(id)}/index.json`;
  }

  private stateFile(id: string): string {
    return `${this.projectDir(id)}/state.json`;
  }

  private stateLogFile(id: string): string {
    return `${this.projectDir(id)}/state-log.jsonl`;
  }

  private sourceFile(id: string, sourceId: string): string {
    return `${this.sourcesDir(id)}/${sourceId}.json`;
  }
  private chapterDir(id: string): string {
    return `${this.projectDir(id)}/chapters`;
  }

  private chapterIndexFile(id: string): string {
    return `${this.chapterDir(id)}/index.json`;
  }

  private chapterFile(id: string, chapterId: string): string {
    return `${this.chapterDir(id)}/${chapterId}.md`;
  }

  private charactersDir(id: string): string {
    return `${this.projectDir(id)}/characters`;
  }

  private characterFile(id: string, characterId: string): string {
    return `${this.charactersDir(id)}/${characterId}.json`;
  }

  /** 头像文件路径：文件名取自角色记录（扩展名与真实媒体类型一致） */
  private characterAvatarPath(projectId: string, avatarFile: string): string {
    return `${this.charactersDir(projectId)}/${avatarFile}`;
  }

  private exportsDir(id: string): string {
    return `${this.projectDir(id)}/exports`;
  }

  // ── 工作区状态 ────────────────────────────────────────────────────────

  /**
   * 读取工作区状态。
   * workspace.json 读不出来时（损坏/被改成非 JSON）不抛错——否则所有工具都会失效——
   * 但要记下来，交给 resolveProjectId 决定是否必须显式指定作品，避免悄悄写错作品。
   */
  private async readWorkspace(
    session: FsSession,
  ): Promise<{ file: WorkspaceFile; basis: VersionBasis; error?: string }> {
    const fallback: WorkspaceFile = { version: WORKSPACE_VERSION, activeProject: null };
    // 先单独读一次文本：`readJsonVersioned` 在"文件在、但解析失败"时也返回 `existed: false`
    // （它的契约是"有没有读出值"）。而基准的 `existed` 必须如实反映**文件在不在**——
    // 否则写入会选 createIfAbsent，撞上那个坏文件报 "cannot overwrite … without reading it
    // first"，于是 workspace.json 一旦写坏，所有「写指针」的入口（action=create / action=use）
    // 全部失败，而错误文案还把用户指向"你没先读它"。
    const raw = await this.ops.readTextVersioned(`${this.root()}/workspace.json`, session);
    if (raw === null) return { file: fallback, basis: { existed: false } };
    const basis: VersionBasis = { existed: true, version: raw.version };
    try {
      const parsed = JSON.parse(raw.text.replace(/^\uFEFF/, "")) as WorkspaceFile;
      return { file: parsed ?? fallback, basis };
    } catch (error: unknown) {
      return {
        file: fallback,
        basis,
        error: `${(error as Error).message} (workspace.json is unreadable; the pointer will be rebuilt)`,
      };
    }
  }

  private async writeWorkspace(
    session: FsSession,
    file: WorkspaceFile,
    basis: VersionBasis,
  ): Promise<void> {
    await this.ops.writeJson(`${this.root()}/workspace.json`, file, session, basis);
  }

  /**
   * 切换当前作品。CAS 冲突会重试整个「读-改-写」——
   * 并发切换只是互相覆盖指针，重读一次就能收敛，不值得报错打断用户。
   */
  async setActiveProject(session: FsSession, projectId: string): Promise<void> {
    await withStaleRetry(async () => {
      const { file, basis } = await this.readWorkspace(session);
      file.activeProject = projectId;
      await this.writeWorkspace(session, file, basis);
    });
  }

  // ── 作品 ──────────────────────────────────────────────────────────────

  /**
   * 遍历作品目录并逐个读取。
   * 单个作品目录读不出来（project.json 损坏、被外部改成非 JSON 等）时跳过并记录，
   * 不让一个坏目录把整个插件的入口都堵死——否则 list / 解析当前作品全都会失败。
   * `read` 里抛错同样算作该目录不可读。
   *
   * **目录名就是作品 id**（所有读写路径都走 projectDir(id)）。project.json 里的
   * `id` 字段只是当初创建时抄的一份，用户复制/改名目录后就会与目录名分叉——
   * 那时以目录名为准，并把不一致记进 unreadable 让 `action=list` 点名，
   * 而不是让「列表显示 A、写入落在 B」这种事发生。
   */
  private async scanProjectDirs<T>(
    session: FsSession,
    read: (project: NovelProject, dir: string, active: string | null) => Promise<T>,
  ): Promise<{
    items: T[];
    unreadable: UnreadableProject[];
    active: string | null;
    workspaceError?: string;
  }> {
    const workspace = await this.readWorkspace(session);
    const active = workspace.file.activeProject;
    const entries = await this.ops.listDir(this.projectsRoot(), session);
    const items: T[] = [];
    const unreadable: UnreadableProject[] = [];
    for (const entry of entries) {
      if (entry.type !== "directory") continue;
      try {
        const project = await this.ops.readJson<NovelProject>(
          this.projectFile(entry.name),
          session,
        );
        if (!project) {
          // 目录在、project.json 不在：多半是「删作品」与并发写入撞在一起（写入会 mkdir -p
          // 把刚删掉的目录重新建出来）。静默 continue 会让它变成**不可见的幽灵**——
          // 列表既不显示也不报不可读，而正文确实躺在盘上。点名它。
          throw new Error(
            "this directory has no project.json (probably left over from a delete that raced " +
              "with a write). Remove the directory, or recreate project.json to use it",
          );
        }
        if (typeof project.id === "string" && project.id !== entry.name) {
          throw new Error(
            `project.json id "${project.id}" does not match its directory name "${entry.name}". ` +
              "The directory name is authoritative — set project.id to it (or remove the field) to use this project",
          );
        }
        items.push(await read({ ...project, id: entry.name }, entry.name, active));
      } catch (error: unknown) {
        unreadable.push({ id: entry.name, error: (error as Error).message });
      }
    }
    return {
      items,
      unreadable,
      active,
      ...(workspace.error ? { workspaceError: workspace.error } : {}),
    };
  }

  /**
   * 解析作品引用所需的最小信息。
   * 只读 project.json + chapters/index.json——解析引用不需要章节正文，
   * 而统计字数要读遍全书，那条路径只留给列表展示（listProjects）。
   */
  async listProjectRefs(session: FsSession): Promise<ProjectRefListing> {
    const scan = await this.scanProjectDirs<ProjectRef>(session, async (project, dir, active) => {
      // 读一次索引：与 listProjects 保持同一套「坏目录」判定口径（索引损坏同样算不可读）
      await this.listChapterMetas(session, dir);
      return {
        id: project.id,
        title: project.title,
        createdAt: project.createdAt,
        active: dir === active,
      };
    });
    return {
      projects: scan.items.sort((a, b) => a.createdAt - b.createdAt),
      unreadable: scan.unreadable,
      ...(scan.workspaceError ? { workspaceError: scan.workspaceError } : {}),
    };
  }

  /** 列出全部作品（含章节数与总字数，供列表展示；解析引用请用 listProjectRefs） */
  async listProjects(session: FsSession): Promise<ProjectListing> {
    const scan = await this.scanProjectDirs<ProjectSummary>(session, async (project, dir, active) => {
      // 只要章节数与总字数——走**不读正文**的那条路（按文件大小校验的缓存）。
      // 原来这里 `listChapters` 把全书正文读一遍才算出一个总字数：
      // 实测 300 章 912 次 ctx.fs 调用、257ms，而列作品列表只为看"哪本书有多大"。
      const { chapterCount, words } = await this.listChapterWordCounts(session, dir);
      return {
        project,
        chapterCount,
        words,
        active: dir === active,
      };
    });
    return {
      projects: scan.items.sort((a, b) => a.project.createdAt - b.project.createdAt),
      unreadable: scan.unreadable,
      ...(scan.workspaceError ? { workspaceError: scan.workspaceError } : {}),
    };
  }

  /**
   * 解析作品引用：id / 标题（可部分匹配）/ 序号；缺省用当前作品。
   *
   * 缺省且当前作品不可用（没设过、或 workspace.json 损坏）时：只有一个作品才自动选中，
   * 有多个作品则要求显式指定——否则会把正文悄悄写进错误的作品里。
   */
  async resolveProjectId(session: FsSession, ref?: string): Promise<string> {
    const { projects, unreadable, workspaceError } = await this.listProjectRefs(session);
    if (projects.length === 0) {
      throw new Error(
        unreadable.length > 0
          ? `no readable novel project: ${unreadable
              .map((item) => `${item.id} (${item.error})`)
              .join(", ")} — fix or remove those directories under ${this.projectsRoot()}`
          : "no novel project yet — create one with novel_project action=create",
      );
    }
    const wanted = ref?.trim();
    if (!wanted) {
      const current = projects.find((p) => p.active);
      if (current) return current.id;
      if (projects.length === 1) return projects[0].id;
      throw new Error(
        `no current project: pass project=<id> explicitly. Available: ${projects
          .map((p) => `${p.id} (${p.title})`)
          .join(", ")}` +
          (workspaceError
            ? `. The workspace pointer is unreadable (${workspaceError}); repair ${this.root()}/workspace.json or pick one with novel_project action=use`
            : ". Pick one with novel_project action=use"),
      );
    }
    const lower = wanted.toLowerCase();
    const exact = projects.find((p) => p.id === wanted || p.title.toLowerCase() === lower);
    if (exact) return exact.id;
    const asIndex = Number(wanted);
    if (Number.isInteger(asIndex) && asIndex >= 1 && asIndex <= projects.length) {
      return projects[asIndex - 1].id;
    }
    const partial = projects.filter((p) => p.title.toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0].id;
    throw new Error(
      `project "${wanted}" not found or ambiguous. Available: ${projects
        .map((p) => `${p.id} (${p.title})`)
        .join(", ")}` +
        (unreadable.length > 0
          ? `. Unreadable project directories: ${unreadable.map((item) => item.id).join(", ")}`
          : ""),
    );
  }

  async readProject(session: FsSession, projectId: string): Promise<NovelProject> {
    const project = await this.ops.readJson<NovelProject>(this.projectFile(projectId), session);
    if (!project) throw new Error(`project not found: ${projectId} (check the project id)`);
    return project;
  }

  private async slugForTitle(session: FsSession, title: string): Promise<string> {
    const base =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "novel";
    const entries = await this.ops.listDir(this.projectsRoot(), session);
    const taken = new Set(entries.map((entry) => entry.name));
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    throw new Error(`cannot allocate a project directory for title "${title}"`);
  }

  async createProject(
    session: FsSession,
    input: {
      title: string;
      synopsis?: string;
      worldbuilding?: string;
      authorNote?: string;
      outline?: string;
      targetWords?: number;
    },
  ): Promise<NovelProject> {
    const title = input.title.trim();
    if (!title) throw new Error("project title is required");
    const targetWords = normalizeTargetWords(input.targetWords);
    const id = await this.slugForTitle(session, title);
    const now = Date.now();
    const project: NovelProject = {
      id,
      title,
      synopsis: input.synopsis?.trim() ?? "",
      worldbuilding: input.worldbuilding?.trim() ?? "",
      authorNote: input.authorNote?.trim() ?? "",
      // outline 是可选字段：没给（或只给了空白）就**不写这个键**，
      // 新建的 project.json 与旧版逐字相同——可选字段在数据文件里也要看得见。
      ...(input.outline?.trim() ? { outline: input.outline.trim() } : {}),
      ...(targetWords === undefined ? {} : { targetWords }),
      createdAt: now,
      updatedAt: now,
    };
    await this.ops.writeJson(this.projectFile(id), project, session, undefined, false);
    await this.ops.writeJson(this.lorebookFile(id), [], session, undefined, false);
    await this.ops.writeJson(
      this.presetsFile(id),
      { activePresetId: null, presets: [] } satisfies PresetFile,
      session,
      undefined,
      false,
    );
    await this.ops.writeJson(
      this.chapterIndexFile(id),
      { items: [] } satisfies ChapterIndex,
      session,
      undefined,
      false,
    );
    await this.setActiveProject(session, id);
    return project;
  }

  async updateProject(
    session: FsSession,
    projectId: string,
    patch: Partial<
      Pick<NovelProject, "title" | "synopsis" | "worldbuilding" | "authorNote" | "outline">
    > & {
      /** 全书目标字数；`null` 或 0 = 删掉这个字段（与 `review: null` 同口径） */
      targetWords?: number | null;
    },
  ): Promise<NovelProject> {
    if (patch.title !== undefined && !patch.title.trim()) {
      throw new Error("project title cannot be empty");
    }
    // 「读-改-写」必须带 CAS 基准 + 重试：同一轮里的两个并行 update（或两个会话）
    // 否则会互相静默覆盖——两边都报成功，只有一个字段活下来。
    return withStaleRetry(async () => {
      const { value: project, basis } = await this.readJsonVersioned<NovelProject>(
        this.projectFile(projectId),
        session,
      );
      if (project === null) throw new Error(`project "${projectId}" not found`);
      if (patch.title !== undefined) project.title = patch.title.trim();
      if (patch.synopsis !== undefined) project.synopsis = patch.synopsis;
      if (patch.worldbuilding !== undefined) project.worldbuilding = patch.worldbuilding;
      if (patch.authorNote !== undefined) project.authorNote = patch.authorNote;
      // 与其他字段同一口径：**空串是清空**，不把空串当成"没传"（那样模型永远删不掉大纲）。
      // 这里不做 trim：`outline` 是可选字段、读侧按 trim 后为空视为没有，所以留一个空串
      // 与删掉键在语义上等价，但存储形状保持稳定（不必为一个字段再分叉写入路径）。
      if (patch.outline !== undefined) project.outline = patch.outline;
      // 数值字段没有"空串"可用，所以清空是显式的 `null` / `0`：写 `delete` 让
      // `project.json` 回到没有这个键的形状（可选字段的缺失就是"没设目标"）
      if (patch.targetWords !== undefined) {
        const target = normalizeTargetWords(patch.targetWords);
        if (target === undefined) delete project.targetWords;
        else project.targetWords = target;
      }
      project.updatedAt = Date.now();
      await this.ops.writeJson(this.projectFile(projectId), project, session, basis);
      return project;
    });
  }

  async deleteProject(
    session: FsSession,
    projectId: string,
    confirm: boolean | undefined,
  ): Promise<void> {
    if (!isDestructiveConfirmed(confirm)) {
      throw new Error(
        "refusing to delete a project without confirm=true — confirm with the user first",
      );
    }
    // 必须先确认这是已解析出的作品目录，避免把任意目录名删掉
    await this.readProject(session, projectId);
    await this.ops.removeDir(this.projectDir(projectId), session);
    await withStaleRetry(async () => {
      const { file, basis } = await this.readWorkspace(session);
      if (file.activeProject !== projectId) return;
      file.activeProject = null;
      await this.writeWorkspace(session, file, basis);
    });
  }

  // ── 世界观词条 ────────────────────────────────────────────────────────

  /**
   * 世界书词条的**宽松**读：文件损坏时退化为空数组并记下原因，
   * 让 `novel_context` / `/novel` / 导出仍然可用——一个坏文件不该把整个简报堵死。
   * 决定写入的路径必须用 readLorebookStrict：静默当空值会把坏文件覆盖掉。
   */
  async readLorebookDiagnosed(
    session: FsSession,
    projectId: string,
  ): Promise<{ entries: LoreEntry[]; error?: string }> {
    const read = await this.ops.readJsonOrDiagnose<LoreEntry[]>(
      this.lorebookFile(projectId),
      session,
    );
    if (read.error !== undefined) return { entries: [], error: read.error };
    return { entries: read.value ?? [] };
  }

  async readLorebook(session: FsSession, projectId: string): Promise<LoreEntry[]> {
    return (await this.readLorebookDiagnosed(session, projectId)).entries;
  }

  private async readLorebookStrict(
    session: FsSession,
    projectId: string,
  ): Promise<{ entries: LoreEntry[]; basis: VersionBasis }> {
    const { value, basis } = await this.readJsonVersioned<LoreEntry[]>(
      this.lorebookFile(projectId),
      session,
    );
    if (value === null && basis.existed) {
      throw new Error(
        `cannot update the lorebook: ${this.lorebookFile(projectId)} is not valid JSON. ` +
          "Fix it (or delete the file to start from an empty lorebook), then retry.",
      );
    }
    return { entries: value ?? [], basis };
  }

  private async writeLorebook(
    session: FsSession,
    projectId: string,
    entries: LoreEntry[],
    basis: VersionBasis,
  ): Promise<void> {
    await this.ops.writeJson(this.lorebookFile(projectId), entries, session, basis);
  }

  // ── 资料源（sources）────────────────────────────────────────────────
  // 设计见 docs/design/sources-and-state.md。第一刀只做：拆解 + 落盘 + 把**可注入通道**并进
  // 世界书（带 source/channel）。规则区/状态层的注入在下一刀，所以这里不碰 prompt。

  async listSources(session: FsSession, projectId: string): Promise<SourceRecord[]> {
    const { value } = await this.readJsonVersioned<SourceRecord[]>(this.sourcesIndexFile(projectId), session);
    return value ?? [];
  }

  async readSource(
    session: FsSession,
    projectId: string,
    sourceId: string,
  ): Promise<StoredSource | undefined> {
    const { value } = await this.readJsonVersioned<StoredSource>(this.sourceFile(projectId, sourceId), session);
    return value ?? undefined;
  }

  /**
   * 导入一个资料源。
   *
   * 先按"卡"解析（PNG/JSON 卡都走 `parseCharacterBytes`），失败再按"独立世界书"解析——
   * 这个顺序是有意的：卡解析器会按**魔数**嗅探，误判成本很低；而世界书 JSON 没有魔数，
   * 反过来先试世界书会把卡当成世界书读出垃圾。
   */
  async importSource(
    session: FsSession,
    projectId: string,
    filePath: string,
  ): Promise<{ record: SourceRecord; payload: DecomposedSource; report: string[]; merged: { added: number; skipped: number } }> {
    const bytes = await this.ops.readBytesOrNull(filePath, session);
    if (bytes === null || bytes === undefined) throw new Error(`找不到要导入的文件：${filePath}`);
    return this.importSourceBytes(session, projectId, bytes, filePath);
  }

  /**
   * 同一套拆解/落盘链路，但**字节由调用方直接给**（面板上传走这条）。
   * 与 `importCharacterBytes` 同一个理由：不为一次上传在用户数据目录里留中间文件。
   */
  async importSourceBytes(
    session: FsSession,
    projectId: string,
    bytes: Uint8Array,
    originName: string,
  ): Promise<{ record: SourceRecord; payload: DecomposedSource; report: string[]; merged: { added: number; skipped: number } }> {
    if (bytes.byteLength === 0) throw new Error("empty upload");

    let payload: DecomposedSource;
    let kind: "card" | "lore-book";
    // **按结构判断，不要"先试卡、失败再试书"**：卡解析器对任意 JSON 不一定抛错（会得到一张空卡），
    // 世界书就会被当成 0 条目的卡静默吞掉（端到端测试抓到过）。
    // PNG 魔数 → 卡；JSON 顶层是数组或含 entries → 世界书；其余 → 卡。
    const isPng =
      bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    let structuredBook = false;
    if (!isPng) {
      try {
        const parsedJson: unknown = JSON.parse(new TextDecoder().decode(bytes));
        structuredBook =
          Array.isArray(parsedJson) ||
          (typeof parsedJson === "object" &&
            parsedJson !== null &&
            "entries" in (parsedJson as Record<string, unknown>));
      } catch {
        structuredBook = false;
      }
    }
    try {
      if (structuredBook) throw new Error("structured world book, not a character card");
      const parsed = await parseCharacterBytes(bytes, originName);
      payload = decomposeCard(parsed.character, parsed.loreEntries);
      kind = "card";
    } catch (cardError) {
      const text = new TextDecoder().decode(bytes);
      let book;
      try {
        book = parseWorldBook(text);
      } catch (bookError) {
        throw new Error(
          `既不是角色卡，也不是世界书：卡解析失败（${(cardError as Error).message}）；` +
            `世界书解析失败（${(bookError as Error).message}）`,
        );
      }
      const notes = [...book.notes];
      const entries = classifyEntries(book.entries, notes);
      payload = {
        kind: "lore-book",
        name: book.name,
        meta: null,
        entries,
        rules: joinRules(entries),
        initvarText: pickInitvar(entries).text,
        notes,
      };
      kind = "lore-book";
    }

    const record: SourceRecord = {
      id: uid(),
      kind,
      name: payload.name,
      enabled: true,
      priority: await this.nextSourcePriority(session, projectId),
      originFile: originName,
      originSize: bytes.length,
      createdAt: Date.now(),
      counts: channelCounts(payload.entries),
    };
    const stored: StoredSource = { record, payload };

    // 先写源本体，再并入世界书：反过来的话，世界书写成功、源写失败会留下"孤儿词条"，
    // 在面板上连来源都查不到（与 createChapter「先正文后索引」同一套顺序口径）。
    await this.ops.writeJson(this.sourceFile(projectId, record.id), stored, session);
    const index = await this.listSources(session, projectId);
    await withStaleRetry(async () => {
      const { value, basis } = await this.readJsonVersioned<SourceRecord[]>(this.sourcesIndexFile(projectId), session);
      const current = value ?? [];
      current.push(record);
      await this.ops.writeJson(this.sourcesIndexFile(projectId), current, session, basis);
    });
    void index;

    const injectable = payload.entries
      .filter((entry) => INJECTABLE_CHANNELS.includes(entry.channel))
      .map((entry) => ({
        name: entry.name,
        keys: entry.keys,
        content: entry.content,
        enabled: entry.enabled,
        source: record.id,
        channel: entry.channel,
        // 世界书保真：constant 决定"有关键词也常驻"，position 决定常驻块位置
        ...(entry.constant === true ? { constant: true } : {}),
        ...(entry.position === undefined ? {} : { position: entry.position }),
      }));
    const merged = await this.addLoreEntries(session, projectId, injectable);

    return { record, payload, report: formatImportReport(payload), merged: { added: merged.added, skipped: merged.skipped } };
  }

  async setSourceEnabled(
    session: FsSession,
    projectId: string,
    sourceId: string,
    enabled: boolean,
  ): Promise<SourceRecord> {
    return withStaleRetry(async () => {
      const { value, basis } = await this.readJsonVersioned<SourceRecord[]>(this.sourcesIndexFile(projectId), session);
      const records = value ?? [];
      const record = records.find((item) => item.id === sourceId);
      if (record === undefined) throw new Error(`没有这个资料源：${sourceId}`);
      record.enabled = enabled;
      await this.ops.writeJson(this.sourcesIndexFile(projectId), records, session, basis);
      return record;
    });
  }

  /** 新源排到最后（priority 越大越靠后；文风叠加时按它排） */
  private async nextSourcePriority(session: FsSession, projectId: string): Promise<number> {
    const records = await this.listSources(session, projectId);
    return records.reduce((max, item) => Math.max(max, item.priority), 0) + 10;
  }
  async addLoreEntries(
    session: FsSession,
    projectId: string,
    entries: Omit<LoreEntry, "id">[],
  ): Promise<{ added: number; skipped: number; total: number }> {
    return withStaleRetry(async () => {
      const { entries: current, basis } = await this.readLorebookStrict(session, projectId);
      const seen = new Set(current.map((e) => `${e.name}\u0000${e.content.trim()}`));
      let added = 0;
      let skipped = 0;
      for (const entry of entries) {
        const key = `${entry.name}\u0000${entry.content.trim()}`;
        if (seen.has(key)) {
          skipped++;
          continue;
        }
        seen.add(key);
        // 关键词在写入时规范化：只有分隔符的输入（`,,` / `、` / ` , `）拆完是空数组，
        // 注入侧会当成**常驻注入**（每回合全文进提示词），而列表却显示"有关键词"。
        current.push({ ...entry, id: uid(), keys: normalizeLoreKeys(entry.keys) });
        added++;
      }
      if (added > 0) await this.writeLorebook(session, projectId, current, basis);
      return { added, skipped, total: current.length };
    });
  }

  async updateLoreEntry(
    session: FsSession,
    projectId: string,
    ref: string,
    patch: {
      name?: string;
      keys?: string;
      content?: string;
      enabled?: boolean;
      toggle?: boolean;
      /** 世界书保真字段（面板可改）：`constant` 决定"有关键词也常驻" */
      constant?: boolean;
      /** `null` = 删掉这个可选字段 */
      position?: "before_char" | "after_char" | null;
      /** `null` = 删掉这个可选字段（回到按 keys 推断） */
      channel?: LoreEntry["channel"] | null;
    },
  ): Promise<LoreEntry> {
    // add 侧会 trim name/keys/content；update 侧同样处理，否则 " 旧伤 " / "" 会落盘，
    // 之后精确与唯一部分匹配全都失效（只能靠 id 找）。
    if (patch.name !== undefined && !patch.name.trim()) {
      throw new Error("lorebook entry name cannot be empty");
    }
    return withStaleRetry(async () => {
      const { entries, basis } = await this.readLorebookStrict(session, projectId);
      const entry = this.findLoreEntry(entries, ref, projectId);
      if (patch.name !== undefined) entry.name = patch.name.trim();
      if (patch.keys !== undefined) entry.keys = normalizeLoreKeys(patch.keys);
      if (patch.content !== undefined) entry.content = patch.content;
      if (patch.enabled !== undefined) entry.enabled = patch.enabled;
      if (patch.constant !== undefined) {
        if (patch.constant) entry.constant = true;
        else delete entry.constant;
      }
      if (patch.position !== undefined) {
        if (patch.position === null) delete entry.position;
        else entry.position = patch.position;
      }
      if (patch.channel !== undefined) {
        if (patch.channel === null) delete entry.channel;
        else entry.channel = patch.channel;
      }
      // toggle 在解析出唯一词条之后再翻转，避免部分匹配时读到错误的前值
      if (patch.toggle === true) entry.enabled = !entry.enabled;
      await this.writeLorebook(session, projectId, entries, basis);
      return entry;
    });
  }

  async removeLoreEntry(session: FsSession, projectId: string, ref: string): Promise<LoreEntry> {
    return withStaleRetry(async () => {
      const { entries, basis } = await this.readLorebookStrict(session, projectId);
      const entry = this.findLoreEntry(entries, ref, projectId);
      await this.writeLorebook(
        session,
        projectId,
        entries.filter((e) => e.id !== entry.id),
        basis,
      );
      return entry;
    });
  }

  /**
   * 解析词条引用：id / 名称精确 / 名称部分匹配。
   * 候选清单截断为前 20 条——几千个词条时把它整份塞进模型可见的错误文本，
   * 一次拼错就吃掉大量上下文。
   */
  private findLoreEntry(entries: LoreEntry[], ref: string, projectId: string): LoreEntry {
    const wanted = ref.trim();
    const lower = wanted.toLowerCase();
    const exact = entries.find((e) => e.id === wanted || e.name.toLowerCase() === lower);
    if (exact) return exact;
    const partial = entries.filter((e) => e.name.toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0];
    if (entries.length === 0) throw new Error(`project "${projectId}" has no lorebook entries yet`);
    const names = entries.map((e) => e.name);
    const shown = names.slice(0, 20).join(", ");
    const more = names.length > 20 ? ` … and ${names.length - 20} more` : "";
    throw new Error(
      partial.length > 1
        ? `lorebook entry "${ref}" is ambiguous: ${partial.map((e) => e.name).join(", ")}`
        : `lorebook entry "${ref}" not found. Available: ${shown}${more}`,
    );
  }

  // ── 写作预设 ──────────────────────────────────────────────────────────

  /**
   * 写作预设的宽松读：文件坏了退化为空并记原因（简报要能继续组装）。
   * 决定写入的路径用 readPresetsStrict。
   */
  async readPresetsDiagnosed(
    session: FsSession,
    projectId: string,
  ): Promise<{ file: PresetFile; error?: string }> {
    const read = await this.ops.readJsonOrDiagnose<PresetFile>(
      this.presetsFile(projectId),
      session,
    );
    if (read.error !== undefined) {
      return { file: { activePresetId: null, presets: [] }, error: read.error };
    }
    return { file: read.value ?? { activePresetId: null, presets: [] } };
  }

  async readPresets(session: FsSession, projectId: string): Promise<PresetFile> {
    return (await this.readPresetsDiagnosed(session, projectId)).file;
  }

  private async readPresetsStrict(
    session: FsSession,
    projectId: string,
  ): Promise<{ file: PresetFile; basis: VersionBasis }> {
    const { value, basis } = await this.readJsonVersioned<PresetFile>(
      this.presetsFile(projectId),
      session,
    );
    if (value === null && basis.existed) {
      throw new Error(
        `cannot change presets: ${this.presetsFile(projectId)} is not valid JSON. ` +
          "Fix it (or delete the file to start from no presets), then retry.",
      );
    }
    return { file: value ?? { activePresetId: null, presets: [] }, basis };
  }

  private async writePresets(
    session: FsSession,
    projectId: string,
    file: PresetFile,
    basis: VersionBasis,
  ): Promise<void> {
    await this.ops.writeJson(this.presetsFile(projectId), file, session, basis);
  }

  /**
   * 按新的 kind 重算激活指针，返回「现在还生效吗」。
   *
   * 同名重导入如果换了 kind（context ⇄ system ⇄ instruct），原 id 虽然还在，
   * `activePreset()` 却会对 instruct 返回 null——简报静默退回内置默认提示词，
   * 而返回信息说「stays active」。所以替换后必须重算并如实报告。
   */
  private reconcileActivePreset(file: PresetFile): void {
    const active = file.presets.find((p) => p.id === file.activePresetId);
    if (active && active.kind === "instruct") file.activePresetId = null;
  }

  /** 从 JSON 文本导入预设（识别裸预设与合订信封，见 presetImport.ts） */
  async importPreset(
    session: FsSession,
    projectId: string,
    text: string,
  ): Promise<{ preset: Preset; note?: string; activated: boolean; replacedActive: boolean }> {
    const { preset, note } = parsePresetFile(text);
    return withStaleRetry(async () => {
      const { file, basis } = await this.readPresetsStrict(session, projectId);
      const existing = file.presets.findIndex((p) => p.name === preset.name);
      // 同名重导入是替换：必须沿用原 id，否则 activePresetId 会指向已删除的 id，
      // 表现为「列表里显示有激活项，但组装简报时静默退回内置默认提示词」。
      const replacedId = existing >= 0 ? file.presets[existing].id : null;
      const stored: Preset = { ...preset, id: replacedId ?? uid(), createdAt: Date.now() };
      if (existing >= 0) file.presets[existing] = stored;
      else file.presets.push(stored);
      let activated = false;
      // 首个可用预设自动激活：instruct 只存档，不参与提示词组装
      if (stored.kind !== "instruct" && file.activePresetId === null) {
        file.activePresetId = stored.id;
        activated = true;
      }
      // 替换可能把原来的激活项变成 instruct（或反之）：先记下原状态，重算后如实报告
      const wasActive = replacedId !== null && file.activePresetId === replacedId;
      this.reconcileActivePreset(file);
      const replacedActive = wasActive && file.activePresetId === replacedId;
      await this.writePresets(session, projectId, file, basis);
      return { preset: stored, ...(note ? { note } : {}), activated, replacedActive };
    });
  }

  async addPreset(
    session: FsSession,
    projectId: string,
    input: { name: string; systemPrompt?: string; storyString?: string },
  ): Promise<{ preset: Preset; activated: boolean }> {
    const name = input.name.trim();
    if (!name) throw new Error("preset name is required");
    return withStaleRetry(async () => {
      const { file, basis } = await this.readPresetsStrict(session, projectId);
      // 同名并存会让 resolvePreset 的精确匹配永远命中第一个、第二个只能靠 id 操作，
      // 所以这里直接拒绝，指路去用 action=update。
      if (file.presets.some((p) => p.name === name)) {
        throw new Error(
          `a preset named "${name}" already exists — edit it with action=update, ` +
            "or pick a different name",
        );
      }
      const preset: Preset = {
        id: uid(),
        name,
        systemPrompt: input.systemPrompt ?? "",
        storyString: input.storyString ?? "",
        kind: input.storyString ? "context" : "system",
        createdAt: Date.now(),
      };
      file.presets.push(preset);
      // 首个预设自动激活：否则用户会以为已经生效
      const activated = file.activePresetId === null;
      if (activated) file.activePresetId = preset.id;
      await this.writePresets(session, projectId, file, basis);
      return { preset, activated };
    });
  }

  /** 解析预设引用：id / 名称精确 / 名称唯一部分匹配（与章节、角色卡的解析口径一致） */
  async resolvePreset(session: FsSession, projectId: string, ref: string): Promise<Preset> {
    const file = await this.readPresets(session, projectId);
    const all = file.presets;
    const wanted = ref.trim();
    const exact = all.find(
      (preset) => preset.id === wanted || preset.name.toLowerCase() === wanted.toLowerCase(),
    );
    if (exact) return exact;
    const partial = all.filter((preset) =>
      preset.name.toLowerCase().includes(wanted.toLowerCase()),
    );
    if (partial.length === 1) return partial[0];
    if (all.length === 0) {
      throw new Error(`project "${projectId}" has no presets yet — import one first`);
    }
    const shown = all.slice(0, 20).map((preset) => `${preset.id} (${preset.name})`);
    const more = all.length > 20 ? ` … and ${all.length - 20} more` : "";
    throw new Error(
      partial.length > 1
        ? `preset "${ref}" is ambiguous: ${partial.map((preset) => preset.name).join(", ")}`
        : `preset "${ref}" not found. Available: ${shown.join(", ")}${more}`,
    );
  }

  async updatePreset(
    session: FsSession,
    projectId: string,
    presetId: string,
    patch: { name?: string; systemPrompt?: string; storyString?: string },
  ): Promise<Preset> {
    if (patch.name !== undefined && !patch.name.trim()) {
      throw new Error("preset name cannot be empty");
    }
    return withStaleRetry(async () => {
      const { file, basis } = await this.readPresetsStrict(session, projectId);
      const preset = file.presets.find((p) => p.id === presetId);
      if (!preset) throw new Error(`preset not found: ${presetId}`);
      if (patch.name !== undefined) preset.name = patch.name.trim();
      if (patch.systemPrompt !== undefined) preset.systemPrompt = patch.systemPrompt;
      if (patch.storyString !== undefined) {
        preset.storyString = patch.storyString;
        // kind 跟着内容走：story_string 有了就是 context，否则退回 system
        preset.kind = patch.storyString.trim() ? "context" : "system";
      }
      this.reconcileActivePreset(file);
      await this.writePresets(session, projectId, file, basis);
      return preset;
    });
  }

  /**
   * 激活/停用预设。传 null 表示停用（回到内置默认）。
   * 只接受已解析出的 presetId——引用解析统一走 resolvePreset。
   */
  async activatePreset(
    session: FsSession,
    projectId: string,
    presetId: string | null,
  ): Promise<PresetFile> {
    return withStaleRetry(async () => {
      const { file, basis } = await this.readPresetsStrict(session, projectId);
      if (presetId !== null) {
        const preset = file.presets.find((p) => p.id === presetId);
        if (!preset) throw new Error(`preset not found: ${presetId}`);
        if (preset.kind === "instruct") {
          throw new Error(
            `preset "${preset.name}" is an instruct preset: it only controls dialogue formatting, ` +
              `which the harness owns, so it is archived but never applied`,
          );
        }
        file.activePresetId = preset.id;
      } else {
        file.activePresetId = null;
      }
      await this.writePresets(session, projectId, file, basis);
      return file;
    });
  }

  async removePreset(session: FsSession, projectId: string, presetId: string): Promise<Preset> {
    return withStaleRetry(async () => {
      const { file, basis } = await this.readPresetsStrict(session, projectId);
      const preset = file.presets.find((p) => p.id === presetId);
      if (!preset) throw new Error(`preset not found: ${presetId}`);
      file.presets = file.presets.filter((p) => p.id !== presetId);
      if (file.activePresetId === presetId) file.activePresetId = null;
      await this.writePresets(session, projectId, file, basis);
      return preset;
    });
  }

  /** 当前参与提示词组装的预设（instruct 不参与，未激活时为 null） */
  activePreset(file: PresetFile): Preset | null {
    if (!file.activePresetId) return null;
    const preset = file.presets.find((p) => p.id === file.activePresetId) ?? null;
    return preset && preset.kind !== "instruct" ? preset : null;
  }

  // ── 章节 ──────────────────────────────────────────────────────────────

  /** 读章节索引 + CAS 基准（改动索引的路径必须用它） */
  private async readChapterIndexVersioned(
    session: FsSession,
    projectId: string,
  ): Promise<{ index: ChapterIndex; basis: VersionBasis }> {
    const { value, basis } = await this.readJsonVersioned<ChapterIndex>(
      this.chapterIndexFile(projectId),
      session,
    );
    return { index: sanitizeChapterIndex(value ?? { items: [] }), basis };
  }

  private async readChapterIndex(session: FsSession, projectId: string): Promise<ChapterIndex> {
    return (await this.readChapterIndexVersioned(session, projectId)).index;
  }

  /**
   * 写索引前的安全闸：**只要目录里存在索引未引用的 `.md`，就拒绝写入**。
   *
   * 为什么不能只看"索引是否存在"：索引是给人手改的普通文件，把它改成 `{}`、`[]`、`null`
   * 或 `{"items":null}` 时 JSON **能解析**、`basis.existed === true`，于是旧的存在性判定直接放行，
   * 紧接着写入「只含新章」的索引——全书大纲（标题/标签/顺序）一次性消失，已有正文全成孤儿，
   * 而工具还报成功。所以判据必须是内容层面的：**索引没引用到的正文文件**。
   *
   * 同一个检查顺带让另外两种残骸可见：并发建章重试留下的孤儿 `.md`、
   * 以及 `moveChapter` 旧实现把 payload 与基准分开读时丢掉的那一章。
   *
   * @param index 即将写入的索引（新的那份，不是读到的旧那份）
   * @param known 目录里实际存在的 `.md` 文件名（不含扩展名）
   */
  private assertNoOrphanChapters(
    index: ChapterIndex,
    known: string[],
    projectId: string,
  ): void {
    const referenced = new Set(index.items.map((item) => item.id));
    const orphans = known.filter((name) => !referenced.has(name));
    if (orphans.length === 0) return;
    throw new Error(
      `${orphans.length} chapter file(s) under ${this.chapterDir(projectId)} are not listed in ` +
        `chapters/index.json (e.g. ${orphans.slice(0, 3).join(", ")}). Writing this index would drop them ` +
        "from the outline even though their text is still on disk. Repair chapters/index.json (or move " +
        "those .md files away), then retry.",
    );
  }

  /** 目录里已存在的正文文件名（不含 `.md`），用于孤儿检查 */
  private async chapterBodyIds(session: FsSession, projectId: string): Promise<string[]> {
    const entries = await this.ops.listDir(this.chapterDir(projectId), session);
    return entries
      .filter((entry) => entry.type === "file" && entry.name.endsWith(".md"))
      .map((entry) => entry.name.slice(0, -3));
  }

  private async writeChapterIndex(
    session: FsSession,
    projectId: string,
    index: ChapterIndex,
    basis: VersionBasis,
  ): Promise<void> {
    // 所有写索引的路径都过这道闸：新索引里没有的正文文件一旦存在，就说明这次写入会
    // 把它们从大纲里丢掉（索引被手改成 {}、并发重试留下的孤儿、旧实现丢章都长这样）。
    const known = await this.chapterBodyIds(session, projectId);
    this.assertNoOrphanChapters(index, known, projectId);
    await this.ops.writeJson(this.chapterIndexFile(projectId), index, session, basis);
  }

  async listChapterMetas(session: FsSession, projectId: string): Promise<ChapterMeta[]> {
    const index = await this.readChapterIndex(session, projectId);
    return [...index.items].sort((a, b) => a.sortOrder - b.sortOrder);
  }

  /**
   * 索引里列着、正文文件却不在的章节 id。
   *
   * 这是"半步状态"的读侧口径：`deleteChapter` 先删正文再改索引，一旦在两步之间被取消或失败，
   * 索引就还列着那一章。此前 `listChapters` 会把它显示成 `(empty)`、0 字（正文读不到就当空串），
   * 而同一个 `action=read` 却报 "body file is missing"——同一份数据两种说法，用户看不出哪个是真的。
   * 现在列表也如实点名（见 `tools/chapter.ts` 的 list 输出），半步状态立刻可见。
   */
  async chaptersWithMissingBody(session: FsSession, projectId: string): Promise<string[]> {
    const metas = await this.listChapterMetas(session, projectId);
    const present = new Set(await this.chapterBodyIds(session, projectId));
    return metas.filter((meta) => !present.has(meta.id)).map((meta) => meta.id);
  }

  /**
   * 写作进度：共几章 / 已有几章正文 / 还没写的章节（按顺序，第一个就是"下一章"）。
   *
   * **一次 `listDir`，不读任何正文**：自动写作循环每轮都要问「还剩几章、下一章是谁」，
   * 让它自己去 `action=list` 数（那会把每章正文与预览都拉进上下文）既贵又容易数错。
   * 判据是「正文文件在不在、是不是空的」——这正是 `listDir` 给得起的。
   */
  async chapterProgress(session: FsSession, projectId: string): Promise<ChapterProgress> {
    const metas = await this.listChapterMetas(session, projectId);
    const sizes = await this.chapterBodySizes(session, projectId);
    const pending = metas.filter((meta) => (sizes.get(meta.id) ?? 0) === 0);
    return { total: metas.length, written: metas.length - pending.length, pending };
  }

  /** 章节列表（带正文与字数）：正文以文件为准，agent 直接改文件也能反映出来 */
  async listChapters(session: FsSession, projectId: string): Promise<Chapter[]> {
    const metas = await this.listChapterMetas(session, projectId);
    return this.readChapterBodies(session, projectId, metas);
  }

  /**
   * 各章字数（**不读正文**，走按文件大小校验的缓存），并返回总字数。
   *
   * 给"只想显示一本书有多大"的地方用（`novel_project action=list` 与 `/novel list`）——
   * 它们原先为了一个总字数把全书正文读一遍（实测 300 章 912 次 ctx.fs 调用、257ms）。
   * `novel_chapter action=list` **不走这条路**：它按 README 的承诺重新读文件，
   * 所以那里显示的字数永远是正文的真实值。
   */
  async listChapterWordCounts(
    session: FsSession,
    projectId: string,
  ): Promise<{ chapterCount: number; words: number }> {
    const metas = await this.listChapterMetas(session, projectId);
    const sizes = await this.chapterBodySizes(session, projectId);
    let words = 0;
    const fresh: { id: string; words: number; size: number }[] = [];
    for (const meta of metas) {
      const size = sizes.get(meta.id);
      const cached = meta.wordsCache;
      if (size !== undefined && cached !== undefined && cached.size === size) {
        words += cached.words;
        continue;
      }
      // 大小对得上才算命中；文件不在（size undefined）读数就是 0，与"正文缺失"一致
      const content = size === undefined ? "" : ((await this.ops.readTextOrNull(this.chapterFile(projectId, meta.id), session)) ?? "");
      const measured = countWords(content);
      words += measured;
      if (size !== undefined) fresh.push({ id: meta.id, words: measured, size });
    }
    if (fresh.length > 0) await this.rememberChapterWords(session, projectId, fresh);
    return { chapterCount: metas.length, words };
  }

  /**
   * 章节列表 + **逐章字数**，走按文件大小校验的缓存：面板的章节列表要显示每章字数
   * （体量条），但为了一个数字把全书正文读一遍在长篇上不可接受。
   * 缓存缺失或大小对不上时才读那一章（与 `listChapterWordCounts` 同一套判据）。
   */
  async listChapterSummaries(
    session: FsSession,
    projectId: string,
  ): Promise<{ meta: ChapterMeta; words: number; hasBody: boolean }[]> {
    const metas = await this.listChapterMetas(session, projectId);
    const sizes = await this.chapterBodySizes(session, projectId);
    const fresh: { id: string; words: number; size: number }[] = [];
    const out: { meta: ChapterMeta; words: number; hasBody: boolean }[] = [];
    for (const meta of metas) {
      const size = sizes.get(meta.id);
      if (size === undefined) {
        out.push({ meta, words: 0, hasBody: false });
        continue;
      }
      const cached = meta.wordsCache;
      if (cached !== undefined && cached.size === size) {
        out.push({ meta, words: cached.words, hasBody: true });
        continue;
      }
      const content = (await this.ops.readTextOrNull(this.chapterFile(projectId, meta.id), session)) ?? "";
      const words = countWords(content);
      fresh.push({ id: meta.id, words, size });
      out.push({ meta, words, hasBody: true });
    }
    if (fresh.length > 0) await this.rememberChapterWords(session, projectId, fresh);
    return out;
  }

  /**
   * 读**给定这批**章节的正文，同时算出字数（**总是读文件**，不使用字数缓存——
   * 调用方要正文，缓存给不了）。
   *
   * 两个用途：`listChapters`（全书）与 `novel_chapter action=list` 的分页窗口。
   * 分页时只读窗口——几千章的书只翻一页不该把整本读一遍（实测 60 章就 201 次 ctx.fs 调用，
   * 且每一章都进模型上下文）。
   */
  async readChapterBodies(
    session: FsSession,
    projectId: string,
    metas: readonly ChapterMeta[],
  ): Promise<Chapter[]> {
    const chapters: Chapter[] = [];
    const fresh: { id: string; words: number; size: number }[] = [];
    const sizes = await this.chapterBodySizes(session, projectId);
    for (const meta of metas) {
      const content = (await this.ops.readTextOrNull(this.chapterFile(projectId, meta.id), session)) ?? "";
      const words = countWords(content);
      chapters.push({ ...meta, content, words });
      // 顺手把字数缓存喂上：正文已经在手里了，白算不用可惜（下次只要字数的调用就能省掉重读）
      const size = sizes.get(meta.id);
      if (size !== undefined && (meta.wordsCache?.size !== size || meta.wordsCache.words !== words)) {
        fresh.push({ id: meta.id, words, size });
      }
    }
    if (fresh.length > 0) await this.rememberChapterWords(session, projectId, fresh);
    return chapters;
  }

  /**
   * 目录里各章节正文文件的字节数（一次 `listDir`，不是逐章 `stat`）。
   * 返回的名字到大小的映射，键是**文件名去掉 `.md`**（即章节 id）。
   */
  private async chapterBodySizes(
    session: FsSession,
    projectId: string,
  ): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const entries = await this.ops.listDir(this.chapterDir(projectId), session);
    for (const entry of entries) {
      if (entry.type !== "file" || entry.size === undefined) continue;
      if (!entry.name.endsWith(".md")) continue;
      sizes.set(entry.name.slice(0, -3), entry.size);
    }
    return sizes;
  }

  /**
   * 把刚量出来的字数写回索引（尽力而为）。
   *
   * 纯优化：**失败不影响本次返回**（字数已经算出来了）。但写入必须**守卫**——这中间可能有并发
   * 建章/删章，直接覆盖就会把新章节从索引里抹掉。所以重读索引、逐条比 id 与 size 都对得上才写，
   * 对不上就整批放弃（下次再算一遍即可）。
   */
  private async rememberChapterWords(
    session: FsSession,
    projectId: string,
    measured: readonly { id: string; words: number; size: number }[],
  ): Promise<void> {
    try {
      await withStaleRetry(async () => {
        const { index, basis } = await this.readChapterIndexVersioned(session, projectId);
        const byId = new Map(measured.map((item) => [item.id, item]));
        let changed = false;
        const items = index.items.map((meta) => {
          const hit = byId.get(meta.id);
          if (hit === undefined) return meta;
          if (meta.wordsCache?.size === hit.size && meta.wordsCache.words === hit.words) return meta;
          changed = true;
          return { ...meta, wordsCache: { words: hit.words, size: hit.size } };
        });
        if (!changed) return;
        await this.writeChapterIndex(session, projectId, { items }, basis);
      });
    } catch {
      // 缓存写不进去只是下次多读一遍正文，不该让"列个目录"失败
    }
  }

  /**
   * 解析章节引用：id / 标题（精确或唯一部分匹配）/ 第N章。
   *
   * **顺序很关键**：先 id、再**标题**、最后才按序号。反过来的话，一个形如 `3` 的引用
   * 会被当成"第 3 章"——即使存在一章标题就叫「3」，或者模型把引用写成 `第3章 觉醒`
   * 这种带尾随文字的形态时，用户拿到的是另一章的正文，而且**不报错**。
   * 序号只认「没有任何标题匹配」这一种情况，并在歧义时报出来。
   */
  async resolveChapterId(
    session: FsSession,
    projectId: string,
    ref: string,
  ): Promise<ChapterMeta> {
    const items = await this.listChapterMetas(session, projectId);
    if (items.length === 0) {
      throw new Error(`project "${projectId}" has no chapters yet — create one first`);
    }
    const wanted = (ref ?? "").trim();
    if (wanted === "") {
      throw new Error(
        `chapter reference is empty. Pass a chapter id, its title, or "第N章". Available: ${items
          .map((m, i) => `${i + 1}. ${m.title} (${m.id})`)
          .join(", ")}`,
      );
    }

    // 1) id 精确
    const byId = items.find((m) => m.id === wanted);
    if (byId) return byId;

    // 2) 标题精确 → 唯一部分匹配（在序号之前：标题是更强的意图表达）
    const lower = wanted.toLowerCase();
    const byTitle = items.find((m) => m.title.toLowerCase() === lower);
    if (byTitle) return byTitle;
    const partial = items.filter((m) => m.title.toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0];

    // 3) 序号：仅当没有任何标题命中时才允许（避免"标题叫 3 的章"被序号抢走）
    const ordinal = /^\s*(?:第)?(\d+)(?:章|节|话|回)?\s*$/.exec(wanted);
    if (ordinal !== null && partial.length === 0) {
      const n = Number(ordinal[1]);
      if (n >= 1 && n <= items.length) return items[n - 1];
      throw new Error(
        `chapter ordinal ${String(n)} is out of range (this project has ${String(items.length)} chapters). Available: ${items
          .map((m, i) => `${i + 1}. ${m.title} (${m.id})`)
          .join(", ")}`,
      );
    }

    throw new Error(
      partial.length > 1
        ? `chapter "${ref}" is ambiguous: ${partial.map((m) => m.title).join(", ")}`
        : `chapter "${ref}" not found. Available: ${items
            .map((m, i) => `${i + 1}. ${m.title} (${m.id})`)
            .join(", ")}`,
    );
  }

  /**
   * 读章节正文 + CAS 基准。
   * 索引里有条目但正文文件不见了时**报错**，而不是返回空串：否则后续 append 会把
   * 「正文被外部删掉」伪装成「新建了一个空章」。
   */
  private async readChapterBodyVersioned(
    session: FsSession,
    projectId: string,
    chapterId: string,
  ): Promise<{ text: string; basis: VersionBasis }> {
    const read = await this.ops.readTextVersioned(this.chapterFile(projectId, chapterId), session);
    if (read === null) {
      throw new Error(
        `chapter body is missing: ${this.chapterFile(projectId, chapterId)} — the index still lists ` +
          "this chapter. Restore the file, or delete the chapter and create it again.",
      );
    }
    return { text: read.text, basis: { existed: true, version: read.version } };
  }

  async readChapter(session: FsSession, projectId: string, ref: string): Promise<Chapter> {
    const meta = await this.resolveChapterId(session, projectId, ref);
    const content = await this.ops.readTextOrNull(this.chapterFile(projectId, meta.id), session);
    if (content === null) {
      // 索引里说有这么一章，正文文件却不在：这跟"空章"是两回事。
      // 静默返回空串会把「正文被删了」伪装成「这章还没写」，用户会以为内容丢了却查不出原因。
      throw new Error(
        `chapter "${meta.title}" [${meta.id}] is listed in chapters/index.json but its body file is missing ` +
          `(expected ${this.chapterFile(projectId, meta.id)}). The file was deleted or moved outside the plugin.`,
      );
    }
    return { ...meta, content, words: countWords(content) };
  }

  /**
   * 新建章节。
   * 顺序是「先写正文、再写索引」：索引写失败只会留一个孤儿 .md（可见、可修），
   * 反过来的话索引里会多出一个没有正文的章节（`readChapter` 立刻报错）。
   */
  async createChapter(
    session: FsSession,
    projectId: string,
    input: { title: string; content?: string; tags?: string[]; position?: number; goal?: string },
  ): Promise<Chapter> {
    const title = input.title.trim();
    if (!title) throw new Error("chapter title is required");
    return withStaleRetry(async () => {
      const { index, basis } = await this.readChapterIndexVersioned(session, projectId);
      // 索引被手改坏（`{}`/`[]`/`null`）时的保护不在这里，而在 writeChapterIndex 的孤儿检查里：
      // 那样无论从哪条路径写索引都拦得住，不依赖调用方记得先调一次。
      const id = uid().replace(/-/g, "").slice(0, 10);
      const position =
        input.position === undefined || input.position < 1
          ? index.items.length + 1
          : Math.min(input.position, index.items.length + 1);
      index.items.splice(position - 1, 0, {
        id,
        title,
        tags: input.tags ?? [],
        sortOrder: position - 1,
        // goal 与 outline 同一口径：没给就**不写这个键**（旧形状的索引里看不到新字段）
        ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
        updatedAt: Date.now(),
      });
      index.items = index.items.map((item, i) => ({ ...item, sortOrder: i }));
      const content = input.content ?? "";
      await this.ops.writeText(this.chapterFile(projectId, id), content, session);
      await this.writeChapterIndex(session, projectId, index, basis);
      return { ...index.items[position - 1], content, words: countWords(content) };
    });
  }

  /**
   * 改动章节元数据。索引是共享文件（并发建章/移动/改名都会撞它），
   * 所以 CAS 冲突重试整个「读-改-写」：重读一次拿到最新顺序再套用同一处 patch。
   */
  private async patchChapter(
    session: FsSession,
    projectId: string,
    chapterId: string,
    patch: (meta: ChapterMeta) => void,
  ): Promise<ChapterMeta> {
    return withStaleRetry(async () => {
      const { index, basis } = await this.readChapterIndexVersioned(session, projectId);
      const meta = index.items.find((item) => item.id === chapterId);
      if (!meta) throw new Error(`chapter not found: ${chapterId}`);
      patch(meta);
      meta.updatedAt = Date.now();
      await this.writeChapterIndex(session, projectId, index, basis);
      return meta;
    });
  }

  /**
   * 覆写章节正文（`action=write` 的落盘口）。
   *
   * **没有外部基准时，自己先读一次拿到基准**：`action=write` 是"整体替换"，
   * 而它的典型用法是「先 read 让模型看到全文 → 模型重写 → write 回来」，那中间有一个
   * 跨工具调用的窗口——用户或另一个会话在这段时间里直接编辑正文（README 就是这么建议的）
   * 就会被静默覆盖，而且正文没有历史可恢复。
   * 收不进单次调用（模型看不见版本号），但至少把窗口从「两次调用之间」缩到「一次调用内」：
   * 读到的版本若在写入前被改过，CAS 会失败并让调用方重试，而不是无声覆盖。
   */
  async writeChapterBody(
    session: FsSession,
    projectId: string,
    chapterId: string,
    content: string,
    expected?: VersionBasis,
  ): Promise<Chapter> {
    const meta = await this.patchChapter(session, projectId, chapterId, () => {});
    const basis = expected ?? (await this.readChapterBodyVersioned(session, projectId, chapterId)).basis;
    try {
      await this.ops.writeText(this.chapterFile(projectId, chapterId), content, session, basis);
    } catch (error: unknown) {
      // **刻意不在这里套 withStaleRetry**：那会把"模型 read 之后、write 之前有人改了文件"
      // 这个**跨调用窗口**也一起重试掉，等于静默覆盖别人的编辑（实测过：套上重试后终态是
      // 覆写内容，外部改动消失）。单次调用内的宇宙射线级冲突重试一下没问题，但跨调用窗口
      // 必须让调用方知道。
      // 这里只把 fs-local 的裸错（`cannot write "…" stale`）翻成模型可执行的文案。
      if (isStaleVersion(error)) {
        throw Object.assign(
          new Error(
            `chapter body changed on disk since it was read (${this.chapterFile(projectId, chapterId)}) — ` +
              "read the chapter again, redo your edits on the latest text, then write.",
          ),
          { code: "NN_STALE_VERSION", cause: error },
        );
      }
      throw error;
    }
    return { ...meta, content, words: countWords(content) };
  }

  /**
   * 面板保存正文：**内容相等**才算"没人动过"。
   *
   * 为什么不用版本号：`ctx.fs` 的版本是不透明对象，要经 HTTP 序列化再送回来（能不能还原
   * 得靠 provider 的实现，不该赌）；而"面板当时看到的那份文本"本来就在手里——直接比对内容
   * 既不需要序列化，冲突时也能把话说清楚。
   *
   * 拿到**同一次读**的 basis 再写，所以 `ctx.fs` 那一层的 CAS 照样成立：
   * 这两步之间被谁改过仍然会失败，不会静默覆盖。
   */
  async writeChapterBodyIfUnchanged(
    session: FsSession,
    projectId: string,
    chapterId: string,
    content: string,
    expectedText: string,
  ): Promise<Chapter> {
    const { text: current, basis } = await this.readChapterBodyVersioned(
      session,
      projectId,
      chapterId,
    );
    if (current !== expectedText) {
      throw Object.assign(
        new Error(
          "this chapter changed while you were editing it (the model or another window wrote it). " +
            "Reload the chapter and redo your edit on the current text — nothing was saved.",
        ),
        { code: "NN_STALE_VERSION" },
      );
    }
    return this.writeChapterBody(session, projectId, chapterId, content, basis);
  }

  /**
   * 追加正文（续写的落地写入口）。   *
   * 负载**不做 trim**：前导空行与 markdown 硬换行（行尾两空格）都是正文的一部分，
   * 「追加」不应该顺手重写它们。只在需要时补一个段落分隔。
   */
  async appendChapterBody(
    session: FsSession,
    projectId: string,
    chapterId: string,
    text: string,
  ): Promise<Chapter> {
    // 模型会把 `<UpdateVariable>…` 写在正文末尾：**先剥下来**（正文只留小说），
    // 写成功之后再应用状态——顺序很重要：正文写失败就不该改状态。
    const { body: appendText, blocks: updateBlocks } = extractUpdateBlocks(text);
    const appended = await withStaleRetry(async () => {
      const { text: current, basis } = await this.readChapterBodyVersioned(
        session,
        projectId,
        chapterId,
      );
      const joined =
        current.length === 0
          ? appendText
          : current.replace(/\n*$/, "") + "\n\n" + appendText.replace(/\n*$/, "") + "\n";
      return this.writeChapterBody(session, projectId, chapterId, joined, basis);
    });
    if (updateBlocks.length > 0) {
      await this.applyStateUpdate(session, projectId, updateBlocks, chapterId);
    }
    return appended;
  }

  // ── 状态层（MVU 兼容）────────────────────────────────────────────────
  // 变量树落 `state.json`，变更落 `state-log.jsonl`（append-only，人可读）。
  // 正文里的 `<UpdateVariable>` 在 append 时被剥掉并应用——见 appendChapterBody。

  async readState(
    session: FsSession,
    projectId: string,
  ): Promise<{ tree: StateTree; updatedAt: number | null }> {
    const { value } = await this.readJsonVersioned<{ tree?: StateTree; updatedAt?: number }>(
      this.stateFile(projectId),
      session,
    );
    return { tree: value?.tree ?? {}, updatedAt: value?.updatedAt ?? null };
  }

  /** 用某个资料源的 `[initvar]` 初始化状态树（同一份源重复初始化 = 覆盖，日志里会说明） */
  async initStateFromSource(
    session: FsSession,
    projectId: string,
    sourceId: string,
  ): Promise<{ tree: StateTree; keys: number; sourceName: string }> {
    const source = await this.readSource(session, projectId, sourceId);
    if (source === undefined) throw new Error(`没有这个资料源：${sourceId}`);
    const text = source.payload.initvarText.trim();
    if (text === "") {
      throw new Error(`资料源「${source.record.name}」没有状态初值（导入时没判出 state 通道的条目）`);
    }
    const tree = parseInitvar(text);
    await this.saveState(session, projectId, tree);
    await this.appendStateLog(projectId, session, {
      at: Date.now(),
      chapter: null,
      kind: "init",
      note: `from source ${source.record.name}`,
      applied: [],
      rejected: [],
    });
    return { tree, keys: Object.keys(tree).length, sourceName: source.record.name };
  }

  async saveState(session: FsSession, projectId: string, tree: StateTree): Promise<void> {
    await withStaleRetry(async () => {
      const { basis } = await this.readJsonVersioned(this.stateFile(projectId), session);
      await this.ops.writeJson(
        this.stateFile(projectId),
        { version: 1, tree, updatedAt: Date.now() },
        session,
        basis,
      );
    });
  }

  /** 应用一批已经拆好的 `<UpdateVariable>` 块；返回逐条结果（工具的 summary 要用） */
  async applyStateUpdate(
    session: FsSession,
    projectId: string,
    blocks: string[],
    chapterId: string | null,
  ): Promise<{
    applied: { op: string; path: string; created?: boolean }[];
    rejected: { op: string; path: string; reason: string }[];
    errors: string[];
    tree: StateTree;
  }> {
    const current = await this.readState(session, projectId);
    let tree = current.tree;
    const applied: { op: string; path: string; created?: boolean }[] = [];
    const rejected: { op: string; path: string; reason: string }[] = [];
    const errors: string[] = [];
    const analyses: string[] = [];
    for (const block of blocks) {
      const parsed = parseUpdateBlock(block);
      if (parsed.error !== undefined) {
        errors.push(parsed.error);
        continue;
      }
      if (parsed.analysis !== "") analyses.push(parsed.analysis);
      const outcome = applyPatch(tree, parsed.patch);
      tree = outcome.tree;
      applied.push(...outcome.applied);
      rejected.push(...outcome.rejected);
    }
    if (applied.length > 0) await this.saveState(session, projectId, tree);
    await this.appendStateLog(projectId, session, {
      at: Date.now(),
      chapter: chapterId,
      kind: "update",
      analysis: analyses.join("\n"),
      applied,
      rejected,
      ...(errors.length > 0 ? { errors } : {}),
    });
    return { applied, rejected, errors, tree };
  }

  async readStateLog(
    session: FsSession,
    projectId: string,
    limit = 20,
  ): Promise<Record<string, unknown>[]> {
    const text = await this.ops.readTextOrNull(this.stateLogFile(projectId), session);
    if (text === null || text === undefined) return [];
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
    const tail = limit > 0 ? lines.slice(-limit) : lines;
    return tail.flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
  }

  /** 日志是 append-only：读-追加-写（带 CAS），失败不阻断状态更新本身 */
  private async appendStateLog(
    projectId: string,
    session: FsSession,
    entry: Record<string, unknown>,
  ): Promise<void> {
    try {
      await withStaleRetry(async () => {
        const { value, basis } = await this.readJsonVersioned<never>(
          this.stateLogFile(projectId),
          session,
        );
        void value;
        const existing =
          (await this.ops.readTextOrNull(this.stateLogFile(projectId), session)) ?? "";
        const next = `${existing}${existing === "" || existing.endsWith("\n") ? "" : "\n"}${JSON.stringify(entry)}\n`;
        await this.ops.writeText(this.stateLogFile(projectId), next, session, basis);
      });
    } catch {
      // 日志只是为了让人能回看：写不进去不该让「状态已更新」变成失败
    }
  }

  /** 供简报使用：渲染后的状态文本（没有状态时返回空串） */
  async stateForPrompt(session: FsSession, projectId: string): Promise<string> {
    const { tree } = await this.readState(session, projectId);
    return Object.keys(tree).length === 0 ? "" : renderState(tree);
  }

  async updateChapterMeta(
    session: FsSession,
    projectId: string,
    chapterId: string,
    patch: {
      title?: string;
      tags?: string[];
      addTags?: string[];
      removeTags?: string[];
      goal?: string;
      summary?: string;
      /** 自检结论（`novel_review` 写）；`null` = 清掉记录（重写一章后重新计数） */
      review?: ChapterReview | null;
    },
  ): Promise<ChapterMeta> {
    return this.patchChapter(session, projectId, chapterId, (meta) => {
      if (patch.title !== undefined) {
        const title = patch.title.trim();
        if (!title) throw new Error("chapter title cannot be empty");
        meta.title = title;
      }
      if (patch.tags !== undefined) meta.tags = patch.tags;
      if (patch.addTags !== undefined) {
        meta.tags = [...new Set([...meta.tags, ...patch.addTags])];
      }
      if (patch.removeTags !== undefined) {
        const drop = new Set(patch.removeTags);
        meta.tags = meta.tags.filter((tag) => !drop.has(tag));
      }
      // 大纲第三层/摘要：与其他字段同一口径——**空串是清空**，不当成"没传"。
      // 两者都是可选字段，读侧（novel_context 的 goal、检索结果的 summary）按 trim 后为空
      // 视为没有，所以清空后简报立刻退回旧形状，而不是留一行空的"本章目标："。
      if (patch.goal !== undefined) meta.goal = patch.goal;
      if (patch.summary !== undefined) meta.summary = patch.summary;
      // 自检计数必须落盘（模型自己数记不住）；`null` 是显式清除，`undefined` 才是"没传"。
      if (patch.review === null) delete meta.review;
      else if (patch.review !== undefined) meta.review = patch.review;
    });
  }

  /** 移动章节：复用 domain/reorder.ts 的排序语义（sortOrder 归一化为 0..n-1） */
  async moveChapter(
    session: FsSession,
    projectId: string,
    chapterId: string,
    targetId: string,
    position: "before" | "after",
  ): Promise<ChapterMeta[]> {
    return withStaleRetry(async () => {
      // payload 与 CAS 基准必须来自**同一次读**：分两次读的话，基准是在 payload 之后取的，
      // 于是并发建章/改名落在两次读之间时 CAS 必然通过 → 那边的新章节被这份旧列表静默覆盖。
      const { index, basis } = await this.readChapterIndexVersioned(session, projectId);
      const items = [...index.items].sort((a, b) => a.sortOrder - b.sortOrder);
      const reordered = computeReorder(items, chapterId, targetId, position);
      if (!reordered) {
        const available = items.map((m) => `${m.title} (${m.id})`).join(", ");
        throw new Error(
          `cannot move chapter: "${chapterId}" → ${position} "${targetId}". Available: ${available}`,
        );
      }
      await this.writeChapterIndex(session, projectId, { items: reordered }, basis);
      return reordered;
    });
  }

  /**
   * 删除章节。**先删正文、再改索引**：反过来一旦删文件失败，章节已经从书里消失、
   * 工具却报错，模型会再删一次，而残留的 .md 永远不可见也没人清理。
   */
  async deleteChapter(
    session: FsSession,
    projectId: string,
    chapterId: string,
    confirm: boolean | undefined,
  ): Promise<ChapterMeta> {
    if (!isDestructiveConfirmed(confirm)) {
      throw new Error(
        "refusing to delete a chapter without confirm=true — confirm with the user first",
      );
    }
    return withStaleRetry(async () => {
      const { index, basis } = await this.readChapterIndexVersioned(session, projectId);
      const meta = index.items.find((item) => item.id === chapterId);
      if (!meta) throw new Error(`chapter not found: ${chapterId}`);
      index.items = index.items
        .filter((item) => item.id !== chapterId)
        .map((item, i) => ({ ...item, sortOrder: i }));
      await this.ops.removeFile(this.chapterFile(projectId, chapterId), session);
      await this.writeChapterIndex(session, projectId, index, basis);
      return meta;
    });
  }

  async search(
    session: FsSession,
    projectId: string,
    query: string,
    limit: number,
  ): Promise<SearchMatch<string>[]> {
    const chapters = await this.listChapters(session, projectId);
    return searchChapters(chapters, query, { maxTotal: limit });
  }

  // ── 角色卡 ────────────────────────────────────────────────────────────

  /**
   * 角色卡列表。单张卡手改坏时跳过并点名（与作品目录同一口径），
   * 而不是让 `novel_context` / `novel_character list` 整体失效。
   */
  async listCharactersDiagnosed(
    session: FsSession,
    projectId: string,
  ): Promise<{
    characters: StoredCharacter[];
    broken: { file: string; error: string }[];
    /**
     * 有头像文件、却没有同名 `.json` 卡片的**孤儿**。
     *
     * `importCharacter` 的顺序是「写头像（node:fs，不受沙箱与取消约束）→ 写卡片 → 合并词条」，
     * 在头像之后、卡片之前被取消就会留下它。读路径只扫 `*.json`，所以这种头像**既不显示、
     * 也不清理**——同一个残骸还会让 `characters/` 目录看起来像坏了。点名它，用户才知道能删。
     */
    orphanAvatars: string[];
    /** 每个角色卡文件的读取版本，供「读-改-写」当 CAS 基准（键为文件名） */
    bases: Map<string, VersionBasis>;
  }> {
    const dir = this.charactersDir(projectId);
    const entries = await this.ops.listDir(dir, session);
    const characters: StoredCharacter[] = [];
    const broken: { file: string; error: string }[] = [];
    const bases = new Map<string, VersionBasis>();
    const cardIds = new Set<string>();
    for (const entry of entries) {
      if (entry.type !== "file" || !entry.name.endsWith(".json")) continue;
      cardIds.add(entry.name.slice(0, -".json".length));
      const read = await this.ops.readJsonOrDiagnose<StoredCharacter>(
        `${dir}/${entry.name}`,
        session,
      );
      if (read.error !== undefined) {
        broken.push({ file: `${dir}/${entry.name}`, error: read.error });
        continue;
      }
      bases.set(entry.name, read.basis);
      if (read.value) characters.push(read.value);
    }
    const orphanAvatars = entries
      .filter((entry) => {
        if (entry.type !== "file" || entry.name.endsWith(".json")) return false;
        // 头像按 `<id>.<媒体类型扩展名>` 命名，取 id 段比对
        const dot = entry.name.lastIndexOf(".");
        return dot > 0 && !cardIds.has(entry.name.slice(0, dot));
      })
      .map((entry) => entry.name);
    return {
      characters: characters.sort((a, b) => a.createdAt - b.createdAt),
      broken,
      orphanAvatars,
      bases,
    };
  }

  async listCharacters(session: FsSession, projectId: string): Promise<StoredCharacter[]> {
    return (await this.listCharactersDiagnosed(session, projectId)).characters;
  }

  async resolveCharacter(
    session: FsSession,
    projectId: string,
    ref: string,
  ): Promise<StoredCharacter> {
    const characters = await this.listCharacters(session, projectId);
    if (characters.length === 0) {
      throw new Error(`project "${projectId}" has no character cards yet — import one first`);
    }
    const wanted = ref.trim();
    const lower = wanted.toLowerCase();
    const exact = characters.find((c) => c.id === wanted || c.name.toLowerCase() === lower);
    if (exact) return exact;
    const partial = characters.filter((c) => c.name.toLowerCase().includes(lower));
    if (partial.length === 1) return partial[0];
    const shown = characters.slice(0, 20).map((c) => `${c.name} (${c.id})`);
    const more = characters.length > 20 ? ` … and ${characters.length - 20} more` : "";
    throw new Error(
      partial.length > 1
        ? `character "${ref}" is ambiguous: ${partial.map((c) => c.name).join(", ")}`
        : `character "${ref}" not found. Available: ${shown.join(", ")}${more}`,
    );
  }

  /**
   * 导入 SillyTavern 角色卡（PNG/JSON，V1/V2/V3）：
   * 卡片落在 characters/ 下，头像按真实媒体类型另存为图片文件，
   * 卡内世界书按来源卡名解析 {{char}} 后并入项目 lorebook。
   */
  async importCharacter(
    session: FsSession,
    projectId: string,
    filePath: string,
  ): Promise<ImportedCharacterResult> {
    const bytes = await this.ops.readBytesOrNull(filePath, session);
    if (!bytes) throw new Error(`character card not found: ${filePath}`);
    return this.importCharacterBytes(session, projectId, bytes, filePath);
  }

  /**
   * 同一套导入链路，但**字节由调用方直接给**（Web 面板的上传走这条）。
   *
   * 为什么不让面板把上传写成一个临时文件再调 `importCharacter`：那要往用户的数据目录里
   * 落一个中间文件、还要保证清理（失败/取消时就是垃圾），而字节本来就在手里。
   * 两条入口共用这一个实现，导入语义（预检、三步回滚、世界书并入）只有一份。
   */
  async importCharacterBytes(
    session: FsSession,
    projectId: string,
    bytes: Uint8Array,
    filePath: string,
  ): Promise<ImportedCharacterResult> {
    const parsed = await parseCharacterBytes(bytes, filePath, mediaTypeOf(filePath));
    // 落盘之前先确认世界书**能不能读**：lorebook.json 坏了的时候在这里就失败，
    // 而不是写完卡片、头像之后再抛错，留下「报失败但卡片已 active 并参与简报」的半成品。
    await this.readLorebookStrict(session, projectId);
    const { avatarBytes, avatarType, avatarNote, ...rest } = parsed.character;
    const id = uid().replace(/-/g, "").slice(0, 10);
    // 头像文件按真实媒体类型命名：非 PNG 卡的头像原样存盘，扩展名不能撒谎
    const avatar = avatarBytes ? `${id}.${extensionForMediaType(avatarType)}` : null;
    // 整体展开而不是逐字段抄写：卡解析侧新增字段时不会在这里被静默丢掉
    const character: StoredCharacter = { ...rest, id, avatar };
    /**
     * 卡片、头像、词条合并三步是一个整体：任何一步失败都**回滚前两步**。
     *
     * - 头像写卡片之前，而头像走 node:fs（不受沙箱与取消约束）：卡片那步失败或被取消时会留下
     *   「有头像、没有 .json」的残骸——读路径只扫 `*.json`，那个头像既不显示也不清理。
     * - 词条合并失败时若不回滚，模型重试会再建一张新 id 的同名卡，两张都 active、都注入简报。
     *
     * 回滚本身失败不能掩盖原始错误，所以每次 remove 都 catch 掉再抛原错。
     */
    const rollback = async (): Promise<void> => {
      await this.ops.removeFile(this.characterFile(projectId, id), session).catch(() => undefined);
      if (avatar) {
        await this.ops
          .removeFile(this.characterAvatarPath(projectId, avatar), session)
          .catch(() => undefined);
      }
    };
    try {
      if (avatarBytes && avatar) {
        await this.ops.writeBytes(
          this.characterAvatarPath(projectId, avatar),
          avatarBytes,
          session,
        );
      }
      await this.ops.writeJson(this.characterFile(projectId, id), character, session);
      const lore = await this.addLoreEntries(session, projectId, parsed.loreEntries);
      return {
        character,
        mergedLoreEntries: lore.added,
        skippedLoreEntries: lore.skipped,
        ...(avatarNote !== undefined ? { avatarNote } : {}),
      };
    } catch (error: unknown) {
      await rollback();
      throw error;
    }
  }

  async updateCharacter(
    session: FsSession,
    projectId: string,
    characterId: string,
    patch: Partial<
      Pick<
        StoredCharacter,
        | "name"
        | "description"
        | "personality"
        | "scenario"
        | "firstMes"
        | "mesExample"
        | "creatorNotes"
        | "creator"
        | "active"
      >
    >,
  ): Promise<StoredCharacter> {
    if (patch.name !== undefined && !patch.name.trim()) {
      throw new Error("character name cannot be empty");
    }
    // 「读-改-写」必须带 CAS 基准：两个会话（比如面板与模型）同时改同一张卡时，
    // 不带基准的写入会把对方的改动静默覆盖。这里整段套重试，冲突就重读再改一次。
    return withStaleRetry(async () => {
      const { characters, bases } = await this.listCharactersDiagnosed(session, projectId);
      const character = characters.find((c) => c.id === characterId);
      if (!character) throw new Error(`character not found: ${characterId}`);
      const updated: StoredCharacter = { ...character, ...patch };
      const file = this.characterFile(projectId, characterId);
      const basis = bases.get(`${characterId}.json`);
      await this.ops.writeJson(file, updated, session, basis);
      return updated;
    });
  }

  async deleteCharacter(
    session: FsSession,
    projectId: string,
    characterId: string,
    confirm: boolean | undefined,
  ): Promise<StoredCharacter> {
    if (!isDestructiveConfirmed(confirm)) {
      throw new Error(
        "refusing to delete a character card without confirm=true — confirm with the user first",
      );
    }
    const characters = await this.listCharacters(session, projectId);
    const character = characters.find((c) => c.id === characterId);
    if (!character) throw new Error(`character not found: ${characterId}`);
    await this.ops.removeFile(this.characterFile(projectId, characterId), session);
    if (character.avatar) {
      await this.ops.removeFile(this.characterAvatarPath(projectId, character.avatar), session);
    }
    return character;
  }

  /** 单张卡的完整字段（面板的详情/编辑用） */
  async readCharacter(
    session: FsSession,
    projectId: string,
    ref: string,
  ): Promise<StoredCharacter> {
    return this.resolveCharacter(session, projectId, ref);
  }

  /** 头像字节；没有头像或文件读不到时返回 null（面板显示首字占位） */
  async readAvatar(
    session: FsSession,
    projectId: string,
    ref: string,
  ): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
    const character = await this.resolveCharacter(session, projectId, ref);
    if (character.avatar === null) return null;
    const bytes = await this.ops.readBytesOrNull(
      this.characterAvatarPath(projectId, character.avatar),
      session,
    );
    if (bytes === null || bytes === undefined) return null;
    return { bytes, mediaType: mediaTypeOf(character.avatar) || "application/octet-stream" };
  }

  /** 再导出 PNG 的字节（面板直接下载，不落中间文件） */
  async characterPngBytes(
    session: FsSession,
    projectId: string,
    ref: string,
  ): Promise<{ bytes: Uint8Array; name: string }> {
    const character = await this.resolveCharacter(session, projectId, ref);
    const avatarBytes = character.avatar
      ? await this.ops.readBytesOrNull(
          this.characterAvatarPath(projectId, character.avatar),
          session,
        )
      : null;
    const png = await buildCharacterPng(character, avatarBytes ?? null);
    return { bytes: png, name: `${safeName(character.name)}.png` };
  }

  /** 再导出为 SillyTavern 角色卡 PNG（chara + ccv3 双写） */
  async exportCharacterPng(
    session: FsSession,
    projectId: string,
    characterId: string,
    outPath?: string,
  ): Promise<{ path: string; bytes: number }> {
    const built = await this.characterPngBytes(session, projectId, characterId);
    const target = outPath?.trim() || `${this.exportsDir(projectId)}/${built.name}`;
    await this.ops.writeBytes(target, built.bytes, session);
    return { path: target, bytes: built.bytes.length };
  }

  // ── 导出 ──────────────────────────────────────────────────────────────

  /** 整本正文（面板下载用；不落盘） */
  async documentText(
    session: FsSession,
    projectId: string,
    format: "md" | "txt",
  ): Promise<{ text: string; chapters: number; words: number }> {
    const project = await this.readProject(session, projectId);
    const chapters = await this.listChapters(session, projectId);
    return {
      text: buildNovelDocument(project, chapters, format),
      chapters: chapters.length,
      words: chapters.reduce((sum, chapter) => sum + chapter.words, 0),
    };
  }

  /** 全量备份 JSON（面板下载用；不落盘） */
  async backupJson(session: FsSession, projectId: string): Promise<string> {
    const project = await this.readProject(session, projectId);
    const chapters = await this.listChapters(session, projectId);
    const characters = await this.listCharacters(session, projectId);
    const payload = {
      format: "novelnovel-backup",
      version: WORKSPACE_VERSION,
      exportedAt: new Date().toISOString(),
      project,
      lorebook: await this.readLorebook(session, projectId),
      presets: await this.readPresets(session, projectId),
      chapters,
      characters,
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  async exportDocument(
    session: FsSession,
    projectId: string,
    format: "md" | "txt",
  ): Promise<ExportResult> {
    const project = await this.readProject(session, projectId);
    const built = await this.documentText(session, projectId, format);
    const path = `${this.exportsDir(projectId)}/${safeName(project.title)}.${format}`;
    // 不覆盖：导出文件名是固定的，再导一次就抹掉上一份——用户可能已经在那份上改过。
    // 与角色卡导出 PNG（writeBytes 同样默认拒绝覆盖）保持同一套规矩。
    await this.ops.writeText(path, built.text, session, undefined, false);
    return {
      path,
      bytes: Buffer.byteLength(built.text, "utf8"),
      chapters: built.chapters,
      words: built.words,
    };
  }

  /** 全量备份：作品、章节、角色卡、预设、世界书一并落到一个 JSON */
  async exportBackup(session: FsSession, projectId: string): Promise<ExportResult> {
    const project = await this.readProject(session, projectId);
    const text = await this.backupJson(session, projectId);
    const chapters = await this.listChapters(session, projectId);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const path = `${this.exportsDir(projectId)}/backup-${safeName(project.id)}-${stamp}.json`;
    await this.ops.writeText(path, text, session);
    return {
      path,
      bytes: Buffer.byteLength(text, "utf8"),
      chapters: chapters.length,
      words: chapters.reduce((sum, chapter) => sum + chapter.words, 0),
    };
  }

  // ── 上下文组装用到的读取 ──────────────────────────────────────────────

  /** 仅参与写作的角色（active=true） */
  async activeCharacters(session: FsSession, projectId: string): Promise<StoredCharacter[]> {
    return (await this.listCharacters(session, projectId)).filter((c) => c.active);
  }

  /**
   * 前 N 章尾部摘录（由远及近，丢弃空章节），供续写时保持情节连贯。
   *
   * 同时回报**取不到正文**的那几章：正文缺失（`deleteChapter` 在两步之间被中断、
   * 用户手工挪走文件）时原来只是 `continue` 掉，于是"紧邻的上一章"会从简报里消失而
   * 调用方**完全不知道**——续写最容易出问题的地方恰恰是这里。返回 `missing` 让上层点名。
   */
  async previousExcerpts(
    session: FsSession,
    projectId: string,
    chapterId: string,
    count: number,
    chars: number,
  ): Promise<{ excerpts: { title: string; text: string }[]; missing: string[] }> {
    if (count <= 0 || chars <= 0) return { excerpts: [], missing: [] };
    // 先用索引定位（listChapterMetas 与 listChapters 同为 sortOrder 排序），
    // 只读需要摘录的那几章正文——否则为了一段前文要读遍全书。
    const metas = await this.listChapterMetas(session, projectId);
    const index = metas.findIndex((meta) => meta.id === chapterId);
    if (index <= 0) return { excerpts: [], missing: [] };
    const excerpts: { title: string; text: string }[] = [];
    const missing: string[] = [];
    for (const meta of metas.slice(Math.max(0, index - count), index)) {
      const content = await this.ops.readTextOrNull(this.chapterFile(projectId, meta.id), session);
      if (content === null) {
        missing.push(`${meta.title} [${meta.id}]`);
        continue;
      }
      if (!content.trim()) continue;
      excerpts.push({ title: meta.title, text: content.trim().slice(-chars) });
    }
    return { excerpts, missing };
  }
}

/**
 * update* 方法的 patch 形状。
 * 工具侧一律用这些具名类型拼 patch——写成 `Record<string, …>` 会让打错的键名通过编译，
 * 结果既没写进文件、又在返回里报告"已更新"（静默无操作）。
 */
export type ProjectPatch = Parameters<NovelStore["updateProject"]>[2];
export type ChapterMetaPatch = Parameters<NovelStore["updateChapterMeta"]>[3];
export type CharacterPatch = Parameters<NovelStore["updateCharacter"]>[3];
export type LorebookPatch = Parameters<NovelStore["updateLoreEntry"]>[3];
export type PresetPatch = Parameters<NovelStore["updatePreset"]>[3];
