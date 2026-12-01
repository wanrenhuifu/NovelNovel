/** 角色卡：导入 / 详情与字段编辑 / 头像 / 参与开关 / 导出 PNG / 删除。 */
import { useRef, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { api, type WorkspaceInfo } from "../api";
import { asString, ConfirmButton, EmptyPanel, Field, SaveBar, Section } from "../kit";
import { scopeOf, usePanel } from "../state";

export function CharactersView(): ReactNode {
  const { state, actions } = usePanel();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const characters = state.detail?.characters ?? [];
  const detail = state.characterDetail;
  const workspace = state.workspace ?? state.detail?.workspace ?? null;
  const projectId = state.activeId ?? undefined;

  return (
    <div className="nnv-page nnv-admin-page">
      <Section
        title={`角色卡（${String(characters.length)}）`}
        right={
          <>
            <Button
              size="sm"
              disabled={state.busy}
              onClick={() => {
                fileRef.current?.click();
              }}
            >
              导入 PNG / JSON
            </Button>
            <input
              ref={fileRef}
              className="nnv-file"
              type="file"
              accept=".png,.json,.webp,.jpg,.jpeg,image/png,image/webp,image/jpeg,application/json"
              onChange={(event) => {
                const input = event.target as HTMLInputElement;
                const file = input.files?.[0];
                input.value = "";
                if (file !== undefined) actions.importCharacter(file);
              }}
            />
          </>
        }
      >
        {characters.length === 0 ? (
          <EmptyPanel
            title="还没有角色卡"
            hint="导入 SillyTavern 的 PNG / JSON 卡（V1/V2/V3）。卡内世界书会自动并入词条。"
          />
        ) : null}
        <div className="nnv-card-grid">
          {characters.map((character) => (
            <button
              key={character.id}
              type="button"
              className="nnv-card"
              data-active={character.active}
              onClick={() => {
                actions.loadCharacter(character.id);
              }}
            >
              {character.hasAvatar && workspace !== null ? (
                <img
                  className="nnv-card-avatar"
                  src={api.avatarUrl(scopeOf(workspace), projectId, character.id)}
                  alt=""
                />
              ) : (
                <span className="nnv-card-avatar nnv-card-initial">
                  {Array.from(asString(character.name))[0] ?? "?"}
                </span>
              )}
              <span className="nnv-card-name">{character.name}</span>
              <span className="nnv-card-meta">
                {asString(character.specVersion) || "?"} · {character.active ? "参与写作" : "不参与"}
              </span>
              <span className="nnv-card-desc">{asString(character.description)}</span>
            </button>
          ))}
        </div>
        {state.detail?.charactersBroken.length ? (
          <div className="nnv-error">
            有 {String(state.detail.charactersBroken.length)} 张卡读不出来（已跳过）：
            {state.detail.charactersBroken.map((item) => `\n· ${item.file} —— ${item.error}`).join("")}
          </div>
        ) : null}
        {state.detail?.orphanAvatars.length ? (
          <div className="nnv-warn">
            有 {String(state.detail.orphanAvatars.length)} 个头像文件没有对应的卡片（删除卡片时中断留下的）：
            {state.detail.orphanAvatars.map((item) => `\n· ${item}`).join("")}
            <span className="nnv-hint"> 可以手动删掉这些文件。</span>
          </div>
        ) : null}
      </Section>

      {detail !== null ? (
        <CharacterDetail
          key={detail.id}
          character={detail}
          busy={state.busy}
          workspace={workspace}
          projectId={projectId}
          onSave={(patch) => {
            actions.updateCharacter(detail.id, patch);
          }}
          onToggle={(active) => {
            actions.setCharacterActive(detail.id, active);
          }}
          onExport={() => {
            actions.downloadCharacterCard(detail.id);
          }}
          onDelete={() => {
            actions.deleteCharacter(detail.id);
          }}
        />
      ) : null}
    </div>
  );
}

function CharacterDetail({
  character,
  busy,
  workspace,
  projectId,
  onSave,
  onToggle,
  onExport,
  onDelete,
}: {
  character: NonNullable<ReturnType<typeof usePanel>["state"]["characterDetail"]>;
  busy: boolean;
  workspace: WorkspaceInfo | null;
  projectId: string | undefined;
  onSave: (patch: {
    name?: string;
    description?: string;
    personality?: string;
    scenario?: string;
    firstMes?: string;
    mesExample?: string;
    creatorNotes?: string;
  }) => void;
  onToggle: (active: boolean) => void;
  onExport: () => void;
  onDelete: () => void;
}): ReactNode {
  const [form, setForm] = useState({
    name: character.name,
    description: character.description,
    personality: character.personality,
    scenario: character.scenario,
    firstMes: character.firstMes,
    mesExample: character.mesExample,
    creatorNotes: character.creatorNotes,
  });
  const dirty =
    form.name !== character.name ||
    form.description !== character.description ||
    form.personality !== character.personality ||
    form.scenario !== character.scenario ||
    form.firstMes !== character.firstMes ||
    form.mesExample !== character.mesExample ||
    form.creatorNotes !== character.creatorNotes;

  return (
    <Section
      title={`角色详情：${character.name}`}
      right={
        <>
          <button
            type="button"
            className="nnv-toggle"
            data-on={character.active}
            disabled={busy}
            onClick={() => {
              onToggle(!character.active);
            }}
          >
            {character.active ? "参与写作" : "不参与写作"}
          </button>
          <Button size="sm" onClick={onExport} disabled={busy}>
            导出 PNG
          </Button>
          <ConfirmButton
            label="删除"
            confirmLabel="确认删除"
            disabled={busy}
            onConfirm={onDelete}
          />
        </>
      }
    >
      <div className="nnv-char-detail">
        {character.avatar !== null && workspace !== null ? (
          <img
            className="nnv-char-avatar"
            src={api.avatarUrl(scopeOf(workspace), projectId, character.id)}
            alt={character.name}
          />
        ) : (
          <span className="nnv-char-avatar nnv-card-initial">
            {Array.from(asString(character.name))[0] ?? "?"}
          </span>
        )}
        <div className="nnv-char-fields">
          <div className="nnv-grid-2">
            <Field label="名字">
              <input
                className="nnv-input"
                value={form.name}
                onChange={(event) => {
                  setForm({ ...form, name: (event.target as HTMLInputElement).value });
                }}
              />
            </Field>
            <Field label="规格 / 创建者">
              <span className="nnv-hint">
                {character.specVersion}
                {character.creator !== "" ? ` · ${character.creator}` : ""} · 卡内世界书{" "}
                {String(character.lorebookEntriesInCard)} 条
              </span>
            </Field>
          </div>
          <Field label="描述">
            <textarea
              className="nnv-textarea nnv-textarea-sm"
              value={form.description}
              onChange={(event) => {
                setForm({ ...form, description: (event.target as HTMLTextAreaElement).value });
              }}
            />
          </Field>
          <div className="nnv-grid-2">
            <Field label="性格">
              <textarea
                className="nnv-textarea nnv-textarea-sm"
                value={form.personality}
                onChange={(event) => {
                  setForm({ ...form, personality: (event.target as HTMLTextAreaElement).value });
                }}
              />
            </Field>
            <Field label="场景">
              <textarea
                className="nnv-textarea nnv-textarea-sm"
                value={form.scenario}
                onChange={(event) => {
                  setForm({ ...form, scenario: (event.target as HTMLTextAreaElement).value });
                }}
              />
            </Field>
          </div>
          <Field label="开场白（first_mes）">
            <textarea
              className="nnv-textarea nnv-textarea-sm"
              value={form.firstMes}
              onChange={(event) => {
                setForm({ ...form, firstMes: (event.target as HTMLTextAreaElement).value });
              }}
            />
          </Field>
          <Field label="对话示例（mes_example）">
            <textarea
              className="nnv-textarea nnv-textarea-sm"
              value={form.mesExample}
              onChange={(event) => {
                setForm({ ...form, mesExample: (event.target as HTMLTextAreaElement).value });
              }}
            />
          </Field>
          <Field label="作者注（creator_notes）">
            <textarea
              className="nnv-textarea nnv-textarea-sm"
              value={form.creatorNotes}
              onChange={(event) => {
                setForm({ ...form, creatorNotes: (event.target as HTMLTextAreaElement).value });
              }}
            />
          </Field>
          <SaveBar busy={busy} dirty={dirty} onSave={() => onSave(form)} />
        </div>
      </div>
    </Section>
  );
}
