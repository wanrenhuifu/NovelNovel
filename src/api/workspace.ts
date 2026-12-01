/**
 * 工作区：面板的启动入口。
 *
 * 这是唯一一条**不需要工作区**的路由——它回答"现在有哪些工作区、该用哪个"。
 * 面板打开时先调它，因此不再要求"先在会话里跑一次 novel_* 工具"（旧版 403 的根因）。
 * 只列出 DSH 登记过的工作区与本进程真会话用过的目录；不接受任意路径。
 */
import type { ApiDeps, ApiRoute } from "./shared";
import { failure, json, readJsonBody, stringField } from "./shared";

export function workspaceRoutes(deps: ApiDeps): ApiRoute[] {
  return [
    {
      kind: "raw",
      path: "/api/novel.workspace",
      methods: ["GET", "POST"],
      async fetch(request, write) {
        if (!write) {
          const listing = await deps.store.listWorkspaces();
          return json({ data: listing });
        }
        const body = await readJsonBody(request);
        const action = stringField(body.action);
        if (action !== "create") {
          return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
        }
        const path = stringField(body.path)?.trim();
        if (path === undefined || path === "") {
          return failure("bad_request", "path is required", 400);
        }
        const workspace = await deps.store.createWorkspace(path);
        return json({ data: { workspace } }, 201);
      },
    },
  ];
}
