/**
 * 与宿主 `/api/novel.*` 路由的通信。
 *
 * 三条硬约定：
 * - 路径是**文档相对**的（`api/novel.projects`，不以 `/` 开头）——这是首方产物的写法，
 *   保证面板在带路径前缀的反向代理下也对。
 * - 认证靠同源 cookie（HttpOnly），代码里看不到也不需要 token；
 *   因此**不要**加自定义 header，也不要自己处理 401——`connection/reset` 事件才是重连信号。
 * - 每个请求都带**工作区作用域**（`workspace` id + `cwd` 路径）。宿主只认它判定过的目录，
 *   前端多带一个 `cwd` 只是为了兼容"目录已不在登记表、但仍有活会话"的情况。
 */

/** 请求的工作区作用域：id 优先，cwd 是回退（两者都过宿主校验） */
export interface Scope {
  workspace?: string;
  cwd?: string;
}

export interface ApiError {
  code: string;
  message: string;
  extra?: { known?: string[] };
}

export class ApiFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra?: { known?: string[] },
  ) {
    super(message);
  }
}

/**
 * 把路由路径 + 查询参数拼成**文档相对**的请求地址（不以 `/` 开头）。
 *
 * 三条不能破的约定：
 * - 前导 `/` 必须去掉（去掉后才是文档相对，反代前缀下也对）；
 * - `value === ""` 与 `undefined` 一样跳过——空串会被后端当成"没传"；
 * - 已有 query 要保留。
 */
export function buildRequestTarget(path: string, params: Record<string, string | undefined>): string {
  const url = new URL(path, "http://localhost/");
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, value);
  }
  return url.pathname.slice(1) + url.search;
}

/**
 * 解析响应：`{ data }` 解包，`{ error: { code, message, extra } }` 翻成 `ApiFailure`。
 * 非 JSON 的 body（首方兜底会回空 body）不能让调用方拿到 `undefined` 就崩——给出带状态码的兜底文案。
 */
export function parseResponse<T>(ok: boolean, status: number, body: unknown): T {
  if (!ok) {
    const error = (body as { error?: ApiError } | undefined)?.error;
    throw new ApiFailure(
      error?.code ?? `http_${String(status)}`,
      error?.message ?? `request failed with ${String(status)}`,
      error?.extra,
    );
  }
  return (body as { data: T }).data;
}

function scopeParams(scope: Scope | undefined): Record<string, string | undefined> {
  return { workspace: scope?.workspace, cwd: scope?.cwd };
}

async function request<T>(
  path: string,
  params: Record<string, string | undefined>,
): Promise<T> {
  const response = await fetch(buildRequestTarget(path, params), {
    headers: { accept: "application/json" },
  });
  const body: unknown = await response.json().catch(() => undefined);
  return parseResponse<T>(response.ok, response.status, body);
}

async function send<T>(
  path: string,
  params: Record<string, string | undefined>,
  body: unknown,
): Promise<T> {
  const response = await fetch(buildRequestTarget(path, params), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed: unknown = await response.json().catch(() => undefined);
  return parseResponse<T>(response.ok, response.status, parsed);
}

/**
 * 上传请求：body 就是文件本身。
 * **content-type 一律 `application/octet-stream`**：角色卡的 `application/json` 分支保留给
 * 面板的 JSON 操作（set-active / delete），JSON 卡若以 `application/json` 送过去会被当成操作体。
 */
async function upload<T>(
  path: string,
  params: Record<string, string | undefined>,
  file: Blob,
): Promise<T> {
  const response = await fetch(buildRequestTarget(path, params), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/octet-stream",
    },
    body: file,
  });
  const parsed: unknown = await response.json().catch(() => undefined);
  return parseResponse<T>(response.ok, response.status, parsed);
}

// ── 形状 ─────────────────────────────────────────────────────────────

export interface WorkspaceInfo {
  id: string;
  path: string;
  title: string;
  registered: boolean;
  status: "ok" | "missing-dir" | "unknown";
}

export interface WorkspaceListing {
  workspaces: WorkspaceInfo[];
  active: WorkspaceInfo | null;
  defaultDirectory?: string;
  canCreate: boolean;
}

export interface ProjectSummary {
  id: string;
  title: string;
  chapters: number;
  words: number;
  targetWords: number | null;
  active: boolean;
  updatedAt: number;
}

export interface ProjectList {
  projects: ProjectSummary[];
  unreadable: { id: string; error: string }[];
  workspaceError?: string;
  workspace: WorkspaceInfo;
}

