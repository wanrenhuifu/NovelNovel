/**
 * `/api/novel.*` 的公共管道：路由挂载、工作区绑定、错误分级、请求解析。
 *
 * 三条只在这一层成立的约定（改前先读）：
 * 1. **写路由要有同源校验**：fence 只保证"请求来自本机带 cookie 的页面"，挡住跨站借浏览器发来的写；
 * 2. **工作目录只能由 `NovelStore.bindWorkspace` 判定**：前端说的只是"哪个工作区"，不是"读哪个目录"；
 * 3. **异常按 code 分级**：5xx 只回固定文案，错误信息里可能带工作区绝对路径。
 */
import type { ConnectionFetchMethod, ConnectionService, Context } from "../contract";
import type { FsSession } from "../fsx";
import type { NovelStore } from "../store";
import type { SkillStore } from "../skillStore";

export interface ApiDeps {
  ctx: Context;
  store: NovelStore;
  skillStore: SkillStore;
}

interface RouteBase {
  path: string;
  methods: readonly ConnectionFetchMethod[];
}

/** 需要工作区（会先过 `bindWorkspace`）的路由 */
export interface SessionRoute extends RouteBase {
  kind: "session";
  fetch(request: Request, session: FsSession, write: boolean): Promise<Response>;
}

/** 不需要工作区的路由（工作区自身的列表/创建） */
export interface RawRoute extends RouteBase {
  kind: "raw";
  fetch(request: Request, write: boolean): Promise<Response>;
}

export type ApiRoute = SessionRoute | RawRoute;

export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

const CODE_STATUS: Record<string, { status: number; code: string }> = {
  NN_NOT_FOUND: { status: 404, code: "not_found" },
  NN_AMBIGUOUS: { status: 409, code: "ambiguous" },
  NN_NEEDS_PROJECT: { status: 400, code: "needs_project" },
  NN_NO_CHAPTERS: { status: 404, code: "no_chapters" },
  NN_BAD_INDEX: { status: 422, code: "bad_index" },
  NN_STALE_VERSION: { status: 409, code: "stale" },
  NN_BAD_TARGET_WORDS: { status: 400, code: "bad_request" },
  NN_NO_WORKSPACE: { status: 403, code: "no_workspace" },
  NN_UNKNOWN_WORKSPACE: { status: 403, code: "unknown_workspace" },
  NN_NO_SESSION: { status: 503, code: "no_session" },
  NN_UNSUPPORTED: { status: 501, code: "unsupported" },
  NN_BAD_REQUEST: { status: 400, code: "bad_request" },
  NN_TOO_LARGE: { status: 413, code: "too_large" },
  NN_NEEDS_CONFIRM: { status: 400, code: "needs_confirm" },
  FS_TOO_LARGE: { status: 413, code: "too_large" },
  FS_NOT_FOUND: { status: 404, code: "not_found" },
  FS_STALE_VERSION: { status: 409, code: "stale" },
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // 面板每次挂载都重新取；缓存会让「模型刚写完的章节」看不见
      "cache-control": "no-store",
    },
  });
}

export function failure(code: string, message: string, status = 400, extra?: unknown): Response {
  return json({ error: { code, message, ...(extra === undefined ? {} : { extra }) } }, status);
}

export function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * 导入类解析失败是**用户输入问题**（卡/预设/世界书/技能包格式不对），不是插件内部错误：
 * 没有 code 的异常在这里翻成 400，面板才能把真实原因显示出来，而不是一句"内部错误"。
 */
export function rethrowAsBadRequest(error: unknown): never {
  if (errorCodeOf(error) !== undefined) throw error;
  throw coded("NN_BAD_REQUEST", error instanceof Error ? error.message : String(error));
}

/** 二进制响应（头像 / 再导出的 PNG）：不缓存，可带下载文件名 */
export function binary(
  bytes: Uint8Array,
  mediaType: string,
  filename?: string,
): Response {
  const headers: Record<string, string> = {
    "content-type": mediaType || "application/octet-stream",
    "cache-control": "no-store",
  };
  if (filename !== undefined) {
    headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
  }
  // TS 5.8：BodyInit 只接受 `Uint8Array<ArrayBuffer>`；先包成 Blob 再做响应体
  return new Response(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: headers["content-type"] }), {
    status: 200,
    headers,
  });
}

/** 解析查询参数；空串按"没传"处理（与前端 buildRequestTarget 的约定一致） */
export function param(request: Request, name: string): string | undefined {
  const value = new URL(request.url).searchParams.get(name);
  return value === null || value === "" ? undefined : value;
}

