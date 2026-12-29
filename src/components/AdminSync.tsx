'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Booth, SaveFile } from '@/types/layout';
import { AdminHost, AdminHostError, isAdminHosted, type AdminState } from '@/utils/adminHost';
import { hasSyncChanges, syncApplicants, type Applicant } from '@/lib/seating/applicants';
import { toDocument } from '@/lib/seating/document';

/**
 * 管理画面に組み込まれたときの保存と、申込データの取り込み。
 *
 * 配置は管理画面側に1つだけあり、AI（MCP）も同じものを編集する。
 *  - 手を止めると自動で保存する
 *  - AIや別の画面の変更は、手元に未保存の変更が無ければそのまま映す
 *  - 両方で変わっていたら、どちらを残すかを聞く
 */

const AUTOSAVE_DELAY = 2500;
const POLL_INTERVAL = 15_000;

type Status = 'loading' | 'load-error' | 'saved' | 'pending' | 'saving' | 'error' | 'conflict' | 'event-changed';

interface Options {
    booths: Booth[];
    buildSaveFile: () => SaveFile;
    /** 保存先の内容を画面に映す。undoable なら「元に戻す」で戻せるようにする */
    applyRemote: (data: SaveFile, undoable: boolean) => void;
    onBoothsChange: (booths: Booth[]) => void;
    onNotice: (message: string) => void;
}

/** savedAt を除いた中身（変化があったかの比較用） */
const contentKey = (f: SaveFile) => JSON.stringify({ ...f, savedAt: undefined });
const messageOf = (e: unknown) => (e instanceof Error ? e.message : '通信に失敗しました');

