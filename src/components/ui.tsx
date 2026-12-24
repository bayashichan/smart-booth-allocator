'use client';

import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

/** 2〜3択の切り替え */
export function Segmented<T extends string>({ value, options, onChange, label }: {
    value: T;
    options: { value: T; label: string; title?: string }[];
    onChange: (value: T) => void;
    label: string;
}) {
    return (
        <div className="seg" role="group" aria-label={label}>
            {options.map(o => (
                <button key={o.value} type="button" title={o.title}
                    aria-pressed={value === o.value} onClick={() => onChange(o.value)}>
                    {o.label}
                </button>
            ))}
        </div>
    );
}

export function CloseButton({ onClick }: { onClick: () => void }) {
    return (
        <button type="button" onClick={onClick} aria-label="閉じる" title="閉じる" className="btn btn-quiet btn-icon -mr-2 text-sub">
            <X size={18} />
        </button>
    );
}

/** パネルの見出し行 */
export function PanelHeader({ title, onClose }: { title: React.ReactNode; onClose?: () => void }) {
    return (
        <div className="flex items-center justify-between gap-2 min-h-10 mb-3">
            <h3 className="text-base font-semibold truncate">{title}</h3>
            {onClose && <CloseButton onClick={onClose} />}
        </div>
    );
}

/**
 * ダイアログ。スマホでは下から、PCでは中央（side="right" なら右端）に出す。
 * Esc と背景のタップで閉じる。
 */
export function Dialog({ title, description, onClose, children, footer, side = 'center', width = 'sm:max-w-lg' }: {
    title: string;
    description?: React.ReactNode;
    onClose: () => void;
    children: React.ReactNode;
    footer?: React.ReactNode;
    side?: 'center' | 'right';
    width?: string;
}) {
    const boxRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const before = document.activeElement as HTMLElement | null;
        boxRef.current?.focus();
        return () => before?.focus?.();
    }, []);

    const onKeyDown = (e: React.KeyboardEvent) => {
        // 開いている間は、図面側のショートカット（Delete で削除など）に届かせない
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') { onClose(); return; }
        if (e.key !== 'Tab' || !boxRef.current) return;
        // フォーカスをダイアログの中で回す
        const items = [...boxRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled):not(.hidden), select, textarea, summary',
        )].filter(el => el.offsetParent !== null);
        if (items.length === 0) return;
        const first = items[0], last = items[items.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || active === boxRef.current)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    };

    const right = side === 'right';
    return (
        <div
            className={`fixed inset-0 z-50 flex items-end justify-center bg-ink/45 ${right ? 'sm:items-stretch sm:justify-end' : 'sm:items-center sm:p-4'}`}
            onPointerDown={e => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div ref={boxRef} tabIndex={-1} onKeyDown={onKeyDown} role="dialog" aria-modal="true" aria-label={title}
                className={`flex w-full flex-col bg-white shadow-xl outline-none rounded-t-xl ${width} ${right ? 'max-h-[92dvh] sm:max-h-none sm:rounded-none' : 'max-h-[92dvh] sm:rounded-xl'}`}>
                <div className="flex shrink-0 items-start gap-2 border-b border-line px-5 py-3">
                    <div className="min-w-0 flex-1 py-1.5">
                        <h2 className="text-lg font-semibold leading-snug">{title}</h2>
                        {description && <p className="hint mt-1">{description}</p>}
                    </div>
                    <CloseButton onClick={onClose} />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
                {footer && <div className="shrink-0 border-t border-line px-5 py-3">{footer}</div>}
            </div>
        </div>
    );
}
