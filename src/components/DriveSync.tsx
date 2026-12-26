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
import { isAdminHosted } from '@/utils/adminHost';
import { Folder, FolderOpen, Link2 } from 'lucide-react';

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
        // 管理画面の中では、保存先は管理画面側に1つだけにする
        if (isAdminHosted()) return;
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
        idle:         { text: 'ドライブに接続中', cls: 'text-sub' },
        pending:      { text: '未保存の変更あり', cls: 'text-sub' },
        saving:       { text: 'ドライブに保存中…', cls: 'text-sub' },
        saved:        { text: `ドライブに保存済み ${drive.lastSavedAt}`, cls: 'text-sub' },
        error:        { text: 'ドライブの保存に失敗', cls: 'text-danger' },
        'needs-auth': { text: 'ドライブに再接続が必要', cls: 'text-warn' },
        conflict:     { text: 'ドライブで競合あり', cls: 'text-danger' },
    };
    const m = map[drive.status];
    return <span className={`shrink-0 whitespace-nowrap text-xs ${m.cls}`}>{m.text}</span>;
}

/** 自動保存が止まっているとき・他の人と競合したときの帯 */
export function DriveBanner({ drive }: { drive: DriveSync }) {
    if (!drive.configured) return null;
    if (drive.status === 'conflict' && drive.conflict) {
        const who = drive.conflict.lastModifyingUser?.me ? '別の端末' : (drive.conflict.lastModifyingUser?.displayName ? `${drive.conflict.lastModifyingUser.displayName}さん` : '他の人');
        return (
            <div className="flex shrink-0 flex-wrap items-center gap-2 bg-danger-wash px-3 py-2 text-[13px] text-danger">
                <span className="flex-1 min-w-[12rem]">{who}がドライブのファイルを更新しました。どちらを残しますか？（自動保存は止めています）</span>
                <button onClick={() => drive.resolveConflict('theirs')} className="btn btn-line">相手の変更を読み込む</button>
                <button onClick={() => drive.resolveConflict('mine')} className="btn btn-line text-danger!">自分の内容で上書き</button>
            </div>
        );
    }
    if (drive.status === 'needs-auth') {
        return (
            <div className="flex shrink-0 flex-wrap items-center gap-2 bg-warn-wash px-3 py-2 text-[13px] text-warn">
                <span className="flex-1 min-w-[12rem]">Google ドライブへの自動保存が止まっています（サインインの有効期限切れなど）。</span>
                <button onClick={drive.connect} className="btn btn-line">つなぎ直す</button>
            </div>
        );
    }
    return null;
}

/** 「会場・データ」パネルの中の設定欄 */
export function DrivePanel({ drive }: { drive: DriveSync }) {
    if (!drive.configured) {
        return (
            <div className="hint">
                <p>Google ドライブ連携は、まだ有効になっていません。</p>
                <p>
                    管理者が Google Cloud で OAuth クライアントを作り、ホスティングの環境変数に
                    <code className="mx-0.5 rounded bg-wash px-1 break-all">NEXT_PUBLIC_GOOGLE_CLIENT_ID</code>
                    <code className="mx-0.5 rounded bg-wash px-1 break-all">NEXT_PUBLIC_GOOGLE_API_KEY</code>
                    <code className="mx-0.5 rounded bg-wash px-1 break-all">NEXT_PUBLIC_GOOGLE_APP_ID</code>
                    を設定すると使えます（README 参照）。
                </p>
            </div>
        );
    }

    const s = drive.settings;
    return (
        <div className="space-y-3">
            {!drive.connected ? (
                <button onClick={drive.connect} className="btn btn-line">
                    <Link2 size={16} />Google でつなぐ
                </button>
            ) : (
                <div className="flex flex-wrap gap-2">
                    <button onClick={drive.chooseFolder} className={`btn ${s.folderId ? 'btn-line' : 'btn-primary'}`}>
                        <Folder size={16} />{s.folderId ? '保存先フォルダを変える' : '保存先フォルダを選ぶ'}
                    </button>
                    <button onClick={drive.openFromDrive} className="btn btn-line">
                        <FolderOpen size={16} />ドライブから開く
                    </button>
                    {s.folderId && (
                        <button onClick={drive.saveAsNew} className="btn btn-line">
                            別ファイルとして保存
                        </button>
                    )}
                    <button onClick={drive.disconnect} className="btn btn-quiet text-sub!">切断</button>
                </div>
            )}

            <div className="space-y-1 text-[13px]">
                <p>保存先フォルダ: <b>{s.folderName ?? (s.fileId ? '（共有されたファイル）' : '未設定')}</b></p>
                <p>
                    ファイル: <b>{s.fileName ?? '（最初の保存で作成）'}</b>
                    {drive.webViewLink && (
                        <a href={drive.webViewLink} target="_blank" rel="noreferrer" className="link ml-2">ドライブで開く</a>
                    )}
                </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
                <label className="check">
                    <input type="checkbox" checked={s.autosave} onChange={e => drive.setAutosave(e.target.checked)} />
                    変更を自動でドライブに保存
                </label>
                {drive.connected && (s.fileId || s.folderId) && (
                    <button onClick={drive.saveNow} className="btn btn-line">今すぐ保存</button>
                )}
                <DriveStatusBadge drive={drive} />
            </div>
            {drive.error && <p className="text-xs text-danger">{drive.error}</p>}

            <details className="hint">
                <summary className="font-medium text-ink">スタッフと共有するには</summary>
                <ol className="list-decimal pl-4 mt-1 space-y-0.5">
                    <li>ここで保存先フォルダを選ぶ（ファイルが自動で作られます）</li>
                    <li>Google ドライブでそのフォルダを右クリック →「共有」→ スタッフを「編集者」で追加</li>
                    <li>スタッフはこのアプリで「Google でつなぐ」→「ドライブから開く」→「共有アイテム」からファイルを選ぶ</li>
                    <li>以後はスタッフの変更も同じファイルに自動保存されます。同時に編集してぶつかったときは、どちらを残すか確認が出ます</li>
                </ol>
            </details>
        </div>
    );
}
