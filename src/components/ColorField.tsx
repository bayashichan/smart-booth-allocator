'use client';

import React, { useState } from 'react';
import { normalizeHexColor, toSwatchValue } from '@/utils/color';

interface ColorFieldProps {
    /** 現在の色（#rrggbb または #rrggbbaa） */
    value: string;
    onChange: (hex: string) => void;
    /** 欄の上に出す見出し。省略すると見出しなし */
    label?: string;
    /** 「戻す」を出す。押すと既定に戻す */
    onReset?: () => void;
    title?: string;
    className?: string;
}

/**
 * 色見本（カラーピッカー）とカラーコード入力を並べた欄。
 * ピッカーで選んでも、fabd5f のように直接打ってもよい。
 */
export default function ColorField({ value, onChange, label, onReset, title, className }: ColorFieldProps) {
    // # は欄の外に出すので、入力値には含めない
    const [draft, setDraft] = useState(value.replace(/^#/, ''));
    // 外から色が変わったとき（ピッカー操作・Undo・ファイル読込）は表示を追従させる。
    // レンダー中に前回値と比べて直す、props 同期の定石。
    const [lastValue, setLastValue] = useState(value);
    if (value !== lastValue) {
        setLastValue(value);
        setDraft(value.replace(/^#/, ''));
    }

    return (
        <div className={className}>
            {label && <span className="label mb-1!">{label}</span>}
            <div className="flex items-center gap-1.5">
                <div className="field field-sm flex min-w-0 flex-1 items-center gap-1 py-0! pl-1! focus-within:outline-2 focus-within:outline-tape">
                    <input type="color" value={toSwatchValue(value)} title={title ?? label} aria-label={`${label ?? '色'}を選ぶ`}
                        onChange={(e) => onChange(e.target.value)}
                        className="h-6 w-6 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0" />
                    <input type="text" value={draft} placeholder="ffffff" aria-label={`${label ?? '色'}のカラーコード`}
                        maxLength={9} spellCheck={false} autoComplete="off"
                        onChange={(e) => {
                            setDraft(e.target.value.replace(/^#/, ''));
                            const hex = normalizeHexColor(e.target.value);
                            if (hex) onChange(hex);
                        }}
                        // 打ちかけの不正な値は、欄を離れたら現在の色に戻す
                        onBlur={() => setDraft(value.replace(/^#/, ''))}
                        className="w-full min-w-0 bg-transparent py-1 text-[13px] outline-none" />
                </div>
                {onReset && (
                    <button type="button" onClick={onReset} title="既定に戻す" className="link shrink-0">戻す</button>
                )}
            </div>
        </div>
    );
}
