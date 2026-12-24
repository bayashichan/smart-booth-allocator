'use client';

import React from 'react';
import { Group, Rect, Text, Line } from 'react-konva';
import {
    Booth, VendorCategory, DimensionSettings, CategoryColorMap, CategoryColors,
    DrawingMode, DrawingSettings, DEFAULT_DRAWING,
} from '@/types/layout';
import { getBoothSizeMm, getBoothRectOffset } from '@/utils/boothGeometry';
import { getDisplayRect, staffDetail } from '@/utils/drawing';

/** スタッフ用図面に描く椅子1脚の大きさ (mm) */
export const CHAIR_MARK_MM = 420;

interface BoothUnitProps {
    data: Booth;
    gridPixelSize: number;
    dimensions: DimensionSettings;
    fontSize?: number;
    isSelected?: boolean;
    isColliding?: boolean;
    categoryColors?: CategoryColorMap;
    onDragStart?: (e: any) => void;
    onDragMove?:  (e: any) => void;
    onDragEnd?:      (e: any) => void;
    onClick?:        (e: any) => void;
    onTransformEnd?: (e: any) => void;
    draggable?: boolean;
    drawingMode?: DrawingMode;
    drawing?: DrawingSettings;
    /** 案内図で描く長方形（会場座標・グリッド単位）。重ならないよう事前に計算したもの */
    guideRect?: { x: number; y: number; w: number; h: number };
}

export const DEFAULT_CATEGORY_COLORS: Record<VendorCategory, CategoryColors> = {
    '占い・スピリチュアル': { stroke: '#7c3aed', fill: '#ddd6fe' },
    '物販':                 { stroke: '#0284c7', fill: '#bae6fd' },
    'ボディケア・美容':     { stroke: '#db2777', fill: '#fbcfe8' },
    '飲食':                 { stroke: '#ea580c', fill: '#fed7aa' },
    'ワークショップ':       { stroke: '#16a34a', fill: '#bbf7d0' },
    'その他':               { stroke: '#6b7280', fill: '#e5e7eb' },
};

/** カテゴリの表示色を解決する（凡例・SVG エクスポートからも使う） */
export const resolveCategoryColors = (
    category: string,
    categoryColors: CategoryColorMap = {},
): CategoryColors =>
    categoryColors[category] ??
    DEFAULT_CATEGORY_COLORS[category as VendorCategory] ??
    DEFAULT_CATEGORY_COLORS['その他'];

/** ブースの表示色を解決する（SVG エクスポートからも使う） */
export const resolveBoothColors = (
    booth: Booth,
    categoryColors: CategoryColorMap = {},
) => {
    const base = resolveCategoryColors(booth.category, categoryColors);
    return {
        stroke: booth.strokeColor ?? booth.color ?? base.stroke,
        fill:   booth.fillColor   ?? (booth.color ? booth.color + '22' : base.fill),
        // カテゴリに文字色の指定があればそれを使い、無ければ枠線色に合わせる
        text:   booth.textColor   ?? base.text ?? booth.strokeColor ?? booth.color ?? base.stroke,
    };
};

/** 空席の表示色 */
export const EMPTY_SLOT_COLORS = { stroke: '#94a3b8', fill: '#ffffff', text: '#64748b' };

/**
 * 図面に描く色。線を1色にそろえる設定なら、カテゴリは塗りつぶし色だけで分ける。
 * （ブースごとに個別に線の色を指定していればそちらを優先）
 */
export const resolveDisplayColors = (
    booth: Booth,
    categoryColors: CategoryColorMap = {},
    drawing: DrawingSettings = DEFAULT_DRAWING,
) => {
    if (booth.isEmptySlot) return drawing.uniformStroke ? { ...EMPTY_SLOT_COLORS, stroke: drawing.strokeColor } : EMPTY_SLOT_COLORS;
    const c = resolveBoothColors(booth, categoryColors);
    if (!drawing.uniformStroke) return c;
    return {
        stroke: booth.strokeColor ?? drawing.strokeColor,
        fill: c.fill,
        text: booth.textColor ?? categoryColors[booth.category]?.text ?? drawing.strokeColor,
    };
};

/**
 * 選択中の印。会場の床で位置を示す「バミリ」のように、四隅へ緑のテープを貼る。
 * 線の太さは拡大率に関わらず一定にする。
 */
function CornerMarks({ x, y, w, h }: { x: number; y: number; w: number; h: number }) {
    const gap = 5;
    const len = Math.max(8, Math.min(w, h) * 0.32);
    const l = x - gap, t = y - gap, r = x + w + gap, b = y + h + gap;
    return (
        <>
            {[
                [l, t + len, l, t, l + len, t],
                [r - len, t, r, t, r, t + len],
                [r, b - len, r, b, r - len, b],
                [l + len, b, l, b, l, b - len],
            ].map((points, i) => (
                <Line key={i} points={points} stroke="#009a64" strokeWidth={3} strokeScaleEnabled={false}
                    listening={false} perfectDrawEnabled={false} />
            ))}
        </>
    );
}

