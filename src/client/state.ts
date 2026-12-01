/**
 * 面板状态：工作区 → 作品 → 章节/各 tab 的取数与写入。
 *
 * 启动路径（旧版最大的坑）：面板先问 `/api/novel.workspace`（**不需要工作区**），
 * 拿到 DSH 登记过的目录列表并选一个，然后才开始取作品。因此不再要求"先在本会话里
 * 跑一次 novel_* 工具"——那条 403 曾经让面板首次打开必然空白。
 *
 * 刷新策略遵循官方形态（不自己造推送通道）：挂载时取一次，订阅 `connection/reset` 重取。
 * 写操作一律**先请求后重取**（不做乐观更新）：面板改的是模型正在写的同一份稿子。
 */
import * as React from "react";
import {
  ApiFailure,
  api,
  type ChapterDetail,
  type LoreEntry,
  type PresetDetail,
  type ProjectDetail,
  type ProjectSummary,
  type SearchHit,
  type SkillListing,
  type StateData,
  type StoredCharacter,
  type StoredSource,
  type WorkspaceInfo,
  type WorkspaceListing,
  type Scope,
} from "./api";
import {
  normalizeChapter,
  normalizeDetail,
  normalizeLoreEntry,
  normalizePresetDetail,
  normalizeState,
  normalizeStoredCharacter,
  normalizeStoredSource,
  normalizeWorkspaceListing,
} from "./normalize";
import {
  DEFAULT_CHAPTER_TITLE,
  DEFAULT_PROJECT_TITLE,
  shouldAutoStartWorkspace,
} from "./startup";

export type PanelTab =
  | "write"
  | "settings"
  | "lore"
  | "characters"
  | "sources"
  | "presets"
  | "state"
  | "skills"
  | "export";

export interface PanelState {
  loading: boolean;
  chapterLoading: boolean;
  /** 有写请求在飞：按钮禁用、显示"保存中…" */
  busy: boolean;
  error: string | null;
  /** 上一次操作的结果（成功也报，不然用户不知道点了有没有用） */
  notice: string | null;

  workspaces: WorkspaceInfo[];
  workspace: WorkspaceInfo | null;
  canCreateWorkspace: boolean;

  projects: ProjectSummary[];
  unreadable: { id: string; error: string }[];
  activeId: string | null;
  detail: ProjectDetail | null;
  chapter: ChapterDetail["chapter"] | null;
  /** 当前选中章节的 id：键盘导航按它定位，不去 DOM 里反查 */
  chapterId: string | null;

  tab: PanelTab;
  /** 词条 tab 的全文（详情里只有摘要） */
  lorebook: LoreEntry[] | null;
  lorebookError: string | null;
  /** 正在查看/编辑的预设与角色卡（按需取全文） */
  presetDetail: PresetDetail | null;
  characterDetail: StoredCharacter | null;
  sourceDetail: StoredSource | null;
  stateData: StateData | null;
  skills: SkillListing | null;
  /** 章节搜索结果（null = 没在搜索） */
  searchQuery: string;
  searchHits: SearchHit[] | null;
  /** 各 tab 的按需加载状态 */
  tabLoading: boolean;

  /** 磁盘指纹（只为自动更新检测服务，不展示） */
  revision: string | null;
  /** 非当前 tab 的安全范围内检测到外部改动：顶栏提示用户刷新 */
  externalUpdate: boolean;
  /** 当前章节在磁盘上变了：正文不自动替换（可能正在编辑），提示重新加载 */
  chapterStale: boolean;
  /** 刚才自动建了默认作品：面板据此把空的第一章直接打开成编辑器 */
  autoStarted: boolean;
}

/**
 * 面板能做的事。写操作全部**先请求后重取**：面板改的是模型正在写的同一份稿子，
 * 本地先改再对齐，一旦冲突就会出现"屏幕上是对的一版、磁盘上是另一版"的状态。
 */
export interface PanelActions {
  refresh(): void;
  /** 自动新建后的"直接进编辑器"只做一次 */
  clearAutoStarted(): void;
  selectWorkspace(id: string): void;
  refreshWorkspaces(): void;
  pickWorkspaceFolder(): void;
  createWorkspace(path: string): void;

  selectProject(id: string): void;
  createProject(input: { title: string; synopsis?: string }): void;
  updateProject(patch: {
    title?: string;
    synopsis?: string;
    worldbuilding?: string;
    authorNote?: string;
    outline?: string;
    targetWords?: number | null;
  }): void;
  deleteProject(): void;

  selectChapter(id: string): void;
  /** 保存当前章节正文；`expected` 是编辑器**基于哪一版底稿**改的（外部改动后仍是旧底稿） */
  saveChapter(content: string, expected: string): void;
  createChapter(title: string, goal?: string): void;
  renameChapter(id: string, title: string): void;
  deleteChapter(id: string): void;
  moveChapter(id: string, direction: "up" | "down"): void;
  /** 拖拽落点：放到 target 的 before/after */
  reorderChapter(id: string, target: string, position: "before" | "after"): void;
  updateChapterMeta(id: string, patch: { goal?: string; summary?: string; tags?: string[] }): void;
  tagChapter(id: string, patch: { tags?: string[]; addTags?: string[]; removeTags?: string[] }): void;
  setSearch(query: string): void;

  setTargetWords(words: number | null): void;

  /** 从本机选一个 PNG/JSON 角色卡导入（走上传，不经过文件工具） */
  importCharacter(file: File): void;
  setCharacterActive(id: string, active: boolean): void;
  deleteCharacter(id: string): void;
  loadCharacter(id: string): void;
  updateCharacter(id: string, patch: Partial<StoredCharacter>): void;
  downloadCharacterCard(id: string): void;

