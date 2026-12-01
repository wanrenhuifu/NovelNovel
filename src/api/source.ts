/**
 * 资料源：列出 / 详情（通道与条目） / 上传导入 / 启停。
 *
 * 导入走**字节**入口（`importSourceBytes`），与角色卡上传同一套理由：不为一次上传落中间文件。
 * 条目详情按需取——一张现代社区卡拆完是几百条、几十万字，不能跟着项目详情一起下发。
 */
import type { FsSession } from "../fsx";
import type { ApiDeps, ApiRoute } from "./shared";
import {
  booleanField,
  failure,
  json,
  param,
  readJsonBody,
  readUpload,
  rethrowAsBadRequest,
  stringField,
  uploadFilename,
} from "./shared";
import type { SourceRecord } from "../types";

async function resolveSource(
  deps: ApiDeps,
  session: FsSession,
  projectId: string,
  ref: string,
): Promise<SourceRecord> {
  const records = await deps.store.listSources(session, projectId);
  const wanted = ref.trim();
  const exact = records.find((record) => record.id === wanted || record.name === wanted);
  if (exact !== undefined) return exact;
  const partial = records.filter(
    (record) => record.id.startsWith(wanted) || record.name.includes(wanted),
  );
  if (partial.length === 1) return partial[0];
  if (records.length === 0) throw new Error("this project has no sources yet — import one first");
  throw new Error(
    partial.length > 1
      ? `source "${ref}" is ambiguous: ${partial.map((record) => record.name).join(", ")}`
      : `source "${ref}" not found. Available: ${records.map((record) => record.name).join(", ")}`,
  );
}

export function sourceRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.source",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        const rawUpload = param(request, "upload") === "1";
        const body = write && !rawUpload ? await readJsonBody(request) : {};
        const projectId = await store.resolveProjectId(
          session,
          write ? stringField(body.project) : param(request, "project"),
        );

        if (!write) {
          const ref = param(request, "source");
          if (ref === undefined) {
            return json({ data: { sources: await store.listSources(session, projectId) } });
          }
          const record = await resolveSource(deps, session, projectId, ref);
          const stored = await store.readSource(session, projectId, record.id);
          if (stored === undefined) {
            return failure("not_found", `source "${ref}" is listed but its payload file is missing`, 404);
          }
          return json({ data: stored });
        }

        if (rawUpload) {
          const bytes = await readUpload(request);
          let result;
          try {
            result = await store.importSourceBytes(
              session,
              projectId,
              bytes,
              uploadFilename(request, "source"),
            );
          } catch (error) {
            rethrowAsBadRequest(error);
          }
          return json(
            {
              data: {
                record: result.record,
                report: result.report,
                merged: result.merged,
              },
            },
            201,
          );
        }

        const action = stringField(body.action);
        const ref = stringField(body.source);
        if (ref === undefined || ref.trim() === "") {
          return failure("bad_request", "source is required", 400);
        }
        const record = await resolveSource(deps, session, projectId, ref);

        if (action === "enable" || action === "disable") {
          const enabled = action === "enable";
          const updated = await store.setSourceEnabled(session, projectId, record.id, enabled);
          return json({ data: { source: updated } });
        }

        if (action === "set-enabled") {
          const enabled = booleanField(body.enabled);
          if (enabled === undefined) return failure("bad_request", "enabled must be a boolean", 400);
          const updated = await store.setSourceEnabled(session, projectId, record.id, enabled);
          return json({ data: { source: updated } });
        }

        return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
      },
    },
  ];
}
