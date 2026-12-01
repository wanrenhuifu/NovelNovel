/** 写作预设：导入 / 手写 / 编辑 / 激活 / 停用 / 删除。 */
import { useRef, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { ConfirmButton, EmptyPanel, Field, SaveBar, Section } from "../kit";
import { usePanel } from "../state";

export function PresetsView(): ReactNode {
  const { state, actions } = usePanel();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const presets = state.detail?.presets.items ?? [];
  const detail = state.presetDetail;
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [system, setSystem] = useState("");
  const [story, setStory] = useState("");

  return (
    <div className="nnv-page nnv-admin-page">
      <Section
        title={`写作预设（${String(presets.length)}）`}
        right={
          <>
            <Button
              size="sm"
              disabled={state.busy}
              onClick={() => {
                fileRef.current?.click();
              }}
            >
              导入预设 JSON
            </Button>
            <input
              ref={fileRef}
              className="nnv-file"
              type="file"
              accept=".json,application/json"
              onChange={(event) => {
                const input = event.target as HTMLInputElement;
                const file = input.files?.[0];
                input.value = "";
                if (file !== undefined) actions.importPreset(file);
              }}
            />
            <Button
              size="sm"
              disabled={state.busy}
              onClick={() => {
                setAdding(true);
              }}
            >
              ＋ 手写
            </Button>
          </>
        }
      >
        <div className="nnv-hint">
          预设决定系统提示词与设定区块的组装方式。没有激活项时用内置默认提示词。
          <code> story_string</code> 会整块替换设定区块；<code>instruct</code> 只存档、不参与组装。
        </div>
        {state.detail?.presets.error !== undefined ? (
          <div className="nnv-error">presets.json 读不出来：{state.detail.presets.error}</div>
        ) : null}
        {presets.length === 0 ? (
          <EmptyPanel title="还没有预设" hint="导入 SillyTavern 的预设 JSON，或手写一个。" />
        ) : null}
        <div className="nnv-preset-list">
          {presets.map((preset) => (
            <div key={preset.id} className="nnv-preset-row" data-active={preset.active}>
              <button
                type="button"
                className="nnv-preset-pick"
                onClick={() => {
                  actions.loadPreset(preset.id);
                }}
              >
                <span className="nnv-row-title">
                  {preset.name}
                  {preset.active ? <span className="nnv-chip">已激活</span> : null}
                </span>
                <span className="nnv-row-meta">
                  {preset.kind} · 系统 {String(preset.systemChars)} 字 · 模板{" "}
                  {String(preset.storyChars)} 字
                </span>
              </button>
              <span className="nnv-spacer" />
              {preset.kind === "instruct" ? (
                <span className="nnv-hint">仅存档</span>
              ) : preset.active ? (
                <Button
                  size="sm"
                  disabled={state.busy}
                  onClick={() => {
                    actions.deactivatePreset();
                  }}
                >
                  停用
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={state.busy}
                  onClick={() => {
                    actions.activatePreset(preset.id);
                  }}
                >
                  激活
                </Button>
              )}
              <ConfirmButton
                label="删除"
                confirmLabel="确认删除"
                disabled={state.busy}
                onConfirm={() => {
                  actions.removePreset(preset.id);
                }}
              />
            </div>
          ))}
        </div>
        {adding ? (
          <div className="nnv-editor-card">
            <Field label="预设名">
              <input
                className="nnv-input"
                value={name}
                onChange={(event) => {
                  setName((event.target as HTMLInputElement).value);
                }}
              />
            </Field>
            <Field label="system prompt" hint="支持 {{char}} / {{user}} 宏；留空则用内置默认。">
              <textarea
                className="nnv-textarea"
                value={system}
                onChange={(event) => {
                  setSystem((event.target as HTMLTextAreaElement).value);
                }}
              />
            </Field>
            <Field label="story_string" hint="整块替换设定区块；留空则用内置默认设定。">
              <textarea
                className="nnv-textarea"
                value={story}
                onChange={(event) => {
                  setStory((event.target as HTMLTextAreaElement).value);
                }}
              />
            </Field>
            <div className="nnv-form-actions">
              <Button
                size="sm"
                disabled={state.busy || name.trim() === "" || (system.trim() === "" && story.trim() === "")}
                onClick={() => {
                  actions.addPreset({
                    name: name.trim(),
                    systemPrompt: system,
                    storyString: story,
                  });
                  setAdding(false);
                  setName("");
                  setSystem("");
                  setStory("");
                }}
              >
                保存
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setAdding(false);
                }}
              >
                取消
              </Button>
            </div>
          </div>
        ) : null}
      </Section>

      {detail !== null ? (
        <PresetDetailEditor
          key={detail.id}
          preset={detail}
          busy={state.busy}
          onSave={(patch) => {
            actions.updatePreset(detail.id, patch);
          }}
        />
      ) : null}
    </div>
  );
}

function PresetDetailEditor({
  preset,
  busy,
  onSave,
}: {
  preset: {
    id: string;
    name: string;
    kind: string;
    systemPrompt: string;
    storyString: string;
  };
  busy: boolean;
  onSave: (patch: { name?: string; systemPrompt?: string; storyString?: string }) => void;
}): ReactNode {
  const [form, setForm] = useState({
    name: preset.name,
    systemPrompt: preset.systemPrompt,
    storyString: preset.storyString,
  });
  const dirty =
    form.name !== preset.name ||
    form.systemPrompt !== preset.systemPrompt ||
    form.storyString !== preset.storyString;
  return (
    <Section title={`预设详情：${preset.name}`} right={<span className="nnv-hint">{preset.kind}</span>}>
      <Field label="预设名">
        <input
          className="nnv-input"
          value={form.name}
          onChange={(event) => {
            setForm({ ...form, name: (event.target as HTMLInputElement).value });
          }}
        />
      </Field>
      <Field label="system prompt" hint="就是模型的 system prompt；支持 {{char}} / {{user}}。">
        <textarea
          className="nnv-textarea"
          value={form.systemPrompt}
          onChange={(event) => {
            setForm({ ...form, systemPrompt: (event.target as HTMLTextAreaElement).value });
          }}
        />
      </Field>
      <Field label="story_string" hint="设定区块模板；留空改用内置默认设定。">
        <textarea
          className="nnv-textarea"
          value={form.storyString}
          onChange={(event) => {
            setForm({ ...form, storyString: (event.target as HTMLTextAreaElement).value });
          }}
        />
      </Field>
      <SaveBar busy={busy} dirty={dirty} onSave={() => onSave(form)} />
    </Section>
  );
}
