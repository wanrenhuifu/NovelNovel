/**
 * 写作面板主视图。
 *
 * 两层结构：
 * - **写作 tab** 保留"像在读一本书"的取向（行宽、行距、章节体量、自检结论）；
 * - 其余 tab 是**管理工作台**：作品设定 / 词条 / 角色 / 资料源 / 预设 / 状态 / 技能 / 导出。
 * 所有 tab 都直接读写工作区里同一份 `.novelnovel/` 文件，与模型用的是同一套 CAS 语义。
 *
 * 写操作的三条口径（宿主侧是同一套，见 `src/api/shared.ts`）：
 * - **不做乐观更新**：写完重取。
 * - **保存带基准**：把加载进来的那份正文（不是草稿）回传给宿主做比对，对不上就 409。
 * - **危险操作二次确认**：删章节 / 角色卡 / 词条 / 预设 / 技能都要在面板上再点一次。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, IconListPenOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChapterSummary, ProjectDetail, ReviewSummary, SearchHit } from "./api";
import { asArray, asString, formatWords } from "./kit";
import { usePanel, type PanelTab } from "./state";
import { useChapterKeys } from "./useChapterKeys";
import { CharactersView } from "./views/characters";
import { ExportView } from "./views/export";
import { LoreView } from "./views/lore";
import { PresetsView } from "./views/presets";
import { SettingsView } from "./views/settings";
import { SkillsView } from "./views/skills";
import { SourcesView } from "./views/sources";
import { StateView } from "./views/state";

/** detail 为 null 时的占位：复用同一个数组，避免每次渲染都新建 */
const NO_CHAPTERS: ChapterSummary[] = [];
const NO_CHARACTERS: ProjectDetail["characters"] = [];
const NO_LOREBOOK: ProjectDetail["lorebook"] = [];

const TABS: { id: PanelTab; label: string }[] = [
  { id: "write", label: "写作" },
  { id: "settings", label: "作品" },
  { id: "lore", label: "词条" },
  { id: "characters", label: "角色" },
  { id: "sources", label: "资料" },
  { id: "presets", label: "预设" },
  { id: "state", label: "状态" },
  { id: "skills", label: "技能" },
  { id: "export", label: "导出" },
];

