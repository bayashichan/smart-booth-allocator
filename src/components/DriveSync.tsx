'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { SaveFile } from '@/types/layout';
import {
    isDriveConfigured,
    getStoredToken,
    signIn,
    clearToken,
    pickFolder,
    pickLayoutFile,
    getFileMeta,
    downloadFile,
    createFile,
    updateFile,
    renameFile,
    loadDriveSettings,
    saveDriveSettings,
    DriveAuthError,
    type DriveSettings,
    type DriveFileMeta,
} from '@/utils/googleDrive';

export type DriveStatus = 'off' | 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'needs-auth' | 'conflict';

interface Options {
    buildSaveFile: () => SaveFile;
    /** ドライブから読んだ内容を画面に反映する（履歴に積むのは呼び出し側） */
    applyRemote: (data: SaveFile) => void;
    title: string;
    onTitleChange: (title: string) => void;
    onNotice: (msg: string) => void;
    /** 起動時の復元が終わったか（終わる前に自動保存しない） */
    ready: boolean;
}

const AUTOSAVE_DELAY = 4000;
const POLL_INTERVAL = 60_000;

/** savedAt を除いた中身（変化があったかの比較用） */
const contentKey = (f: SaveFile) => JSON.stringify({ ...f, savedAt: undefined });

const fileNameFor = (title: string) => `${(title || '座席配置').replace(/[\\/:*?"<>|]/g, '_')}.booth.json`;

