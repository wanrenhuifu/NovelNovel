/**
 * dsh-novelnovel 插件入口。
 *
 * 一行配置同时挂起：作品/章节/角色卡/世界书/预设/资料源/状态/技能的文件存储、11 个 novel_* 工具、
 * 8 个技能、/novel 斜杠命令与一小段系统提示词。
 * 全部通过 ctx 注册，插件卸载时由 Cordis 自动撤销。
 *
 * **两个半边**：本文件是宿主半边；浏览器半边在 `src/client/`，走 `exports["./client"]`
 * （见 build.client.mjs）。另外注册 12 条 `/api/novel.*` 路由（工作区启动 + 读 + 写）供面板使用。
 *
 * 客户端半边是 **fail-closed** 的：`lib/client.js` 读不到就会让**所有**客户端插件
 * （含首方 UI）一起加载不出来。所以 `dsh.client` 与产物必须同时成立——
 * 装之前先跑 `scripts/test-manifest.mjs`，它把宿主那两个抛点变成红灯。
 */
import type { Context, DefineTool, SubagentsService } from "./contract";
import { registerClientApi } from "./clientApi";
import { registerNovelCommand } from "./command";
import { loadHarnessModule } from "./harness";
import { registerSkills } from "./skills";
import { SkillStore } from "./skillStore";
import { NovelStore, type NovelConfig } from "./store";
import { lines } from "./tools/shared";
import { registerTools } from "./tools/index";

/** 加载 harness 真品 defineTool（解析顺序见 harness.ts 的说明） */
const { defineTool } = await loadHarnessModule<{ defineTool: DefineTool }>(
  "@deepseek-ai/dsh-tools",
);

export const name = "novelnovel";

/** 硬依赖：工具注册表与文件系统；技能/命令/系统提示词按可用性软挂载 */
export const inject = ["tools", "fs"];

export interface PluginConfig {
  /** 数据根目录（相对会话工作目录）。默认 .novelnovel */
  dataDir?: string;
  /** novel_context 默认携带的前文章节数 */
  defaultPrevChapterCount?: number;
  /** 每个前文章节默认摘取的尾部字数 */
  defaultPrevChapterChars?: number;
  /** 当前章默认摘取的尾部字数 */
  defaultRecentChars?: number;
  /** 模型单次可要的前文章节数上限（防止一口气把整本书读进简报）。默认 10 */
  maxPrevChapterCount?: number;
  /** 单章可摘取的字数上限。默认 20000 */
  maxPrevChapterChars?: number;
  /** novel_review 的字数下限；0（默认）= 不设下限，不误伤短篇 */
  minChapterChars?: number;
  /** novel_review 判定「与前一章重复」的连续重合长度。默认 20；0 = 不查重复 */
  maxRepeatRunChars?: number;
  /** novel_review 是否检查正文里混进的标题/元话语。默认 true */
  reviewFormatChecks?: boolean;
  /** 同一章连续判不合格几次后不再建议重写、改为交给作者。默认 3；0 = 不设上限 */
  maxReviewAttempts?: number;
  /** 命中词条的注入条数上限（常驻条目不占额度）。默认 24；0 = 不限 */
  maxInjectedLoreEntries?: number;
  /** 命中词条的注入字符预算。默认 24000；0 = 不限（常驻条目不受它约束） */
  maxInjectedLoreChars?: number;
  /** novel_review 子 agent 的模型路由覆盖（留空 = 继承当前会话默认） */
  reviewProvider?: string;
  reviewModel?: string;
}

/** 摘录类参数的硬上限：比这更长就不是「摘录」，而是整章/整本进提示词 */
const HARD_MAX_EXCERPT_CHARS = 20000;
const HARD_MAX_PREV_CHAPTERS = 20;

/** 配置校验：非法配置在加载期直接抛错（不静默取默认值） */
export function resolveConfig(raw: PluginConfig = {}): NovelConfig {
  const dataDir = raw.dataDir?.trim() || ".novelnovel";
  const escaped =
    dataDir.startsWith("/") ||
    /^[a-zA-Z]:/.test(dataDir) ||
    dataDir.split(/[\\/]/).includes("..");
  if (escaped) {
    throw new Error(
      "dsh-novelnovel: dataDir must stay inside the workspace (relative path, no '..')",
    );
  }
  const count = (
    value: number | undefined,
    fallback: number,
    field: string,
    hardMax?: number,
  ): number => {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`dsh-novelnovel: ${field} must be a non-negative integer`);
    }
    if (hardMax !== undefined && value > hardMax) {
      throw new Error(
        `dsh-novelnovel: ${field} must be at most ${hardMax} — a larger value would pull whole chapters into every brief`,
      );
    }
    return value;
  };
  const bool = (value: boolean | undefined, fallback: boolean, field: string): boolean => {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") throw new Error(`dsh-novelnovel: ${field} must be a boolean`);
    return value;
  };
  const text = (value: string | undefined, field: string): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new Error(`dsh-novelnovel: ${field} must be a string`);
    return value.trim() || undefined;
  };
  const reviewProvider = text(raw.reviewProvider, "reviewProvider");
  const reviewModel = text(raw.reviewModel, "reviewModel");
  return {
    dataDir: dataDir.replace(/[\\/]+$/, ""),
    defaultPrevChapterCount: count(raw.defaultPrevChapterCount, 1, "defaultPrevChapterCount"),
    defaultPrevChapterChars: count(raw.defaultPrevChapterChars, 1500, "defaultPrevChapterChars"),
    defaultRecentChars: count(raw.defaultRecentChars, 3000, "defaultRecentChars"),
    maxPrevChapterCount: count(
      raw.maxPrevChapterCount,
      HARD_MAX_PREV_CHAPTERS,
      "maxPrevChapterCount",
      HARD_MAX_PREV_CHAPTERS,
    ),
    maxPrevChapterChars: count(
      raw.maxPrevChapterChars,
      HARD_MAX_EXCERPT_CHARS,
      "maxPrevChapterChars",
      HARD_MAX_EXCERPT_CHARS,
    ),
    minChapterChars: count(raw.minChapterChars, 0, "minChapterChars"),
    maxRepeatRunChars: count(raw.maxRepeatRunChars, 20, "maxRepeatRunChars"),
    reviewFormatChecks: bool(raw.reviewFormatChecks, true, "reviewFormatChecks"),
    maxReviewAttempts: count(raw.maxReviewAttempts, 3, "maxReviewAttempts"),
    maxInjectedLoreEntries: count(raw.maxInjectedLoreEntries, 24, "maxInjectedLoreEntries"),
    maxInjectedLoreChars: count(raw.maxInjectedLoreChars, 24000, "maxInjectedLoreChars"),
    ...(reviewProvider !== undefined ? { reviewProvider } : {}),
    ...(reviewModel !== undefined ? { reviewModel } : {}),
  };
}