export interface ReviewSummary {
  verdict: "pass" | "fail" | "inconclusive";
  attempts: number;
}

export interface ChapterSummary {
  id: string;
  title: string;
  tags: string[];
  goal: string;
  summary: string;
  words: number;
  hasBody: boolean;
  updatedAt: number;
  review: ReviewSummary | null;
}

export interface CharacterSummary {
  id: string;
  name: string;
  active: boolean;
  specVersion: string;
  hasAvatar: boolean;
  description: string;
}

export interface StoredCharacter {
  id: string;
  name: string;
  specVersion: string;
  description: string;
  personality: string;
  scenario: string;
  firstMes: string;
  mesExample: string;
  creatorNotes: string;
  creator: string;
  active: boolean;
  avatar: string | null;
  createdAt: number;
  lorebookEntriesInCard: number;
}

export interface LoreEntrySummary {
  id: string;
  name: string;
  keys: string;
  enabled: boolean;
  constant: boolean;
  channel: string | null;
  chars: number;
  source?: string;
}

export interface LoreEntry {
  id: string;
  name: string;
  keys: string;
  content: string;
  enabled: boolean;
  constant?: boolean;
  position?: "before_char" | "after_char";
  channel: string | null;
  source?: string;
  chars: number;
}

export interface PresetSummary {
  id: string;
  name: string;
  kind: "system" | "context" | "instruct";
  active: boolean;
  systemChars: number;
  storyChars: number;
  createdAt: number;
}

export interface PresetDetail extends PresetSummary {
  systemPrompt: string;
  storyString: string;
}

export interface SourceRecord {
  id: string;
  kind: "card" | "lore-book";
  name: string;
  enabled: boolean;
  priority: number;
  originFile: string;
  originSize: number;
  createdAt: number;
  counts: Record<string, number>;
}

export interface SourceEntry {
  name: string;
  keys: string;
  content: string;
  enabled: boolean;
  channel: string;
  reason?: string;
  constant?: boolean;
  position?: "before_char" | "after_char";
}

export interface StoredSource {
  record: SourceRecord;
  payload: {
    kind: "card" | "lore-book";
    name: string;
    meta: Record<string, unknown> | null;
    entries: SourceEntry[];
    rules: string;
    initvarText: string;
    notes: string[];
  };
}

export interface ProjectDetail {
  project: {
    id: string;
    title: string;
    synopsis: string;
    worldbuilding: string;
    authorNote: string;
    outline: string;
    targetWords: number | null;
    createdAt: number;
    updatedAt: number;
  };
  chapters: ChapterSummary[];
  characters: CharacterSummary[];
  charactersBroken: { file: string; error: string }[];
  orphanAvatars: string[];
  lorebook: LoreEntrySummary[];
  lorebookError?: string;
  presets: { activeId: string | null; items: PresetSummary[]; error?: string };
  sources: SourceRecord[];
  progress: { total: number; written: number; next: { id: string; title: string; goal: string } | null };
  state: { keys: number; updatedAt: number | null };
  workspace: WorkspaceInfo;
}

export interface ChapterDetail {
  projectId: string;
  chapter: {
    id: string;
    title: string;
    content: string;
    words: number;
    tags: string[];
    goal: string;
    summary: string;
    updatedAt: number;
    review: ReviewSummary | null;
  };
}

export interface SearchHit {
  chapterId: string;
  chapterTitle: string;
  pos: number | null;
  segments: { text: string; hit: boolean }[];
}

export interface StateData {
  tree: Record<string, unknown>;
  rendered: string;
  updatedAt: number | null;
  log: Record<string, unknown>[];
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  imported?: { pack: string; author?: string; version?: string; importedAt: number };
  shadowsBundled: boolean;
}

export interface SkillListing {
  skills: SkillInfo[];
  broken: { path: string; error: string }[];
}

export interface ImportedCharacter {
  character: CharacterSummary;
  mergedLoreEntries: number;
  skippedLoreEntries: number;
  avatarNote?: string;
}

export interface ExportResult {
  path: string;
  bytes: number;
  chapters: number;
  words: number;
}

// ── 请求面 ───────────────────────────────────────────────────────────

const withProject = (scope: Scope, project?: string) => ({ ...scopeParams(scope), project });

