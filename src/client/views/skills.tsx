/** 项目级写作方法技能：列出 / 导入技能包 / 导出分享 / 删除。 */
import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { ConfirmButton, EmptyPanel, Section } from "../kit";
import { usePanel } from "../state";

export function SkillsView(): ReactNode {
  const { state, actions } = usePanel();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const data = state.skills;

  useEffect(() => {
    if (state.skills === null && !state.tabLoading) actions.loadSkills();
    // 只在首次进入该 tab 时取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="nnv-page nnv-admin-page">
      <Section
        title={`项目技能（${String(data?.skills.length ?? 0)}）`}
        right={
          <>
            <Button
              size="sm"
              disabled={state.busy}
              onClick={() => {
                fileRef.current?.click();
              }}
            >
              导入技能包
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
                if (file !== undefined) actions.importSkillPack(file);
              }}
            />
          </>
        }
      >
        <div className="nnv-hint">
          技能落在项目根的 <code>.dsh/skills/</code>，由 harness 自己扫描加载（优先级高于插件内置技能）。
          插件只负责摆文件；导出的包与导入格式相同，可以直接分享。
        </div>
        {state.tabLoading && data === null ? <div className="nnv-hint">读取中…</div> : null}
        {data !== null && data.skills.length === 0 ? (
          <EmptyPanel
            title="还没有项目技能"
            hint="内置技能永远可用（novel-prose / novel-dialogue / novel-scene / novel-outline 等）；导入一个包就能加上你自己的方法。"
          />
        ) : null}
        <div className="nnv-skill-list">
          {data?.skills.map((skill) => (
            <div key={skill.name} className="nnv-skill-row">
              <div className="nnv-skill-main">
                <span className="nnv-row-title">
                  {skill.name}
                  {skill.shadowsBundled ? <span className="nnv-chip">覆盖内置同名技能</span> : null}
                  {skill.imported !== undefined ? (
                    <span className="nnv-chip">导入自 {skill.imported.pack}</span>
                  ) : (
                    <span className="nnv-chip">手写</span>
                  )}
                </span>
                <span className="nnv-skill-desc">{skill.description}</span>
                <span className="nnv-hint">{skill.path}</span>
              </div>
              <div className="nnv-row-actions">
                <Button
                  size="sm"
                  disabled={state.busy}
                  onClick={() => {
                    actions.exportSkill(skill.name);
                  }}
                >
                  导出
                </Button>
                {skill.imported === undefined ? (
                  <span className="nnv-hint">手写技能不在这里删</span>
                ) : (
                  <ConfirmButton
                    label="删除"
                    confirmLabel="确认删除"
                    disabled={state.busy}
                    onConfirm={() => {
                      actions.removeSkill(skill.name);
                    }}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
        {data !== null && data.broken.length > 0 ? (
          <div className="nnv-error">
            有 {String(data.broken.length)} 个技能文件解析不了（未加载）：
            {data.broken.map((item) => `\n· ${item.path} —— ${item.error}`).join("")}
          </div>
        ) : null}
      </Section>
    </div>
  );
}