  selectTab(tab: PanelTab): void;
  loadLorebook(): void;
  addLore(input: {
    name: string;
    keys: string;
    content: string;
    enabled?: boolean;
    constant?: boolean;
    position?: "before_char" | "after_char" | null;
    channel?: string | null;
  }): void;
  updateLore(
    id: string,
    patch: {
      name?: string;
      keys?: string;
      content?: string;
      enabled?: boolean;
      constant?: boolean;
      position?: "before_char" | "after_char" | null;
      channel?: string | null;
    },
  ): void;
  toggleLore(id: string): void;
  removeLore(id: string): void;

  loadPreset(id: string): void;
  importPreset(file: File): void;
  addPreset(input: { name: string; systemPrompt?: string; storyString?: string }): void;
  updatePreset(
    id: string,
    patch: { name?: string; systemPrompt?: string; storyString?: string },
  ): void;
  activatePreset(id: string): void;
  deactivatePreset(): void;
  removePreset(id: string): void;

  loadSource(id: string): void;
  importSource(file: File): void;
  setSourceEnabled(id: string, enabled: boolean): void;

  loadState(): void;
  saveStateTree(tree: Record<string, unknown>): void;
  initStateFromSource(source: string): void;
  applyStatePatch(patch: string): void;
  clearState(): void;

  loadSkills(): void;
  importSkillPack(file: File): void;
  exportSkill(name: string): void;
  removeSkill(name: string): void;

  exportBook(format: "md" | "txt" | "backup"): void;
  exportToWorkspace(format: "md" | "txt" | "backup"): void;
}

const NO_ACTIONS: PanelActions = {
  refresh: () => undefined,
  clearAutoStarted: () => undefined,
  selectWorkspace: () => undefined,
  refreshWorkspaces: () => undefined,
  pickWorkspaceFolder: () => undefined,
  createWorkspace: () => undefined,
  selectProject: () => undefined,
  createProject: () => undefined,
  updateProject: () => undefined,
  deleteProject: () => undefined,
  selectChapter: () => undefined,
  saveChapter: () => undefined,
  createChapter: () => undefined,
  renameChapter: () => undefined,
  deleteChapter: () => undefined,
  moveChapter: () => undefined,
  reorderChapter: () => undefined,
  updateChapterMeta: () => undefined,
  tagChapter: () => undefined,
  setSearch: () => undefined,
  setTargetWords: () => undefined,
  importCharacter: () => undefined,
  setCharacterActive: () => undefined,
  deleteCharacter: () => undefined,
  loadCharacter: () => undefined,
  updateCharacter: () => undefined,
  downloadCharacterCard: () => undefined,
  selectTab: () => undefined,
  loadLorebook: () => undefined,
  addLore: () => undefined,
  updateLore: () => undefined,
  toggleLore: () => undefined,
  removeLore: () => undefined,
  loadPreset: () => undefined,
  importPreset: () => undefined,
  addPreset: () => undefined,
  updatePreset: () => undefined,
  activatePreset: () => undefined,
  deactivatePreset: () => undefined,
  removePreset: () => undefined,
  loadSource: () => undefined,
  importSource: () => undefined,
  setSourceEnabled: () => undefined,
  loadState: () => undefined,
  saveStateTree: () => undefined,
  initStateFromSource: () => undefined,
  applyStatePatch: () => undefined,
  clearState: () => undefined,
  loadSkills: () => undefined,
  importSkillPack: () => undefined,
  exportSkill: () => undefined,
  removeSkill: () => undefined,
  exportBook: () => undefined,
  exportToWorkspace: () => undefined,
};

/**
 * 初始状态：**状态的单一真相**。
 * 导出它是为了让渲染测试能用同一份形状构造夹具——手抄一份字段列表迟早会与这里漂移。
 */
export const INITIAL: PanelState = {
  loading: true,
  chapterLoading: false,
  busy: false,
  error: null,
  notice: null,
  workspaces: [],
  workspace: null,
  canCreateWorkspace: false,
  projects: [],
  unreadable: [],
  activeId: null,
  detail: null,
  chapter: null,
  chapterId: null,
  tab: "write",
  lorebook: null,
  lorebookError: null,
  presetDetail: null,
  characterDetail: null,
  sourceDetail: null,
  stateData: null,
  skills: null,
  searchQuery: "",
  searchHits: null,
  tabLoading: false,
  revision: null,
  externalUpdate: false,
  chapterStale: false,
  autoStarted: false,
};

export const PanelContext = React.createContext<{ state: PanelState; actions: PanelActions }>({
  state: INITIAL,
  actions: NO_ACTIONS,
});

export function usePanel(): { state: PanelState; actions: PanelActions } {
  return React.useContext<{ state: PanelState; actions: PanelActions }>(PanelContext);
}

/** 渲染路径需要的那部分客户端上下文（只有 `on` 与目录选择，不持有整个 ctx） */
export interface ClientOps {
  on(event: "connection/reset", listener: () => void): () => void;
  /** 原生目录选择（桌面端）；拿不到时面板退回"手输路径" */
  pickDirectory?(): Promise<string | null>;
}

let clientOps: ClientOps | undefined;

/** `apply(ctx)` 调用一次，把渲染路径需要的能力存下来 */
export function attachClientOps(ops: ClientOps): void {
  clientOps = ops;
}

const STORAGE_KEY = "novelnovel.workspace";

