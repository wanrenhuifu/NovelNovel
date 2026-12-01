/** 导出：整书 Markdown / TXT / 全量备份 JSON；下载或写进作品目录的 exports/。 */
import type { ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { formatWords, Section } from "../kit";
import { usePanel } from "../state";

const FORMATS: { id: "md" | "txt" | "backup"; label: string; hint: string }[] = [
  { id: "md", label: "Markdown", hint: "带章节标题，适合继续排版或导入其他工具。" },
  { id: "txt", label: "纯文本", hint: "只保留正文与章节标题，换行干净。" },
  { id: "backup", label: "全量备份 JSON", hint: "作品、章节、角色卡、预设、词条一并导出。" },
];

export function ExportView(): ReactNode {
  const { state, actions } = usePanel();
  const detail = state.detail;
  const words = detail === null ? 0 : detail.chapters.reduce((sum, chapter) => sum + chapter.words, 0);
  return (
    <div className="nnv-page nnv-admin-page">
      <Section title="导出整本书">
        <div className="nnv-kv">
          <span>作品</span>
          <span>{detail?.project.title ?? "—"}</span>
          <span>章节</span>
          <span>{String(detail?.chapters.length ?? 0)} 章</span>
          <span>字数</span>
          <span>{formatWords(words)}</span>
        </div>
        <div className="nnv-export-list">
          {FORMATS.map((format) => (
            <div key={format.id} className="nnv-export-row">
              <div className="nnv-export-main">
                <span className="nnv-row-title">{format.label}</span>
                <span className="nnv-hint">{format.hint}</span>
              </div>
              <span className="nnv-spacer" />
              <Button
                size="sm"
                disabled={state.busy}
                onClick={() => {
                  actions.exportBook(format.id);
                }}
              >
                下载
              </Button>
              <Button
                size="sm"
                disabled={state.busy}
                onClick={() => {
                  actions.exportToWorkspace(format.id);
                }}
              >
                写入 exports/
              </Button>
            </div>
          ))}
        </div>
        <div className="nnv-hint">
          「写入 exports/」不会覆盖同名文件：重复导出会失败并报原因（先改个名或删掉旧的）。
        </div>
      </Section>
    </div>
  );
}
