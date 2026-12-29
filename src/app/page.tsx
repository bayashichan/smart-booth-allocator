'use client';

import React, { useState, useRef, useEffect, useCallback, useMemo, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import {
  Booth,
  Obstacle,
  Entrance,
  TextLabel,
  SaveFile,
  DimensionSettings,
  CategoryColorMap,
  LegendConfig,
  Outlet,
  DrawingMode,
  DrawingSettings,
  DEFAULT_DRAWING,
  DEFAULT_DIMENSIONS,
  DEFAULT_BACKGROUND_COLOR,
  DEFAULT_BOOTH_FONT_SIZE,
  DEFAULT_LEGEND,
  DEFAULT_WISHES,
  SeatingWishes,
} from '@/types/layout';
import {
  fetchSheet,
  guessMapping,
  buildBooths,
  mergeBooths,
  MAPPING_FIELDS,
  UNUSED_COLUMN,
  type ColumnMapping,
  type ImportMode,
  type SheetData,
} from '@/utils/csvParser';
import { autoLayout } from '@/utils/layoutAlgorithm';
import NumberField from '@/components/NumberField';
import { useDriveSync, DrivePanel, DriveBanner, DriveStatusBadge } from '@/components/DriveSync';
import { useAdminSync, AdminApplicantsPanel, AdminBanner, AdminLoading, AdminStatusBadge } from '@/components/AdminSync';
import { isAdminHosted } from '@/utils/adminHost';
import { Dialog, Segmented } from '@/components/ui';
import { Database, FileDown, FolderOpen, ListChecks, Share2, Shapes, X } from 'lucide-react';
import LayoutWizard, { type WizardSettings } from '@/components/LayoutWizard';
import SeatingNeeds from '@/components/SeatingNeeds';
import { toDocument } from '@/lib/seating/document';
import { arrangeByWishes, assignWaiting, wishScore } from '@/lib/seating/operations';
import { closeMenus } from '@/lib/seating/wishes';
import { generateTemplate, repairLayout, type AssignOptions, generateFromLines, groupSeatTypes, type SeatLine } from '@/utils/template';
import { getBoothSizeMm, getObstacleGridBounds, getEntranceGridBounds } from '@/utils/boothGeometry';

/** 大きな配列でも落ちないよう分割して base64 化する */
function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** URL に入れてもエスケープされない base64url（+/= を使わない）にする */
function toBase64Url(base64: string): string {
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** base64url も旧形式の標準 base64 も受け取れるように整える */
function fromBase64Url(encoded: string): string {
  // URLSearchParams は + をスペースにデコードするため、元の + に戻す（旧URL対策）
  const s = encoded.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/');
  return s + '='.repeat((4 - (s.length % 4)) % 4);
}

async function encodeLayout(data: SaveFile): Promise<string> {
  const json = JSON.stringify(data);
  if (typeof CompressionStream !== 'undefined') {
    const stream = new CompressionStream('gzip');
    const writer = stream.writable.getWriter();
    writer.write(new TextEncoder().encode(json));
    writer.close();
    const buf = await new Response(stream.readable).arrayBuffer();
    return toBase64Url(bytesToBase64(new Uint8Array(buf)));
  }
  return toBase64Url(btoa(encodeURIComponent(json)));
}

async function decodeLayout(encoded: string): Promise<SaveFile> {
  const fixed = fromBase64Url(encoded);
  const binary = atob(fixed);
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  if (typeof DecompressionStream !== 'undefined' && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new DecompressionStream('gzip');
    const writer = stream.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const buf = await new Response(stream.readable).arrayBuffer();
    return JSON.parse(new TextDecoder().decode(buf));
  }
  return JSON.parse(decodeURIComponent(atob(fixed)));
}

const CanvasArea = dynamic(() => import('@/components/CanvasArea'), {
  ssr: false,
  loading: () => <div className="p-10 text-center text-sub">エディタを読み込み中...</div>,
});

/** 共有する配置から、申込データとの紐づけ（スタッフメモなどの控えを含む）と、運営だけが見る席の希望を外す */
const forSharing = (file: SaveFile): SaveFile => ({
  ...file,
  wishes: undefined,
  booths: file.booths.map(b => ({
    ...b, applicantKey: undefined, applicant: undefined, menu: undefined, genres: undefined, fixed: undefined,
  })),
});

/** アドレス欄を、いま開いている配置に合わせる。管理画面の中では組み込みの印（?host=admin）を消さない */
const showPath = (path: string, method: 'pushState' | 'replaceState' = 'replaceState') => {
  if (!isAdminHosted()) window.history[method]({}, '', path);
};

const noSubscription = () => () => {};

const MAX_HISTORY  = 100;
const STORAGE_KEY  = 'sba:autosave:v2';
// これを超えたら共有用の短縮ID保存に切り替える。
// 8KB を超えるとリクエスト行がホスティング側のヘッダ上限に触れることがあるため、
// 余裕を見た実用上限。
const MAX_DATA_URL_LEN = 8000;

type Snapshot = {
  booths: Booth[];
  obstacles: Obstacle[];
  entrances: Entrance[];
  textLabels: TextLabel[];
  venue: { cols: number; rows: number };
  dims: DimensionSettings;
  categoryColors: CategoryColorMap;
  backgroundColor: string;
  legend: LegendConfig;
  seatFontSize: number;
  outlets: Outlet[];
  drawing: DrawingSettings;
  wishes: SeatingWishes;
};

type ChangeOptions = { coalesceKey?: string };

/** 四隅のバミリ（床の位置決めテープ）と、その中のテーブル */
function LogoMark() {
  return (
    <svg viewBox="0 0 32 32" className="h-8 w-8 shrink-0 max-sm:hidden" role="img" aria-label="Smart Booth Allocator">
      <path d="M3 11V3h8M21 3h8v8M29 21v8h-8M11 29H3v-8" fill="none" stroke="#12b57c" strokeWidth="4" />
      <rect x="9" y="11" width="14" height="10" fill="#20272b" />
    </svg>
  );
}

/** 配置の名前。その場で書き換えられる */
function TitleField({ title, onCommit }: { title: string; onCommit: (title: string) => void }) {
  const [draft, setDraft] = useState(title);
  const [prev, setPrev] = useState(title);
  if (title !== prev) { setPrev(title); setDraft(title); }
  return (
    <input type="text" value={draft} placeholder="名称未設定の配置" aria-label="配置の名前" title="配置の名前"
      onChange={e => setDraft(e.target.value)}
      onBlur={() => { if (draft !== title) onCommit(draft); }}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
      className="h-10 w-full min-w-0 max-w-sm flex-1 truncate rounded-md px-2 text-[15px] font-semibold placeholder:text-sub hover:bg-wash focus:bg-white" />
  );
}

export default function Home() {
  // 管理画面に組み込まれているとき、保存と出展者の取り込みは管理画面を通す
  const hosted = useSyncExternalStore(noSubscription, isAdminHosted, () => false);

  const [csvUrl, setCsvUrl]   = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState('');
  const [notice, setNotice]   = useState('');

  const [booths, setBooths] = useState<Booth[]>([
    { id: '1', name: 'サンプルA', size: 1.0, category: '物販', preferences: { wall: true },  x: 2, y: 2, rotation: 0, isPlaced: true },
    { id: '2', name: 'サンプルB', size: 2.0, category: '飲食', preferences: { wall: false }, x: 8, y: 2, rotation: 0, isPlaced: true },
  ]);
  const [obstacles,  setObstacles]  = useState<Obstacle[]>([]);
  const [entrances,  setEntrances]  = useState<Entrance[]>([]);
  const [textLabels, setTextLabels] = useState<TextLabel[]>([]);
  const [mode,       setMode]       = useState<'booth' | 'venue'>('booth');

  // 会場サイズ・寸法（アプリ全体の基準値）
  const [layoutCols, setLayoutCols] = useState(50);
  const [layoutRows, setLayoutRows] = useState(50);
  const [dims, setDims] = useState<DimensionSettings>(DEFAULT_DIMENSIONS);
  const [categoryColors, setCategoryColors] = useState<CategoryColorMap>({});
  const [backgroundColor, setBackgroundColor] = useState(DEFAULT_BACKGROUND_COLOR);
  const [legend, setLegend] = useState<LegendConfig>(DEFAULT_LEGEND);
  const [seatFontSize, setSeatFontSize] = useState(DEFAULT_BOOTH_FONT_SIZE);
  const [venueInputMode, setVenueInputMode] = useState<'grid' | 'mm'>('grid');
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [drawing, setDrawing] = useState<DrawingSettings>(DEFAULT_DRAWING);
  const [drawingMode, setDrawingMode] = useState<DrawingMode>('staff');
  const [wishes, setWishes] = useState<SeatingWishes>(DEFAULT_WISHES);
  const [isNeedsOpen, setIsNeedsOpen] = useState(false);
  const [layoutTitle, setLayoutTitle] = useState('');
  const [isWizardOpen, setIsWizardOpen] = useState(false);
  const [wizardSettings, setWizardSettings] = useState<WizardSettings | undefined>(undefined);

  const [shareUrl, setShareUrl] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [loadInput, setLoadInput] = useState('');
  const [isPanelOpen, setIsPanelOpen] = useState(false);
  const [savedAt, setSavedAt] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  // スプレッドシート取り込み（列の対応づけダイアログ用）
  const [sheetData, setSheetData] = useState<SheetData | null>(null);
  const [mapping, setMapping]     = useState<ColumnMapping | null>(null);
  const [importMode, setImportMode]       = useState<ImportMode>('merge');
  const [removeMissing, setRemoveMissing] = useState(true);

  // ─── Undo / Redo ─────────────────────────────────────────────────────────
  const historyRef = useRef<Snapshot[]>([]);
  const redoRef    = useRef<Snapshot[]>([]);
  const stateRef   = useRef<Snapshot>({
    booths, obstacles, entrances, textLabels,
    venue: { cols: layoutCols, rows: layoutRows },
    dims, categoryColors, backgroundColor, legend, seatFontSize, outlets, drawing, wishes,
  });
  const isRestoringRef = useRef(false);
  const lastCoalesceRef = useRef<{ key: string; at: number } | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  useEffect(() => {
    stateRef.current = {
      booths, obstacles, entrances, textLabels,
      venue: { cols: layoutCols, rows: layoutRows },
      dims, categoryColors, backgroundColor, legend, seatFontSize, outlets, drawing, wishes,
    };
  }, [booths, obstacles, entrances, textLabels, layoutCols, layoutRows, dims, categoryColors,
      backgroundColor, legend, seatFontSize, outlets, drawing, wishes]);

  const applySnapshot = (s: Snapshot) => {
    isRestoringRef.current = true;
    setBooths(s.booths);
    setObstacles(s.obstacles);
    setEntrances(s.entrances);
    setTextLabels(s.textLabels);
    setLayoutCols(s.venue.cols);
    setLayoutRows(s.venue.rows);
    setDims(s.dims);
    setCategoryColors(s.categoryColors);
    setBackgroundColor(s.backgroundColor);
    setLegend(s.legend);
    setSeatFontSize(s.seatFontSize);
    setOutlets(s.outlets);
    setDrawing(s.drawing);
    setWishes(s.wishes);
    isRestoringRef.current = false;
  };

  /**
   * 変更前の状態を履歴に積む。
   * coalesceKey が同じ変更が短時間に連続した場合（カラーピッカーのドラッグ、
   * テキスト入力など）は1つの操作としてまとめ、履歴が埋まらないようにする。
   */
  const snapshot = useCallback((opts?: ChangeOptions) => {
    if (isRestoringRef.current) return;
    const now = Date.now();
    const key = opts?.coalesceKey;
    if (key) {
      const last = lastCoalesceRef.current;
      if (last && last.key === key && now - last.at < 1500) {
        lastCoalesceRef.current = { key, at: now };
        return; // 直前の履歴にまとめる
      }
      lastCoalesceRef.current = { key, at: now };
    } else {
      lastCoalesceRef.current = null;
    }
    historyRef.current = [...historyRef.current.slice(-(MAX_HISTORY - 1)), stateRef.current];
    redoRef.current = [];
    setCanUndo(true);
    setCanRedo(false);
  }, []);

  const handleUndo = useCallback(() => {
    if (historyRef.current.length === 0) return;
    const prev = historyRef.current[historyRef.current.length - 1];
    historyRef.current = historyRef.current.slice(0, -1);
    redoRef.current = [...redoRef.current, stateRef.current];
    lastCoalesceRef.current = null;
    applySnapshot(prev);
    setCanUndo(historyRef.current.length > 0);
    setCanRedo(true);
  }, []);

  const handleRedo = useCallback(() => {
    if (redoRef.current.length === 0) return;
    const next = redoRef.current[redoRef.current.length - 1];
    redoRef.current = redoRef.current.slice(0, -1);
    historyRef.current = [...historyRef.current, stateRef.current];
    lastCoalesceRef.current = null;
    applySnapshot(next);
    setCanUndo(true);
    setCanRedo(redoRef.current.length > 0);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 入力中は履歴操作を横取りしない
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      e.preventDefault();
      if (e.shiftKey) handleRedo(); else handleUndo();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  // 履歴付き setter（CanvasArea へ渡す）
  const setBoothsH = useCallback((v: Booth[], opts?: ChangeOptions) => {
    snapshot(opts); setBooths(v);
  }, [snapshot]);

  const setObstaclesH = useCallback((v: Obstacle[], opts?: ChangeOptions) => {
    snapshot(opts); setObstacles(v);
  }, [snapshot]);

  const setEntrancesH = useCallback((v: Entrance[], opts?: ChangeOptions) => {
    snapshot(opts); setEntrances(v);
  }, [snapshot]);

  const setTextLabelsH = useCallback((v: TextLabel[], opts?: ChangeOptions) => {
    snapshot(opts); setTextLabels(v);
  }, [snapshot]);

  const setCategoryColorsH = useCallback((v: CategoryColorMap) => {
    snapshot({ coalesceKey: 'category-colors' }); setCategoryColors(v);
  }, [snapshot]);

  const setBackgroundColorH = useCallback((v: string) => {
    snapshot({ coalesceKey: 'background-color' }); setBackgroundColor(v);
  }, [snapshot]);

  const setLegendH = useCallback((v: LegendConfig, opts?: ChangeOptions) => {
    snapshot(opts); setLegend(v);
  }, [snapshot]);

  const setSeatFontSizeH = useCallback((v: number) => {
    snapshot({ coalesceKey: 'booth-font-size' }); setSeatFontSize(v);
  }, [snapshot]);

  const setOutletsH = useCallback((v: Outlet[], opts?: ChangeOptions) => {
    snapshot(opts); setOutlets(v);
  }, [snapshot]);

  const setDrawingH = useCallback((v: DrawingSettings, opts?: ChangeOptions) => {
    snapshot(opts); setDrawing(v);
  }, [snapshot]);

  const setWishesH = useCallback((v: SeatingWishes, opts?: ChangeOptions) => {
    snapshot(opts); setWishes(v);
  }, [snapshot]);

  const buildSaveFile = useCallback((): SaveFile => ({
    version: 5,
    title: layoutTitle || undefined,
    outlets,
    drawing,
    savedAt: new Date().toISOString(),
    booths, obstacles, textLabels,
    entrances,
    venue: { cols: layoutCols, rows: layoutRows },
    dimensions: dims,
    categoryColors,
    backgroundColor,
    legend,
    boothFontSize: seatFontSize,
    wishes,
  }), [booths, obstacles, entrances, textLabels, layoutCols, layoutRows, dims, categoryColors,
       backgroundColor, legend, seatFontSize, outlets, drawing, wishes, layoutTitle]);

  const applySaveFile = useCallback((data: SaveFile) => {
    if (data.booths)     setBooths(data.booths);
    if (data.obstacles)  setObstacles(data.obstacles);
    if (data.textLabels) setTextLabels(data.textLabels);
    // 入口は v4 から。古いデータには無いので空にする。
    setEntrances(data.entrances ?? []);
    if (data.venue) {
      setLayoutCols(data.venue.cols);
      setLayoutRows(data.venue.rows);
    }
    if (data.dimensions)     setDims({ ...DEFAULT_DIMENSIONS, ...data.dimensions });
    if (data.categoryColors) setCategoryColors(data.categoryColors);
    // 背景色・凡例は v3 から。古いデータは既定値のままにする。
    setBackgroundColor(data.backgroundColor ?? DEFAULT_BACKGROUND_COLOR);
    const nextLegend = { ...DEFAULT_LEGEND, ...(data.legend ?? {}) };
    // 倍率が壊れたデータでも凡例が消えないようにする
    setLegend({
      ...nextLegend,
      scale: Number.isFinite(nextLegend.scale) && nextLegend.scale > 0 ? nextLegend.scale : 1,
    });
    setSeatFontSize(data.boothFontSize ?? DEFAULT_BOOTH_FONT_SIZE);
    // v5 から。コンセントと図面の描き分け設定。
    setOutlets(data.outlets ?? []);
    setDrawing({
      ...DEFAULT_DRAWING,
      ...(data.drawing ?? {}),
      customerList: { ...DEFAULT_DRAWING.customerList, ...(data.drawing?.customerList ?? {}) },
      staffList: { ...DEFAULT_DRAWING.staffList, ...(data.drawing?.staffList ?? {}) },
    });
    setWishes({ ...DEFAULT_WISHES, ...data.wishes });
    setLayoutTitle(data.title ?? '');
  }, []);

  // ─── 起動時: URL パラメータ or 自動保存の復元 ─────────────────────────────
  const hasRestoredRef = useRef(false);
  useEffect(() => {
    if (hasRestoredRef.current) return;
    hasRestoredRef.current = true;
    if (isAdminHosted()) return;

    const params  = new URLSearchParams(window.location.search);
    const encoded = params.get('data');
    const id      = params.get('id');

    if (!encoded && !id) {
      // 共有URLでなければ自動保存から復元
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const data = JSON.parse(raw) as SaveFile;
          applySaveFile(data);
          setNotice('前回の続きを復元しました');
        }
      } catch {
        /* 壊れた自動保存は無視 */
      }
      return;
    }

    (async () => {
      setLoading(true);
      try {
        let data: SaveFile;
        if (encoded) {
          data = await decodeLayout(encoded);
        } else {
          const res = await fetch(`/api/layouts/${id}`);
          if (!res.ok) throw new Error();
          data = await res.json();
        }
        applySaveFile(data);
      } catch {
        setError('レイアウトデータの読み込みに失敗しました。URLが正しいか確認してください。');
      } finally {
        setLoading(false);
      }
    })();
  }, [applySaveFile]);

  // ─── Google ドライブ自動保存 ──────────────────────────────────────────────
  const [restored, setRestored] = useState(false);
  useEffect(() => { setRestored(true); }, []);
  const applyRemote = useCallback((data: SaveFile) => {
    snapshot();
    applySaveFile(data);
    showPath('/');
  }, [snapshot, applySaveFile]);
  const drive = useDriveSync({
    buildSaveFile,
    applyRemote,
    title: layoutTitle,
    onTitleChange: setLayoutTitle,
    onNotice: setNotice,
    ready: restored,
  });

  // ─── 管理画面への保存と、申込データの取り込み ─────────────────────────────
  const applyAdmin = useCallback((data: SaveFile, undoable: boolean) => {
    if (undoable) snapshot();
    applySaveFile(data);
  }, [snapshot, applySaveFile]);
  const admin = useAdminSync({
    booths, buildSaveFile, applyRemote: applyAdmin, onBoothsChange: setBoothsH, onNotice: setNotice,
  });

  // ─── 自動保存（localStorage） ─────────────────────────────────────────────
  useEffect(() => {
    if (!hasRestoredRef.current || isAdminHosted()) return;
    const t = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(buildSaveFile()));
        setSavedAt(new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }));
      } catch {
        /* 容量超過などは無視（明示保存で回避してもらう） */
      }
    }, 800);
    return () => clearTimeout(t);
  }, [buildSaveFile]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), Math.min(20000, Math.max(4000, notice.length * 90)));
    return () => clearTimeout(t);
  }, [notice]);

  // ─── URL / ID から読み込む ────────────────────────────────────────────────
  const handleLoadFromUrl = async () => {
    const raw = loadInput.trim();
    if (!raw) return;

    setLoading(true);
    setError('');
    try {
      let data: SaveFile;
      let newUrl = '';
      try {
        const parsed  = new URL(raw);
        const encoded = parsed.searchParams.get('data');
        const id      = parsed.searchParams.get('id');
        if (encoded) {
          data = await decodeLayout(encoded);
          newUrl = raw;
        } else if (id) {
          const res = await fetch(`/api/layouts/${id}`);
          if (!res.ok) throw new Error();
          data = await res.json();
          newUrl = `/?id=${id}`;
        } else {
          throw new Error();
        }
      } catch {
        const res = await fetch(`/api/layouts/${raw}`);
        if (!res.ok) throw new Error();
        data = await res.json();
        newUrl = `/?id=${raw}`;
      }
      snapshot();
      applySaveFile(data);
      showPath(newUrl, 'pushState');
      setLoadInput('');
      setNotice('レイアウトを読み込みました');
    } catch {
      setError('読み込みに失敗しました。URLまたはIDを確認してください。');
    } finally {
      setLoading(false);
    }
  };

  // ─── スプレッドシート読み込み（取得 → 列の対応づけ → 取り込み） ───────────
  const handleFetchSheet = async () => {
    if (!csvUrl) return;
    setLoading(true);
    setError('');
    try {
      const data = await fetchSheet(csvUrl);
      setSheetData(data);
      setMapping(guessMapping(data));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'スプレッドシートの読み込みに失敗しました');
    } finally {
      setLoading(false);
    }
  };

  const importPreview = sheetData && mapping ? buildBooths(sheetData.rows, mapping) : [];
  // 差分マージの結果はプレビューと取り込みの両方で使う
  const mergePreview = sheetData && mapping && importMode === 'merge'
    ? mergeBooths(booths, importPreview, { removeMissing })
    : null;

  const handleImportSheet = () => {
    if (!sheetData || !mapping) return;
    const imported = buildBooths(sheetData.rows, mapping);
    if (imported.length === 0) {
      setError('取り込める行がありませんでした。「出展者名」か「座席番号」の列を指定してください。');
      return;
    }
    snapshot();
    if (importMode === 'merge') {
      // 既存の配置を保ったまま、シートの内容で更新・追加する
      const result = mergeBooths(booths, imported, { removeMissing });
      setBooths(result.booths);
      const parts = [`更新 ${result.updated}件`, `追加 ${result.added}件`];
      if (result.removed) parts.push(`削除 ${result.removed}件`);
      if (result.kept)    parts.push(`シートに無い ${result.kept}件は据え置き`);
      setNotice(
        `${parts.join(' / ')}。配置済みのブースはそのままです。`
        + (result.added > 0 ? ' 追加分は未配置トレイにあります。' : ''),
      );
    } else {
      // 位置は決めず、すべて「未配置」としてトレイに入れる。
      // 並べるのは「自動配置」かトレイからのタップで行う。
      setBooths(imported);
      setNotice(`${imported.length}件を読み込みました。「自動配置」か未配置トレイから配置してください。`);
    }
    setSheetData(null);
    setMapping(null);
    setIsPanelOpen(false);
  };

  // ─── 自動配置 ─────────────────────────────────────────────────────────────
  const handleAutoLayout = () => {
    snapshot();
    setBooths(autoLayout(booths, layoutRows, layoutCols, dims));
  };

  // ─── 配置テンプレート（空席の枠を作る → 割り当て） ─────────────────────
  const venueForLayout = { cols: layoutCols, rows: layoutRows, obstacles, entrances };

  /** 空席に割り当てる。登録した席の希望と、メニューの系統にも合わせる */
  const assignTo = (list: Booth[], options: AssignOptions) => assignWaiting(toDocument({ ...buildSaveFile(), booths: list }), options);

  // ─── 電源・希望・メニューの一覧 ───────────────────────────────────────────
  const needsDoc = useMemo(() => (isNeedsOpen ? toDocument(buildSaveFile()) : null), [isNeedsOpen, buildSaveFile]);
  const handleArrange = (): string => {
    // 席をつくるときの設定で切っていても、このボタンは希望とメニューに合わせるためのもの
    const options = { ...wizardSettings?.assign, followWishes: true, separateMenus: true };
    const { doc, moves } = arrangeByWishes(toDocument(buildSaveFile()), options);
    const { ok, total } = wishScore(doc);
    const close = closeMenus(doc).filter(p => p.beside).length;
    const now = [total ? `席の希望は${total}件中${ok}件かなっています。` : '', close ? `似たメニューの隣どうしが${close}組残っています。` : ''].join('');
    if (!moves.length) return `入れ替えで良くなるところはありません。${now}`;
    setBoothsH(doc.booths);
    return `${moves.length}人の席を替えました。${now}「元に戻す」で前の席に戻せます。`;
  };

  const handleCreateTemplate = (settings: WizardSettings) => {
    setWizardSettings(settings);
    const res = generateTemplate(booths, venueForLayout, dims, settings.template);
    let next = res.booths;
    let msg = `空席を作りました（壁沿い ${res.wallSlots}席 / ロの字島 ${res.islandCount}つ・${res.islandSlots}席）。`;
    if (res.overflow) msg += ` 会場に入りきらない ${res.overflow}席は未配置です。通路幅や島の形を見直してください。`;
    if (settings.autoAssign) {
      const a = assignTo(next, settings.assign);
      next = a.booths;
      msg += ` ${a.assigned}人を割り当てました。`;
      if (a.left) msg += ` 席が足りず ${a.left}人が未配置です。`;
    } else {
      msg += ' 席をタップして、誰を置くか選んでください。';
    }
    snapshot();
    setBooths(next);
    setNotice(msg);
    setIsWizardOpen(false);
  };

  const handleAssignOnly = (settings: WizardSettings) => {
    setWizardSettings(settings);
    const a = assignTo(booths, settings.assign);
    snapshot();
    setBooths(a.booths);
    setNotice(`${a.assigned}人を空席に割り当てました。${a.left ? ` ${a.left}人は合う席が無く未配置です。` : ''}`);
    setIsWizardOpen(false);
  };

  // ─── メモ・ラフ図（または言葉）の並べ方で空席を作る ─────────────────────
  const handleSketch = async (image: string | null, instruction: string, settings: WizardSettings) => {
    setWizardSettings(settings);
    const u = dims.gridUnitMm;
    const res = await fetch('/api/sketch-layout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image, instruction,
        venue: { widthMm: layoutCols * u, depthMm: layoutRows * u },
        seatTypes: groupSeatTypes(booths, dims).map(g => ({ key: g.key, count: g.count, widthMm: g.widthMm, depthMm: g.depthMm })),
        obstacles: obstacles.map(o => {
          const r = getObstacleGridBounds(o);
          return { x: Math.round(r.x * u), y: Math.round(r.y * u), w: Math.round(r.w * u), h: Math.round(r.h * u), type: o.type };
        }),
        entrances: entrances.map(e => {
          const r = getEntranceGridBounds(e);
          return { x: Math.round(r.x * u), y: Math.round(r.y * u), w: Math.round(r.w * u), h: Math.round(r.h * u) };
        }),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'メモからの配置に失敗しました');
    const r = generateFromLines(booths, venueForLayout, dims, data.lines as SeatLine[], settings.template.spare);
    let next = r.booths;
    let msg = `${image ? 'メモ' : '指示'}の形で空席を ${r.placed}席 作りました。`;
    if (r.moved) msg += ` 重なりやはみ出しを ${r.moved}席 直しました。`;
    if (r.overflow) msg += ` ${r.overflow}席は置き場所が無く未配置です。`;
    if (settings.autoAssign) {
      const a = assignTo(next, settings.assign);
      next = a.booths;
      msg += ` ${a.assigned}人を割り当てました。`;
      if (a.left) msg += ` ${a.left}人が未配置です。`;
    }
    if (data.explanation) msg += `\nAI: ${data.explanation}`;
    snapshot();
    setBooths(next);
    setNotice(msg);
    setIsWizardOpen(false);
  };

  // ─── AI 自由配置（重なりはアプリ側で直す） ─────────────────────────────
  const handleAiFree = async (instruction: string, aisleMm: number): Promise<string> => {
    setError('');
    const target = booths.filter(b => !b.isEmptySlot);
    const response = await fetch('/api/generate-layout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instruction,
        aisleMm,
        width: layoutCols,
        height: layoutRows,
        gridUnitMm: dims.gridUnitMm,
        obstacles: obstacles.map(o => {
          const r = getObstacleGridBounds(o);
          return { x: r.x, y: r.y, w: r.w, h: r.h, type: o.type };
        }),
        entrances: entrances.map(e => {
          const r = getEntranceGridBounds(e);
          return { x: r.x, y: r.y, w: r.w, h: r.h };
        }),
        outlets: outlets.map(o => ({ x: o.x, y: o.y })),
        booths: target.map(b => {
          const { width, depth } = getBoothSizeMm(b, dims);
          return {
            id: b.id, name: b.name, seat: b.seatNumber, category: b.category, type: b.boothType,
            w: Math.round((width / dims.gridUnitMm) * 100) / 100,
            h: Math.round((depth / dims.gridUnitMm) * 100) / 100,
            wall: b.preferences.wall, power: !!b.preferences.power,
            nearEntrance: !!b.preferences.nearEntrance, chairs: b.chairs,
          };
        }),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'AI配置に失敗しました');
    const list: { id: string; x: number; y: number; rotation?: number }[] = data.placements ?? [];
    const byId = new Map(list.map(p => [p.id, p]));
    const rot = (r?: number): Booth['rotation'] => ([0, 90, 180, 270].includes(Number(r)) ? Number(r) : 0) as Booth['rotation'];
    // AI 配置では空席の枠は使わないので外す
    const placed = target.map(b => {
      const p = byId.get(b.id);
      return p && Number.isFinite(p.x) && Number.isFinite(p.y)
        ? { ...b, x: Math.round(p.x * 2) / 2, y: Math.round(p.y * 2) / 2, rotation: rot(p.rotation), isPlaced: true }
        : { ...b, isPlaced: false };
    });
    const fixed = repairLayout(placed, venueForLayout, dims);
    snapshot();
    setBooths(fixed.booths);
    const parts = [data.explanation || 'AIが配置しました。'];
    if (fixed.moved) parts.push(`重なり・はみ出しのあった ${fixed.moved}件は近くの空いている場所へ移しました。`);
    const unplaced = fixed.booths.filter(b => b.isPlaced === false).length;
    if (unplaced) parts.push(`${unplaced}件は置き場所が無く未配置です。`);
    const msg = parts.join('\n');
    setNotice(msg.split('\n')[0]);
    return msg;
  };

  // ─── 共有URLを作る ────────────────────────────────────────────────────────
  const handleShare = async () => {
    setIsSaving(true);
    setError('');
    try {
      const file = forSharing(buildSaveFile());
      const encoded = await encodeLayout(file);

      if (encoded.length <= MAX_DATA_URL_LEN) {
        const path = `/?data=${encoded}`;
        setShareUrl(`${window.location.origin}${path}`);
        showPath(path);
        return;
      }

      // データが大きい場合は短縮ID保存にフォールバック
      const res = await fetch('/api/layouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(file),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const reason = typeof err.error === 'string' && /not configured|KV/i.test(err.error)
          ? '保存先データベースが未設定です'
          : (err.error || '短縮ID保存に失敗しました');
        throw new Error(
          `レイアウトが大きく共有URLに収まりません（${reason}）。「会場・データ」の「ファイルに保存」を使ってください。`,
        );
      }
      const { id } = await res.json();
      setShareUrl(`${window.location.origin}/?id=${id}`);
      showPath(`/?id=${id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '共有URLの作成に失敗しました');
    } finally {
      setIsSaving(false);
    }
  };

  // ─── ファイルに保存 / ファイルから読み込む ────────────────────────────────
  // 共有URLは長さの上限があり、短縮ID保存はデータベースが要る。
  // 大きなレイアウトでも確実に残せるよう、JSON ファイルでも入出力できるようにする。
  const handleSaveFile = () => {
    try {
      const blob = new Blob([JSON.stringify(buildSaveFile(), null, 2)], { type: 'application/json' });
      const url  = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `booth-layout-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setNotice('レイアウトをファイルに保存しました');
    } catch {
      setError('ファイルの保存に失敗しました');
    }
  };

  const handleOpenFile = async (file: File) => {
    try {
      const data = JSON.parse(await file.text()) as SaveFile;
      if (!Array.isArray(data.booths)) throw new Error('not a layout file');
      snapshot();
      applySaveFile(data);
      // 共有URLで開いていた場合、リロードで古い状態に戻らないよう ?data= を外す
      showPath('/');
      setIsPanelOpen(false);
      setNotice('ファイルからレイアウトを読み込みました');
    } catch {
      setError('ファイルを読み込めませんでした。このアプリで保存した .json を選んでください。');
    }
  };

  const copyShareUrl = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setNotice('URLをコピーしました');
    } catch {
      setNotice('コピーできませんでした。URLを長押しして選択してください。');
    }
  };

  // 会場サイズ（マス）と寸法(mm)の許容範囲
  const clampCols = (n: number) => Math.min(500, Math.max(1, Math.round(n)));
  const clampMm   = (n: number) => Math.max(10, Math.round(n));

  // mm ⇔ マス 変換は共通の 1マス寸法を使う。
  // 端数は 1マス単位に丸めるため、確定後の値が入力値と一致しないことがある
  // （例: 1マス450mm で 1000mm → 2マス = 900mm）。
  const setVenueWidthMm = (mm: number) => setLayoutCols(clampCols(mm / dims.gridUnitMm));
  const setVenueDepthMm = (mm: number) => setLayoutRows(clampCols(mm / dims.gridUnitMm));

  return (
    <main className="flex h-[100dvh] flex-col overflow-hidden bg-white">
      {/* ── ヘッダー ─────────────────────────────────────────────────── */}
      <header className="flex h-14 shrink-0 items-center gap-1.5 border-b border-line px-2 lg:gap-2 lg:px-3">
        {!hosted && <LogoMark />}
        <TitleField title={layoutTitle} onCommit={hosted ? setLayoutTitle : drive.rename} />

        <div className="ml-auto flex shrink-0 items-center gap-1 lg:gap-2">
          {hosted && <AdminStatusBadge admin={admin} />}
          <span className="hidden text-xs text-sub lg:inline">
            {hosted ? null : drive.configured && drive.status !== 'off'
              ? <DriveStatusBadge drive={drive} />
              : savedAt && `この端末に保存済み ${savedAt}`}
          </span>
          <button type="button" onClick={() => setIsPanelOpen(true)} aria-label="会場・データ" title="会場の広さ、シートの読み込み、保存"
            className="btn btn-quiet max-lg:btn-icon">
            <Database size={18} /><span className="hidden lg:inline">会場・データ</span>
          </button>
          <button type="button" onClick={() => setIsNeedsOpen(true)} aria-label="希望・メニュー" title="電源が必要な人、隣・近くの希望、似たメニューの一覧"
            className="btn btn-quiet max-lg:btn-icon">
            <ListChecks size={18} /><span className="hidden lg:inline">希望・メニュー</span>
          </button>
          <button type="button" onClick={handleShare} disabled={isSaving} aria-label="共有" title="共有URLをつくる"
            className="btn btn-quiet max-lg:btn-icon">
            <Share2 size={18} /><span className="hidden lg:inline">{isSaving ? '作成中…' : '共有'}</span>
          </button>
          <button type="button" onClick={() => setIsWizardOpen(true)} className="btn btn-primary">
            <Shapes size={17} className="max-lg:hidden" />配置をつくる
          </button>
        </div>
      </header>

      {hosted ? <><AdminLoading admin={admin} /><AdminBanner admin={admin} /></> : <DriveBanner drive={drive} />}

      {needsDoc && (
        <SeatingNeeds doc={needsDoc} applicants={hosted ? admin.applicants : null}
          onBoothsChange={setBoothsH} onWishesChange={setWishesH} onArrange={handleArrange} onClose={() => setIsNeedsOpen(false)} />
      )}

      {/* ── 会場・データ ─────────────────────────────────────────────── */}
      {isPanelOpen && (
        <Dialog side="right" width="sm:max-w-md" title="会場・データ" onClose={() => setIsPanelOpen(false)}>
          {error && <p role="alert" className="mb-4 rounded-md bg-danger-wash px-3 py-2 text-[13px] text-danger">{error}</p>}
          <div className="space-y-6 [&>section+section]:border-t [&>section+section]:border-line [&>section+section]:pt-6">
            {hosted ? <AdminApplicantsPanel admin={admin} /> : <section>
              <h3 className="subhead mb-1">出展者のシート</h3>
              <p className="hint mb-2">
                GoogleスプレッドシートのURLをそのまま貼れます。共有設定は「リンクを知っている全員が閲覧可」にしてください。
              </p>
              <div className="flex gap-2">
                <input type="url" placeholder="スプレッドシートのURL" aria-label="スプレッドシートのURL"
                  className="field min-w-0 flex-1"
                  value={csvUrl} onChange={(e) => setCsvUrl(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleFetchSheet(); }} />
                <button type="button" onClick={handleFetchSheet} disabled={loading || !csvUrl} className="btn btn-primary shrink-0">
                  {loading ? '読込中…' : '読み込む'}
                </button>
              </div>
            </section>}

            <section>
              <div className="mb-3 flex items-center justify-between">
                <h3 className="subhead">会場の広さ</h3>
                <Segmented label="広さの単位" value={venueInputMode} onChange={setVenueInputMode}
                  options={[{ value: 'grid', label: 'マス' }, { value: 'mm', label: 'mm' }]} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                {venueInputMode === 'grid' ? (
                  <>
                    <label>
                      <span className="label">横（マス）</span>
                      <NumberField min={1} max={500} value={layoutCols}
                        onCommit={n => setLayoutCols(clampCols(n))} className="field w-full" />
                    </label>
                    <label>
                      <span className="label">縦（マス）</span>
                      <NumberField min={1} max={500} value={layoutRows}
                        onCommit={n => setLayoutRows(clampCols(n))} className="field w-full" />
                    </label>
                  </>
                ) : (
                  <>
                    <label>
                      <span className="label">横（mm）</span>
                      <NumberField min={dims.gridUnitMm} step={dims.gridUnitMm} value={layoutCols * dims.gridUnitMm}
                        onCommit={setVenueWidthMm} className="field w-full" />
                    </label>
                    <label>
                      <span className="label">縦（mm）</span>
                      <NumberField min={dims.gridUnitMm} step={dims.gridUnitMm} value={layoutRows * dims.gridUnitMm}
                        onCommit={setVenueDepthMm} className="field w-full" />
                    </label>
                  </>
                )}
              </div>
              <p className="hint mt-2 tabular-nums">
                実寸で {(layoutCols * dims.gridUnitMm / 1000).toLocaleString()}m × {(layoutRows * dims.gridUnitMm / 1000).toLocaleString()}m です。
              </p>
              {/* 自動配置・シート読込・手動配置すべてで共通の寸法 */}
              <div className="mt-4 grid grid-cols-3 gap-3">
                <label>
                  <span className="label">1マス（mm）</span>
                  <NumberField min={10} step={10} value={dims.gridUnitMm}
                    onCommit={n => setDims(d => ({ ...d, gridUnitMm: clampMm(n) }))} className="field w-full" />
                </label>
                <label>
                  <span className="label">卓の幅（mm）</span>
                  <NumberField min={10} step={10} value={dims.baseTableWidthMm}
                    onCommit={n => setDims(d => ({ ...d, baseTableWidthMm: clampMm(n) }))} className="field w-full" />
                </label>
                <label>
                  <span className="label">卓の奥行（mm）</span>
                  <NumberField min={10} step={10} value={dims.baseTableDepthMm}
                    onCommit={n => setDims(d => ({ ...d, baseTableDepthMm: clampMm(n) }))} className="field w-full" />
                </label>
              </div>
            </section>

            {!hosted && <section>
              <h3 className="subhead mb-2">Googleドライブに保存</h3>
              <DrivePanel drive={drive} />
            </section>}

            <section>
              <h3 className="subhead mb-1">ファイル</h3>
              <p className="hint mb-2">大きな配置でも確実に残せます。共有URLには長さと、90日の期限があります。</p>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={handleSaveFile} className="btn btn-line">
                  <FileDown size={16} />ファイルに保存
                </button>
                <button type="button" onClick={() => fileInputRef.current?.click()} className="btn btn-line">
                  <FolderOpen size={16} />ファイルを開く
                </button>
              </div>
              <input ref={fileInputRef} type="file" accept="application/json,.json" className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = ''; // 同じファイルを選び直しても発火するように
                  if (file) handleOpenFile(file);
                }} />
            </section>

            <section>
              <h3 className="subhead mb-2">共有された配置を開く</h3>
              <div className="flex gap-2">
                <input type="text" placeholder="共有URL または ID" aria-label="共有URL または ID"
                  className="field min-w-0 flex-1"
                  value={loadInput} onChange={(e) => setLoadInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleLoadFromUrl(); }} />
                <button type="button" onClick={handleLoadFromUrl} disabled={loading || !loadInput.trim()} className="btn btn-line shrink-0">
                  開く
                </button>
              </div>
            </section>

            {savedAt && <p className="hint">変更はこの端末に自動で保存しています（最終 {savedAt}）。</p>}
          </div>
        </Dialog>
      )}

      {/* ── 列の対応づけ ─────────────────────────────────────────────── */}
      {sheetData && mapping && (
        <Dialog title="シートの列を確認" width="sm:max-w-xl"
          description={`${sheetData.rows.length}行、${sheetData.columns.length}列を読み取りました。どの列を使うか確認してください。`}
          onClose={() => { setSheetData(null); setMapping(null); }}
          footer={(
            <div className="flex gap-2">
              <button type="button" onClick={handleImportSheet} disabled={importPreview.length === 0} className="btn btn-primary flex-1">
                {importPreview.length}件を{mergePreview ? '反映する' : '取り込む'}
              </button>
              <button type="button" onClick={() => { setSheetData(null); setMapping(null); }} className="btn btn-line">
                キャンセル
              </button>
            </div>
          )}>
          <div className="space-y-6">
            <div className="space-y-2.5">
              {MAPPING_FIELDS.map(({ key, label, hint }) => (
                <label key={key} className="grid grid-cols-[8.5rem_1fr] items-center gap-3">
                  <span>
                    <span className="block text-[13px] font-medium">{label}</span>
                    <span className="hint block leading-tight!">{hint}</span>
                  </span>
                  <select value={mapping[key]}
                    onChange={(e) => setMapping({ ...mapping, [key]: Number(e.target.value) })}
                    className={`field w-full min-w-0 ${mapping[key] === UNUSED_COLUMN ? 'field-auto' : ''}`}>
                    <option value={UNUSED_COLUMN}>使わない</option>
                    {sheetData.columns.map(c => (
                      <option key={c.index} value={c.index}>
                        {c.letter}列{c.header ? `: ${c.header}` : '（見出しなし）'}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>

            <fieldset className="space-y-3 border-t border-line pt-5">
              <legend className="subhead float-left mb-3 w-full">取り込み方</legend>
              {([
                { value: 'merge',   label: '配置を保って更新', hint: '座席番号（無ければ出展者名）で照らし合わせ、位置と色は変えません。新しい行だけ未配置で加えます。' },
                { value: 'replace', label: 'すべて置き換える', hint: 'いまのブースを消して、シートの内容だけにします。配置は最初からやり直しです。' },
              ] as const).map(opt => (
                <label key={opt.value} className="check clear-both">
                  <input type="radio" name="import-mode" checked={importMode === opt.value} onChange={() => setImportMode(opt.value)} />
                  <span>
                    <span className="block font-medium">{opt.label}</span>
                    <span className="hint block">{opt.hint}</span>
                  </span>
                </label>
              ))}
              {importMode === 'merge' && (
                <label className="check pl-6">
                  <input type="checkbox" checked={removeMissing} onChange={(e) => setRemoveMissing(e.target.checked)} />
                  シートに無いブースを削除する
                </label>
              )}
            </fieldset>

            <div className="border-t border-line pt-5">
              <h3 className="subhead">取り込む内容（先頭の4件）</h3>
              {mergePreview && importPreview.length > 0 && (
                <p className="hint">
                  更新 {mergePreview.updated}件、追加 {mergePreview.added}件
                  {mergePreview.removed > 0 && `、削除 ${mergePreview.removed}件`}
                  {mergePreview.kept > 0 && `、据え置き ${mergePreview.kept}件`}
                </p>
              )}
              {importPreview.length === 0 ? (
                <p className="mt-2 text-[13px] text-danger">
                  取り込める行がありません。「出展者名」か「座席番号」の列を指定してください。
                </p>
              ) : (
                <div className="mt-2 overflow-x-auto border-y border-line">
                  <table className="w-full whitespace-nowrap text-left text-xs [&_td]:px-2 [&_td]:py-1.5 [&_th]:px-2 [&_th]:py-1.5 [&_th]:font-medium">
                    <thead className="text-sub">
                      <tr>
                        {mergePreview && <th>状態</th>}
                        <th>座席</th><th>出展者</th><th>サイズ</th><th>カテゴリ</th>
                        <th>壁側</th><th>電源</th><th>椅子</th><th>オプション</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importPreview.slice(0, 4).map((b, i) => (
                        <tr key={b.id} className="border-t border-line">
                          {mergePreview && (
                            <td className={mergePreview.status[i] === 'added' ? 'font-semibold text-tape' : 'text-sub'}>
                              {mergePreview.status[i] === 'added' ? '追加' : '更新'}
                            </td>
                          )}
                          <td>{b.seatNumber ?? ''}</td>
                          <td className="max-w-[10rem] truncate">{b.name}</td>
                          <td>{b.boothType ?? (b.sizeMm ? `${b.sizeMm.width}×${b.sizeMm.depth}` : `${b.size}卓`)}</td>
                          <td>{b.category}</td>
                          <td>{b.preferences.wall ? '○' : ''}</td>
                          <td>{b.preferences.power ? '○' : ''}</td>
                          <td>{b.chairs ?? ''}</td>
                          <td className="max-w-[8rem] truncate">{b.options?.join('、') ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </Dialog>
      )}

      {/* ── 配置をつくる（テンプレート＋AI） ─────────────────────────── */}
      {isWizardOpen && (
        <LayoutWizard
          booths={booths}
          obstacles={obstacles}
          entrances={entrances}
          outlets={outlets}
          venueCols={layoutCols}
          venueRows={layoutRows}
          dims={dims}
          initial={wizardSettings}
          onCreate={handleCreateTemplate}
          onAssignOnly={handleAssignOnly}
          onAiFree={handleAiFree}
          onSketch={handleSketch}
          onClose={() => setIsWizardOpen(false)}
        />
      )}

      {/* ── 共有URL ──────────────────────────────────────────────────── */}
      {shareUrl && (
        <Dialog title="共有URLができました" width="sm:max-w-md" onClose={() => setShareUrl('')}
          description="このURLを開くと、同じ配置が表示されます。">
          <div className="flex gap-2">
            <input type="text" readOnly value={shareUrl} aria-label="共有URL"
              className="field min-w-0 flex-1" onFocus={(e) => e.currentTarget.select()} />
            <button type="button" onClick={copyShareUrl} className="btn btn-primary shrink-0">コピー</button>
          </div>
        </Dialog>
      )}

      {/* ── お知らせ ─────────────────────────────────────────────────── */}
      {(error || notice) && (
        <div role={error ? 'alert' : 'status'}
          className={`fixed left-1/2 top-[7.25rem] z-40 flex w-max max-w-[min(34rem,calc(100vw-1rem))] -translate-x-1/2 items-center gap-2 rounded-md py-1.5 pl-4 pr-1.5 text-[13px] text-white shadow-lg ${error ? 'bg-danger' : 'bg-ink'}`}>
          <p className="min-w-0 whitespace-pre-wrap py-1">{error || notice}</p>
          <button type="button" aria-label="お知らせを閉じる" onClick={() => { setError(''); setNotice(''); }}
            className="grid h-8 w-8 shrink-0 place-items-center rounded hover:bg-white/15">
            <X size={16} />
          </button>
        </div>
      )}

      {/* ── 図面の編集画面（残り全部） ───────────────────────────────── */}
      <div className="relative min-h-0 w-full flex-1">
        <CanvasArea
          booths={booths}
          onBoothsChange={setBoothsH}
          obstacles={obstacles}
          onObstaclesChange={setObstaclesH}
          entrances={entrances}
          onEntrancesChange={setEntrancesH}
          textLabels={textLabels}
          onTextLabelsChange={setTextLabelsH}
          mode={mode}
          onModeChange={setMode}
          venueCols={layoutCols}
          venueRows={layoutRows}
          onVenueSizeMmChange={(w, d) => { setVenueWidthMm(w); setVenueDepthMm(d); }}
          dims={dims}
          categoryColors={categoryColors}
          onCategoryColorsChange={setCategoryColorsH}
          seatFontSize={seatFontSize}
          onSeatFontSizeChange={setSeatFontSizeH}
          backgroundColor={backgroundColor}
          onBackgroundColorChange={setBackgroundColorH}
          legend={legend}
          onLegendChange={setLegendH}
          outlets={outlets}
          onOutletsChange={setOutletsH}
          drawingMode={drawingMode}
          onDrawingModeChange={setDrawingMode}
          drawing={drawing}
          onDrawingChange={setDrawingH}
          onAutoLayout={handleAutoLayout}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={handleUndo}
          onRedo={handleRedo}
        />
      </div>
    </main>
  );
}
