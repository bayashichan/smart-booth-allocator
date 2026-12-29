'use client';

import React, { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Booth, PersonRef, SeatingWishes, WishKind } from '@/types/layout';
import { Dialog, Segmented } from '@/components/ui';
import NumberField from '@/components/NumberField';
import { naturalCompare } from '@/utils/layoutAlgorithm';
import { distanceToNearestOutlet } from '@/utils/drawing';
import type { Applicant } from '@/lib/seating/applicants';
import type { SeatingDocument } from '@/lib/seating/document';
import { cleanGenres, GENRE_NAMES, genresOf, groupByGenre, menuOf } from '@/lib/seating/genres';
import { powerHints, readRemarks, type RemarkNote, type Suggestion } from '@/lib/seating/remarks';
import {
    addWish, checkWishes, closeMenus, needsPartner, personFinder, REACH, refOf, removeWishes, settle, WISH_LABEL, type WishState,
} from '@/lib/seating/wishes';

/**
 * 席を決める前に見ておくこと（電源・席の希望・似たメニュー）を一覧にし、まとめて席へ反映する。
 * AI（MCP）の list_seating_needs / set_wishes / set_menu_genres / arrange_by_wishes と同じものを扱う。
 */

interface Props {
    doc: SeatingDocument;
    /** 申込データ。備考はここにしか無い。管理画面の外では null */
    applicants: Applicant[] | null;
    onBoothsChange: (booths: Booth[]) => void;
    onWishesChange: (wishes: SeatingWishes) => void;
    /** 席替えをして、結果を1〜2文で返す */
    onArrange: () => string;
    onClose: () => void;
}

type Tab = 'wishes' | 'menus' | 'power';

const isSeated = (b: Booth) => b.isPlaced !== false;
const seatText = (b: Booth | undefined) => (b && isSeated(b) ? b.seatNumber ?? '番号なし' : '席は未定');
const bySeat = (a: Booth, b: Booth) => Number(isSeated(b)) - Number(isSeated(a)) || naturalCompare(a.seatNumber ?? a.name, b.seatNumber ?? b.name);

/** 席番号の札 */
const Seat = ({ booth }: { booth: Booth | undefined }) => (
    <span className={`shrink-0 whitespace-nowrap rounded px-1.5 py-px text-[11px] font-medium tabular-nums ${booth && isSeated(booth) ? 'bg-wash text-ink' : 'bg-warn-wash text-warn'}`}>
        {seatText(booth)}
    </span>
);

const PersonSelect = ({ people, value, onChange, label, exclude }: {
    people: Booth[]; value: string; onChange: (id: string) => void; label: string; exclude?: string;
}) => (
    <select value={value} onChange={e => onChange(e.target.value)} aria-label={label} className="field w-full min-w-0">
        <option value="">{label}</option>
        {people.filter(b => b.id !== exclude).map(b => (
            <option key={b.id} value={b.id}>{b.name}{isSeated(b) && b.seatNumber ? `（${b.seatNumber}）` : ''}</option>
        ))}
    </select>
);

const KindSelect = ({ value, onChange }: { value: WishKind; onChange: (kind: WishKind) => void }) => (
    <select value={value} onChange={e => onChange(e.target.value as WishKind)} aria-label="希望の種類" className="field w-full">
        {(Object.keys(WISH_LABEL) as WishKind[]).map(k => <option key={k} value={k}>{WISH_LABEL[k]}{needsPartner(k) ? '' : 'の席にする'}</option>)}
    </select>
);

