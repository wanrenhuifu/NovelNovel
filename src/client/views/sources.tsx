/** 资料源：拆解报告、通道统计、条目浏览、启停，以及"用这份源初始化状态"。 */
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { asString, EmptyPanel, Section } from "../kit";
import { usePanel } from "../state";

const CHANNEL_LABEL: Record<string, string> = {
  lore: "设定",
  style: "文风",
  gameplay: "玩法",
  state: "状态",
  cast: "角色",
  material: "素材",
};

export function SourcesView(): ReactNode {
  const { state, actions } = usePanel();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const sources = state.detail?.sources ?? [];
  const detail = state.sourceDetail;
  const [channel, setChannel] = useState<string>("all");
  const [query, setQuery] = useState("");

  const entries = detail?.payload.entries ?? [];
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (channel !== "all" && entry.channel !== channel) return false;
      if (needle === "") return true;
      return `${entry.name}\n${entry.keys}\n${entry.content}`.toLowerCase().includes(needle);
    });
  }, [channel, entries, query]);

  const counts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const entry of entries) map[entry.channel] = (map[entry.channel] ?? 0) + 1;
    return map;
  }, [entries]);

  return (
    <div className="nnv-page nnv-admin-page">
      <Section
        title={`资料源（${String(sources.length)}）`}
        right={
          <>
            <Button
              size="sm"
              disabled={state.busy}
              onClick={() => {
                fileRef.current?.click();
              }}
            >
              导入卡 / 世界书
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
                if (file !== undefined) actions.importSource(file);
              }}
            />
          </>
        }
      >
        {state.tabLoading && detail === null ? <div className="nnv-hint">导入/读取中…</div> : null}
        {sources.length === 0 && !state.tabLoading ? (
          <EmptyPanel
            title="还没有资料源"
            hint="导入现代社区卡或独立世界书：会按通道拆成 设定 / 文风 / 玩法 / 状态 / 角色 / 素材，可注入的并入世界书。"
          />
        ) : null}
        <div className="nnv-source-list">
          {sources.map((source) => (
            <div
              key={source.id}
              className="nnv-source-row"
              data-selected={detail?.record.id === source.id}
              role="button"
              tabIndex={-1}
              onClick={() => {
                actions.loadSource(source.id);
              }}
            >
              <span className="nnv-row-title">{source.name}</span>
              <span className="nnv-row-meta">
                {source.kind === "card" ? "模块卡" : "世界书"} ·{" "}
                {Object.entries(source.counts)
                  .filter(([, count]) => count > 0)
                  .map(([key, count]) => `${CHANNEL_LABEL[key] ?? key} ${String(count)}`)
                  .join(" · ")}
              </span>
              <span className="nnv-spacer" />
              <span className="nnv-hint">{source.enabled ? "已启用" : "已停用"}</span>
              <button
                type="button"
                className="nnv-toggle"
                data-on={source.enabled}
                onClick={(event) => {
                  event.stopPropagation();
                  actions.setSourceEnabled(source.id, !source.enabled);
                }}
              >
                {source.enabled ? "启用" : "停用"}
              </button>
            </div>
          ))}
        </div>
      </Section>

      {detail !== null ? (
        <Section
          title={`源详情：${detail.record.name}`}
          right={
            <>
              <Button
                size="sm"
                disabled={state.busy}
                onClick={() => {
                  actions.initStateFromSource(detail.record.id);
                }}
              >
                用 [initvar] 初始化状态
              </Button>
              <span className="nnv-hint">
                {detail.record.kind === "card" ? "模块卡" : "世界书"} ·{" "}
                {(detail.record.originSize / 1024).toFixed(0)} KB · {asString(detail.record.originFile)}
              </span>
            </>
          }
        >
          {detail.payload.meta !== null ? (
            <div className="nnv-source-meta">
              <span>卡名：{asString(detail.payload.meta.name, detail.payload.name)}</span>
              {asString(detail.payload.meta.specVersion) !== "" ? (
                <span>规格：{asString(detail.payload.meta.specVersion)}</span>
              ) : null}
              {asString(detail.payload.meta.creator) !== "" ? (
                <span>作者：{asString(detail.payload.meta.creator)}</span>
              ) : null}
            </div>
          ) : null}
          {detail.payload.notes.length > 0 ? (
            <div className="nnv-hint nnv-source-notes">
              {detail.payload.notes.map((note) => (
                <div key={note}>· {note}</div>
              ))}
            </div>
          ) : null}

          <div className="nnv-source-toolbar">
            <select
              className="nnv-input nnv-input-sm"
              value={channel}
              onChange={(event) => {
                setChannel((event.target as HTMLSelectElement).value);
              }}
            >
              <option value="all">全部通道（{String(entries.length)}）</option>
              {Object.entries(counts).map(([key, count]) => (
                <option key={key} value={key}>
                  {CHANNEL_LABEL[key] ?? key}（{String(count)}）
                </option>
              ))}
            </select>
            <input
              className="nnv-input nnv-input-sm"
              placeholder="过滤条目…"
              value={query}
              onChange={(event) => {
                setQuery((event.target as HTMLInputElement).value);
              }}
            />
            <span className="nnv-hint">状态/素材通道只保留在源里，不进世界书。</span>
          </div>

          <div className="nnv-entry-list">
            {filtered.slice(0, 300).map((entry, index) => (
              <details key={`${entry.name}-${String(index)}`} className="nnv-entry">
                <summary>
                  <span className="nnv-entry-name">{entry.name || "（无名）"}</span>
                  <span className="nnv-chip">{CHANNEL_LABEL[entry.channel] ?? entry.channel}</span>
                  {entry.constant ? <span className="nnv-chip">常驻</span> : null}
                  {entry.keys.trim() !== "" ? (
                    <span className="nnv-hint">关键词：{entry.keys}</span>
                  ) : null}
                  <span className="nnv-spacer" />
                  <span className="nnv-hint">{String(entry.content.length)} 字</span>
                </summary>
                <div className="nnv-entry-body">{entry.content}</div>
                {entry.reason !== undefined ? (
                  <div className="nnv-hint">判定理由：{entry.reason}</div>
                ) : null}
              </details>
            ))}
            {filtered.length > 300 ? (
              <div className="nnv-hint">只显示前 300 条（共 {String(filtered.length)} 条），用过滤缩小范围。</div>
            ) : null}
          </div>
        </Section>
      ) : null}
    </div>
  );
}
