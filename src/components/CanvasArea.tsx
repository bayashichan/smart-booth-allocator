'use client';

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Stage, Layer, Line, Rect, Group, Text, Circle, Image as KonvaImage, Transformer } from 'react-konva';
import BoothUnit, { resolveBoothColors, resolveCategoryColors, resolveDisplayColors, CHAIR_MARK_MM } from './BoothUnit';
import ObstacleComponent from './ObstacleComponent';
import EntranceComponent from './EntranceComponent';
import TextLabelComponent from './TextLabelComponent';
import NumberField from './NumberField';
import ColorField from './ColorField';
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
    const [isTrayOpen, setIsTrayOpen] = useState(true);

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
            alert('図面から寸法を読み取れませんでした。補足欄に「横幅は18m」のように書いて読み直すか、「縮尺合せ」で長さがわかっている2点をタップして合わせてください。');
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
                (done.length ? `\n（${done.join('、')}）` : '') + '\n「縮尺合せ」で手動で合わせることもできます。');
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

    // パネルの共通クラス（モバイルはボトムシート / PCは右上カード）
    const panelClass =
        'absolute z-40 bg-white/97 backdrop-blur shadow-2xl border-gray-200 overflow-y-auto ' +
        'inset-x-0 bottom-0 rounded-t-2xl border-t p-4 max-h-[46vh] ' +
        'lg:inset-x-auto lg:bottom-auto lg:top-16 lg:right-3 lg:w-64 lg:rounded-xl lg:border lg:max-h-[calc(100%-8rem)]';

    return (
        <div ref={containerRef} className="bg-white flex flex-col h-full w-full relative overflow-hidden">

            {/* ── 上部中央: モード切替 ─────────────────────────────────── */}
            <div className="absolute top-2 left-1/2 -translate-x-1/2 z-30 pointer-events-none">
                <div className="bg-white shadow-lg rounded-full p-1 flex border border-gray-200 pointer-events-auto">
                    <button
                        onClick={() => onModeChange('booth')}
                        className={`px-3 sm:px-4 py-1.5 rounded-full text-xs sm:text-sm font-medium transition ${mode === 'booth' ? 'bg-blue-600 text-white shadow' : 'text-gray-500 hover:text-gray-800'}`}
                    >
                        ブース配置
                    </button>
                    <button
                        onClick={() => onModeChange('venue')}
                        className={`px-3 sm:px-4 py-1.5 rounded-full text-xs sm:text-sm font-medium transition ${mode === 'venue' ? 'bg-orange-600 text-white shadow' : 'text-gray-500 hover:text-gray-800'}`}
                    >
                        会場編集
                    </button>
                </div>
            </div>

            {/* ── 右上: ズーム操作（スマホ・PC共通） ────────────────────── */}
            <div className="absolute top-2 right-2 z-30 flex flex-col gap-1">
                <button onClick={() => zoomBy(1.25)} aria-label="拡大"
                    className="w-10 h-10 rounded-lg bg-white/95 shadow border border-gray-200 text-gray-700 text-lg font-bold active:bg-gray-100">＋</button>
                <button onClick={() => zoomBy(0.8)} aria-label="縮小"
                    className="w-10 h-10 rounded-lg bg-white/95 shadow border border-gray-200 text-gray-700 text-lg font-bold active:bg-gray-100">−</button>
                <button onClick={fitToView} title="全体を表示" aria-label="全体を表示"
                    className="w-10 h-10 rounded-lg bg-white/95 shadow border border-gray-200 text-gray-700 flex items-center justify-center active:bg-gray-100">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
                    </svg>
                </button>
                <div className="w-10 text-center text-[10px] text-gray-500 bg-white/90 rounded py-0.5 border border-gray-200">
                    {Math.round(stageScale * 100)}%
                </div>
            </div>

            {/* ── 左上: ツールバー ─────────────────────────────────────── */}
            <div className="absolute top-14 left-2 z-20 flex flex-col items-start gap-2 max-w-[calc(100%-4rem)]">
                {mode === 'booth' && (
                    <div className="bg-white/95 backdrop-blur shadow-lg rounded-xl border border-gray-200 p-1.5 flex gap-1.5 items-center">
                        <button
                            onClick={handleAddBooth}
                            className="h-10 px-3 rounded-lg bg-blue-600 text-white text-xs font-bold active:bg-blue-700 flex items-center gap-1 whitespace-nowrap"
                        >
                            ＋ ブース
                        </button>
                        <button
                            onClick={() => setActiveTool(t => (t === 'text' ? 'none' : 'text'))}
                            title="テキストを追加"
                            className={`w-10 h-10 rounded-lg font-bold transition ${activeTool === 'text' ? 'bg-purple-100 text-purple-700 ring-2 ring-purple-300' : 'text-gray-600 active:bg-gray-100'}`}
                        >T</button>
                        <button
                            onClick={() => setIsSettingsOpen(o => !o)}
                            title="表示設定"
                            className={`w-10 h-10 rounded-lg flex items-center justify-center transition ${isSettingsOpen ? 'bg-blue-50 text-blue-600 ring-2 ring-blue-200' : 'text-gray-600 active:bg-gray-100'}`}
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="currentColor" className="w-5 h-5">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 6h9.75M10.5 6a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-9.75 0h9.75" />
                            </svg>
                        </button>
                        {problemBoothIds.size > 0 && (
                            <span className="h-10 px-2 rounded-lg bg-red-50 text-red-600 text-[11px] font-bold flex items-center whitespace-nowrap">
                                ⚠ {problemBoothIds.size}
                            </span>
                        )}
                    </div>
                )}

                {mode === 'booth' && isSettingsOpen && (
                    <div className="bg-white/97 backdrop-blur shadow-xl rounded-xl p-3 border border-gray-200 flex flex-col gap-3 w-80 max-w-[calc(100vw-1.5rem)] max-h-[55vh] overflow-y-auto">
                        <div className="flex items-center gap-2">
                            <span className="text-xs text-gray-600 whitespace-nowrap">文字サイズ</span>
                            <input type="range" min={8} max={40} step={1} value={Math.min(40, seatFontSize)}
                                onChange={(e) => onSeatFontSizeChange(Number(e.target.value))}
                                className="flex-1 min-w-0 h-1 bg-gray-200 rounded-lg appearance-none cursor-pointer" />
                            <NumberField value={seatFontSize} min={4} max={200} step={1}
                                onCommit={(n) => onSeatFontSizeChange(clampFontSize(n))}
                                aria-label="ブースの文字サイズ"
                                className="w-12 shrink-0 border border-gray-200 rounded px-1 py-1 text-[11px] text-right text-gray-900 bg-white" />
                        </div>

                        <div className="border-t border-gray-100 pt-2 space-y-1.5">
                            <label className="flex items-center gap-2 text-xs text-gray-700">
                                <input type="checkbox" checked={snapEnabled}
                                    onChange={(e) => setSnapEnabled(e.target.checked)} className="w-4 h-4" />
                                ドラッグ時に他のブースへ吸着
                            </label>
                            <label className="flex items-start gap-2 text-xs text-gray-700">
                                <input type="checkbox" checked={avoidObstacles}
                                    onChange={(e) => setAvoidObstacles(e.target.checked)} className="w-4 h-4 mt-0.5" />
                                <span>
                                    壁・柱との重なりを警告
                                    <span className="block text-[10px] text-gray-400">
                                        会場の外周を壁で囲っている場合はオフに
                                    </span>
                                </span>
                            </label>
                            <label className="flex items-start gap-2 text-xs text-gray-700">
                                <input type="checkbox" checked={avoidEntrances}
                                    onChange={(e) => setAvoidEntrances(e.target.checked)} className="w-4 h-4 mt-0.5" />
                                <span>
                                    入口をふさぐブースを警告
                                    <span className="block text-[10px] text-gray-400">
                                        入口の上にブースを置くと赤くなります
                                    </span>
                                </span>
                            </label>
                        </div>

                        <div className="border-t border-gray-100 pt-2 space-y-2">
                            <p className="text-[11px] font-semibold text-gray-500">
                                図面の種類: {drawingMode === 'customer' ? '案内図（来場者向け）' : 'スタッフ用（設営）'}
                                <span className="font-normal text-gray-400">（左下で切替）</span>
                            </p>
                            {drawingMode === 'customer' ? (
                                <div className="space-y-1.5">
                                    <div className="flex items-center gap-2">
                                        <span className="text-xs text-gray-600 whitespace-nowrap">椅子スペース</span>
                                        <NumberField value={drawing.chairDepthMm} min={0} max={3000} step={50}
                                            onCommit={(n) => onDrawingChange({ ...drawing, chairDepthMm: Math.max(0, Math.min(3000, Math.round(n))) })}
                                            aria-label="椅子スペースの奥行"
                                            className="w-16 border border-gray-200 rounded px-1 py-1 text-[11px] text-right text-gray-900 bg-white" />
                                        <span className="text-[10px] text-gray-400">mm</span>
                                        <select value={drawing.chairSide}
                                            onChange={(e) => onDrawingChange({ ...drawing, chairSide: e.target.value as DrawingSettings['chairSide'] })}
                                            className="border border-gray-200 rounded px-1 py-1 text-[11px] text-gray-900 bg-white">
                                            <option value="front">通路側（おすすめ）</option>
                                            <option value="back">奥側（椅子の位置）</option>
                                            <option value="both">両側</option>
                                        </select>
                                    </div>
                                    <p className="text-[10px] text-gray-400">
                                        位置は実際のテーブルのまま、大きめの長方形で描きます。長方形どうしは重ならないよう自動で調整します（ロの字の島は「通路側」がきれいにそろいます）。
                                    </p>
                                    <label className="flex items-center gap-2 text-xs text-gray-700">
                                        <input type="checkbox" className="w-4 h-4" checked={drawing.guideNumberOnly}
                                            onChange={(e) => onDrawingChange({ ...drawing, guideNumberOnly: e.target.checked })} />
                                        ブースには番号だけを書く（名前は一覧表へ）
                                    </label>
                                </div>
                            ) : (
                                <p className="text-[10px] text-gray-400">
                                    テーブルは実寸。椅子（□）、⚡電源、オプション、メモを描きます。コンセントは「会場編集」で置けます。
                                </p>
                            )}
                            <label className="flex items-center gap-2 text-xs text-gray-700">
                                <input type="checkbox" className="w-4 h-4" checked={listCfg.visible}
                                    onChange={(e) => updateList({ visible: e.target.checked })} />
                                {drawingMode === 'customer' ? 'ブース一覧表を図面に置く' : '設営一覧表を図面に置く'}
                            </label>
                            {listCfg.visible && (
                                <div className="space-y-1.5 pl-1">
                                    <label className="flex items-center gap-2 text-xs text-gray-600">
                                        見出し
                                        <input type="text" value={listCfg.title}
                                            onChange={(e) => updateList({ title: e.target.value }, { coalesceKey: `${listKey}-title` })}
                                            className="flex-1 min-w-0 border border-gray-200 rounded px-2 py-1 text-xs text-gray-900 bg-white" />
                                    </label>
                                    <div className="flex items-center gap-2 text-xs text-gray-600">
                                        文字
                                        <NumberField value={listCfg.fontSize} min={6} max={120} step={1}
                                            onCommit={(n) => updateList({ fontSize: clampFontSize(n) })}
                                            className="w-12 border border-gray-200 rounded px-1 py-1 text-[11px] text-right text-gray-900 bg-white" />
                                        列数
                                        <NumberField value={listCfg.columns} min={1} max={8} step={1}
                                            onCommit={(n) => updateList({ columns: Math.max(1, Math.min(8, Math.round(n))) })}
                                            className="w-10 border border-gray-200 rounded px-1 py-1 text-[11px] text-right text-gray-900 bg-white" />
                                        倍率
                                        <NumberField value={Math.round(listCfg.scale * 100)} min={20} max={500} step={5}
                                            onCommit={(n) => updateList({ scale: clampLegendScale(n / 100) })}
                                            className="w-12 border border-gray-200 rounded px-1 py-1 text-[11px] text-right text-gray-900 bg-white" />
                                        %
                                    </div>
                                    <p className="text-[10px] text-gray-400">図面上でドラッグして移動できます。</p>
                                </div>
                            )}
                        </div>

                        <div className="border-t border-gray-100 pt-2 space-y-1.5">
                            <label className="flex items-center gap-2 text-xs text-gray-700">
                                <input type="checkbox" className="w-4 h-4" checked={drawing.uniformStroke}
                                    onChange={(e) => onDrawingChange({ ...drawing, uniformStroke: e.target.checked })} />
                                線の色を1色にそろえる（カテゴリは塗りつぶし色で分ける）
                            </label>
                            {drawing.uniformStroke && (
                                <ColorField label="線の色" value={drawing.strokeColor}
                                    onChange={(hex) => onDrawingChange({ ...drawing, strokeColor: hex }, { coalesceKey: 'uniform-stroke' })} />
                            )}
                        </div>

                        <div className="border-t border-gray-100 pt-2">
                            <ColorField
                                label="背景色（図面の地色。出力にも反映）"
                                value={backgroundColor}
                                onChange={onBackgroundColorChange}
                                onReset={backgroundColor.toLowerCase() !== DEFAULT_BACKGROUND_COLOR
                                    ? () => onBackgroundColorChange(DEFAULT_BACKGROUND_COLOR)
                                    : undefined}
                            />
                        </div>

                        <div className="border-t border-gray-100 pt-2">
                            <p className="text-[11px] font-semibold text-gray-500 mb-1">カテゴリカラー</p>
                            <p className="text-[10px] text-gray-400 mb-2">
                                枠線・背景（塗り）・文字を別々に指定できます。個別に色を変えたブースはそちらが優先されます。
                            </p>
                            {CATEGORY_PRESETS.map(({ key }) => {
                                const c = resolveCategoryColors(key, categoryColors);
                                const setColor = (patch: Partial<{ stroke: string; fill: string; text: string }>) =>
                                    onCategoryColorsChange({ ...categoryColors, [key]: { ...c, ...patch } });
                                return (
                                    <div key={key} className="mb-2">
                                        <div className="flex items-center gap-2">
                                            <span className="text-[11px] text-gray-600 truncate">{key}</span>
                                            {categoryColors[key] && (
                                                <button className="text-[10px] text-gray-400 hover:text-red-500 ml-auto"
                                                    title="既定の色に戻す"
                                                    onClick={() => {
                                                        const next = { ...categoryColors };
                                                        delete next[key];
                                                        onCategoryColorsChange(next);
                                                    }}>↩</button>
                                            )}
                                        </div>
                                        <div className="grid grid-cols-3 gap-1.5 mt-0.5">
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
                        </div>

                        <div className="border-t border-gray-100 pt-2 space-y-2">
                            <label className="flex items-center gap-2 text-xs text-gray-700">
                                <input type="checkbox" checked={legend.visible} className="w-4 h-4"
                                    onChange={(e) => toggleLegend(e.target.checked)} />
                                凡例を図面に置く
                            </label>
                            {legend.visible && (
                                <div className="space-y-1.5 pl-1">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[11px] text-gray-600 w-10 shrink-0">見出し</span>
                                        <input type="text" value={legend.title} placeholder="（なし）"
                                            onChange={(e) => onLegendChange({ ...legend, title: e.target.value }, { coalesceKey: 'legend-title' })}
                                            className="flex-1 min-w-0 border border-gray-200 rounded px-2 py-1 text-[11px] text-gray-900 bg-white" />
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-[11px] text-gray-600 w-10 shrink-0">文字</span>
                                        <input type="range" min={8} max={48} step={1} value={Math.min(48, legend.fontSize)}
                                            onChange={(e) => onLegendChange({ ...legend, fontSize: Number(e.target.value) }, { coalesceKey: 'legend-font' })}
                                            className="flex-1 min-w-0 h-1 bg-gray-200 rounded-lg appearance-none cursor-pointer" />
                                        <NumberField value={legend.fontSize} min={4} max={200} step={1}
                                            onCommit={(n) => onLegendChange({ ...legend, fontSize: clampFontSize(n) }, { coalesceKey: 'legend-font' })}
                                            aria-label="凡例の文字サイズ"
                                            className="w-12 shrink-0 border border-gray-200 rounded px-1 py-1 text-[11px] text-right text-gray-900 bg-white" />
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-[11px] text-gray-600 w-10 shrink-0">倍率</span>
                                        <input type="range" min={20} max={300} step={5} value={Math.min(300, Math.round(legend.scale * 100))}
                                            onChange={(e) => onLegendChange({ ...legend, scale: Number(e.target.value) / 100 }, { coalesceKey: 'legend-scale' })}
                                            className="flex-1 min-w-0 h-1 bg-gray-200 rounded-lg appearance-none cursor-pointer" />
                                        <NumberField value={Math.round(legend.scale * 100)} min={20} max={500} step={5}
                                            onCommit={(n) => onLegendChange({ ...legend, scale: clampLegendScale(n / 100) }, { coalesceKey: 'legend-scale' })}
                                            aria-label="凡例の倍率(%)"
                                            className="w-12 shrink-0 border border-gray-200 rounded px-1 py-1 text-[11px] text-right text-gray-900 bg-white" />
                                    </div>
                                    <label className="flex items-center gap-2 text-[11px] text-gray-600">
                                        <input type="checkbox" checked={legend.showOther}
                                            onChange={(e) => onLegendChange({ ...legend, showOther: e.target.checked })} />
                                        「その他」も載せる
                                    </label>
                                    <p className="text-[10px] text-gray-400">
                                        図面上でドラッグして移動できます。枠の大きさは文字サイズと倍率で決まります。
                                        載るのは配置済みブースのカテゴリだけです。
                                    </p>
                                    {legendItems.length === 0 && (
                                        <p className="text-[10px] text-amber-600">
                                            載せるカテゴリが無いため、凡例は表示されていません。
                                        </p>
                                    )}
                                </div>
                            )}
                        </div>

                        <div className="border-t border-gray-100 pt-2 text-[10px] text-gray-500 leading-relaxed">
                            <p className="font-semibold text-gray-600 mb-1">操作</p>
                            スマホ: 1本指ドラッグで移動 / 2本指でズーム<br />
                            PC: スペース+ドラッグ or 中ボタンで移動<br />
                            PC: 空白を左ドラッグで範囲選択 / Shift+クリックで追加選択<br />
                            矢印キー: 移動（Shiftで5マス） / R: 回転<br />
                            Ctrl+A: 全選択 / Esc: 解除 / Delete: 削除
                        </div>
                    </div>
                )}

                {mode === 'venue' && (
                    <div className="bg-white/97 backdrop-blur shadow-xl rounded-xl p-1.5 flex flex-col gap-2 border border-orange-100 items-start max-w-full">
                        <div className="flex gap-1 overflow-x-auto w-full">
                            {([
                                { tool: 'none'   as ToolType, label: '移動',     ring: 'bg-gray-200 ring-gray-300' },
                                { tool: 'wall'   as ToolType, label: '壁ペン',   ring: 'bg-orange-100 ring-orange-300' },
                                { tool: 'column' as ToolType, label: '柱ペン',   ring: 'bg-orange-100 ring-orange-300' },
                                { tool: 'entrance' as ToolType, label: '入口',   ring: 'bg-teal-100 ring-teal-300' },
                                { tool: 'outlet' as ToolType, label: '⚡コンセント', ring: 'bg-yellow-100 ring-yellow-300' },
                                { tool: 'eraser' as ToolType, label: '消しゴム', ring: 'bg-red-100 ring-red-300' },
                                { tool: 'text'   as ToolType, label: 'テキスト', ring: 'bg-purple-100 ring-purple-300' },
                            ]).map(({ tool, label, ring }) => (
                                <button key={tool}
                                    onClick={() => { setActiveTool(tool); if (tool !== 'none') setIsBgEditing(false); }}
                                    className={`shrink-0 px-2 py-2 rounded-lg min-w-[3.5rem] text-[10px] font-medium transition ${activeTool === tool && !isBgEditing ? `${ring} ring-2` : 'text-gray-700 active:bg-gray-100'}`}
                                >{label}</button>
                            ))}
                        </div>

                        {activeTool === 'text' && (
                            <div className="w-full border-t border-gray-100 pt-2 flex flex-wrap items-center gap-2 px-1">
                                <input type="color" value={textSettings.color}
                                    onChange={(e) => setTextSettings(s => ({ ...s, color: e.target.value }))}
                                    className="w-8 h-8 rounded border border-gray-200 cursor-pointer p-0.5" title="文字色" />
                                <input type="number" min={8} max={200} step={2} value={textSettings.fontSize}
                                    onChange={(e) => setTextSettings(s => ({ ...s, fontSize: Number(e.target.value) }))}
                                    className="w-14 border rounded px-1 py-1 text-xs text-gray-800" title="サイズ" />
                                <button
                                    onClick={() => setTextSettings(s => ({ ...s, fontStyle: s.fontStyle.includes('bold') ? s.fontStyle.replace('bold', '').trim() : (s.fontStyle + ' bold').trim() }))}
                                    className={`w-8 h-8 rounded border font-bold text-xs ${textSettings.fontStyle.includes('bold') ? 'bg-purple-100 border-purple-400 text-purple-700' : 'border-gray-300 text-gray-600'}`}>B</button>
                                <span className="text-[10px] text-gray-400">クリックで追加</span>
                            </div>
                        )}

                        {(activeTool === 'wall' || activeTool === 'column') && (
                            <div className="w-full border-t border-gray-100 pt-2 flex flex-col gap-2 px-1">
                                <div className="flex items-center gap-2">
                                    <input type="color" value={obstacleColor} onChange={(e) => setObstacleColor(e.target.value)}
                                        className="w-8 h-8 rounded border border-gray-200 cursor-pointer p-0.5" title="線色" />
                                    <label className="text-[10px] text-gray-500">太さ</label>
                                    <input type="number" min={1} max={20} step={1} value={obstacleStrokeWidth}
                                        onChange={(e) => setObstacleStrokeWidth(Number(e.target.value))}
                                        className="w-12 border rounded px-1 py-1 text-xs text-gray-800" />
                                </div>
                                <div className="flex items-center gap-1">
                                    <label className="text-[10px] text-gray-500">W</label>
                                    <NumberField min={MIN_OBSTACLE_MM} step={10} value={obstacleDimW}
                                        onCommit={(n) => setObstacleDimW(Math.max(MIN_OBSTACLE_MM, Math.round(n)))}
                                        className="w-16 border rounded px-1 py-1 text-xs text-gray-800" />
                                    <label className="text-[10px] text-gray-500">H</label>
                                    <NumberField min={MIN_OBSTACLE_MM} step={10} value={obstacleDimH}
                                        onCommit={(n) => setObstacleDimH(Math.max(MIN_OBSTACLE_MM, Math.round(n)))}
                                        className="w-16 border rounded px-1 py-1 text-xs text-gray-800" />
                                    <span className="text-[10px] text-gray-400">mm</span>
                                </div>
                                <button
                                    className="text-[11px] bg-orange-50 active:bg-orange-100 text-orange-700 rounded py-1.5 px-2 font-medium"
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
                                >画面中央に配置 ({obstacleDimW}×{obstacleDimH}mm)</button>
                            </div>
                        )}

                        {activeTool === 'entrance' && (
                            <div className="w-full border-t border-gray-100 pt-2 flex flex-col gap-2 px-1">
                                <div className="flex items-center gap-2">
                                    <input type="color" value={entranceColor} onChange={(e) => setEntranceColor(e.target.value)}
                                        className="w-8 h-8 rounded border border-gray-200 cursor-pointer p-0.5" title="入口の色" />
                                    <input type="text" value={entranceLabel} onChange={(e) => setEntranceLabel(e.target.value)}
                                        placeholder="入口"
                                        className="flex-1 min-w-0 border rounded px-2 py-1 text-xs text-gray-800" title="図面に書く文字" />
                                </div>
                                <div className="flex items-center gap-1">
                                    <label className="text-[10px] text-gray-500">W</label>
                                    <NumberField min={MIN_ENTRANCE_MM} step={10} value={entranceDimW}
                                        onCommit={(n) => setEntranceDimW(Math.max(MIN_ENTRANCE_MM, Math.round(n)))}
                                        className="w-16 border rounded px-1 py-1 text-xs text-gray-800" />
                                    <label className="text-[10px] text-gray-500">H</label>
                                    <NumberField min={MIN_ENTRANCE_MM} step={10} value={entranceDimH}
                                        onCommit={(n) => setEntranceDimH(Math.max(MIN_ENTRANCE_MM, Math.round(n)))}
                                        className="w-16 border rounded px-1 py-1 text-xs text-gray-800" />
                                    <span className="text-[10px] text-gray-400">mm</span>
                                </div>
                                <button
                                    className="text-[11px] bg-teal-50 active:bg-teal-100 text-teal-700 rounded py-1.5 px-2 font-medium"
                                    onClick={addEntranceAtViewCenter}
                                >画面中央に配置 ({entranceDimW}×{entranceDimH}mm)</button>
                                <p className="text-[10px] text-gray-400">
                                    ドラッグした範囲が入口になります。置いたあとは設定パネルで名前や向きを変えられます。
                                </p>
                            </div>
                        )}

                        {/* 下絵操作 */}
                        <div className="w-full border-t border-gray-100 pt-2 flex gap-1 overflow-x-auto">
                            <label className="shrink-0 px-2 py-2 active:bg-gray-100 rounded-lg cursor-pointer min-w-[3.5rem] text-[10px] font-medium text-gray-700 text-center">
                                <input type="file" accept="image/*" className="hidden" onChange={handleBgUpload} />
                                下絵読込
                            </label>
                            {bgImage && (
                                <>
                                    <button onClick={() => setIsBgVisible(v => !v)}
                                        className={`shrink-0 px-2 py-2 rounded-lg min-w-[3.5rem] text-[10px] font-medium ${!isBgVisible ? 'bg-gray-200 ring-2 ring-gray-400' : 'text-gray-700 active:bg-gray-100'}`}>
                                        {isBgVisible ? '非表示' : '表示'}
                                    </button>
                                    <button onClick={() => { setIsBgEditing(v => !v); if (!isBgEditing) setActiveTool('none'); }}
                                        className={`shrink-0 px-2 py-2 rounded-lg min-w-[3.5rem] text-[10px] font-medium ${isBgEditing ? 'bg-blue-100 ring-2 ring-blue-300 text-blue-700' : 'text-gray-700 active:bg-gray-100'}`}>
                                        調整
                                    </button>
                                    <button onClick={() => {
                                        setIsCalibrating(v => !v);
                                        if (!isCalibrating) { setActiveTool('none'); setIsBgEditing(false); setCalibrationPoints([]); }
                                    }}
                                        className={`shrink-0 px-2 py-2 rounded-lg min-w-[3.5rem] text-[10px] font-medium ${isCalibrating ? 'bg-green-100 ring-2 ring-green-300 text-green-700' : 'text-gray-700 active:bg-gray-100'}`}>
                                        縮尺合せ
                                    </button>
                                    <button disabled={isReadingDims}
                                        onClick={() => setImportDialog(true)}
                                        className="shrink-0 px-2 py-2 rounded-lg min-w-[3.5rem] text-[10px] font-medium text-blue-700 active:bg-blue-50 disabled:opacity-50"
                                        title="図面の寸法・柱・壁をAIが読み取ります。言葉で補足もできます">
                                        {isReadingDims ? '読取中…' : 'AIで読取'}
                                    </button>
                                    <button onClick={() => {
                                        if (window.confirm('下絵を削除しますか？')) { setBgImage(null); setIsBgEditing(false); }
                                    }}
                                        className="shrink-0 px-2 py-2 rounded-lg min-w-[3.5rem] text-[10px] font-medium text-gray-500 active:bg-red-50">
                                        削除
                                    </button>
                                    <div className="shrink-0 flex flex-col justify-center w-16 px-1">
                                        <label className="text-[10px] text-gray-500 text-center">透明度</label>
                                        <input type="range" min="0.1" max="1" step="0.1" value={bgConfig.opacity}
                                            onChange={(e) => setBgConfig({ ...bgConfig, opacity: parseFloat(e.target.value) })}
                                            className="w-full h-1 bg-gray-200 rounded-lg appearance-none cursor-pointer" />
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                )}
            </div>

            {/* ── 選択中ブースのパネル ──────────────────────────────────── */}
            {/* ── 空席パネル: ここに誰を置くか選ぶ ───────────────────────── */}
            {selectedBooth?.isEmptySlot && selectedBoothIds.size <= 1 && mode === 'booth' && (() => {
                const type = seatTypeKey(selectedBooth);
                const waiting = booths.filter(b => !b.isEmptySlot && b.isPlaced === false);
                const same  = waiting.filter(b => seatTypeKey(b) === type);
                const other = waiting.filter(b => seatTypeKey(b) !== type);
                const assign = (exId: string) => {
                    onBoothsChange(assignToSlot(booths, selectedBooth.id, exId));
                };
                const btn = (b: Booth, dim: boolean) => (
                    <button key={b.id} onClick={() => assign(b.id)}
                        className={`shrink-0 px-2.5 py-2 rounded-lg border text-xs text-left max-w-full truncate ${dim ? 'border-gray-200 bg-white text-gray-500' : 'border-sky-300 bg-sky-50 text-gray-900 active:bg-sky-100'}`}>
                        {b.preferences.power ? '⚡' : ''}{b.preferences.wall ? '🧱' : ''}{b.name}
                        <span className="text-[10px] text-gray-400 ml-1">{b.category}{dim ? `・${seatTypeKey(b)}` : ''}</span>
                    </button>
                );
                return (
                    <div className={panelClass}>
                        <div className="flex justify-between items-center mb-2 border-b pb-2">
                            <h3 className="font-bold text-gray-900 truncate">空席 {selectedBooth.seatNumber}</h3>
                            <button onClick={() => { setSelectedBoothId(null); setSelectedBoothIds(new Set()); }}
                                className="w-8 h-8 shrink-0 text-gray-400 active:text-gray-700">✕</button>
                        </div>
                        <p className="text-xs text-gray-600 mb-2">
                            席タイプ: <b>{type}</b>{selectedBooth.slotZone === 'wall' ? '（壁沿い）' : '（島）'}<br />
                            ここに置く出展者をタップしてください。
                        </p>
                        {waiting.length === 0 ? (
                            <p className="text-xs text-gray-400">未配置の出展者がいません。シートを読み込むと選べます。</p>
                        ) : (
                            <div className="flex flex-col gap-1.5 max-h-[30vh] lg:max-h-[45vh] overflow-y-auto">
                                {same.map(b => btn(b, false))}
                                {other.length > 0 && <p className="text-[10px] text-gray-400 mt-1">別の席タイプ</p>}
                                {other.map(b => btn(b, true))}
                            </div>
                        )}
                        <div className="grid grid-cols-2 gap-2 mt-3">
                            <button onClick={rotateSelectedBooths}
                                className="py-2.5 bg-blue-50 active:bg-blue-100 text-blue-700 rounded-lg text-sm font-medium">⟳ 90度回転</button>
                            <button onClick={deleteSelectedBooths}
                                className="py-2.5 bg-red-50 active:bg-red-100 text-red-700 rounded-lg text-sm font-medium">🗑 この席を削除</button>
                        </div>
                        <div className="mt-2">
                            <label className="text-xs text-gray-700 block mb-1">席番号</label>
                            <input type="text" value={selectedBooth.seatNumber || ''}
                                onChange={(e) => updateBooth(selectedBooth.id, { seatNumber: e.target.value || undefined }, `booth-seat-${selectedBooth.id}`)}
                                className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                        </div>
                    </div>
                );
            })()}

            {selectedBooth && !selectedBooth.isEmptySlot && selectedBoothIds.size <= 1 && mode === 'booth' && (
                <div className={panelClass}>
                    <div className="flex justify-between items-center mb-2 border-b pb-2">
                        <h3 className="font-bold text-gray-900 truncate">{selectedBooth.name}</h3>
                        <button onClick={() => { setSelectedBoothId(null); setSelectedBoothIds(new Set()); }}
                            className="w-8 h-8 shrink-0 text-gray-400 active:text-gray-700">✕</button>
                    </div>

                    <div className="space-y-3">
                        <div>
                            <label className="text-xs text-gray-700 block mb-1">出展者名</label>
                            <input type="text" value={selectedBooth.name}
                                onChange={(e) => onBoothsChange(
                                    booths.map(b => b.id === selectedBooth.id ? { ...b, name: e.target.value } : b),
                                    { coalesceKey: `booth-name-${selectedBooth.id}` })}
                                className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                        </div>

                        <div>
                            <label className="text-xs text-gray-700 block mb-1">座席番号</label>
                            <input type="text" value={selectedBooth.seatNumber || ''}
                                onChange={(e) => onBoothsChange(
                                    booths.map(b => b.id === selectedBooth.id ? { ...b, seatNumber: e.target.value || undefined } : b),
                                    { coalesceKey: `booth-seat-${selectedBooth.id}` })}
                                placeholder="例: A-01"
                                className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                        </div>

                        <div>
                            <label className="text-xs text-gray-700 block mb-1">カテゴリ</label>
                            <select value={selectedBooth.category}
                                onChange={(e) => updateBooth(selectedBooth.id, { category: e.target.value as VendorCategory })}
                                className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white">
                                {VALID_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                            </select>
                        </div>

                        <div className="border border-amber-200 bg-amber-50/50 rounded-lg p-2 space-y-2">
                            <p className="text-[11px] font-semibold text-amber-800">設営情報（スタッフ用図面・AI配置で使用）</p>
                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                                <label className="flex items-center gap-1.5 text-xs text-gray-800">
                                    <input type="checkbox" className="w-4 h-4" checked={!!selectedBooth.preferences.power}
                                        onChange={(e) => updateBooth(selectedBooth.id, { preferences: { ...selectedBooth.preferences, power: e.target.checked } })} />
                                    ⚡ 電源が必要
                                </label>
                                <label className="flex items-center gap-1.5 text-xs text-gray-800">
                                    <input type="checkbox" className="w-4 h-4" checked={selectedBooth.preferences.wall}
                                        onChange={(e) => updateBooth(selectedBooth.id, { preferences: { ...selectedBooth.preferences, wall: e.target.checked } })} />
                                    壁側希望
                                </label>
                                <label className="flex items-center gap-1.5 text-xs text-gray-800">
                                    <input type="checkbox" className="w-4 h-4" checked={!!selectedBooth.preferences.nearEntrance}
                                        onChange={(e) => updateBooth(selectedBooth.id, { preferences: { ...selectedBooth.preferences, nearEntrance: e.target.checked } })} />
                                    入口の近く
                                </label>
                            </div>
                            <div className="flex items-center gap-2">
                                <label className="text-xs text-gray-700 shrink-0">椅子</label>
                                <NumberField value={selectedBooth.chairs ?? 0} min={0} max={20} step={1}
                                    onCommit={(n) => updateBooth(selectedBooth.id, { chairs: Math.max(0, Math.min(20, Math.round(n))) })}
                                    aria-label="椅子の数"
                                    className="w-16 border rounded px-2 py-1.5 text-sm text-right text-gray-900 bg-white" />
                                <span className="text-[10px] text-gray-500">脚</span>
                            </div>
                            <div>
                                <label className="text-xs text-gray-700 block mb-1">オプション（読点区切り）</label>
                                <input type="text" value={(selectedBooth.options ?? []).join('、')}
                                    onChange={(e) => updateBooth(selectedBooth.id, {
                                        options: e.target.value.split(/[、,，]/).map(x => x.trim()).filter(Boolean),
                                    }, `booth-options-${selectedBooth.id}`)}
                                    placeholder="例: 延長コード、パーテーション"
                                    className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                            </div>
                            <div>
                                <label className="text-xs text-gray-700 block mb-1">スタッフメモ</label>
                                <input type="text" value={selectedBooth.note ?? ''}
                                    onChange={(e) => updateBooth(selectedBooth.id, { note: e.target.value || undefined }, `booth-note-${selectedBooth.id}`)}
                                    className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                            </div>
                        </div>

                        <div>
                            <label className="text-xs text-gray-700 block mb-1">出展者を入れ替え</label>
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
                                className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white"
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
                                <label className="text-xs text-gray-700 block mb-1">幅 (mm)</label>
                                <input type="number" step={10}
                                    value={getBoothSizeMm(selectedBooth, dims).width}
                                    onChange={(e) => updateBoothSize(selectedBooth.id, Number(e.target.value), getBoothSizeMm(selectedBooth, dims).depth)}
                                    className={`w-full border rounded px-2 py-2 text-sm text-gray-900 ${selectedBooth.sizeMm ? 'bg-white border-blue-300' : 'bg-gray-50'}`} />
                            </div>
                            <div>
                                <label className="text-xs text-gray-700 block mb-1">奥行 (mm)</label>
                                <input type="number" step={10}
                                    value={getBoothSizeMm(selectedBooth, dims).depth}
                                    onChange={(e) => updateBoothSize(selectedBooth.id, getBoothSizeMm(selectedBooth, dims).width, Number(e.target.value))}
                                    className={`w-full border rounded px-2 py-2 text-sm text-gray-900 ${selectedBooth.sizeMm ? 'bg-white border-blue-300' : 'bg-gray-50'}`} />
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <p className="text-[11px] font-semibold text-gray-500">このブースの色</p>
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
                            <label className="text-xs text-gray-700 shrink-0">文字サイズ</label>
                            <NumberField value={selectedBooth.fontSize ?? seatFontSize} min={4} max={200} step={1}
                                onCommit={(n) => updateSelectedBoothsFontSize(clampFontSize(n))}
                                aria-label="このブースの文字サイズ"
                                className={`w-16 border rounded px-2 py-1.5 text-sm text-right text-gray-900 ${selectedBooth.fontSize ? 'bg-white border-blue-300' : 'bg-gray-50'}`} />
                            <span className="text-[10px] text-gray-400">px</span>
                            {selectedBooth.fontSize !== undefined && (
                                <button onClick={() => resetBoothFontSize(selectedBooth.id)} title="全体の文字サイズに戻す"
                                    className="text-[10px] text-gray-400 active:text-gray-700 ml-auto whitespace-nowrap">全体に戻す ↩</button>
                            )}
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                            <button onClick={rotateSelectedBooths}
                                className="py-2.5 bg-blue-50 active:bg-blue-100 text-blue-700 rounded-lg text-sm font-medium">
                                ⟳ 90度回転
                            </button>
                            <button onClick={unplaceSelectedBooths}
                                className="py-2.5 bg-amber-50 active:bg-amber-100 text-amber-700 rounded-lg text-sm font-medium">
                                ⇩ 未配置に戻す
                            </button>
                            <button onClick={() => onBoothsChange(vacateSlot(booths, selectedBooth.id))}
                                title="席はそのまま残し、出展者だけを未配置に戻します"
                                className="py-2.5 bg-slate-50 active:bg-slate-100 text-slate-700 rounded-lg text-xs font-medium">
                                ◻ 空席にする
                            </button>
                            {selectedBooth.sizeMm && (
                                <button
                                    onClick={() => onBoothsChange(booths.map(b =>
                                        b.id === selectedBooth.id ? { ...b, sizeMm: undefined } : b))}
                                    className="py-2.5 bg-gray-50 active:bg-gray-100 text-gray-600 rounded-lg text-xs font-medium">
                                    基本サイズに戻す
                                </button>
                            )}
                            <button onClick={deleteSelectedBooths}
                                className="py-2.5 bg-red-50 active:bg-red-100 text-red-700 rounded-lg text-sm font-medium">
                                🗑 削除
                            </button>
                        </div>

                        <p className="text-[11px] text-gray-500">
                            基本サイズ: 1.0卓 = {dims.baseTableWidthMm}×{dims.baseTableDepthMm}mm / 1マス {dims.gridUnitMm}mm
                        </p>
                    </div>
                </div>
            )}

            {/* ── 複数選択パネル ────────────────────────────────────────── */}
            {selectedBoothIds.size > 1 && mode === 'booth' && (
                <div className={panelClass}>
                    <div className="flex justify-between items-center mb-3">
                        <span className="font-bold text-amber-700">{selectedBoothIds.size}件を選択中</span>
                        <button onClick={() => { setSelectedBoothIds(new Set()); setSelectedBoothId(null); }}
                            className="w-8 h-8 text-gray-400 active:text-gray-700">✕</button>
                    </div>
                    <div className="flex flex-col gap-2">
                        {/* 整列 */}
                        <div className="border border-gray-200 rounded-lg p-2">
                            <p className="text-[11px] font-semibold text-gray-500 mb-1.5">整列</p>
                            <div className="grid grid-cols-6 gap-1">
                                {([
                                    { kind: 'left'    as AlignKind, label: '⇤', title: '左揃え' },
                                    { kind: 'hcenter' as AlignKind, label: '⇹', title: '左右中央' },
                                    { kind: 'right'   as AlignKind, label: '⇥', title: '右揃え' },
                                    { kind: 'top'     as AlignKind, label: '⤒', title: '上揃え' },
                                    { kind: 'vcenter' as AlignKind, label: '⇳', title: '上下中央' },
                                    { kind: 'bottom'  as AlignKind, label: '⤓', title: '下揃え' },
                                ]).map(({ kind, label, title }) => (
                                    <button key={kind} onClick={() => doAlign(kind)} title={title}
                                        className="h-9 rounded bg-gray-50 active:bg-gray-200 text-gray-700 text-sm">
                                        {label}
                                    </button>
                                ))}
                            </div>

                            <p className="text-[11px] font-semibold text-gray-500 mt-2 mb-1.5">
                                等間隔に分布 <span className="font-normal text-gray-400">(3件以上)</span>
                            </p>
                            <div className="grid grid-cols-2 gap-1">
                                <button onClick={() => doDistribute('h')} disabled={selectedBoothIds.size < 3}
                                    className="h-9 rounded bg-gray-50 active:bg-gray-200 disabled:opacity-40 text-gray-700 text-xs">
                                    横に均等
                                </button>
                                <button onClick={() => doDistribute('v')} disabled={selectedBoothIds.size < 3}
                                    className="h-9 rounded bg-gray-50 active:bg-gray-200 disabled:opacity-40 text-gray-700 text-xs">
                                    縦に均等
                                </button>
                            </div>

                            <p className="text-[11px] font-semibold text-gray-500 mt-2 mb-1.5">
                                隙間を指定して並べ直す
                            </p>
                            <div className="flex items-center gap-1.5 mb-1.5">
                                <input type="number" min={0} max={20} value={lineGap}
                                    onChange={(e) => setLineGap(Math.max(0, Number(e.target.value)))}
                                    className="w-14 border rounded px-1 py-1.5 text-xs text-gray-900 text-right" />
                                <span className="text-[11px] text-gray-500 whitespace-nowrap">
                                    マス = {lineGap * dims.gridUnitMm}mm
                                </span>
                            </div>
                            <div className="grid grid-cols-2 gap-1">
                                <button onClick={() => doArrange('h')}
                                    className="h-9 rounded bg-blue-50 active:bg-blue-100 text-blue-700 text-xs font-medium">
                                    横に並べる
                                </button>
                                <button onClick={() => doArrange('v')}
                                    className="h-9 rounded bg-blue-50 active:bg-blue-100 text-blue-700 text-xs font-medium">
                                    縦に並べる
                                </button>
                            </div>
                        </div>

                        <button onClick={rotateSelectedBooths}
                            className="w-full py-2.5 bg-blue-50 active:bg-blue-100 text-blue-700 rounded-lg text-sm font-medium">
                            ⟳ まとめて90度回転
                        </button>
                        <div className="border border-gray-200 rounded-lg p-2 space-y-1.5">
                            <p className="text-[11px] font-semibold text-gray-500">まとめて色を変える</p>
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
                                <label className="text-[11px] text-gray-600 shrink-0">文字サイズ</label>
                                <NumberField value={seatFontSize} min={4} max={200} step={1}
                                    onCommit={(n) => updateSelectedBoothsFontSize(clampFontSize(n))}
                                    aria-label="選択中ブースの文字サイズ"
                                    className="w-16 border border-gray-200 rounded px-2 py-1.5 text-sm text-right text-gray-900 bg-white" />
                                <span className="text-[10px] text-gray-400">px</span>
                            </div>
                        </div>
                        <button onClick={unplaceSelectedBooths}
                            className="w-full py-2.5 bg-amber-50 active:bg-amber-100 text-amber-700 rounded-lg text-sm font-medium">
                            ⇩ まとめて未配置に戻す
                        </button>
                        <button onClick={deleteSelectedBooths}
                            className="w-full py-2.5 bg-red-50 active:bg-red-100 text-red-700 rounded-lg text-sm font-medium">
                            🗑 まとめて削除
                        </button>
                    </div>
                    <p className="text-[11px] text-gray-400 mt-2 text-center">ドラッグで移動 / 矢印キーで微調整</p>
                </div>
            )}

            {/* ── 未配置トレイ ──────────────────────────────────────────── */}
            {mode === 'booth' && unplacedBooths.length > 0 && selectedBoothIds.size === 0 && (
                <div className="absolute z-30 inset-x-0 bottom-0 lg:inset-x-auto lg:top-16 lg:right-3 lg:bottom-auto lg:w-64">
                    <div className="bg-white/97 backdrop-blur shadow-2xl border-t lg:border lg:rounded-xl border-amber-200 rounded-t-2xl">
                        <button
                            onClick={() => setIsTrayOpen(o => !o)}
                            className="w-full flex items-center justify-between px-4 py-2.5 text-sm font-bold text-amber-800"
                        >
                            <span>未配置 {unplacedBooths.length}件</span>
                            <span className={`transition-transform ${isTrayOpen ? '' : 'rotate-180'}`}>▾</span>
                        </button>
                        {isTrayOpen && (
                            <div className="px-3 pb-3">
                                <p className="text-[11px] text-gray-500 mb-2">タップで画面中央に配置。まとめて並べるなら「自動配置」。</p>
                                <div className="flex flex-wrap gap-1.5 max-h-[28vh] lg:max-h-[45vh] overflow-y-auto">
                                    {unplacedBooths.map(b => (
                                        <button key={b.id}
                                            onClick={() => placeBoothFromTray(b.id)}
                                            className="px-2.5 py-2 rounded-lg border border-amber-200 bg-amber-50 active:bg-amber-100 text-xs text-gray-800 max-w-full truncate"
                                            title={b.name}
                                        >
                                            {b.seatNumber ? `${b.seatNumber} · ` : ''}{b.name}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* ── 選択中の障害物パネル（会場編集モード） ────────────────── */}
            {selectedObstacle && mode === 'venue' && activeTool === 'none' && !isBgEditing && (
                <div className={panelClass}>
                    <div className="flex justify-between items-center mb-2 border-b pb-2">
                        <h3 className="font-bold text-gray-900">
                            {selectedObstacle.type === 'wall' ? '壁' : selectedObstacle.type === 'column' ? '柱' : 'エリア'}のサイズ
                        </h3>
                        <button onClick={() => setSelectedObstacleId(null)}
                            className="w-8 h-8 shrink-0 text-gray-400 active:text-gray-700">✕</button>
                    </div>

                    <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-2">
                            <div>
                                <label className="text-xs text-gray-700 block mb-1">幅 (mm)</label>
                                <NumberField min={MIN_OBSTACLE_MM} step={10}
                                    value={getObstacleSizeMm(selectedObstacle).width}
                                    onCommit={(n) => updateObstacleSizeMm(
                                        selectedObstacle, n, getObstacleSizeMm(selectedObstacle).height)}
                                    className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                            </div>
                            <div>
                                <label className="text-xs text-gray-700 block mb-1">高さ (mm)</label>
                                <NumberField min={MIN_OBSTACLE_MM} step={10}
                                    value={getObstacleSizeMm(selectedObstacle).height}
                                    onCommit={(n) => updateObstacleSizeMm(
                                        selectedObstacle, getObstacleSizeMm(selectedObstacle).width, n)}
                                    className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                            </div>
                        </div>

                        <button
                            onClick={() => handleObstacleChange({
                                ...selectedObstacle,
                                width:  Math.max(1, Math.round(selectedObstacle.width)),
                                height: Math.max(1, Math.round(selectedObstacle.height)),
                            })}
                            className="w-full py-2.5 bg-gray-50 active:bg-gray-100 text-gray-600 rounded-lg text-xs font-medium">
                            マス目に合わせる
                        </button>

                        <button
                            onClick={() => {
                                onObstaclesChange(obstacles.filter(o => o.id !== selectedObstacle.id));
                                setSelectedObstacleId(null);
                            }}
                            className="w-full py-2.5 bg-red-50 active:bg-red-100 text-red-700 rounded-lg text-sm font-medium">
                            🗑 削除
                        </button>

                        <p className="text-[11px] text-gray-500">
                            {formatGrid(selectedObstacle.width)}×{formatGrid(selectedObstacle.height)}マス
                            （1マス {dims.gridUnitMm}mm）。ハンドルでのリサイズはマス目に丸められます。
                        </p>
                    </div>
                </div>
            )}

            {/* ── 選択中の入口パネル（会場編集モード） ─────────────────── */}
            {selectedEntrance && mode === 'venue' && activeTool === 'none' && !isBgEditing && (
                <div className={panelClass}>
                    <div className="flex justify-between items-center mb-2 border-b pb-2">
                        <h3 className="font-bold text-gray-900">入口の設定</h3>
                        <button onClick={() => setSelectedEntranceId(null)}
                            className="w-8 h-8 shrink-0 text-gray-400 active:text-gray-700">✕</button>
                    </div>

                    <div className="space-y-3">
                        <div>
                            <label className="text-xs text-gray-700 block mb-1">表示する文字</label>
                            <input type="text"
                                value={resolveEntranceLabel(selectedEntrance)}
                                placeholder="入口"
                                onChange={(e) => handleEntranceChange(
                                    { ...selectedEntrance, label: e.target.value },
                                    { coalesceKey: `entrance-label-${selectedEntrance.id}` })}
                                className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                            <div>
                                <label className="text-xs text-gray-700 block mb-1">幅 (mm)</label>
                                <NumberField min={MIN_ENTRANCE_MM} step={10}
                                    value={getEntranceSizeMm(selectedEntrance).width}
                                    onCommit={(n) => updateEntranceSizeMm(
                                        selectedEntrance, n, getEntranceSizeMm(selectedEntrance).height)}
                                    className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                            </div>
                            <div>
                                <label className="text-xs text-gray-700 block mb-1">高さ (mm)</label>
                                <NumberField min={MIN_ENTRANCE_MM} step={10}
                                    value={getEntranceSizeMm(selectedEntrance).height}
                                    onCommit={(n) => updateEntranceSizeMm(
                                        selectedEntrance, getEntranceSizeMm(selectedEntrance).width, n)}
                                    className="w-full border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                            </div>
                        </div>

                        <div>
                            <label className="text-xs text-gray-700 block mb-1">
                                文字サイズ (px)
                                <span className="text-[10px] text-gray-400 ml-1">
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
                                    className="w-20 border rounded px-2 py-2 text-sm text-gray-900 bg-white" />
                                {selectedEntrance.fontSize !== undefined && (
                                    <button
                                        onClick={() => {
                                            const next = { ...selectedEntrance };
                                            delete next.fontSize;
                                            handleEntranceChange(next);
                                        }}
                                        title="枠の大きさに合わせる（自動）"
                                        className="text-[11px] text-gray-500 active:text-gray-800 px-1">↩ 自動</button>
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
                                className="flex-1 py-2.5 bg-teal-50 active:bg-teal-100 text-teal-700 rounded-lg text-xs font-medium">
                                ↻ 90°回転（{selectedEntrance.rotation ?? 0}°）
                            </button>
                            <label className="flex items-center gap-1.5 text-[11px] text-gray-700 shrink-0">
                                <input type="checkbox" checked={selectedEntrance.showArrow !== false}
                                    onChange={(e) => handleEntranceChange(
                                        { ...selectedEntrance, showArrow: e.target.checked })}
                                    className="w-4 h-4" />
                                矢印
                            </label>
                        </div>

                        <button
                            onClick={() => handleEntranceChange({
                                ...selectedEntrance,
                                width:  Math.max(1, Math.round(selectedEntrance.width)),
                                height: Math.max(1, Math.round(selectedEntrance.height)),
                            })}
                            className="w-full py-2.5 bg-gray-50 active:bg-gray-100 text-gray-600 rounded-lg text-xs font-medium">
                            マス目に合わせる
                        </button>

                        <button
                            onClick={() => {
                                onEntrancesChange(entrances.filter(en => en.id !== selectedEntrance.id));
                                setSelectedEntranceId(null);
                            }}
                            className="w-full py-2.5 bg-red-50 active:bg-red-100 text-red-700 rounded-lg text-sm font-medium">
                            🗑 削除
                        </button>

                        <p className="text-[11px] text-gray-500">
                            {formatGrid(selectedEntrance.width)}×{formatGrid(selectedEntrance.height)}マス
                            （1マス {dims.gridUnitMm}mm）。矢印は会場へ入る向きを表します。
                        </p>
                    </div>
                </div>
            )}

            {/* ── 会場図面の読み取りダイアログ ───────────────────────────── */}
            {importDialog && bgImage && (
                <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 sm:p-4">
                    <div className="bg-white w-full sm:max-w-md rounded-t-2xl sm:rounded-xl shadow-2xl p-4 space-y-3">
                        <div className="flex items-start gap-2">
                            <div className="flex-1">
                                <h3 className="text-base font-bold text-gray-800">✨ 会場図面をAIで読み取る</h3>
                                <p className="text-xs text-gray-500 mt-0.5">図面に書かれた寸法から縮尺と会場の広さを合わせ、壁や柱を会場に置きます。</p>
                            </div>
                            <button onClick={() => setImportDialog(false)} className="w-9 h-9 shrink-0 text-gray-400" aria-label="閉じる">✕</button>
                        </div>
                        <label className="block">
                            <span className="text-xs font-semibold text-gray-700">AIへの補足（任意）</span>
                            <textarea value={importNote} onChange={e => setImportNote(e.target.value)} rows={3}
                                placeholder="例: 寸法の単位はcm。横幅は18m。右上の倉庫と舞台は使わないので配置しない。下側が入口"
                                className="mt-1 w-full border border-gray-300 rounded px-3 py-2 text-sm text-gray-900" />
                        </label>
                        <div className="space-y-1.5">
                            <label className="flex items-center gap-2 text-sm text-gray-800">
                                <input type="checkbox" checked={importScale} onChange={e => setImportScale(e.target.checked)} className="w-4 h-4" />
                                寸法を読んで縮尺と会場の広さを合わせる
                            </label>
                            <label className="flex items-center gap-2 text-sm text-gray-800">
                                <input type="checkbox" checked={importObstacles} onChange={e => setImportObstacles(e.target.checked)} className="w-4 h-4" />
                                壁・柱・使わない場所を読み取って置く
                            </label>
                        </div>
                        <div className="flex gap-2">
                            <button onClick={runVenueImport} disabled={!importScale && !importObstacles}
                                className="flex-1 h-11 rounded-lg bg-blue-600 text-white text-sm font-bold disabled:opacity-50">
                                読み取る
                            </button>
                            <button onClick={() => setImportDialog(false)}
                                className="h-11 px-4 rounded-lg border border-gray-300 text-sm text-gray-600">
                                あとで
                            </button>
                        </div>
                        <p className="text-[10px] text-gray-400">あとから、下絵のツールバーの「AIで読取」か右下のボタンでも読み取れます。</p>
                    </div>
                </div>
            )}

            {/* ── AI解析パネル（会場編集モード） ────────────────────────── */}
            {mode === 'venue' && bgImage && (
                <div className="absolute bottom-3 right-2 z-20 bg-white rounded-xl shadow-lg border border-blue-100 overflow-hidden w-40">
                    <div className="flex border-b border-gray-100">
                        {(['gemini', 'groq'] as const).map(p => (
                            <button key={p} onClick={() => setAiProvider(p)}
                                className={`flex-1 px-2 py-1.5 text-[11px] font-semibold transition ${aiProvider === p ? (p === 'groq' ? 'bg-orange-50 text-orange-700' : 'bg-blue-50 text-blue-700') : 'text-gray-400'}`}>
                                {p === 'groq' ? 'Groq' : 'Gemini'}
                            </button>
                        ))}
                    </div>
                    <button
                        className="px-3 py-2.5 w-full text-left active:bg-blue-50 disabled:opacity-50"
                        disabled={isReadingDims}
                        onClick={() => setImportDialog(true)}
                    >
                        <span className="font-bold text-sm text-blue-600">{isReadingDims ? '読み取り中…' : '✨ 図面をAIで読取'}</span>
                        <span className="block text-[10px] text-gray-400">寸法・柱・壁。言葉で補足も可</span>
                    </button>
                </div>
            )}

            {/* ── 左下: エクスポート ────────────────────────────────────── */}
            <div className="absolute bottom-3 left-2 z-20 flex gap-2 items-center">
                <div className="bg-white shadow-lg rounded-xl p-1 flex border border-gray-200" role="group" aria-label="図面の種類">
                    {([
                        { v: 'customer' as DrawingMode, label: '案内図', on: 'bg-sky-600 text-white' },
                        { v: 'staff' as DrawingMode, label: 'スタッフ用', on: 'bg-amber-600 text-white' },
                    ]).map(o => (
                        <button key={o.v} onClick={() => onDrawingModeChange(o.v)}
                            title={o.v === 'customer' ? '来場者向け：椅子込みの長方形にブース番号＋一覧表' : '設営用：実寸・椅子・電源・オプション'}
                            className={`px-2.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap ${drawingMode === o.v ? o.on : 'text-gray-600 active:bg-gray-100'}`}>
                            {o.label}
                        </button>
                    ))}
                </div>
                <button onClick={() => { clearSelection(); setPendingExport('png'); }}
                    disabled={pendingExport !== null}
                    className="px-3 py-2.5 bg-emerald-600 active:bg-emerald-700 disabled:opacity-60 text-white rounded-xl shadow-lg text-xs font-semibold"
                    title="表示中の図面を高画質 PNG で保存">PNG<span className="hidden sm:inline">保存</span></button>
                <button onClick={() => { clearSelection(); setPendingExport('svg'); }}
                    disabled={pendingExport !== null}
                    className="px-3 py-2.5 bg-indigo-600 active:bg-indigo-700 disabled:opacity-60 text-white rounded-xl shadow-lg text-xs font-semibold"
                    title="表示中の図面をベクター (SVG) で保存">SVG<span className="hidden sm:inline">保存</span></button>
            </div>

            {/* ── 操作ヒント ────────────────────────────────────────────── */}
            {(mode === 'venue' || isSpacePanning || activeTool === 'text') && (
                <div className="absolute bottom-16 left-1/2 -translate-x-1/2 bg-black/70 text-white px-3 py-1.5 rounded-full text-xs pointer-events-none z-20 whitespace-nowrap">
                    {isSpacePanning ? 'ドラッグで画面移動'
                        : isCalibrating ? (calibrationPoints.length === 0 ? '始点をクリック' : '終点をクリック')
                        : isBgEditing ? '下絵を調整中：グリッドに合わせてください'
                        : activeTool === 'text' ? 'キャンバスをタップしてテキストを追加'
                        : activeTool === 'entrance' ? 'ドラッグした範囲が入口になります'
                        : activeTool === 'outlet' ? 'タップした位置にコンセントを置きます'
                        : activeTool !== 'none' ? 'ドラッグでなぞると連続配置'
                        : '移動モード'}
                </div>
            )}

            {/* ── Canvas ────────────────────────────────────────────────── */}
            <div className="flex-grow overflow-hidden" style={{ cursor }}>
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
                    style={{ background: '#e8ecf1' }}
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
                                fill="rgba(59, 130, 246, 0.08)"
                                stroke="#3b82f6" strokeWidth={1.5} dash={[6, 4]} listening={false}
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
                            anchorSize={16}
                            anchorCornerRadius={5}
                            borderStroke="#f59e0b"
                            borderStrokeWidth={2}
                            anchorStroke="#d97706"
                            anchorFill="#fef3c7"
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
        </div>
    );
}
