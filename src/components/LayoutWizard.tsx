'use client';

import React, { useMemo, useState } from 'react';
import { Booth, DimensionSettings, Entrance, Obstacle, Outlet } from '@/types/layout';
import NumberField from './NumberField';
import {
    groupSeatTypes,
    defaultPlacement,
    DEFAULT_TEMPLATE_OPTIONS,
    DEFAULT_ASSIGN_OPTIONS,
    type TemplateOptions,
    type AssignOptions,
    type SlotPlacement,
} from '@/utils/template';

export interface WizardSettings {
    template: TemplateOptions;
    assign: AssignOptions;
    autoAssign: boolean;
}

export interface AiProposal {
    template?: Partial<TemplateOptions>;
    assign?: Partial<AssignOptions>;
    explanation?: string;
}

interface Props {
    booths: Booth[];
    obstacles: Obstacle[];
    entrances: Entrance[];
    outlets: Outlet[];
    venueCols: number;
    venueRows: number;
    dims: DimensionSettings;
    initial?: WizardSettings;
    onCreate: (settings: WizardSettings) => void;
    onAssignOnly: (settings: WizardSettings) => void;
    onAiFree: (instruction: string, aisleMm: number) => Promise<string | void>;
    /** メモ・ラフ図（と言葉の指示）の並べ方で空席を作る */
    onSketch: (image: string | null, instruction: string, settings: WizardSettings) => Promise<void>;
    onClose: () => void;
}

const EXAMPLES = [
    'ロの字の島を4つ。ボディケアは壁沿いで、占いは奥の方にまとめて',
    '通路は広めに2m。電源が必要な人は壁のコンセントの近くに',
    '物販と飲食は入口の近く、ワークショップは島にまとめる',
];