export function useDriveSync({ buildSaveFile, applyRemote, title, onTitleChange, onNotice, ready }: Options) {
    const [settings, setSettings] = useState<DriveSettings>({ autosave: true });
    const [status, setStatus] = useState<DriveStatus>('off');
    const [connected, setConnected] = useState(false);
    const [lastSavedAt, setLastSavedAt] = useState('');
    const [error, setError] = useState('');
    const [conflict, setConflict] = useState<DriveFileMeta | null>(null);
    const [webViewLink, setWebViewLink] = useState('');

    const settingsRef = useRef(settings);
    const lastSyncedRef = useRef<string>('');
    const skipNextRef = useRef(false);
    const busyRef = useRef(false);
    const buildRef = useRef(buildSaveFile);
    buildRef.current = buildSaveFile;

    const updateSettings = useCallback((patch: Partial<DriveSettings>) => {
        const next = { ...settingsRef.current, ...patch };
        settingsRef.current = next;
        setSettings(next);
        saveDriveSettings(next);
    }, []);

    useEffect(() => {
        const s = loadDriveSettings();
        settingsRef.current = s;
        setSettings(s);
        const hasToken = !!getStoredToken();
        setConnected(hasToken);
        setStatus(s.fileId || s.folderId ? (hasToken ? 'idle' : 'needs-auth') : 'off');
    }, []);

    const stamp = () => setLastSavedAt(new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }));

    const handleError = useCallback((e: unknown) => {
        if (e instanceof DriveAuthError) {
            setConnected(false);
            setStatus('needs-auth');
            setError(e.message);
            return;
        }
        setStatus('error');
        setError(e instanceof Error ? e.message : 'ドライブとの通信に失敗しました');
    }, []);

    /** ドライブの内容を読み込んで画面に反映する */
    const loadFromDrive = useCallback(async (fileId: string, token: string, who?: string) => {
        const [meta, data] = await Promise.all([getFileMeta(token, fileId), downloadFile<SaveFile>(token, fileId)]);
        if (!data || !Array.isArray(data.booths)) throw new Error('このファイルは座席配置のデータではありません');
        skipNextRef.current = true;
        applyRemote(data);
        updateSettings({ fileId: meta.id, fileName: meta.name, version: meta.version });
        setWebViewLink(meta.webViewLink ?? '');
        setConflict(null);
        setStatus('saved');
        stamp();
        onNotice(who ? `${who}さんの変更をドライブから読み込みました` : `ドライブの「${meta.name}」を開きました`);
    }, [applyRemote, updateSettings, onNotice]);

    /** ドライブに保存する。force なら他の人の更新があっても上書きする */
    const save = useCallback(async (force = false) => {
        const s = settingsRef.current;
        if (!s.fileId && !s.folderId) return;
        const token = getStoredToken();
        if (!token) { setConnected(false); setStatus('needs-auth'); return; }
        if (busyRef.current) return;
        busyRef.current = true;
        setStatus('saving');
        setError('');
        try {
            const file = buildRef.current();
            const content = JSON.stringify(file);
            let meta: DriveFileMeta;
            if (s.fileId) {
                if (!force && s.version) {
                    const remote = await getFileMeta(token, s.fileId);
                    if (remote.version !== s.version) {
                        setConflict(remote);
                        setStatus('conflict');
                        return;
                    }
                }
                meta = await updateFile(token, s.fileId, content);
            } else {
                meta = await createFile(token, s.folderId!, fileNameFor(title), content);
                onNotice(`ドライブに「${meta.name}」を作成しました`);
            }
            lastSyncedRef.current = contentKey(file);
            updateSettings({ fileId: meta.id, fileName: meta.name, version: meta.version });
            setWebViewLink(meta.webViewLink ?? '');
            setConflict(null);
            setStatus('saved');
            stamp();
        } catch (e) {
            handleError(e);
        } finally {
            busyRef.current = false;
        }
    }, [title, updateSettings, onNotice, handleError]);

    // ─── 自動保存 ───────────────────────────────────────────────────────
    useEffect(() => {
        if (!ready) return;
        const s = settingsRef.current;
        const key = contentKey(buildSaveFile());
        if (skipNextRef.current) {
            // ドライブから読み込んだ直後の変化は保存しない
            skipNextRef.current = false;
            lastSyncedRef.current = key;
            return;
        }
        if (!s.autosave || (!s.fileId && !s.folderId) || status === 'conflict') return;
        if (key === lastSyncedRef.current) return;
        if (!getStoredToken()) { setStatus('needs-auth'); return; }
        setStatus(st => (st === 'saving' ? st : 'pending'));
        const t = setTimeout(() => { save(); }, AUTOSAVE_DELAY);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [buildSaveFile, ready, settings.autosave, settings.fileId, settings.folderId, status === 'conflict']);

    // ─── 他のスタッフの更新を確認（画面に戻ったとき・1分ごと） ──────────────
    const checkRemote = useCallback(async () => {
        const s = settingsRef.current;
        const token = getStoredToken();
        if (!s.fileId || !token || busyRef.current) return;
        try {
            const meta = await getFileMeta(token, s.fileId);
            if (!s.version || meta.version === s.version) return;
            const local = contentKey(buildRef.current());
            if (local === lastSyncedRef.current) {
                // 手元に未保存の変更が無ければ、そのまま最新を読み込む
                await loadFromDrive(s.fileId, token, meta.lastModifyingUser?.me ? undefined : meta.lastModifyingUser?.displayName);
            } else {
                setConflict(meta);
                setStatus('conflict');
            }
        } catch (e) {
            handleError(e);
        }
    }, [loadFromDrive, handleError]);

    useEffect(() => {
        const onFocus = () => { if (document.visibilityState === 'visible') checkRemote(); };
        document.addEventListener('visibilitychange', onFocus);
        window.addEventListener('focus', onFocus);
        const iv = setInterval(() => { if (document.visibilityState === 'visible') checkRemote(); }, POLL_INTERVAL);
        return () => {
            document.removeEventListener('visibilitychange', onFocus);
            window.removeEventListener('focus', onFocus);
            clearInterval(iv);
        };
    }, [checkRemote]);

    // ─── 操作 ───────────────────────────────────────────────────────────
    const run = async (fn: (token: string) => Promise<void>, prompt: '' | 'select_account' = '') => {
        setError('');
        try {
            const token = getStoredToken() ?? await signIn(prompt);
            setConnected(true);
            await fn(token);
        } catch (e) {
            handleError(e);
        }
    };

    const connect = () => run(async (token) => {
        const s = settingsRef.current;
        if (s.fileId) {
            // 前回のファイルが他の人に更新されていれば読み込む
            const meta = await getFileMeta(token, s.fileId);
            setWebViewLink(meta.webViewLink ?? '');
            if (s.version && meta.version !== s.version) {
                const local = contentKey(buildRef.current());
                if (local === lastSyncedRef.current || !lastSyncedRef.current) {
                    await loadFromDrive(s.fileId, token, meta.lastModifyingUser?.displayName);
                    return;
                }
                setConflict(meta);
                setStatus('conflict');
                return;
            }
            setStatus('idle');
            await save();
        } else {
            setStatus(s.folderId ? 'idle' : 'off');
        }
    }, 'select_account');

    const disconnect = () => {
        clearToken();
        setConnected(false);
        setStatus(settingsRef.current.fileId || settingsRef.current.folderId ? 'needs-auth' : 'off');
    };

    const chooseFolder = () => run(async (token) => {
        const folder = await pickFolder(token);
        if (!folder) return;
        // フォルダを選び直したら、そのフォルダに新しいファイルを作る
        updateSettings({ folderId: folder.id, folderName: folder.name, fileId: undefined, fileName: undefined, version: undefined });
        lastSyncedRef.current = '';
        setStatus('idle');
        onNotice(`保存先を「${folder.name}」にしました`);
        await save(true);
    });

    const openFromDrive = () => run(async (token) => {
        const file = await pickLayoutFile(token);
        if (!file) return;
        await loadFromDrive(file.id, token);
    });

    const saveAsNew = () => run(async () => {
        if (!settingsRef.current.folderId) { await chooseFolder(); return; }
        updateSettings({ fileId: undefined, fileName: undefined, version: undefined });
        await save(true);
    });

    const resolveConflict = (choice: 'theirs' | 'mine') => run(async (token) => {
        const s = settingsRef.current;
        if (!s.fileId) return;
        if (choice === 'theirs') await loadFromDrive(s.fileId, token, conflict?.lastModifyingUser?.displayName);
        else await save(true);
    });

    const rename = (name: string) => {
        onTitleChange(name);
        const s = settingsRef.current;
        const token = getStoredToken();
        if (s.fileId && token && name.trim()) {
            renameFile(token, s.fileId, fileNameFor(name))
                .then(meta => updateSettings({ fileName: meta.name, version: meta.version }))
                .catch(handleError);
        }
    };

    return {
        configured: isDriveConfigured(),
        settings, status, connected, lastSavedAt, error, conflict, webViewLink,
        connect, disconnect, chooseFolder, openFromDrive, saveAsNew, resolveConflict, rename,
        saveNow: () => run(async () => { await save(); }),
        setAutosave: (v: boolean) => updateSettings({ autosave: v }),
    };
}

