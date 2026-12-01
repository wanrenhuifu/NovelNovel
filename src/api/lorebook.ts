/** 世界观词条：面板的完整 CRUD（增 / 改 / 启停 / 删除，含 constant / position / channel）。 */
import type { LoreEntry } from "../domain/types";
import type { ApiDeps, ApiRoute } from "./shared";
import { booleanField, failure, json, param, readJsonBody, stringField } from "./shared";

const CHANNELS = new Set(["lore", "style", "gameplay", "state", "cast", "material"]);

function channelField(value: unknown): LoreEntry["channel"] | null | undefined {
  if (value === null) return null;
  if (typeof value === "string" && CHANNELS.has(value)) return value as LoreEntry["channel"];
  return undefined;
}

function positionField(value: unknown): LoreEntry["position"] | null | undefined {
  if (value === null) return null;
  if (value === "before_char" || value === "after_char") return value;
  return undefined;
}

export function lorebookRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.lorebook",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        const body = write ? await readJsonBody(request) : {};
        const projectId = await store.resolveProjectId(
          session,
          write ? stringField(body.project) : param(request, "project"),
        );

        if (!write) {
          const diagnosed = await store.readLorebookDiagnosed(session, projectId);
          return json({
            data: {
              entries: diagnosed.entries,
              ...(diagnosed.error === undefined ? {} : { error: diagnosed.error }),
            },
          });
        }

        const action = stringField(body.action);

        if (action === "add") {
          const name = stringField(body.name)?.trim();
          const content = stringField(body.content)?.trim();
          if (!name) return failure("bad_request", "name is required", 400);
          if (!content) return failure("bad_request", "content is required", 400);
          const constant = booleanField(body.constant);
          const position = positionField(body.position);
          const channel = channelField(body.channel);
          const result = await store.addLoreEntries(session, projectId, [
            {
              name,
              keys: stringField(body.keys) ?? "",
              content,
              enabled: booleanField(body.enabled) ?? true,
              ...(constant === undefined ? {} : { constant }),
              ...(position === undefined || position === null ? {} : { position }),
              ...(channel === undefined || channel === null ? {} : { channel }),
            },
          ]);
          return json({ data: result }, 201);
        }

        const ref = stringField(body.entry);
        if (ref === undefined || ref.trim() === "") {
          return failure("bad_request", "entry is required", 400);
        }

        if (action === "remove") {
          if (body.confirm !== true) {
            return failure(
              "needs_confirm",
              "removing a lorebook entry rewrites lorebook.json; pass confirm=true after asking the user",
              400,
            );
          }
          const removed = await store.removeLoreEntry(session, projectId, ref);
          return json({ data: { entryId: removed.id, name: removed.name } });
        }

        if (action === "toggle") {
          const updated = await store.updateLoreEntry(session, projectId, ref, { toggle: true });
          return json({ data: { entryId: updated.id, enabled: updated.enabled } });
        }

        if (action === "update") {
          const constant = booleanField(body.constant);
          const position = positionField(body.position);
          const channel = channelField(body.channel);
          const patch = {
            ...(stringField(body.name) === undefined ? {} : { name: stringField(body.name) }),
            ...(stringField(body.keys) === undefined ? {} : { keys: stringField(body.keys) }),
            ...(stringField(body.content) === undefined
              ? {}
              : { content: stringField(body.content) }),
            ...(booleanField(body.enabled) === undefined
              ? {}
              : { enabled: booleanField(body.enabled) }),
            ...(constant === undefined ? {} : { constant }),
            ...(position === undefined ? {} : { position }),
            ...(channel === undefined ? {} : { channel }),
          };
          if (Object.keys(patch).length === 0) {
            return failure(
              "bad_request",
              "nothing to update: pass name / keys / content / enabled / constant / position / channel",
              400,
            );
          }
          const updated = await store.updateLoreEntry(session, projectId, ref, patch);
          return json({ data: { entry: updated } });
        }

        return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
      },
    },
  ];
}
