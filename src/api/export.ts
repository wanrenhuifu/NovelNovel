/**
 * 导出：整书 Markdown / TXT / 全量备份 JSON。
 *
 * GET 直接回文本（面板用 Blob 下载，不落中间文件）；POST 把文件写进 `exports/`
 * （与 `novel_export` 工具同一套：不覆盖已有文件）。两种形态共用 store 里的拼装函数。
 */
import type { ApiDeps, ApiRoute } from "./shared";
import { failure, json, param, readJsonBody, stringField } from "./shared";

function downloadResponse(text: string, mediaType: string, filename: string): Response {
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": `${mediaType}; charset=utf-8`,
      "cache-control": "no-store",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    },
  });
}

export function exportRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.export",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        const body = write ? await readJsonBody(request) : {};
        const projectId = await store.resolveProjectId(
          session,
          write ? stringField(body.project) : param(request, "project"),
        );

        if (!write) {
          const format = param(request, "format") ?? "md";
          const project = await store.readProject(session, projectId);
          if (format === "md" || format === "txt") {
            const built = await store.documentText(session, projectId, format);
            return downloadResponse(
              built.text,
              format === "md" ? "text/markdown" : "text/plain",
              `${project.title}.${format}`,
            );
          }
          if (format === "backup") {
            const text = await store.backupJson(session, projectId);
            return downloadResponse(text, "application/json", `backup-${project.id}.json`);
          }
          return failure("bad_request", 'format must be "md", "txt" or "backup"', 400);
        }

        const action = stringField(body.action);
        const format = stringField(body.format) ?? "md";
        if (action !== "export" && action !== undefined) {
          return failure("unknown_action", `unsupported action "${action}"`, 400);
        }
        if (format === "md" || format === "txt") {
          const result = await store.exportDocument(session, projectId, format);
          return json({ data: result }, 201);
        }
        if (format === "backup") {
          const result = await store.exportBackup(session, projectId);
          return json({ data: result }, 201);
        }
        return failure("bad_request", 'format must be "md", "txt" or "backup"', 400);
      },
    },
  ];
}