export type DriveSync = ReturnType<typeof useDriveSync>;

/** ヘッダーに出す小さな状態表示 */
export function DriveStatusBadge({ drive }: { drive: DriveSync }) {
    if (!drive.configured || drive.status === 'off') return null;
    const map: Record<DriveStatus, { text: string; cls: string }> = {
        off:          { text: '', cls: '' },
        idle:         { text: '☁ ドライブ', cls: 'text-gray-500' },
        pending:      { text: '☁ 変更あり', cls: 'text-gray-500' },
        saving:       { text: '☁ 保存中…', cls: 'text-blue-600' },
        saved:        { text: `☁ 保存済み ${drive.lastSavedAt}`, cls: 'text-green-700' },
        error:        { text: '☁ 保存エラー', cls: 'text-red-600' },
        'needs-auth': { text: '☁ 要再接続', cls: 'text-amber-600' },
        conflict:     { text: '☁ 競合あり', cls: 'text-red-600' },
    };
    const m = map[drive.status];
    return <span className={`shrink-0 text-[10px] sm:text-xs font-medium whitespace-nowrap ${m.cls}`}>{m.text}</span>;
}

/** 自動保存が止まっているとき・他の人と競合したときの帯 */
export function DriveBanner({ drive }: { drive: DriveSync }) {
    if (!drive.configured) return null;
    if (drive.status === 'conflict' && drive.conflict) {
        const who = drive.conflict.lastModifyingUser?.me ? '別の端末' : (drive.conflict.lastModifyingUser?.displayName ? `${drive.conflict.lastModifyingUser.displayName}さん` : '他の人');
        return (
            <div className="text-xs bg-red-50 border border-red-200 text-red-800 rounded-lg px-2 py-1.5 flex flex-wrap items-center gap-2">
                <span className="flex-1 min-w-[12rem]">{who}がドライブのファイルを更新しました。どちらを残しますか？（自動保存は止めています）</span>
                <button onClick={() => drive.resolveConflict('theirs')} className="h-8 px-2 rounded bg-white border border-red-300 font-bold">相手の変更を読み込む</button>
                <button onClick={() => drive.resolveConflict('mine')} className="h-8 px-2 rounded bg-red-600 text-white font-bold">自分の内容で上書き</button>
            </div>
        );
    }
    if (drive.status === 'needs-auth') {
        return (
            <div className="text-xs bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-2 py-1.5 flex flex-wrap items-center gap-2">
                <span className="flex-1 min-w-[12rem]">Google ドライブへの自動保存が止まっています（サインインの有効期限切れなど）。</span>
                <button onClick={drive.connect} className="h-8 px-3 rounded bg-amber-600 text-white font-bold">つなぎ直す</button>
            </div>
        );
    }
    return null;
}

