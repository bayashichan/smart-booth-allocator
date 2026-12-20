'use client';

import React, { useState, useRef, useEffect, useCallback } from 'react';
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
import LayoutWizard, { type WizardSettings } from '@/components/LayoutWizard';
import { generateTemplate, assignSlots, repairLayout, generateFromLines, groupSeatTypes, type SeatLine } from '@/utils/template';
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
  loading: () => <div className="p-10 text-center text-gray-500">エディタを読み込み中...</div>,
});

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
};

type ChangeOptions = { coalesceKey?: string };

export default function Home() {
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
    dims, categoryColors, backgroundColor, legend, seatFontSize, outlets, drawing,
  });
  const isRestoringRef = useRef(false);
  const lastCoalesceRef = useRef<{ key: string; at: number } | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  useEffect(() => {
    stateRef.current = {
      booths, obstacles, entrances, textLabels,
      venue: { cols: layoutCols, rows: layoutRows },
      dims, categoryColors, backgroundColor, legend, seatFontSize, outlets, drawing,
    };
  }, [booths, obstacles, entrances, textLabels, layoutCols, layoutRows, dims, categoryColors,
      backgroundColor, legend, seatFontSize, outlets, drawing]);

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
  }), [booths, obstacles, entrances, textLabels, layoutCols, layoutRows, dims, categoryColors,
       backgroundColor, legend, seatFontSize, outlets, drawing, layoutTitle]);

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
    setLayoutTitle(data.title ?? '');
  }, []);

  // ─── 起動時: URL パラメータ or 自動保存の復元 ─────────────────────────────
  const hasRestoredRef = useRef(false);
  useEffect(() => {
    if (hasRestoredRef.current) return;
    hasRestoredRef.current = true;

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
    window.history.replaceState({}, '', '/');
  }, [snapshot, applySaveFile]);
  const drive = useDriveSync({
    buildSaveFile,
    applyRemote,
    title: layoutTitle,
    onTitleChange: setLayoutTitle,
    onNotice: setNotice,
    ready: restored,
  });

  // ─── 自動保存（localStorage） ─────────────────────────────────────────────
  useEffect(() => {
    if (!hasRestoredRef.current) return;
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
      window.history.pushState({}, '', newUrl);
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

  const handleCreateTemplate = (settings: WizardSettings) => {
    setWizardSettings(settings);
    const res = generateTemplate(booths, venueForLayout, dims, settings.template);
    let next = res.booths;
    let msg = `空席を作りました（壁沿い ${res.wallSlots}席 / ロの字島 ${res.islandCount}つ・${res.islandSlots}席）。`;
    if (res.overflow) msg += ` 会場に入りきらない ${res.overflow}席は未配置です。通路幅や島の形を見直してください。`;
    if (settings.autoAssign) {
      const a = assignSlots(next, outlets, dims, settings.assign);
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
    const a = assignSlots(booths, outlets, dims, settings.assign);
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
      const a = assignSlots(next, outlets, dims, settings.assign);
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
      const encoded = await encodeLayout(buildSaveFile());

      if (encoded.length <= MAX_DATA_URL_LEN) {
        const path = `/?data=${encoded}`;
        setShareUrl(`${window.location.origin}${path}`);
        window.history.replaceState({}, '', path);
        return;
      }

      // データが大きい場合は短縮ID保存にフォールバック
      const res = await fetch('/api/layouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSaveFile()),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const reason = typeof err.error === 'string' && /not configured|KV/i.test(err.error)
          ? '保存先データベースが未設定です'
          : (err.error || '短縮ID保存に失敗しました');
        throw new Error(
          `レイアウトが大きく共有URLに収まりません（${reason}）。「💾 保存」でファイルに保存してください。`,
        );
      }
      const { id } = await res.json();
      setShareUrl(`${window.location.origin}/?id=${id}`);
      window.history.replaceState({}, '', `/?id=${id}`);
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
      window.history.replaceState({}, '', '/');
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

  const unplacedCount = booths.filter(b => b.isPlaced === false).length;

  const actionBtn = 'shrink-0 h-10 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1 whitespace-nowrap';

  return (
    <main className="flex flex-col h-[100dvh] bg-gray-100 font-sans overflow-hidden">
      {/* ── ヘッダー ─────────────────────────────────────────────────── */}
      <header className="shrink-0 bg-white border-b border-gray-200 px-2 py-2 space-y-2">
        <div className="flex items-center gap-2">
          <h1 className="hidden sm:block text-base font-bold text-gray-800 shrink-0 pl-1">
            Smart Booth Allocator
          </h1>

          {/* 操作ボタン（横スクロール可） */}
          <div className="flex-1 flex gap-1.5 overflow-x-auto py-0.5">
            <button onClick={handleUndo} disabled={!canUndo} title="元に戻す (Ctrl/⌘+Z)"
              className={`${actionBtn} border ${canUndo ? 'border-gray-300 text-gray-700 active:bg-gray-100' : 'border-gray-200 text-gray-300'}`}>
              ↩ 戻す
            </button>
            <button onClick={handleRedo} disabled={!canRedo} title="やり直す (Ctrl/⌘+Shift+Z)"
              className={`${actionBtn} border ${canRedo ? 'border-gray-300 text-gray-700 active:bg-gray-100' : 'border-gray-200 text-gray-300'}`}>
              ↪ 進む
            </button>
            <button onClick={handleAutoLayout} className={`${actionBtn} bg-purple-600 text-white active:bg-purple-700`}>
              自動配置
            </button>
            <button onClick={() => setIsWizardOpen(true)}
              className={`${actionBtn} bg-gradient-to-r from-indigo-500 to-pink-500 text-white`}>
              ✨ 配置をつくる
            </button>
            <button onClick={handleShare} disabled={isSaving}
              className={`${actionBtn} bg-blue-600 text-white active:bg-blue-700 disabled:opacity-60`}>
              {isSaving ? '作成中...' : '🔗 共有'}
            </button>
            <button onClick={handleSaveFile} title="レイアウトを .json ファイルに保存"
              className={`${actionBtn} border border-gray-300 text-gray-700 active:bg-gray-100`}>
              💾 保存
            </button>
          </div>

          <DriveStatusBadge drive={drive} />

          {/* 設定は常に見える位置に固定（横スクロールの外） */}
          <button onClick={() => setIsPanelOpen(o => !o)}
            className={`${actionBtn} border relative ${isPanelOpen ? 'border-gray-800 bg-gray-800 text-white' : 'border-gray-300 text-gray-700 active:bg-gray-100'}`}>
            ⚙<span className="hidden sm:inline"> 会場・データ</span>
            {unplacedCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full bg-amber-500 text-white text-[10px] leading-4 text-center">
                {unplacedCount}
              </span>
            )}
          </button>
        </div>

        {/* 会場・データ設定パネル */}
        {isPanelOpen && (
          <div className="border border-gray-200 rounded-lg p-3 bg-gray-50 space-y-3 max-h-[60vh] overflow-y-auto">
            {/* 会場サイズ */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-gray-600 font-semibold w-20 shrink-0">会場サイズ</span>
              <div className="flex rounded overflow-hidden border border-gray-300 text-xs shrink-0">
                {(['grid', 'mm'] as const).map(m => (
                  <button key={m} onClick={() => setVenueInputMode(m)}
                    className={`px-2 py-1.5 ${venueInputMode === m ? 'bg-gray-700 text-white' : 'bg-white text-gray-600'}`}>
                    {m === 'grid' ? 'マス' : 'mm'}
                  </button>
                ))}
              </div>
              {venueInputMode === 'grid' ? (
                <>
                  <label className="flex items-center gap-1 text-xs text-gray-600">
                    横
                    <NumberField min={1} max={500} value={layoutCols}
                      onCommit={n => setLayoutCols(clampCols(n))}
                      className="w-16 border rounded px-1 py-1.5 text-right bg-white text-gray-900" />
                  </label>
                  <label className="flex items-center gap-1 text-xs text-gray-600">
                    縦
                    <NumberField min={1} max={500} value={layoutRows}
                      onCommit={n => setLayoutRows(clampCols(n))}
                      className="w-16 border rounded px-1 py-1.5 text-right bg-white text-gray-900" />
                  </label>
                </>
              ) : (
                <>
                  <label className="flex items-center gap-1 text-xs text-gray-600">
                    横
                    <NumberField min={dims.gridUnitMm} step={dims.gridUnitMm} value={layoutCols * dims.gridUnitMm}
                      onCommit={setVenueWidthMm}
                      className="w-24 border rounded px-1 py-1.5 text-right bg-white text-gray-900" />
                    mm
                  </label>
                  <label className="flex items-center gap-1 text-xs text-gray-600">
                    縦
                    <NumberField min={dims.gridUnitMm} step={dims.gridUnitMm} value={layoutRows * dims.gridUnitMm}
                      onCommit={setVenueDepthMm}
                      className="w-24 border rounded px-1 py-1.5 text-right bg-white text-gray-900" />
                    mm
                  </label>
                </>
              )}
            </div>

            {/* 寸法設定（自動配置・CSV読込・手動配置すべてで共通） */}
            <div className="flex flex-wrap items-center gap-2 border-t border-gray-200 pt-3">
              <span className="text-xs text-gray-600 font-semibold w-20 shrink-0">寸法</span>
              <label className="flex items-center gap-1 text-xs text-gray-600">
                1マス
                <NumberField min={10} step={10} value={dims.gridUnitMm}
                  onCommit={n => setDims(d => ({ ...d, gridUnitMm: clampMm(n) }))}
                  className="w-20 border rounded px-1 py-1.5 text-right bg-white text-gray-900" />
                mm
              </label>
              <label className="flex items-center gap-1 text-xs text-gray-600">
                基本卓
                <NumberField min={10} step={10} value={dims.baseTableWidthMm}
                  onCommit={n => setDims(d => ({ ...d, baseTableWidthMm: clampMm(n) }))}
                  className="w-20 border rounded px-1 py-1.5 text-right bg-white text-gray-900" title="幅" />
                ×
                <NumberField min={10} step={10} value={dims.baseTableDepthMm}
                  onCommit={n => setDims(d => ({ ...d, baseTableDepthMm: clampMm(n) }))}
                  className="w-20 border rounded px-1 py-1.5 text-right bg-white text-gray-900" title="奥行" />
                mm
              </label>
            </div>

            {/* Google ドライブ */}
            <div className="flex flex-col sm:flex-row gap-2 border-t border-gray-200 pt-3">
              <span className="text-xs text-gray-600 font-semibold w-20 shrink-0">ドライブ保存</span>
              <div className="flex-1 min-w-0">
                <DrivePanel drive={drive} title={layoutTitle} />
              </div>
            </div>

            {/* スプレッドシート読み込み */}
            <div className="border-t border-gray-200 pt-3">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <span className="text-xs text-gray-600 font-semibold w-20 shrink-0">シート読込</span>
                <input type="text" placeholder="スプレッドシートのURLを貼り付け"
                  className="flex-1 min-w-0 border border-gray-300 rounded px-3 py-2 text-sm text-gray-900 bg-white"
                  value={csvUrl} onChange={(e) => setCsvUrl(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleFetchSheet(); }} />
                <button onClick={handleFetchSheet} disabled={loading || !csvUrl}
                  className="h-10 px-4 bg-green-600 text-white rounded active:bg-green-700 disabled:bg-gray-300 text-sm font-bold shrink-0">
                  {loading ? '読込中...' : '読み込む'}
                </button>
              </div>
              <p className="text-[11px] text-gray-500 mt-1 sm:pl-[5.5rem]">
                通常の共有URL（<code className="bg-gray-100 px-1 rounded">/edit#gid=0</code>）をそのまま貼れます。
                共有設定は「リンクを知っている全員が閲覧可」にしてください。
              </p>
            </div>

            {/* 保存済みレイアウト読み込み */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-2 border-t border-gray-200 pt-3">
              <span className="text-xs text-gray-600 font-semibold w-20 shrink-0">共有読込</span>
              <input type="text" placeholder="共有URL または ID"
                className="flex-1 min-w-0 border border-gray-300 rounded px-3 py-2 text-sm text-gray-900 bg-white"
                value={loadInput} onChange={(e) => setLoadInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleLoadFromUrl(); }} />
              <button onClick={handleLoadFromUrl} disabled={loading || !loadInput.trim()}
                className="h-10 px-4 bg-indigo-600 text-white rounded active:bg-indigo-700 disabled:bg-gray-300 text-sm font-bold shrink-0">
                読み込む
              </button>
            </div>

            {/* ファイル保存・読込（URL長やデータベースに依存しない） */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-2 border-t border-gray-200 pt-3">
              <span className="text-xs text-gray-600 font-semibold w-20 shrink-0">ファイル</span>
              <div className="flex gap-2">
                <button onClick={handleSaveFile}
                  className="h-10 px-4 border border-gray-300 rounded text-sm text-gray-700 active:bg-gray-100 shrink-0">
                  💾 保存
                </button>
                <button onClick={() => fileInputRef.current?.click()}
                  className="h-10 px-4 border border-gray-300 rounded text-sm text-gray-700 active:bg-gray-100 shrink-0">
                  📂 読み込む
                </button>
              </div>
              <input ref={fileInputRef} type="file" accept="application/json,.json" className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = ''; // 同じファイルを選び直しても発火するように
                  if (file) handleOpenFile(file);
                }} />
              <p className="text-[11px] text-gray-500 sm:pl-1">
                大きなレイアウトでも確実に残せます。共有URLは長さ、共有IDは90日の期限があります。
              </p>
            </div>

            <p className="text-[11px] text-gray-500 border-t border-gray-200 pt-2">
              変更は自動保存されます{savedAt && `（最終保存 ${savedAt}）`}。
              {unplacedCount > 0 && ` 未配置 ${unplacedCount}件。`}
            </p>
          </div>
        )}

        <DriveBanner drive={drive} />

        {(error || notice) && (
          <p className={`text-xs px-1 whitespace-pre-wrap ${error ? 'text-red-600' : 'text-green-700'}`}>
            {error || notice}
            {error && (
              <button onClick={() => setError('')} className="ml-2 underline text-gray-500">閉じる</button>
            )}
          </p>
        )}
      </header>

      {/* ── 列の対応づけダイアログ ──────────────────────────────────── */}
      {sheetData && mapping && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4">
          <div className="bg-white w-full sm:max-w-lg rounded-t-2xl sm:rounded-xl shadow-2xl flex flex-col max-h-[92dvh]">
            <div className="px-4 py-3 border-b border-gray-200 shrink-0">
              <h3 className="text-base font-bold text-gray-800">列の対応づけ</h3>
              <p className="text-xs text-gray-500 mt-0.5">
                {sheetData.rows.length}行 / {sheetData.columns.length}列を検出しました。
                どの列を使うか確認してください。
              </p>
            </div>

            <div className="px-4 py-3 overflow-y-auto space-y-2.5">
              {MAPPING_FIELDS.map(({ key, label, hint }) => (
                <div key={key} className="flex items-center gap-2">
                  <div className="w-24 shrink-0">
                    <span className="text-xs font-medium text-gray-700 block">{label}</span>
                    <span className="text-[10px] text-gray-400 block leading-tight">{hint}</span>
                  </div>
                  <select
                    value={mapping[key]}
                    onChange={(e) => setMapping({ ...mapping, [key]: Number(e.target.value) })}
                    className="flex-1 min-w-0 border border-gray-300 rounded px-2 py-2 text-sm text-gray-900 bg-white"
                  >
                    <option value={UNUSED_COLUMN}>— 使わない —</option>
                    {sheetData.columns.map(c => (
                      <option key={c.index} value={c.index}>
                        {c.letter}列{c.header ? `: ${c.header}` : '（見出しなし）'}
                      </option>
                    ))}
                  </select>
                </div>
              ))}

              {/* 取り込み方法 */}
              <div className="border-t border-gray-200 pt-2.5">
                <p className="text-xs font-semibold text-gray-600 mb-1.5">取り込み方法</p>
                <div className="space-y-1.5">
                  {([
                    { value: 'merge',   label: '配置を保って更新',   hint: '座席番号（無ければ出展者名）で照合し、配置済みの位置はそのまま。新しい行だけ未配置で追加します。' },
                    { value: 'replace', label: 'すべて置き換える', hint: '現在のブースを破棄してシートの内容だけにします。配置は全部やり直しです。' },
                  ] as const).map(opt => (
                    <label key={opt.value}
                      className={`flex gap-2 items-start border rounded p-2 cursor-pointer ${
                        importMode === opt.value ? 'border-green-600 bg-green-50' : 'border-gray-200'}`}>
                      <input type="radio" name="import-mode" className="mt-0.5 shrink-0"
                        checked={importMode === opt.value}
                        onChange={() => setImportMode(opt.value)} />
                      <span className="min-w-0">
                        <span className="text-xs font-medium text-gray-800 block">{opt.label}</span>
                        <span className="text-[10px] text-gray-500 block leading-tight">{opt.hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
                {importMode === 'merge' && (
                  <label className="flex gap-2 items-center mt-1.5 pl-1">
                    <input type="checkbox" checked={removeMissing}
                      onChange={(e) => setRemoveMissing(e.target.checked)} />
                    <span className="text-[11px] text-gray-600">
                      シートに無いブースを削除する（外すとそのまま残ります）
                    </span>
                  </label>
                )}
              </div>

              {/* プレビュー */}
              <div className="border-t border-gray-200 pt-2.5">
                <p className="text-xs font-semibold text-gray-600 mb-1">
                  取り込みプレビュー（{importPreview.length}件）
                </p>
                {mergePreview && importPreview.length > 0 && (
                  <p className="text-[11px] text-gray-600 mb-1">
                    更新 {mergePreview.updated}件 / 追加 {mergePreview.added}件
                    {mergePreview.removed > 0 && ` / 削除 ${mergePreview.removed}件`}
                    {mergePreview.kept > 0 && ` / 据え置き ${mergePreview.kept}件`}
                  </p>
                )}
                {importPreview.length === 0 ? (
                  <p className="text-xs text-red-600">
                    取り込める行がありません。「出展者名」か「座席番号」の列を指定してください。
                  </p>
                ) : (
                  <div className="overflow-x-auto border border-gray-200 rounded">
                    <table className="text-[11px] w-full">
                      <thead className="bg-gray-50 text-gray-500">
                        <tr>
                          {mergePreview && <th className="px-2 py-1 text-left font-medium">状態</th>}
                          <th className="px-2 py-1 text-left font-medium">座席</th>
                          <th className="px-2 py-1 text-left font-medium">出展者</th>
                          <th className="px-2 py-1 text-left font-medium">サイズ</th>
                          <th className="px-2 py-1 text-left font-medium">カテゴリ</th>
                          <th className="px-2 py-1 text-left font-medium">壁側</th>
                          <th className="px-2 py-1 text-left font-medium">電源</th>
                          <th className="px-2 py-1 text-left font-medium">椅子</th>
                          <th className="px-2 py-1 text-left font-medium">オプション</th>
                        </tr>
                      </thead>
                      <tbody className="text-gray-800">
                        {importPreview.slice(0, 4).map((b, i) => (
                          <tr key={b.id} className="border-t border-gray-100">
                            {mergePreview && (
                              <td className={`px-2 py-1 whitespace-nowrap ${
                                mergePreview.status[i] === 'added' ? 'text-green-700' : 'text-gray-500'}`}>
                                {mergePreview.status[i] === 'added' ? '追加' : '更新'}
                              </td>
                            )}
                            <td className="px-2 py-1 whitespace-nowrap">{b.seatNumber ?? '—'}</td>
                            <td className="px-2 py-1 max-w-[10rem] truncate">{b.name}</td>
                            <td className="px-2 py-1 whitespace-nowrap">
                              {b.boothType ?? (b.sizeMm ? `${b.sizeMm.width}×${b.sizeMm.depth}` : `${b.size}卓`)}
                            </td>
                            <td className="px-2 py-1 whitespace-nowrap">{b.category}</td>
                            <td className="px-2 py-1">{b.preferences.wall ? '○' : ''}</td>
                            <td className="px-2 py-1">{b.preferences.power ? '⚡' : ''}</td>
                            <td className="px-2 py-1">{b.chairs ?? ''}</td>
                            <td className="px-2 py-1 max-w-[8rem] truncate">{b.options?.join('、') ?? ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            <div className="px-4 py-3 border-t border-gray-200 flex gap-2 shrink-0">
              <button onClick={handleImportSheet} disabled={importPreview.length === 0}
                className="flex-1 h-11 bg-green-600 text-white rounded active:bg-green-700 disabled:bg-gray-300 text-sm font-bold">
                {importPreview.length}件を{mergePreview ? '反映' : '取り込む'}
              </button>
              <button onClick={() => { setSheetData(null); setMapping(null); }}
                className="h-11 px-4 text-sm text-gray-600 border border-gray-300 rounded active:bg-gray-100">
                キャンセル
              </button>
            </div>
            <p className="px-4 pb-3 text-[11px] text-gray-500 shrink-0">
              {importMode === 'merge'
                ? '※ 配置済みのブースの位置と色はそのまま残ります'
                : '※ 取り込むと現在のブースは置き換わります'}
            </p>
          </div>
        </div>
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

      {/* ── 共有URL モーダル ─────────────────────────────────────────── */}
      {shareUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-2xl p-5 w-full max-w-md flex flex-col gap-3">
            <h3 className="text-lg font-bold text-gray-800">🔗 共有URLを作成しました</h3>
            <p className="text-sm text-gray-600">このURLを開くと同じレイアウトが表示されます。</p>
            <input type="text" readOnly value={shareUrl}
              className="w-full border border-gray-300 rounded px-3 py-2 text-sm bg-gray-50 text-gray-800"
              onFocus={(e) => e.currentTarget.select()} />
            <div className="flex gap-2">
              <button onClick={copyShareUrl}
                className="flex-1 h-11 bg-blue-600 text-white rounded active:bg-blue-700 text-sm font-bold">
                コピー
              </button>
              <button onClick={() => setShareUrl('')}
                className="h-11 px-4 text-sm text-gray-600 border border-gray-300 rounded active:bg-gray-100">
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── キャンバス（残り全部） ───────────────────────────────────── */}
      <div className="flex-1 min-h-0 w-full bg-white relative touch-none">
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
        />
      </div>
    </main>
  );
}
