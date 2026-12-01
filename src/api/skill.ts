/**
 * 项目级写作方法技能（项目根 `.dsh/skills/`）：列出 / 导入包（上传） / 导出包 / 删除。
 *
 * 插件仍然只负责摆文件——加载由 harness 自己的 skill provider 完成（rank 100，覆盖同名内置技能）。
 * 导出返回包 JSON 让面板直接下载，不落中间文件；删除仍要求 confirm。
 */
import type { ApiDeps, ApiRoute } from "./shared";
import { booleanField, failure, json, param, readJsonBody, readUpload, rethrowAsBadRequest, stringField } from "./shared";

export function skillRoutes(deps: ApiDeps): ApiRoute[] {
  const { skillStore } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.skill",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        if (!write) {
          const listed = await skillStore.listDiagnosed(session);
          return json({ data: listed });
        }

        if (param(request, "upload") === "1") {
          const bytes = await readUpload(request);
          const text = new TextDecoder().decode(bytes);
          let result;
          try {
            result = await skillStore.importPackText(session, text, false);
          } catch (error) {
            rethrowAsBadRequest(error);
          }
          return json({ data: result }, 201);
        }

        const body = await readJsonBody(request);
        const action = stringField(body.action);
        const name = stringField(body.name)?.trim();
        if (name === undefined || name === "") {
          return failure("bad_request", "name is required", 400);
        }

        if (action === "export") {
          const pack = await skillStore.packFor(session, name);
          return json({ data: { pack, filename: `${name}.json` } });
        }

        if (action === "remove") {
          if (!booleanField(body.confirm)) {
            return failure(
              "needs_confirm",
              "removing a skill deletes its files under .dsh/skills; pass confirm=true after asking the user",
              400,
            );
          }
          const removed = await skillStore.remove(session, name, true);
          return json({ data: { name: removed.name, path: removed.path } });
        }

        return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
      },
    },
  ];
}