/** 「⚙ 会場・データ」パネルの中の設定欄 */
export function DrivePanel({ drive, title }: { drive: DriveSync; title: string }) {
    const [draftTitle, setDraftTitle] = useState(title);
    // 外から名前が変わったら（ドライブから開いたときなど）入力欄も合わせる
    const [prevTitle, setPrevTitle] = useState(title);
    if (title !== prevTitle) { setPrevTitle(title); setDraftTitle(title); }

    if (!drive.configured) {
        return (
            <div className="text-[11px] text-gray-500 space-y-1">
                <p>Google ドライブ連携は、まだ有効になっていません。</p>
                <p>
                    管理者が Google Cloud で OAuth クライアントを作り、ホスティングの環境変数に
                    <code className="bg-gray-100 px-1 rounded mx-0.5">NEXT_PUBLIC_GOOGLE_CLIENT_ID</code>
                    <code className="bg-gray-100 px-1 rounded mx-0.5">NEXT_PUBLIC_GOOGLE_API_KEY</code>
                    <code className="bg-gray-100 px-1 rounded mx-0.5">NEXT_PUBLIC_GOOGLE_APP_ID</code>
                    を設定すると使えます（README 参照）。
                </p>
            </div>
        );
    }

    const s = drive.settings;
    const btn = 'h-10 px-3 rounded text-sm font-bold shrink-0';
    return (
        <div className="space-y-2">
            {!drive.connected ? (
                <button onClick={drive.connect} className={`${btn} bg-white border border-gray-300 text-gray-800 active:bg-gray-100 flex items-center gap-2`}>
                    <span className="text-base">🟢</span> Google でつなぐ
                </button>
            ) : (
                <div className="flex flex-wrap gap-2">
                    <button onClick={drive.chooseFolder} className={`${btn} bg-blue-600 text-white active:bg-blue-700`}>
                        📁 {s.folderId ? '保存先フォルダを変える' : '保存先フォルダを選ぶ'}
                    </button>
                    <button onClick={drive.openFromDrive} className={`${btn} border border-gray-300 text-gray-700 active:bg-gray-100`}>
                        📂 ドライブから開く
                    </button>
                    {s.folderId && (
                        <button onClick={drive.saveAsNew} className={`${btn} border border-gray-300 text-gray-700 active:bg-gray-100`}>
                            ＋ 別ファイルとして保存
                        </button>
                    )}
                    <button onClick={drive.disconnect} className="h-10 px-2 text-xs text-gray-500 underline">切断</button>
                </div>
            )}

            <div className="text-xs text-gray-700 space-y-1">
                <p>保存先フォルダ: <b>{s.folderName ?? (s.fileId ? '（共有されたファイル）' : '未設定')}</b></p>
                <p>
                    ファイル: <b>{s.fileName ?? '（最初の保存で作成）'}</b>
                    {drive.webViewLink && (
                        <a href={drive.webViewLink} target="_blank" rel="noreferrer" className="ml-2 text-blue-600 underline">ドライブで開く</a>
                    )}
                </p>
            </div>

            <label className="flex items-center gap-2 text-xs text-gray-600">
                名前
                <input type="text" value={draftTitle} placeholder="例: 2027春 癒しフェス"
                    onChange={e => setDraftTitle(e.target.value)}
                    onBlur={() => { if (draftTitle !== title) drive.rename(draftTitle); }}
                    onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                    className="flex-1 min-w-0 border border-gray-300 rounded px-2 py-1.5 text-sm text-gray-900 bg-white" />
            </label>

            <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-xs text-gray-700">
                    <input type="checkbox" className="w-4 h-4" checked={s.autosave} onChange={e => drive.setAutosave(e.target.checked)} />
                    変更を自動でドライブに保存
                </label>
                {drive.connected && (s.fileId || s.folderId) && (
                    <button onClick={drive.saveNow} className="h-8 px-3 rounded border border-gray-300 text-xs text-gray-700 active:bg-gray-100">今すぐ保存</button>
                )}
                <DriveStatusBadge drive={drive} />
            </div>
            {drive.error && <p className="text-[11px] text-red-600">{drive.error}</p>}

            <details className="text-[11px] text-gray-500">
                <summary className="cursor-pointer text-gray-600">スタッフと共有するには</summary>
                <ol className="list-decimal pl-4 mt-1 space-y-0.5">
                    <li>ここで保存先フォルダを選ぶ（ファイルが自動で作られます）</li>
                    <li>Google ドライブでそのフォルダを右クリック →「共有」→ スタッフを「編集者」で追加</li>
                    <li>スタッフはこのアプリで「Google でつなぐ」→「📂 ドライブから開く」→「共有アイテム」からファイルを選ぶ</li>
                    <li>以後はスタッフの変更も同じファイルに自動保存されます。同時に編集してぶつかったときは、どちらを残すか確認が出ます</li>
                </ol>
            </details>
        </div>
    );
}
