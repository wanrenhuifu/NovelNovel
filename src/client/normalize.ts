/**
 * 把宿主返回的数据归一化成面板敢用的形状。
 *
 * 为什么需要它：数据文件是**给人手改的普通文件**（README 明说），而宿主的宽松读只判
 * 「JSON 能不能解析」，不判形状。少写一个 `keys` 或 `tags`，面板里的一次 `.split` 就会抛
 * TypeError——首方的错误边界会接住，但 `main` 是独占条目，用户看到的是**一片空白**
 * 加控制台一行 `slot entry crashed in 'main'`，没有任何可读的错误信息。
 *
 * 纯函数、不碰 DOM，所以能直接用 node 测。
 */
import type {
  ChapterDetail,
  ChapterSummary,
  LoreEntry,
  LoreEntrySummary,
  PresetDetail,
  PresetSummary,
  ProjectDetail,
  ReviewSummary,
  SourceRecord,
  StoredCharacter,
  StoredSource,
  WorkspaceInfo,
  WorkspaceListing,
} from "./api";

/** 落盘 JSON 里实际可能是任何东西 */
type Loose = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function asArray(value: unknown): Loose[] {
  return Array.isArray(value) ? value.filter((v): v is Loose => typeof v === "object" && v !== null) : [];
}

function asObject(value: unknown): Loose {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Loose) : {};
}

function asReview(value: unknown): ReviewSummary | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Loose;
  const verdict = raw.verdict;
  if (verdict !== "pass" && verdict !== "fail" && verdict !== "inconclusive") return null;
  return { verdict, attempts: asNumber(raw.attempts) };
}

/** 目标字数：非正数 / 非数字都按"没设"处理（与宿主侧缺失语义一致） */
function asTargetWords(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function normalizeChapters(value: unknown): ChapterSummary[] {
  return asArray(value).map((raw) => ({
    id: asString(raw.id),
    title: asString(raw.title, "（无标题）"),
    tags: asStringArray(raw.tags),
    goal: asString(raw.goal),
    summary: asString(raw.summary),
    words: asNumber(raw.words),
    hasBody: asBoolean(raw.hasBody, true),
    updatedAt: asNumber(raw.updatedAt),
    review: asReview(raw.review),
  }));
}

export function normalizeChapter(value: unknown): ChapterDetail["chapter"] | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Loose;
  return {
    ...normalizeChapters([raw])[0]!,
    content: asString(raw.content),
  };
}

export function normalizeLoreEntry(value: unknown): LoreEntry {
  const raw = asObject(value);
  const position = raw.position;
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    keys: asString(raw.keys),
    content: asString(raw.content),
    enabled: asBoolean(raw.enabled, true),
    constant: asBoolean(raw.constant),
    channel: typeof raw.channel === "string" ? raw.channel : null,
    chars: asNumber(raw.chars, asString(raw.content).length),
    ...(typeof raw.source === "string" ? { source: raw.source } : {}),
    ...(position === "before_char" || position === "after_char" ? { position } : {}),
  } satisfies LoreEntry;
}

function normalizeLoreSummary(value: unknown): LoreEntrySummary {
  const raw = asObject(value);
  const entry = normalizeLoreEntry(raw);
  return {
    id: entry.id,
    name: entry.name,
    keys: entry.keys,
    enabled: entry.enabled,
    constant: entry.constant === true,
    channel: entry.channel,
    chars: entry.chars,
    ...(entry.source === undefined ? {} : { source: entry.source }),
  };
}

export function normalizeLorebook(value: unknown): LoreEntrySummary[] {
  return asArray(value).map(normalizeLoreSummary);
}

function normalizeCharacter(value: unknown): ProjectDetail["characters"][number] {
  const raw = asObject(value);
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    active: asBoolean(raw.active),
    specVersion: asString(raw.specVersion),
    hasAvatar: asBoolean(raw.hasAvatar),
    description: asString(raw.description),
  };
}

function normalizePresetSummary(value: unknown): PresetSummary {
  const raw = asObject(value);
  const kind = raw.kind === "context" || raw.kind === "instruct" ? raw.kind : "system";
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    kind,
    active: asBoolean(raw.active),
    systemChars: asNumber(raw.systemChars),
    storyChars: asNumber(raw.storyChars),
    createdAt: asNumber(raw.createdAt),
  };
}

function normalizeSourceRecord(value: unknown): SourceRecord {
  const raw = asObject(value);
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(asObject(raw.counts))) {
    if (typeof count === "number" && Number.isFinite(count)) counts[key] = count;
  }
  return {
    id: asString(raw.id),
    kind: raw.kind === "lore-book" ? "lore-book" : "card",
    name: asString(raw.name),
    enabled: asBoolean(raw.enabled, true),
    priority: asNumber(raw.priority),
    originFile: asString(raw.originFile),
    originSize: asNumber(raw.originSize),
    createdAt: asNumber(raw.createdAt),
    counts,
  };
}

export function normalizeWorkspaceListing(value: unknown): WorkspaceListing {
  const raw = asObject(value);
  const workspaces = asArray(raw.workspaces).map((item): WorkspaceInfo => {
    const status = item.status;
    return {
      id: asString(item.id),
      path: asString(item.path),
      title: asString(item.title).trim() || asString(item.path),
      registered: asBoolean(item.registered),
      status: status === "ok" || status === "missing-dir" ? status : "unknown",
    };
  });
  const activeRaw = raw.active;
  const active =
    typeof activeRaw === "object" && activeRaw !== null
      ? (workspaces.find((item) => item.id === asString((activeRaw as Loose).id)) ?? null)
      : null;
  return {
    workspaces,
    active,
    ...(typeof raw.defaultDirectory === "string" ? { defaultDirectory: raw.defaultDirectory } : {}),
    canCreate: asBoolean(raw.canCreate),
  };
}

