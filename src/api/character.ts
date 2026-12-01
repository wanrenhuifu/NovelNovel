/**
 * 角色卡：列表 / 详情 / 上传导入 / 参与开关 / 字段编辑 / 头像 / 再导出 PNG / 删除。
 *
 * 导入与再导出都复用 store 的字节路径（`importCharacterBytes` / `characterPngBytes`），
 * 面板不落中间文件；头像与导出的 PNG 由 GET 分支以二进制返回。
 */
import type { ApiDeps, ApiRoute } from "./shared";
import {
  binary,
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

export function characterRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.character",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        const projectId = await store.resolveProjectId(session, param(request, "project"));

        if (!write) {
          const avatarRef = param(request, "avatar");
          if (avatarRef !== undefined) {
            const avatar = await store.readAvatar(session, projectId, avatarRef);
            if (avatar === null) return failure("not_found", "this character has no avatar", 404);
            return binary(avatar.bytes, avatar.mediaType);
          }
          const cardRef = param(request, "card");
          if (cardRef !== undefined) {
            const card = await store.characterPngBytes(session, projectId, cardRef);
            return binary(card.bytes, "image/png", card.name);
          }
          const detailRef = param(request, "detail");
          if (detailRef !== undefined) {
            const character = await store.readCharacter(session, projectId, detailRef);
            return json({ data: { character } });
          }
          const characters = await store.listCharacters(session, projectId);
          return json({
            data: {
              characters: characters.map((character) => ({
                id: character.id,
                name: character.name,
                active: character.active,
                specVersion: character.specVersion,
                hasAvatar: character.avatar !== null,
                description: character.description,
              })),
            },
          });
        }

        const contentType = request.headers.get("content-type") ?? "";

        if (contentType.includes("application/json")) {
          const body = await readJsonBody(request);
          const action = stringField(body.action);
          const ref = stringField(body.character);
          if (ref === undefined || ref.trim() === "") {
            return failure("bad_request", "character is required", 400);
          }
          const character = await store.resolveCharacter(session, projectId, ref);

          if (action === "set-active") {
            if (typeof body.active !== "boolean") {
              return failure("bad_request", "active must be a boolean", 400);
            }
            const updated = await store.updateCharacter(session, projectId, character.id, {
              active: body.active,
            });
            return json({ data: { characterId: updated.id, active: updated.active } });
          }

          if (action === "update") {
            const patch = body.patch;
            if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
              return failure("bad_request", "patch must be an object", 400);
            }
            const raw = patch as Record<string, unknown>;
            const updated = await store.updateCharacter(session, projectId, character.id, {
              ...(stringField(raw.name) === undefined ? {} : { name: stringField(raw.name) }),
              ...(stringField(raw.description) === undefined
                ? {}
                : { description: stringField(raw.description) }),
              ...(stringField(raw.personality) === undefined
                ? {}
                : { personality: stringField(raw.personality) }),
              ...(stringField(raw.scenario) === undefined
                ? {}
                : { scenario: stringField(raw.scenario) }),
              ...(stringField(raw.firstMes) === undefined
                ? {}
                : { firstMes: stringField(raw.firstMes) }),
              ...(stringField(raw.mesExample) === undefined
                ? {}
                : { mesExample: stringField(raw.mesExample) }),
              ...(stringField(raw.creatorNotes) === undefined
                ? {}
                : { creatorNotes: stringField(raw.creatorNotes) }),
              ...(stringField(raw.creator) === undefined
                ? {}
                : { creator: stringField(raw.creator) }),
              ...(booleanField(raw.active) === undefined
                ? {}
                : { active: booleanField(raw.active) }),
            });
            return json({ data: { character: updated } });
          }

          if (action === "delete") {
            await store.deleteCharacter(session, projectId, character.id, body.confirm === true);
            return json({ data: { characterId: character.id, deleted: true } });
          }

          return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
        }

        // 上传分支：请求体就是文件字节（前端用 fetch(…, { body: file })）
        const bytes = await readUpload(request);
        let result;
        try {
          result = await store.importCharacterBytes(
            session,
            projectId,
            bytes,
            uploadFilename(request, "card"),
          );
        } catch (error) {
          rethrowAsBadRequest(error);
        }
        return json(
          {
            data: {
              character: {
                id: result.character.id,
                name: result.character.name,
                active: result.character.active,
                specVersion: result.character.specVersion,
                hasAvatar: result.character.avatar !== null,
              },
              mergedLoreEntries: result.mergedLoreEntries,
              skippedLoreEntries: result.skippedLoreEntries,
              ...(result.avatarNote === undefined ? {} : { avatarNote: result.avatarNote }),
            },
          },
          201,
        );
      },
    },
  ];
}
