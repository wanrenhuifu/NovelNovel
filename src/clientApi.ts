/**
 * 宿主侧给 Web 面板的接口（读 + 写）。
 *
 * 契约（来自 `ctx.connection.fetch` 的实际行为）：
 * - path 必须落在 `/api/<段>`，**精确匹配**，没有通配；段内允许 `.` `-` `_` `$`。
 * - 鉴权由 connection 的 fence 负责（loopback host + 会话 cookie）；这里不做鉴权，
 *   也**不要**读 Authorization——那套机制不接受它。
 * - 返回必须是 WHATWG `Response`，前端只认 JSON（二进制分支除外）。
 * - HTTP 请求**没有会话上下文**，工作目录由 `NovelStore.bindWorkspace` 判定：
 *   只认 DSH 的工作区登记表、本进程真会话用过的目录与活会话目录。
 *
 * 旧版必须先在本会话里跑一次 `novel_*` 工具才能打开面板（白名单只记工具用过的目录）；
 * 现在 `/api/novel.workspace` 不需要工作区，面板先问它，再按选中的工作区取数。
 *
 * 三条写路由口径（只在写这条路上成立，读没有）：
 * 1. **同源校验**（`crossOrigin`）：fence 保证"能连上的是本机带 cookie 的页面"，
 *    写操作还要挡住"别的站点借浏览器发过来的请求"。
 * 2. **写入用带 actor 的会话**（`bindWorkspace(..., true)`）：与工具写入走同一条
 *    「先读后写」记账路径，模型之后可以直接写、不需要先读一遍。
 * 3. **正文保存要内容相等**（`writeChapterBodyIfUnchanged`）：面板把读到的那份文本回传，
 *    对不上就 409——与工具侧同一个 CAS 语义，绝不静默覆盖。
 *
 * 注册时机：**必须走 `ctx.inject(["connection"], …)`**，不能在 apply 里直接 `ctx.get`。
 * 插件行在 loader 里比 Web 那几行早，`ctx.get` 只查一次、拿不到就没了——结果是路由永远不注册、
 * 面板每次取数都 404，而宿主工具一切正常（这条坑在 skills / commands / systemPrompt 上各踩过一次）。
 */
import type { ConnectionService, Context } from "./contract";
import type { NovelStore } from "./store";
import type { SkillStore } from "./skillStore";
import { mount, type ApiDeps } from "./api/shared";
import { workspaceRoutes } from "./api/workspace";
import { projectRoutes } from "./api/project";
import { chapterRoutes } from "./api/chapter";
import { characterRoutes } from "./api/character";
import { lorebookRoutes } from "./api/lorebook";
import { presetRoutes } from "./api/preset";
import { sourceRoutes } from "./api/source";
import { stateRoutes } from "./api/state";
import { skillRoutes } from "./api/skill";
import { exportRoutes } from "./api/export";

export function registerClientApi(
  ctx: Context,
  store: NovelStore,
  skillStore: SkillStore,
): void {
  ctx.inject(["connection"], (connCtx) => {
    const connection = connCtx.get<ConnectionService>("connection");
    if (connection === undefined) {
      // inject 已保证服务在，这里只是让类型收窄；真出现说明 harness 语义变了
      connCtx.logger.warn("novelnovel: connection injected but unavailable — Web 面板接口未注册");
      return;
    }
    const deps: ApiDeps = { ctx: connCtx, store, skillStore };
    // 每个 path 只注册一次（精确匹配的键，第二次会覆盖第一次）
    mount(connection, deps, [
      ...workspaceRoutes(deps),
      ...projectRoutes(deps),
      ...chapterRoutes(deps),
      ...characterRoutes(deps),
      ...lorebookRoutes(deps),
      ...presetRoutes(deps),
      ...sourceRoutes(deps),
      ...stateRoutes(deps),
      ...skillRoutes(deps),
      ...exportRoutes(deps),
    ]);
    connCtx.logger.debug(
      "novelnovel: Web 面板接口已注册（workspace/projects/project/chapter/character/lorebook/preset/source/state/skill/export）",
    );
  });
}
