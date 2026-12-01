/**
 * 作品：列表 / 新建 / 切换 / 详情 / 改设定 / 删除。
 *
 * 详情刻意只带**摘要**（章节字数走大小缓存、词条只给名字与长度、预设只给规模），
 * 面板按 tab 再单独取全文——一本 300 章、356 条词条的书不该每次打开面板都整份序列化。
 */
import type { ProjectSummary } from "../store";
import type { ApiDeps, ApiRoute } from "./shared";
import {
  booleanField,
  failure,
  json,
  numberField,
  param,
  readJsonBody,
  stringField,
} from "./shared";

function projectSummary(entry: ProjectSummary) {
  return {
    id: entry.project.id,
    title: entry.project.title,
    chapters: entry.chapterCount,
    words: entry.words,
    targetWords: entry.project.targetWords ?? null,
    active: entry.active,
    updatedAt: entry.project.updatedAt,
  };
}

export function projectRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.projects",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        if (!write) {
          const listing = await store.listProjects(session);
          return json({
            data: {
              projects: listing.projects.map(projectSummary),
              unreadable: listing.unreadable,
              ...(listing.workspaceError === undefined
                ? {}
                : { workspaceError: listing.workspaceError }),
              workspace: await store.describeWorkspace(session.cwd),
            },
          });
        }

        const body = await readJsonBody(request);
        const action = stringField(body.action);
        if (action === "create") {
          const title = stringField(body.title)?.trim();
          if (!title) return failure("bad_request", "title is required", 400);
          const project = await store.createProject(session, {
            title,
            ...(stringField(body.synopsis) === undefined
              ? {}
              : { synopsis: stringField(body.synopsis) }),
            ...(stringField(body.worldbuilding) === undefined
              ? {}
              : { worldbuilding: stringField(body.worldbuilding) }),
            ...(stringField(body.authorNote) === undefined
              ? {}
              : { authorNote: stringField(body.authorNote) }),
            ...(stringField(body.outline) === undefined
              ? {}
              : { outline: stringField(body.outline) }),
            ...(numberField(body.targetWords) === undefined
              ? {}
              : { targetWords: numberField(body.targetWords) }),
          });
          const listing = await store.listProjects(session);
          const summary = listing.projects.find((item) => item.project.id === project.id);
          return json(
            {
              data: {
                project: summary === undefined ? null : projectSummary(summary),
                projectId: project.id,
              },
            },
            201,
          );
        }

        if (action === "use") {
          const ref = stringField(body.project);
          const projectId = await store.resolveProjectId(session, ref);
          await store.setActiveProject(session, projectId);
          return json({ data: { projectId } });
        }

        if (action === "delete") {
          const projectId = await store.resolveProjectId(session, stringField(body.project));
          await store.deleteProject(session, projectId, booleanField(body.confirm));
          return json({ data: { projectId, deleted: true } });
        }

        return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
      },
    },

    {
      kind: "session",
      path: "/api/novel.revision",
      methods: ["GET"],
      async fetch(request, session) {
        const projectId = await store.resolveProjectId(session, param(request, "project"));
        return json({
          data: { projectId, revision: await store.projectRevision(session, projectId) },
        });
      },
    },

    {
      kind: "session",
      path: "/api/novel.project",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        if (write) {
          const body = await readJsonBody(request);
          const action = stringField(body.action);
          const projectId = await store.resolveProjectId(session, stringField(body.project));

          if (action === "delete") {
            await store.deleteProject(session, projectId, booleanField(body.confirm));
            return json({ data: { projectId, deleted: true } });
          }
          if (action === "use") {
            await store.setActiveProject(session, projectId);
            return json({ data: { projectId } });
          }
          if (action === "set-target-words") {
            const raw = body.targetWords;
            if (raw !== null && typeof raw !== "number") {
              return failure("bad_request", "targetWords must be a number or null", 400);
            }
            const project = await store.updateProject(session, projectId, {
              targetWords: raw === null ? null : (raw as number),
            });
            return json({ data: { projectId, targetWords: project.targetWords ?? null } });
          }
          if (action === "update") {
            const patch = body.patch;
            if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
              return failure("bad_request", "patch must be an object", 400);
            }
            const raw = patch as Record<string, unknown>;
            if (
              raw.targetWords !== undefined &&
              raw.targetWords !== null &&
              typeof raw.targetWords !== "number"
            ) {
              return failure("bad_request", "targetWords must be a number or null", 400);
            }
            const project = await store.updateProject(session, projectId, {
              ...(stringField(raw.title) === undefined ? {} : { title: stringField(raw.title) }),
              ...(stringField(raw.synopsis) === undefined
                ? {}
                : { synopsis: stringField(raw.synopsis) }),
              ...(stringField(raw.worldbuilding) === undefined
                ? {}
                : { worldbuilding: stringField(raw.worldbuilding) }),
              ...(stringField(raw.authorNote) === undefined
                ? {}
                : { authorNote: stringField(raw.authorNote) }),
              ...(stringField(raw.outline) === undefined
                ? {}
                : { outline: stringField(raw.outline) }),
              ...(raw.targetWords === undefined
                ? {}
                : {
                    targetWords:
                      raw.targetWords === null ? null : numberField(raw.targetWords) ?? null,
                  }),
            });
            return json({ data: { project } });
          }
          return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
        }

        const projectId = await store.resolveProjectId(session, param(request, "project"));
        const [project, chapters, characters, lorebook, presets, sources, progress, state] =
          await Promise.all([
            store.readProject(session, projectId),
            store.listChapterSummaries(session, projectId),
            store.listCharactersDiagnosed(session, projectId),
            store.readLorebookDiagnosed(session, projectId),
            store.readPresetsDiagnosed(session, projectId),
            store.listSources(session, projectId),
            store.chapterProgress(session, projectId),
            store.readState(session, projectId),
          ]);

        return json({
          data: {
            project,
            chapters: chapters.map(({ meta, words, hasBody }) => ({
              id: meta.id,
              title: meta.title,
              tags: meta.tags,
              goal: meta.goal ?? "",
              summary: meta.summary ?? "",
              words,
              hasBody,
              updatedAt: meta.updatedAt,
              review:
                meta.review === undefined
                  ? null
                  : { verdict: meta.review.verdict, attempts: meta.review.attempts },
            })),
            characters: characters.characters.map((character) => ({
              id: character.id,
              name: character.name,
              active: character.active,
              specVersion: character.specVersion,
              hasAvatar: character.avatar !== null,
              description: character.description,
            })),
            charactersBroken: characters.broken,
            orphanAvatars: characters.orphanAvatars,
            lorebook: lorebook.entries.map((entry) => ({
              id: entry.id,
              name: entry.name,
              keys: entry.keys,
              enabled: entry.enabled,
              constant: entry.constant === true,
              channel: entry.channel ?? null,
              chars: entry.content.length,
              ...(entry.source === undefined ? {} : { source: entry.source }),
            })),
            ...(lorebook.error === undefined ? {} : { lorebookError: lorebook.error }),
            presets: {
              activeId: presets.file.activePresetId,
              items: presets.file.presets.map((preset) => ({
                id: preset.id,
                name: preset.name,
                kind: preset.kind,
                active: preset.id === presets.file.activePresetId,
                systemChars: preset.systemPrompt.length,
                storyChars: preset.storyString.length,
              })),
              ...(presets.error === undefined ? {} : { error: presets.error }),
            },
            sources,
            progress: {
              total: progress.total,
              written: progress.written,
              next:
                progress.pending[0] === undefined
                  ? null
                  : {
                      id: progress.pending[0].id,
                      title: progress.pending[0].title,
                      goal: progress.pending[0].goal ?? "",
                    },
            },
            state: {
              keys: Object.keys(state.tree).length,
              updatedAt: state.updatedAt,
            },
            workspace: await store.describeWorkspace(session.cwd),
          },
        });
      },
    },
  ];
}
