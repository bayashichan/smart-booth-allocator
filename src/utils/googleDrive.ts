/**
 * Google ドライブ連携（ブラウザだけで完結）。
 *
 * - サインイン: Google Identity Services のトークンクライアント
 * - フォルダ・ファイルの選択: Google Picker
 * - 権限: drive.file（このアプリで作ったファイルと、Picker で選んだファイル・フォルダだけ）
 *
 * 共有の考え方:
 *   主催者が自分のドライブのフォルダを選び、そこにレイアウトファイルが作られる。
 *   そのフォルダ（またはファイル）を Google ドライブでスタッフに「編集者」として共有すれば、
 *   スタッフはこのアプリの「ドライブから開く」でそのファイルを選ぶだけで、同じファイルを編集・自動保存できる。
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
    interface Window {
        google?: any;
        gapi?: any;
    }
}

export const GOOGLE_CLIENT_ID = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ?? '';
export const GOOGLE_API_KEY   = process.env.NEXT_PUBLIC_GOOGLE_API_KEY ?? '';
/** Google Cloud のプロジェクト番号（Picker で選んだファイルにアクセス権を付けるのに必要） */
export const GOOGLE_APP_ID    = process.env.NEXT_PUBLIC_GOOGLE_APP_ID ?? '';

export const isDriveConfigured = () => !!GOOGLE_CLIENT_ID && !!GOOGLE_API_KEY;

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const LAYOUT_MIME = 'application/json';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const loadScript = (src: string) => new Promise<void>((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) { resolve(); return; }
    const el = document.createElement('script');
    el.src = src; el.async = true; el.defer = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`${src} を読み込めませんでした`));
    document.head.appendChild(el);
});

let gisReady: Promise<void> | null = null;
let pickerReady: Promise<void> | null = null;

const ensureGis = () => {
    gisReady ??= loadScript('https://accounts.google.com/gsi/client').then(async () => {
        // 読み込み直後は google.accounts がまだ無いことがある
        for (let i = 0; i < 50 && !window.google?.accounts?.oauth2; i++) await new Promise(r => setTimeout(r, 100));
    });
    return gisReady;
};

const ensurePicker = () => {
    pickerReady ??= loadScript('https://apis.google.com/js/api.js').then(() =>
        new Promise<void>((resolve) => window.gapi.load('picker', () => resolve())));
    return pickerReady;
};

// ─── トークン ────────────────────────────────────────────────────────────

const TOKEN_KEY = 'sba:drive:token';
type StoredToken = { accessToken: string; expiresAt: number };

export const getStoredToken = (): string | null => {
    try {
        const raw = sessionStorage.getItem(TOKEN_KEY);
        if (!raw) return null;
        const t = JSON.parse(raw) as StoredToken;
        return t.expiresAt - 60_000 > Date.now() ? t.accessToken : null;
    } catch {
        return null;
    }
};

export const clearToken = () => {
    const t = getStoredToken();
    sessionStorage.removeItem(TOKEN_KEY);
    if (t) window.google?.accounts?.oauth2?.revoke?.(t, () => {});
};

/**
 * Google にサインインしてアクセストークンを得る。
 * ポップアップを開くので、必ずボタンを押した流れの中で呼ぶ。
 */
export const signIn = async (prompt: '' | 'consent' | 'select_account' = ''): Promise<string> => {
    if (!isDriveConfigured()) throw new Error('Google ドライブ連携が未設定です（管理者向けの設定が必要です）');
    await ensureGis();
    return new Promise<string>((resolve, reject) => {
        const client = window.google.accounts.oauth2.initTokenClient({
            client_id: GOOGLE_CLIENT_ID,
            scope: SCOPE,
            callback: (res: any) => {
                if (res.error || !res.access_token) {
                    reject(new Error(res.error_description || res.error || 'サインインできませんでした'));
                    return;
                }
                const stored: StoredToken = {
                    accessToken: res.access_token,
                    expiresAt: Date.now() + Number(res.expires_in ?? 3600) * 1000,
                };
                sessionStorage.setItem(TOKEN_KEY, JSON.stringify(stored));
                resolve(res.access_token);
            },
            error_callback: (err: any) => reject(new Error(err?.message || 'サインインがキャンセルされました')),
        });
        client.requestAccessToken({ prompt });
    });
};

export class DriveAuthError extends Error {}

const driveFetch = async (token: string, url: string, init: RequestInit = {}) => {
    const res = await fetch(url, {
        ...init,
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
        sessionStorage.removeItem(TOKEN_KEY);
        throw new DriveAuthError('Google のサインインが切れました。もう一度つないでください。');
    }
    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = body?.error?.message || `HTTP ${res.status}`;
        if (res.status === 404) throw new Error('ドライブのファイルが見つかりません（削除されたか、アクセス権がありません）');
        if (res.status === 403) throw new Error(`ドライブに書き込めません。共有設定で「編集者」になっているか確認してください（${msg}）`);
        throw new Error(`ドライブとの通信に失敗しました（${msg}）`);
    }
    return res;
};

