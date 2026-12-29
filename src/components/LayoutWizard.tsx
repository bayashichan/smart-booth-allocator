'use client';

import React, { useMemo, useState } from 'react';
import { Booth, DimensionSettings, Entrance, Obstacle, Outlet } from '@/types/layout';
import NumberField from './NumberField';
import { Dialog, Segmented } from './ui';
import { ImagePlus } from 'lucide-react';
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
    /** 作り方。設定の数字から / 言葉で / 手書きメモから */
    const [method, setMethod] = useState<'settings' | 'words' | 'sketch'>('settings');
    /** 言葉で頼むとき、AI に何をしてもらうか */
    const [wordsTask, setWordsTask] = useState<'propose' | 'sketch' | 'free'>('propose');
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
            await onSketch(method === 'sketch' ? sketch : null, instruction, settings());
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
            setAiMessage(p.explanation || '設定を提案しました。内容を確かめて「この設定でつくる」を押してください。');
            setMethod('settings');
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

    const runWords = () => {
        if (wordsTask === 'propose') askAi();
        else if (wordsTask === 'free') askAiFree();
        else askSketch();
    };

    const busyLabel = { propose: 'AIが考えています…', free: 'AIが並べています…', sketch: 'AIが読み取っています…' };
    const noExhibitors = exhibitorCount === 0;

    const primary = {
        settings: { label: 'この設定でつくる', run: () => onCreate(settings()), disabled: groups.length === 0 },
        words: {
            label: { propose: '設定を提案してもらう', sketch: '言葉の形で空席をつくる', free: 'AIに並べてもらう' }[wordsTask],
            run: runWords,
            disabled: noExhibitors || (wordsTask !== 'free' && !instruction.trim()),
        },
        sketch: { label: 'メモの形で空席をつくる', run: askSketch, disabled: noExhibitors || !sketch },
    }[method];

    const numbers: { label: string; value: number; min: number; max: number; step: number; set: (n: number) => Partial<TemplateOptions> }[] = [
        { label: '島の横（卓）', value: template.islandCols, min: 1, max: 10, step: 1, set: n => ({ islandCols: Math.max(1, Math.min(10, Math.round(n))) }) },
        { label: '島の縦（卓）', value: template.islandRows, min: 0, max: 10, step: 1, set: n => ({ islandRows: Math.max(0, Math.min(10, Math.round(n))) }) },
        { label: '予備の空席（席/タイプ）', value: template.spare, min: 0, max: 20, step: 1, set: n => ({ spare: Math.max(0, Math.round(n)) }) },
        { label: '通路の幅（mm）', value: template.aisleMm, min: 600, max: 6000, step: 100, set: n => ({ aisleMm: Math.max(600, Math.round(n)) }) },
        { label: '壁との間（mm）', value: template.wallGapMm, min: 0, max: 3000, step: 100, set: n => ({ wallGapMm: Math.max(0, Math.round(n)) }) },
        { label: '島の内側（mm）', value: template.innerMinMm, min: 600, max: 5000, step: 100, set: n => ({ innerMinMm: Math.max(600, Math.round(n)) }) },
    ];

    return (
        <Dialog title="配置をつくる" width="sm:max-w-xl" onClose={onClose}
            description={noExhibitors ? undefined : `出展者${exhibitorCount}件の席タイプと数に合わせて、空席を並べます。`}
            footer={(
                <div className="space-y-2">
                    <div className="flex flex-col gap-2 sm:flex-row">
                        <button type="button" onClick={primary.run} disabled={primary.disabled || !!aiBusy} className="btn btn-primary min-h-11 flex-1">
                            {aiBusy ? busyLabel[aiBusy] : primary.label}
                        </button>
                        {method === 'settings' && emptySlots > 0 && waiting > 0 && (
                            <button type="button" onClick={() => onAssignOnly(settings())} className="btn btn-line min-h-11">
                                いまの空席に{waiting}人を割り当てるだけ
                            </button>
                        )}
                    </div>
                    {!(method === 'words' && wordsTask === 'propose') && (
                        <p className="hint">いまの配置は置き換わります。「元に戻す」で戻せます。</p>
                    )}
                </div>
            )}>
            <div className="space-y-6">
                {noExhibitors && (
                    <p className="rounded-md bg-warn-wash px-3 py-2 text-[13px] text-warn">
                        出展者がまだいません。先に「会場・データ」からシートを読み込んでください。
                    </p>
                )}

                <Segmented label="作り方" value={method} onChange={v => { setMethod(v); setAiError(''); setAiMessage(''); }}
                    options={[
                        { value: 'settings', label: '設定でつくる' },
                        { value: 'words', label: '言葉で頼む' },
                        { value: 'sketch', label: '手書きメモから' },
                    ]} />

                {aiError && <p role="alert" className="rounded-md bg-danger-wash px-3 py-2 text-[13px] text-danger">{aiError}</p>}
                {aiMessage && <p role="status" className="whitespace-pre-wrap rounded-md bg-tape-wash px-3 py-2 text-[13px]">{aiMessage}</p>}

                {method === 'sketch' && (
                    <section>
                        <label className={`btn btn-line w-full ${sketch ? '' : 'min-h-32! flex-col border-dashed!'}`}>
                            <input type="file" accept="image/*" className="hidden"
                                onChange={e => { const f = e.target.files?.[0]; if (f) loadSketch(f); e.target.value = ''; }} />
                            <ImagePlus size={sketch ? 16 : 24} />
                            {sketch ? '別の画像に替える' : 'メモやラフ図の写真を選ぶ'}
                        </label>
                        {sketch && (
                            <div className="mt-3">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src={sketch} alt="読み込んだメモ" className="max-h-56 w-full rounded-md border border-line bg-wash object-contain" />
                                <button type="button" onClick={() => setSketch(null)} className="link mt-2">メモを外す</button>
                            </div>
                        )}
                        <p className="hint mt-2">席の数はシートに合わせます。重なりやはみ出しはアプリが直します。</p>
                    </section>
                )}

                {method !== 'settings' && (
                    <section>
                        <label>
                            <span className="subhead mb-1.5 block">{method === 'sketch' ? '補足（任意）' : 'どう並べたいか'}</span>
                            <textarea value={instruction} onChange={e => setInstruction(e.target.value)} rows={4}
                                placeholder={method === 'sketch'
                                    ? '例: 島は横長に。入口側は空ける'
                                    : '例: ロの字の島を4つ。ボディケアは壁沿い、電源が必要な人はコンセントの近くに。通路は1.8m'}
                                className="field block w-full" />
                        </label>
                        {method === 'words' && !instruction && (
                            <div className="mt-2">
                                <p className="hint">書き方の例（選ぶと入ります）</p>
                                <ul className="mt-1 divide-y divide-line border-y border-line">
                                    {EXAMPLES.map(ex => (
                                        <li key={ex}>
                                            <button type="button" onClick={() => setInstruction(ex)}
                                                className="w-full px-1 py-2 text-left text-[13px] hover:bg-wash active:bg-wash">{ex}</button>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </section>
                )}

                {method === 'words' && (
                    <fieldset className="space-y-3">
                        <legend className="subhead mb-2">AIに頼むこと</legend>
                        {([
                            { v: 'propose', label: '設定を提案してもらう', hint: '島の形や通路の幅を決めてもらい、確かめてからつくります。' },
                            { v: 'sketch', label: '言葉のとおりの形で空席をつくる', hint: '「コの字に」「斜めに2列」など、決まった形にない並べ方のとき。' },
                            { v: 'free', label: '出展者ごとに自由に並べてもらう', hint: '空席をつくらず、1件ずつ位置を決めます。重なりは自動で直します。' },
                        ] as const).map(o => (
                            <label key={o.v} className="check">
                                <input type="radio" name="words-task" checked={wordsTask === o.v} onChange={() => setWordsTask(o.v)} />
                                <span>
                                    <span className="block font-medium">{o.label}</span>
                                    <span className="hint block">{o.hint}</span>
                                </span>
                            </label>
                        ))}
                    </fieldset>
                )}

                {method === 'settings' && groups.length > 0 && (
                    <section>
                        <h3 className="subhead mb-1.5">席タイプごとの置き場所</h3>
                        <ul className="divide-y divide-line border-y border-line">
                            {groups.map(g => (
                                <li key={g.key} className="flex items-center gap-3 py-2">
                                    <div className="min-w-0 flex-1">
                                        <p className="truncate text-sm font-medium">{g.key}<span className="ml-2 tabular-nums">{g.count}席</span></p>
                                        <p className="hint tabular-nums">
                                            {[
                                                `${g.widthMm}×${g.depthMm}mm`,
                                                g.power ? `電源${g.power}` : '',
                                                g.wallPreferred ? `壁側希望${g.wallPreferred}` : '',
                                            ].filter(Boolean).join('、')}
                                        </p>
                                    </div>
                                    <Segmented label={`${g.key}の置き場所`} value={placementOf(g.key)}
                                        onChange={p => setTemplate(t => ({ ...t, placements: { ...t.placements, [g.key]: p } }))}
                                        options={[{ value: 'wall', label: '壁沿い' }, { value: 'island', label: 'ロの字の島' }]} />
                                </li>
                            ))}
                        </ul>
                    </section>
                )}

                {method === 'settings' && (
                    <section>
                        <h3 className="subhead mb-2">島の形と通路</h3>
                        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                            {numbers.map(f => (
                                <label key={f.label}>
                                    <span className="label">{f.label}</span>
                                    <NumberField value={f.value} min={f.min} max={f.max} step={f.step} className="field w-full"
                                        onCommit={n => setTemplate(t => ({ ...t, ...f.set(n) }))} />
                                </label>
                            ))}
                        </div>
                        <p className="hint mt-2">
                            1つの島は約{template.islandCols * 2 + template.islandRows * 2}席です。通路は1.5〜2m、混みそうなら2.4m以上が目安です。壁・柱・入口の前は避けて並べます。
                        </p>
                    </section>
                )}

                {!(method === 'words' && wordsTask !== 'sketch') && (
                    <section>
                        <label className="check font-semibold">
                            <input type="checkbox" checked={autoAssign} onChange={e => setAutoAssign(e.target.checked)} />
                            続けて、出展者を席に割り当てる
                        </label>
                        {autoAssign ? (
                            <div className="mt-2.5 space-y-2 pl-6">
                                {([
                                    { key: 'powerNearOutlet', label: `電源が必要な人をコンセントの近くに${outlets.length ? '' : '（コンセントが未登録です）'}` },
                                    { key: 'wallPreference', label: '壁側希望の人を壁沿いの席に' },
                                    { key: 'groupByCategory', label: '同じカテゴリを隣どうしに' },
                                    { key: 'followWishes', label: '登録した席の希望（隣・近く・離すなど）に合わせて' },
                                    { key: 'separateMenus', label: '似たメニューの人は離して' },
                                    { key: 'keepSlotNumber', label: '席番号を配置順（A-01、B-01…）に付け直す' },
                                ] as const).map(o => (
                                    <label key={o.key} className="check">
                                        <input type="checkbox" checked={assign[o.key]}
                                            onChange={e => setAssign(a => ({ ...a, [o.key]: e.target.checked }))} />
                                        {o.label}
                                    </label>
                                ))}
                            </div>
                        ) : (
                            <p className="hint mt-1 pl-6">空席だけをつくります。あとから席を選んで、誰を置くか決められます。</p>
                        )}
                    </section>
                )}
            </div>
        </Dialog>
    );
}
