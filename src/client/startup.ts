/**
 * 面板启动策略（纯函数，方便单测）。
 *
 * 需求是「点侧栏图标就能写」：如果当前工作区一本作品都没有，面板不该停在
 * 「新建作品」表单上等用户操作，而是自动建一本默认作品 + 第一章并直接打开编辑器。
 * 手动新建（自定义书名）仍然保留在「作品」tab。
 */

export const DEFAULT_PROJECT_TITLE = "未命名作品";
export const DEFAULT_CHAPTER_TITLE = "第一章";

/**
 * 只有「确实为空」才自动新建。
 *
 * `unreadable` 非空时不能自动建：那说明目录里有读不出来的作品（手改坏了 project.json），
 * 自动建一本新的会把真正的问题盖住；面板必须继续点名那些坏作品。
 */
export function shouldAutoStartWorkspace(projectCount: number, unreadableCount: number): boolean {
  return projectCount === 0 && unreadableCount === 0;
}
