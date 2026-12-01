/** 作品设定：简介 / 世界观 / 写作要求 / 全书大纲 / 目标字数，以及整本删除。 */
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { ConfirmButton, Field, formatWords, SaveBar, Section } from "../kit";
import { usePanel } from "../state";

export function SettingsView(): ReactNode {
  const { state, actions } = usePanel();
  const project = state.detail?.project;
  const [form, setForm] = useState({
    title: "",
    synopsis: "",
    worldbuilding: "",
    authorNote: "",
    outline: "",
    targetWords: "",
  });

  useEffect(() => {
    if (project === undefined) return;
    setForm({
      title: project.title,
      synopsis: project.synopsis,
      worldbuilding: project.worldbuilding,
      authorNote: project.authorNote,
      outline: project.outline,
      targetWords: project.targetWords === null ? "" : String(project.targetWords),
    });
  }, [project?.id, project?.updatedAt]);

  if (project === undefined) {
    return <div className="nnv-hint">还没有选中作品。</div>;
  }

  const dirty =
    form.title !== project.title ||
    form.synopsis !== project.synopsis ||
    form.worldbuilding !== project.worldbuilding ||
    form.authorNote !== project.authorNote ||
    form.outline !== project.outline ||
    form.targetWords !== (project.targetWords === null ? "" : String(project.targetWords));

  const save = (): void => {
    const target = form.targetWords.trim();
    actions.updateProject({
      title: form.title,
      synopsis: form.synopsis,
      worldbuilding: form.worldbuilding,
      authorNote: form.authorNote,
      outline: form.outline,
      targetWords: target === "" ? null : Math.max(0, Math.round(Number(target) || 0)),
    });
  };

  return (
    <div className="nnv-page nnv-admin-page">
      <Section
        title="作品设定"
        right={
          <span className="nnv-hint">
            {String(state.detail?.chapters.length ?? 0)} 章 ·{" "}
            {formatWords(
              state.detail?.chapters.reduce(
                (sum, chapter) => sum + (typeof chapter.words === "number" ? chapter.words : 0),
                0,
              ) ?? 0,
            )}
          </span>
        }
      >
        <div className="nnv-grid-2">
          <Field label="书名">
            <input
              className="nnv-input"
              value={form.title}
              onChange={(event) => {
                setForm({ ...form, title: (event.target as HTMLInputElement).value });
              }}
            />
          </Field>
          <Field label="全书目标字数" hint="只用于显示进度，不改变模型怎么写。">
            <input
              className="nnv-input"
              type="number"
              min={0}
              placeholder="例如 120000"
              value={form.targetWords}
              onChange={(event) => {
                setForm({ ...form, targetWords: (event.target as HTMLInputElement).value });
              }}
            />
          </Field>
        </div>
        <Field label="简介" hint="进简报的「作品简介」区块。">
          <textarea
            className="nnv-textarea nnv-textarea-sm"
            value={form.synopsis}
            onChange={(event) => {
              setForm({ ...form, synopsis: (event.target as HTMLTextAreaElement).value });
            }}
          />
        </Field>
        <Field label="世界观与背景" hint="没有激活预设的 story_string 时，作为「世界观与背景」进简报。">
          <textarea
            className="nnv-textarea"
            value={form.worldbuilding}
            onChange={(event) => {
              setForm({ ...form, worldbuilding: (event.target as HTMLTextAreaElement).value });
            }}
          />
        </Field>
        <Field label="写作要求" hint="文风、人称、字数、禁忌——每章都进简报。">
          <textarea
            className="nnv-textarea"
            value={form.authorNote}
            onChange={(event) => {
              setForm({ ...form, authorNote: (event.target as HTMLTextAreaElement).value });
            }}
          />
        </Field>
        <Field
          label="全书大纲（300–800 字）"
          hint="大纲第一层：每章自动进简报，不依赖预设是否引用它。细纲请直接编辑项目目录的 outline.md。"
        >
          <textarea
            className="nnv-textarea"
            value={form.outline}
            onChange={(event) => {
              setForm({ ...form, outline: (event.target as HTMLTextAreaElement).value });
            }}
          />
        </Field>
        <SaveBar busy={state.busy} dirty={dirty} onSave={save} />
      </Section>

      <Section title="作品数据">
        <div className="nnv-kv">
          <span>作品 id</span>
          <code>{project.id}</code>
          <span>章节</span>
          <span>{String(state.detail?.chapters.length ?? 0)} 章</span>
          <span>词条</span>
          <span>{String(state.detail?.lorebook.length ?? 0)} 条</span>
          <span>资料源</span>
          <span>{String(state.detail?.sources.length ?? 0)} 个</span>
          <span>最后修改</span>
          <span>{project.updatedAt > 0 ? new Date(project.updatedAt).toLocaleString() : "—"}</span>
        </div>
        <div className="nnv-danger-zone">
          <span className="nnv-hint">删除会连同章节正文、角色卡、词条、预设一起移除（没有回收站）。</span>
          <ConfirmButton
            label="删除整部作品"
            confirmLabel="确认删除整部作品"
            disabled={state.busy}
            onConfirm={actions.deleteProject}
          />
        </div>
      </Section>

      <Section title="新建另一本">
        <NewProjectForm />
      </Section>
    </div>
  );
}

function NewProjectForm(): ReactNode {
  const { state, actions } = usePanel();
  const [title, setTitle] = useState("");
  const [synopsis, setSynopsis] = useState("");
  return (
    <div className="nnv-inline-form">
      <input
        className="nnv-input"
        placeholder="新书名"
        value={title}
        onChange={(event) => {
          setTitle((event.target as HTMLInputElement).value);
        }}
      />
      <input
        className="nnv-input"
        placeholder="一句话简介（可选）"
        value={synopsis}
        onChange={(event) => {
          setSynopsis((event.target as HTMLInputElement).value);
        }}
      />
      <Button
        size="sm"
        disabled={state.busy || title.trim() === ""}
        onClick={() => {
          if (title.trim() === "") return;
          actions.createProject({
            title: title.trim(),
            ...(synopsis.trim() === "" ? {} : { synopsis: synopsis.trim() }),
          });
          setTitle("");
          setSynopsis("");
        }}
      >
        新建作品
      </Button>
    </div>
  );
}