export function useAdminSync({ booths, buildSaveFile, applyRemote, onBoothsChange, onNotice }: Options) {
    const [status, setStatus] = useState<Status>('loading');
    const [error, setError] = useState('');
    const [lastSavedAt, setLastSavedAt] = useState('');
    const [applicants, setApplicants] = useState<Applicant[] | null>(null);
    const [applicantsError, setApplicantsError] = useState('');
    const [loadingApplicants, setLoadingApplicants] = useState(false);

    const hostRef = useRef<AdminHost | null>(null);
    const remoteRef = useRef({ version: 0, eventId: '' });
    /** 保存先と同じだと分かっている中身。null なら、次に描かれた内容を保存先と同じとみなす */
    const syncedRef = useRef<string | null>('');
    const buildRef = useRef(buildSaveFile);
    const queueRef = useRef<Promise<unknown>>(Promise.resolve());
    const readyRef = useRef(false);
    /** 次に描かれる内容は、まだ保存先に無い（申込データから作ったばかり） */
    const freshRef = useRef(false);
    const applyRef = useRef({ applyRemote, onNotice });
    useEffect(() => { applyRef.current = { applyRemote, onNotice }; });

    /** 読み込みと保存が重ならないよう、1つずつ順に行う */
    const enqueue = useCallback(<T,>(job: () => Promise<T>): Promise<T> => {
        const next = queueRef.current.then(job, job);
        queueRef.current = next.catch(() => {});
        return next;
    }, []);

    const stamp = () => setLastSavedAt(new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }));
    const isDirty = () => syncedRef.current !== null && contentKey(buildRef.current()) !== syncedRef.current;

    const show = useCallback((state: AdminState, undoable: boolean) => {
        remoteRef.current = { version: state.version, eventId: state.eventId };
        syncedRef.current = null;
        applyRef.current.applyRemote(state.layout!, undoable);
        setStatus('saved');
        setError('');
        stamp();
    }, []);

    const save = useCallback((overwrite = false) => enqueue(async () => {
        const host = hostRef.current;
        if (!host || !readyRef.current || (!isDirty() && !overwrite)) return;
        const file = buildRef.current();
        setStatus('saving');
        try {
            if (overwrite) remoteRef.current.version = (await host.call('getState', { known: -1 })).version;
            const saved = await host.call('saveLayout', {
                layout: file, baseVersion: remoteRef.current.version, eventId: remoteRef.current.eventId,
            });
            remoteRef.current.version = saved.version;
            syncedRef.current = contentKey(file);
            setStatus(isDirty() ? 'pending' : 'saved');
            setError('');
            stamp();
        } catch (e) {
            const code = e instanceof AdminHostError ? e.code : '';
            setStatus(code === 'conflict' ? 'conflict' : code === 'event_changed' ? 'event-changed' : 'error');
            setError(messageOf(e));
            throw e;
        }
    }), [enqueue]);

    const loadApplicants = useCallback(async () => {
        const host = hostRef.current;
        if (!host) return null;
        setLoadingApplicants(true);
        setApplicantsError('');
        try {
            const r = await host.call('getApplicants', {});
            setApplicants(r.applicants);
            return r.applicants;
        } catch (e) {
            setApplicantsError(messageOf(e));
            return null;
        } finally {
            setLoadingApplicants(false);
        }
    }, []);

    /** 最初の読み込み。まだ配置が無い開催回なら、申込データから未配置の一覧をつくる */
    const open = useCallback(() => enqueue(async () => {
        const host = hostRef.current;
        if (!host) return;
        readyRef.current = false;
        setStatus('loading');
        setError('');
        try {
            await host.connect();
            const state = await host.call('getState', { known: -1 });
            if (state.layout) {
                show(state, false);
                readyRef.current = true;
                void loadApplicants();
                return;
            }
            const list = await loadApplicants();
            const empty = toDocument(null, `${state.eventName} 座席配置`.trim());
            show({ ...state, layout: { ...empty, booths: list ? syncApplicants([], list).booths : [] } }, false);
            readyRef.current = true;
            if (list?.length) {
                freshRef.current = true;
                applyRef.current.onNotice(`申込データから${list.length}件を取り込みました。「配置をつくる」から席を並べられます。`);
            }
        } catch (e) {
            if (hostRef.current !== host) return;
            setStatus('load-error');
            setError(messageOf(e));
        }
    }), [enqueue, show, loadApplicants]);

    /** ほかで変わっていないか確かめる */
    const poll = useCallback((force = false) => enqueue(async () => {
        const host = hostRef.current;
        if (!host || !readyRef.current) return;
        try {
            const { version, eventId } = remoteRef.current;
            const state = await host.call('getState', { known: force ? -1 : version });
            if (state.eventId !== eventId) { setStatus('event-changed'); return; }
            if (!state.layout || (!force && (state.unchanged || state.version === version))) return;
            if (isDirty() && !force) { setStatus('conflict'); return; }
            show(state, true);
            applyRef.current.onNotice(state.updatedBy === 'ai'
                ? `AIの変更を映しました${state.note ? `: ${state.note}` : ''}`
                : '保存されている配置を読み込みました');
        } catch {
            // 見に行けなかっただけなら騒がない。保存できないときは保存側で知らせる
        }
    }), [enqueue, show]);

    // ─── 管理画面とつなぐ ───────────────────────────────────────
    useEffect(() => {
        if (!isAdminHosted()) return;
        const host = new AdminHost({
            onReload: () => { void poll(true); },
            onFlush: async () => {
                await save();
                if (!readyRef.current) throw new Error('配置をまだ読み込めていません');
            },
        });
        hostRef.current = host;
        void open();
        return () => { host.dispose(); hostRef.current = null; };
    }, [open, poll, save]);

    // ─── 自動保存 ───────────────────────────────────────────────
    const blocked = status === 'conflict' || status === 'event-changed';
    useEffect(() => {
        buildRef.current = buildSaveFile;
        if (!readyRef.current || blocked) return;
        if (syncedRef.current === null) {
            // 保存先から映した直後の内容。ここからの変化だけを保存する
            syncedRef.current = freshRef.current ? '' : contentKey(buildSaveFile());
            freshRef.current = false;
        }
        if (!isDirty()) return;
        setStatus(s => (s === 'saving' ? s : 'pending'));
        const t = setTimeout(() => { save().catch(() => {}); }, AUTOSAVE_DELAY);
        return () => clearTimeout(t);
    }, [buildSaveFile, blocked, save]);

    // ─── ほかの変更を見に行く ───────────────────────────────────
    useEffect(() => {
        if (!isAdminHosted() || blocked) return;
        const check = () => {
            if (document.visibilityState !== 'visible') {
                // 別のタブやAIの画面へ移る前に、手元の変更を渡しておく
                save().catch(() => {});
                return;
            }
            if (isDirty()) save().catch(() => {}); else void poll();
        };
        const tick = () => {
            if (document.visibilityState !== 'visible') return;
            // 保存に失敗したままなら、つながったときに保存し直す
            if (status === 'error') save().catch(() => {}); else void poll();
        };
        const timer = setInterval(tick, POLL_INTERVAL);
        document.addEventListener('visibilitychange', check);
        window.addEventListener('focus', check);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', check);
            window.removeEventListener('focus', check);
        };
    }, [blocked, status, poll, save]);

    useEffect(() => {
        if (!isAdminHosted()) return;
        const warn = (e: BeforeUnloadEvent) => { if (readyRef.current && isDirty()) e.preventDefault(); };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, []);

    // ─── 申込データとの差 ───────────────────────────────────────
    const diff = useMemo(() => {
        const r = applicants && syncApplicants(booths, applicants);
        return r && hasSyncChanges(r) ? r : null;
    }, [applicants, booths]);

    return {
        status, error, lastSavedAt, applicants, applicantsError, loadingApplicants, diff,
        retryLoad: () => { void open(); },
        retrySave: () => { save().catch(() => {}); },
        keepMine: () => { save(true).catch(() => {}); },
        takeTheirs: () => { void poll(true); },
        refreshApplicants: () => { void loadApplicants(); },
        applyApplicants: () => {
            if (!diff) return;
            onBoothsChange(diff.booths);
            onNotice(diff.added.length ? '申込データを反映しました。新しい出展者は「未配置」にいます。' : '申込データを反映しました。');
        },
    };
}