// ─── Picker ──────────────────────────────────────────────────────────────

export interface PickedItem { id: string; name: string }

const openPicker = async (token: string, mode: 'folder' | 'file'): Promise<PickedItem | null> => {
    await ensurePicker();
    const gp = window.google.picker;
    return new Promise((resolve) => {
        const builder = new gp.PickerBuilder()
            .setOAuthToken(token)
            .setDeveloperKey(GOOGLE_API_KEY)
            .setLocale('ja')
            .enableFeature(gp.Feature.SUPPORT_DRIVES)
            .setCallback((data: any) => {
                const action = data[gp.Response.ACTION];
                if (action === gp.Action.PICKED) {
                    const doc = data[gp.Response.DOCUMENTS][0];
                    resolve({ id: doc[gp.Document.ID], name: doc[gp.Document.NAME] });
                } else if (action === gp.Action.CANCEL) {
                    resolve(null);
                }
            });
        if (GOOGLE_APP_ID) builder.setAppId(GOOGLE_APP_ID);

        if (mode === 'folder') {
            builder.setTitle('保存先のフォルダを選んでください');
            builder.addView(new gp.DocsView(gp.ViewId.FOLDERS)
                .setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(FOLDER_MIME));
            builder.addView(new gp.DocsView(gp.ViewId.FOLDERS)
                .setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(FOLDER_MIME).setEnableDrives(true));
        } else {
            builder.setTitle('座席配置のファイルを選んでください');
            builder.addView(new gp.DocsView(gp.ViewId.DOCS).setIncludeFolders(true).setMimeTypes(LAYOUT_MIME));
            // 共有されたファイル（他のスタッフのドライブ）
            builder.addView(new gp.DocsView(gp.ViewId.DOCS).setIncludeFolders(true).setOwnedByMe(false).setMimeTypes(LAYOUT_MIME));
            builder.addView(new gp.DocsView(gp.ViewId.DOCS).setIncludeFolders(true).setEnableDrives(true).setMimeTypes(LAYOUT_MIME));
        }
        builder.build().setVisible(true);
    });
};

export const pickFolder = (token: string) => openPicker(token, 'folder');
export const pickLayoutFile = (token: string) => openPicker(token, 'file');

// ─── ファイル操作 ────────────────────────────────────────────────────────

export interface DriveFileMeta {
    id: string;
    name: string;
    version: string;
    modifiedTime: string;
    webViewLink?: string;
    lastModifyingUser?: { displayName?: string; me?: boolean };
}

const META_FIELDS = 'id,name,version,modifiedTime,webViewLink,lastModifyingUser(displayName,me)';

export const getFileMeta = async (token: string, fileId: string): Promise<DriveFileMeta> => {
    const res = await driveFetch(token,
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=${META_FIELDS}&supportsAllDrives=true`);
    return res.json();
};

export const downloadFile = async <T = unknown>(token: string, fileId: string): Promise<T> => {
    const res = await driveFetch(token,
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
    return res.json();
};

export const createFile = async (token: string, folderId: string, name: string, content: string): Promise<DriveFileMeta> => {
    const boundary = `sba${Math.random().toString(36).slice(2)}`;
    const meta = { name, mimeType: LAYOUT_MIME, parents: [folderId] };
    const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
        `--${boundary}\r\nContent-Type: ${LAYOUT_MIME}\r\n\r\n${content}\r\n--${boundary}--`;
    const res = await driveFetch(token,
        `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=${META_FIELDS}`,
        { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    return res.json();
};

export const updateFile = async (token: string, fileId: string, content: string): Promise<DriveFileMeta> => {
    const res = await driveFetch(token,
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true&fields=${META_FIELDS}`,
        { method: 'PATCH', headers: { 'Content-Type': LAYOUT_MIME }, body: content });
    return res.json();
};

export const renameFile = async (token: string, fileId: string, name: string): Promise<DriveFileMeta> => {
    const res = await driveFetch(token,
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${META_FIELDS}`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    return res.json();
};

// ─── 設定（どのフォルダ・ファイルに保存するか） ──────────────────────────

export interface DriveSettings {
    folderId?: string;
    folderName?: string;
    fileId?: string;
    fileName?: string;
    /** 最後に読み書きしたときのファイルのバージョン（他の人の更新を見分ける） */
    version?: string;
    autosave: boolean;
}

const SETTINGS_KEY = 'sba:drive:v1';

export const loadDriveSettings = (): DriveSettings => {
    try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        if (raw) return { autosave: true, ...JSON.parse(raw) };
    } catch { /* 壊れていたら初期値 */ }
    return { autosave: true };
};

export const saveDriveSettings = (s: DriveSettings) => {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* 容量超過は無視 */ }
};