export const api = {
  // 工作区
  listWorkspaces: () => request<WorkspaceListing>("api/novel.workspace", {}),
  createWorkspace: (path: string) =>
    send<{ workspace: WorkspaceInfo }>("api/novel.workspace", {}, { action: "create", path }),

  // 作品
  listProjects: (scope: Scope) => request<ProjectList>("api/novel.projects", scopeParams(scope)),
  readProject: (scope: Scope, project?: string) =>
    request<ProjectDetail>("api/novel.project", withProject(scope, project)),
  /** 轻量指纹：面板轮询它来判断"磁盘上有没有人写过" */
  readRevision: (scope: Scope, project?: string) =>
    request<{ projectId: string; revision: string }>(
      "api/novel.revision",
      withProject(scope, project),
    ),
  createProject: (
    scope: Scope,
    input: { title: string; synopsis?: string; worldbuilding?: string; authorNote?: string; outline?: string },
  ) => send<{ projectId: string }>("api/novel.projects", scopeParams(scope), { action: "create", ...input }),
  useProject: (scope: Scope, project: string) =>
    send<{ projectId: string }>("api/novel.projects", scopeParams(scope), { action: "use", project }),
  updateProject: (
    scope: Scope,
    project: string,
    patch: {
      title?: string;
      synopsis?: string;
      worldbuilding?: string;
      authorNote?: string;
      outline?: string;
      targetWords?: number | null;
    },
  ) =>
    send<{ project: ProjectDetail["project"] }>("api/novel.project", scopeParams(scope), {
      action: "update",
      project,
      patch,
    }),
  deleteProject: (scope: Scope, project: string) =>
    send<{ deleted: true }>("api/novel.project", scopeParams(scope), {
      action: "delete",
      project,
      confirm: true,
    }),

  // 章节
  readChapter: (scope: Scope, chapter: string, project?: string) =>
    request<ChapterDetail>("api/novel.chapter", { ...scopeParams(scope), chapter, project }),
  searchChapters: (scope: Scope, query: string, project?: string, limit?: number) =>
    request<{ query: string; matches: SearchHit[] }>("api/novel.chapter", {
      ...scopeParams(scope),
      project,
      q: query,
      ...(limit === undefined ? {} : { limit: String(limit) }),
    }),
  createChapter: (scope: Scope, project: string | undefined, title: string, goal?: string) =>
    send<{ chapter: { id: string; title: string; words: number } }>(
      "api/novel.chapter",
      scopeParams(scope),
      { action: "create", project, title, ...(goal === undefined || goal === "" ? {} : { goal }) },
    ),
  appendChapter: (
    scope: Scope,
    project: string | undefined,
    chapter: string,
    content: string,
  ) =>
    send<{ chapterId: string; words: number }>("api/novel.chapter", scopeParams(scope), {
      action: "append",
      project,
      chapter,
      content,
    }),
  saveChapter: (
    scope: Scope,
    project: string | undefined,
    chapter: string,
    content: string,
    expectedContent: string,
  ) =>
    send<{ chapterId: string; words: number }>("api/novel.chapter", scopeParams(scope), {
      action: "write",
      project,
      chapter,
      content,
      expectedContent,
    }),
  renameChapter: (scope: Scope, project: string | undefined, chapter: string, title: string) =>
    send<{ chapterId: string; title: string }>("api/novel.chapter", scopeParams(scope), {
      action: "rename",
      project,
      chapter,
      title,
    }),
  deleteChapter: (scope: Scope, project: string | undefined, chapter: string) =>
    send<{ chapterId: string; deleted: boolean }>("api/novel.chapter", scopeParams(scope), {
      action: "delete",
      project,
      chapter,
      confirm: true,
    }),
  moveChapter: (
    scope: Scope,
    project: string | undefined,
    chapter: string,
    direction: "up" | "down",
  ) =>
    send<{ chapterId: string; moved: string }>("api/novel.chapter", scopeParams(scope), {
      action: "move",
      project,
      chapter,
      direction,
    }),
  reorderChapter: (
    scope: Scope,
    project: string | undefined,
    chapter: string,
    target: string,
    position: "before" | "after",
  ) =>
    send<{ chapterId: string; placed: string; target: string; order: string[] }>(
      "api/novel.chapter",
      scopeParams(scope),
      { action: "reorder", project, chapter, target, position },
    ),
  updateChapterMeta: (
    scope: Scope,
    project: string | undefined,
    chapter: string,
    patch: { goal?: string; summary?: string; tags?: string[] },
  ) =>
    send<{ chapterId: string; goal: string; summary: string; tags: string[] }>(
      "api/novel.chapter",
      scopeParams(scope),
      { action: "meta", project, chapter, ...patch },
    ),
  tagChapter: (
    scope: Scope,
    project: string | undefined,
    chapter: string,
    patch: { tags?: string[]; addTags?: string[]; removeTags?: string[] },
  ) =>
    send<{ chapterId: string; tags: string[] }>("api/novel.chapter", scopeParams(scope), {
      action: "tag",
      project,
      chapter,
      ...patch,
    }),

  // 角色卡
  listCharacters: (scope: Scope, project?: string) =>
    request<{ characters: CharacterSummary[] }>("api/novel.character", withProject(scope, project)),
  readCharacter: (scope: Scope, project: string | undefined, character: string) =>
    request<{ character: StoredCharacter }>("api/novel.character", {
      ...scopeParams(scope),
      project,
      detail: character,
    }),
  updateCharacter: (
    scope: Scope,
    project: string | undefined,
    character: string,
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
  ) =>
    send<{ character: StoredCharacter }>("api/novel.character", scopeParams(scope), {
      action: "update",
      project,
      character,
      patch,
    }),
  importCharacter: (scope: Scope, project: string | undefined, file: File) =>
    upload<ImportedCharacter>("api/novel.character", {
      ...scopeParams(scope),
      project,
      filename: file.name,
    }, file),
  setCharacterActive: (
    scope: Scope,
    project: string | undefined,
    character: string,
    active: boolean,
  ) =>
    send<{ characterId: string; active: boolean }>("api/novel.character", scopeParams(scope), {
      action: "set-active",
      project,
      character,
      active,
    }),
  deleteCharacter: (scope: Scope, project: string | undefined, character: string) =>
    send<{ characterId: string; deleted: boolean }>("api/novel.character", scopeParams(scope), {
      action: "delete",
      project,
      character,
      confirm: true,
    }),
  /** 头像地址（img src 用；文档相对路径） */
  avatarUrl: (scope: Scope, project: string | undefined, character: string) =>
    buildRequestTarget("api/novel.character", {
      ...scopeParams(scope),
      project,
      avatar: character,
    }),
  cardUrl: (scope: Scope, project: string | undefined, character: string) =>
    buildRequestTarget("api/novel.character", { ...scopeParams(scope), project, card: character }),

  // 词条
  readLorebook: (scope: Scope, project?: string) =>
    request<{ entries: LoreEntry[]; error?: string }>(
      "api/novel.lorebook",
      withProject(scope, project),
    ),
  addLore: (
    scope: Scope,
    project: string | undefined,
    input: {
      name: string;
      keys: string;
      content: string;
      enabled?: boolean;
      constant?: boolean;
      position?: string | null;
      channel?: string | null;
    },
  ) =>
    send<{ added: number; skipped: number; total: number }>("api/novel.lorebook", scopeParams(scope), {
      action: "add",
      project,
      ...input,
    }),
  updateLore: (
    scope: Scope,
    project: string | undefined,
    entry: string,
    patch: {
      name?: string;
      keys?: string;
      content?: string;
      enabled?: boolean;
      constant?: boolean;
      position?: string | null;
      channel?: string | null;
    },
  ) =>
    send<{ entry: LoreEntry }>("api/novel.lorebook", scopeParams(scope), {
      action: "update",
      project,
      entry,
      ...patch,
    }),
  toggleLore: (scope: Scope, project: string | undefined, entry: string) =>
    send<{ entryId: string; enabled: boolean }>("api/novel.lorebook", scopeParams(scope), {
      action: "toggle",
      project,
      entry,
    }),
  removeLore: (scope: Scope, project: string | undefined, entry: string) =>
    send<{ entryId: string; name: string }>("api/novel.lorebook", scopeParams(scope), {
      action: "remove",
      project,
      entry,
      confirm: true,
    }),

  // 预设
  listPresets: (scope: Scope, project?: string) =>
    request<{ activeId: string | null; presets: PresetSummary[]; error?: string }>(
      "api/novel.preset",
      withProject(scope, project),
    ),
  readPreset: (scope: Scope, project: string | undefined, preset: string) =>
    request<{ preset: PresetDetail }>("api/novel.preset", {
      ...scopeParams(scope),
      project,
      preset,
    }),
  importPreset: (scope: Scope, project: string | undefined, file: File) =>
    upload<{ preset: PresetDetail; activated: boolean }>("api/novel.preset", {
      ...scopeParams(scope),
      project,
      upload: "1",
    }, file),
  addPreset: (
    scope: Scope,
    project: string | undefined,
    input: { name: string; systemPrompt?: string; storyString?: string },
  ) =>
    send<{ preset: PresetDetail; activated: boolean }>("api/novel.preset", scopeParams(scope), {
      action: "add",
      project,
      ...input,
    }),
  updatePreset: (
    scope: Scope,
    project: string | undefined,
    preset: string,
    patch: { name?: string; systemPrompt?: string; storyString?: string },
  ) =>
    send<{ preset: PresetDetail }>("api/novel.preset", scopeParams(scope), {
      action: "update",
      project,
      preset,
      ...patch,
    }),
  activatePreset: (scope: Scope, project: string | undefined, preset: string) =>
    send<{ activeId: string | null }>("api/novel.preset", scopeParams(scope), {
      action: "activate",
      project,
      preset,
    }),
  deactivatePreset: (scope: Scope, project: string | undefined) =>
    send<{ activeId: null }>("api/novel.preset", scopeParams(scope), {
      action: "deactivate",
      project,
    }),
  removePreset: (scope: Scope, project: string | undefined, preset: string) =>
    send<{ presetId: string; name: string }>("api/novel.preset", scopeParams(scope), {
      action: "remove",
      project,
      preset,
      confirm: true,
    }),

  // 资料源
  listSources: (scope: Scope, project?: string) =>
    request<{ sources: SourceRecord[] }>("api/novel.source", withProject(scope, project)),
  readSource: (scope: Scope, project: string | undefined, source: string) =>
    request<StoredSource>("api/novel.source", { ...scopeParams(scope), project, source }),
  importSource: (scope: Scope, project: string | undefined, file: File) =>
    upload<{ record: SourceRecord; report: string[]; merged: { added: number; skipped: number } }>(
      "api/novel.source",
      { ...scopeParams(scope), project, upload: "1", filename: file.name },
      file,
    ),
  setSourceEnabled: (
    scope: Scope,
    project: string | undefined,
    source: string,
    enabled: boolean,
  ) =>
    send<{ source: SourceRecord }>("api/novel.source", scopeParams(scope), {
      action: enabled ? "enable" : "disable",
      project,
      source,
    }),

  // 状态
  readState: (scope: Scope, project?: string) =>
    request<StateData>("api/novel.state", withProject(scope, project)),
  saveState: (scope: Scope, project: string | undefined, tree: Record<string, unknown>) =>
    send<{ keys: number }>("api/novel.state", scopeParams(scope), {
      action: "set",
      project,
      tree,
    }),
  initState: (scope: Scope, project: string | undefined, source: string) =>
    send<{ tree: Record<string, unknown>; keys: number; sourceName: string }>(
      "api/novel.state",
      scopeParams(scope),
      { action: "init", project, source },
    ),
  applyState: (scope: Scope, project: string | undefined, patch: string) =>
    send<{
      applied: { op: string; path: string }[];
      rejected: { op: string; path: string; reason: string }[];
      errors: string[];
      tree: Record<string, unknown>;
    }>("api/novel.state", scopeParams(scope), { action: "apply", project, patch }),
  clearState: (scope: Scope, project: string | undefined) =>
    send<{ keys: number }>("api/novel.state", scopeParams(scope), {
      action: "clear",
      project,
      confirm: true,
    }),

  // 技能
  listSkills: (scope: Scope) => request<SkillListing>("api/novel.skill", scopeParams(scope)),
  importSkillPack: (scope: Scope, file: File) =>
    upload<{ pack: string; written: { name: string; path: string; overwritten: boolean }[] }>(
      "api/novel.skill",
      { ...scopeParams(scope), upload: "1" },
      file,
    ),
  exportSkill: (scope: Scope, name: string) =>
    send<{ pack: unknown; filename: string }>("api/novel.skill", scopeParams(scope), {
      action: "export",
      name,
    }),
  removeSkill: (scope: Scope, name: string) =>
    send<{ name: string; path: string }>("api/novel.skill", scopeParams(scope), {
      action: "remove",
      name,
      confirm: true,
    }),

  // 导出
  exportUrl: (scope: Scope, project: string | undefined, format: "md" | "txt" | "backup") =>
    buildRequestTarget("api/novel.export", { ...scopeParams(scope), project, format }),
  exportToWorkspace: (scope: Scope, project: string | undefined, format: "md" | "txt" | "backup") =>
    send<ExportResult>("api/novel.export", scopeParams(scope), {
      action: "export",
      project,
      format,
    }),
};