function readSavedWorkspace(): string | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveWorkspace(id: string | null): void {
  try {
    if (typeof window === "undefined") return;
    if (id === null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // 隐私模式/禁用 localStorage：只是记不住选择，不影响功能
  }
}

/** 触发一次浏览器下载（导出 / 技能包 / 角色卡 PNG） */
export function downloadUrl(url: string, filename?: string): void {
  if (typeof document === "undefined") return;
  const anchor = document.createElement("a");
  anchor.href = url;
  if (filename !== undefined) anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function downloadText(text: string, filename: string, mediaType = "application/json"): void {
  if (typeof document === "undefined") return;
  const blob = new Blob([text], { type: mediaType });
  const url = typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
    ? URL.createObjectURL(blob)
    : "";
  if (url === "") return;
  downloadUrl(url, filename);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

export function scopeOf(workspace: WorkspaceInfo | null): Scope {
  return workspace === null ? {} : { workspace: workspace.id, cwd: workspace.path };
}

export function usePanelStore(): { state: PanelState; actions: PanelActions } {
  const [state, setState] = React.useState<PanelState>(INITIAL);

  /** 整份取数的版本号 */
  const version = React.useRef(0);
  /** 单独切章请求的版本号，与 `version` 分开：两者互不取消对方 */
  const chapterVersion = React.useRef(0);
  const activeIdRef = React.useRef<string | null>(null);
  const chapterIdRef = React.useRef<string | null>(null);
  const workspaceRef = React.useRef<WorkspaceInfo | null>(null);
  const tabRef = React.useRef<PanelTab>("write");
  /** 刚新建的章节 id：重取时要选中它 */
  const createdChapterRef = React.useRef<string | null>(null);
  /** 搜索防抖：每敲一个字都全书检索会让长篇卡死（一次检索要读遍全书） */
  const searchTimerRef = React.useRef<number | null>(null);
  /** 已经自动建过默认作品的工作区：避免失败/重取时反复建 */
  const autoStartedWorkspaces = React.useRef<Set<string>>(new Set());

  const patch = React.useCallback((next: Partial<PanelState>) => {
    if (next.activeId !== undefined) activeIdRef.current = next.activeId;
    if (next.chapterId !== undefined) chapterIdRef.current = next.chapterId;
    if (next.workspace !== undefined) workspaceRef.current = next.workspace;
    if (next.tab !== undefined) tabRef.current = next.tab;
    setState((prev) => ({ ...prev, ...next }));
  }, []);

  const scope = React.useCallback((): Scope => scopeOf(workspaceRef.current), []);

  /** 唯一取数入口：工作区列表 → 选一个 → 作品列表 → 详情 → 首章 */
  const bootstrap = React.useCallback(() => {
    const token = ++version.current;
    autoStartedWorkspaces.current.clear();
    const stale = (): boolean => token !== version.current;
    void (async () => {
      patch({ loading: true, error: null });
      try {
        const listing: WorkspaceListing = normalizeWorkspaceListing(await api.listWorkspaces());
        if (stale()) return;
        const saved = readSavedWorkspace();
        const workspace =
          listing.workspaces.find((item) => item.id === saved) ??
          listing.active ??
          listing.workspaces[0] ??
          null;
        patch({
          workspaces: listing.workspaces,
          canCreateWorkspace: listing.canCreate,
          workspace,
          loading: workspace === null ? false : true,
        });
        if (workspace === null) return;
        saveWorkspace(workspace.id);
        await loadProjects(workspace, undefined, stale);
      } catch (error) {
        if (stale()) return;
        patch({ loading: false, error: describe(error) });
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patch]);

  /** 取作品列表并打开一本 */
  const loadProjects = React.useCallback(
    async (
      workspace: WorkspaceInfo,
      keepProjectId: string | undefined,
      stale: () => boolean,
      keepChapterId?: string,
    ): Promise<void> => {
      const list = await api.listProjects(scopeOf(workspace));
      if (stale()) return;
      const projects = list.projects;
      const unreadable = Array.isArray(list.unreadable) ? list.unreadable : [];
      const active =
        projects.find((project) => project.id === keepProjectId) ??
        projects.find((project) => project.active) ??
        projects[0] ??
        null;
      // 面板显示的那一本必须是「当前作品」：否则模型侧没有指针（workspace.json 的
      // activeProject 为空或多本时解析不了），面板上却在看某一本。指针写不进去
      // （只读工作区）不阻断浏览，工具侧会要求显式 project。
      if (active !== null && !active.active) {
        await api.useProject(scopeOf(workspace), active.id).catch(() => undefined);
      }
      patch({
        projects,
        unreadable,
        activeId: active?.id ?? null,
        loading: active !== null,
        ...(active === null
          ? {
              detail: null,
              chapter: null,
              chapterId: null,
              searchHits: null,
              searchQuery: "",
              revision: null,
              externalUpdate: false,
              chapterStale: false,
              autoStarted: false,
            }
          : {}),
      });
      if (active === null) {
        // 「点侧栏图标就能写」：工作区里确实一本作品都没有时，自动建默认作品 + 第一章，
        // 而不是停在「新建作品」表单上等用户再操作。坏作品（unreadable）非空时不自动建，
        // 否则会把真正的问题盖住。
        if (
          shouldAutoStartWorkspace(projects.length, unreadable.length) &&
          !autoStartedWorkspaces.current.has(workspace.id)
        ) {
          autoStartedWorkspaces.current.add(workspace.id);
          try {
            const created = await api.createProject(scopeOf(workspace), {
              title: DEFAULT_PROJECT_TITLE,
            });
            let chapterId: string | undefined;
            let chapterError: unknown = null;
            try {
              const chapter = await api.createChapter(
                scopeOf(workspace),
                created.projectId,
                DEFAULT_CHAPTER_TITLE,
              );
              chapterId = chapter.chapter.id;
            } catch (error) {
              chapterError = error;
            }
            if (stale()) return;
            await loadProjects(workspace, created.projectId, stale, chapterId);
            if (stale()) return;
            patch({
              autoStarted: chapterError === null,
              notice:
                chapterError === null
                  ? `已自动新建《${DEFAULT_PROJECT_TITLE}》与第一章，可以直接写；在「作品」里可以改名`
                  : `已自动新建《${DEFAULT_PROJECT_TITLE}》，但第一章没建成（${describe(chapterError)}），可以手动新建一章`,
            });
          } catch (error) {
            autoStartedWorkspaces.current.delete(workspace.id);
            if (stale()) return;
            patch({
              loading: false,
              error: `自动新建作品失败：${describe(error)}。也可以点下面的「新建作品」手动创建。`,
            });
          }
        }
        return;
      }
      await loadProject(active.id, keepChapterId, stale);
    },
    // loadProject is defined below; the dependency is stable across renders
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [patch],
  );

  /** 取一本作品（详情 + 首章/指定章） */
  const loadProject = React.useCallback(
    async (projectId: string, chapterId: string | undefined, stale: () => boolean): Promise<void> => {
      // 先取指纹、再取详情：如果详情读到一半又有人写，指纹会落后一拍，下一次轮询补上；
      // 反过来（先详情后指纹）会把"详情较旧、指纹较新"错当成已同步，漏掉那一次改动。
      const revision = await api
        .readRevision(scope(), projectId)
        .then((value) => value.revision)
        .catch(() => null);
      const detailRaw = await api.readProject(scope(), projectId);
      const detail = normalizeDetail(detailRaw);
      if (stale()) return;
      if (detail === null) {
        patch({
          detail: null,
          chapter: null,
          chapterId: null,
          loading: false,
          error: "这个作品的 project.json 缺少必要字段，面板无法显示",
        });
        return;
      }
      if (detail.project.id !== activeIdRef.current && activeIdRef.current !== null) return;
      patch({
        detail,
        activeId: detail.project.id,
        loading: false,
        revision,
        externalUpdate: false,
        chapterStale: false,
        autoStarted: false,
        lorebook: null,
        lorebookError: null,
        presetDetail: null,
        characterDetail: null,
        sourceDetail: null,
        stateData: null,
        skills: null,
      });

      const target = chapterId ?? detail.chapters[0]?.id;
      if (target === undefined) {
        patch({ chapter: null, chapterId: null, chapterLoading: false });
        return;
      }
      await loadChapter(detail.project.id, target, stale);
      if (tabRef.current !== "write") void ensureTab(tabRef.current, true);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [patch, scope],
  );

  const loadChapter = React.useCallback(
    async (projectId: string, id: string, stale: () => boolean): Promise<void> => {
      patch({ chapterLoading: true });
      try {
        const result = await api.readChapter(scope(), id, projectId);
        if (stale()) return;
        if (result.projectId !== activeIdRef.current) return;
        const safe = normalizeChapter(result.chapter);
        if (safe === null) {
          patch({ chapterLoading: false, error: "这一章的正文数据读不出来（缺字段），面板无法显示" });
          return;
        }
        patch({
          chapter: safe,
          chapterId: safe.id,
          chapterLoading: false,
          chapterStale: false,
          externalUpdate: false,
        });
      } catch (error) {
        if (stale()) return;
        patch({ chapterLoading: false, error: describe(error) });
      }
    },
    [patch, scope],
  );

  /** 按 tab 取它需要的数据；`force` 用于写操作之后 */
  const ensureTab = React.useCallback(
    async (tab: PanelTab, force: boolean): Promise<void> => {
      const projectId = activeIdRef.current;
      if (projectId === null) return;
      if (tab === "lore" && (force || stateRef.current.lorebook === null)) await loadLorebook();
      if (tab === "state" && (force || stateRef.current.stateData === null)) await loadState();
      if (tab === "skills" && (force || stateRef.current.skills === null)) await loadSkills();
    },
    // loaders are defined below and read refs; keep the dependency list minimal
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /** 读其中一个 tab 的数据（统一错误处理） */
  const tabLoad = React.useCallback(
    async <T,>(label: string, operation: () => Promise<T>, apply: (value: T) => void): Promise<void> => {
      patch({ tabLoading: true, error: null });
      try {
        const value = await operation();
        apply(value);
        patch({ tabLoading: false });
      } catch (error) {
        patch({ tabLoading: false, error: `${label}：${describe(error)}` });
      }
    },
    [patch],
  );

  const stateRef = React.useRef<PanelState>(INITIAL);
  stateRef.current = state;

  const loadLorebook = React.useCallback((): Promise<void> => {
    const projectId = activeIdRef.current;
    if (projectId === null) return Promise.resolve();
    return tabLoad(
      "读取词条失败",
      () => api.readLorebook(scope(), projectId),
      (value) => {
        const entries = Array.isArray(value.entries) ? value.entries.map(normalizeLoreEntry) : [];
        patch({ lorebook: entries, lorebookError: value.error ?? null });
      },
    );
  }, [patch, scope, tabLoad]);

  const loadState = React.useCallback((): Promise<void> => {
    const projectId = activeIdRef.current;
    if (projectId === null) return Promise.resolve();
    return tabLoad(
      "读取状态失败",
      () => api.readState(scope(), projectId),
      (value) => {
        patch({ stateData: normalizeState(value) });
      },
    );
  }, [patch, scope, tabLoad]);

  const loadSkills = React.useCallback((): Promise<void> => {
    return tabLoad(
      "读取技能失败",
      () => api.listSkills(scope()),
      (value) => {
        patch({
          skills: {
            skills: Array.isArray(value.skills) ? value.skills : [],
            broken: Array.isArray(value.broken) ? value.broken : [],
          },
        });
      },
    );
  }, [patch, scope, tabLoad]);

  /**
   * 自动更新检测命中后的**软刷新**：只重取作品详情（章节列表字数/自检、角色/词条计数），
   * **不替换当前章节正文**——正文可能正在编辑，替换会丢草稿；改由 `chapterStale` 提示用户。
   * 也不碰各 tab 的全文/表单数据，避免把未保存的编辑冲掉。
   */
  const softRefresh = React.useCallback(
    async (projectId: string): Promise<void> => {
      const token = version.current;
      const chapterBefore = stateRef.current.chapter;
      try {
        const revision = await api
          .readRevision(scope(), projectId)
          .then((value) => value.revision)
          .catch(() => null);
        const detailRaw = await api.readProject(scope(), projectId);
        if (token !== version.current) return;
        const detail = normalizeDetail(detailRaw);
        if (detail === null || detail.project.id !== activeIdRef.current) return;
        const current = stateRef.current.chapter;
        // 这次请求飞在路上时用户可能已经点过「重新加载这一章」：那就不该再拿旧正文去判 stale，
        // 否则 reload 刚清掉的提示会被这个迟到的响应重新点亮。
        const sameChapter =
          chapterBefore === current ||
          (chapterBefore !== null &&
            current !== null &&
            chapterBefore.id === current.id &&
            chapterBefore.content === current.content);
        const meta = detail.chapters.find((chapter) => chapter.id === chapterIdRef.current);
        const chapterChanged =
          sameChapter &&
          current !== null &&
          (meta === undefined ||
            !meta.hasBody ||
            meta.words !== current.words ||
            meta.updatedAt !== current.updatedAt);
        const words = detail.chapters.reduce(
          (sum, chapter) => sum + (typeof chapter.words === "number" ? chapter.words : 0),
          0,
        );
        patch({
          detail,
          revision,
          externalUpdate: false,
          chapterStale: chapterChanged,
          projects: stateRef.current.projects.map((project) =>
            project.id === detail.project.id
              ? {
                  ...project,
                  title: detail.project.title,
                  chapters: detail.chapters.length,
                  words,
                  targetWords: detail.project.targetWords ?? null,
                  updatedAt: detail.project.updatedAt,
                }
              : project,
          ),
        });
      } catch {
        // 轮询失败保持静默：手动「刷新」会把错误报出来，自动检测不该弹错误条
      }
    },
    [patch, scope],
  );

  // 自动更新检测：轮询轻量指纹；命中后软刷新（安全 tab）或只亮「有更新」提示（编辑类 tab）。
  React.useEffect(() => {
    if (state.activeId === null || state.workspace === null) return undefined;
    const projectId = state.activeId;
    let disposed = false;
    let running = false;
    const tick = (): void => {
      if (disposed || running) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const snapshot = stateRef.current;
      if (snapshot.busy || snapshot.loading || snapshot.chapterLoading || snapshot.revision === null) {
        return;
      }
      running = true;
      void (async () => {
        try {
          const result = await api.readRevision(scope(), projectId);
          if (disposed || result.revision === stateRef.current.revision) return;
          const tab = tabRef.current;
          // 这些 tab 没有未保存的表单/正文编辑器，软刷新不会冲掉用户输入
          if (tab === "write" || tab === "characters" || tab === "sources" || tab === "export") {
            await softRefresh(projectId);
          } else if (!stateRef.current.externalUpdate) {
            patch({ externalUpdate: true });
          }
        } catch {
          // 下一次轮询再试
        } finally {
          running = false;
        }
      })();
    };
    const interval = window.setInterval(tick, 6000);
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") tick();
    };
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [patch, scope, softRefresh, state.activeId, state.workspace]);

  // 挂载即取一次
  React.useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  // 重连后一律失效：WebSocket 断开重连（或宿主重启）时，页面上留的是旧数据。
  // 必须走 clientOps，不能写裸 `ctx`（浏览器里没有这个全局，见 env.d.ts 的说明）。
  React.useEffect(() => {
    const ops = clientOps;
    if (ops === undefined) return undefined;
    const off = ops.on("connection/reset", () => {
      bootstrap();
    });
    return () => {
      off();
    };
  }, [bootstrap]);

  /**
   * 写操作的统一跑法：置忙 → 请求 → **重取** → 报结果。
   * 不做乐观更新；失败时保留用户输入，只把可读原因放进 `error`。
   */
  const run = React.useCallback(
    (
      operation: () => Promise<string>,
      keep: "project" | "chapter" | "created" | "tab" | "workspace",
    ): void => {
      patch({ busy: true, error: null, notice: null });
      void (async () => {
        try {
          const message = await operation();
          const workspace = workspaceRef.current;
          const projectId = activeIdRef.current;
          if (workspace !== null) {
            const token = ++version.current;
            const stale = (): boolean => token !== version.current;
            if (keep === "workspace" || projectId === null) {
              await loadProjects(workspace, undefined, stale);
            } else {
              const chapterId =
                keep === "created"
                  ? (createdChapterRef.current ?? undefined)
                  : keep === "chapter" || keep === "tab"
                    ? (chapterIdRef.current ?? undefined)
                    : undefined;
              if (keep === "created") createdChapterRef.current = null;
              await loadProject(projectId, chapterId, stale);
              if (keep === "project" || keep === "tab") {
                const tab = tabRef.current;
                if (tab === "lore" || tab === "state" || tab === "skills") {
                  await ensureTab(tab, true);
                }
              }
            }
          }
          patch({ busy: false, notice: message });
        } catch (error) {
          patch({ busy: false, error: describe(error), notice: null });
        }
      })();
    },
    [ensureTab, loadProject, loadProjects, patch],
  );

  /**
   * 切到一个工作区：持久化选择、清空上一份作品界面、重新取作品列表。
   *
   * 单独抽出来是因为"刚创建的工作区"不在 `stateRef` 的旧列表里——创建完成后
   * 直接调 `selectWorkspace(id)` 会查不到而静默不动（面板停在入口页）。
   */
  const activateWorkspace = React.useCallback(
    (workspace: WorkspaceInfo, known?: WorkspaceInfo[]): void => {
      saveWorkspace(workspace.id);
      patch({
        workspace,
        ...(known === undefined ? {} : { workspaces: known }),
        loading: true,
        error: null,
        detail: null,
        chapter: null,
        chapterId: null,
        activeId: null,
        projects: [],
        lorebook: null,
        stateData: null,
        skills: null,
        presetDetail: null,
        characterDetail: null,
        sourceDetail: null,
        searchHits: null,
        searchQuery: "",
      });
      const token = ++version.current;
      const stale = (): boolean => token !== version.current;
      void loadProjects(workspace, undefined, stale).catch((error: unknown) => {
        patch({ loading: false, error: describe(error) });
      });
    },
    [loadProjects, patch],
  );

  const actions = React.useMemo<PanelActions>(() => {
    const projectId = (): string | null => activeIdRef.current;

    return {
      refresh: () => {
        const workspace = workspaceRef.current;
        if (workspace === null) {
          bootstrap();
          return;
        }
        const token = ++version.current;
        const stale = (): boolean => token !== version.current;
        patch({ loading: true, error: null });
        void loadProjects(
          workspace,
          activeIdRef.current ?? undefined,
          stale,
          chapterIdRef.current ?? undefined,
        ).catch((error: unknown) => {
          patch({ loading: false, error: describe(error) });
        });
      },

      clearAutoStarted: () => {
        patch({ autoStarted: false });
      },

      selectWorkspace: (id: string) => {
        const workspace = stateRef.current.workspaces.find((item) => item.id === id);
        if (workspace === undefined) return;
        activateWorkspace(workspace, stateRef.current.workspaces);
      },

      refreshWorkspaces: () => {
        void (async () => {
          try {
            const listing = normalizeWorkspaceListing(await api.listWorkspaces());
            patch({ workspaces: listing.workspaces, canCreateWorkspace: listing.canCreate });
          } catch (error) {
            patch({ error: describe(error) });
          }
        })();
      },

      pickWorkspaceFolder: () => {
        void (async () => {
          const picker = clientOps?.pickDirectory;
          if (picker === undefined) {
            patch({
              error: "这个界面没有目录选择器：在下面的输入框里填工作区路径，再点「添加」。",
            });
            return;
          }
          try {
            const path = await picker();
            if (path === null) return;
            const created = await api.createWorkspace(path);
            const listing = normalizeWorkspaceListing(await api.listWorkspaces());
            patch({
              canCreateWorkspace: listing.canCreate,
              notice: `已添加工作区「${created.workspace.title}」`,
            });
            activateWorkspace(created.workspace, listing.workspaces);
          } catch (error) {
            patch({ error: describe(error) });
          }
        })();
      },

      createWorkspace: (path: string) => {
        void (async () => {
          try {
            const created = await api.createWorkspace(path);
            const listing = normalizeWorkspaceListing(await api.listWorkspaces());
            patch({
              canCreateWorkspace: listing.canCreate,
              notice: `已添加工作区「${created.workspace.title}」`,
            });
            activateWorkspace(created.workspace, listing.workspaces);
          } catch (error) {
            patch({ error: describe(error) });
          }
        })();
      },

      selectProject: (id: string) => {
        // 面板切作品 = 切「当前作品」：模型与面板必须指向同一本，否则面板上看着 A、
        // 模型却把正文写进 B（store 的 activeProject 是两边唯一的共同指针）。
        void (async () => {
          try {
            await api.useProject(scope(), id);
          } catch (error) {
            patch({ error: describe(error) });
            return;
          }
          patch({
            activeId: id,
            detail: null,
            chapter: null,
            chapterId: null,
            lorebook: null,
            presetDetail: null,
            characterDetail: null,
            sourceDetail: null,
            stateData: null,
            skills: null,
            searchHits: null,
            searchQuery: "",
            loading: true,
          });
          const token = ++version.current;
          const stale = (): boolean => token !== version.current;
          void loadProject(id, undefined, stale).catch((error: unknown) => {
            patch({ loading: false, error: describe(error) });
          });
        })();
      },

      createProject: (input) => {
        patch({ busy: true, error: null, notice: null });
        void (async () => {
          try {
            const created = await api.createProject(scope(), input);
            patch({ busy: false, notice: `已新建作品「${input.title}」` });
            const workspace = workspaceRef.current;
            if (workspace !== null) {
              const token = ++version.current;
              const stale = (): boolean => token !== version.current;
              await loadProjects(workspace, created.projectId, stale);
            }
          } catch (error) {
            patch({ busy: false, error: describe(error) });
          }
        })();
      },

      updateProject: (patchValue) => {
        const id = projectId();
        if (id === null) return;
        run(
          () => api.updateProject(scope(), id, patchValue).then(() => "已保存作品设定"),
          "chapter",
        );
      },

      deleteProject: () => {
        const id = projectId();
        if (id === null) return;
        // 作品已经删了，不能再按 projectId 重取详情（会 404）；keep=workspace 重新列作品。
        run(() => api.deleteProject(scope(), id).then(() => "已删除作品"), "workspace");
      },

      selectChapter: (id: string) => {
        const project = projectId();
        if (project === null) return;
        const token = ++chapterVersion.current;
        patch({ chapterLoading: true, error: null, chapterId: id, searchHits: null, searchQuery: "" });
        void (async () => {
          try {
            const result = await api.readChapter(scope(), id, project);
            if (token !== chapterVersion.current) return;
            if (result.projectId !== activeIdRef.current) return;
            patch({
              chapter: result.chapter,
              chapterId: result.chapter.id,
              chapterLoading: false,
              chapterStale: false,
              externalUpdate: false,
            });
          } catch (error) {
            if (token !== chapterVersion.current) return;
            patch({ chapterLoading: false, error: describe(error) });
          }
        })();
      },

      saveChapter: (content: string, expected: string) => {
        const project = projectId();
        const chapter = chapterIdRef.current;
        if (project === null || chapter === null) return;
        run(
          () =>
            api
              .saveChapter(scope(), project, chapter, content, expected)
              .then((saved) => `已保存（${String(saved.words)} 字）`),
          "chapter",
        );
      },

      createChapter: (title: string, goal?: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.createChapter(scope(), project, title, goal).then((created) => {
              createdChapterRef.current = created.chapter.id;
              return `已新建「${created.chapter.title}」`;
            }),
          "created",
        );
      },

      renameChapter: (id: string, title: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.renameChapter(scope(), project, id, title).then(() => "已改名"),
          "chapter",
        );
      },

      deleteChapter: (id: string) => {
        const project = projectId();
        if (project === null) return;
        run(() => api.deleteChapter(scope(), project, id).then(() => "已删除"), "project");
      },

      moveChapter: (id: string, direction: "up" | "down") => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api
              .moveChapter(scope(), project, id, direction)
              .then(() => (direction === "up" ? "已上移" : "已下移")),
          "chapter",
        );
      },

      reorderChapter: (id: string, target: string, position: "before" | "after") => {
        const project = projectId();
        if (project === null || id === target) return;
        run(
          () => api.reorderChapter(scope(), project, id, target, position).then(() => "已重排"),
          "chapter",
        );
      },

      updateChapterMeta: (id: string, metaPatch) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.updateChapterMeta(scope(), project, id, metaPatch).then(() => "已保存本章目标/摘要"),
          "chapter",
        );
      },

      tagChapter: (id: string, tagPatch) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.tagChapter(scope(), project, id, tagPatch).then(() => "已更新标签"),
          "chapter",
        );
      },

      setSearch: (query: string) => {
        const project = projectId();
        patch({ searchQuery: query });
        if (searchTimerRef.current !== null && typeof window !== "undefined") {
          window.clearTimeout(searchTimerRef.current);
          searchTimerRef.current = null;
        }
        const trimmed = query.trim();
        if (project === null || trimmed === "") {
          patch({ searchHits: null });
          return;
        }
        const run = (): void => {
          void (async () => {
            try {
              const result = await api.searchChapters(scope(), trimmed, project, 50);
              // 期间又改了查询：这份结果已经过期
              if (stateRef.current.searchQuery.trim() !== trimmed) return;
              patch({
                searchHits: Array.isArray(result.matches) ? result.matches : [],
                tabLoading: false,
              });
            } catch (error) {
              patch({ searchHits: [], tabLoading: false, error: describe(error) });
            }
          })();
        };
        if (typeof window === "undefined") {
          run();
          return;
        }
        searchTimerRef.current = window.setTimeout(run, 250);
      },

      setTargetWords: (words: number | null) => {
        const id = projectId();
        if (id === null) return;
        run(
          () =>
            api.updateProject(scope(), id, { targetWords: words }).then((saved) =>
              saved.project.targetWords === null || saved.project.targetWords === undefined
                ? "已清除目标字数"
                : `目标字数已设为 ${String(saved.project.targetWords)} 字`,
            ),
          "chapter",
        );
      },

      importCharacter: (file: File) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.importCharacter(scope(), project, file).then((imported) => {
              const lore =
                imported.mergedLoreEntries > 0 ? `，并入 ${String(imported.mergedLoreEntries)} 条词条` : "";
              const note = imported.avatarNote === undefined ? "" : `（${imported.avatarNote}）`;
              return `已导入「${imported.character.name}」${lore}${note}`;
            }),
          "tab",
        );
      },

      setCharacterActive: (id: string, active: boolean) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api
              .setCharacterActive(scope(), project, id, active)
              .then(() => (active ? "已让这张卡参与写作" : "已让这张卡退出写作")),
          "tab",
        );
      },

      deleteCharacter: (id: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.deleteCharacter(scope(), project, id).then(() => "已删除角色卡"),
          "tab",
        );
      },

      loadCharacter: (id: string) => {
        const project = projectId();
        if (project === null) return;
        patch({ tabLoading: true, error: null });
        void (async () => {
          try {
            const result = await api.readCharacter(scope(), project, id);
            patch({
              characterDetail: normalizeStoredCharacter(result.character),
              tabLoading: false,
            });
          } catch (error) {
            patch({ tabLoading: false, error: describe(error) });
          }
        })();
      },

      updateCharacter: (id: string, characterPatch) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.updateCharacter(scope(), project, id, characterPatch).then((updated) => {
              return `已保存「${updated.character.name}」`;
            }),
          "tab",
        );
      },

      downloadCharacterCard: (id: string) => {
        const project = projectId();
        if (project === null) return;
        downloadUrl(api.cardUrl(scope(), project, id));
      },

      selectTab: (tab: PanelTab) => {
        patch({ tab, searchHits: tab === "write" ? stateRef.current.searchHits : null });
        void ensureTab(tab, false);
      },

      loadLorebook: () => {
        void loadLorebook();
      },

      addLore: (input) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api
              .addLore(scope(), project, {
                ...input,
                ...(input.position === undefined ? {} : { position: input.position }),
              })
              .then((result) =>
                result.added > 0
                  ? `已添加词条「${input.name}」`
                  : `词条「${input.name}」内容完全相同，没有新增`,
              ),
          "tab",
        );
      },

      updateLore: (id: string, lorePatch) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.updateLore(scope(), project, id, lorePatch).then(() => "已保存词条"),
          "tab",
        );
      },

      toggleLore: (id: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.toggleLore(scope(), project, id).then((result) => (result.enabled ? "已启用" : "已停用")),
          "tab",
        );
      },

      removeLore: (id: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.removeLore(scope(), project, id).then(() => "已删除词条"),
          "tab",
        );
      },

      loadPreset: (id: string) => {
        const project = projectId();
        if (project === null) return;
        patch({ tabLoading: true, error: null });
        void (async () => {
          try {
            const result = await api.readPreset(scope(), project, id);
            patch({ presetDetail: normalizePresetDetail(result.preset), tabLoading: false });
          } catch (error) {
            patch({ tabLoading: false, error: describe(error) });
          }
        })();
      },

      importPreset: (file: File) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.importPreset(scope(), project, file).then((result) => {
              return `已导入预设「${result.preset.name}」${result.activated ? "（已激活）" : ""}`;
            }),
          "tab",
        );
      },

      addPreset: (input) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.addPreset(scope(), project, input).then((result) => {
              return `已新建预设「${result.preset.name}」${result.activated ? "（已激活）" : ""}`;
            }),
          "tab",
        );
      },

      updatePreset: (id: string, presetPatch) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.updatePreset(scope(), project, id, presetPatch).then(() => "已保存预设"),
          "tab",
        );
      },

      activatePreset: (id: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.activatePreset(scope(), project, id).then(() => "已激活预设"),
          "tab",
        );
      },

      deactivatePreset: () => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.deactivatePreset(scope(), project).then(() => "已停用预设（回到内置默认）"),
          "tab",
        );
      },

      removePreset: (id: string) => {
        const project = projectId();
        if (project === null) return;
        run(() => api.removePreset(scope(), project, id).then(() => "已删除预设"), "tab");
      },

      loadSource: (id: string) => {
        const project = projectId();
        if (project === null) return;
        patch({ tabLoading: true, error: null });
        void (async () => {
          try {
            const result = await api.readSource(scope(), project, id);
            patch({ sourceDetail: normalizeStoredSource(result), tabLoading: false });
          } catch (error) {
            patch({ tabLoading: false, error: describe(error) });
          }
        })();
      },

      importSource: (file: File) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.importSource(scope(), project, file).then((result) => {
              return `已导入「${result.record.name}」：${result.report.join("；")}`;
            }),
          "tab",
        );
      },

      setSourceEnabled: (id: string, enabled: boolean) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api
              .setSourceEnabled(scope(), project, id, enabled)
              .then(() => (enabled ? "已启用资料源" : "已停用资料源")),
          "tab",
        );
      },

      loadState: () => {
        void loadState();
      },

      saveStateTree: (tree: Record<string, unknown>) => {
        const project = projectId();
        if (project === null) return;
        run(
          () => api.saveState(scope(), project, tree).then(() => "已保存状态树"),
          "tab",
        );
      },

      initStateFromSource: (source: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api
              .initState(scope(), project, source)
              .then((result) => `已从「${result.sourceName}」初始化 ${String(result.keys)} 个顶层键`),
          "tab",
        );
      },

      applyStatePatch: (jsonPatch: string) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.applyState(scope(), project, jsonPatch).then((result) => {
              const rejected = result.rejected.length;
              return `已应用 ${String(result.applied.length)} 条${rejected > 0 ? `，拒绝 ${String(rejected)} 条` : ""}`;
            }),
          "tab",
        );
      },

      clearState: () => {
        const project = projectId();
        if (project === null) return;
        run(() => api.clearState(scope(), project).then(() => "已清空状态树"), "tab");
      },

      loadSkills: () => {
        void loadSkills();
      },

      importSkillPack: (file: File) => {
        run(
          () =>
            api.importSkillPack(scope(), file).then((result) => {
              return `已导入技能包「${result.pack}」（${String(result.written.length)} 个技能）`;
            }),
          "tab",
        );
      },

      exportSkill: (name: string) => {
        void (async () => {
          try {
            const result = await api.exportSkill(scope(), name);
            downloadText(JSON.stringify(result.pack, null, 2), result.filename);
            patch({ notice: `已导出技能包 ${result.filename}` });
          } catch (error) {
            patch({ error: describe(error) });
          }
        })();
      },

      removeSkill: (name: string) => {
        run(
          () => api.removeSkill(scope(), name).then(() => `已删除技能「${name}」`),
          "tab",
        );
      },

      exportBook: (format) => {
        const project = projectId();
        if (project === null) return;
        downloadUrl(api.exportUrl(scope(), project, format));
        patch({ notice: `已开始下载 ${format}` });
      },

      exportToWorkspace: (format) => {
        const project = projectId();
        if (project === null) return;
        run(
          () =>
            api.exportToWorkspace(scope(), project, format).then((result) => {
              return `已导出到 ${result.path}（${String(result.chapters)} 章 / ${String(result.words)} 字）`;
            }),
          "chapter",
        );
      },
    };
  }, [
    activateWorkspace,
    bootstrap,
    ensureTab,
    loadLorebook,
    loadProject,
    loadProjects,
    loadSkills,
    loadState,
    patch,
    run,
    scope,
  ]);

  return { state, actions };
}

