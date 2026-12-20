'use client';

import React from 'react';
import { Group, Rect, Text } from 'react-konva';
import {
    Booth, VendorCategory, DimensionSettings, CategoryColorMap, CategoryColors,
    DrawingMode, DrawingSettings, DEFAULT_DRAWING,
} from '@/types/layout';
import { getBoothSizeMm, getBoothRectOffset } from '@/utils/boothGeometry';
import { getDisplayRect, getChairMarks, staffDetail } from '@/utils/drawing';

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
}

export const DEFAULT_CATEGORY_COLORS: Record<VendorCategory, CategoryColors> = {
    '占い・スピリチュアル': { stroke: '#7c3aed', fill: '#ede9fe' },
    '物販':                 { stroke: '#0284c7', fill: '#e0f2fe' },
    'ボディケア・美容':     { stroke: '#db2777', fill: '#fce7f3' },
    '飲食':                 { stroke: '#ea580c', fill: '#fff7ed' },
    'ワークショップ':       { stroke: '#16a34a', fill: '#dcfce7' },
    'その他':               { stroke: '#6b7280', fill: '#f3f4f6' },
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
}: BoothUnitProps) {
    const mmToPx = (mm: number) => (mm / dimensions.gridUnitMm) * gridPixelSize;

    const { width: widthMm, depth: depthMm } = getBoothSizeMm(data, dimensions);
    const widthPx  = mmToPx(widthMm);
    const heightPx = mmToPx(depthMm);

    const colors = data.isEmptySlot
        ? { stroke: '#94a3b8', fill: '#f8fafc', text: '#64748b' }
        : resolveBoothColors(data, categoryColors);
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
    const chairMarks = drawingMode === 'staff'
        ? getChairMarks({ x: tableOffset.x, y: tableOffset.y, w: widthPx, h: heightPx }, data.chairs ?? 0, mmToPx(CHAIR_MARK_MM))
        : [];

    // 文字は常に水平に読めるよう、グループの回転を打ち消す
    const swapped = rot === 90 || rot === 270;
    const textAreaHeight = swapped ? widthPx : shownH;
    const textAreaWidthFixed = Math.max(8, (swapped ? shownH : widthPx) - 8);

    const strokeColor = isSelected ? '#f59e0b' : isColliding ? '#dc2626' : colors.stroke;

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
            {chairMarks.map((c, i) => (
                <Rect key={i} x={c.x} y={c.y} width={c.size} height={c.size}
                    cornerRadius={c.size / 3} fill="#ffffff" stroke={colors.stroke}
                    strokeWidth={1.5} listening={false} />
            ))}
            <Rect
                x={rectOffset.x}
                y={rectOffset.y}
                width={widthPx}
                height={shownH}
                fill={colors.fill}
                stroke={strokeColor}
                strokeWidth={isSelected || isColliding ? 3 : 2}
                dash={isColliding && !isSelected ? [6, 3] : data.isEmptySlot ? [5, 4] : undefined}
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
        </Group>
    );
}