export function NovelPanel(): ReactNode {
  const { state, actions } = usePanel();
  const {
    detail,
    chapter,
    projects,
    activeId,
    error,
    notice,
    loading,
    chapterLoading,
    chapterId,
    busy,
    tab,
    externalUpdate,
    chapterStale,
  } = state;
  const active = projects.find((p) => p.id === activeId) ?? null;
  const [editing, setEditing] = useState(false);

  const chapters = Array.isArray(detail?.chapters) ? detail.chapters : NO_CHAPTERS;
  const characters = Array.isArray(detail?.characters) ? detail.characters : NO_CHARACTERS;
  const lorebook = Array.isArray(detail?.lorebook) ? detail.lorebook : NO_LOREBOOK;
  // 顶栏数字以**详情**为准：作品列表的 chapters/words 是取列表那一刻的快照，
  // 面板里新建/删除章节、写完正文之后它不会跟着变（导出与章节列表却已经变了）。
  const chapterCount = detail !== null ? chapters.length : (active?.chapters ?? 0);
  const totalWords =
    detail !== null
      ? chapters.reduce((sum, chapter) => sum + (typeof chapter.words === "number" ? chapter.words : 0), 0)
      : (active?.words ?? 0);
  const { rootRef } = useChapterKeys(
    chapters,
    chapterId,
    actions.selectChapter,
    tab === "write" && state.searchHits === null,
  );

  // 换章就退出编辑：否则草稿会挂在上一章的正文上，保存下去就是串台
  useEffect(() => {
    setEditing(false);
  }, [chapterId]);

  // 「点图标就能写」：自动新建的默认作品只有一张白纸，直接把第一章打开成编辑器，
  // 不让用户再点一次「编辑正文」。只做一次（autoStarted 随后被清掉）。
  useEffect(() => {
    if (!state.autoStarted) return;
    if (chapter !== null && chapter.words === 0 && chapter.content === "") {
      setEditing(true);
    }
    actions.clearAutoStarted();
  }, [actions, chapter, state.autoStarted]);

  const showWorkspaceGate =
    detail === null &&
    !loading &&
    state.workspace === null &&
    (state.workspaces.length > 0 || state.canCreateWorkspace);

  return (
    <div className="nnv-root" ref={rootRef} tabIndex={-1}>
      <header className="nnv-header">
        <span className="nnv-brand">
          <IconListPenOutlineRegular size={15} />
          <span className="nnv-title">{active?.title ?? detail?.project.title ?? "NovelNovel"}</span>
        </span>
        <WorkspaceChip />
        {active !== null ? (
          <span className="nnv-stats">
            <span>{String(chapterCount)} 章</span>
            <span className="nnv-dot">·</span>
            <span>{formatWords(totalWords)}</span>
            {detail !== null ? (
              <>
                <span className="nnv-dot">·</span>
                <span>{String(characters.filter((c) => c.active).length)} 角色</span>
                <span className="nnv-dot">·</span>
                <span>{String(lorebook.length)} 词条</span>
              </>
            ) : null}
          </span>
        ) : null}
        {detail !== null ? (
          <TargetWords
            target={detail.project.targetWords}
            words={totalWords}
            busy={busy}
            onSet={actions.setTargetWords}
          />
        ) : null}
        <span className="nnv-spacer" />
        {projects.length > 1 ? (
          <ProjectSwitcher projects={projects} activeId={activeId} onSelect={actions.selectProject} />
        ) : null}
        <Button
          size="sm"
          onClick={actions.refresh}
          disabled={busy}
          data-update={externalUpdate || chapterStale ? "true" : undefined}
        >
          {externalUpdate || chapterStale ? "有更新 · 刷新" : "刷新"}
        </Button>
      </header>

      {detail !== null ? (
        <nav className="nnv-tabs" aria-label="NovelNovel sections">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="nnv-tab"
              data-active={tab === item.id}
              onClick={() => {
                actions.selectTab(item.id);
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>
      ) : null}

      {error !== null ? <div className="nnv-error">{error}</div> : null}
      {error === null && notice !== null ? <div className="nnv-notice">{notice}</div> : null}

      {/* 读不出来的作品必须点名：否则用户会以为"没有作品"而去新建 */}
      {state.unreadable.length > 0 ? (
        <div className="nnv-error">
          有 {String(state.unreadable.length)} 个作品目录读不出来（已跳过）：
          {state.unreadable.map((u) => `\n· ${u.id} —— ${u.error}`).join("")}
        </div>
      ) : null}

      {showWorkspaceGate ? (
        <WorkspaceGate />
      ) : loading && detail === null && error === null ? (
        <Skeleton />
      ) : detail === null ? (
        <EmptyWorkspace />
      ) : tab === "write" ? (
        <div className="nnv-columns">
          <div className="nnv-side">
            <ChapterList
              chapters={chapters}
              selectedId={chapterId}
              busy={busy}
              searchQuery={state.searchQuery}
              searchHits={state.searchHits}
              onSearch={actions.setSearch}
              onSelect={actions.selectChapter}
              onCreate={actions.createChapter}
              onRename={actions.renameChapter}
              onDelete={actions.deleteChapter}
              onMove={actions.moveChapter}
              onReorder={actions.reorderChapter}
            />
            <CharacterList
              characters={characters}
              busy={busy}
              onImport={actions.importCharacter}
              onToggle={actions.setCharacterActive}
              onDelete={actions.deleteCharacter}
            />
          </div>
          <div className="nnv-body">
            <ChapterView
              chapters={chapters}
              characters={characters}
              lorebook={lorebook}
              chapter={chapter}
              loading={chapterLoading}
              busy={busy}
              editing={editing}
              stale={chapterStale}
              onEdit={() => {
                setEditing(true);
              }}
              onCancelEdit={() => {
                setEditing(false);
              }}
              onSave={(text, expected) => {
                actions.saveChapter(text, expected);
              }}
              onReload={() => {
                setEditing(false);
                actions.refresh();
              }}
              onReloadChapter={() => {
                if (chapter !== null) actions.selectChapter(chapter.id);
              }}
              onSaveMeta={(meta) => {
                if (chapter !== null) actions.updateChapterMeta(chapter.id, meta);
              }}
            />
          </div>
        </div>
      ) : (
        <div className="nnv-admin">
          {tab === "settings" ? <SettingsView /> : null}
          {tab === "lore" ? <LoreView /> : null}
          {tab === "characters" ? <CharactersView /> : null}
          {tab === "sources" ? <SourcesView /> : null}
          {tab === "presets" ? <PresetsView /> : null}
          {tab === "state" ? <StateView /> : null}
          {tab === "skills" ? <SkillsView /> : null}
          {tab === "export" ? <ExportView /> : null}
        </div>
      )}
    </div>
  );
}

/** 顶栏的工作区入口：显示当前工作区，点开可以切换/添加 */
function WorkspaceChip(): ReactNode {
  const { state, actions } = usePanel();
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const workspace = state.workspace ?? state.detail?.workspace ?? null;

  return (
    <span className="nnv-workspace">
      <button
        type="button"
        className="nnv-workspace-chip"
        data-open={open}
        title={workspace?.path ?? "选择工作区"}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        {workspace === null ? "选择工作区" : workspace.title}
      </button>
      {open ? (
        <div className="nnv-workspace-menu">
          {state.workspaces.map((item) => (
            <div key={item.id} className="nnv-workspace-row" data-active={item.id === workspace?.id}>
              <button
                type="button"
                className="nnv-workspace-pick"
                onClick={() => {
                  actions.selectWorkspace(item.id);
                  setOpen(false);
                }}
              >
                <span className="nnv-row-title">{item.title}</span>
                <span className="nnv-row-meta">{item.path}</span>
              </button>
            </div>
          ))}
          {state.workspaces.length === 0 ? (
            <div className="nnv-hint nnv-workspace-empty">还没有工作区。</div>
          ) : null}
          <div className="nnv-workspace-add">
            {state.canCreateWorkspace ? (
              <Button
                size="sm"
                onClick={() => {
                  actions.pickWorkspaceFolder();
                }}
              >
                打开文件夹…
              </Button>
            ) : null}
            <input
              className="nnv-input nnv-input-sm"
              placeholder="或直接填目录路径"
              value={path}
              onChange={(event) => {
                setPath((event.target as HTMLInputElement).value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && path.trim() !== "") {
                  actions.createWorkspace(path.trim());
                  setPath("");
                  setOpen(false);
                }
              }}
            />
            <Button
              size="sm"
              disabled={path.trim() === ""}
              onClick={() => {
                if (path.trim() === "") return;
                actions.createWorkspace(path.trim());
                setPath("");
                setOpen(false);
              }}
            >
              添加
            </Button>
          </div>
        </div>
      ) : null}
    </span>
  );
}

function WorkspaceGate(): ReactNode {
  const { state, actions } = usePanel();
  const [path, setPath] = useState("");
  return (
    <div className="nnv-gate">
      <IconListPenOutlineRegular size={28} />
      <span className="nnv-center-title">选择一个小说工作区</span>
      <span className="nnv-hint">
        面板直接读写工作区里的 <code>.novelnovel/</code>，与模型用的是同一份文件。
        选一个 DSH 里已有的工作区，或打开一个文件夹。
      </span>
      {state.workspaces.length > 0 ? (
        <div className="nnv-gate-list">
          {state.workspaces.map((item) => (
            <button
              key={item.id}
              type="button"
              className="nnv-gate-row"
              onClick={() => {
                actions.selectWorkspace(item.id);
              }}
            >
              <span className="nnv-row-title">{item.title}</span>
              <span className="nnv-row-meta">{item.path}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="nnv-gate-add">
        {state.canCreateWorkspace ? (
          <Button
            size="sm"
            onClick={() => {
              actions.pickWorkspaceFolder();
            }}
          >
            打开文件夹…
          </Button>
        ) : null}
        <input
          className="nnv-input"
          placeholder="工作区目录（绝对路径）"
          value={path}
          onChange={(event) => {
            setPath((event.target as HTMLInputElement).value);
          }}
        />
        <Button
          size="sm"
          disabled={path.trim() === ""}
          onClick={() => {
            if (path.trim() === "") return;
            actions.createWorkspace(path.trim());
          }}
        >
          添加
        </Button>
      </div>
    </div>
  );
}

/** 顶栏的项目切换：作品多于一本才出现 */
function ProjectSwitcher({
  projects,
  activeId,
  onSelect,
}: {
  projects: { id: string; title: string }[];
  activeId: string | null;
  onSelect: (id: string) => void;
}): ReactNode {
  return (
    <select
      value={activeId ?? ""}
      onChange={(event) => {
        onSelect((event.target as HTMLSelectElement).value);
      }}
    >
      {projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.title}
        </option>
      ))}
    </select>
  );
}

/**
 * 全书目标字数（顶栏右侧）：显示"已写 / 目标（百分比）"，点一下就能改。
 * 它**不改模型怎么写**（那是 author_note 与每章 goal 的事），只回答"离目标还有多远"。
 */
function TargetWords({
  target: rawTarget,
  words,
  busy,
  onSet,
}: {
  target: number | null | undefined;
  words: number;
  busy: boolean;
  onSet: (words: number | null) => void;
}): ReactNode {
  const target =
    typeof rawTarget === "number" && Number.isFinite(rawTarget) && rawTarget > 0 ? rawTarget : null;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(target === null ? "" : String(target));

  useEffect(() => {
    setDraft(target === null ? "" : String(target));
  }, [target]);

  if (!editing) {
    const percent = target === null ? null : Math.floor((words / target) * 100);
    return (
      <button
        type="button"
        className="nnv-target"
        title="设置全书目标字数（只用于看进度，不改变模型怎么写）"
        onClick={() => {
          setEditing(true);
        }}
      >
        {target === null
          ? "设目标字数"
          : percent !== null && percent > 0
            ? `目标 ${formatWords(target)}（${String(percent)}%）`
            : `目标 ${formatWords(target)}`}
      </button>
    );
  }

  const commit = (): void => {
    const trimmed = draft.trim();
    if (trimmed === "") {
      onSet(null);
    } else {
      const value = Number(trimmed);
      if (!Number.isFinite(value) || value <= 0) return;
      onSet(Math.round(value));
    }
    setEditing(false);
  };

  return (
    <span className="nnv-target-edit">
      <input
        className="nnv-input nnv-input-sm"
        type="number"
        min={0}
        value={draft}
        placeholder="全书多少字"
        autoFocus
        onChange={(event) => {
          setDraft((event.target as HTMLInputElement).value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") setEditing(false);
        }}
      />
      <Button size="sm" onClick={commit} disabled={busy}>
        确定
      </Button>
      <Button
        size="sm"
        onClick={() => {
          onSet(null);
          setEditing(false);
        }}
        disabled={busy}
      >
        清除
      </Button>
      <Button
        size="sm"
        onClick={() => {
          setEditing(false);
        }}
      >
        取消
      </Button>
    </span>
  );
}

/** 左栏上半：章节列表（新建 / 改名 / 排序 / 删除 / 搜索都在行内） */
function ChapterList({
  chapters,
  selectedId,
  busy,
  searchQuery,
  searchHits,
  onSearch,
  onSelect,
  onCreate,
  onRename,
  onDelete,
  onMove,
  onReorder,
}: {
  chapters: ChapterSummary[];
  selectedId: string | null;
  busy: boolean;
  searchQuery: string;
  searchHits: SearchHit[] | null;
  onSearch: (query: string) => void;
  onSelect: (id: string) => void;
  onCreate: (title: string) => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  onMove: (id: string, direction: "up" | "down") => void;
  onReorder: (id: string, target: string, position: "before" | "after") => void;
}): ReactNode {
  const longest = chapters.reduce((max, c) => (c.words > max ? c.words : max), 0);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; position: "before" | "after" } | null>(null);

  useEffect(() => {
    if (dragId === null) return;
    const finish = (): void => {
      if (dropAt !== null && dropAt.id !== dragId) onReorder(dragId, dropAt.id, dropAt.position);
      setDragId(null);
      setDropAt(null);
    };
    window.addEventListener("mouseup", finish);
    return () => {
      window.removeEventListener("mouseup", finish);
    };
  }, [dragId, dropAt, onReorder]);

  return (
    <nav className="nnv-list">
      <div className="nnv-list-head">
        <span>章节</span>
        <span className="nnv-spacer" />
        <span className="nnv-count">{String(chapters.length)}</span>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            setAdding("");
          }}
        >
          ＋ 新建
        </Button>
      </div>
      <div className="nnv-search">
        <input
          className="nnv-input nnv-input-sm"
          placeholder="搜索全书…"
          value={searchQuery}
          onChange={(event) => {
            onSearch((event.target as HTMLInputElement).value);
          }}
        />
      </div>
      <div className="nnv-list-body">
        {searchHits !== null ? (
          <div className="nnv-search-hits">
            <div className="nnv-hint">
              {searchHits.length === 0 ? "没有命中。" : `命中 ${String(searchHits.length)} 处`}
            </div>
            {searchHits.map((hit, index) => (
              <button
                key={`${hit.chapterId}-${String(index)}`}
                type="button"
                className="nnv-hit"
                onClick={() => {
                  onSelect(hit.chapterId);
                }}
              >
                <span className="nnv-hit-title">{hit.chapterTitle}</span>
                <span className="nnv-hit-text">
                  {Array.isArray(hit.segments)
                    ? hit.segments.map((segment, segmentIndex) => (
                        <span
                          key={String(segmentIndex)}
                          className={segment.hit ? "nnv-hit-mark" : undefined}
                        >
                          {segment.text}
                        </span>
                      ))
                    : null}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {searchHits === null && adding !== null ? (
          <div className="nnv-form">
            <input
              className="nnv-input"
              value={adding}
              placeholder="章节标题，例如：第三章 祭坛"
              autoFocus
              onChange={(event) => {
                setAdding((event.target as HTMLInputElement).value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && adding.trim() !== "") {
                  onCreate(adding.trim());
                  setAdding(null);
                }
                if (event.key === "Escape") setAdding(null);
              }}
            />
            <div className="nnv-form-actions">
              <Button
                size="sm"
                disabled={busy || adding.trim() === ""}
                onClick={() => {
                  if (adding.trim() === "") return;
                  onCreate(adding.trim());
                  setAdding(null);
                }}
              >
                新建
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setAdding(null);
                }}
              >
                取消
              </Button>
            </div>
          </div>
        ) : null}

        {searchHits === null && chapters.length === 0 && adding === null ? (
          <div className="nnv-hint nnv-list-empty">
            还没有章节。点「＋ 新建」写第一章，或让模型用 novel_chapter action=append 落笔。
          </div>
        ) : null}

        {searchHits === null
          ? chapters.map((c, index) => {
              const review = asReview(c.review);
              if (renaming !== null && renaming.id === c.id) {
                return (
                  <div key={c.id} className="nnv-form">
                    <input
                      className="nnv-input"
                      value={renaming.title}
                      autoFocus
                      onChange={(event) => {
                        setRenaming({ id: c.id, title: (event.target as HTMLInputElement).value });
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && renaming.title.trim() !== "") {
                          onRename(c.id, renaming.title.trim());
                          setRenaming(null);
                        }
                        if (event.key === "Escape") setRenaming(null);
                      }}
                    />
                    <div className="nnv-form-actions">
                      <Button
                        size="sm"
                        disabled={busy || renaming.title.trim() === ""}
                        onClick={() => {
                          if (renaming.title.trim() === "") return;
                          onRename(c.id, renaming.title.trim());
                          setRenaming(null);
                        }}
                      >
                        改名
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => {
                          setRenaming(null);
                        }}
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                );
              }
              return (
                <div
                  key={c.id}
                  className="nnv-row"
                  data-selected={c.id === selectedId}
                  data-drag={dragId === c.id}
                  data-drop={dropAt !== null && dropAt.id === c.id ? dropAt.position : undefined}
                  role="button"
                  tabIndex={-1}
                  title={asArray<string>(c.tags).length > 0 ? asArray<string>(c.tags).join(" · ") : undefined}
                  onMouseDown={(event) => {
                    const target = event.target as HTMLElement;
                    if (target.closest("button, input, textarea") !== null) return;
                    setDragId(c.id);
                  }}
                  onMouseOver={(event) => {
                    if (dragId === null || dragId === c.id) return;
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position: "before" | "after" =
                      event.clientY < rect.top + rect.height / 2 ? "before" : "after";
                    setDropAt({ id: c.id, position });
                  }}
                  onClick={() => {
                    setConfirming(null);
                    onSelect(c.id);
                  }}
                >
                  <span className="nnv-row-index">{String(index + 1).padStart(2, "0")}</span>
                  <span className="nnv-row-main">
                    <span className="nnv-row-title">{c.title}</span>
                    <span className="nnv-row-meta">
                      <span className="nnv-words">{formatWords(c.words)}</span>
                      {longest > 0 ? (
                        <span className="nnv-bar" aria-hidden="true">
                          <span
                            className="nnv-bar-fill"
                            style={{ width: `${String(Math.max(8, Math.round((c.words / longest) * 100)))}%` }}
                          />
                        </span>
                      ) : null}
                      {c.goal ? <span className="nnv-goal-dot" title={c.goal}>◆</span> : null}
                      {review !== null ? (
                        <span className="nnv-badge" data-verdict={review.verdict}>
                          {reviewLabel(review)}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {confirming === c.id ? (
                    <span className="nnv-row-actions">
                      <button
                        type="button"
                        className="nnv-act"
                        data-danger="true"
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDelete(c.id);
                          setConfirming(null);
                        }}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        className="nnv-act"
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirming(null);
                        }}
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <span className="nnv-row-actions">
                      <button
                        type="button"
                        className="nnv-act"
                        title="上移"
                        disabled={busy || index === 0}
                        onClick={(event) => {
                          event.stopPropagation();
                          onMove(c.id, "up");
                        }}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="nnv-act"
                        title="下移"
                        disabled={busy || index === chapters.length - 1}
                        onClick={(event) => {
                          event.stopPropagation();
                          onMove(c.id, "down");
                        }}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="nnv-act"
                        title="改名"
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          setRenaming({ id: c.id, title: c.title });
                        }}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="nnv-act"
                        title="删除这一章"
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirming(c.id);
                        }}
                      >
                        ✕
                      </button>
                    </span>
                  )}
                </div>
              );
            })
          : null}
      </div>
    </nav>
  );
}

