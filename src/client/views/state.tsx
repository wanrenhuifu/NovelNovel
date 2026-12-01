/** 状态层：渲染后的状态、JSON 树编辑、初始化、patch、日志、清空。 */
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { ConfirmButton, EmptyPanel, Section } from "../kit";
import { usePanel } from "../state";

export function StateView(): ReactNode {
  const { state, actions } = usePanel();
  const data = state.stateData;
  const [treeText, setTreeText] = useState("{}");
  const [treeError, setTreeError] = useState<string | null>(null);
  const [patchText, setPatchText] = useState("");
  const [source, setSource] = useState("");

  useEffect(() => {
    if (state.stateData === null && !state.tabLoading) actions.loadState();
    // 只在首次进入该 tab 时取一次；写操作后由 state 重新取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (data === null) return;
    setTreeText(JSON.stringify(data.tree, null, 2));
    setTreeError(null);
  }, [data === null ? null : JSON.stringify(data.tree)]);

  const sources = state.detail?.sources ?? [];
  const dirty = data !== null && treeText !== JSON.stringify(data.tree, null, 2);

  const saveTree = (): void => {
    try {
      const parsed: unknown = JSON.parse(treeText);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        setTreeError("状态树必须是一个 JSON 对象");
        return;
      }
      setTreeError(null);
      actions.saveStateTree(parsed as Record<string, unknown>);
    } catch (error) {
      setTreeError(`不是合法 JSON：${(error as Error).message}`);
    }
  };

  return (
    <div className="nnv-page nnv-admin-page">
      <Section
        title="状态树（MVU 变量）"
        right={
          <>
            <span className="nnv-hint">
              {data?.updatedAt === null || data?.updatedAt === undefined
                ? "从未更新"
                : `更新于 ${new Date(data.updatedAt).toLocaleString()}`}
            </span>
            <ConfirmButton
              label="清空状态"
              confirmLabel="确认清空"
              disabled={state.busy}
              onConfirm={actions.clearState}
            />
          </>
        }
      >
        <div className="nnv-hint">
          状态每章自动进简报（不受预设模板影响）。模型写在正文里的{" "}
          <code>&lt;UpdateVariable&gt;</code> 会被自动剥离并应用到这里。
        </div>
        {state.tabLoading && data === null ? <div className="nnv-hint">读取中…</div> : null}
        {data !== null && Object.keys(data.tree).length === 0 ? (
          <EmptyPanel
            title="状态树是空的"
            hint="可以用资料源的 [initvar] 初始化，或直接编辑下面的 JSON。"
          />
        ) : null}
        {data !== null && data.rendered !== "" ? (
          <pre className="nnv-state-render">{data.rendered}</pre>
        ) : null}
        <div className="nnv-grid-2">
          <div>
            <div className="nnv-field-label">编辑状态树（JSON 对象）</div>
            <textarea
              className="nnv-textarea nnv-textarea-code"
              value={treeText}
              spellCheck={false}
              onChange={(event) => {
                setTreeText((event.target as HTMLTextAreaElement).value);
                setTreeError(null);
              }}
            />
            {treeError !== null ? <div className="nnv-error">{treeError}</div> : null}
            <div className="nnv-form-actions">
              <Button
                size="sm"
                disabled={state.busy || !dirty}
                onClick={saveTree}
              >
                保存状态树
              </Button>
              <Button
                size="sm"
                disabled={state.busy || data === null}
                onClick={() => {
                  if (data !== null) setTreeText(JSON.stringify(data.tree, null, 2));
                  setTreeError(null);
                }}
              >
                还原
              </Button>
            </div>
          </div>
          <div>
            <div className="nnv-field-label">初始化 / JSON Patch</div>
            <div className="nnv-inline-form">
              <select
                className="nnv-input"
                value={source}
                onChange={(event) => {
                  setSource((event.target as HTMLSelectElement).value);
                }}
              >
                <option value="">选择资料源…</option>
                {sources.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                disabled={state.busy || source === ""}
                onClick={() => {
                  if (source !== "") actions.initStateFromSource(source);
                }}
              >
                初始化
              </Button>
            </div>
            <textarea
              className="nnv-textarea nnv-textarea-code"
              placeholder={'[{"op":"replace","path":"/世界/当前时间","value":"次日清晨"}]'}
              value={patchText}
              spellCheck={false}
              onChange={(event) => {
                setPatchText((event.target as HTMLTextAreaElement).value);
              }}
            />
            <div className="nnv-form-actions">
              <Button
                size="sm"
                disabled={state.busy || patchText.trim() === ""}
                onClick={() => {
                  actions.applyStatePatch(patchText.trim());
                  setPatchText("");
                }}
              >
                应用 Patch
              </Button>
            </div>
          </div>
        </div>
      </Section>

      <Section title={`变更日志（最近 ${String(data?.log.length ?? 0)} 条）`}>
        {data === null || data.log.length === 0 ? (
          <div className="nnv-hint">还没有状态变更。</div>
        ) : (
          <div className="nnv-log">
            {data.log
              .slice()
              .reverse()
              .map((entry, index) => (
                <div key={String(index)} className="nnv-log-row">
                  <span className="nnv-hint">
                    {typeof entry.at === "number" ? new Date(entry.at).toLocaleString() : "—"} ·{" "}
                    {typeof entry.kind === "string" ? entry.kind : "?"}
                    {entry.chapter === null || entry.chapter === undefined ? "" : ` @${String(entry.chapter)}`}
                  </span>
                  <span>
                    {Array.isArray(entry.applied) ? `${String(entry.applied.length)} 条应用` : ""}
                    {Array.isArray(entry.rejected) && entry.rejected.length > 0
                      ? ` · ${String(entry.rejected.length)} 条拒绝`
                      : ""}
                    {typeof entry.note === "string" ? ` · ${entry.note}` : ""}
                  </span>
                </div>
              ))}
          </div>
        )}
      </Section>
    </div>
  );
}
