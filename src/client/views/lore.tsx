/** 世界观词条：完整 CRUD、启停、关键词/通道/常驻标记。 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { asString, ConfirmButton, EmptyPanel, Field, SaveBar, Section } from "../kit";
import { usePanel } from "../state";

const CHANNEL_LABEL: Record<string, string> = {
  lore: "设定",
  style: "文风",
  gameplay: "玩法",
  state: "状态",
  cast: "角色",
  material: "素材",
};

interface Draft {
  name: string;
  keys: string;
  content: string;
  enabled: boolean;
  constant: boolean;
  position: "" | "before_char" | "after_char";
  channel: "" | "lore" | "style" | "gameplay" | "state" | "cast" | "material";
}

const EMPTY_DRAFT: Draft = {
  name: "",
  keys: "",
  content: "",
  enabled: true,
  constant: false,
  position: "",
  channel: "",
};

export function LoreView(): ReactNode {
  const { state, actions } = usePanel();
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  useEffect(() => {
    if (state.lorebook === null && !state.tabLoading) actions.loadLorebook();
    // 只在首次进入该 tab 时取一次；写操作后会由 state 重新取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const entries = state.lorebook ?? [];
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return entries;
    return entries.filter((entry) =>
      `${entry.name}\n${entry.keys}\n${entry.content}`.toLowerCase().includes(needle),
    );
  }, [entries, query]);

  return (
    <div className="nnv-page nnv-admin-page">
      <Section
        title={`世界观词条（${String(entries.length)}）`}
        right={
          <>
            <input
              className="nnv-input nnv-input-sm"
              placeholder="过滤名称/关键词/正文…"
              value={query}
              onChange={(event) => {
                setQuery((event.target as HTMLInputElement).value);
              }}
            />
            <Button
              size="sm"
              disabled={state.busy}
              onClick={() => {
                setAdding(true);
                setEditingId(null);
              }}
            >
              ＋ 新增
            </Button>
          </>
        }
      >
        {state.lorebookError !== null ? (
          <div className="nnv-error">lorebook.json 读不出来：{state.lorebookError}</div>
        ) : null}
        {state.tabLoading && state.lorebook === null ? <div className="nnv-hint">读取中…</div> : null}

        {adding ? (
          <LoreEditor
            draft={{ ...EMPTY_DRAFT }}
            busy={state.busy}
            onCancel={() => {
              setAdding(false);
            }}
            onSave={(draft) => {
              actions.addLore({
                name: draft.name,
                keys: draft.keys,
                content: draft.content,
                enabled: draft.enabled,
                constant: draft.constant,
                position: draft.position === "" ? null : draft.position,
                channel: draft.channel === "" ? null : draft.channel,
              });
              setAdding(false);
            }}
          />
        ) : null}

        {!adding && entries.length === 0 && !state.tabLoading ? (
          <EmptyPanel
            title="还没有词条"
            hint={
              <>
                无关键词的词条**每回合都进简报**（核心世界规则）；有关键词的只在命中时进。
                导入角色卡时，卡内世界书会自动并入这里。
              </>
            }
          />
        ) : null}

        <div className="nnv-lore-list">
          {filtered.map((entry) => {
            const isEditing = editingId === entry.id;
            if (isEditing) {
              return (
                <LoreEditor
                  key={entry.id}
                  draft={{
                    name: entry.name,
                    keys: entry.keys,
                    content: entry.content,
                    enabled: entry.enabled,
                    constant: entry.constant === true,
                    position: entry.position ?? "",
                    channel:
                      entry.channel === "lore" ||
                      entry.channel === "style" ||
                      entry.channel === "gameplay" ||
                      entry.channel === "state" ||
                      entry.channel === "cast" ||
                      entry.channel === "material"
                        ? entry.channel
                        : "",
                  }}
                  busy={state.busy}
                  onCancel={() => {
                    setEditingId(null);
                  }}
                  onSave={(draft) => {
                    actions.updateLore(entry.id, {
                      name: draft.name,
                      keys: draft.keys,
                      content: draft.content,
                      enabled: draft.enabled,
                      constant: draft.constant,
                      position: draft.position === "" ? null : draft.position,
                      channel: draft.channel === "" ? null : draft.channel,
                    });
                    setEditingId(null);
                  }}
                />
              );
            }
            return (
              <div key={entry.id} className="nnv-lore-row" data-disabled={!entry.enabled}>
                <div className="nnv-lore-head">
                  <span className="nnv-row-title">{entry.name}</span>
                  {entry.constant ? <span className="nnv-chip">常驻</span> : null}
                  {entry.channel !== null ? (
                    <span className="nnv-chip">{CHANNEL_LABEL[entry.channel] ?? entry.channel}</span>
                  ) : null}
                  <span className="nnv-hint">
                    {entry.keys.trim() === "" ? "无关键词 · 每回合注入" : `关键词：${entry.keys}`}
                  </span>
                  <span className="nnv-spacer" />
                  <span className="nnv-hint">{String(entry.chars)} 字</span>
                  <button
                    type="button"
                    className="nnv-toggle"
                    data-on={entry.enabled}
                    disabled={state.busy}
                    onClick={() => {
                      actions.toggleLore(entry.id);
                    }}
                  >
                    {entry.enabled ? "启用" : "停用"}
                  </button>
                  <button
                    type="button"
                    className="nnv-act"
                    disabled={state.busy}
                    onClick={() => {
                      setEditingId(entry.id);
                      setAdding(false);
                    }}
                  >
                    编辑
                  </button>
                  <ConfirmButton
                    label="删除"
                    confirmLabel="确认删除"
                    disabled={state.busy}
                    onConfirm={() => {
                      actions.removeLore(entry.id);
                    }}
                  />
                </div>
                <div className="nnv-lore-body">{asString(entry.content)}</div>
              </div>
            );
          })}
        </div>
      </Section>
    </div>
  );
}

function LoreEditor({
  draft: initial,
  busy,
  onCancel,
  onSave,
}: {
  draft: Draft;
  busy: boolean;
  onCancel: () => void;
  onSave: (draft: Draft) => void;
}): ReactNode {
  const [draft, setDraft] = useState<Draft>(initial);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  return (
    <div className="nnv-editor-card">
      <div className="nnv-grid-2">
        <Field label="名称">
          <input
            className="nnv-input"
            value={draft.name}
            onChange={(event) => {
              setDraft({ ...draft, name: (event.target as HTMLInputElement).value });
            }}
          />
        </Field>
        <Field label="关键词" hint="逗号分隔；留空 = 每回合都注入。">
          <input
            className="nnv-input"
            value={draft.keys}
            onChange={(event) => {
              setDraft({ ...draft, keys: (event.target as HTMLInputElement).value });
            }}
          />
        </Field>
      </div>
      <Field label="正文">
        <textarea
          className="nnv-textarea"
          value={draft.content}
          onChange={(event) => {
            setDraft({ ...draft, content: (event.target as HTMLTextAreaElement).value });
          }}
        />
      </Field>
      <div className="nnv-grid-3">
        <Field label="通道" hint="只影响展示与统计；注入仍按关键词/常驻判定。">
          <select
            className="nnv-input"
            value={draft.channel}
            onChange={(event) => {
              setDraft({ ...draft, channel: (event.target as HTMLSelectElement).value as Draft["channel"] });
            }}
          >
            <option value="">（未标注）</option>
            <option value="lore">设定</option>
            <option value="style">文风</option>
            <option value="gameplay">玩法</option>
            <option value="cast">角色</option>
            <option value="state">状态</option>
            <option value="material">素材</option>
          </select>
        </Field>
        <Field label="常驻位置" hint="仅对常驻条目有意义。">
          <select
            className="nnv-input"
            value={draft.position}
            onChange={(event) => {
              setDraft({ ...draft, position: (event.target as HTMLSelectElement).value as Draft["position"] });
            }}
          >
            <option value="">（默认）</option>
            <option value="before_char">角色设定之前</option>
            <option value="after_char">角色设定之后</option>
          </select>
        </Field>
        <Field label="开关">
          <label className="nnv-check">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(event) => {
                setDraft({ ...draft, enabled: (event.target as HTMLInputElement).checked });
              }}
            />
            启用
          </label>
          <label className="nnv-check">
            <input
              type="checkbox"
              checked={draft.constant}
              onChange={(event) => {
                setDraft({ ...draft, constant: (event.target as HTMLInputElement).checked });
              }}
            />
            常驻（有关键词也注入）
          </label>
        </Field>
      </div>
      <SaveBar busy={busy} dirty={dirty} onSave={() => onSave(draft)}>
        <Button size="sm" onClick={onCancel} disabled={busy}>
          取消
        </Button>
      </SaveBar>
    </div>
  );
}