export default function SeatingNeeds({ doc, applicants, onBoothsChange, onWishesChange, onArrange, onClose }: Props) {
    const [tab, setTab] = useState<Tab>('wishes');
    const [result, setResult] = useState('');
    const people = useMemo(() => doc.booths.filter(b => !b.isEmptySlot), [doc.booths]);
    const byName = useMemo(() => [...people].sort((a, b) => a.name.localeCompare(b.name, 'ja')), [people]);
    const seated = people.some(isSeated);

    const patch = (id: string, change: Partial<Booth>) => onBoothsChange(doc.booths.map(b => (b.id === id ? { ...b, ...change } : b)));

    return (
        <Dialog side="right" width="sm:max-w-xl" title="電源・希望・メニュー" onClose={onClose}
            description="席を決めるときに気をつけたいことの一覧です。ここの内容に合わせて、まとめて席替えできます。"
            footer={(
                <div className="space-y-2">
                    {result && <p role="status" className="rounded-md bg-tape-wash px-3 py-2 text-[13px]">{result}</p>}
                    <button type="button" className="btn btn-primary w-full" disabled={!seated} onClick={() => setResult(onArrange())}>
                        希望に合わせて席替えする
                    </button>
                    <p className="hint">
                        {seated
                            ? '同じ種類の席の中で入れ替えます。席の位置と番号は変わりません。席を選んで「この席から動かさない」にした人は、そのままです。'
                            : '席はまだありません。「配置をつくる」で席をつくると、ここの内容に合わせて割り当てます。'}
                    </p>
                </div>
            )}>
            <div className="mb-4">
                <Segmented label="見る項目" value={tab} onChange={setTab} options={[
                    { value: 'wishes', label: '隣・近くの希望' }, { value: 'menus', label: '似たメニュー' }, { value: 'power', label: '電源' },
                ]} />
            </div>
            {tab === 'wishes' && <WishesTab doc={doc} applicants={applicants} people={byName} onChange={onWishesChange} />}
            {tab === 'menus' && <MenusTab doc={doc} people={people} onGenres={(id, genres) => patch(id, { genres })} onChange={onWishesChange} />}
            {tab === 'power' && (
                <PowerTab doc={doc} applicants={applicants} people={byName}
                    onPower={(b, power) => patch(b.id, { preferences: { ...b.preferences, power } })} />
            )}
        </Dialog>
    );
}

// ─── 隣・近くの希望 ──────────────────────────────────────────

const STATE: Record<WishState, [string, string]> = {
    ok: ['かなっています', 'bg-tape-wash text-tape-deep'], unmet: ['まだ', 'bg-warn-wash text-warn'],
    waiting: ['席が未定', 'bg-wash text-sub'], missing: ['出展者にいません', 'bg-danger-wash text-danger'],
};