export type AdminSync = ReturnType<typeof useAdminSync>;

/** ヘッダーに出す小さな状態表示 */
export function AdminStatusBadge({ admin }: { admin: AdminSync }) {
    const [text, cls] = ({
        loading:         ['', ''],
        'load-error':    ['', ''],
        saved:           [`保存済み ${admin.lastSavedAt}`, 'text-sub'],
        pending:         ['未保存の変更あり', 'text-sub'],
        saving:          ['保存中…', 'text-sub'],
        error:           ['保存できていません', 'text-danger'],
        conflict:        ['ほかの変更とぶつかっています', 'text-danger'],
        'event-changed': ['開催回が切り替わりました', 'text-danger'],
    } as const satisfies Record<Status, readonly [string, string]>)[admin.status];
    return <span role="status" className={`shrink-0 whitespace-nowrap text-xs ${cls}`}>{text}</span>;
}

const Strip = ({ tone, message, children }: { tone: 'danger' | 'warn' | 'info'; message: React.ReactNode; children: React.ReactNode }) => (
    <div role={tone === 'danger' ? 'alert' : undefined}
        className={`flex shrink-0 flex-wrap items-center gap-2 px-3 py-2 text-[13px] ${
            { danger: 'bg-danger-wash text-danger', warn: 'bg-warn-wash text-warn', info: 'bg-tape-wash text-ink' }[tone]}`}>
        <span className="min-w-[12rem] flex-1">{message}</span>
        {children}
    </div>
);

const listNames = (names: string[]) => names.slice(0, 5).join('、') + (names.length > 5 ? ` ほか${names.length - 5}件` : '');