export function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function booleanField(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function fromError(ctx: Context, error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  const code = errorCodeOf(error);
  if (code === "NN_BAD_BODY") {
    return failure("bad_body", "request body must be a JSON object", 400);
  }
  // 沙箱/权限拒绝：原文可能带绝对路径，且用户真正要做的动作很明确——
  // 调高本会话的文件权限（或换一个可写工作区）后重试。
  if (code === "FS_SANDBOX_DENIED" || code === "FS_PERMISSION_DENIED") {
    ctx.logger.warn(`novelnovel: file policy denied an operation: ${message}`);
    return failure(
      "sandbox_denied",
      "the DSH file policy denied this operation for the bound workspace. Raise this workspace's file policy " +
        "(workspace-write or higher) and retry, or pick a workspace you can write to.",
      403,
    );
  }
  const mapped = code === undefined ? undefined : CODE_STATUS[code];
  if (mapped !== undefined) return failure(mapped.code, message, mapped.status);

  // 兼容尚未带 code 的既有错误：只认最强的几条特征，不做宽泛正则。
  // `not found` 这条**必须覆盖所有实体**：章节找不到的文案是 `chapter "…" not found. Available: …`。
  if (/^(project|chapter|character|entry|preset|source) ".+" not found/.test(message)) {
    return failure("not_found", message, 404);
  }
  if (/has no chapters yet/.test(message)) return failure("no_chapters", message, 404);
  if (/has no character cards yet/.test(message)) return failure("not_found", message, 404);
  if (/has no presets yet/.test(message)) return failure("not_found", message, 404);
  if (/没有这个资料源/.test(message)) return failure("not_found", message, 404);
  if (/没有状态初值/.test(message)) return failure("bad_request", message, 400);
  if (/already exist and were not imported/.test(message)) {
    return failure("conflict", message, 409);
  }
  if (/was not imported by novel_skill/.test(message)) {
    return failure("bad_request", message, 400);
  }
  if (/is ambiguous:/.test(message)) return failure("ambiguous", message, 409);
  if (/pass project=<id> explicitly/.test(message)) return failure("needs_project", message, 400);
  if (/id cannot be used as a file name/.test(message)) return failure("bad_index", message, 422);
  if (/without confirm=true/.test(message)) return failure("needs_confirm", message, 400);

  // 其余一律 500，且只回固定文案——原文可能带工作区绝对路径
  ctx.logger.warn(`novelnovel: /api/novel.* failed: ${message}`);
  return failure(
    "internal_error",
    'the request failed inside the plugin; see the host log for details (reason logged with prefix "novelnovel:")',
    500,
  );
}

/**
 * 写路由的同源校验：**返回 true 表示"这是跨站请求，拒掉"**。
 *
 * 浏览器发跨站请求时会带 `Sec-Fetch-Site`（现代浏览器）或至少 `Origin`；
 * 两个都没有的（curl、脚本、首方测试）放行——它们本来也拿不到会话 cookie，
 * 而 fence 已经保证只有本机带 cookie 的页面能到这里。**只信请求头，不新增 token**。
 *
 * 这里的两个比较方向都曾经写反过一次（`site !== "cross-site"` 与 `host === host`），
 * 结果是**同源请求被拒、跨站请求放行**。`npm run test:routes` 两个方向都钉了用例。
 */
export function crossOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "cross-site";
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    return new URL(origin).host !== new URL(request.url).host;
  } catch {
    return false; // Origin: null（沙箱 iframe / 本地文件）解析不了，交给 fence
  }
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw coded("NN_BAD_BODY", "request body must be a JSON object");
  }
}

/** 读上传的原始字节（角色卡 / 资料源 / 预设 / 技能包）；超限立刻拒绝，不把整包读进内存 */
export async function readUpload(
  request: Request,
  max = MAX_UPLOAD_BYTES,
): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    throw coded("NN_TOO_LARGE", `uploads must be at most ${String(max)} bytes`);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0) throw coded("NN_BAD_REQUEST", "empty upload");
  if (bytes.byteLength > max) {
    throw coded("NN_TOO_LARGE", `uploads must be at most ${String(max)} bytes`);
  }
  return bytes;
}

/** 上传的文件名：只取最后一段并去掉控制字符；扩展名交给各解析侧的魔数嗅探 */
export function safeFilename(raw: string | undefined, fallback = "upload"): string {
  const base = (raw ?? fallback).split(/[\\/]/).pop() ?? fallback;
  // 控制字符会进落盘路径与错误文案
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned === "" ? fallback : cleaned.slice(0, 120);
}

export function uploadFilename(request: Request, fallback: string): string {
  return safeFilename(param(request, "filename"), fallback);
}

/** 一条路由只注册一次（path 是精确匹配的键，第二次会覆盖第一次） */
export function mount(connection: ConnectionService, deps: ApiDeps, routes: readonly ApiRoute[]): void {
  for (const route of routes) {
    connection.fetch.register({
      path: route.path,
      methods: route.methods,
      requestBody: "buffered",
      fetch: async (request) => {
        try {
          const write = request.method !== "GET" && request.method !== "HEAD";
          if (write && crossOrigin(request)) {
            return failure(
              "cross_origin",
              "refusing a write request that did not come from this page (cross-site request)",
              403,
            );
          }
          if (route.kind === "raw") return await route.fetch(request, write);
          const session = await deps.store.bindWorkspace(
            { id: param(request, "workspace"), cwd: param(request, "cwd") },
            write,
          );
          return await route.fetch(request, session, write);
        } catch (error) {
          return fromError(deps.ctx, error);
        }
      },
    });
  }
}
