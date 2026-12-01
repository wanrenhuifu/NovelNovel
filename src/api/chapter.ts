/**
 * 章节：列表/读取（正文, 搜索）/新建/追加/覆写/改名/标签/目标与摘要/排序/删除。
 *
 * 面板的正文保存**必须带 `expectedContent`**（打开时读到的那份）：宿主先比对内容再用同一次读的
 * 版本做 CAS，冲突回 409，磁盘不动。这条语义与工具侧一致，别在面板分支里放宽。
 */
import type { ApiDeps, ApiRoute } from "./shared";
import { failure, json, numberField, param, readJsonBody, stringField } from "./shared";

export function chapterRoutes(deps: ApiDeps): ApiRoute[] {
  const { store } = deps;

  return [
    {
      kind: "session",
      path: "/api/novel.chapter",
      methods: ["GET", "POST"],
      async fetch(request, session, write) {
        const body = write ? await readJsonBody(request) : {};
        const projectId = await store.resolveProjectId(
          session,
          write ? stringField(body.project) : param(request, "project"),
        );

        if (write) {
          const action = stringField(body.action);

          if (action === "create") {
            const title = stringField(body.title)?.trim();
            if (!title) return failure("bad_request", "title is required", 400);
            const goal = stringField(body.goal);
            const position = numberField(body.position);
            const chapter = await store.createChapter(session, projectId, {
              title,
              ...(goal === undefined ? {} : { goal }),
              ...(position === undefined ? {} : { position }),
            });
            return json(
              { data: { chapter: { id: chapter.id, title: chapter.title, words: chapter.words } } },
              201,
            );
          }

          const ref = stringField(body.chapter);
          if (ref === undefined || ref.trim() === "") {
            return failure("bad_request", "chapter is required", 400);
          }
          const meta = await store.resolveChapterId(session, projectId, ref);

          if (action === "append") {
            const text = stringField(body.content) ?? stringField(body.text);
            if (text === undefined || text.trim() === "") {
              return failure("bad_request", "content is required", 400);
            }
            const chapter = await store.appendChapterBody(session, projectId, meta.id, text);
            return json({
              data: { chapterId: chapter.id, words: chapter.words, title: chapter.title },
            });
          }

          if (action === "write") {
            const content = stringField(body.content);
            const expected = stringField(body.expectedContent);
            if (content === undefined) return failure("bad_request", "content is required", 400);
            if (expected === undefined) {
              return failure(
                "bad_request",
                "expectedContent is required: send the text you loaded, so a save that races the model fails instead of overwriting it",
                400,
              );
            }
            const chapter = await store.writeChapterBodyIfUnchanged(
              session,
              projectId,
              meta.id,
              content,
              expected,
            );
            return json({ data: { chapterId: chapter.id, words: chapter.words } });
          }

          if (action === "rename") {
            const title = stringField(body.title)?.trim();
            if (!title) return failure("bad_request", "title is required", 400);
            const updated = await store.updateChapterMeta(session, projectId, meta.id, { title });
            return json({ data: { chapterId: updated.id, title: updated.title } });
          }

          if (action === "meta") {
            const goal = stringField(body.goal);
            const summary = stringField(body.summary);
            const tags = Array.isArray(body.tags)
              ? body.tags.filter((tag): tag is string => typeof tag === "string")
              : undefined;
            if (goal === undefined && summary === undefined && tags === undefined) {
              return failure("bad_request", "pass goal, summary and/or tags", 400);
            }
            const updated = await store.updateChapterMeta(session, projectId, meta.id, {
              ...(goal === undefined ? {} : { goal }),
              ...(summary === undefined ? {} : { summary }),
              ...(tags === undefined ? {} : { tags }),
            });
            return json({
              data: {
                chapterId: updated.id,
                goal: updated.goal ?? "",
                summary: updated.summary ?? "",
                tags: updated.tags,
              },
            });
          }

          if (action === "tag") {
            const tags = Array.isArray(body.tags)
              ? body.tags.filter((tag): tag is string => typeof tag === "string")
              : undefined;
            const addTags = Array.isArray(body.addTags)
              ? body.addTags.filter((tag): tag is string => typeof tag === "string")
              : undefined;
            const removeTags = Array.isArray(body.removeTags)
              ? body.removeTags.filter((tag): tag is string => typeof tag === "string")
              : undefined;
            if (tags === undefined && addTags === undefined && removeTags === undefined) {
              return failure("bad_request", "pass tags, addTags or removeTags", 400);
            }
            const updated = await store.updateChapterMeta(session, projectId, meta.id, {
              ...(tags === undefined ? {} : { tags }),
              ...(addTags === undefined ? {} : { addTags }),
              ...(removeTags === undefined ? {} : { removeTags }),
            });
            return json({ data: { chapterId: updated.id, tags: updated.tags } });
          }

          if (action === "delete") {
            // 确认闸在 store 里（与工具侧同一个口径）；这里只是把 body.confirm 传下去
            await store.deleteChapter(session, projectId, meta.id, body.confirm === true);
            return json({ data: { chapterId: meta.id, deleted: true } });
          }

          if (action === "move") {
            const direction = stringField(body.direction);
            if (direction !== "up" && direction !== "down") {
              return failure("bad_request", 'direction must be "up" or "down"', 400);
            }
            const metas = await store.listChapterMetas(session, projectId);
            const at = metas.findIndex((item) => item.id === meta.id);
            const neighbour = at < 0 ? undefined : metas[direction === "up" ? at - 1 : at + 1];
            if (neighbour === undefined) {
              return failure("at_edge", "that chapter is already at the edge of the book", 409);
            }
            await store.moveChapter(
              session,
              projectId,
              meta.id,
              neighbour.id,
              direction === "up" ? "before" : "after",
            );
            return json({ data: { chapterId: meta.id, moved: direction } });
          }

          if (action === "reorder") {
            // 拖拽落点：把 chapter 放到 target 的 before/after。
            // 语义与 tool 侧的 computeReorder 同一套（targetId + position）。
            const target = stringField(body.target) ?? "";
            const position = stringField(body.position) ?? "";
            if (target === "" || (position !== "before" && position !== "after")) {
              return failure("bad_request", 'reorder needs "target" and position "before"|"after"', 400);
            }
            if (target === meta.id) {
              return failure("bad_request", "cannot move a chapter relative to itself", 400);
            }
            const metas = await store.listChapterMetas(session, projectId);
            if (!metas.some((item) => item.id === target)) {
              return failure("not_found", `no chapter "${target}" in this project`, 404);
            }
            const ordered = await store.moveChapter(session, projectId, meta.id, target, position);
            return json({
              data: {
                chapterId: meta.id,
                placed: position,
                target,
                order: ordered.map((item) => item.id),
              },
            });
          }

          return failure("unknown_action", `unsupported action "${action ?? ""}"`, 400);
        }

        const query = param(request, "q");
        if (query !== undefined) {
          const limit = Math.min(200, Math.max(1, Math.trunc(numberField(Number(param(request, "limit"))) ?? 50)));
          const matches = await store.search(session, projectId, query, limit);
          return json({ data: { query, matches } });
        }

        const ref = param(request, "chapter");
        if (ref === undefined) return failure("missing_chapter", "chapter is required", 400);
        const chapter = await store.readChapter(session, projectId, ref);
        return json({ data: { projectId, chapter } });
      },
    },
  ];
}
