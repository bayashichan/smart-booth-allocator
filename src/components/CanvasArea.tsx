'use client';

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Stage, Layer, Line, Rect, Group, Text, Circle, Image as KonvaImage, Transformer } from 'react-konva';
import BoothUnit, { resolveBoothColors, resolveCategoryColors, resolveDisplayColors, CHAIR_MARK_MM } from './BoothUnit';
import ObstacleComponent from './ObstacleComponent';
import EntranceComponent from './EntranceComponent';
import TextLabelComponent from './TextLabelComponent';
import NumberField from './NumberField';
import ColorField from './ColorField';
import { Dialog, PanelHeader, Segmented } from './ui';
import {
    AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignStartHorizontal, AlignStartVertical,
    BrickWall, ChevronUp, DoorOpen, Download, Eraser, Eye, EyeOff, Image as ImageIcon, ImagePlus, LayoutGrid, Maximize, Minus,
    MousePointer2, Move, Plug, Plus, Redo2, RotateCw, Ruler, ScanLine, SlidersHorizontal, Square, Trash2, TriangleAlert, Type,
    Undo2, UserMinus,
} from 'lucide-react';
import {
    Booth,
    Obstacle,
    Entrance,
    TextLabel,
    DimensionSettings,
    CategoryColorMap,
    LegendConfig,
    VendorCategory,
    Outlet,
    DrawingMode,
    DrawingSettings,
    BoothListConfig,
    DEFAULT_BACKGROUND_COLOR,
} from '@/types/layout';
import {
    buildListRows,
    getListLayout,
    listRowPos,
    computeChairMarks,
    computeGuideRects,
    staffDetail,
} from '@/utils/drawing';
import { VALID_CATEGORIES } from '@/utils/csvParser';
import { assignToSlot, vacateSlot, seatTypeKey } from '@/utils/template';
import {
    getBoothSizeMm,
    getBoothGridBounds,
    getBoothRectOffset,
    getObstacleGridBounds,
    getEntranceGridBounds,
    buildSnapCandidates,
    findSnap,
    rectsOverlap,
    type GridRect,
    type SnapCandidate,
} from '@/utils/boothGeometry';
import { alignBooths, distributeBooths, arrangeInLine, type AlignKind, type Axis } from '@/utils/align';
import {
    DEFAULT_ENTRANCE_COLOR,
    DEFAULT_ENTRANCE_DEPTH_MM,
    DEFAULT_ENTRANCE_LABEL,
    DEFAULT_ENTRANCE_WIDTH_MM,
    MIN_ENTRANCE_MM,
    getEntranceArrowHeadSize,
    getEntranceArrowPoints,
    resolveEntranceColor,
    resolveEntranceFontSize,
    resolveEntranceLabel,
    resolveEntranceStrokeWidth,
} from '@/utils/entrance';

const GRID_SIZE = 40;
/** 障害物の最小サイズ (mm) */
const MIN_OBSTACLE_MM = 10;

/** ブースの文字サイズの許容範囲 (px) */
const clampFontSize = (n: number) => Math.min(200, Math.max(4, Math.round(n)));

const MIN_SCALE = 0.05;
const MAX_SCALE = 5;

/**
 * 連続した細かい編集（カラーピッカーのドラッグ、テキスト入力）は
 * coalesceKey を渡すことで Undo 履歴を1操作にまとめる。
 */
export type ChangeOptions = { coalesceKey?: string };

interface CanvasAreaProps {
    booths: Booth[];
    onBoothsChange: (newBooths: Booth[], opts?: ChangeOptions) => void;
    obstacles: Obstacle[];
    onObstaclesChange: (newObstacles: Obstacle[], opts?: ChangeOptions) => void;
    entrances: Entrance[];
    onEntrancesChange: (newEntrances: Entrance[], opts?: ChangeOptions) => void;
    textLabels: TextLabel[];
    onTextLabelsChange: (labels: TextLabel[], opts?: ChangeOptions) => void;
    stageRef?: React.RefObject<any>;
    mode: 'booth' | 'venue';
    onModeChange: (mode: 'booth' | 'venue') => void;
    venueCols: number;
    venueRows: number;
    /** 図面の寸法を読み取ったとき、会場の広さ (mm) を変える */
    onVenueSizeMmChange?: (widthMm: number, depthMm: number) => void;
    dims: DimensionSettings;
    categoryColors: CategoryColorMap;
    onCategoryColorsChange: (colors: CategoryColorMap) => void;
    seatFontSize: number;
    onSeatFontSizeChange: (size: number) => void;
    backgroundColor: string;
    onBackgroundColorChange: (color: string) => void;
    legend: LegendConfig;
    onLegendChange: (legend: LegendConfig, opts?: ChangeOptions) => void;
    outlets: Outlet[];
    onOutletsChange: (outlets: Outlet[], opts?: ChangeOptions) => void;
    drawingMode: DrawingMode;
    onDrawingModeChange: (mode: DrawingMode) => void;
    drawing: DrawingSettings;
    onDrawingChange: (drawing: DrawingSettings, opts?: ChangeOptions) => void;
    onAutoLayout: () => void;
    canUndo: boolean;
    canRedo: boolean;
    onUndo: () => void;
    onRedo: () => void;
}

type ToolType = 'none' | 'wall' | 'column' | 'entrance' | 'outlet' | 'eraser' | 'text';

const TOOLS_BY_MODE: Record<'booth' | 'venue', ToolType[]> = {
    booth: ['none', 'text'],
    venue: ['none', 'wall', 'column', 'entrance', 'outlet', 'eraser', 'text'],
};

const CATEGORY_PRESETS: { key: VendorCategory; def: string }[] = [
    { key: '占い・スピリチュアル', def: '#7c3aed' },
    { key: '物販',                 def: '#0284c7' },
    { key: 'ボディケア・美容',     def: '#db2777' },
    { key: '飲食',                 def: '#ea580c' },
    { key: 'ワークショップ',       def: '#16a34a' },
    { key: 'その他',               def: '#6b7280' },
];


/**
 * 文字幅のおおよその見積り。全角は 1em、半角は 0.56em として計算する。
 * Konva と SVG の両方で同じ枠サイズを使うための近似。
 */
const measureTextWidth = (text: string, fontSize: number) =>
    [...text].reduce((w, ch) => w + (/[\x00-\xff]/.test(ch) ? 0.56 : 1) * fontSize, 0);

type LegendItem = { key: string; stroke: string; fill: string };

/**
 * 凡例の枠サイズと行の高さ。描画と出力範囲の計算で共有する。
 * 余白・色見本・行の高さはすべて文字サイズに比例させ、
 * 文字サイズだけで枠ごと拡大縮小できるようにしている。
 */
const getLegendLayout = (items: LegendItem[], legend: LegendConfig) => {
    const fs      = legend.fontSize;
    const pad     = Math.round(fs * 0.9);
    const gap     = Math.round(fs * 0.6);
    const swatch  = Math.round(fs * 1.25);
    const rowH    = Math.round(fs * 1.7);
    const titleH  = legend.title ? Math.round(fs * 2) : 0;
    const textW   = items.reduce((m, it) => Math.max(m, measureTextWidth(it.key, fs)), 0);
    const titleW  = legend.title ? measureTextWidth(legend.title, fs * 1.05) : 0;
    return {
        fs, pad, gap, swatch, rowH, titleH,
        width:  Math.max(pad * 2 + swatch + gap + textW, pad * 2 + titleW),
        height: pad * 2 + titleH + items.length * rowH,
    };
};

/** 凡例の倍率の許容範囲 */
const clampLegendScale = (n: number) => Math.min(5, Math.max(0.2, Math.round(n * 100) / 100));

const escapeXml = (s: string) =>
    String(s).replace(/[<>&'"]/g, (c) =>
        ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c] as string),
    );

const isTypingTarget = () => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return false;
    return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
};