function describe(error: unknown): string {
  if (error instanceof ApiFailure) {
    if (error.code === "no_workspace") {
      return "还没有工作区：在上方选择一个文件夹，或让 DSH 先打开一个工作区。";
    }
    if (error.code === "unknown_workspace") {
      return "这个目录不是本进程认得的工作区：从上面的工作区列表里选一个（或先让 DSH 打开它）。";
    }
    if (error.code === "no_session") {
      return "这个工作区没有活着的会话，插件也无法为它创建合成会话；先在该工作区打开一个对话。";
    }
    if (error.code === "stale") {
      return "这一章在你编辑期间被改过了（模型或另一个窗口写过它）。你改的内容**没有保存**——请点「重新加载」拿到最新正文，再在最新的一版上重做改动。";
    }
    if (error.code === "cross_origin") {
      return "写请求被拒绝：它看起来不是从这个页面发出去的。刷新页面后重试。";
    }
    if (error.code === "needs_confirm") {
      return "这个操作需要先确认（面板上的确认没有生效？）。";
    }
    if (error.code === "too_large") {
      return "文件太大了（单次上传上限 32 MB）。";
    }
    if (error.code === "sandbox_denied") {
      return "这个工作区的文件权限不允许写：在会话里把文件权限调到 workspace-write（或更高），或换一个可写的工作区，再重试。";
    }
    if (error.code === "no_chapters") {
      return "这本还没有章节：先新建一章。";
    }
    if (error.code === "at_edge") {
      return "这一章已经在头/尾了。";
    }
    if (error.code === "unsupported") {
      return "这个组合不支持该操作（缺少宿主服务）。";
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
