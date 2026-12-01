/**
 * 写作预设：列表 / 详情 / 导入（文件上传） / 手写 / 编辑 / 激活 / 停用 / 删除。
 *
 * 预设的 `systemPrompt` 与 `storyString` 可以很长，所以列表只给规模、详情按需取——
 * 面板的预设 tab 不该为了显示几个名字把几十 KB 的模板全传一遍。
 */
import type { ApiDeps, ApiRoute } from "./shared";
import { failure, json, param, readJsonBody, readUpload, rethrowAsBadRequest, stringField } from "./shared";

export function presetRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.preset",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        const rawUpload = param(request, "upload") === "1";
        const body = write && !rawUpload ? await readJsonBody(request) : {};
        const projectId = await store.resolveProjectId(
          session,
          write ? stringField(body.project) : param(request, "project"),
        );

        if (!write) {
          const ref = param(request, "preset");
          if (ref !== undefined) {
            const preset = await store.resolvePreset(session, projectId, ref);
            return json({ data: { preset } });
          }
          const diagnosed = await store.readPresetsDiagnosed(session, projectId);
          return json({
            data: {
              activeId: diagnosed.file.activePresetId,
              presets: diagnosed.file.presets.map((preset) => ({
                id: preset.id,
                name: preset.name,
                kind: preset.kind,
                active: preset.id === diagnosed.file.activePresetId,
                systemChars: preset.systemPrompt.length,
                storyChars: preset.storyString.length,
                createdAt: preset.createdAt,
              })),
              ...(diagnosed.error === undefined ? {} : { error: diagnosed.error }),
            },
          });
        }

        if (rawUpload) {
          const bytes = await readUpload(request);
          const text = new TextDecoder().decode(bytes);
          let result;
          try {
            result = await store.importPreset(session, projectId, text);
          } catch (error) {
            rethrowAsBadRequest(error);
          }
          return json({ data: result }, 201);
        }

        const action = stringField(body.action);

        if (action === "add") {
          const name = stringField(body.name)?.trim();
          if (!name) return failure("bad_request", "name is required", 400);
          const result = await store.addPreset(session, projectId, {
            name,
            systemPrompt: stringField(body.systemPrompt) ?? "",
            storyString: stringField(body.storyString) ?? "",
          });
          return json({ data: result }, 201);
        }

        if (action === "deactivate") {
          await store.activatePreset(session, projectId, null);
          return json({ data: { activeId: null } });
        }

        const ref = stringField(body.preset);
        if (ref === undefined || ref.trim() === "") {
          return failure("bad_request", "preset is required", 400);
        }
        const preset = await store.resolvePreset(session, projectId, ref);

        if (action === "activate") {
          const file = await store.activatePreset(session, projectId, preset.id);
          return json({ data: { activeId: file.activePresetId } });
        }

        if (action === "update") {
          const patch = {
            ...(stringField(body.name) === undefined ? {} : { name: stringField(body.name) }),
            ...(stringField(body.systemPrompt) === undefined
              ? {}
              : { systemPrompt: stringField(body.systemPrompt) }),
            ...(stringField(body.storyString) === undefined
              ? {}
              : { storyString: stringField(body.storyString) }),
          };
          if (Object.keys(patch).length === 0) {
            return failure("bad_request", "nothing to update: pass name / systemPrompt / storyString", 400);
          }
          const updated = await store.updatePreset(session, projectId, preset.id, patch);
          return json({ data: { preset: updated } });
        }

        if (action === "remove") {
          if (body.confirm !== true) {
            return failure(
              "needs_confirm",
              "removing a preset rewrites presets.json; pass confirm=true after asking the user",
              400,
            );
          }
          const removed = await store.removePreset(session, projectId, preset.id);
          return json({ data: { presetId: removed.id, name: removed.name } });
        }

        return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
      },
    },
  ];
}