function WishesTab({ doc, applicants, people, onChange }: {
    doc: SeatingDocument; applicants: Applicant[] | null; people: Booth[]; onChange: (wishes: SeatingWishes) => void;
}) {
    const { wishes } = doc;
    const statuses = useMemo(() => checkWishes(doc), [doc]);
    const notes = useMemo(() => readRemarks(doc.booths, applicants, wishes), [doc.booths, applicants, wishes]);
    const open = notes.filter(n => !n.done);
    const ready = open.filter(n => n.suggestions.length > 0);
    const [showDone, setShowDone] = useState(false);
    const met = statuses.filter(s => s.state === 'ok').length;

    const add = (person: PersonRef, list: Suggestion[], from = wishes) =>
        list.reduce((w, s) => addWish(w, { kind: s.kind, a: person, b: s.b }), from);

    return (
        <div className="space-y-6">
            <section>
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="subhead">備考・メモに書かれている希望{open.length > 0 && `（${open.length}件）`}</h3>
                    {ready.length > 0 && (
                        <button type="button" className="btn btn-line"
                            onClick={() => onChange(ready.reduce((w, n) => add(n.person, n.suggestions, w), wishes))}>
                            読み取った候補をまとめて登録
                        </button>
                    )}
                </div>
                <p className="hint mb-2">
                    文章から自動で読み取った候補です。読み違いもあるので、登録する前に元の文と見比べてください。
                </p>
                {open.length === 0
                    ? <p className="hint">{applicants ? '確かめていない希望はありません。' : '確かめていない希望はありません。申込データの備考は、管理画面の「座席配置」から開いたときだけ読めます。'}</p>
                    : <ul className="space-y-2">{open.map(n => <NoteCard key={n.person.key ?? n.person.name} note={n} people={people} doc={doc}
                        onAdd={list => onChange(add(n.person, list))} onSettle={() => onChange(settle(wishes, [n.person]))} />)}</ul>}
                {notes.length > open.length && (
                    <div className="mt-2">
                        <button type="button" className="link" onClick={() => setShowDone(v => !v)}>
                            確認済みの{notes.length - open.length}件を{showDone ? '閉じる' : '見る'}
                        </button>
                        {showDone && (
                            <ul className="mt-2 space-y-2">
                                {notes.filter(n => n.done).map(n => (
                                    <li key={n.person.key ?? n.person.name} className="rounded-lg border border-line px-3 py-2">
                                        <p className="text-[13px] font-medium">{n.person.name}</p>
                                        {n.texts.map(t => <p key={t.source} className="hint whitespace-pre-wrap">{t.text}</p>)}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                )}
            </section>

            <section>
                <h3 className="subhead mb-1">登録した希望{statuses.length > 0 && `（${statuses.length}件中 ${met}件かなっています）`}</h3>
                {statuses.length === 0 ? <p className="hint mb-2">まだありません。</p> : (
                    <ul className="mb-3 divide-y divide-line border-y border-line">
                        {[...statuses].sort((p, q) => Number(p.state === 'ok') - Number(q.state === 'ok')).map(({ wish, state, a, b, detail }) => (
                            <li key={wish.id} className="flex items-start gap-2 py-2">
                                <div className="min-w-0 flex-1 text-[13px] leading-relaxed">
                                    <p>
                                        <b className="font-medium">{a?.name ?? wish.a.name}</b>{a && isSeated(a) && <> <Seat booth={a} /></>}
                                        {wish.b && <> と <b className="font-medium">{b?.name ?? wish.b.name}</b>{b && isSeated(b) && <> <Seat booth={b} /></>}</>}
                                        {' を'}{WISH_LABEL[wish.kind]}{!wish.b && 'の席にする'}
                                    </p>
                                    {detail && state === 'unmet' && <p className="hint">{detail}</p>}
                                    {wish.note && <p className="hint">{wish.note}</p>}
                                </div>
                                <span className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium ${STATE[state][1]}`}>{STATE[state][0]}</span>
                                <button type="button" onClick={() => onChange(removeWishes(wishes, [wish.id]))} title="この希望を取り消す"
                                    aria-label={`${wish.a.name} の希望を取り消す`} className="btn btn-quiet btn-icon -my-2 text-sub"><X size={16} /></button>
                            </li>
                        ))}
                    </ul>
                )}
                <WishForm people={people} onAdd={(a, s) => onChange(add(a, [s]))} />
            </section>
        </div>
    );
}

function NoteCard({ note, people, doc, onAdd, onSettle }: {
    note: RemarkNote; people: Booth[]; doc: SeatingDocument; onAdd: (list: Suggestion[]) => void; onSettle: () => void;
}) {
    const [manual, setManual] = useState(false);
    const me = personFinder(doc.booths)(note.person);
    return (
        <li className="rounded-lg border border-line px-3 py-2.5">
            <p className="flex items-center gap-2 text-[13px] font-semibold"><span className="min-w-0 truncate">{note.person.name}</span><Seat booth={me} /></p>
            {note.texts.map(t => (
                <blockquote key={t.source} className="mt-1 border-l-2 border-line pl-2 text-[13px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                    <span className="hint">{t.source}: </span>{t.text}
                </blockquote>
            ))}
            {note.texts.length === 0 && <p className="hint mt-1">同じ出展名で2件の申込があります。</p>}
            <div className="mt-2 flex flex-wrap gap-2">
                {note.suggestions.map(s => (
                    <button key={`${s.kind}${s.b?.key ?? s.b?.name ?? ''}`} type="button" onClick={() => onAdd([s])}
                        className="btn btn-line min-w-0 max-w-full">
                        <Plus size={15} className="shrink-0" />
                        <span className="truncate">{s.b ? `${s.b.name} と${WISH_LABEL[s.kind]}` : `${WISH_LABEL[s.kind]}の席にする`}</span>
                    </button>
                ))}
                <button type="button" onClick={() => setManual(v => !v)} aria-expanded={manual} className="btn btn-quiet">自分で選ぶ</button>
                <button type="button" onClick={onSettle} className="btn btn-quiet text-sub">対応しない</button>
            </div>
            {manual && me && <div className="mt-2"><WishForm people={people} person={me} onAdd={(_, s) => { onAdd([s]); setManual(false); }} /></div>}
        </li>
    );
}

function WishForm({ people, person, onAdd }: { people: Booth[]; person?: Booth; onAdd: (a: PersonRef, wish: Suggestion) => void }) {
    const [a, setA] = useState('');
    const [b, setB] = useState('');
    const [kind, setKind] = useState<WishKind>('adjacent');
    const first = person ?? people.find(p => p.id === a);
    const second = people.find(p => p.id === b);
    const pair = needsPartner(kind);
    const ok = first && (!pair || (second && second.id !== first.id));
    return (
        <div className="grid grid-cols-1 gap-2 rounded-lg bg-wash p-3 sm:grid-cols-2">
            {!person && <PersonSelect people={people} value={a} onChange={setA} label="希望している人" />}
            <KindSelect value={kind} onChange={setKind} />
            {pair && <PersonSelect people={people} value={b} onChange={setB} label="相手を選ぶ" exclude={first?.id} />}
            <button type="button" disabled={!ok} className="btn btn-line sm:col-start-2" onClick={() => {
                if (!first) return;
                onAdd(refOf(first), { kind, b: pair && second ? refOf(second) : undefined });
                setA(''); setB('');
            }}><Plus size={15} />希望を登録</button>
        </div>
    );
}

// ─── 似たメニュー ────────────────────────────────────────────

const UNKNOWN = '\u0000unknown';

function MenusTab({ doc, people, onGenres, onChange }: {
    doc: SeatingDocument; people: Booth[]; onGenres: (id: string, genres: string[] | undefined) => void; onChange: (wishes: SeatingWishes) => void;
}) {
    const { wishes } = doc;
    const { groups, unknown } = useMemo(() => groupByGenre(people), [people]);
    const close = useMemo(() => closeMenus(doc), [doc]);
    const [picked, setPicked] = useState('');
    const group = groups.find(g => g.name === picked);
    const list = picked === UNKNOWN ? unknown : group?.people ?? [];
    const loose = wishes.looseGenres.includes(picked);
    const beside = close.filter(p => p.beside);
    const shown = beside.length ? beside : close;
    const hasMenu = people.some(b => menuOf(b));

    const chip = (name: string, label: string, count: number, muted = false) => (
        <button key={name} type="button" aria-pressed={picked === name} onClick={() => setPicked(picked === name ? '' : name)}
            className={`inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] ${picked === name
                ? 'border-tape bg-tape-wash font-semibold text-tape-deep' : 'border-line bg-white hover:bg-wash'} ${muted ? 'text-sub line-through' : ''}`}>
            {label}<span className="tabular-nums text-sub">{count}</span>
        </button>
    );

    return (
        <div className="space-y-6">
            <section>
                <h3 className="subhead mb-1">近くにいる、似たメニューの人</h3>
                {!people.some(isSeated) ? <p className="hint">席をつくると、ここに出ます。</p> : close.length === 0 ? <p className="hint">隣どうしにも、{wishes.separateMm / 2000}m以内にもいません。</p> : (
                    <>
                        <p className="hint mb-2">
                            {beside.length ? `隣どうしが${beside.length}組あります。` : '隣どうしはありません。'}
                            {close.length > beside.length && `隣ではないものの、近い人が${close.length - beside.length}組います。`}
                        </p>
                        <ul className="divide-y divide-line border-y border-line">
                            {shown.slice(0, 12).map(p => (
                                <li key={`${p.a.id}|${p.b.id}`} className="py-2 text-[13px] leading-relaxed">
                                    <Seat booth={p.a} /> {p.a.name} と <Seat booth={p.b} /> {p.b.name}
                                    <span className="hint block">{p.genres.join('・')}{!p.beside && `（${(p.gapMm / 1000).toFixed(1)}m）`}</span>
                                </li>
                            ))}
                        </ul>
                        {shown.length > 12 && <p className="hint mt-1">ほか{shown.length - 12}組</p>}
                    </>
                )}
                <label className="mt-3 flex items-center gap-2 text-[13px]">
                    似たメニューの人は
                    <NumberField min={1} max={20} step={0.5} value={wishes.separateMm / 1000} aria-label="離す距離（m）"
                        onCommit={n => onChange({ ...wishes, separateMm: Math.round(Math.min(20, Math.max(1, n)) * 1000) })}
                        className="field field-sm w-16 text-right" />
                    m以上離す
                </label>
            </section>

            <section>
                <h3 className="subhead mb-1">メニューの系統</h3>
                <p className="hint mb-2">
                    申込のカテゴリではなく、出展メニューの文章から分けています。系統を選ぶと、当てはまる人が出て、直せます。
                    {!hasMenu && ' いまは出展メニューをまだ読み込んでいないので、出展名だけで分けています。'}
                </p>
                <div className="flex flex-wrap gap-1.5">
                    {groups.map(g => chip(g.name, g.name, g.people.length, wishes.looseGenres.includes(g.name)))}
                    {unknown.length > 0 && chip(UNKNOWN, '分からない', unknown.length)}
                </div>
                {(group || picked === UNKNOWN) && (
                    <div className="mt-3">
                        {group && (
                            <label className="check mb-2">
                                <input type="checkbox" checked={!loose} onChange={e => onChange({
                                    ...wishes, looseGenres: e.target.checked ? wishes.looseGenres.filter(g => g !== picked) : [...wishes.looseGenres, picked],
                                })} />
                                「{picked}」の人どうしを離す
                            </label>
                        )}
                        <ul className="divide-y divide-line border-y border-line">
                            {[...list].sort(bySeat).map(b => <PersonGenres key={b.id} booth={b} onChange={genres => onGenres(b.id, genres)} />)}
                        </ul>
                    </div>
                )}
            </section>
        </div>
    );
}

function PersonGenres({ booth, onChange }: { booth: Booth; onChange: (genres: string[] | undefined) => void }) {
    const [draft, setDraft] = useState('');
    const genres = genresOf(booth);
    const add = (name: string) => { const next = cleanGenres([...genres, name]); setDraft(''); if (next.length > genres.length) onChange(next); };
    return (
        <li className="py-2.5">
            <p className="flex items-center gap-2 text-[13px] font-medium"><span className="min-w-0 truncate">{booth.name}</span><Seat booth={booth} /></p>
            {menuOf(booth) && <p className="hint line-clamp-3 whitespace-pre-wrap [overflow-wrap:anywhere]">{menuOf(booth)}</p>}
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {genres.map(g => (
                    <span key={g} className="inline-flex items-center rounded-full bg-wash pl-2.5 text-xs">
                        {g}
                        <button type="button" onClick={() => onChange(genres.filter(x => x !== g))} aria-label={`${booth.name} から「${g}」を外す`}
                            className="grid h-7 w-7 place-items-center text-sub hover:text-danger"><X size={13} /></button>
                    </span>
                ))}
                <input type="text" list="menu-genres" value={draft} placeholder="系統を足す" aria-label={`${booth.name} の系統を足す`}
                    onChange={e => {
                        // 候補から選んだときは、そのまま足す
                        if (GENRE_NAMES.includes(e.target.value) && !(e.nativeEvent as InputEvent).data) add(e.target.value); else setDraft(e.target.value);
                    }}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(draft); }}
                    onBlur={() => { if (draft.trim()) add(draft); }}
                    className="field field-sm w-32" />
                {booth.genres && <button type="button" className="link" onClick={() => onChange(undefined)}>自動に戻す</button>}
            </div>
            <datalist id="menu-genres">{GENRE_NAMES.map(g => <option key={g} value={g} />)}</datalist>
        </li>
    );
}

// ─── 電源 ────────────────────────────────────────────────────

function PowerTab({ doc, applicants, people, onPower }: {
    doc: SeatingDocument; applicants: Applicant[] | null; people: Booth[]; onPower: (b: Booth, power: boolean) => void;
}) {
    const [pick, setPick] = useState('');
    const hints = useMemo(() => powerHints(doc.booths, applicants), [doc.booths, applicants]);
    const users = people.filter(b => b.preferences.power).map(b => ({
        b, mm: isSeated(b) ? distanceToNearestOutlet(b, doc.outlets, doc.dimensions) * doc.dimensions.gridUnitMm : -1,
    })).sort((p, q) => q.mm - p.mm);
    const far = users.filter(u => u.mm !== Infinity && u.mm > REACH.power).length;

    return (
        <div className="space-y-6">
            <section>
                <h3 className="subhead mb-1">電源が必要な人（{users.length}人）</h3>
                {doc.outlets.length === 0
                    ? <p className="mb-2 rounded-md bg-warn-wash px-3 py-2 text-[13px] text-warn">コンセントの位置が図面にまだありません。「会場編集」で置くと、近い席に割り当てられます。</p>
                    : far > 0 && <p className="mb-2 rounded-md bg-warn-wash px-3 py-2 text-[13px] text-warn">{far}人は、コンセントまで{REACH.power / 1000}mより離れています。</p>}
                <ul className="divide-y divide-line border-y border-line">
                    {users.map(({ b, mm }) => (
                        <li key={b.id} className="flex items-center gap-2 py-2 text-[13px]">
                            <span className="min-w-0 flex-1 truncate font-medium">{b.name}</span>
                            <Seat booth={b} />
                            {mm >= 0 && mm !== Infinity && (
                                <span className={`w-24 shrink-0 text-right text-xs tabular-nums ${mm > REACH.power ? 'font-medium text-warn' : 'text-sub'}`}>
                                    最寄りまで{(mm / 1000).toFixed(1)}m
                                </span>
                            )}
                            <button type="button" onClick={() => onPower(b, false)} title="電源は不要にする" aria-label={`${b.name} は電源不要にする`}
                                className="btn btn-quiet btn-icon -my-2 text-sub"><X size={16} /></button>
                        </li>
                    ))}
                </ul>
                <div className="mt-2 flex gap-2">
                    <PersonSelect people={people.filter(b => !b.preferences.power)} value={pick} onChange={setPick} label="電源が必要な人を足す" />
                    <button type="button" className="btn btn-line shrink-0" disabled={!pick}
                        onClick={() => { const b = people.find(p => p.id === pick); if (b) onPower(b, true); setPick(''); }}>
                        <Plus size={15} />足す
                    </button>
                </div>
            </section>
            {hints.length > 0 && (
                <section>
                    <h3 className="subhead mb-1">電源のことを書いている人（{hints.length}人）</h3>
                    <p className="hint mb-2">コンセントのオプションは申し込んでいませんが、備考かスタッフメモに電源の話があります。</p>
                    <ul className="space-y-2">
                        {hints.map(({ person, text }) => (
                            <li key={person.id} className="rounded-lg border border-line px-3 py-2.5">
                                <p className="flex items-center gap-2 text-[13px] font-semibold"><span className="min-w-0 truncate">{person.name}</span><Seat booth={person} /></p>
                                <p className="mt-1 text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
                                <button type="button" onClick={() => onPower(person, true)} className="btn btn-line mt-2"><Plus size={15} />電源が必要な人に足す</button>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </div>
    );
}
