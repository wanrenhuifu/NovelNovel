/** 面板里复用的小部件与兜底工具。 */
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";

export function formatWords(words: number): string {
  if (words >= 100000000) return `${(words / 100000000).toFixed(2)} 亿字`;
  if (words >= 10000) return `${(words / 10000).toFixed(1)} 万字`;
  return `${String(words)} 字`;
}

/** 落盘 JSON 是给人手改的：类型只是断言，渲染前一律走这里兜底 */
export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asArray<T>(value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is T => typeof item === "object" && item !== null);
}

export function Section({
  title,
  right,
  children,
  className,
}: {
  title: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <section className={`nnv-section${className === undefined ? "" : ` ${className}`}`}>
      <div className="nnv-section-head">
        <span className="nnv-section-title">{title}</span>
        <span className="nnv-spacer" />
        {right}
      </div>
      {children}
    </section>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <label className="nnv-field">
      <span className="nnv-field-label">{label}</span>
      {children}
      {hint === undefined ? null : <span className="nnv-field-hint">{hint}</span>}
    </label>
  );
}

/** 二次确认的删除按钮：第一次点只变成"确认删除"，第二次才真的调 onConfirm */
export function ConfirmButton({
  label = "删除",
  confirmLabel = "确认删除",
  onConfirm,
  disabled = false,
  className = "nnv-act",
}: {
  label?: string;
  confirmLabel?: string;
  onConfirm: () => void;
  disabled?: boolean;
  className?: string;
}): ReactNode {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return undefined;
    const timer = window.setTimeout(() => {
      setConfirming(false);
    }, 5000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [confirming]);
  if (!confirming) {
    return (
      <button
        type="button"
        className={className}
        disabled={disabled}
        onClick={() => {
          setConfirming(true);
        }}
      >
        {label}
      </button>
    );
  }
  return (
    <span className="nnv-confirm">
      <button
        type="button"
        className={className}
        data-danger="true"
        disabled={disabled}
        onClick={() => {
          setConfirming(false);
          onConfirm();
        }}
      >
        {confirmLabel}
      </button>
      <button
        type="button"
        className={className}
        onClick={() => {
          setConfirming(false);
        }}
      >
        取消
      </button>
    </span>
  );
}

export function EmptyPanel({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
}): ReactNode {
  return (
    <div className="nnv-center">
      <span className="nnv-center-title">{title}</span>
      {hint === undefined ? null : <span className="nnv-hint">{hint}</span>}
      {action}
    </div>
  );
}

/** 一个小的"标签 + 删除"行，用于词条/预设/技能/资料源的列表 */
export function ListRow({
  title,
  meta,
  actions,
  selected = false,
  onClick,
}: {
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  selected?: boolean;
  onClick?: () => void;
}): ReactNode {
  return (
    <div
      className="nnv-row nnv-row-plain"
      data-selected={selected}
      role={onClick === undefined ? undefined : "button"}
      tabIndex={onClick === undefined ? undefined : -1}
      onClick={onClick}
    >
      <span className="nnv-row-main">
        <span className="nnv-row-title">{title}</span>
        {meta === undefined ? null : <span className="nnv-row-meta">{meta}</span>}
      </span>
      {actions === undefined ? null : <span className="nnv-row-actions">{actions}</span>}
    </div>
  );
}

export function SaveBar({
  busy,
  dirty,
  onSave,
  label = "保存",
  children,
}: {
  busy: boolean;
  dirty: boolean;
  onSave: () => void;
  label?: string;
  children?: ReactNode;
}): ReactNode {
  return (
    <div className="nnv-edit-actions">
      <span className="nnv-hint">
        {dirty ? "有未保存的改动" : "已保存"}
        {busy ? " · 提交中…" : ""}
      </span>
      <span className="nnv-spacer" />
      {children}
      <Button
        size="sm"
        disabled={busy || !dirty}
        onClick={() => {
          if (busy || !dirty) return;
          onSave();
        }}
      >
        {label}
      </Button>
    </div>
  );
}
