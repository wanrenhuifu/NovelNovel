/**
 * 状态层（变量树）：查看 / 用资料源初始化 / 整体替换 / 应用 JSON Patch / 日志 / 清空。
 *
 * 面板是"人"的入口：`set` 直接替换整棵树（JSON 编辑器），`apply` 走与模型相同的 patch 语义；
 * 两者都会写 `state-log.jsonl`（日志写失败不阻断状态更新，与工具侧一致）。
 */
import type { FsSession } from "../fsx";
import type { StateTree } from "../domain/stateUpdate";
import type { ApiDeps, ApiRoute } from "./shared";
import { failure, json, numberField, param, readJsonBody, stringField } from "./shared";

async function resolveSourceId(
  deps: ApiDeps,
  session: FsSession,
  projectId: string,
  ref: string,
): Promise<string> {
  const records = await deps.store.listSources(session, projectId);
  const wanted = ref.trim();
  const exact = records.find((record) => record.id === wanted || record.name === wanted);
  if (exact !== undefined) return exact.id;
  const partial = records.filter(
    (record) => record.id.startsWith(wanted) || record.name.includes(wanted),
  );
  if (partial.length === 1) return partial[0].id;
  throw new Error(
    partial.length > 1
      ? `source "${ref}" is ambiguous: ${partial.map((record) => record.name).join(", ")}`
      : `source "${ref}" not found`,
  );
}

export function stateRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.state",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        const body = write ? await readJsonBody(request) : {};
        const projectId = await store.resolveProjectId(
          session,
          write ? stringField(body.project) : param(request, "project"),
        );

        if (!write) {
          const [state, rendered, log] = await Promise.all([
            store.readState(session, projectId),
            store.stateForPrompt(session, projectId),
            store.readStateLog(session, projectId, 20),
          ]);
          return json({
            data: {
              tree: state.tree,
              rendered,
              updatedAt: state.updatedAt,
              log,
            },
          });
        }

        const action = stringField(body.action);

        if (action === "set") {
          const tree = body.tree;
          if (typeof tree !== "object" || tree === null || Array.isArray(tree)) {
            return failure("bad_request", "tree must be a JSON object", 400);
          }
          await store.saveState(session, projectId, tree as StateTree);
          return json({ data: { keys: Object.keys(tree).length } });
        }

        if (action === "init") {
          const source = stringField(body.source);
          if (source === undefined || source.trim() === "") {
            return failure("bad_request", "source is required", 400);
          }
          const sourceId = await resolveSourceId(deps, session, projectId, source);
          const seeded = await store.initStateFromSource(session, projectId, sourceId);
          return json({ data: seeded });
        }

        if (action === "apply") {
          const patch = stringField(body.patch);
          if (patch === undefined || patch.trim() === "") {
            return failure("bad_request", "patch is required (a JSON array of operations)", 400);
          }
          const result = await store.applyStateUpdate(
            session,
            projectId,
            [`<JSONPatch>${patch}</JSONPatch>`],
            null,
          );
          return json({
            data: {
              applied: result.applied,
              rejected: result.rejected,
              errors: result.errors,
              tree: result.tree,
            },
          });
        }

        if (action === "clear") {
          if (body.confirm !== true) {
            return failure(
              "needs_confirm",
              "clearing the state tree requires confirm=true; ask the user first",
              400,
            );
          }
          await store.saveState(session, projectId, {});
          return json({ data: { keys: 0 } });
        }

        if (action === "log") {
          const limit = Math.min(100, Math.max(1, Math.trunc(numberField(body.limit) ?? 20)));
          return json({ data: { entries: await store.readStateLog(session, projectId, limit) } });
        }

        return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
      },
    },
  ];
}