/** 左栏下半：角色卡（导入 / 参与开关 / 删除） */
function CharacterList({
  characters,
  busy,
  onImport,
  onToggle,
  onDelete,
}: {
  characters: ProjectDetail["characters"];
  busy: boolean;
  onImport: (file: File) => void;
  onToggle: (id: string, active: boolean) => void;
  onDelete: (id: string) => void;
}): ReactNode {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  return (
    <section className="nnv-chars">
      <div className="nnv-list-head">
        <span>角色卡</span>
        <span className="nnv-spacer" />
        <span className="nnv-count">{String(characters.length)}</span>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            fileRef.current?.click();
          }}
        >
          导入
        </Button>
        <input
          ref={fileRef}
          className="nnv-file"
          type="file"
          accept=".png,.json,.webp,.jpg,.jpeg,image/png,image/webp,image/jpeg,application/json"
          onChange={(event) => {
            const input = event.target as HTMLInputElement;
            const file = input.files?.[0];
            input.value = "";
            if (file !== undefined) onImport(file);
          }}
        />
      </div>
      <div className="nnv-list-body">
        {characters.length === 0 ? (
          <div className="nnv-hint nnv-list-empty">
            还没有角色卡。点「导入」选一张 SillyTavern 的 PNG / JSON 卡。
          </div>
        ) : null}
        {characters.map((c) => (
          <div
            key={c.id}
            className="nnv-row nnv-row-char"
            data-selected={false}
            data-active={c.active}
            title={c.active ? "参与写作（设定会进简报）" : "不参与写作（不会进简报）"}
          >
            <span className="nnv-avatar" aria-hidden="true">
              {Array.from(asString(c.name))[0] ?? "?"}
              {c.hasAvatar ? <span className="nnv-avatar-dot" /> : null}
            </span>
            <span className="nnv-row-main">
              <span className="nnv-row-title" title={asString(c.description)}>
                {c.name}
              </span>
              <span className="nnv-row-meta">
                <span>{asString(c.specVersion) || "?"}</span>
                {c.hasAvatar ? <span>· 有头像</span> : null}
              </span>
            </span>
            <button
              type="button"
              className="nnv-toggle"
              data-on={c.active}
              disabled={busy}
              title={c.active ? "参与写作（设定会进简报）" : "不参与写作（不会进简报）"}
              onClick={() => {
                onToggle(c.id, !c.active);
              }}
            >
              {c.active ? "参与" : "不参与"}
            </button>
            {confirming === c.id ? (
              <span className="nnv-row-actions">
                <button
                  type="button"
                  className="nnv-act"
                  data-danger="true"
                  disabled={busy}
                  onClick={() => {
                    onDelete(c.id);
                    setConfirming(null);
                  }}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className="nnv-act"
                  onClick={() => {
                    setConfirming(null);
                  }}
                >
                  取消
                </button>
              </span>
            ) : (
              <span className="nnv-row-actions">
                <button
                  type="button"
                  className="nnv-act"
                  title="删除这张卡"
                  disabled={busy}
                  onClick={() => {
                    setConfirming(c.id);
                  }}
                >
                  ✕
                </button>
              </span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

/** 正文区。props 收的是已经兜底过的数组（在 NovelPanel 里统一兜） */
function ChapterView({
  chapters,
  characters,
  lorebook,
  chapter,
  loading,
  busy,
  editing,
  stale,
  onEdit,
  onCancelEdit,
  onSave,
  onReload,
  onReloadChapter,
  onSaveMeta,
}: {
  chapters: ProjectDetail["chapters"];
  characters: ProjectDetail["characters"];
  lorebook: ProjectDetail["lorebook"];
  chapter: {
    id: string;
    title: string;
    content: string;
    words: number;
    tags?: string[];
    goal?: string;
    summary?: string;
    review?: ReviewSummary | null;
  } | null;
  loading: boolean;
  busy: boolean;
  editing: boolean;
  stale: boolean;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSave: (content: string, expected: string) => void;
  onReload: () => void;
  onReloadChapter: () => void;
  onSaveMeta: (meta: { goal?: string; summary?: string; tags?: string[] }) => void;
}): ReactNode {
  const [metaEditing, setMetaEditing] = useState(false);

  useEffect(() => {
    setMetaEditing(false);
  }, [chapter?.id]);

  if (loading) {
    return (
      <div className="nnv-read">
        <div className="nnv-prose">
          {Array.from({ length: 9 }, (_, i) => (
            <div key={i} className="nnv-skel" style={{ width: `${String(60 + ((i * 13) % 39))}%` }} />
          ))}
        </div>
      </div>
    );
  }
  if (chapter === null) {
    return (
      <div className="nnv-center">
        <span className="nnv-center-title">这本还没有章节</span>
        <span className="nnv-hint">左栏点「＋ 新建」写第一章，或让模型用 novel_chapter action=append 落笔。</span>
      </div>
    );
  }

  const index = chapters.findIndex((c) => c.id === chapter.id);
  const current = chapters[index];
  const participating = characters.filter((c) => c.active);
  const matched = matchEntries(lorebook, chapter.content);
  const review = asReview(current?.review ?? chapter.review);
  const goal = asString(chapter.goal ?? current?.goal);
  const tags = asArray<string>(chapter.tags ?? current?.tags);

  return (
    <>
      <div className="nnv-body-head">
        <div className="nnv-page">
          <div className="nnv-body-headline">
            <h1 className="nnv-body-title">{chapter.title}</h1>
            <span className="nnv-spacer" />
            {editing ? (
              <>
                <Button size="sm" onClick={onReload} disabled={busy}>
                  重新加载
                </Button>
                <Button size="sm" onClick={onCancelEdit} disabled={busy}>
                  退出编辑
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" onClick={() => setMetaEditing((value) => !value)} disabled={busy}>
                  目标/摘要
                </Button>
                <Button size="sm" onClick={onEdit}>
                  编辑正文
                </Button>
              </>
            )}
          </div>
          <div className="nnv-chips">
            {index >= 0 ? <span className="nnv-chip">第 {String(index + 1)} 章</span> : null}
            <span className="nnv-chip">{formatWords(chapter.words)}</span>
            {review !== null ? (
              <span className="nnv-chip" data-tone={review.verdict === "pass" ? "brand" : "warn"}>
                {reviewLabel(review)}
              </span>
            ) : null}
            {tags.map((t) => (
              <span className="nnv-chip" key={t}>
                {t}
              </span>
            ))}
            {participating.length > 0 ? (
              <span className="nnv-chip" data-tone="brand">
                参与写作 {participating.map((c) => c.name).join("、")}
              </span>
            ) : null}
            {matched > 0 ? <span className="nnv-chip">命中 {String(matched)} 条词条</span> : null}
          </div>
          {goal !== "" ? <div className="nnv-goal">本章目标：{goal}</div> : null}
          {stale ? (
            <div className="nnv-stale">
              <span>
                磁盘上这一章有更新（模型或另一个窗口写过）。正文**没有**自动替换
                {editing ? "，你的草稿还在编辑器里；重新加载后保存会因底稿变化而失败" : ""}。
              </span>
              <Button size="sm" onClick={onReloadChapter} disabled={busy}>
                重新加载这一章
              </Button>
            </div>
          ) : null}
          {metaEditing ? (
            <ChapterMetaEditor
              goal={goal}
              summary={asString(chapter.summary ?? current?.summary)}
              tags={tags}
              busy={busy}
              onCancel={() => setMetaEditing(false)}
              onSave={(meta) => {
                onSaveMeta(meta);
                setMetaEditing(false);
              }}
            />
          ) : null}
          {editing ? (
            <div className="nnv-hint nnv-edit-hint">
              编辑的是磁盘上那份 Markdown 原文。保存时会带上你打开时的版本：如果模型（或另一个窗口）
              在这期间写过这一章，保存会「失败」并提示你重新加载——不会静默盖掉它。
            </div>
          ) : null}
        </div>
      </div>
      {editing ? (
        <ChapterEditor chapter={chapter} busy={busy} onSave={onSave} />
      ) : (
        <div className="nnv-read">
          <div className="nnv-page nnv-prose nnv-fade" key={chapter.id}>
            {renderProse(chapter.content)}
          </div>
        </div>
      )}
    </>
  );
}

/** 本章目标 / 摘要 / 标签（大纲第三层的面板入口） */
function ChapterMetaEditor({
  goal,
  summary,
  tags,
  busy,
  onCancel,
  onSave,
}: {
  goal: string;
  summary: string;
  tags: string[];
  busy: boolean;
  onCancel: () => void;
  onSave: (meta: { goal: string; summary: string; tags: string[] }) => void;
}): ReactNode {
  const [goalDraft, setGoalDraft] = useState(goal);
  const [summaryDraft, setSummaryDraft] = useState(summary);
  const [tagsDraft, setTagsDraft] = useState(tags.join("，"));
  return (
    <div className="nnv-meta-editor">
      <label className="nnv-field">
        <span className="nnv-field-label">本章目标（进简报的指令块）</span>
        <input
          className="nnv-input"
          value={goalDraft}
          placeholder="这一章要推进什么，一句话"
          onChange={(event) => {
            setGoalDraft((event.target as HTMLInputElement).value);
          }}
        />
      </label>
      <label className="nnv-field">
        <span className="nnv-field-label">本章摘要（只存不注入，供检索）</span>
        <textarea
          className="nnv-textarea nnv-textarea-sm"
          value={summaryDraft}
          onChange={(event) => {
            setSummaryDraft((event.target as HTMLTextAreaElement).value);
          }}
        />
      </label>
      <label className="nnv-field">
        <span className="nnv-field-label">标签（逗号分隔）</span>
        <input
          className="nnv-input"
          value={tagsDraft}
          placeholder="伏笔，高潮，待修"
          onChange={(event) => {
            setTagsDraft((event.target as HTMLInputElement).value);
          }}
        />
      </label>
      <div className="nnv-form-actions">
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            onSave({
              goal: goalDraft,
              summary: summaryDraft,
              tags: tagsDraft
                .split(/[,，]/)
                .map((tag) => tag.trim())
                .filter((tag) => tag !== ""),
            });
          }}
        >
          保存
        </Button>
        <Button size="sm" onClick={onCancel} disabled={busy}>
          取消
        </Button>
      </div>
    </div>
  );
}

/** 正文编辑器：基准是底稿不是草稿；有未保存改动时保存按钮才可用 */
function ChapterEditor({
  chapter,
  busy,
  onSave,
}: {
  chapter: { id: string; content: string };
  busy: boolean;
  onSave: (content: string, expected: string) => void;
}): ReactNode {
  const [draft, setDraft] = useState(asString(chapter.content));
  const baseRef = useRef(asString(chapter.content));
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    const previous = baseRef.current;
    const next = asString(chapter.content);
    if (previous === next) return;
    // 只有**干净**的编辑器才跟着磁盘走；有草稿时保留旧底稿，保存会因 CAS 对不上而 409，
    // 而不是把草稿悄悄盖到别人刚写的新版上。
    if (draftRef.current === previous) {
      baseRef.current = next;
      setDraft(next);
    }
  }, [chapter.content]);

  const staleBase = baseRef.current !== asString(chapter.content);
  const dirty = draft !== baseRef.current;

  return (
    <div className="nnv-edit">
      <div className="nnv-page nnv-edit-inner">
        <textarea
          className="nnv-textarea"
          value={draft}
          spellCheck={false}
          onChange={(event) => {
            setDraft((event.target as HTMLTextAreaElement).value);
          }}
        />
        <div className="nnv-edit-actions">
          <span className="nnv-hint">
            {dirty ? "有未保存的改动" : "与磁盘一致"}
            {staleBase ? " · 底稿已被外部更新，保存会被拒绝" : ""}
            {busy ? " · 保存中…" : ""}
          </span>
          <span className="nnv-spacer" />
          <Button
            size="sm"
            disabled={busy || !dirty}
            onClick={() => {
              if (busy || !dirty) return;
              onSave(draft, baseRef.current);
            }}
          >
            保存
          </Button>
        </div>
      </div>
    </div>
  );
}

function EmptyWorkspace(): ReactNode {
  const { state, actions } = usePanel();
  const [title, setTitle] = useState("");
  const [synopsis, setSynopsis] = useState("");
  return (
    <div className="nnv-center nnv-empty-workspace">
      <span className="nnv-center-title">这个工作区里还没有作品</span>
      {state.workspace !== null ? (
        <span className="nnv-hint">
          在 <code>{state.workspace.path}</code> 里新建一本，或者让模型用 <code>novel_project action=create</code> 建。
        </span>
      ) : (
        <span className="nnv-hint">
          让模型用 <code>novel_project action=create</code> 建一本，或者说一句「写一本小说开始」。
        </span>
      )}
      <div className="nnv-create-form">
        <input
          className="nnv-input"
          placeholder="书名（必填）"
          value={title}
          onChange={(event) => {
            setTitle((event.target as HTMLInputElement).value);
          }}
        />
        <input
          className="nnv-input"
          placeholder="一句话简介（可选）"
          value={synopsis}
          onChange={(event) => {
            setSynopsis((event.target as HTMLInputElement).value);
          }}
        />
        <Button
          size="sm"
          disabled={state.busy || title.trim() === ""}
          onClick={() => {
            if (title.trim() === "") return;
            actions.createProject({
              title: title.trim(),
              ...(synopsis.trim() === "" ? {} : { synopsis: synopsis.trim() }),
            });
            setTitle("");
            setSynopsis("");
          }}
        >
          新建作品
        </Button>
      </div>
    </div>
  );
}

function Skeleton(): ReactNode {
  return (
    <div className="nnv-columns">
      <nav className="nnv-list">
        <div className="nnv-list-head">章节</div>
        <div className="nnv-list-body">
          {Array.from({ length: 7 }, (_, i) => (
            <div key={i} className="nnv-skel" style={{ width: `${String(70 - i * 5)}%` }} />
          ))}
        </div>
      </nav>
      <div className="nnv-body">
        <div className="nnv-read">
          <div className="nnv-prose">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="nnv-skel" style={{ width: `${String(58 + ((i * 17) % 40))}%` }} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 极简 markdown：只认标题、引用、分隔符与空行分段——正文是散文，不需要完整渲染器 */
function renderProse(rawContent: string): ReactNode[] {
  const blocks = asString(rawContent).split(/\n{2,}/);
  const out: ReactNode[] = [];
  blocks.forEach((block, index) => {
    const text = block.trim();
    if (text === "") return;
    if (/^(---|\*\s*\*\s*\*|···)$/.test(text)) {
      out.push(
        <p key={index} className="nnv-break">
          ◆
        </p>,
      );
      return;
    }
    if (text.startsWith("### ") || text.startsWith("## ")) {
      out.push(<h2 key={index}>{text.replace(/^#{2,3}\s+/, "")}</h2>);
      return;
    }
    if (text.startsWith("# ")) {
      out.push(<h2 key={index}>{text.slice(2)}</h2>);
      return;
    }
    if (text.startsWith("> ")) {
      out.push(<blockquote key={index}>{text.replace(/^> ?/gm, "")}</blockquote>);
      return;
    }
    out.push(<p key={index}>{text}</p>);
  });
  return out;
}

/**
 * 估算本章会命中多少条词条：与 `domain/prompt.ts` 的 selectLoreEntries 同语义。
 * 字段走 `asString` 兜底：`lorebook.json` 是给人手改的，少写一个 `keys` 就抛 TypeError。
 */
function matchEntries(entries: ProjectDetail["lorebook"], content: string): number {
  const haystack = asString(content).toLowerCase();
  return entries.filter((entry) => {
    if (!entry.enabled) return false;
    const keys = asString(entry.keys)
      .split(/[,，]/)
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k !== "");
    if (keys.length === 0) return true;
    return keys.some((k) => haystack.includes(k));
  }).length;
}

function asReview(value: unknown): ReviewSummary | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as { verdict?: unknown; attempts?: unknown };
  const verdict = raw.verdict;
  if (verdict !== "pass" && verdict !== "fail" && verdict !== "inconclusive") return null;
  return { verdict, attempts: typeof raw.attempts === "number" ? raw.attempts : 0 };
}

function reviewLabel(review: ReviewSummary): string {
  if (review.verdict === "pass") return "自检通过";
  if (review.verdict === "fail") return `自检未过${review.attempts > 1 ? ` ×${String(review.attempts)}` : ""}`;
  return "自检未判定";
}