export function apply(ctx: Context, rawConfig?: PluginConfig): void {
  const config = resolveConfig(rawConfig);
  const store = new NovelStore(ctx, config);
  const skillStore = new SkillStore(ctx, config.dataDir);

  /**
   * `subagents` 是**软依赖**：novel_review 的语义自检要靠它，但内核型组合（只有 base）
   * 里没有那一行。所以走 `ctx.inject` 而不是在 apply 里 `ctx.get`——后者只查一次、
   * 拿不到就永远拿不到（这条坑在 connection / skills / commands / systemPrompt 上各踩过一次）。
   * 没有它时 novel_review 降级为只跑本地门槛并在报告里**明说**，不是静默通过。
   */
  let subagents: SubagentsService | undefined;
  ctx.inject(["subagents"], (subagentCtx: Context) => {
    subagents = subagentCtx.subagents;
  });

  registerTools({
    ctx,
    store,
    skillStore,
    config,
    defineTool,
    subagents: () => subagents,
  });

  // Web 面板的接口（读 + 写）；没有 connection 服务（headless/sdk 组合）时自行跳过
  registerClientApi(ctx, store, skillStore);

  ctx.inject(["skills"], (skillCtx) => {
    void registerSkills(skillCtx).catch((error: unknown) => {
      ctx.logger.warn(`dsh-novelnovel: skills unavailable (${(error as Error).message})`);
    });
  });

  ctx.inject(["commands"], (commandCtx) => {
    // 注册失败必须留痕：命令在 UI 里"不出现"和"注册失败"用户看到的是同一种现象（输入 /xxx 没反应），
    // 而 client 那边拿到的是空目录、不会报错。skills 那条同样处理。
    try {
      registerNovelCommand(commandCtx, store);
    } catch (error: unknown) {
      ctx.logger.warn(`dsh-novelnovel: /novel command unavailable (${(error as Error).message})`);
    }
  });

  ctx.inject(["systemPrompt"], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: "novelnovel:workspace",
      // 紧随首方工具说明（TOOL_* 到 2900），早于 TOOLS_SDK(5000)
      order: 4500,
      // 用 thunk 读 config：数据目录可被 profile 覆盖，提示词要跟着变
      text: () =>
        lines(
          "## Novel writing in this workspace",
          `The \`novel_*\` tools manage NovelNovel projects stored in this workspace (data directory \`${config.dataDir}/\`).`,
          "When the user asks to write, continue, revise, outline or export fiction, use them instead of editing the novel files by hand:",
          "0. Pick the entry point for a whole book: load `novel-plan` to produce the three-level outline and stop for the author's review, or `novel-quick` to skip planning and start the writing loop right away. Short pieces and works without a throughline go straight to `novel-quick`.",
          "1. `novel_project action=show` (or `action=list`) loads the project; `action=create` starts a new novel.",
          "2. `novel_context chapter=<ref>` returns the author's brief for that chapter (worldbuilding, keyword-matched lorebook entries, participating character cards, active preset, previous-chapter excerpts). Treat it as authoritative for setting, characterisation and style.",
          "3. Write the prose, then land it with `novel_chapter action=append` (`action=write` replaces a chapter).",
          "3b. Check it before keeping it: `novel_review chapter=<ref>` (pass `text=` to review a draft before it is ever written to disk). It returns pass / fail / inconclusive plus concrete issues; inconclusive is not a pass. After revising, review again — when it says STOP, hand the issues to the author instead of rewriting.",
          "4. Record new facts as they appear: `novel_lorebook action=add` for world settings, `novel_character action=import` for SillyTavern cards, `novel_preset` for prompt presets.",
          "The author may be editing the same files from the NovelNovel side panel while you work. Writes are version-checked: if one fails because the file changed under you, re-read it and redo the edit instead of forcing it through.",
          "5. Load a craft skill when the request is about *how* it is written rather than what happens: `novel-prose` (voice and de-AI), `novel-dialogue`, `novel-scene` (pacing), `novel-outline` (structure, plot holes, web-novel conventions). The brief from `novel_context` still outranks them.",
          "6. Use `novel_skill` when the user brings their own writing method, or asks to share one: it imports/exports JSON skill packs into the project's `.dsh/skills/`, which the harness loads on its own.",
          "Prose must be written in the project's language (Chinese by default) and must contain only the story text — no explanations, headings or meta commentary.",
        ),
    });
  });

  ctx.logger.info(`dsh-novelnovel: ready (dataDir=${config.dataDir})`);
}