export default function CanvasArea({
    booths,
    onBoothsChange,
    obstacles,
    onObstaclesChange,
    entrances,
    onEntrancesChange,
    textLabels,
    onTextLabelsChange,
    stageRef: externalStageRef,
    mode,
    onModeChange,
    venueCols,
    venueRows,
    onVenueSizeMmChange,
    dims,
    categoryColors,
    onCategoryColorsChange,
    seatFontSize,
    onSeatFontSizeChange,
    backgroundColor,
    onBackgroundColorChange,
    legend,
    onLegendChange,
    outlets,
    onOutletsChange,
    drawingMode,
    onDrawingModeChange,
    drawing,
    onDrawingChange,
    onAutoLayout,
    canUndo,
    canRedo,
    onUndo,
    onRedo,
}: CanvasAreaProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const internalStageRef = useRef<any>(null);
    const stageRef = externalStageRef ?? internalStageRef;
    const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });

    // Viewport State
    const [stageScale, setStageScale] = useState(1);
    const [stagePos, setStagePos] = useState({ x: 0, y: 0 });

    // AI プロバイダー選択
    const [aiProvider, setAiProvider] = useState<'gemini' | 'groq'>('gemini');

    // 障害物描画設定
    const [obstacleColor, setObstacleColor] = useState('#607d8b');
    const [obstacleStrokeWidth, setObstacleStrokeWidth] = useState(2);
    const [obstacleDimW, setObstacleDimW] = useState(1800);
    const [obstacleDimH, setObstacleDimH] = useState(450);

    // 入口の描画設定（次に作る入口の既定値）
    const [entranceColor, setEntranceColor] = useState(DEFAULT_ENTRANCE_COLOR);
    const [entranceLabel, setEntranceLabel] = useState(DEFAULT_ENTRANCE_LABEL);
    const [entranceDimW, setEntranceDimW] = useState(DEFAULT_ENTRANCE_WIDTH_MM);
    const [entranceDimH, setEntranceDimH] = useState(DEFAULT_ENTRANCE_DEPTH_MM);

    // テキストラベル 選択・スタイル設定
    const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
    const [textSettings, setTextSettings] = useState({ fontSize: 20, color: '#1f2937', fontStyle: '' });

    // UI Toggles
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    const [isTrayOpen, setIsTrayOpen] = useState(false);
    const [isUnderlayOpen, setIsUnderlayOpen] = useState(false);
    const [isExportOpen, setIsExportOpen] = useState(false);
    const exportRef = useRef<HTMLDivElement>(null);
    // 書き出しメニューは、外側のタップか Esc で閉じる
    useEffect(() => {
        if (!isExportOpen) return;
        const onDown = (e: PointerEvent) => {
            if (!exportRef.current?.contains(e.target as Node)) setIsExportOpen(false);
        };
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setIsExportOpen(false); };
        window.addEventListener('pointerdown', onDown);
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('pointerdown', onDown);
            window.removeEventListener('keydown', onKey);
        };
    }, [isExportOpen]);

    // Painting / Line Tool State
    const [activeTool, setActiveTool] = useState<ToolType>('none');
    const isPaintingRef = useRef(false);
    const dragStartRef = useRef<{ gx: number, gy: number } | null>(null);
    const [previewRect, setPreviewRect] = useState<{ x: number, y: number, w: number, h: number } | null>(null);

    // Obstacle editing state
    const [selectedObstacleId, setSelectedObstacleId] = useState<string | null>(null);

    // Entrance editing state
    const [selectedEntranceId, setSelectedEntranceId] = useState<string | null>(null);

    // Booth editing state
    const [selectedBoothId, setSelectedBoothId] = useState<string | null>(null);
    const [selectedBoothIds, setSelectedBoothIds] = useState<Set<string>>(new Set());
    const [dragSelect, setDragSelect] = useState<{ startX: number; startY: number; endX: number; endY: number } | null>(null);
    const isDragSelectingRef = useRef(false);
    const multiDragStartRef  = useRef<Map<string, { x: number; y: number }>>(new Map());
    const multiDragAnchorRef = useRef<{ x: number; y: number } | null>(null);
    const boothLayerRef = useRef<any>(null);
    const boothTrRef = useRef<any>(null);
    // スナップガイド（Konva ノードを直接操作して再レンダーを避ける）
    const guideVRef = useRef<any>(null);
    const guideHRef = useRef<any>(null);
    const snapRef = useRef<{ xs: SnapCandidate[]; ys: SnapCandidate[] } | null>(null);
    const [snapEnabled, setSnapEnabled] = useState(true);

    // パン操作
    const isPanningRef = useRef(false);
    const panStartRef  = useRef<{ x: number; y: number; stagePosX: number; stagePosY: number } | null>(null);
    const [isSpacePanning, setIsSpacePanning] = useState(false);
    // タッチ直後の合成マウスイベントを無視するための時刻
    const lastTouchAtRef = useRef(0);

    // Background Image State
    const [bgImage, setBgImage] = useState<HTMLImageElement | null>(null);
    const [bgConfig, setBgConfig] = useState({ x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 0.5 });
    const [isBgEditing, setIsBgEditing] = useState(false);
    const [isBgVisible, setIsBgVisible] = useState(true);
    const bgNodeRef = useRef<any>(null);
    const bgTrRef = useRef<any>(null);

    // Calibration State
    const [isCalibrating, setIsCalibrating] = useState(false);
    const [calibrationPoints, setCalibrationPoints] = useState<{ x: number, y: number }[]>([]);

    // エクスポート用ノード
    const gridGroupRef = useRef<any>(null);
    const exportBgRef  = useRef<any>(null);

    // Pinch Zoom State
    const lastCenter = useRef<{ x: number, y: number } | null>(null);
    const lastDist = useRef<number>(0);

    const placedBooths   = useMemo(() => booths.filter(b => b.isPlaced !== false), [booths]);
    const unplacedBooths = useMemo(() => booths.filter(b => b.isPlaced === false), [booths]);

    /**
     * 凡例に載せるカテゴリ。図面に出ているものだけを、設定パネルと同じ順で並べる。
     * まだ何も配置していないときは全カテゴリを見本として出す。
     * 「その他」は既定では載せない（設定で戻せる）。
     */
    const legendItems = useMemo<LegendItem[]>(() => {
        const used = new Set(placedBooths.map(b => b.category));
        const keys = CATEGORY_PRESETS
            .map(p => p.key)
            .filter(k => used.size === 0 || used.has(k))
            .filter(k => k !== 'その他' || legend.showOther);
        return keys.map(key => {
            const c = resolveCategoryColors(key, categoryColors);
            return { key, ...c, stroke: drawing.uniformStroke ? drawing.strokeColor : c.stroke };
        });
    }, [placedBooths, categoryColors, legend.showOther, drawing.uniformStroke, drawing.strokeColor]);

    const legendLayout = useMemo(() => getLegendLayout(legendItems, legend), [legendItems, legend]);
    const isLegendShown = legend.visible && legendItems.length > 0;

    // ── 一覧表（案内図: ブース一覧 / スタッフ用: 設営一覧） ──
    const listKey: 'customerList' | 'staffList' = drawingMode === 'staff' ? 'staffList' : 'customerList';
    const listCfg = drawing[listKey];
    const listData = useMemo(() => buildListRows(placedBooths, drawingMode, outlets), [placedBooths, drawingMode, outlets]);
    const listLayout = useMemo(() => getListLayout(listData.rows, listData.summary, listCfg), [listData, listCfg]);
    const isListShown = listCfg.visible && listData.rows.length > 0;
    // まだ動かしていなければ会場の右外（凡例があればその下）に置く
    const listPos = useMemo(() => {
        if (listCfg.x !== 0 || listCfg.y !== 0) return { x: listCfg.x, y: listCfg.y };
        return {
            x: venueCols * GRID_SIZE + GRID_SIZE,
            y: isLegendShown && legend.x >= venueCols * GRID_SIZE
                ? legend.y + legendLayout.height * legend.scale + GRID_SIZE
                : 0,
        };
    }, [listCfg.x, listCfg.y, venueCols, isLegendShown, legend.x, legend.y, legend.scale, legendLayout.height]);
    const updateList = (patch: Partial<BoothListConfig>, opts?: ChangeOptions) =>
        onDrawingChange({ ...drawing, [listKey]: { ...listCfg, ...patch } }, opts);
    const showOutlets = mode === 'venue' || drawingMode === 'staff';
    const chairMarks = useMemo(
        () => (drawingMode === 'staff'
            ? computeChairMarks(placedBooths, dims, CHAIR_MARK_MM, obstacles.map(getObstacleGridBounds))
            : new Map<string, { x: number; y: number; size: number }[]>()),
        [drawingMode, placedBooths, dims, obstacles],
    );
    const guideRects = useMemo(
        () => (drawingMode === 'customer'
            ? computeGuideRects(placedBooths, dims, drawing, 0.12, obstacles.map(getObstacleGridBounds))
            : new Map()),
        [drawingMode, placedBooths, dims, drawing, obstacles],
    );

    // 壁・柱を避けるかどうか。会場の外周を「壁」で囲う描き方をしている場合は
    // 全ブースが警告になってしまうため、切り替えられるようにしてある。
    const [avoidObstacles, setAvoidObstacles] = useState(true);
    const obstacleRects = useMemo<GridRect[]>(
        () => (avoidObstacles ? obstacles.map(getObstacleGridBounds) : []),
        [obstacles, avoidObstacles],
    );

    // 入口をブースでふさいでいないかも警告する（不要なら切れる）
    const [avoidEntrances, setAvoidEntrances] = useState(true);
    const entranceRects = useMemo<GridRect[]>(
        () => (avoidEntrances ? entrances.map(getEntranceGridBounds) : []),
        [entrances, avoidEntrances],
    );

    /** ブースを置けない場所（壁・柱・入口）をまとめた矩形 */
    const blockedRects = useMemo<GridRect[]>(
        () => [...obstacleRects, ...entranceRects],
        [obstacleRects, entranceRects],
    );

    /** 重なり・会場はみ出し・障害物や入口との干渉があるブースIDを検出 */
    const problemBoothIds = useMemo(() => {
        const bad = new Set<string>();
        const rects = placedBooths.map(b => ({ id: b.id, ...getBoothGridBounds(b, dims) }));
        for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            if (r.x < 0 || r.y < 0 || r.x + r.w > venueCols || r.y + r.h > venueRows) bad.add(r.id);
            if (blockedRects.some(o => rectsOverlap(r, o))) bad.add(r.id);
            for (let j = i + 1; j < rects.length; j++) {
                if (rectsOverlap(r, rects[j])) { bad.add(r.id); bad.add(rects[j].id); }
            }
        }
        return bad;
    }, [placedBooths, dims, venueCols, venueRows, blockedRects]);

    useEffect(() => {
        if (isBgEditing && bgNodeRef.current && bgTrRef.current) {
            bgTrRef.current.nodes([bgNodeRef.current]);
            bgTrRef.current.getLayer().batchDraw();
        }
    }, [isBgEditing, bgImage]);

    // ─── 表示範囲の計算 ───────────────────────────────────────────────────────

    /** 会場・ブース・障害物・テキストをすべて含む外接矩形（ピクセル） */
    const getContentBoundsPx = useCallback(() => {
        let minX = 0, minY = 0;
        let maxX = venueCols * GRID_SIZE, maxY = venueRows * GRID_SIZE;
        const include = (x: number, y: number, w: number, h: number) => {
            minX = Math.min(minX, x); minY = Math.min(minY, y);
            maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
        };
        placedBooths.forEach(b => {
            const g = getBoothGridBounds(b, dims);
            include(g.x * GRID_SIZE, g.y * GRID_SIZE, g.w * GRID_SIZE, g.h * GRID_SIZE);
        });
        obstacles.forEach(o =>
            include(o.x * GRID_SIZE, o.y * GRID_SIZE, o.width * GRID_SIZE, o.height * GRID_SIZE));
        entrances.forEach(en => {
            const g = getEntranceGridBounds(en);
            include(g.x * GRID_SIZE, g.y * GRID_SIZE, g.w * GRID_SIZE, g.h * GRID_SIZE);
        });
        textLabels.forEach(l =>
            include(l.x, l.y, Math.max(40, l.text.length * l.fontSize * 0.7), l.fontSize * 1.4));
        if (isLegendShown) {
            include(legend.x, legend.y,
                legendLayout.width * legend.scale, legendLayout.height * legend.scale);
        }
        if (isListShown) {
            include(listPos.x, listPos.y, listLayout.width * listCfg.scale, listLayout.height * listCfg.scale);
        }
        if (drawingMode === 'customer') {
            // 椅子スペースの分だけ外にはみ出すことがある
            const extra = (drawing.chairDepthMm / dims.gridUnitMm) * GRID_SIZE;
            minX -= extra; minY -= extra; maxX += extra; maxY += extra;
        } else {
            outlets.forEach(o => include(o.x * GRID_SIZE - 12, o.y * GRID_SIZE - 12, 24, 24));
            minY -= (CHAIR_MARK_MM / dims.gridUnitMm) * GRID_SIZE;
        }

        const pad = GRID_SIZE;
        return {
            x: minX - pad,
            y: minY - pad,
            width:  Math.max(GRID_SIZE, maxX - minX + pad * 2),
            height: Math.max(GRID_SIZE, maxY - minY + pad * 2),
        };
    }, [placedBooths, obstacles, entrances, textLabels, dims, venueCols, venueRows,
        isLegendShown, legend.x, legend.y, legend.scale, legendLayout.width, legendLayout.height,
        isListShown, listPos, listLayout.width, listLayout.height, listCfg.scale, drawingMode,
        drawing.chairDepthMm, outlets]);

    /** 全体が画面に収まるようズーム・位置を調整 */
    const fitToView = useCallback(() => {
        const { width, height } = canvasSize;
        if (!width || !height) return;
        const b = getContentBoundsPx();
        const scale = Math.max(
            MIN_SCALE,
            Math.min(MAX_SCALE, Math.min(width / b.width, height / b.height) * 0.95),
        );
        setStageScale(scale);
        setStagePos({
            x: (width  - b.width  * scale) / 2 - b.x * scale,
            y: (height - b.height * scale) / 2 - b.y * scale,
        });
    }, [canvasSize, getContentBoundsPx]);

    /** 画面中央のグリッド座標 */
    const getViewCenterGrid = useCallback(() => ({
        x: Math.max(0, Math.round((canvasSize.width  / 2 - stagePos.x) / stageScale / GRID_SIZE)),
        y: Math.max(0, Math.round((canvasSize.height / 2 - stagePos.y) / stageScale / GRID_SIZE)),
    }), [canvasSize, stagePos, stageScale]);

    const zoomBy = useCallback((factor: number) => {
        const { width, height } = canvasSize;
        const oldScale = stageScale;
        const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, oldScale * factor));
        if (newScale === oldScale) return;
        // 画面中央を基準にズーム
        const cx = width / 2, cy = height / 2;
        setStageScale(newScale);
        setStagePos({
            x: cx - (cx - stagePos.x) * (newScale / oldScale),
            y: cy - (cy - stagePos.y) * (newScale / oldScale),
        });
    }, [canvasSize, stageScale, stagePos]);

    /** 凡例の表示切り替え。まだ動かしていなければ会場の右外に置く。 */
    const toggleLegend = (visible: boolean) => {
        if (!visible) {
            onLegendChange({ ...legend, visible: false });
            return;
        }
        const isUnset = legend.x === 0 && legend.y === 0;
        onLegendChange({
            ...legend,
            visible: true,
            x: isUnset ? venueCols * GRID_SIZE + GRID_SIZE : legend.x,
            y: isUnset ? 0 : legend.y,
        });
    };

    // === 画像（PNG）エクスポート：表示範囲ではなく全体を出力 ===
    const runExportPng = () => {
        const stage = stageRef.current;
        if (!stage) return;

        const b = getContentBoundsPx();

        // 出力中だけ 等倍・原点に戻す（toDataURL の座標はステージ座標系のため）
        const prev = { scale: stage.scaleX(), x: stage.x(), y: stage.y() };
        stage.scale({ x: 1, y: 1 });
        stage.position({ x: 0, y: 0 });

        // グリッド線を隠し、背景色を敷く
        gridGroupRef.current?.visible(false);
        const bgNode = exportBgRef.current;
        if (bgNode) {
            bgNode.setAttrs({ x: b.x, y: b.y, width: b.width, height: b.height, fill: backgroundColor, visible: true });
            bgNode.moveToBottom();
        }
        stage.batchDraw();

        // キャンバスの上限を超えないよう解像度を調整
        const MAX_PIXELS = 40_000_000;
        const MAX_SIDE   = 12000;
        const pixelRatio = Math.max(1, Math.min(
            5,
            Math.sqrt(MAX_PIXELS / (b.width * b.height)),
            MAX_SIDE / b.width,
            MAX_SIDE / b.height,
        ));

        let dataUrl = '';
        try {
            dataUrl = stage.toDataURL({ ...b, pixelRatio });
        } finally {
            bgNode?.visible(false);
            gridGroupRef.current?.visible(true);
            stage.scale({ x: prev.scale, y: prev.scale });
            stage.position({ x: prev.x, y: prev.y });
            stage.batchDraw();
        }
        if (!dataUrl) return;

        const link = document.createElement('a');
        link.download = `${drawingMode === 'staff' ? 'staff-layout' : 'guide-map'}-${new Date().toISOString().slice(0, 10)}.png`;
        link.href = dataUrl;
        link.click();
    };

    // === ベクター画像（SVG）エクスポート ===
    const runExportSvg = () => {
        const b = getContentBoundsPx();

        const boothsSvg = placedBooths.map(bo => {
            const { width: widthMm, depth: depthMm } = getBoothSizeMm(bo, dims);
            const w = (widthMm / dims.gridUnitMm) * GRID_SIZE;
            const h = (depthMm / dims.gridUnitMm) * GRID_SIZE;
            const colors = resolveDisplayColors(bo, categoryColors, drawing);
            const rot = bo.rotation || 0;
            const table = getBoothRectOffset(rot, w, h);
            const gr = drawingMode === 'customer' ? guideRects.get(bo.id) : undefined;
            // 案内図は回転させず、重ならないよう計算済みの長方形（会場座標）で描く
            const r = gr
                ? { x: (gr.x - bo.x) * GRID_SIZE, y: (gr.y - bo.y) * GRID_SIZE, w: gr.w * GRID_SIZE, h: gr.h * GRID_SIZE }
                : { x: table.x, y: table.y, w, h };
            const rotSvg = gr ? 0 : rot;
            const detail = staffDetail(bo);
            const lines = bo.isEmptySlot ? [bo.seatNumber ?? '', '空き'] : drawingMode === 'customer'
                ? (drawing.guideNumberOnly || !bo.seatNumber ? [bo.seatNumber || bo.name] : [bo.seatNumber, bo.name])
                : [bo.seatNumber ? `${bo.seatNumber} ${bo.name}` : bo.name, detail].filter(Boolean);
            const baseSize = bo.fontSize ?? seatFontSize;
            const textSize = drawingMode === 'staff' && detail ? Math.max(6, baseSize * 0.8) : baseSize;
            // 矩形の中心（グループ内座標）。文字は逆回転させて水平に保つ。
            const cx = r.x + r.w / 2;
            const cy = r.y + r.h / 2;
            // 椅子は会場座標でまとめて描く（chairsSvg）
            const inset = gr ? 0 : Math.min(2, w / 8, h / 8);
            const tspans = lines.map((ln, i) =>
                `<tspan x="${cx}" dy="${i === 0 ? -((lines.length - 1) * 0.6) : 1.2}em">${escapeXml(String(ln))}</tspan>`).join('');

            return `<g transform="translate(${bo.x * GRID_SIZE}, ${bo.y * GRID_SIZE}) rotate(${rotSvg})">
                <rect x="${r.x + inset}" y="${r.y + inset}" width="${r.w - inset * 2}" height="${r.h - inset * 2}" fill="${colors.fill}" stroke="${colors.stroke}" stroke-width="2" rx="2" />
                <text x="${cx}" y="${cy}" font-family="sans-serif" font-size="${textSize}px" font-weight="bold" fill="${colors.text}" text-anchor="middle" dominant-baseline="central" transform="rotate(${-rotSvg}, ${cx}, ${cy})">${tspans}</text>
            </g>`;
        }).join('\n');

        const obstaclesSvg = obstacles.map(obs =>
            `<rect x="${obs.x * GRID_SIZE}" y="${obs.y * GRID_SIZE}" width="${obs.width * GRID_SIZE}" height="${obs.height * GRID_SIZE}" fill="none" stroke="${obs.color ?? obstacleColor}" stroke-width="${obs.strokeWidth ?? obstacleStrokeWidth}" stroke-dasharray="4 4" />`,
        ).join('\n');

        const entrancesSvg = entrances.map(en => {
            const w = en.width  * GRID_SIZE;
            const h = en.height * GRID_SIZE;
            const color    = resolveEntranceColor(en);
            const strokeW  = resolveEntranceStrokeWidth(en);
            const rot      = en.rotation ?? 0;
            const label    = resolveEntranceLabel(en);
            const fontSize = resolveEntranceFontSize(en, h);
            const arrow    = getEntranceArrowPoints(w, h);
            const head     = getEntranceArrowHeadSize(arrow.len);
            const cx = w / 2;
            const cy = h / 2;

            // 矢印は marker を使わず三角形で描く（ビューアによる差を避ける）
            const arrowSvg = en.showArrow === false ? '' : `
                <line x1="${arrow.x1}" y1="${arrow.y1}" x2="${arrow.x2}" y2="${arrow.y2 - head}" stroke="${color}" stroke-width="${strokeW}" stroke-linecap="round" />
                <polygon points="${arrow.x2},${arrow.y2} ${arrow.x2 - head / 2},${arrow.y2 - head} ${arrow.x2 + head / 2},${arrow.y2 - head}" fill="${color}" />`;

            return `<g transform="translate(${en.x * GRID_SIZE}, ${en.y * GRID_SIZE}) rotate(${rot})">
                <rect x="0" y="0" width="${w}" height="${h}" fill="${color}" fill-opacity="0.15" stroke="${color}" stroke-width="${strokeW}" rx="2" />
                ${arrowSvg}
                ${label ? `<text x="${cx}" y="${cy}" font-family="sans-serif" font-size="${fontSize}px" font-weight="bold" fill="${color}" text-anchor="middle" dominant-baseline="central" transform="rotate(${-rot}, ${cx}, ${cy})">${escapeXml(label)}</text>` : ''}
            </g>`;
        }).join('\n');

        const textLabelsSvg = textLabels.map(l => {
            const fontStyle = l.fontStyle || '';
            const fw = fontStyle.includes('bold')   ? 'bold'   : 'normal';
            const fs = fontStyle.includes('italic') ? 'italic' : 'normal';
            return `<text x="${l.x}" y="${l.y + l.fontSize}" font-family="sans-serif" font-size="${l.fontSize}px" font-weight="${fw}" font-style="${fs}" fill="${l.color}" transform="rotate(${l.rotation ?? 0}, ${l.x}, ${l.y})">${escapeXml(l.text)}</text>`;
        }).join('\n');

        let bgSvg = '';
        if (bgImage && isBgVisible) {
            const canvas = document.createElement('canvas');
            canvas.width  = bgImage.naturalWidth;
            canvas.height = bgImage.naturalHeight;
            const ctx = canvas.getContext('2d');
            if (ctx) {
                ctx.drawImage(bgImage, 0, 0);
                bgSvg = `<image href="${canvas.toDataURL('image/png')}" x="${bgConfig.x}" y="${bgConfig.y}" width="${bgImage.width * bgConfig.scaleX}" height="${bgImage.height * bgConfig.scaleY}" transform="rotate(${bgConfig.rotation} ${bgConfig.x} ${bgConfig.y})" opacity="${bgConfig.opacity}" />`;
            }
        }

        const venueSvg = `<rect x="0" y="0" width="${venueCols * GRID_SIZE}" height="${venueRows * GRID_SIZE}" fill="none" stroke="#334155" stroke-width="3" />`;

        const L = legendLayout;
        const legendSvg = !isLegendShown ? '' : `<g transform="translate(${legend.x}, ${legend.y}) scale(${legend.scale})">
            <rect x="0" y="0" width="${L.width}" height="${L.height}" rx="${Math.round(L.fs / 2)}" fill="#ffffff" fill-opacity="0.93" stroke="#94a3b8" stroke-width="1.5" />
            ${legend.title ? `<text x="${L.pad}" y="${L.pad + L.titleH / 2}" font-family="sans-serif" font-size="${L.fs * 1.05}px" font-weight="bold" fill="#334155" dominant-baseline="central">${escapeXml(legend.title)}</text>` : ''}
            ${legendItems.map((it, i) => {
                const rowY = L.pad + L.titleH + i * L.rowH;
                return `<rect x="${L.pad}" y="${rowY + (L.rowH - L.swatch) / 2}" width="${L.swatch}" height="${L.swatch}" rx="3" fill="${it.fill}" stroke="${it.stroke}" stroke-width="2" />
            <text x="${L.pad + L.swatch + L.gap}" y="${rowY + L.rowH / 2}" font-family="sans-serif" font-size="${L.fs}px" fill="#334155" dominant-baseline="central">${escapeXml(it.key)}</text>`;
            }).join('\n')}
        </g>`;

        const chairsSvg = [...chairMarks.entries()].map(([id, marks]) => {
            const bo = placedBooths.find(x => x.id === id);
            const stroke = bo ? resolveDisplayColors(bo, categoryColors, drawing).stroke : '#334155';
            return marks.map(c => {
                const sz = c.size * GRID_SIZE;
                return `<rect x="${c.x * GRID_SIZE}" y="${c.y * GRID_SIZE}" width="${sz}" height="${sz}" rx="${sz / 3}" fill="#ffffff" stroke="${stroke}" stroke-width="1.5" />`;
            }).join('');
        }).join('\n');

        const outletsSvg = drawingMode !== 'staff' ? '' : outlets.map(o =>
            `<g transform="translate(${o.x * GRID_SIZE}, ${o.y * GRID_SIZE})"><circle r="11" fill="#fde047" stroke="#a16207" stroke-width="2" /><text font-family="sans-serif" font-size="13px" text-anchor="middle" dominant-baseline="central" fill="#713f12">⚡</text></g>`,
        ).join('\n');

        const LL = listLayout;
        const listSvg = !isListShown ? '' : `<g transform="translate(${listPos.x}, ${listPos.y}) scale(${listCfg.scale})">
            <rect x="0" y="0" width="${LL.width}" height="${LL.height}" rx="${Math.round(LL.fs / 2)}" fill="#ffffff" fill-opacity="0.95" stroke="#94a3b8" stroke-width="1.5" />
            ${listCfg.title ? `<text x="${LL.pad}" y="${LL.pad + LL.titleH / 2}" font-family="sans-serif" font-size="${LL.fs * 1.1}px" font-weight="bold" fill="#1e293b" dominant-baseline="central">${escapeXml(listCfg.title)}</text>` : ''}
            ${listData.summary.map((line, i) => `<text x="${LL.pad}" y="${LL.pad + LL.titleH + i * LL.rowH + LL.rowH / 2}" font-family="sans-serif" font-size="${LL.fs}px" fill="#334155" dominant-baseline="central">${escapeXml(line)}</text>`).join('\n')}
            ${listData.rows.map((row, i) => {
                const p = listRowPos(LL, i);
                const bo = placedBooths.find(x => x.id === row.boothId);
                const c = bo ? resolveDisplayColors(bo, categoryColors, drawing) : { fill: '#fff', stroke: '#999' };
                const numX = p.x + LL.swatch + LL.gap;
                const textX = numX + (LL.numW ? LL.numW + LL.gap : 0);
                return `<rect x="${p.x}" y="${p.y + (LL.rowH - LL.swatch) / 2}" width="${LL.swatch}" height="${LL.swatch}" rx="2" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.5" />
            <text x="${numX}" y="${p.y + LL.rowH / 2}" font-family="sans-serif" font-size="${LL.fs}px" font-weight="bold" fill="#0f172a" dominant-baseline="central">${escapeXml(row.number)}</text>
            <text x="${textX}" y="${p.y + LL.rowH / 2}" font-family="sans-serif" font-size="${LL.fs}px" fill="#334155" dominant-baseline="central">${escapeXml(row.text)}</text>`;
            }).join('\n')}
        </g>`;

        const svgString = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x} ${b.y} ${b.width} ${b.height}" width="${Math.round(b.width)}" height="${Math.round(b.height)}">
            <rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="${backgroundColor}" />
            ${bgSvg}
            ${venueSvg}
            ${obstaclesSvg}
            ${entrancesSvg}
            ${chairsSvg}
            ${boothsSvg}
            ${outletsSvg}
            ${textLabelsSvg}
            ${legendSvg}
            ${listSvg}
        </svg>`;

        const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${drawingMode === 'staff' ? 'staff-layout' : 'guide-map'}-${new Date().toISOString().slice(0, 10)}.svg`;
        link.click();
        URL.revokeObjectURL(url);
    };

    // 選択中のハンドル・強調枠が出力に写り込まないよう、
    // 選択を解除した状態で再描画されてから書き出す。
    const [pendingExport, setPendingExport] = useState<'png' | 'svg' | null>(null);

    const clearSelection = () => {
        setSelectedBoothId(null);
        setSelectedBoothIds(new Set());
        setSelectedObstacleId(null);
        setSelectedEntranceId(null);
        setSelectedTextId(null);
    };

    useEffect(() => {
        if (!pendingExport) return;
        const id = requestAnimationFrame(() => {
            if (pendingExport === 'png') runExportPng();
            else runExportSvg();
            setPendingExport(null);
        });
        return () => cancelAnimationFrame(id);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingExport]);

    // === テキスト追加（キャンバスクリック） ===
    const handleAddText = (stageX: number, stageY: number) => {
        const newLabel: TextLabel = {
            id:        `text-${Date.now()}`,
            text:      'テキスト',
            x:         stageX,
            y:         stageY,
            fontSize:  textSettings.fontSize,
            color:     textSettings.color,
            fontStyle: textSettings.fontStyle,
            rotation:  0,
        };
        onTextLabelsChange([...textLabels, newLabel]);
        setSelectedTextId(newLabel.id);
        setActiveTool('none');
    };

    // Handle Resize
    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        const updateSize = () =>
            setCanvasSize({ width: el.offsetWidth, height: el.offsetHeight });
        updateSize();
        const ro = new ResizeObserver(updateSize);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    // 初回だけ自動で全体表示
    const didInitialFitRef = useRef(false);
    useEffect(() => {
        if (didInitialFitRef.current) return;
        if (canvasSize.width > 0 && canvasSize.height > 0) {
            didInitialFitRef.current = true;
            fitToView();
        }
    }, [canvasSize, fitToView]);

    // Handle Mode Changes
    useEffect(() => {
        setActiveTool(prev => (TOOLS_BY_MODE[mode].includes(prev) ? prev : 'none'));
        if (mode === 'booth') {
            setSelectedObstacleId(null);
            setSelectedEntranceId(null);
            setIsBgEditing(false);
            setIsCalibrating(false);
            setCalibrationPoints([]);
        } else {
            setSelectedBoothId(null);
            setSelectedBoothIds(new Set());
            setDragSelect(null);
        }
    }, [mode]);

    // スペースキーでパン（PC）
    useEffect(() => {
        const down = (e: KeyboardEvent) => {
            if (e.code === 'Space' && !isTypingTarget()) {
                e.preventDefault();
                setIsSpacePanning(true);
            }
        };
        const up = (e: KeyboardEvent) => { if (e.code === 'Space') setIsSpacePanning(false); };
        const blur = () => setIsSpacePanning(false);
        window.addEventListener('keydown', down);
        window.addEventListener('keyup', up);
        window.addEventListener('blur', blur);
        return () => {
            window.removeEventListener('keydown', down);
            window.removeEventListener('keyup', up);
            window.removeEventListener('blur', blur);
        };
    }, []);

    // --- ブースの削除・カラー変更ヘルパー ---
    const targetBoothIds = useCallback(() => {
        if (selectedBoothIds.size > 0) return selectedBoothIds;
        if (selectedBoothId) return new Set([selectedBoothId]);
        return new Set<string>();
    }, [selectedBoothIds, selectedBoothId]);

    const deleteSelectedBooths = () => {
        const ids = targetBoothIds();
        if (ids.size === 0) return;
        onBoothsChange(booths.filter(b => !ids.has(b.id)));
        setSelectedBoothId(null);
        setSelectedBoothIds(new Set());
    };

    /** 配置済みブースを未配置トレイに戻す */
    const unplaceSelectedBooths = () => {
        const ids = targetBoothIds();
        if (ids.size === 0) return;
        onBoothsChange(booths.map(b => (ids.has(b.id) ? { ...b, isPlaced: false } : b)));
        setSelectedBoothId(null);
        setSelectedBoothIds(new Set());
        setIsTrayOpen(true);
    };

    const updateSelectedBoothsColor = (color: string, target: 'stroke' | 'fill' | 'text') => {
        const ids = targetBoothIds();
        if (ids.size === 0) return;
        onBoothsChange(booths.map(b => {
            if (!ids.has(b.id)) return b;
            if (target === 'stroke') return { ...b, strokeColor: color };
            if (target === 'fill')   return { ...b, fillColor: color };
            return { ...b, textColor: color };
        }), { coalesceKey: `booth-color-${target}` });
    };

    const updateSelectedBoothsFontSize = (size: number) => {
        const ids = targetBoothIds();
        if (ids.size === 0) return;
        onBoothsChange(
            booths.map(b => (ids.has(b.id) ? { ...b, fontSize: size } : b)),
            { coalesceKey: 'booth-font-size' },
        );
    };

    const resetBoothFontSize = (boothId: string) => {
        onBoothsChange(booths.map(b => {
            if (b.id !== boothId) return b;
            const next = { ...b };
            delete next.fontSize;
            return next;
        }));
    };

    const resetBoothColor = (boothId: string, target: 'stroke' | 'fill' | 'text') => {
        const field = target === 'stroke' ? 'strokeColor' : target === 'fill' ? 'fillColor' : 'textColor';
        onBoothsChange(booths.map(b => {
            if (b.id !== boothId) return b;
            const next = { ...b };
            delete next[field];
            return next;
        }));
    };

    // --- 指定座標にブースを置いた場合に他のブース・障害物・会場外と干渉するか ---
    const checkBoothCollision = useCallback((movingId: string, newX: number, newY: number, boothList: Booth[]) => {
        const moving = boothList.find(b => b.id === movingId);
        if (!moving) return false;
        const rect = getBoothGridBounds({ ...moving, x: newX, y: newY }, dims);
        if (rect.x < 0 || rect.y < 0 || rect.x + rect.w > venueCols || rect.y + rect.h > venueRows) return true;
        if (blockedRects.some(o => rectsOverlap(rect, o))) return true;
        return boothList.some(b =>
            b.id !== movingId &&
            b.isPlaced !== false &&
            rectsOverlap(rect, getBoothGridBounds(b, dims)),
        );
    }, [dims, venueCols, venueRows, blockedRects]);

    // --- 重ならない最近傍グリッドを探す（新規追加・トレイからの配置で使用） ---
    const findFreePosition = useCallback((movingId: string, preferX: number, preferY: number, boothList: Booth[]) => {
        for (let r = 0; r <= 40; r++) {
            for (let dx = -r; dx <= r; dx++) {
                for (let dy = -r; dy <= r; dy++) {
                    if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                    const nx = Math.max(0, preferX + dx);
                    const ny = Math.max(0, preferY + dy);
                    if (!checkBoothCollision(movingId, nx, ny, boothList)) return { x: nx, y: ny };
                }
            }
        }
        return { x: preferX, y: preferY };
    }, [checkBoothCollision]);

    // --- ブースを新規追加 ---
    const handleAddBooth = () => {
        const center = getViewCenterGrid();
        const id = `booth-${Date.now()}`;
        const draft: Booth = {
            id,
            name: '新規ブース',
            size: 1.0,
            category: 'その他',
            preferences: { wall: false },
            x: center.x,
            y: center.y,
            rotation: 0,
            isPlaced: true,
        };
        const pos = findFreePosition(id, center.x, center.y, [...booths, draft]);
        onBoothsChange([...booths, { ...draft, x: pos.x, y: pos.y }]);
        setSelectedBoothId(id);
        setSelectedBoothIds(new Set([id]));
    };

    // --- 未配置トレイからキャンバスへ配置 ---
    const placeBoothFromTray = (boothId: string) => {
        const center = getViewCenterGrid();
        const target = booths.find(b => b.id === boothId);
        if (!target) return;
        const candidate = { ...target, x: center.x, y: center.y, isPlaced: true };
        const pos = findFreePosition(
            boothId,
            center.x,
            center.y,
            booths.map(b => (b.id === boothId ? candidate : b)),
        );
        onBoothsChange(booths.map(b =>
            b.id === boothId ? { ...b, x: pos.x, y: pos.y, isPlaced: true } : b,
        ));
        setSelectedBoothId(boothId);
        setSelectedBoothIds(new Set([boothId]));
    };

    // Keyboard Shortcuts
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (isTypingTarget()) return;

            if (e.key === 'Escape') {
                setSelectedBoothId(null);
                setSelectedBoothIds(new Set());
                setSelectedObstacleId(null);
                setSelectedEntranceId(null);
                setSelectedTextId(null);
                return;
            }

            if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
                if (mode === 'booth') {
                    e.preventDefault();
                    setSelectedBoothIds(new Set(placedBooths.map(b => b.id)));
                    setSelectedBoothId(null);
                }
                return;
            }

            if (e.key === 'Delete' || e.key === 'Backspace') {
                if (mode === 'booth' && (selectedBoothId || selectedBoothIds.size > 0)) {
                    deleteSelectedBooths();
                } else if (mode === 'venue' && selectedObstacleId) {
                    onObstaclesChange(obstacles.filter(o => o.id !== selectedObstacleId));
                    setSelectedObstacleId(null);
                } else if (mode === 'venue' && selectedEntranceId) {
                    onEntrancesChange(entrances.filter(en => en.id !== selectedEntranceId));
                    setSelectedEntranceId(null);
                } else if (selectedTextId) {
                    onTextLabelsChange(textLabels.filter(t => t.id !== selectedTextId));
                    setSelectedTextId(null);
                }
                return;
            }

            if (e.key === 'r' && mode === 'booth' && (selectedBoothId || selectedBoothIds.size > 0)) {
                rotateSelectedBooths();
                return;
            }

            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
                if (mode === 'booth' && (selectedBoothId || selectedBoothIds.size > 0)) {
                    e.preventDefault();
                    const step = e.shiftKey ? 5 : 1;
                    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
                    const dy = e.key === 'ArrowUp'   ? -step : e.key === 'ArrowDown'  ? step : 0;
                    const ids = targetBoothIds();
                    onBoothsChange(booths.map(b =>
                        ids.has(b.id)
                            ? { ...b, x: Math.max(0, b.x + dx), y: Math.max(0, b.y + dy) }
                            : b,
                    ));
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    });

    // --- 下絵をbase64に変換 ---
    // AIに送る用。大きな写真は送信上限を超えるので、長辺 2000px の JPEG に縮める（結果は画像比の千分率なので精度は変わらない）
    const imageToDataUrl = (img: HTMLImageElement): string | null => {
        const k = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width  = Math.round(img.naturalWidth * k);
        canvas.height = Math.round(img.naturalHeight * k);
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.9);
    };
    const getBgImageBase64 = (): string | null => (bgImage ? imageToDataUrl(bgImage) : null);

    // --- 会場図面をAIで読み取る（寸法→縮尺・会場の広さ、柱・壁）。言葉の補足もつけられる ---
    type BgCfg = typeof bgConfig;
    const [isReadingDims, setIsReadingDims] = useState(false);
    const [importDialog, setImportDialog] = useState(false);
    const [importNote, setImportNote] = useState('');
    const [importScale, setImportScale] = useState(true);
    const [importObstacles, setImportObstacles] = useState(true);

    /** 寸法を読み取って縮尺を合わせる。合わせた下絵の設定を返す（合わせなければ null） */
    const autoScaleFromDimensions = async (img: HTMLImageElement, dataUrl: string, note: string): Promise<BgCfg | null> => {
        const res = await fetch('/api/read-dimensions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ image: dataUrl, instruction: note }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '寸法の読み取りに失敗しました');
        if (!data.found) {
            alert('図面から寸法を読み取れませんでした。補足欄に「横幅は18m」のように書いて読み直すか、「縮尺合わせ」で長さがわかっている2点をタップして合わせてください。');
            return null;
        }
        const imgW = img.width, imgH = img.height;
        const v = data.venue as { x: number; y: number; width: number; height: number };
        const venuePxW = (v.width / 1000) * imgW;
        const venuePxH = (v.height / 1000) * imgH;
        const scale = ((data.widthMm / dims.gridUnitMm) * GRID_SIZE) / venuePxW;
        // 奥行きが読めなければ、図面の縦横比から求める
        const depthFromImage = ((venuePxH * scale) / GRID_SIZE) * dims.gridUnitMm;
        const depthMm: number = data.heightMm > 0 ? data.heightMm : Math.round(depthFromImage / 100) * 100;
        const mismatch = data.heightMm > 0 && Math.abs(depthFromImage / data.heightMm - 1) > 0.1;
        const fmt = (n: number) => Math.round(n).toLocaleString('ja-JP');
        const msg =
            `図面の寸法を読み取りました。\n\n横幅 ${fmt(data.widthMm)} mm × 奥行き ${fmt(depthMm)} mm` +
            (data.heightMm > 0 ? '' : '（奥行きは図面の縦横比から計算）') +
            (data.evidence ? `\n根拠: ${data.evidence}` : '') +
            (mismatch ? '\n\n※ 横と奥行きの寸法の比率が図面の見た目と合いません。読み間違いの可能性があります。' : '') +
            '\n\nこの寸法で下絵の縮尺と会場の広さを合わせますか？';
        if (!window.confirm(msg)) return null;
        const next: BgCfg = {
            ...bgConfig,
            x: -(v.x / 1000) * imgW * scale,
            y: -(v.y / 1000) * imgH * scale,
            scaleX: scale,
            scaleY: scale,
            rotation: 0,
        };
        setBgConfig(next);
        onVenueSizeMmChange?.(data.widthMm, depthMm);
        setIsBgEditing(false);
        return next;
    };

    /** 柱・壁を読み取り、下絵の置き場所に合わせて会場に置く */
    const detectObstacles = async (img: HTMLImageElement, dataUrl: string, note: string, cfg: BgCfg): Promise<number> => {
        const res = await fetch('/api/analyze-venue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ image: dataUrl, provider: aiProvider, instruction: note }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '柱・壁の読み取りに失敗しました');
        const raw: { id: string; type: Obstacle['type']; x: number; y: number; width: number; height: number }[] =
            Array.isArray(data) ? data : (data.obstacles || []);
        // 画像に対する千分率 → 下絵の置き場所・縮尺・回転を反映して会場のマス目に直す
        const imgW = img.width * cfg.scaleX;
        const imgH = img.height * cfg.scaleY;
        const rad = (cfg.rotation * Math.PI) / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        const newObstacles: Obstacle[] = raw.map(o => {
            const lx = (o.x / 1000) * imgW, ly = (o.y / 1000) * imgH;
            return {
                id: o.id,
                type: o.type,
                x: (cfg.x + lx * cos - ly * sin) / GRID_SIZE,
                y: (cfg.y + lx * sin + ly * cos) / GRID_SIZE,
                width: Math.max(0.1, ((o.width / 1000) * imgW) / GRID_SIZE),
                height: Math.max(0.1, ((o.height / 1000) * imgH) / GRID_SIZE),
                rotation: cfg.rotation,
            };
        });
        onObstaclesChange([...obstacles, ...newObstacles]);
        return newObstacles.length;
    };

    const runVenueImport = async () => {
        if (!bgImage) return;
        const dataUrl = imageToDataUrl(bgImage);
        if (!dataUrl) { alert('下絵の読み込みに失敗しました'); return; }
        setImportDialog(false);
        setIsReadingDims(true);
        const done: string[] = [];
        try {
            let cfg: BgCfg = bgConfig;
            if (importScale) {
                const scaled = await autoScaleFromDimensions(bgImage, dataUrl, importNote);
                if (scaled) { cfg = scaled; done.push('縮尺と会場の広さを合わせました'); }
            }
            if (importObstacles) {
                const n = await detectObstacles(bgImage, dataUrl, importNote, cfg);
                done.push(`壁・柱・使わない場所を ${n}個 置きました。ずれている物は選んで直すか、消してください`);
            }
            if (done.length) alert(done.join('。\n') + '。');
        } catch (err: unknown) {
            alert(`図面の読み取り: ${err instanceof Error ? err.message : 'エラーが発生しました'}` +
                (done.length ? `\n（${done.join('、')}）` : '') + '\n「縮尺合わせ」で手動で合わせることもできます。');
        } finally {
            setIsReadingDims(false);
        }
    };

    // --- Background Image Handlers ---
    const handleBgUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            const img = new window.Image();
            img.src = event.target?.result as string;
            img.onload = () => {
                setBgImage(img);
                setBgConfig({ x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 0.5 });
                setIsBgEditing(true);
                setActiveTool('none');
                setIsUnderlayOpen(false);
                // 読み込んだらすぐ、AIで読み取るか聞く（言葉の補足もここで書ける）
                setImportDialog(true);
            };
        };
        reader.readAsDataURL(file);
    };

    const handleBgTransformEnd = () => {
        const node = bgNodeRef.current;
        if (!node) return;
        setBgConfig({
            ...bgConfig,
            x: node.x(), y: node.y(),
            scaleX: node.scaleX(), scaleY: node.scaleY(),
            rotation: node.rotation(),
        });
    };

    const handleBgDragEnd = (e: any) => {
        setBgConfig({ ...bgConfig, x: e.target.x(), y: e.target.y() });
    };

    // --- Grid Rendering（会場サイズに追従 / 5マスごとに主線） ---
    const showMinorGrid = stageScale > 0.3;
    const gridLines = useMemo(() => {
        const lines: React.ReactElement[] = [];
        const w = venueCols * GRID_SIZE;
        const h = venueRows * GRID_SIZE;
        for (let i = 0; i <= venueCols; i++) {
            const major = i % 5 === 0;
            if (!major && !showMinorGrid) continue;
            lines.push(<Line key={`v-${i}`} points={[i * GRID_SIZE, 0, i * GRID_SIZE, h]}
                stroke={major ? '#c7d2dd' : '#e9edf2'} strokeWidth={1} listening={false} perfectDrawEnabled={false} />);
        }
        for (let i = 0; i <= venueRows; i++) {
            const major = i % 5 === 0;
            if (!major && !showMinorGrid) continue;
            lines.push(<Line key={`h-${i}`} points={[0, i * GRID_SIZE, w, i * GRID_SIZE]}
                stroke={major ? '#c7d2dd' : '#e9edf2'} strokeWidth={1} listening={false} perfectDrawEnabled={false} />);
        }
        return lines;
    }, [venueCols, venueRows, showMinorGrid]);

    // --- Obstacle Logic ---
    const findObstacleAt = (gx: number, gy: number) =>
        obstacles.find(obs =>
            gx >= obs.x && gx < obs.x + obs.width &&
            gy >= obs.y && gy < obs.y + obs.height);

    const handleObstacleChange = (updatedObstacle: Obstacle) => {
        onObstaclesChange(obstacles.map(obs => obs.id === updatedObstacle.id ? updatedObstacle : obs));
    };

    const selectedObstacle = obstacles.find(o => o.id === selectedObstacleId) ?? null;

    /** 障害物の実寸 (mm)。内部はマス単位で持つので端数もそのまま扱える */
    const getObstacleSizeMm = (obs: Obstacle) => ({
        width:  Math.round(obs.width  * dims.gridUnitMm),
        height: Math.round(obs.height * dims.gridUnitMm),
    });

    /** mm 指定で障害物のサイズを更新する（マス目の倍数でなくてよい） */
    const updateObstacleSizeMm = (obs: Obstacle, widthMm: number, heightMm: number) => {
        handleObstacleChange({
            ...obs,
            width:  Math.max(MIN_OBSTACLE_MM, widthMm)  / dims.gridUnitMm,
            height: Math.max(MIN_OBSTACLE_MM, heightMm) / dims.gridUnitMm,
        });
    };

    // --- Entrance Logic ---
    const findEntranceAt = (gx: number, gy: number) =>
        entrances.find(en =>
            gx >= en.x && gx < en.x + en.width &&
            gy >= en.y && gy < en.y + en.height);

    const handleEntranceChange = (updated: Entrance, opts?: ChangeOptions) => {
        onEntrancesChange(entrances.map(en => en.id === updated.id ? updated : en), opts);
    };

    const selectedEntrance = entrances.find(en => en.id === selectedEntranceId) ?? null;

    /** 入口の実寸 (mm)。内部はマス単位で持つので端数もそのまま扱える */
    const getEntranceSizeMm = (en: Entrance) => ({
        width:  Math.round(en.width  * dims.gridUnitMm),
        height: Math.round(en.height * dims.gridUnitMm),
    });

    /** mm 指定で入口のサイズを更新する（マス目の倍数でなくてよい） */
    const updateEntranceSizeMm = (en: Entrance, widthMm: number, heightMm: number) => {
        handleEntranceChange({
            ...en,
            width:  Math.max(MIN_ENTRANCE_MM, widthMm)  / dims.gridUnitMm,
            height: Math.max(MIN_ENTRANCE_MM, heightMm) / dims.gridUnitMm,
        });
    };

    /** 入口を1つ作る。位置はグリッド座標、サイズはマス単位。 */
    const createEntrance = (x: number, y: number, width: number, height: number): Entrance => ({
        id: `ent-${Date.now()}`,
        x, y, width, height,
        rotation: 0,
        label: entranceLabel,
        color: entranceColor,
        showArrow: true,
    });

    const addEntranceAtViewCenter = () => {
        const center = getViewCenterGrid();
        const ent = createEntrance(
            center.x, center.y,
            // 指定した mm をそのまま使う（マス目の倍数に丸めない）
            Math.max(MIN_ENTRANCE_MM, entranceDimW) / dims.gridUnitMm,
            Math.max(MIN_ENTRANCE_MM, entranceDimH) / dims.gridUnitMm,
        );
        onEntrancesChange([...entrances, ent]);
        // 作った直後に名前や向きを直せるよう、選択したうえで移動ツールに戻す
        setActiveTool('none');
        setSelectedEntranceId(ent.id);
    };

    /** マス表示用: 2.67 のような端数を読みやすく丸める */
    const formatGrid = (n: number) => String(Math.round(n * 100) / 100);

    // --- Mouse / Touch Handlers for Stage ---
    const getGridPos = (stageX: number, stageY: number) => ({
        gx: Math.floor((stageX - stagePos.x) / (stageScale * GRID_SIZE)),
        gy: Math.floor((stageY - stagePos.y) / (stageScale * GRID_SIZE)),
    });

    const handleEraser = (gx: number, gy: number) => {
        const existingObs = findObstacleAt(gx, gy);
        if (existingObs) onObstaclesChange(obstacles.filter(o => o.id !== existingObs.id));
        const existingEnt = findEntranceAt(gx, gy);
        if (existingEnt) onEntrancesChange(entrances.filter(en => en.id !== existingEnt.id));
        // コンセントはマスの中心付近をなぞったら消す
        const near = outlets.filter(o => Math.hypot(o.x - (gx + 0.5), o.y - (gy + 0.5)) < 1);
        if (near.length) onOutletsChange(outlets.filter(o => !near.includes(o)));
    };

    const handleMouseDown = (e: any) => {
        const stage = e.target.getStage();
        if (!stage) return;

        const fromTouch = !!e.evt?.touches || Date.now() - lastTouchAtRef.current < 700;

        // 中ボタン（ホイールボタン）: パン開始
        if (e.evt?.button === 1) {
            e.evt.preventDefault();
            isPanningRef.current = true;
            panStartRef.current = {
                x: e.evt.clientX, y: e.evt.clientY,
                stagePosX: stage.x(), stagePosY: stage.y(),
            };
            return;
        }

        // スペース押下中はステージのドラッグ（パン）に専念
        if (isSpacePanning) return;

        const clickedOnStage = e.target === stage;
        if (clickedOnStage) {
            setSelectedBoothId(null);
            setSelectedObstacleId(null);
            setSelectedEntranceId(null);
            setSelectedTextId(null);

            if (activeTool === 'text') {
                const pos = stage.getPointerPosition();
                if (pos) {
                    handleAddText(
                        (pos.x - stage.x()) / stage.scaleX(),
                        (pos.y - stage.y()) / stage.scaleY(),
                    );
                }
                return;
            }

            // マウス操作時のみ範囲選択。タッチは1本指パンを優先。
            if (mode === 'booth' && !fromTouch) {
                stage.stopDrag();
                setSelectedBoothIds(new Set());
                const pos = stage.getPointerPosition();
                if (pos) {
                    const stageX = (pos.x - stage.x()) / stage.scaleX();
                    const stageY = (pos.y - stage.y()) / stage.scaleY();
                    isDragSelectingRef.current = true;
                    setDragSelect({ startX: stageX, startY: stageY, endX: stageX, endY: stageY });
                }
                return;
            }
        }

        // Calibration Logic
        if (isCalibrating && bgImage) {
            const pos = stage.getPointerPosition();
            if (pos) {
                const point = {
                    x: (pos.x - stage.x()) / stage.scaleX(),
                    y: (pos.y - stage.y()) / stage.scaleY(),
                };
                const newPoints = [...calibrationPoints, point];
                setCalibrationPoints(newPoints);

                if (newPoints.length === 2) {
                    setTimeout(() => {
                        const [p1, p2] = newPoints;
                        const distPx = Math.hypot(p2.x - p1.x, p2.y - p1.y);
                        const input = window.prompt('2点間の実際の距離(mm)を入力してください:', '5000');
                        if (input) {
                            const realDistMm = parseFloat(input);
                            if (!isNaN(realDistMm) && realDistMm > 0 && distPx > 0) {
                                const targetDistPx = (realDistMm / dims.gridUnitMm) * GRID_SIZE;
                                const scaleFactor = targetDistPx / distPx;
                                setBgConfig(prev => ({
                                    ...prev,
                                    scaleX: prev.scaleX * scaleFactor,
                                    scaleY: prev.scaleY * scaleFactor,
                                }));
                            }
                        }
                        setIsCalibrating(false);
                        setCalibrationPoints([]);
                    }, 100);
                }
            }
            return;
        }

        if (isBgEditing) return;

        if (mode === 'venue' && activeTool === 'none') {
            setSelectedObstacleId(null);
            setSelectedEntranceId(null);
            return;
        }

        if (mode === 'venue' && activeTool === 'outlet') {
            // コンセントはタップした位置に1つ置く（半マス単位に丸める）
            const pos = stage.getPointerPosition();
            if (pos) {
                const x = Math.round(((pos.x - stage.x()) / stage.scaleX() / GRID_SIZE) * 2) / 2;
                const y = Math.round(((pos.y - stage.y()) / stage.scaleY() / GRID_SIZE) * 2) / 2;
                onOutletsChange([...outlets, { id: `outlet-${Date.now()}`, x, y }]);
            }
            return;
        }

        if (mode === 'venue' && activeTool !== 'none' && activeTool !== 'text') {
            isPaintingRef.current = true;
            const pos = stage.getPointerPosition();
            if (pos) {
                const { gx, gy } = getGridPos(pos.x, pos.y);
                dragStartRef.current = { gx, gy };
                if (activeTool === 'eraser') handleEraser(gx, gy);
                else setPreviewRect({ x: gx, y: gy, w: 1, h: 1 });
            }
        }
    };

    const handleMouseMove = (e: any) => {
        if (isPanningRef.current && panStartRef.current) {
            const stage = e.target.getStage();
            if (!stage) return;
            const newPos = {
                x: panStartRef.current.stagePosX + (e.evt.clientX - panStartRef.current.x),
                y: panStartRef.current.stagePosY + (e.evt.clientY - panStartRef.current.y),
            };
            setStagePos(newPos);
            stage.position(newPos);
            stage.batchDraw();
            return;
        }

        if (isBgEditing || isCalibrating) return;

        const stage = e.target.getStage();
        if (!stage) return;

        if (isDragSelectingRef.current && dragSelect) {
            const pos = stage.getPointerPosition();
            if (pos) {
                setDragSelect(prev => prev ? {
                    ...prev,
                    endX: (pos.x - stage.x()) / stage.scaleX(),
                    endY: (pos.y - stage.y()) / stage.scaleY(),
                } : null);
            }
            return;
        }

        if (isPaintingRef.current && mode === 'venue') {
            const pos = stage.getPointerPosition();
            if (!pos) return;
            const { gx, gy } = getGridPos(pos.x, pos.y);
            if (activeTool === 'eraser') {
                handleEraser(gx, gy);
            } else if (dragStartRef.current) {
                const startX = Math.min(dragStartRef.current.gx, gx);
                const startY = Math.min(dragStartRef.current.gy, gy);
                setPreviewRect({
                    x: startX,
                    y: startY,
                    w: Math.max(dragStartRef.current.gx, gx) - startX + 1,
                    h: Math.max(dragStartRef.current.gy, gy) - startY + 1,
                });
            }
        }
    };

    const handleMouseUp = () => {
        if (isPanningRef.current) {
            isPanningRef.current = false;
            panStartRef.current = null;
            return;
        }
        if (isCalibrating) return;

        if (isDragSelectingRef.current && dragSelect) {
            isDragSelectingRef.current = false;
            const minX = Math.min(dragSelect.startX, dragSelect.endX);
            const maxX = Math.max(dragSelect.startX, dragSelect.endX);
            const minY = Math.min(dragSelect.startY, dragSelect.endY);
            const maxY = Math.max(dragSelect.startY, dragSelect.endY);
            const box = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };

            const selected = new Set<string>();
            placedBooths.forEach(b => {
                // 回転を考慮した占有矩形で判定
                const g = getBoothGridBounds(b, dims);
                const r = { x: g.x * GRID_SIZE, y: g.y * GRID_SIZE, w: g.w * GRID_SIZE, h: g.h * GRID_SIZE };
                if (rectsOverlap(r, box)) selected.add(b.id);
            });
            setSelectedBoothIds(selected);
            setSelectedBoothId(selected.size === 1 ? Array.from(selected)[0] : null);
            setDragSelect(null);
            return;
        }

        if (isPaintingRef.current && mode === 'venue' && activeTool !== 'eraser' && previewRect) {
            if (activeTool === 'entrance') {
                const ent = createEntrance(previewRect.x, previewRect.y, previewRect.w, previewRect.h);
                onEntrancesChange([...entrances, ent]);
                // 壁・柱と違って続けて何個も置くものではないので、
                // 作った直後に名前や向きを直せるよう選択して移動ツールに戻す
                setActiveTool('none');
                setSelectedEntranceId(ent.id);
            } else {
                const obstacleType = (activeTool === 'wall' || activeTool === 'column') ? activeTool : 'wall';
                onObstaclesChange([...obstacles, {
                    id: `obs-${Date.now()}`,
                    x: previewRect.x, y: previewRect.y,
                    width: previewRect.w, height: previewRect.h,
                    rotation: 0,
                    type: obstacleType,
                    color: obstacleColor,
                    strokeWidth: obstacleStrokeWidth,
                }]);
            }
        }

        isPaintingRef.current = false;
        dragStartRef.current  = null;
        setPreviewRect(null);
    };

    // ズーム・パン操作
    const handleWheel = (e: any) => {
        e.evt.preventDefault();
        const stage = e.target.getStage();
        const scaleBy = 1.1;

        const doZoom = () => {
            const oldScale = stage.scaleX();
            const pointer = stage.getPointerPosition();
            if (!pointer) return;
            const mousePointTo = {
                x: pointer.x / oldScale - stage.x() / oldScale,
                y: pointer.y / oldScale - stage.y() / oldScale,
            };
            const raw = e.evt.deltaY < 0 ? oldScale * scaleBy : oldScale / scaleBy;
            const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, raw));
            if (newScale === oldScale) return;
            setStageScale(newScale);
            setStagePos({
                x: -(mousePointTo.x - pointer.x / newScale) * newScale,
                y: -(mousePointTo.y - pointer.y / newScale) * newScale,
            });
        };

        if (e.evt.ctrlKey) {
            doZoom();
        } else if (e.evt.deltaMode === 0 && (Math.abs(e.evt.deltaX) > 0 || Math.abs(e.evt.deltaY) > 0)) {
            const newPos = { x: stagePos.x - e.evt.deltaX, y: stagePos.y - e.evt.deltaY };
            setStagePos(newPos);
            stage.position(newPos);
            stage.batchDraw();
        } else {
            doZoom();
        }
    };

    // --- タッチ操作（ピンチズーム・1本指パン） ---
    const handleTouchStart = (e: any) => {
        lastTouchAtRef.current = Date.now();
        if (e.evt.touches && e.evt.touches.length === 2) {
            e.evt.preventDefault();
            // ピンチ中はステージのドラッグと競合させない
            e.target.getStage()?.stopDrag();
            return;
        }
        handleMouseDown(e);
    };

    const handleTouchMove = (e: any) => {
        lastTouchAtRef.current = Date.now();
        if (e.evt.touches && e.evt.touches.length === 2) {
            e.evt.preventDefault();
            const stage = e.target.getStage();
            if (!stage) return;

            const [touch1, touch2] = [e.evt.touches[0], e.evt.touches[1]];
            const p1 = { x: touch1.clientX, y: touch1.clientY };
            const p2 = { x: touch2.clientX, y: touch2.clientY };
            const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
            const center = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };

            if (!lastCenter.current || !lastDist.current) {
                lastCenter.current = center;
                lastDist.current = dist;
                return;
            }

            const dx = center.x - lastCenter.current.x;
            const dy = center.y - lastCenter.current.y;
            const pointTo = {
                x: (center.x - stage.x() - dx) / stage.scaleX(),
                y: (center.y - stage.y() - dy) / stage.scaleX(),
            };
            const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, stage.scaleX() * (dist / lastDist.current)));

            stage.scaleX(newScale);
            stage.scaleY(newScale);
            setStageScale(newScale);

            const newPos = { x: center.x - pointTo.x * newScale, y: center.y - pointTo.y * newScale };
            stage.position(newPos);
            setStagePos(newPos);

            lastDist.current = dist;
            lastCenter.current = center;
        } else {
            handleMouseMove(e);
        }
    };

    const handleTouchEnd = () => {
        lastTouchAtRef.current = Date.now();
        lastDist.current = 0;
        lastCenter.current = null;
        handleMouseUp();
    };

    // --- ブースのドラッグ ---
    const handleDragEndBooth = (e: any, id: string) => {
        if (mode === 'venue') return;
        clearGuides();
        const rawX = Math.max(0, Math.round(e.target.x() / GRID_SIZE));
        const rawY = Math.max(0, Math.round(e.target.y() / GRID_SIZE));

        // 複数選択中は全て同じ差分で移動
        if (selectedBoothIds.has(id) && selectedBoothIds.size > 1) {
            const startPos = multiDragStartRef.current.get(id);
            const dx = rawX - (startPos?.x ?? booths.find(b => b.id === id)?.x ?? 0);
            const dy = rawY - (startPos?.y ?? booths.find(b => b.id === id)?.y ?? 0);
            onBoothsChange(booths.map(b => {
                if (!selectedBoothIds.has(b.id)) return b;
                const orig = multiDragStartRef.current.get(b.id) ?? { x: b.x, y: b.y };
                return { ...b, x: Math.max(0, orig.x + dx), y: Math.max(0, orig.y + dy), isPlaced: true };
            }));
            multiDragStartRef.current.clear();
            multiDragAnchorRef.current = null;
            return;
        }

        // 単体移動：ドロップした場所にそのまま置く（重なりは赤枠で警告）
        onBoothsChange(booths.map(b => b.id === id ? { ...b, x: rawX, y: rawY, isPlaced: true } : b));
        e.target.to({ x: rawX * GRID_SIZE, y: rawY * GRID_SIZE, duration: 0.08 });
    };

    /** スナップ時の補助線を Konva ノードに直接反映する */
    const setGuide = (ref: React.RefObject<any>, grid: number | null, vertical: boolean) => {
        const node = ref.current;
        if (!node) return;
        if (grid === null) { node.visible(false); return; }
        const margin = GRID_SIZE * 2;
        node.points(vertical
            ? [grid * GRID_SIZE, -margin, grid * GRID_SIZE, venueRows * GRID_SIZE + margin]
            : [-margin, grid * GRID_SIZE, venueCols * GRID_SIZE + margin, grid * GRID_SIZE]);
        node.visible(true);
    };

    const clearGuides = () => {
        setGuide(guideVRef, null, true);
        setGuide(guideHRef, null, false);
        snapRef.current = null;
        boothLayerRef.current?.batchDraw();
    };

    const handleDragStartBooth = (e: any, id: string) => {
        if (mode === 'venue') return;
        if (selectedBoothIds.has(id) && selectedBoothIds.size > 1) {
            multiDragStartRef.current = new Map(
                booths.filter(b => selectedBoothIds.has(b.id)).map(b => [b.id, { x: b.x, y: b.y }]),
            );
            multiDragAnchorRef.current = { x: e.target.x(), y: e.target.y() };
            snapRef.current = null;
            return;
        }
        // 単体ドラッグのときだけ、他のブース・障害物・会場端への吸着候補を作る
        const self = booths.find(b => b.id === id);
        if (!self || !snapEnabled) { snapRef.current = null; return; }
        const others = placedBooths
            .filter(b => b.id !== id)
            .map(b => getBoothGridBounds(b, dims));
        snapRef.current = buildSnapCandidates(
            getBoothGridBounds(self, dims),
            [...others, ...obstacleRects, ...entranceRects],
            { cols: venueCols, rows: venueRows },
        );
    };

    const handleDragMoveBooth = (e: any, id: string) => {
        if (mode === 'venue') return;

        // 複数選択: 他のブースを追随させる（吸着はしない）
        if (selectedBoothIds.has(id) && selectedBoothIds.size > 1) {
            const anchor = multiDragAnchorRef.current;
            if (!anchor || !boothLayerRef.current) return;
            const dxPx = e.target.x() - anchor.x;
            const dyPx = e.target.y() - anchor.y;
            selectedBoothIds.forEach(bid => {
                if (bid === id) return;
                const startPos = multiDragStartRef.current.get(bid);
                if (!startPos) return;
                const node = boothLayerRef.current.findOne(`#booth-group-${bid}`);
                if (node) {
                    node.x(startPos.x * GRID_SIZE + dxPx);
                    node.y(startPos.y * GRID_SIZE + dyPx);
                }
            });
            boothLayerRef.current.batchDraw();
            return;
        }

        // 単体ドラッグ: 近い候補に吸着し、補助線を出す
        const snap = snapRef.current;
        if (!snap) return;
        const threshold = 0.75; // グリッド単位
        const sx = findSnap(e.target.x() / GRID_SIZE, snap.xs, threshold);
        const sy = findSnap(e.target.y() / GRID_SIZE, snap.ys, threshold);
        if (sx) e.target.x(sx.value * GRID_SIZE);
        if (sy) e.target.y(sy.value * GRID_SIZE);
        setGuide(guideVRef, sx ? sx.guide : null, true);
        setGuide(guideHRef, sy ? sy.guide : null, false);
        boothLayerRef.current?.batchDraw();
    };

    const handleBoothClick = (e: any, boothId: string) => {
        if (mode !== 'booth') return;
        e.cancelBubble = true;
        if (e.evt?.shiftKey) {
            const next = new Set(selectedBoothIds);
            if (next.has(boothId)) next.delete(boothId); else next.add(boothId);
            setSelectedBoothIds(next);
            setSelectedBoothId(next.size === 1 ? Array.from(next)[0] : null);
        } else {
            setSelectedBoothId(boothId);
            setSelectedBoothIds(new Set([boothId]));
        }
    };

    // --- 整列・等間隔配置 ---
    const [lineGap, setLineGap] = useState(1);
    const doAlign      = (kind: AlignKind) => onBoothsChange(alignBooths(booths, targetBoothIds(), kind, dims));
    const doDistribute = (axis: Axis)      => onBoothsChange(distributeBooths(booths, targetBoothIds(), axis, dims));
    const doArrange    = (axis: Axis)      => onBoothsChange(arrangeInLine(booths, targetBoothIds(), axis, lineGap, dims));

    const rotateSelectedBooths = () => {
        const ids = targetBoothIds();
        if (ids.size === 0) return;
        onBoothsChange(booths.map(b =>
            ids.has(b.id) ? { ...b, rotation: (((b.rotation ?? 0) + 90) % 360) as 0 | 90 | 180 | 270 } : b,
        ));
    };

    const updateBoothSize = (boothId: string, width: number, depth: number) => {
        onBoothsChange(
            booths.map(b => b.id === boothId ? { ...b, sizeMm: { width, depth } } : b),
            { coalesceKey: `booth-size-${boothId}` },
        );
    };

    // --- Transformer: 選択ブースにアタッチ ---
    useEffect(() => {
        if (!boothTrRef.current || !boothLayerRef.current) return;
        if (selectedBoothId && selectedBoothIds.size === 1 && mode === 'booth' && !isSpacePanning) {
            const node = boothLayerRef.current.findOne(`#booth-group-${selectedBoothId}`);
            if (node) {
                boothTrRef.current.nodes([node]);
                boothTrRef.current.getLayer()?.batchDraw();
                return;
            }
        }
        boothTrRef.current.nodes([]);
        boothTrRef.current.getLayer()?.batchDraw();
    }, [selectedBoothId, selectedBoothIds, mode, isSpacePanning, booths]);

    const handleBoothTransformEnd = (e: any) => {
        if (!selectedBoothId) return;
        const node = e.target;
        const booth = booths.find(b => b.id === selectedBoothId);
        if (!booth || !node) return;

        const scaleX = Math.abs(node.scaleX());
        const scaleY = Math.abs(node.scaleY());
        node.scaleX(1);
        node.scaleY(1);

        // Transformer のスケールはグループのローカル軸（=幅/奥行き軸）に効く
        const { width: curW, depth: curD } = getBoothSizeMm(booth, dims);
        const newWidthMm = Math.max(dims.gridUnitMm, Math.round(curW * scaleX / dims.gridUnitMm) * dims.gridUnitMm);
        const newDepthMm = Math.max(dims.gridUnitMm, Math.round(curD * scaleY / dims.gridUnitMm) * dims.gridUnitMm);

        const snappedX = Math.max(0, Math.round(node.x() / GRID_SIZE));
        const snappedY = Math.max(0, Math.round(node.y() / GRID_SIZE));
        node.x(snappedX * GRID_SIZE);
        node.y(snappedY * GRID_SIZE);

        onBoothsChange(booths.map(b =>
            b.id === selectedBoothId
                ? { ...b, x: snappedX, y: snappedY, sizeMm: { width: newWidthMm, depth: newDepthMm } }
                : b,
        ));
    };

    const selectedBooth = booths.find(b => b.id === selectedBoothId);
    const updateBooth = (id: string, patch: Partial<Booth>, coalesceKey?: string) =>
        onBoothsChange(booths.map(b => (b.id === id ? { ...b, ...patch } : b)), coalesceKey ? { coalesceKey } : undefined);
    // 縮小しすぎてブースがつまみより小さいときは、隠れてしまうので出さない
    const showResizeAnchors = !selectedBooth || (() => {
        const { width, depth } = getBoothSizeMm(selectedBooth, dims);
        return (Math.min(width, depth) / dims.gridUnitMm) * GRID_SIZE * stageScale >= 16;
    })();
    const stageDraggable =
        !isBgEditing && !isCalibrating &&
        (isSpacePanning || (mode === 'booth' ? activeTool !== 'text' : activeTool === 'none'));

    const cursor = isSpacePanning
        ? 'grab'
        : activeTool === 'text'
            ? 'text'
            : mode === 'venue' && activeTool !== 'none'
                ? 'crosshair'
                : mode === 'venue'
                    ? 'grab'
                    : 'default';

    /** 未配置の出展者。タップで画面中央に置く（スマホのトレイと PC の右欄で共用） */
    const unplacedList = (
        <>
            <p className="hint mb-2">選ぶと画面の中央に置きます。</p>
            <ul className="divide-y divide-line border-y border-line">
                {unplacedBooths.map(b => (
                    <li key={b.id}>
                        <button type="button" onClick={() => placeBoothFromTray(b.id)} title={b.name}
                            className="flex min-h-10 w-full items-center gap-2 px-1 py-1.5 text-left text-[13px] hover:bg-wash active:bg-wash">
                            <span className="h-3 w-3 shrink-0 rounded-[2px] border border-edge"
                                style={{ background: resolveBoothColors(b, categoryColors).fill }} />
                            {b.seatNumber && <span className="shrink-0 font-semibold tabular-nums">{b.seatNumber}</span>}
                            <span className="min-w-0 flex-1 truncate">{b.name}</span>
                            <Plus size={16} className="shrink-0 text-sub" />
                        </button>
                    </li>
                ))}
            </ul>
        </>
    );

    /** 右の欄に出すもの。選択中のものを優先し、無ければ表示設定や下絵の欄を出す */
    const panelKind: 'slot' | 'booth' | 'multi' | 'settings' | 'obstacle' | 'entrance' | 'underlay' | 'idle' =
        mode === 'booth'
            ? selectedBoothIds.size > 1 ? 'multi'
                : selectedBooth ? (selectedBooth.isEmptySlot ? 'slot' : 'booth')
                : isSettingsOpen ? 'settings' : 'idle'
            : selectedObstacle && activeTool === 'none' && !isBgEditing ? 'obstacle'
                : selectedEntrance && activeTool === 'none' && !isBgEditing ? 'entrance'
                : 'underlay';
    // スマホでは、開いたものだけを下からのシートで出す（PC では常に右に出す）
    const isSheetOpen = panelKind === 'underlay' ? isUnderlayOpen : panelKind !== 'idle';
    const emptySlotCount = placedBooths.filter(b => b.isEmptySlot).length;

    const pickTool = (tool: ToolType) => {
        setActiveTool(tool);
        setIsUnderlayOpen(false);
        setIsBgEditing(false);
        setIsCalibrating(false);
    };

    const startExport = (kind: 'png' | 'svg') => {
        setIsExportOpen(false);
        clearSelection();
        setPendingExport(kind);
    };

    return (
        <div className="flex h-full w-full flex-col overflow-hidden bg-white">
            {/* ── 図面バー: 画面の切り替え・図面の種類・書き出し ────────── */}
            <div className="relative z-30 flex h-12 shrink-0 items-center gap-2 border-b border-line bg-white px-1.5 lg:px-3">
                <div role="tablist" aria-label="編集するもの" className="flex h-full">
                    {([
                        { v: 'booth' as const, label: 'ブース配置' },
                        { v: 'venue' as const, label: '会場編集' },
                    ]).map(o => (
                        <button key={o.v} type="button" role="tab" aria-selected={mode === o.v}
                            onClick={() => { onModeChange(o.v); setIsUnderlayOpen(false); }} className="tab">
                            {o.label}
                        </button>
                    ))}
                </div>
                <div className="ml-auto flex items-center gap-1.5 lg:gap-3">
                    <Segmented label="図面の種類" value={drawingMode} onChange={onDrawingModeChange}
                        options={[
                            { value: 'staff', label: 'スタッフ用', title: '設営用。実寸のテーブル・椅子・電源・オプションを描きます' },
                            { value: 'customer', label: '案内図', title: '来場者向け。椅子込みの長方形にブース番号と一覧表を描きます' },
                        ]} />
                    <div ref={exportRef} className="relative">
                        <button type="button" onClick={() => setIsExportOpen(o => !o)} disabled={pendingExport !== null}
                            aria-expanded={isExportOpen} aria-label="図面を書き出す" title="図面を書き出す"
                            className="btn btn-quiet max-lg:btn-icon">
                            <Download size={18} /><span className="hidden lg:inline">書き出す</span>
                        </button>
                        {isExportOpen && (
                            <div className="float absolute right-0 top-full mt-1 w-64 p-1.5">
                                {([
                                    { kind: 'png' as const, label: 'PNG画像で保存', hint: 'LINEやメールで送る、印刷する' },
                                    { kind: 'svg' as const, label: 'SVGで保存', hint: 'Illustratorなどで編集する' },
                                ]).map(o => (
                                    <button key={o.kind} type="button" onClick={() => startExport(o.kind)}
                                        className="block w-full rounded-md px-3 py-2 text-left hover:bg-wash active:bg-wash">
                                        <span className="block text-sm font-medium">{o.label}</span>
                                        <span className="hint block">{o.hint}</span>
                                    </button>
                                ))}
                                <p className="hint border-t border-line px-3 pt-2 pb-1 mt-1">
                                    いま表示中の「{drawingMode === 'customer' ? '案内図' : 'スタッフ用'}」を書き出します。
                                </p>
                            </div>
                        )}
                    </div>
                </div>
            </div>

            <div className="relative flex min-h-0 flex-1 flex-col lg:flex-row">
                {/* ── 道具（スマホは画面下、PCは左） ───────────────────── */}
                <div role="toolbar" aria-label="道具"
                    className="z-20 order-last flex shrink-0 gap-0.5 overflow-x-auto border-t border-line bg-white p-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] lg:order-first lg:w-[76px] lg:flex-col lg:overflow-x-visible lg:overflow-y-auto lg:border-r lg:border-t-0 lg:p-1.5">
                    {mode === 'booth' ? (
                        <>
                            <button type="button" className="tool lg:flex-none" onClick={handleAddBooth}>
                                <Plus size={20} />ブース追加
                            </button>
                            <button type="button" className="tool lg:flex-none" onClick={onAutoLayout}
                                title="すべてのブースを、会場の端から自動で並べ直します">
                                <LayoutGrid size={20} />自動配置
                            </button>
                            <button type="button" className="tool lg:flex-none" aria-pressed={activeTool === 'text'}
                                onClick={() => setActiveTool(t => (t === 'text' ? 'none' : 'text'))}>
                                <Type size={20} />文字
                            </button>
                            <button type="button" className="tool lg:flex-none" aria-pressed={panelKind === 'settings'}
                                onClick={() => {
                                    const open = panelKind !== 'settings';
                                    if (open) clearSelection();
                                    setIsSettingsOpen(open);
                                }}>
                                <SlidersHorizontal size={20} />表示設定
                            </button>
                        </>
                    ) : (
                        <>
                            {([
                                { tool: 'none' as ToolType,     label: '選ぶ', Icon: MousePointer2 },
                                { tool: 'wall' as ToolType,     label: '壁',       Icon: BrickWall },
                                { tool: 'column' as ToolType,   label: '柱',       Icon: Square },
                                { tool: 'entrance' as ToolType, label: '入口',     Icon: DoorOpen },
                                { tool: 'outlet' as ToolType,   label: '電源', Icon: Plug },
                                { tool: 'text' as ToolType,     label: '文字', Icon: Type },
                                { tool: 'eraser' as ToolType,   label: '消す', Icon: Eraser },
                            ]).map(({ tool, label, Icon }) => (
                                <button key={tool} type="button" className="tool lg:flex-none"
                                    aria-pressed={activeTool === tool && !isBgEditing && !isCalibrating}
                                    onClick={() => pickTool(tool)}>
                                    <Icon size={20} />{label}
                                </button>
                            ))}
                            <button type="button" className="tool lg:hidden" aria-pressed={isUnderlayOpen}
                                onClick={() => {
                                    setActiveTool('none');
                                    setSelectedObstacleId(null);
                                    setSelectedEntranceId(null);
                                    setIsUnderlayOpen(o => !o);
                                }}>
                                <ImageIcon size={20} />下絵
                            </button>
                        </>
                    )}
                </div>

                {/* ── 図面 ─────────────────────────────────────────────── */}
                <div ref={containerRef} className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-floor">
                    <div className="absolute inset-0 touch-none" style={{ cursor }}>
                <Stage
                    ref={stageRef}
                    width={canvasSize.width}
                    height={canvasSize.height}
                    draggable={stageDraggable}
                    dragDistance={4}
                    onWheel={handleWheel}
                    scaleX={stageScale}
                    scaleY={stageScale}
                    x={stagePos.x}
                    y={stagePos.y}
                    onMouseDown={handleMouseDown}
                    onMouseMove={handleMouseMove}
                    onMouseUp={handleMouseUp}
                    onTouchStart={handleTouchStart}
                    onTouchMove={handleTouchMove}
                    onTouchEnd={handleTouchEnd}
                    onDragEnd={(e) => {
                        if (e.target === e.target.getStage()) {
                            setStagePos({ x: e.target.x(), y: e.target.y() });
                        }
                    }}
                    
                >
                    <Layer>
                        {/* エクスポート時だけ表示する背景（下地） */}
                        <Rect ref={exportBgRef} visible={false} fill={backgroundColor} listening={false} />

                        {/* 会場の地色 */}
                        <Rect
                            x={0} y={0}
                            width={venueCols * GRID_SIZE}
                            height={venueRows * GRID_SIZE}
                            fill={backgroundColor}
                            listening={false}
                        />

                        {/* 下絵（グリッドの下） */}
                        {bgImage && (
                            <React.Fragment>
                                <KonvaImage
                                    image={bgImage}
                                    ref={bgNodeRef}
                                    x={bgConfig.x} y={bgConfig.y}
                                    scaleX={bgConfig.scaleX} scaleY={bgConfig.scaleY}
                                    rotation={bgConfig.rotation}
                                    opacity={bgConfig.opacity}
                                    visible={isBgVisible}
                                    draggable={isBgEditing}
                                    onDragEnd={handleBgDragEnd}
                                    onTransformEnd={handleBgTransformEnd}
                                />
                                {isBgEditing && (
                                    <Transformer ref={bgTrRef} anchorSize={18} anchorCornerRadius={9}
                                        boundBoxFunc={(oldBox, newBox) =>
                                            (newBox.width < 5 || newBox.height < 5) ? oldBox : newBox} />
                                )}
                            </React.Fragment>
                        )}

                        {/* グリッド線（PNG出力時は非表示） */}
                        <Group ref={gridGroupRef} listening={false}>{gridLines}</Group>

                        {/* 会場の外周 */}
                        <Rect
                            x={0} y={0}
                            width={venueCols * GRID_SIZE}
                            height={venueRows * GRID_SIZE}
                            stroke="#334155"
                            strokeWidth={3}
                            listening={false}
                        />
                    </Layer>

                    <Layer>
                        {obstacles.map(obs => (
                            <ObstacleComponent
                                key={obs.id}
                                data={obs}
                                gridPixelSize={GRID_SIZE}
                                isSelected={selectedObstacleId === obs.id}
                                isEditable={mode === 'venue' && activeTool === 'none' && !isBgEditing && !isSpacePanning}
                                onSelect={() => {
                                    if (mode === 'venue' && activeTool === 'none' && !isBgEditing) {
                                        setSelectedObstacleId(obs.id);
                                        setSelectedEntranceId(null);
                                    }
                                }}
                                onChange={handleObstacleChange}
                            />
                        ))}
                        {entrances.map(en => (
                            <EntranceComponent
                                key={en.id}
                                data={en}
                                gridPixelSize={GRID_SIZE}
                                isSelected={selectedEntranceId === en.id}
                                isEditable={mode === 'venue' && activeTool === 'none' && !isBgEditing && !isSpacePanning}
                                onSelect={() => {
                                    if (mode === 'venue' && activeTool === 'none' && !isBgEditing) {
                                        setSelectedEntranceId(en.id);
                                        setSelectedObstacleId(null);
                                    }
                                }}
                                onChange={handleEntranceChange}
                            />
                        ))}
                        {previewRect && (
                            <Rect
                                x={previewRect.x * GRID_SIZE} y={previewRect.y * GRID_SIZE}
                                width={previewRect.w * GRID_SIZE} height={previewRect.h * GRID_SIZE}
                                fill={activeTool === 'entrance' ? `${entranceColor}26` : 'transparent'}
                                stroke={activeTool === 'entrance' ? entranceColor : obstacleColor}
                                strokeWidth={activeTool === 'entrance' ? 3 : obstacleStrokeWidth}
                                opacity={0.7} dash={[4, 4]}
                            />
                        )}
                    </Layer>

                    <Layer ref={boothLayerRef} opacity={mode === 'venue' ? 0.5 : 1} listening={mode === 'booth'}>
                        {dragSelect && mode === 'booth' && (
                            <Rect
                                x={Math.min(dragSelect.startX, dragSelect.endX)}
                                y={Math.min(dragSelect.startY, dragSelect.endY)}
                                width={Math.abs(dragSelect.endX - dragSelect.startX)}
                                height={Math.abs(dragSelect.endY - dragSelect.startY)}
                                fill="rgba(18, 181, 124, 0.12)"
                                stroke="#00794f" strokeWidth={1.5} dash={[6, 4]} listening={false}
                            />
                        )}
                        {/* スタッフ用: 椅子マーク（重なるものは小さく・省く） */}
                        {drawingMode === 'staff' && [...chairMarks.entries()].map(([id, marks]) => {
                            const bo = placedBooths.find(x => x.id === id);
                            const stroke = bo ? resolveDisplayColors(bo, categoryColors, drawing).stroke : '#334155';
                            return marks.map((c, i) => (
                                <Rect key={`${id}-chair-${i}`} x={c.x * GRID_SIZE} y={c.y * GRID_SIZE}
                                    width={c.size * GRID_SIZE} height={c.size * GRID_SIZE}
                                    cornerRadius={(c.size * GRID_SIZE) / 3} fill="#ffffff" stroke={stroke}
                                    strokeWidth={1.5} listening={false} perfectDrawEnabled={false} />
                            ));
                        })}
                        {placedBooths.map(booth => (
                            <BoothUnit
                                key={booth.id}
                                data={booth}
                                gridPixelSize={GRID_SIZE}
                                dimensions={dims}
                                fontSize={seatFontSize}
                                isSelected={selectedBoothIds.has(booth.id)}
                                isColliding={problemBoothIds.has(booth.id)}
                                categoryColors={categoryColors}
                                drawingMode={drawingMode}
                                drawing={drawing}
                                guideRect={guideRects.get(booth.id)}
                                draggable={mode === 'booth' && !isSpacePanning}
                                onClick={(e) => handleBoothClick(e, booth.id)}
                                onDragStart={(e) => handleDragStartBooth(e, booth.id)}
                                onDragMove={(e) => handleDragMoveBooth(e, booth.id)}
                                onDragEnd={(e) => handleDragEndBooth(e, booth.id)}
                                onTransformEnd={selectedBoothId === booth.id ? handleBoothTransformEnd : undefined}
                            />
                        ))}
                        {/* スナップ補助線 */}
                        <Line ref={guideVRef} visible={false} points={[]} stroke="#ec4899"
                            strokeWidth={1} dash={[4, 4]} listening={false} perfectDrawEnabled={false} />
                        <Line ref={guideHRef} visible={false} points={[]} stroke="#ec4899"
                            strokeWidth={1} dash={[4, 4]} listening={false} perfectDrawEnabled={false} />
                        <Transformer
                            ref={boothTrRef}
                            rotateEnabled={false}
                            keepRatio={false}
                            // 四隅は選択中の印（BoothUnit の CornerMarks）が付くので、つまみは辺の中央だけ
                            enabledAnchors={showResizeAnchors ? ['top-center', 'bottom-center', 'middle-left', 'middle-right'] : []}
                            anchorSize={12}
                            anchorCornerRadius={6}
                            borderEnabled={false}
                            anchorStroke="#00794f"
                            anchorStrokeWidth={2}
                            anchorFill="#ffffff"
                            boundBoxFunc={(oldBox, newBox) =>
                                (Math.abs(newBox.width) < GRID_SIZE || Math.abs(newBox.height) < GRID_SIZE)
                                    ? oldBox : newBox}
                        />
                    </Layer>

                    {showOutlets && (
                        <Layer listening={mode === 'venue' && activeTool === 'none'}>
                            {outlets.map(o => (
                                <Group key={o.id} x={o.x * GRID_SIZE} y={o.y * GRID_SIZE}
                                    draggable={mode === 'venue' && activeTool === 'none' && !isSpacePanning}
                                    onDragEnd={(e) => {
                                        const x = Math.round((e.target.x() / GRID_SIZE) * 2) / 2;
                                        const y = Math.round((e.target.y() / GRID_SIZE) * 2) / 2;
                                        e.target.position({ x: x * GRID_SIZE, y: y * GRID_SIZE });
                                        onOutletsChange(outlets.map(p => p.id === o.id ? { ...p, x, y } : p));
                                    }}>
                                    <Circle radius={11} fill="#fde047" stroke="#a16207" strokeWidth={2} perfectDrawEnabled={false} />
                                    <Text text="⚡" fontSize={13} width={22} height={22} offsetX={11} offsetY={11}
                                        align="center" verticalAlign="middle" fill="#713f12" listening={false} />
                                </Group>
                            ))}
                        </Layer>
                    )}

                    <Layer>
                        {textLabels.map(label => (
                            <TextLabelComponent
                                key={label.id}
                                data={label}
                                isSelected={selectedTextId === label.id}
                                isEditable={!isSpacePanning}
                                stageScale={stageScale}
                                stagePos={stagePos}
                                containerOffset={{ left: 0, top: 0 }}
                                onSelect={() => setSelectedTextId(label.id)}
                                onChange={(updated) => onTextLabelsChange(textLabels.map(l => l.id === updated.id ? updated : l))}
                                onDelete={() => onTextLabelsChange(textLabels.filter(l => l.id !== label.id))}
                            />
                        ))}

                        {/* カテゴリカラーの凡例（ドラッグで移動、出力にも入る） */}
                        {isLegendShown && (
                            <Group
                                x={legend.x} y={legend.y}
                                scaleX={legend.scale} scaleY={legend.scale}
                                draggable={!isSpacePanning && activeTool === 'none'}
                                onDragEnd={(e) => onLegendChange({ ...legend, x: Math.round(e.target.x()), y: Math.round(e.target.y()) })}
                            >
                                {/* perfectDrawEnabled: 影＋塗り＋線があるとバッファキャンバス経由の
                                    描画になり、ステージがまだ 0×0 の初回描画で落ちるため切っておく */}
                                <Rect
                                    width={legendLayout.width} height={legendLayout.height}
                                    fill="rgba(255,255,255,0.93)" cornerRadius={Math.round(legendLayout.fs / 2)}
                                    stroke="#94a3b8" strokeWidth={1.5}
                                    shadowColor="#0f172a" shadowOpacity={0.15} shadowBlur={8} shadowOffsetY={2}
                                    perfectDrawEnabled={false}
                                />
                                {legend.title && (
                                    <Text
                                        x={legendLayout.pad} y={legendLayout.pad}
                                        height={legendLayout.titleH} verticalAlign="middle"
                                        text={legend.title} fontSize={legendLayout.fs * 1.05}
                                        fontStyle="bold" fill="#334155" listening={false}
                                    />
                                )}
                                {legendItems.map((it, i) => {
                                    const rowY = legendLayout.pad + legendLayout.titleH + i * legendLayout.rowH;
                                    return (
                                        <React.Fragment key={it.key}>
                                            <Rect
                                                x={legendLayout.pad} y={rowY + (legendLayout.rowH - legendLayout.swatch) / 2}
                                                width={legendLayout.swatch} height={legendLayout.swatch}
                                                fill={it.fill} stroke={it.stroke} strokeWidth={2} cornerRadius={3}
                                                listening={false}
                                            />
                                            <Text
                                                x={legendLayout.pad + legendLayout.swatch + legendLayout.gap} y={rowY}
                                                height={legendLayout.rowH} verticalAlign="middle"
                                                text={it.key} fontSize={legendLayout.fs} fill="#334155"
                                                listening={false}
                                            />
                                        </React.Fragment>
                                    );
                                })}
                            </Group>
                        )}

                        {/* 一覧表（案内図: ブース一覧 / スタッフ用: 設営一覧） */}
                        {isListShown && (
                            <Group
                                x={listPos.x} y={listPos.y}
                                scaleX={listCfg.scale} scaleY={listCfg.scale}
                                draggable={!isSpacePanning && activeTool === 'none'}
                                onDragEnd={(e) => updateList({ x: Math.round(e.target.x()), y: Math.round(e.target.y()) })}
                            >
                                <Rect
                                    width={listLayout.width} height={listLayout.height}
                                    fill="rgba(255,255,255,0.95)" cornerRadius={Math.round(listLayout.fs / 2)}
                                    stroke="#94a3b8" strokeWidth={1.5}
                                    shadowColor="#0f172a" shadowOpacity={0.15} shadowBlur={8} shadowOffsetY={2}
                                    perfectDrawEnabled={false}
                                />
                                {listCfg.title && (
                                    <Text x={listLayout.pad} y={listLayout.pad} height={listLayout.titleH}
                                        verticalAlign="middle" text={listCfg.title} fontSize={listLayout.fs * 1.1}
                                        fontStyle="bold" fill="#1e293b" listening={false} />
                                )}
                                {listData.summary.map((line, i) => (
                                    <Text key={`sum-${i}`} x={listLayout.pad}
                                        y={listLayout.pad + listLayout.titleH + i * listLayout.rowH}
                                        height={listLayout.rowH} verticalAlign="middle"
                                        text={line} fontSize={listLayout.fs} fill="#334155" listening={false} />
                                ))}
                                {listData.rows.map((row, i) => {
                                    const p = listRowPos(listLayout, i);
                                    const bo = placedBooths.find(x => x.id === row.boothId);
                                    const c = bo ? resolveDisplayColors(bo, categoryColors, drawing) : { fill: '#fff', stroke: '#999' };
                                    const numX = p.x + listLayout.swatch + listLayout.gap;
                                    const textX = numX + (listLayout.numW ? listLayout.numW + listLayout.gap : 0);
                                    return (
                                        <React.Fragment key={row.key}>
                                            <Rect x={p.x} y={p.y + (listLayout.rowH - listLayout.swatch) / 2}
                                                width={listLayout.swatch} height={listLayout.swatch} cornerRadius={2}
                                                fill={c.fill} stroke={c.stroke} strokeWidth={1.5} listening={false} />
                                            <Text x={numX} y={p.y} height={listLayout.rowH} verticalAlign="middle"
                                                text={row.number} fontSize={listLayout.fs} fontStyle="bold"
                                                fill="#0f172a" listening={false} />
                                            <Text x={textX} y={p.y} height={listLayout.rowH} verticalAlign="middle"
                                                text={row.text} fontSize={listLayout.fs} fill="#334155" listening={false} />
                                        </React.Fragment>
                                    );
                                })}
                            </Group>
                        )}
                    </Layer>
                </Stage>
                    </div>

                    <div className="pointer-events-none absolute inset-x-2 top-2 z-20 flex flex-col items-start gap-2 lg:inset-x-3 lg:top-3 [&>*]:pointer-events-auto">
                        {mode === 'booth' && problemBoothIds.size > 0 && (
                            <p className="flex items-center gap-1.5 rounded-md bg-danger px-3 py-1.5 text-xs font-medium text-white">
                                <TriangleAlert size={15} />重なり・はみ出しが{problemBoothIds.size}件あります
                            </p>
                        )}
                        {mode === 'venue' && ['text', 'wall', 'column', 'entrance'].includes(activeTool) && (
                            <div className="float w-72 max-w-full p-3">
{activeTool === 'text' && (
                            <div className="flex flex-wrap items-center gap-2">
                                <input type="color" value={textSettings.color}
                                    onChange={(e) => setTextSettings(s => ({ ...s, color: e.target.value }))}
                                    className="swatch" title="文字色" />
                                <input type="number" min={8} max={200} step={2} value={textSettings.fontSize}
                                    onChange={(e) => setTextSettings(s => ({ ...s, fontSize: Number(e.target.value) }))}
                                    className="field field-sm w-16" title="サイズ" />
                                <button
                                    onClick={() => setTextSettings(s => ({ ...s, fontStyle: s.fontStyle.includes('bold') ? s.fontStyle.replace('bold', '').trim() : (s.fontStyle + ' bold').trim() }))}
                                    aria-label="太字" aria-pressed={textSettings.fontStyle.includes('bold')}
                                    className={`btn btn-line min-h-8! w-8 p-0! ${textSettings.fontStyle.includes('bold') ? 'border-tape! bg-tape-wash! text-tape-deep!' : ''}`}>B</button>
                                <span className="hint">次に置く文字の見た目</span>
                            </div>
                        )}

                        {(activeTool === 'wall' || activeTool === 'column') && (
                            <div className="flex flex-col gap-2.5">
                                <div className="flex items-center gap-2">
                                    <input type="color" value={obstacleColor} onChange={(e) => setObstacleColor(e.target.value)}
                                        className="swatch" title="線色" />
                                    <label className="text-[13px]">線の太さ</label>
                                    <input type="number" min={1} max={20} step={1} value={obstacleStrokeWidth}
                                        onChange={(e) => setObstacleStrokeWidth(Number(e.target.value))}
                                        className="field field-sm w-16" />
                                </div>
                                <div className="flex items-center gap-1.5">
                                    <label className="text-[13px]">幅</label>
                                    <NumberField min={MIN_OBSTACLE_MM} step={10} value={obstacleDimW}
                                        onCommit={(n) => setObstacleDimW(Math.max(MIN_OBSTACLE_MM, Math.round(n)))}
                                        className="field field-sm w-16" />
                                    <label className="ml-1 text-[13px]">高さ</label>
                                    <NumberField min={MIN_OBSTACLE_MM} step={10} value={obstacleDimH}
                                        onCommit={(n) => setObstacleDimH(Math.max(MIN_OBSTACLE_MM, Math.round(n)))}
                                        className="field field-sm w-16" />
                                    <span className="hint">mm</span>
                                </div>
                                <button
                                    className="btn btn-line"
                                    onClick={() => {
                                        const center = getViewCenterGrid();
                                        onObstaclesChange([...obstacles, {
                                            id: `obs-${Date.now()}`,
                                            x: center.x, y: center.y,
                                            // 指定した mm をそのまま使う（マス目の倍数に丸めない）
                                            width:  Math.max(MIN_OBSTACLE_MM, obstacleDimW) / dims.gridUnitMm,
                                            height: Math.max(MIN_OBSTACLE_MM, obstacleDimH) / dims.gridUnitMm,
                                            rotation: 0,
                                            type: activeTool === 'wall' ? 'wall' : 'column',
                                            color: obstacleColor,
                                            strokeWidth: obstacleStrokeWidth,
                                        }]);
                                    }}
                                >この大きさで画面中央に置く</button>
                            </div>
                        )}

                        {activeTool === 'entrance' && (
                            <div className="flex flex-col gap-2.5">
                                <div className="flex items-center gap-2">
                                    <input type="color" value={entranceColor} onChange={(e) => setEntranceColor(e.target.value)}
                                        className="swatch" title="入口の色" />
                                    <input type="text" value={entranceLabel} onChange={(e) => setEntranceLabel(e.target.value)}
                                        placeholder="入口"
                                        className="field field-sm flex-1 min-w-0" title="図面に書く文字" />
                                </div>
                                <div className="flex items-center gap-1.5">
                                    <label className="text-[13px]">幅</label>
                                    <NumberField min={MIN_ENTRANCE_MM} step={10} value={entranceDimW}
                                        onCommit={(n) => setEntranceDimW(Math.max(MIN_ENTRANCE_MM, Math.round(n)))}
                                        className="field field-sm w-16" />
                                    <label className="ml-1 text-[13px]">高さ</label>
                                    <NumberField min={MIN_ENTRANCE_MM} step={10} value={entranceDimH}
                                        onCommit={(n) => setEntranceDimH(Math.max(MIN_ENTRANCE_MM, Math.round(n)))}
                                        className="field field-sm w-16" />
                                    <span className="hint">mm</span>
                                </div>
                                <button
                                    className="btn btn-line"
                                    onClick={addEntranceAtViewCenter}
                                >この大きさで画面中央に置く</button>
                            </div>
                        )}

                        
                            </div>
                        )}
                    </div>

                    {/* 操作ヒント */}
                    {(isSpacePanning || isCalibrating || isBgEditing || activeTool !== 'none') && (
                        <p className="pointer-events-none absolute bottom-16 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-md bg-ink px-3 py-1.5 text-xs text-white">
                            {isSpacePanning ? 'ドラッグで画面移動'
                                : isCalibrating ? (calibrationPoints.length === 0 ? '長さがわかる線の、始点をタップ' : '終点をタップ')
                                : isBgEditing ? '下絵をドラッグして、マス目に合わせてください'
                                : activeTool === 'text' ? 'タップした位置にテキストを追加します'
                                : activeTool === 'entrance' ? 'ドラッグした範囲が入口になります'
                                : activeTool === 'outlet' ? 'タップした位置にコンセントを置きます'
                                : activeTool === 'eraser' ? 'なぞったところを消します'
                                : 'なぞったところに続けて置きます'}
                        </p>
                    )}

                    {/* 元に戻す・ズーム */}
                    <div className="absolute bottom-2 left-2 z-20 flex float lg:bottom-3 lg:left-3">
                        <button type="button" onClick={onUndo} disabled={!canUndo} aria-label="元に戻す" title="元に戻す (Ctrl/⌘+Z)"
                            className="btn btn-quiet btn-icon"><Undo2 size={18} /></button>
                        <button type="button" onClick={onRedo} disabled={!canRedo} aria-label="やり直す" title="やり直す (Ctrl/⌘+Shift+Z)"
                            className="btn btn-quiet btn-icon"><Redo2 size={18} /></button>
                    </div>
                    <div className="absolute bottom-2 right-2 z-20 flex items-center float lg:bottom-3 lg:right-3">
                        <button type="button" onClick={() => zoomBy(0.8)} aria-label="縮小" title="縮小"
                            className="btn btn-quiet btn-icon"><Minus size={18} /></button>
                        <span className="w-10 text-center text-xs tabular-nums text-sub">{Math.round(stageScale * 100)}%</span>
                        <button type="button" onClick={() => zoomBy(1.25)} aria-label="拡大" title="拡大"
                            className="btn btn-quiet btn-icon"><Plus size={18} /></button>
                        <button type="button" onClick={fitToView} aria-label="全体を表示" title="全体を表示"
                            className="btn btn-quiet btn-icon"><Maximize size={17} /></button>
                    </div>
                </div>

                {/* ── 未配置（スマホ。PC は右の欄に出す） ──────────────── */}
                {mode === 'booth' && unplacedBooths.length > 0 && (
                    <div className="z-20 shrink-0 border-t border-line bg-white lg:hidden">
                        <button type="button" onClick={() => setIsTrayOpen(o => !o)} aria-expanded={isTrayOpen}
                            className="flex h-11 w-full items-center gap-2 px-4 text-sm font-semibold">
                            未配置
                            <span className="rounded bg-warn-wash px-1.5 text-warn tabular-nums">{unplacedBooths.length}件</span>
                            <ChevronUp size={18} className={`ml-auto transition-transform ${isTrayOpen ? 'rotate-180' : ''}`} />
                        </button>
                        {isTrayOpen && <div className="max-h-[32vh] overflow-y-auto px-4 pb-3">{unplacedList}</div>}
                    </div>
                )}

                {/* ── 右の欄（スマホは下からのシート） ─────────────────── */}
                <aside aria-label="設定"
                    className={`${isSheetOpen ? 'max-lg:absolute' : 'max-lg:hidden'} overflow-y-auto bg-white max-lg:inset-x-0 max-lg:bottom-0 max-lg:z-40 max-lg:max-h-[50%] max-lg:rounded-t-xl max-lg:border-t max-lg:border-line max-lg:shadow-[0_-4px_16px_rgb(32_39_43/0.16)] lg:w-[320px] lg:shrink-0 lg:border-l lg:border-line`}>
                    {panelKind === 'idle' && (
                        <div className="p-4">
                            <PanelHeader title="配置の状況" />
                            <dl className="mb-4 grid grid-cols-3 divide-x divide-line border-y border-line py-2">
                                {([
                                    { k: '配置済み', n: placedBooths.length - emptySlotCount, warn: false },
                                    { k: '空席', n: emptySlotCount, warn: false },
                                    { k: '未配置', n: unplacedBooths.length, warn: unplacedBooths.length > 0 },
                                ]).map(({ k, n, warn }) => (
                                    <div key={k} className="px-3 first:pl-0">
                                        <dt className="hint">{k}</dt>
                                        <dd className={`text-xl font-semibold tabular-nums ${warn ? 'text-warn' : ''}`}>{n}</dd>
                                    </div>
                                ))}
                            </dl>
                            {unplacedBooths.length > 0 ? (
                                <>
                                    <p className="subhead mb-1">未配置の出展者</p>
                                    {unplacedList}
                                </>
                            ) : (
                                <p className="hint">図面のブースを選ぶと、名前・大きさ・色をここで変えられます。空いている所をドラッグすると、まとめて選べます。</p>
                            )}
                        </div>
                    )}

                    {panelKind === 'settings' && (
                        <div className="flex flex-col gap-4 p-4">
                            <PanelHeader title="表示設定" onClose={() => setIsSettingsOpen(false)} />
                        <div className="flex items-center gap-2">
                            <span className="text-[13px] shrink-0">文字サイズ</span>
                            <input type="range" min={8} max={40} step={1} value={Math.min(40, seatFontSize)}
                                onChange={(e) => onSeatFontSizeChange(Number(e.target.value))}
                                className="flex-1 min-w-0" />
                            <NumberField value={seatFontSize} min={4} max={200} step={1}
                                onCommit={(n) => onSeatFontSizeChange(clampFontSize(n))}
                                aria-label="ブースの文字サイズ"
                                className="field field-sm w-16 shrink-0 text-right" />
                        </div>

                        <div className="border-t border-line pt-4 space-y-1.5">
                            <label className="check">
                                <input type="checkbox" checked={snapEnabled}
                                    onChange={(e) => setSnapEnabled(e.target.checked)} />
                                ドラッグ時に他のブースへ吸着
                            </label>
                            <label className="check">
                                <input type="checkbox" checked={avoidObstacles}
                                    onChange={(e) => setAvoidObstacles(e.target.checked)} />
                                <span>
                                    壁・柱との重なりを警告
                                    <span className="hint block">
                                        会場の外周を壁で囲っている場合はオフに
                                    </span>
                                </span>
                            </label>
                            <label className="check">
                                <input type="checkbox" checked={avoidEntrances}
                                    onChange={(e) => setAvoidEntrances(e.target.checked)} />
                                <span>
                                    入口をふさぐブースを警告
                                    <span className="hint block">
                                        入口の上にブースを置くと赤くなります
                                    </span>
                                </span>
                            </label>
                        </div>

                        <div className="border-t border-line pt-4 space-y-2">
                            <p className="subhead">
                                {drawingMode === 'customer' ? '案内図（来場者向け）' : 'スタッフ用図面（設営）'}に描くもの
                            </p>
                            {drawingMode === 'customer' ? (
                                <div className="space-y-1.5">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[13px] shrink-0">椅子スペース</span>
                                        <NumberField value={drawing.chairDepthMm} min={0} max={3000} step={50}
                                            onCommit={(n) => onDrawingChange({ ...drawing, chairDepthMm: Math.max(0, Math.min(3000, Math.round(n))) })}
                                            aria-label="椅子スペースの奥行"
                                            className="field field-sm w-16 text-right" />
                                        <span className="hint">mm</span>
                                        <select value={drawing.chairSide}
                                            onChange={(e) => onDrawingChange({ ...drawing, chairSide: e.target.value as DrawingSettings['chairSide'] })}
                                            className="field field-sm">
                                            <option value="front">通路側（おすすめ）</option>
                                            <option value="back">奥側（椅子の位置）</option>
                                            <option value="both">両側</option>
                                        </select>
                                    </div>
                                    <p className="hint">
                                        位置は実際のテーブルのまま、大きめの長方形で描きます。長方形どうしは重ならないよう自動で調整します（ロの字の島は「通路側」がきれいにそろいます）。
                                    </p>
                                    <label className="check">
                                        <input type="checkbox" checked={drawing.guideNumberOnly}
                                            onChange={(e) => onDrawingChange({ ...drawing, guideNumberOnly: e.target.checked })} />
                                        ブースには番号だけを書く（名前は一覧表へ）
                                    </label>
                                </div>
                            ) : (
                                <p className="hint">
                                    テーブルは実寸。椅子（□）、電源、オプション、メモを描きます。コンセントは「会場編集」で置けます。
                                </p>
                            )}
                            <label className="check">
                                <input type="checkbox" checked={listCfg.visible}
                                    onChange={(e) => updateList({ visible: e.target.checked })} />
                                {drawingMode === 'customer' ? 'ブース一覧表を図面に置く' : '設営一覧表を図面に置く'}
                            </label>
                            {listCfg.visible && (
                                <div className="space-y-2.5 pl-6">
                                    <label className="flex items-center gap-2 text-[13px]">
                                        見出し
                                        <input type="text" value={listCfg.title}
                                            onChange={(e) => updateList({ title: e.target.value }, { coalesceKey: `${listKey}-title` })}
                                            className="field field-sm flex-1 min-w-0" />
                                    </label>
                                    <div className="grid grid-cols-3 gap-2">
                                        {([
                                            { label: '文字', value: listCfg.fontSize, min: 6, max: 120, step: 1, commit: (n: number) => updateList({ fontSize: clampFontSize(n) }) },
                                            { label: '列数', value: listCfg.columns, min: 1, max: 8, step: 1, commit: (n: number) => updateList({ columns: Math.max(1, Math.min(8, Math.round(n))) }) },
                                            { label: '倍率 (%)', value: Math.round(listCfg.scale * 100), min: 20, max: 500, step: 5, commit: (n: number) => updateList({ scale: clampLegendScale(n / 100) }) },
                                        ]).map(f => (
                                            <label key={f.label}>
                                                <span className="label">{f.label}</span>
                                                <NumberField value={f.value} min={f.min} max={f.max} step={f.step}
                                                    onCommit={f.commit} className="field field-sm w-full text-right" />
                                            </label>
                                        ))}
                                    </div>
                                    <p className="hint">図面上でドラッグして移動できます。</p>
                                </div>
                            )}
                        </div>

                        <div className="border-t border-line pt-4 space-y-1.5">
                            <label className="check">
                                <input type="checkbox" checked={drawing.uniformStroke}
                                    onChange={(e) => onDrawingChange({ ...drawing, uniformStroke: e.target.checked })} />
                                線の色を1色にそろえる（カテゴリは塗りつぶし色で分ける）
                            </label>
                            {drawing.uniformStroke && (
                                <ColorField label="線の色" value={drawing.strokeColor}
                                    onChange={(hex) => onDrawingChange({ ...drawing, strokeColor: hex }, { coalesceKey: 'uniform-stroke' })} />
                            )}
                        </div>

                        <div className="border-t border-line pt-4">
                            <ColorField
                                label="背景色（図面の地色。出力にも反映）"
                                value={backgroundColor}
                                onChange={onBackgroundColorChange}
                                onReset={backgroundColor.toLowerCase() !== DEFAULT_BACKGROUND_COLOR
                                    ? () => onBackgroundColorChange(DEFAULT_BACKGROUND_COLOR)
                                    : undefined}
                            />
                        </div>

                        <details className="border-t border-line pt-4">
                            <summary className="subhead">カテゴリごとの色</summary>
                            <p className="hint mt-2 mb-3">
                                枠線・背景（塗り）・文字を別々に指定できます。個別に色を変えたブースはそちらが優先されます。
                            </p>
                            {CATEGORY_PRESETS.map(({ key }) => {
                                const c = resolveCategoryColors(key, categoryColors);
                                const setColor = (patch: Partial<{ stroke: string; fill: string; text: string }>) =>
                                    onCategoryColorsChange({ ...categoryColors, [key]: { ...c, ...patch } });
                                return (
                                    <div key={key} className="mb-4">
                                        <div className="flex items-center gap-2">
                                            <span className="truncate text-[13px] font-medium">{key}</span>
                                            {categoryColors[key] && (
                                                <button className="link ml-auto"
                                                    title="既定の色に戻す"
                                                    onClick={() => {
                                                        const next = { ...categoryColors };
                                                        delete next[key];
                                                        onCategoryColorsChange(next);
                                                    }}>戻す</button>
                                            )}
                                        </div>
                                        <div className="mt-1 grid grid-cols-3 gap-2">
                                            <ColorField className="min-w-0" label="枠線" value={c.stroke}
                                                onChange={(hex) => setColor({ stroke: hex })} />
                                            <ColorField className="min-w-0" label="背景" value={c.fill}
                                                onChange={(hex) => setColor({ fill: hex })} />
                                            <ColorField className="min-w-0" label="文字" value={c.text ?? c.stroke}
                                                onChange={(hex) => setColor({ text: hex })} />
                                        </div>
                                    </div>
                                );
                            })}
                        </details>

                        <div className="border-t border-line pt-4 space-y-2">
                            <label className="check">
                                <input type="checkbox" checked={legend.visible}
                                    onChange={(e) => toggleLegend(e.target.checked)} />
                                凡例を図面に置く
                            </label>
                            {legend.visible && (
                                <div className="space-y-2.5 pl-6">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[13px] w-12 shrink-0">見出し</span>
                                        <input type="text" value={legend.title} placeholder="（なし）"
                                            onChange={(e) => onLegendChange({ ...legend, title: e.target.value }, { coalesceKey: 'legend-title' })}
                                            className="field field-sm flex-1 min-w-0" />
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-[13px] w-12 shrink-0">文字</span>
                                        <input type="range" min={8} max={48} step={1} value={Math.min(48, legend.fontSize)}
                                            onChange={(e) => onLegendChange({ ...legend, fontSize: Number(e.target.value) }, { coalesceKey: 'legend-font' })}
                                            className="flex-1 min-w-0" />
                                        <NumberField value={legend.fontSize} min={4} max={200} step={1}
                                            onCommit={(n) => onLegendChange({ ...legend, fontSize: clampFontSize(n) }, { coalesceKey: 'legend-font' })}
                                            aria-label="凡例の文字サイズ"
                                            className="field field-sm w-16 shrink-0 text-right" />
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-[13px] w-12 shrink-0">倍率</span>
                                        <input type="range" min={20} max={300} step={5} value={Math.min(300, Math.round(legend.scale * 100))}
                                            onChange={(e) => onLegendChange({ ...legend, scale: Number(e.target.value) / 100 }, { coalesceKey: 'legend-scale' })}
                                            className="flex-1 min-w-0" />
                                        <NumberField value={Math.round(legend.scale * 100)} min={20} max={500} step={5}
                                            onCommit={(n) => onLegendChange({ ...legend, scale: clampLegendScale(n / 100) }, { coalesceKey: 'legend-scale' })}
                                            aria-label="凡例の倍率(%)"
                                            className="field field-sm w-16 shrink-0 text-right" />
                                    </div>
                                    <label className="check">
                                        <input type="checkbox" checked={legend.showOther}
                                            onChange={(e) => onLegendChange({ ...legend, showOther: e.target.checked })} />
                                        「その他」も載せる
                                    </label>
                                    <p className="hint">
                                        図面上でドラッグして移動できます。枠の大きさは文字サイズと倍率で決まります。
                                        載るのは配置済みブースのカテゴリだけです。
                                    </p>
                                    {legendItems.length === 0 && (
                                        <p className="text-xs text-warn">
                                            載せるカテゴリが無いため、凡例は表示されていません。
                                        </p>
                                    )}
                                </div>
                            )}
                        </div>

                        <details className="border-t border-line pt-4">
                            <summary className="subhead">操作のしかた</summary>
                            <dl className="hint mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                                {([
                                    ['1本指', '画面を動かす'],
                                    ['2本指', '拡大・縮小'],
                                    ['スペース＋ドラッグ', '画面を動かす（PC）'],
                                    ['空白をドラッグ', 'まとめて選ぶ（PC）'],
                                    ['Shift＋クリック', '選択に加える'],
                                    ['矢印キー', '1マス動かす。Shiftで5マス'],
                                    ['R', '90度回転'],
                                    ['Ctrl＋A / Esc', 'すべて選ぶ / 選択をやめる'],
                                    ['Delete', '削除'],
                                ]).map(([k, v]) => (
                                    <React.Fragment key={k}>
                                        <dt className="font-medium text-ink">{k}</dt>
                                        <dd>{v}</dd>
                                    </React.Fragment>
                                ))}
                            </dl>
                        </details>
                        </div>
                    )}

            {selectedBooth?.isEmptySlot && selectedBoothIds.size <= 1 && mode === 'booth' && (() => {
                const type = seatTypeKey(selectedBooth);
                const waiting = booths.filter(b => !b.isEmptySlot && b.isPlaced === false);
                const same  = waiting.filter(b => seatTypeKey(b) === type);
                const other = waiting.filter(b => seatTypeKey(b) !== type);
                const assign = (exId: string) => {
                    onBoothsChange(assignToSlot(booths, selectedBooth.id, exId));
                };
                const btn = (b: Booth, otherType: boolean) => {
                    const notes = [
                        b.category,
                        b.preferences.power ? '電源が必要' : '',
                        b.preferences.wall ? '壁側希望' : '',
                        otherType ? seatTypeKey(b) : '',
                    ].filter(Boolean).join('、');
                    return (
                        <li key={b.id}>
                            <button type="button" onClick={() => assign(b.id)}
                                className="block w-full px-1 py-2 text-left hover:bg-wash active:bg-wash">
                                <span className="block truncate text-[13px] font-medium">{b.name}</span>
                                <span className="hint block truncate">{notes}</span>
                            </button>
                        </li>
                    );
                };
                return (
                    <div className="p-4">
                        <PanelHeader title={<>空席 {selectedBooth.seatNumber}</>} onClose={() => { setSelectedBoothId(null); setSelectedBoothIds(new Set()); }} />
                        <p className="hint mb-2">
                            {type}{selectedBooth.slotZone === 'wall' ? '（壁沿い）' : '（島）'}の席です。ここに置く出展者を選んでください。
                        </p>
                        {waiting.length === 0 ? (
                            <p className="hint">未配置の出展者がいません。シートを読み込むと選べます。</p>
                        ) : (
                            <ul className="divide-y divide-line border-y border-line lg:max-h-[50vh] lg:overflow-y-auto">
                                {same.map(b => btn(b, false))}
                                {other.length > 0 && <li className="bg-wash px-1 py-1.5 text-xs font-medium text-sub">別の席タイプ</li>}
                                {other.map(b => btn(b, true))}
                            </ul>
                        )}
                        <div className="grid grid-cols-2 gap-2 mt-3">
                            <button onClick={rotateSelectedBooths}
                                className="btn btn-line"><RotateCw size={16} />90度回転</button>
                            <button onClick={deleteSelectedBooths}
                                className="btn btn-danger"><Trash2 size={16} />この席を削除</button>
                        </div>
                        <div className="mt-2">
                            <label className="label">席番号</label>
                            <input type="text" value={selectedBooth.seatNumber || ''}
                                onChange={(e) => updateBooth(selectedBooth.id, { seatNumber: e.target.value || undefined }, `booth-seat-${selectedBooth.id}`)}
                                className="field w-full" />
                        </div>
                    </div>
                );
            })()}

            {selectedBooth && !selectedBooth.isEmptySlot && selectedBoothIds.size <= 1 && mode === 'booth' && (
                <div className="p-4">
                    <PanelHeader title={<>{selectedBooth.name}</>} onClose={() => { setSelectedBoothId(null); setSelectedBoothIds(new Set()); }} />
                    <div className="mb-4 grid grid-cols-4 gap-1 border-y border-line py-1">
                        <button type="button" onClick={rotateSelectedBooths} className="tool min-w-0!"><RotateCw size={18} />90度回転</button>
                        <button type="button" onClick={() => onBoothsChange(vacateSlot(booths, selectedBooth.id))}
                            title="席はそのまま残し、出展者だけを未配置に戻します" className="tool min-w-0!"><UserMinus size={18} />空席にする</button>
                        <button type="button" onClick={unplaceSelectedBooths}
                            title="図面から外して、未配置に戻します" className="tool min-w-0!"><Undo2 size={18} />未配置へ</button>
                        <button type="button" onClick={deleteSelectedBooths} className="tool min-w-0! text-danger!"><Trash2 size={18} />削除</button>
                    </div>

                    <div className="space-y-4">
                        <div>
                            <label className="label">出展者名</label>
                            <input type="text" value={selectedBooth.name}
                                onChange={(e) => onBoothsChange(
                                    booths.map(b => b.id === selectedBooth.id ? { ...b, name: e.target.value } : b),
                                    { coalesceKey: `booth-name-${selectedBooth.id}` })}
                                className="field w-full" />
                        </div>

                        <div>
                            <label className="label">座席番号</label>
                            <input type="text" value={selectedBooth.seatNumber || ''}
                                onChange={(e) => onBoothsChange(
                                    booths.map(b => b.id === selectedBooth.id ? { ...b, seatNumber: e.target.value || undefined } : b),
                                    { coalesceKey: `booth-seat-${selectedBooth.id}` })}
                                placeholder="例: A-01"
                                className="field w-full" />
                        </div>

                        <div>
                            <label className="label">カテゴリ</label>
                            <select value={selectedBooth.category}
                                onChange={(e) => updateBooth(selectedBooth.id, { category: e.target.value as VendorCategory })}
                                className="field w-full">
                                {VALID_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                            </select>
                        </div>

                        <div className="space-y-3 border-y border-line py-4">
                            <p className="subhead">設営に必要なもの</p>
                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                                <label className="check">
                                    <input type="checkbox" checked={!!selectedBooth.preferences.power}
                                        onChange={(e) => updateBooth(selectedBooth.id, { preferences: { ...selectedBooth.preferences, power: e.target.checked } })} />
                                    電源が必要
                                </label>
                                <label className="check">
                                    <input type="checkbox" checked={selectedBooth.preferences.wall}
                                        onChange={(e) => updateBooth(selectedBooth.id, { preferences: { ...selectedBooth.preferences, wall: e.target.checked } })} />
                                    壁側希望
                                </label>
                                <label className="check">
                                    <input type="checkbox" checked={!!selectedBooth.preferences.nearEntrance}
                                        onChange={(e) => updateBooth(selectedBooth.id, { preferences: { ...selectedBooth.preferences, nearEntrance: e.target.checked } })} />
                                    入口の近く
                                </label>
                            </div>
                            <div className="flex items-center gap-2">
                                <label className="text-[13px] shrink-0">椅子</label>
                                <NumberField value={selectedBooth.chairs ?? 0} min={0} max={20} step={1}
                                    onCommit={(n) => updateBooth(selectedBooth.id, { chairs: Math.max(0, Math.min(20, Math.round(n))) })}
                                    aria-label="椅子の数"
                                    className="field field-sm w-16 text-right" />
                                <span className="hint">脚</span>
                            </div>
                            <div>
                                <label className="label">オプション（読点区切り）</label>
                                <input type="text" value={(selectedBooth.options ?? []).join('、')}
                                    onChange={(e) => updateBooth(selectedBooth.id, {
                                        options: e.target.value.split(/[、,，]/).map(x => x.trim()).filter(Boolean),
                                    }, `booth-options-${selectedBooth.id}`)}
                                    placeholder="例: 延長コード、パーテーション"
                                    className="field w-full" />
                            </div>
                            <div>
                                <label className="label">スタッフメモ</label>
                                <input type="text" value={selectedBooth.note ?? ''}
                                    onChange={(e) => updateBooth(selectedBooth.id, { note: e.target.value || undefined }, `booth-note-${selectedBooth.id}`)}
                                    className="field w-full" />
                            </div>
                        </div>

                        <div>
                            <label className="label">出展者を入れ替え</label>
                            <select
                                value={selectedBooth.id}
                                onChange={(e) => {
                                    const targetId = e.target.value;
                                    if (targetId === selectedBooth.id) return;
                                    const target = booths.find(b => b.id === targetId);
                                    if (!target) return;
                                    const pick = (b: Booth) => ({
                                        name: b.name, category: b.category, seatNumber: b.seatNumber,
                                        preferences: b.preferences, color: b.color,
                                        chairs: b.chairs, options: b.options, note: b.note,
                                        strokeColor: b.strokeColor, fillColor: b.fillColor, textColor: b.textColor,
                                    });
                                    // 2つの座席の中身だけを入れ替える（位置はそのまま）
                                    onBoothsChange(booths.map(b => {
                                        if (b.id === selectedBooth.id) return { ...b, ...pick(target) };
                                        if (b.id === targetId)          return { ...b, ...pick(selectedBooth) };
                                        return b;
                                    }));
                                }}
                                className="field w-full"
                            >
                                {booths.map(b => (
                                    <option key={b.id} value={b.id}>
                                        {b.seatNumber ? `#${b.seatNumber} ` : ''}{b.name}{b.isPlaced === false ? ' (未配置)' : ''}
                                    </option>
                                ))}
                            </select>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                            <div>
                                <label className="label">幅 (mm)</label>
                                <input type="number" step={10}
                                    value={getBoothSizeMm(selectedBooth, dims).width}
                                    onChange={(e) => updateBoothSize(selectedBooth.id, Number(e.target.value), getBoothSizeMm(selectedBooth, dims).depth)}
                                    className={`field w-full ${selectedBooth.sizeMm ? '' : 'field-auto'}`} />
                            </div>
                            <div>
                                <label className="label">奥行 (mm)</label>
                                <input type="number" step={10}
                                    value={getBoothSizeMm(selectedBooth, dims).depth}
                                    onChange={(e) => updateBoothSize(selectedBooth.id, getBoothSizeMm(selectedBooth, dims).width, Number(e.target.value))}
                                    className={`field w-full ${selectedBooth.sizeMm ? '' : 'field-auto'}`} />
                            </div>
                        </div>

                        <div className="space-y-2.5 border-t border-line pt-4">
                            <p className="subhead">このブースの見た目</p>
                            {([
                                { label: '枠線', target: 'stroke' as const, field: 'strokeColor' as const },
                                { label: '背景', target: 'fill'   as const, field: 'fillColor'   as const },
                                { label: '文字', target: 'text'   as const, field: 'textColor'   as const },
                            ]).map(({ label, target, field }) => {
                                const c = resolveBoothColors(selectedBooth, categoryColors);
                                const value = target === 'stroke' ? c.stroke : target === 'fill' ? c.fill : c.text;
                                return (
                                    <ColorField key={target} label={label} value={value}
                                        onChange={(hex) => updateSelectedBoothsColor(hex, target)}
                                        onReset={selectedBooth[field] ? () => resetBoothColor(selectedBooth.id, target) : undefined} />
                                );
                            })}
                        </div>

                        <div className="flex items-center gap-2">
                            <label className="text-[13px] shrink-0">文字サイズ</label>
                            <NumberField value={selectedBooth.fontSize ?? seatFontSize} min={4} max={200} step={1}
                                onCommit={(n) => updateSelectedBoothsFontSize(clampFontSize(n))}
                                aria-label="このブースの文字サイズ"
                                className={`field field-sm w-16 text-right ${selectedBooth.fontSize ? '' : 'field-auto'}`} />
                            <span className="hint">px</span>
                            {selectedBooth.fontSize !== undefined && (
                                <button onClick={() => resetBoothFontSize(selectedBooth.id)} title="全体の文字サイズに戻す"
                                    className="link ml-auto whitespace-nowrap">全体に合わせる</button>
                            )}
                        </div>

                        <p className="hint">
                            基本の卓は{dims.baseTableWidthMm}×{dims.baseTableDepthMm}mm、1マスは{dims.gridUnitMm}mmです。
                            {selectedBooth.sizeMm && (
                                <button type="button" className="link ml-2"
                                    onClick={() => onBoothsChange(booths.map(b =>
                                        b.id === selectedBooth.id ? { ...b, sizeMm: undefined } : b))}>
                                    基本の大きさに戻す
                                </button>
                            )}
                        </p>
                    </div>
                </div>
            )}

            {selectedBoothIds.size > 1 && mode === 'booth' && (
                <div className="p-4">
                    <PanelHeader title={<>{selectedBoothIds.size}件を選択中</>} onClose={() => { setSelectedBoothIds(new Set()); setSelectedBoothId(null); }} />
                    <div className="flex flex-col gap-2">
                        {/* 整列 */}
                        <div className="border-y border-line py-4">
                            <p className="subhead mb-1.5">整列</p>
                            <div className="grid grid-cols-6 gap-1">
                                {([
                                    { kind: 'left'    as AlignKind, Icon: AlignStartVertical, title: '左揃え' },
                                    { kind: 'hcenter' as AlignKind, Icon: AlignCenterVertical, title: '左右中央' },
                                    { kind: 'right'   as AlignKind, Icon: AlignEndVertical, title: '右揃え' },
                                    { kind: 'top'     as AlignKind, Icon: AlignStartHorizontal, title: '上揃え' },
                                    { kind: 'vcenter' as AlignKind, Icon: AlignCenterHorizontal, title: '上下中央' },
                                    { kind: 'bottom'  as AlignKind, Icon: AlignEndHorizontal, title: '下揃え' },
                                ]).map(({ kind, Icon, title }) => (
                                    <button key={kind} onClick={() => doAlign(kind)} title={title} aria-label={title}
                                        className="btn btn-quiet px-0!">
                                        <Icon size={18} />
                                    </button>
                                ))}
                            </div>

                            <p className="subhead mt-4 mb-1.5">
                                等間隔に分布 <span className="font-normal text-sub">(3件以上)</span>
                            </p>
                            <div className="grid grid-cols-2 gap-2">
                                <button onClick={() => doDistribute('h')} disabled={selectedBoothIds.size < 3}
                                    className="btn btn-line">
                                    横に均等
                                </button>
                                <button onClick={() => doDistribute('v')} disabled={selectedBoothIds.size < 3}
                                    className="btn btn-line">
                                    縦に均等
                                </button>
                            </div>

                            <p className="subhead mt-4 mb-1.5">
                                隙間を指定して並べ直す
                            </p>
                            <div className="flex items-center gap-1.5 mb-1.5">
                                <input type="number" min={0} max={20} value={lineGap}
                                    onChange={(e) => setLineGap(Math.max(0, Number(e.target.value)))}
                                    className="field field-sm w-16 text-right" />
                                <span className="hint whitespace-nowrap">
                                    マス = {lineGap * dims.gridUnitMm}mm
                                </span>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                                <button onClick={() => doArrange('h')}
                                    className="btn btn-line">
                                    横に並べる
                                </button>
                                <button onClick={() => doArrange('v')}
                                    className="btn btn-line">
                                    縦に並べる
                                </button>
                            </div>
                        </div>

                        <button onClick={rotateSelectedBooths}
                            className="btn btn-line w-full">
                            <RotateCw size={16} />まとめて90度回転
                        </button>
                        <div className="space-y-2.5 border-y border-line py-4">
                            <p className="subhead">まとめて色を変える</p>
                            {([
                                { label: '枠線', target: 'stroke' as const },
                                { label: '背景', target: 'fill'   as const },
                                { label: '文字', target: 'text'   as const },
                            ]).map(({ label, target }) => {
                                // 値は選択中の先頭ブースの色を初期表示に使う
                                const head = booths.find(b => selectedBoothIds.has(b.id));
                                const c = head ? resolveBoothColors(head, categoryColors) : null;
                                const value = !c ? '#cccccc' : target === 'stroke' ? c.stroke : target === 'fill' ? c.fill : c.text;
                                return (
                                    <ColorField key={target} label={label} value={value}
                                        onChange={(hex) => updateSelectedBoothsColor(hex, target)} />
                                );
                            })}
                            <div className="flex items-center gap-2 pt-0.5">
                                <label className="text-[13px] shrink-0">文字サイズ</label>
                                <NumberField value={seatFontSize} min={4} max={200} step={1}
                                    onCommit={(n) => updateSelectedBoothsFontSize(clampFontSize(n))}
                                    aria-label="選択中ブースの文字サイズ"
                                    className="field field-sm w-16 text-right" />
                                <span className="hint">px</span>
                            </div>
                        </div>
                        <button onClick={unplaceSelectedBooths}
                            className="btn btn-line w-full">
                            <Undo2 size={16} />まとめて未配置に戻す
                        </button>
                        <button onClick={deleteSelectedBooths}
                            className="btn btn-danger w-full">
                            <Trash2 size={16} />まとめて削除
                        </button>
                    </div>
                    <p className="hint mt-3">ドラッグか矢印キーで、まとめて動かせます。</p>
                </div>
            )}

            {selectedObstacle && mode === 'venue' && activeTool === 'none' && !isBgEditing && (
                <div className="p-4">
                    <PanelHeader title={<>{selectedObstacle.type === 'wall' ? '壁' : selectedObstacle.type === 'column' ? '柱' : 'エリア'}のサイズ</>} onClose={() => setSelectedObstacleId(null)} />

                    <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-2">
                            <div>
                                <label className="label">幅 (mm)</label>
                                <NumberField min={MIN_OBSTACLE_MM} step={10}
                                    value={getObstacleSizeMm(selectedObstacle).width}
                                    onCommit={(n) => updateObstacleSizeMm(
                                        selectedObstacle, n, getObstacleSizeMm(selectedObstacle).height)}
                                    className="field w-full" />
                            </div>
                            <div>
                                <label className="label">高さ (mm)</label>
                                <NumberField min={MIN_OBSTACLE_MM} step={10}
                                    value={getObstacleSizeMm(selectedObstacle).height}
                                    onCommit={(n) => updateObstacleSizeMm(
                                        selectedObstacle, getObstacleSizeMm(selectedObstacle).width, n)}
                                    className="field w-full" />
                            </div>
                        </div>

                        <button
                            onClick={() => handleObstacleChange({
                                ...selectedObstacle,
                                width:  Math.max(1, Math.round(selectedObstacle.width)),
                                height: Math.max(1, Math.round(selectedObstacle.height)),
                            })}
                            className="btn btn-line w-full">
                            マス目に合わせる
                        </button>

                        <button
                            onClick={() => {
                                onObstaclesChange(obstacles.filter(o => o.id !== selectedObstacle.id));
                                setSelectedObstacleId(null);
                            }}
                            className="btn btn-danger w-full">
                            <Trash2 size={16} />削除
                        </button>

                        <p className="hint">
                            {formatGrid(selectedObstacle.width)}×{formatGrid(selectedObstacle.height)}マス
                            （1マス {dims.gridUnitMm}mm）。ハンドルでのリサイズはマス目に丸められます。
                        </p>
                    </div>
                </div>
            )}

            {selectedEntrance && mode === 'venue' && activeTool === 'none' && !isBgEditing && (
                <div className="p-4">
                    <PanelHeader title={<>入口の設定</>} onClose={() => setSelectedEntranceId(null)} />

                    <div className="space-y-3">
                        <div>
                            <label className="label">表示する文字</label>
                            <input type="text"
                                value={resolveEntranceLabel(selectedEntrance)}
                                placeholder="入口"
                                onChange={(e) => handleEntranceChange(
                                    { ...selectedEntrance, label: e.target.value },
                                    { coalesceKey: `entrance-label-${selectedEntrance.id}` })}
                                className="field w-full" />
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                            <div>
                                <label className="label">幅 (mm)</label>
                                <NumberField min={MIN_ENTRANCE_MM} step={10}
                                    value={getEntranceSizeMm(selectedEntrance).width}
                                    onCommit={(n) => updateEntranceSizeMm(
                                        selectedEntrance, n, getEntranceSizeMm(selectedEntrance).height)}
                                    className="field w-full" />
                            </div>
                            <div>
                                <label className="label">高さ (mm)</label>
                                <NumberField min={MIN_ENTRANCE_MM} step={10}
                                    value={getEntranceSizeMm(selectedEntrance).height}
                                    onCommit={(n) => updateEntranceSizeMm(
                                        selectedEntrance, getEntranceSizeMm(selectedEntrance).width, n)}
                                    className="field w-full" />
                            </div>
                        </div>

                        <div>
                            <label className="label">
                                文字サイズ (px)
                                <span className="hint ml-1">
                                    文字が枠に収まらないときに小さくします
                                </span>
                            </label>
                            <div className="flex items-center gap-2">
                                <NumberField min={4} max={200} step={1}
                                    value={Math.round(resolveEntranceFontSize(
                                        selectedEntrance, selectedEntrance.height * GRID_SIZE))}
                                    onCommit={(n) => handleEntranceChange(
                                        { ...selectedEntrance, fontSize: clampFontSize(n) },
                                        { coalesceKey: `entrance-font-${selectedEntrance.id}` })}
                                    className="field field-sm w-20" />
                                {selectedEntrance.fontSize !== undefined && (
                                    <button
                                        onClick={() => {
                                            const next = { ...selectedEntrance };
                                            delete next.fontSize;
                                            handleEntranceChange(next);
                                        }}
                                        title="枠の大きさに合わせる（自動）"
                                        className="link">自動に戻す</button>
                                )}
                            </div>
                        </div>

                        <ColorField
                            label="色（枠線・矢印・文字）"
                            value={resolveEntranceColor(selectedEntrance)}
                            onChange={(color) => handleEntranceChange(
                                { ...selectedEntrance, color },
                                { coalesceKey: `entrance-color-${selectedEntrance.id}` })}
                            onReset={selectedEntrance.color && selectedEntrance.color !== DEFAULT_ENTRANCE_COLOR
                                ? () => handleEntranceChange({ ...selectedEntrance, color: DEFAULT_ENTRANCE_COLOR })
                                : undefined}
                        />

                        <div className="flex items-center gap-2">
                            <button
                                onClick={() => handleEntranceChange({
                                    ...selectedEntrance,
                                    rotation: (((selectedEntrance.rotation ?? 0) + 90) % 360),
                                })}
                                className="btn btn-line flex-1">
                                <RotateCw size={16} />90°回転（{selectedEntrance.rotation ?? 0}°）
                            </button>
                            <label className="check shrink-0">
                                <input type="checkbox" checked={selectedEntrance.showArrow !== false}
                                    onChange={(e) => handleEntranceChange(
                                        { ...selectedEntrance, showArrow: e.target.checked })}
                                    />
                                矢印
                            </label>
                        </div>

                        <button
                            onClick={() => handleEntranceChange({
                                ...selectedEntrance,
                                width:  Math.max(1, Math.round(selectedEntrance.width)),
                                height: Math.max(1, Math.round(selectedEntrance.height)),
                            })}
                            className="btn btn-line w-full">
                            マス目に合わせる
                        </button>

                        <button
                            onClick={() => {
                                onEntrancesChange(entrances.filter(en => en.id !== selectedEntrance.id));
                                setSelectedEntranceId(null);
                            }}
                            className="btn btn-danger w-full">
                            <Trash2 size={16} />削除
                        </button>

                        <p className="hint">
                            {formatGrid(selectedEntrance.width)}×{formatGrid(selectedEntrance.height)}マス
                            （1マス {dims.gridUnitMm}mm）。矢印は会場へ入る向きを表します。
                        </p>
                    </div>
                </div>
            )}

                    {panelKind === 'underlay' && (
                        <div className="p-4">
                            <PanelHeader title="会場図の下絵" onClose={isUnderlayOpen ? () => setIsUnderlayOpen(false) : undefined} />
                            <p className="hint mb-3">
                                会場の図面や写真を下に敷いて、上からなぞれます。書かれた寸法や壁・柱は、AIが読み取って置くこともできます。
                            </p>
                            <label className={`btn w-full ${bgImage ? 'btn-line' : 'btn-primary'}`}>
                                <input type="file" accept="image/*" className="hidden" onChange={handleBgUpload} />
                                <ImagePlus size={17} />{bgImage ? '別の画像に替える' : '会場図の画像を選ぶ'}
                            </label>
                            {bgImage && (
                                <div className="mt-3 space-y-3">
                                    <button type="button" disabled={isReadingDims} onClick={() => setImportDialog(true)}
                                        className="btn btn-primary w-full">
                                        <ScanLine size={17} />{isReadingDims ? '読み取っています…' : '寸法・壁・柱をAIで読み取る'}
                                    </button>
                                    <div className="grid grid-cols-2 gap-2">
                                        <button type="button" aria-pressed={isBgEditing}
                                            onClick={() => {
                                                setIsBgEditing(v => !v);
                                                if (!isBgEditing) { setActiveTool('none'); setIsCalibrating(false); setIsUnderlayOpen(false); }
                                            }}
                                            className={`btn btn-line ${isBgEditing ? 'border-tape! bg-tape-wash! text-tape-deep!' : ''}`}>
                                            <Move size={16} />{isBgEditing ? '調整を終える' : '位置を調整'}
                                        </button>
                                        <button type="button" aria-pressed={isCalibrating}
                                            onClick={() => {
                                                setIsCalibrating(v => !v);
                                                if (!isCalibrating) { setActiveTool('none'); setIsBgEditing(false); setCalibrationPoints([]); setIsUnderlayOpen(false); }
                                            }}
                                            className={`btn btn-line ${isCalibrating ? 'border-tape! bg-tape-wash! text-tape-deep!' : ''}`}>
                                            <Ruler size={16} />{isCalibrating ? 'やめる' : '縮尺合わせ'}
                                        </button>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <label htmlFor="bg-opacity" className="shrink-0 text-[13px]">濃さ</label>
                                        <input id="bg-opacity" type="range" min="0.1" max="1" step="0.1" value={bgConfig.opacity}
                                            onChange={(e) => setBgConfig({ ...bgConfig, opacity: parseFloat(e.target.value) })}
                                            className="min-w-0 flex-1" />
                                    </div>
                                    <div className="flex justify-between border-t border-line pt-2">
                                        <button type="button" className="btn btn-quiet" onClick={() => setIsBgVisible(v => !v)}>
                                            {isBgVisible ? <EyeOff size={16} /> : <Eye size={16} />}{isBgVisible ? '下絵を隠す' : '下絵を表示'}
                                        </button>
                                        <button type="button" className="btn btn-danger"
                                            onClick={() => {
                                                if (window.confirm('下絵を削除しますか？')) { setBgImage(null); setIsBgEditing(false); }
                                            }}>
                                            <Trash2 size={16} />削除
                                        </button>
                                    </div>
                                </div>
                            )}
                            <p className="hint mt-4 border-t border-line pt-3 max-lg:hidden">
                                壁や柱は、左の道具を選んで図面をなぞると置けます。置いたものは「選ぶ」で選ぶと、大きさを変えられます。
                            </p>
                        </div>
                    )}
                </aside>
            </div>

            {/* ── 会場図面の読み取りダイアログ ───────────────────────────── */}
            {importDialog && bgImage && (
                <Dialog title="会場図をAIで読み取る" width="sm:max-w-md" onClose={() => setImportDialog(false)}
                    description="図面に書かれた寸法から縮尺と会場の広さを合わせ、壁や柱を会場に置きます。"
                    footer={(
                        <div className="flex gap-2">
                            <button type="button" onClick={runVenueImport} disabled={!importScale && !importObstacles}
                                className="btn btn-primary flex-1">読み取る</button>
                            <button type="button" onClick={() => setImportDialog(false)} className="btn btn-line">あとで</button>
                        </div>
                    )}>
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <label className="check">
                                <input type="checkbox" checked={importScale} onChange={e => setImportScale(e.target.checked)} />
                                寸法を読んで縮尺と会場の広さを合わせる
                            </label>
                            <label className="check">
                                <input type="checkbox" checked={importObstacles} onChange={e => setImportObstacles(e.target.checked)} />
                                壁・柱・使わない場所を読み取って置く
                            </label>
                        </div>
                        <label className="block">
                            <span className="label">AIへの補足（任意）</span>
                            <textarea value={importNote} onChange={e => setImportNote(e.target.value)} rows={3}
                                placeholder="例: 寸法の単位はcm。横幅は18m。右上の倉庫と舞台は使わない。下側が入口"
                                className="field w-full" />
                        </label>
                        <div className="flex items-center justify-between gap-3">
                            <span className="text-[13px]">壁・柱の読み取りに使うAI</span>
                            <Segmented label="使うAI" value={aiProvider} onChange={setAiProvider}
                                options={[{ value: 'gemini', label: 'Gemini' }, { value: 'groq', label: 'Groq' }]} />
                        </div>
                        <p className="hint">あとで読み取るときは、「会場編集」の下絵の欄から開けます。</p>
                    </div>
                </Dialog>
            )}
        </div>
    );
}