/**
 * 整份作品详情归一化；作品本体缺字段时返回 null（面板会走空态而不是崩）。
 * 这里刻意只挑面板真正用到的字段，别的一律不带。
 */
export function normalizeDetail(value: unknown): ProjectDetail | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Loose;
  const project = raw.project;
  if (typeof project !== "object" || project === null) return null;
  const p = project as Loose;
  const presets = asObject(raw.presets);
  const progress = asObject(raw.progress);
  const next = progress.next;
  const state = asObject(raw.state);
  const workspace = asObject(raw.workspace);

  return {
    project: {
      id: asString(p.id),
      title: asString(p.title, "（无标题）"),
      synopsis: asString(p.synopsis),
      worldbuilding: asString(p.worldbuilding),
      authorNote: asString(p.authorNote),
      outline: asString(p.outline),
      targetWords: asTargetWords(p.targetWords),
      createdAt: asNumber(p.createdAt),
      updatedAt: asNumber(p.updatedAt),
    },
    chapters: normalizeChapters(raw.chapters),
    characters: asArray(raw.characters).map(normalizeCharacter),
    charactersBroken: asArray(raw.charactersBroken).map((item) => ({
      file: asString(item.file),
      error: asString(item.error),
    })),
    orphanAvatars: asStringArray(raw.orphanAvatars),
    lorebook: normalizeLorebook(raw.lorebook),
    ...(typeof raw.lorebookError === "string" ? { lorebookError: raw.lorebookError } : {}),
    presets: {
      activeId: typeof presets.activeId === "string" ? presets.activeId : null,
      items: asArray(presets.items).map(normalizePresetSummary),
      ...(typeof presets.error === "string" ? { error: presets.error } : {}),
    },
    sources: asArray(raw.sources).map(normalizeSourceRecord),
    progress: {
      total: asNumber(progress.total),
      written: asNumber(progress.written),
      next:
        typeof next === "object" && next !== null
          ? {
              id: asString((next as Loose).id),
              title: asString((next as Loose).title),
              goal: asString((next as Loose).goal),
            }
          : null,
    },
    state: {
      keys: asNumber(state.keys),
      updatedAt: typeof state.updatedAt === "number" ? state.updatedAt : null,
    },
    workspace: {
      id: asString(workspace.id),
      path: asString(workspace.path),
      title: asString(workspace.title, "（工作区）"),
      registered: asBoolean(workspace.registered, true),
      status: workspace.status === "missing-dir" || workspace.status === "unknown" ? workspace.status : "ok",
    },
  };
}

export function normalizePresetDetail(value: unknown): PresetDetail | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Loose;
  const summary = normalizePresetSummary(raw);
  return {
    ...summary,
    systemPrompt: asString(raw.systemPrompt),
    storyString: asString(raw.storyString),
  };
}

export function normalizeStoredCharacter(value: unknown): StoredCharacter | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Loose;
  const specVersion = raw.specVersion;
  return {
    id: asString(raw.id),
    name: asString(raw.name, "（无名）"),
    specVersion: specVersion === "v1" || specVersion === "v2" || specVersion === "v3" ? specVersion : "v1",
    description: asString(raw.description),
    personality: asString(raw.personality),
    scenario: asString(raw.scenario),
    firstMes: asString(raw.firstMes),
    mesExample: asString(raw.mesExample),
    creatorNotes: asString(raw.creatorNotes),
    creator: asString(raw.creator),
    active: asBoolean(raw.active, true),
    avatar: typeof raw.avatar === "string" ? raw.avatar : null,
    createdAt: asNumber(raw.createdAt),
    lorebookEntriesInCard: asNumber(raw.lorebookEntriesInCard),
  };
}

export function normalizeStoredSource(value: unknown): StoredSource | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Loose;
  const payload = asObject(raw.payload);
  const record = raw.record ?? payload.record;
  const entries = asArray(payload.entries).map((item) => {
    const rawPosition = item.position;
    const position: "before_char" | "after_char" | undefined =
      rawPosition === "before_char"
        ? "before_char"
        : rawPosition === "after_char"
          ? "after_char"
          : undefined;
    return {
      name: asString(item.name),
      keys: asString(item.keys),
      content: asString(item.content),
      enabled: asBoolean(item.enabled, true),
      channel: asString(item.channel, "lore"),
      ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
      ...(asBoolean(item.constant) ? { constant: true } : {}),
      ...(position === undefined ? {} : { position }),
    };
  });
  return {
    record: normalizeSourceRecord(record),
    payload: {
      kind: payload.kind === "lore-book" ? "lore-book" : "card",
      name: asString(payload.name),
      meta: typeof payload.meta === "object" && payload.meta !== null ? asObject(payload.meta) : null,
      entries,
      rules: asString(payload.rules),
      initvarText: asString(payload.initvarText),
      notes: asStringArray(payload.notes),
    },
  } satisfies StoredSource;
}

export function normalizeState(value: unknown): {
  tree: Record<string, unknown>;
  rendered: string;
  updatedAt: number | null;
  log: Record<string, unknown>[];
} {
  const raw = asObject(value);
  return {
    tree: asObject(raw.tree),
    rendered: asString(raw.rendered),
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : null,
    log: asArray(raw.log),
  };
}