/** 図面の上に出す帯。保存の問題と、申込データの変化を知らせる */
export function AdminBanner({ admin }: { admin: AdminSync }) {
    const [hidden, setHidden] = useState<AdminSync['applicants']>(null);
    const { diff } = admin;
    return (
        <>
            {admin.status === 'conflict' && (
                <Strip tone="danger" message="編集している間に、AIか別の画面が配置を変えました。どちらを残しますか？（自動保存は止めています）">
                    <button type="button" onClick={admin.takeTheirs} className="btn btn-line">相手の変更を読み込む</button>
                    <button type="button" onClick={admin.keepMine} className="btn btn-line text-danger!">自分の内容で上書き</button>
                </Strip>
            )}
            {admin.status === 'event-changed' && (
                <Strip tone="danger" message="申込先の開催回が切り替わりました。いまの開催回の配置を開き直してください。">
                    <button type="button" onClick={admin.retryLoad} className="btn btn-line">開き直す</button>
                </Strip>
            )}
            {admin.status === 'error' && (
                <Strip tone="danger" message={`保存できていません。${admin.error}`}>
                    <button type="button" onClick={admin.retrySave} className="btn btn-line">もう一度保存</button>
                </Strip>
            )}
            {admin.applicantsError && (
                <Strip tone="warn" message={`申込データを読めませんでした。${admin.applicantsError}`}>
                    <button type="button" onClick={admin.refreshApplicants} disabled={admin.loadingApplicants} className="btn btn-line">
                        {admin.loadingApplicants ? '読込中…' : '読み直す'}
                    </button>
                </Strip>
            )}
            {diff && hidden !== admin.applicants && (
                <Strip tone="info" message={(
                    <>
                        <b className="font-semibold">申込データが変わっています。</b>
                        {diff.added.length > 0 && <> 追加: {listNames(diff.added)}。</>}
                        {diff.removed.length > 0 && <> 取り消し: {listNames(diff.removed)}。</>}
                        {diff.updated.length > 0 && <> 内容の変更: {listNames(diff.updated)}。</>}
                        {diff.menus > 0 && <> 出展メニュー: {diff.menus}件。</>}
                    </>
                )}>
                    <button type="button" onClick={admin.applyApplicants} className="btn btn-primary">反映する</button>
                    <button type="button" onClick={() => setHidden(admin.applicants)} className="btn btn-quiet">あとで</button>
                </Strip>
            )}
        </>
    );
}

/** 保存先を読み終えるまで、図面を触らせない */
export function AdminLoading({ admin }: { admin: AdminSync }) {
    if (admin.status !== 'loading' && admin.status !== 'load-error') return null;
    return (
        <div className="fixed inset-0 z-50 grid place-items-center bg-white p-6 text-center text-[15px]">
            {admin.status === 'loading'
                ? <p role="status" className="text-sub">座席配置を読み込んでいます…</p>
                : (
                    <div role="alert" className="max-w-md space-y-4">
                        <p>座席配置を読み込めませんでした。<br />{admin.error}</p>
                        <button type="button" onClick={admin.retryLoad} className="btn btn-primary">もう一度読み込む</button>
                    </div>
                )}
        </div>
    );
}

/** 「会場・データ」の中の、申込データの欄 */
export function AdminApplicantsPanel({ admin }: { admin: AdminSync }) {
    const { applicants, diff } = admin;
    return (
        <section>
            <h3 className="subhead mb-1">出展者（申込データ）</h3>
            <p className="hint mb-2">
                {applicants
                    ? `申込データは${applicants.length}件です。${diff
                        ? `追加${diff.added.length}件、取り消し${diff.removed.length}件、内容の変更${diff.updated.length + diff.menus}件をまだ反映していません。`
                        : '配置に反映済みです。'}`
                    : 'スプレッドシートの「申込データ」から読み込みます。'}
                反映しても、ほかの人の席は動きません。
            </p>
            <div className="flex flex-wrap gap-2">
                {diff && <button type="button" onClick={admin.applyApplicants} className="btn btn-primary">反映する</button>}
                <button type="button" onClick={admin.refreshApplicants} disabled={admin.loadingApplicants} className="btn btn-line">
                    <RefreshCw size={16} />{admin.loadingApplicants ? '読込中…' : 'シートを読み直す'}
                </button>
            </div>
            {admin.applicantsError && <p className="mt-2 text-[13px] text-danger">{admin.applicantsError}</p>}
        </section>
    );
}