export default function LayoutWizard({
    booths, obstacles, entrances, outlets, venueCols, venueRows, dims,
    initial, onCreate, onAssignOnly, onAiFree, onSketch, onClose,
}: Props) {
    const groups = useMemo(() => groupSeatTypes(booths, dims), [booths, dims]);
    const [template, setTemplate] = useState<TemplateOptions>(initial?.template ?? DEFAULT_TEMPLATE_OPTIONS);
    const [assign, setAssign] = useState<AssignOptions>(initial?.assign ?? DEFAULT_ASSIGN_OPTIONS);
    const [autoAssign, setAutoAssign] = useState(initial?.autoAssign ?? true);
    const [instruction, setInstruction] = useState('');
    const [aiBusy, setAiBusy] = useState<'' | 'propose' | 'free' | 'sketch'>('');
    const [sketch, setSketch] = useState<string | null>(null);

    /** メモの写真は大きいので、長辺 1600px の JPEG に縮めてから持つ */
    const loadSketch = (file: File) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new window.Image();
            img.onload = () => {
                const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
                const c = document.createElement('canvas');
                c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
                const ctx = c.getContext('2d');
                if (!ctx) return;
                ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
                ctx.drawImage(img, 0, 0, c.width, c.height);
                setSketch(c.toDataURL('image/jpeg', 0.88));
            };
            img.src = reader.result as string;
        };
        reader.readAsDataURL(file);
    };

    const askSketch = async () => {
        setAiBusy('sketch'); setAiError(''); setAiMessage('');
        try {
            await onSketch(sketch, instruction, settings());
        } catch (e) {
            setAiError(e instanceof Error ? e.message : 'メモからの配置に失敗しました');
        } finally {
            setAiBusy('');
        }
    };
    const [aiMessage, setAiMessage] = useState('');
    const [aiError, setAiError] = useState('');

    const exhibitorCount = booths.filter(b => !b.isEmptySlot).length;
    const emptySlots = booths.filter(b => b.isEmptySlot).length;
    const waiting = booths.filter(b => !b.isEmptySlot && b.isPlaced === false).length;

    const placementOf = (key: string): SlotPlacement =>
        template.placements[key] ?? defaultPlacement(groups.find(g => g.key === key)!);

    const settings = (): WizardSettings => ({
        // 表示中の置き場所（初期値を含む）を確定させて渡す
        template: { ...template, placements: Object.fromEntries(groups.map(g => [g.key, placementOf(g.key)])) },
        assign,
        autoAssign,
    });

    /** 自然言語の指示から、テンプレートと割り当ての設定を AI に提案してもらう */
    const askAi = async () => {
        if (!instruction.trim()) return;
        setAiBusy('propose'); setAiError(''); setAiMessage('');
        try {
            const res = await fetch('/api/plan-layout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    instruction,
                    venue: {
                        widthMm: venueCols * dims.gridUnitMm,
                        depthMm: venueRows * dims.gridUnitMm,
                        gridUnitMm: dims.gridUnitMm,
                        obstacles: obstacles.length,
                        entrances: entrances.length,
                        outlets: outlets.length,
                    },
                    seatTypes: groups.map(g => ({
                        key: g.key, count: g.count, widthMm: g.widthMm, depthMm: g.depthMm,
                        wallPreferred: g.wallPreferred, power: g.power,
                    })),
                    categories: [...new Set(booths.filter(b => !b.isEmptySlot).map(b => b.category))],
                    current: settings(),
                }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'AIの提案に失敗しました');
            const p = data as AiProposal;
            if (p.template) {
                setTemplate(t => ({
                    ...t,
                    ...p.template,
                    placements: { ...t.placements, ...(p.template?.placements ?? {}) },
                }));
            }
            if (p.assign) setAssign(a => ({ ...a, ...p.assign }));
            setAiMessage(p.explanation || '設定を提案しました。内容を確認して「この設定で配置をつくる」を押してください。');
        } catch (e) {
            setAiError(e instanceof Error ? e.message : 'AIの提案に失敗しました');
        } finally {
            setAiBusy('');
        }
    };

    const askAiFree = async () => {
        setAiBusy('free'); setAiError(''); setAiMessage('');
        try {
            const msg = await onAiFree(instruction, template.aisleMm);
            if (msg) setAiMessage(msg);
        } catch (e) {
            setAiError(e instanceof Error ? e.message : 'AI配置に失敗しました');
        } finally {
            setAiBusy('');
        }
    };

    const num = 'w-20 border border-gray-300 rounded px-2 py-1.5 text-sm text-right text-gray-900 bg-white';

    return (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4">
            <div className="bg-white w-full sm:max-w-xl rounded-t-2xl sm:rounded-xl shadow-2xl flex flex-col max-h-[92dvh]">
                <div className="px-4 py-3 border-b border-gray-200 shrink-0 flex items-start gap-2">
                    <div className="flex-1 min-w-0">
                        <h3 className="text-base font-bold text-gray-800">配置をつくる</h3>
                        <p className="text-xs text-gray-500 mt-0.5">
                            出展者 {exhibitorCount}件の席タイプと数から、空席の枠（ロの字の島＋壁沿い）を作ります。
                            誰をどこに置くかは、あとから席をタップして決められます。
                        </p>
                    </div>
                    <button onClick={onClose} className="w-9 h-9 shrink-0 text-gray-400 active:text-gray-700" aria-label="閉じる">✕</button>
                </div>

                <div className="px-4 py-3 overflow-y-auto space-y-4">
                    {/* ── AIへの指示 ── */}
                    <section className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-3 space-y-2">
                        <p className="text-xs font-bold text-indigo-800">✨ AIに言葉で指示する</p>
                        <textarea value={instruction} onChange={e => setInstruction(e.target.value)} rows={3}
                            placeholder="例: ロの字の島を4つ。ボディケアは壁沿い、電源が必要な人はコンセントの近くに。通路は1.8m"
                            className="w-full border border-indigo-200 rounded px-3 py-2 text-sm text-gray-900 bg-white" />
                        <div className="flex flex-wrap gap-1">
                            {EXAMPLES.map(ex => (
                                <button key={ex} onClick={() => setInstruction(ex)}
                                    className="text-[10px] px-2 py-1 rounded-full border border-indigo-200 bg-white text-indigo-700 active:bg-indigo-50 text-left">
                                    {ex}
                                </button>
                            ))}
                        </div>
                        <div className="flex flex-col sm:flex-row gap-2">
                            <button onClick={askAi} disabled={!instruction.trim() || !!aiBusy || groups.length === 0}
                                className="flex-1 h-10 rounded-lg bg-gradient-to-r from-indigo-500 to-pink-500 text-white text-sm font-bold disabled:opacity-50">
                                {aiBusy === 'propose' ? 'AIが考えています…' : 'AIに設定を提案してもらう'}
                            </button>
                            <button onClick={askAiFree} disabled={!!aiBusy || exhibitorCount === 0}
                                title="テンプレートを使わず、AIが1件ずつ位置を決めます（重なりは自動で直します）"
                                className="h-10 px-3 rounded-lg border border-indigo-300 text-indigo-700 text-xs font-bold disabled:opacity-50 bg-white">
                                {aiBusy === 'free' ? '配置中…' : 'AIに自由に並べてもらう'}
                            </button>
                        </div>
                        {/* メモ・ラフ図 */}
                        <div className="rounded border border-dashed border-indigo-300 bg-white p-2 space-y-2">
                            <p className="text-[11px] font-semibold text-indigo-800">📝 手書きメモ・ラフ図から並べ方を読み取る</p>
                            <div className="flex items-center gap-2">
                                {sketch ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img src={sketch} alt="読み込んだメモ" className="w-16 h-16 object-contain border rounded bg-gray-50 shrink-0" />
                                ) : (
                                    <div className="w-16 h-16 border rounded bg-gray-50 shrink-0 flex items-center justify-center text-[10px] text-gray-400">未選択</div>
                                )}
                                <div className="flex-1 min-w-0 flex flex-col gap-1">
                                    <label className="h-9 px-3 rounded-lg border border-indigo-300 text-indigo-700 text-xs font-bold bg-white flex items-center justify-center cursor-pointer active:bg-indigo-50">
                                        <input type="file" accept="image/*" className="hidden"
                                            onChange={e => { const f = e.target.files?.[0]; if (f) loadSketch(f); e.target.value = ''; }} />
                                        {sketch ? 'メモを選び直す' : 'メモの画像を選ぶ（写真でもOK）'}
                                    </label>
                                    {sketch && (
                                        <button onClick={() => setSketch(null)} className="text-[10px] text-gray-500 underline self-start">メモを外す</button>
                                    )}
                                </div>
                            </div>
                            <button onClick={askSketch} disabled={(!sketch && !instruction.trim()) || !!aiBusy || exhibitorCount === 0}
                                className="w-full h-10 rounded-lg bg-indigo-600 text-white text-sm font-bold disabled:opacity-50">
                                {aiBusy === 'sketch' ? 'メモを読み取っています…' : sketch ? 'メモの形で空席をつくる' : '指示の形で空席をつくる'}
                            </button>
                            <p className="text-[10px] text-gray-500">
                                上の指示欄に「島は横長に」「入口側は空ける」などの補足も書けます。席の数はシートに合わせ、重なりやはみ出しはアプリが直します。下の「自動で割り当てる」がオンなら、そのまま出展者も入れます。
                            </p>
                        </div>
                        {aiMessage && <p className="text-xs text-indigo-900 whitespace-pre-wrap bg-white rounded p-2 border border-indigo-100">{aiMessage}</p>}
                        {aiError && <p className="text-xs text-red-600">{aiError}</p>}
                        <p className="text-[10px] text-gray-500">
                            会場図の画像は「会場編集 → 下絵読込」で読み込むと、寸法と柱・壁をAIが読み取ります。取り込んだ柱や壁は、AIとテンプレートが避けて並べます。
                        </p>
                    </section>

                    {/* ── 席タイプ ── */}
                    <section>
                        <p className="text-xs font-semibold text-gray-700 mb-1.5">席タイプと置き場所（シートの「ブースサイズ」列から判定）</p>
                        {groups.length === 0 ? (
                            <p className="text-xs text-amber-700">出展者がいません。先に「⚙ 会場・データ」からシートを読み込んでください。</p>
                        ) : (
                            <div className="border border-gray-200 rounded divide-y divide-gray-100">
                                {groups.map(g => (
                                    <div key={g.key} className="flex items-center gap-2 px-2 py-1.5">
                                        <div className="flex-1 min-w-0">
                                            <p className="text-sm text-gray-900 truncate">{g.key}</p>
                                            <p className="text-[10px] text-gray-500">
                                                {g.count}席・{g.widthMm}×{g.depthMm}mm
                                                {g.power ? `・⚡${g.power}` : ''}{g.wallPreferred ? `・壁側希望${g.wallPreferred}` : ''}
                                            </p>
                                        </div>
                                        <div className="flex rounded overflow-hidden border border-gray-300 text-xs shrink-0">
                                            {(['wall', 'island'] as const).map(p => (
                                                <button key={p}
                                                    onClick={() => setTemplate(t => ({ ...t, placements: { ...t.placements, [g.key]: p } }))}
                                                    className={`px-2.5 py-1.5 ${placementOf(g.key) === p ? 'bg-gray-800 text-white' : 'bg-white text-gray-600'}`}>
                                                    {p === 'wall' ? '壁沿い' : 'ロの字島'}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>

                    {/* ── 形と寸法 ── */}
                    <section className="space-y-2">
                        <p className="text-xs font-semibold text-gray-700">島の形と通路</p>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-600">
                            <label className="flex items-center gap-1">ロの字 横
                                <NumberField value={template.islandCols} min={1} max={10} step={1} className={num.replace('w-20', 'w-14')}
                                    onCommit={n => setTemplate(t => ({ ...t, islandCols: Math.max(1, Math.min(10, Math.round(n))) }))} />卓
                            </label>
                            <label className="flex items-center gap-1">縦
                                <NumberField value={template.islandRows} min={0} max={10} step={1} className={num.replace('w-20', 'w-14')}
                                    onCommit={n => setTemplate(t => ({ ...t, islandRows: Math.max(0, Math.min(10, Math.round(n))) }))} />卓
                            </label>
                            <span className="text-[10px] text-gray-400">
                                1島 ≈ {template.islandCols * 2 + template.islandRows * 2}席（基本卓換算）
                            </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-600">
                            <label className="flex items-center gap-1">通路幅
                                <NumberField value={template.aisleMm} min={600} max={6000} step={100} className={num}
                                    onCommit={n => setTemplate(t => ({ ...t, aisleMm: Math.max(600, Math.round(n)) }))} />mm
                            </label>
                            <label className="flex items-center gap-1">壁との間（椅子）
                                <NumberField value={template.wallGapMm} min={0} max={3000} step={100} className={num}
                                    onCommit={n => setTemplate(t => ({ ...t, wallGapMm: Math.max(0, Math.round(n)) }))} />mm
                            </label>
                            <label className="flex items-center gap-1">島の内側
                                <NumberField value={template.innerMinMm} min={600} max={5000} step={100} className={num}
                                    onCommit={n => setTemplate(t => ({ ...t, innerMinMm: Math.max(600, Math.round(n)) }))} />mm
                            </label>
                            <label className="flex items-center gap-1">予備の空席
                                <NumberField value={template.spare} min={0} max={20} step={1} className={num.replace('w-20', 'w-14')}
                                    onCommit={n => setTemplate(t => ({ ...t, spare: Math.max(0, Math.round(n)) }))} />席/タイプ
                            </label>
                        </div>
                        <p className="text-[10px] text-gray-400">
                            会場 {venueCols * dims.gridUnitMm}×{venueRows * dims.gridUnitMm}mm。壁・柱・入口（前の通路も）を避けて並べます。
                            一般的な通路幅は 1.5〜2m、混雑しそうなら 2.4m 以上がおすすめです。
                        </p>
                    </section>

                    {/* ── 割り当て ── */}
                    <section className="space-y-1.5">
                        <label className="flex items-center gap-2 text-xs font-semibold text-gray-700">
                            <input type="checkbox" className="w-4 h-4" checked={autoAssign} onChange={e => setAutoAssign(e.target.checked)} />
                            作ったあと、出展者を自動で席に割り当てる
                        </label>
                        <div className={`pl-6 space-y-1 ${autoAssign ? '' : 'opacity-50'}`}>
                            {([
                                { key: 'powerNearOutlet', label: `電源が必要な人をコンセントの近くに${outlets.length ? '' : '（コンセント未登録）'}` },
                                { key: 'wallPreference', label: '壁側希望の人を壁沿い席に' },
                                { key: 'groupByCategory', label: '同じカテゴリを隣り合わせにまとめる' },
                                { key: 'keepSlotNumber', label: '席番号は配置の番号（A-01, B-01…）にする' },
                            ] as const).map(o => (
                                <label key={o.key} className="flex items-center gap-2 text-xs text-gray-700">
                                    <input type="checkbox" className="w-4 h-4" checked={assign[o.key]}
                                        onChange={e => setAssign(a => ({ ...a, [o.key]: e.target.checked }))} />
                                    {o.label}
                                </label>
                            ))}
                        </div>
                    </section>
                </div>

                <div className="px-4 py-3 border-t border-gray-200 flex flex-col sm:flex-row gap-2 shrink-0">
                    <button onClick={() => onCreate(settings())} disabled={groups.length === 0}
                        className="flex-1 h-11 bg-purple-600 text-white rounded-lg active:bg-purple-700 disabled:bg-gray-300 text-sm font-bold">
                        この設定で配置をつくる
                    </button>
                    {emptySlots > 0 && waiting > 0 && (
                        <button onClick={() => onAssignOnly(settings())}
                            className="h-11 px-3 border border-purple-300 text-purple-700 rounded-lg text-xs font-bold">
                            空席{emptySlots}に未配置{waiting}人を割り当てるだけ
                        </button>
                    )}
                </div>
                <p className="px-4 pb-3 text-[11px] text-gray-500 shrink-0">
                    ※ 作り直すと今の配置は置き換わります（「↩ 戻す」で元に戻せます）
                </p>
            </div>
        </div>
    );
}