export default function BoothUnit({
    data,
    gridPixelSize,
    dimensions,
    fontSize = 14,
    isSelected = false,
    isColliding = false,
    categoryColors = {},
    onDragStart,
    onDragMove,
    onDragEnd,
    onClick,
    onTransformEnd,
    draggable = true,
    drawingMode = 'staff',
    drawing = DEFAULT_DRAWING,
    guideRect,
}: BoothUnitProps) {
    const mmToPx = (mm: number) => (mm / dimensions.gridUnitMm) * gridPixelSize;

    const { width: widthMm, depth: depthMm } = getBoothSizeMm(data, dimensions);
    const widthPx  = mmToPx(widthMm);
    const heightPx = mmToPx(depthMm);

    const colors = resolveDisplayColors(data, categoryColors, drawing);
    const label = data.seatNumber ? data.seatNumber : data.name;
    const detail = staffDetail(data);
    const displayText = data.isEmptySlot
        ? `${data.seatNumber ?? ''}\n空き${drawingMode === 'staff' && data.boothType ? `\n${data.boothType}` : ''}`.trim()
        : drawingMode === 'customer'
        ? (drawing.guideNumberOnly || !data.seatNumber ? label : `${data.seatNumber}\n${data.name}`)
        : [data.seatNumber ? `${data.seatNumber} ${data.name}` : data.name, detail].filter(Boolean).join('\n');
    // ブース個別の指定があればそちらを優先する
    const textSize = data.fontSize ?? fontSize;

    const rot = data.rotation ?? 0;
    // 回転しても左上がグリッド座標と一致するよう矩形をオフセット
    const tableOffset = getBoothRectOffset(rot, widthPx, heightPx);
    // 案内図では椅子スペースを含めた長方形（位置はテーブルのまま）
    const shown = getDisplayRect(
        { x: tableOffset.x, y: tableOffset.y, w: widthPx, h: heightPx },
        drawingMode, drawing, mmToPx(drawing.chairDepthMm),
    );
    const rectOffset = { x: shown.x, y: shown.y };
    const shownH = shown.h;
    // 隣のテーブルと線が重ならないよう、少し内側に描く
    const inset = drawingMode === 'staff' ? Math.min(2, widthPx / 8, heightPx / 8) : 0;

    // 文字は常に水平に読めるよう、グループの回転を打ち消す
    const swapped = rot === 90 || rot === 270;
    const textAreaHeight = swapped ? widthPx : shownH;
    const textAreaWidthFixed = Math.max(8, (swapped ? shownH : widthPx) - 8);

    const strokeColor = isColliding ? '#dc2626' : colors.stroke;

    // 案内図: 回転させず、重ならないよう計算済みの長方形に番号を書く
    if (drawingMode === 'customer' && guideRect) {
        const gx = (guideRect.x - data.x) * gridPixelSize;
        const gy = (guideRect.y - data.y) * gridPixelSize;
        const gw = guideRect.w * gridPixelSize;
        const gh = guideRect.h * gridPixelSize;
        return (
            <Group
                id={`booth-group-${data.id}`}
                x={data.x * gridPixelSize}
                y={data.y * gridPixelSize}
                draggable={draggable}
                onDragStart={onDragStart}
                onDragMove={onDragMove}
                onDragEnd={onDragEnd}
                onClick={onClick}
                onTap={onClick}
            >
                <Rect x={gx} y={gy} width={gw} height={gh}
                    fill={colors.fill} stroke={strokeColor}
                    strokeWidth={isColliding ? 3 : 2}
                    dash={isColliding ? [6, 3] : data.isEmptySlot ? [5, 4] : undefined}
                    cornerRadius={2} />
                <Text x={gx + 4} y={gy} width={Math.max(8, gw - 8)} height={gh}
                    text={displayText} fontSize={textSize} fontStyle="bold"
                    align="center" verticalAlign="middle" fill={colors.text}
                    wrap="word" ellipsis listening={false} />
                {isSelected && <CornerMarks x={gx} y={gy} w={gw} h={gh} />}
            </Group>
        );
    }

    return (
        <Group
            id={`booth-group-${data.id}`}   // レイヤー検索用ID
            x={data.x * gridPixelSize}
            y={data.y * gridPixelSize}
            rotation={rot}
            draggable={draggable}
            onDragStart={onDragStart}
            onDragMove={onDragMove}
            onDragEnd={onDragEnd}
            onClick={onClick}
            onTap={onClick}
            onTransformEnd={onTransformEnd}
        >
            <Rect
                x={rectOffset.x + inset}
                y={rectOffset.y + inset}
                width={widthPx - inset * 2}
                height={shownH - inset * 2}
                fill={colors.fill}
                stroke={strokeColor}
                strokeWidth={isColliding ? 3 : 2}
                dash={isColliding ? [6, 3] : data.isEmptySlot ? [5, 4] : undefined}
                cornerRadius={2}
            />
            <Text
                x={rectOffset.x + widthPx / 2}
                y={rectOffset.y + shownH / 2}
                offsetX={textAreaWidthFixed / 2}
                offsetY={textAreaHeight / 2}
                rotation={-rot}
                width={textAreaWidthFixed}
                height={textAreaHeight}
                text={displayText}
                fontSize={drawingMode === 'staff' && detail ? Math.max(6, textSize * 0.8) : textSize}
                fontStyle="bold"
                ellipsis
                align="center"
                verticalAlign="middle"
                fill={colors.text}
                wrap="word"
                listening={false}
            />
            {isSelected && <CornerMarks x={rectOffset.x} y={rectOffset.y} w={widthPx} h={shownH} />}
        </Group>
    );
}
