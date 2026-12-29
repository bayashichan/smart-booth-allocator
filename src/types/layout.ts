export type VendorCategory = '占い・スピリチュアル' | '物販' | 'ボディケア・美容' | '飲食' | 'ワークショップ' | 'その他';

export type BoothSize = 0.5 | 1.0 | 1.5 | 2.0 | 3.0;

export interface Booth {
  id: string;
  name: string; // 出展者名
  seatNumber?: string; // 座席番号
  size: BoothSize; // 基本卓に対する倍率 (0.5, 1.0, 1.5, 2.0, 3.0)
  category: VendorCategory;
  preferences: {
    wall: boolean; // 壁側希望
    nearEntrance?: boolean;
    power?: boolean; // 電源（コンセント）が必要
  };
  boothType?: string;    // 席タイプ（シートの表記。例: ボディケアブース大・オープンブース）
  isEmptySlot?: boolean; // テンプレートで作った「まだ誰も入っていない席」
  slotZone?: 'wall' | 'island'; // テンプレートで作った席の場所（壁沿い / 島）
  slotType?: string;     // 席そのものの席タイプ。違うタイプの人が座っても、空席に戻したとき元に戻せるように持つ
  chairs?: number;       // 必要な椅子の数
  options?: string[];    // 申込オプション（延長コード・パーテーションなど）
  note?: string;         // スタッフ向けメモ
  menu?: string;         // 出展メニュー（スプレッドシートの列から読んだとき。申込データから取り込んだ人は applicant.menuName）
  genres?: string[];     // 人が決めたメニューの系統。未指定なら、メニューの文章から自動で分ける
  fixed?: boolean;       // この席から動かさない（自動の席替えの対象にしない）
  /** 「申込データ」のどの申込か。管理画面から取り込んだ出展者だけが持つ */
  applicantKey?: string;
  /** 最後に取り込んだときの申込内容。シート側だけが変わった項目を見分けるのに使う */
  applicant?: ApplicantSnapshot;
  sizeMm?: { width: number; depth: number }; // 任意のサイズ (mm)
  color?: string;        // 後方互換用（旧データ）
  strokeColor?: string;  // 枠線色
  fillColor?: string;    // 塗りつぶし色
  textColor?: string;    // 文字色
  fontSize?: number;     // このブースだけの文字サイズ (px)。未指定なら全体設定
  // 配置情報
  x: number; // グリッド座標 X
  y: number; // グリッド座標 Y
  rotation: 0 | 90 | 180 | 270; // 向き
  isPlaced: boolean; // 配置済みフラグ
}

/** 「申込データ」の1行のうち、座席配置に使う項目 */
export interface ApplicantSnapshot {
  exhibitorName: string;
  category: string;
  boothName: string;     // 申し込んだブース（例: 内側半テーブル（標準1名））
  power: boolean;
  extraChairs: number;   // 椅子の追加数
  extraStaff: number;    // 参加人数の追加
  equipment: string;     // ボディーブースの持ち込み物品
  staffNote: string;     // スタッフメモ
  menuName?: string;     // 出展メニュー
}

/**
 * 席の希望の種類。
 *   adjacent = 隣どうし / near = 近く / apart = 離す（相手が要る）
 *   end = 列の端 / corner = 会場の隅 / entrance = 入口の近く（本人だけの希望）
 */
export type WishKind = 'adjacent' | 'near' | 'apart' | 'end' | 'corner' | 'entrance';

/** 出展者を指す。席を替わっても、申込データを取り込み直しても同じ人を指せるようにする */
export interface PersonRef {
  key?: string; // 申込のキー。申込データから取り込んだ人だけが持つ
  name: string;
}

export interface SeatWish {
  id: string;
  kind: WishKind;
  a: PersonRef;
  b?: PersonRef;
  note?: string;
}

/** 席の希望と、似たメニューの離し方。運営だけが見るもので、共有URLや図面には出さない */
export interface SeatingWishes {
  list: SeatWish[];
  /** 備考を読んで「席の対応は要らない」と決めた出展者 */
  settled: PersonRef[];
  /** 席を離さなくてよい系統 */
  looseGenres: string[];
  /** 似たメニューの人どうしを、どれだけ離すか (mm) */
  separateMm: number;
}

export const DEFAULT_WISHES: SeatingWishes = { list: [], settled: [], looseGenres: [], separateMm: 4000 };

export interface GridConfig {
  unitSizeMm: number; // 450mm
  cols: number; // 横のグリッド数
  rows: number; // 縦のグリッド数
  scale: number; // 表示倍率 (1グリッドあたりのピクセル数)
}

export interface Venue {
  widthMm: number; // 会場幅 (mm)
  depthMm: number; // 会場奥行き (mm)
  obstacles: Obstacle[]; // 柱や壁など
  entrances: Entrance[];
}

export interface Obstacle {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  type: 'column' | 'wall' | 'void';
  color?: string;       // 実線の色（任意）
  strokeWidth?: number; // 線の太さ（px、任意）
}

export interface Entrance {
  id: string;
  x: number;      // グリッド座標 X（左上基準）
  y: number;      // グリッド座標 Y
  width: number;  // グリッド単位（端数可）
  height: number;
  /** 進入方向。0 = 下向き（上側の壁から会場へ入る） */
  rotation?: number;
  label?: string;       // 図面に書く文字。未指定なら「入口」
  color?: string;       // 枠線・矢印の色
  strokeWidth?: number; // 線の太さ (px)
  fontSize?: number;    // 文字サイズ (px)。未指定なら枠の大きさから自動
  /** 進入方向の矢印を描くか。未指定なら描く */
  showArrow?: boolean;
}

/** コンセント（電源）の位置。ブースの配置を妨げない目印。 */
export interface Outlet {
  id: string;
  x: number; // グリッド座標（中心）
  y: number;
  label?: string;
}

/**
 * 図面の種類。
 * customer = お客様向け（どこに誰のブースがあるか）
 * staff    = スタッフ設営用（電源・椅子・オプションも描く）
 */
export type DrawingMode = 'customer' | 'staff';

export interface LayoutState {
  venue: Venue;
  grid: GridConfig;
  booths: Booth[];
}

export interface TextLabel {
  id: string;
  text: string;
  x: number;      // ピクセル座標（グリッド非依存）
  y: number;
  fontSize: number;
  color: string;
  fontStyle?: string; // 'bold' | 'italic' | ''
  rotation?: number;
}

// 会場サイズ（グリッド数）
export interface VenueSize {
  cols: number;
  rows: number;
}

// 寸法設定（アプリ全体で共有する唯一の基準値）
export interface DimensionSettings {
  gridUnitMm: number;       // 1マスの実寸 (mm)
  baseTableWidthMm: number; // 1.0卓の幅 (mm)
  baseTableDepthMm: number; // 1.0卓の奥行 (mm)
}

export const DEFAULT_DIMENSIONS: DimensionSettings = {
  gridUnitMm: 450,
  baseTableWidthMm: 1800,
  baseTableDepthMm: 900,
};

export type CategoryColors = {
  stroke: string;
  fill: string;
  /** 未指定なら枠線色を文字色に使う */
  text?: string;
};

export type CategoryColorMap = Record<string, CategoryColors>;

/** 図面の背景色（会場の地色。エクスポートの下地にも使う） */
export const DEFAULT_BACKGROUND_COLOR = '#ffffff';

/** ブースに書く文字の既定サイズ (px) */
export const DEFAULT_BOOTH_FONT_SIZE = 14;

/** 図面に置くカテゴリカラーの凡例 */
export interface LegendConfig {
  visible: boolean;
  x: number;        // ピクセル座標（テキストラベルと同じ座標系）
  y: number;
  fontSize: number;
  /** 枠ごと拡大・縮小する倍率 */
  scale: number;
  title: string;    // 空文字なら見出しを描かない
  /** 「その他」を凡例に載せるか */
  showOther: boolean;
}

export const DEFAULT_LEGEND: LegendConfig = {
  visible: false,
  x: 0,
  y: 0,
  fontSize: 16,
  scale: 1,
  title: 'カテゴリ',
  showOther: false,
};

// 保存ファイル形式
export interface SaveFile {
  version: number;
  savedAt: string;
  booths: Booth[];
  obstacles: Obstacle[];
  textLabels: TextLabel[];
  // v2 以降。古いデータには存在しないため任意。
  venue?: VenueSize;
  dimensions?: DimensionSettings;
  categoryColors?: CategoryColorMap;
  // v3 以降。背景色と凡例。
  backgroundColor?: string;
  legend?: LegendConfig;
  // ブース文字サイズの全体設定
  boothFontSize?: number;
  // v4 以降。入口。古いデータには存在しないため任意。
  entrances?: Entrance[];
  // v5 以降。コンセント位置と図面の描き分け設定。
  outlets?: Outlet[];
  drawing?: DrawingSettings;
  /** 席の希望（隣・近く・離す）と、メニューの系統の扱い */
  wishes?: SeatingWishes;
  /** Google ドライブ保存時に付ける名前 */
  title?: string;
}

/** 図面上に置く一覧表（案内図ではブース一覧、スタッフ用では設営一覧） */
export interface BoothListConfig {
  visible: boolean;
  x: number;        // ピクセル座標
  y: number;
  fontSize: number;
  scale: number;
  columns: number;  // 何列に分けて並べるか
  title: string;
}

/** 図面の描き分け設定 */
export interface DrawingSettings {
  /**
   * 案内図で、テーブルに足して描く椅子スペースの奥行 (mm)。
   * 位置関係はそのままに、来場者が見やすい大きめの長方形にする。
   */
  chairDepthMm: number;
  /** 椅子スペースをテーブルのどちら側に足すか（向き0度で back = 上側） */
  chairSide: 'back' | 'front' | 'both';
  /** 案内図ではブース番号だけ書く（false なら番号＋出展者名） */
  guideNumberOnly: boolean;
  /** 線の色を1色にそろえ、カテゴリは塗りつぶし色だけで分ける */
  uniformStroke: boolean;
  strokeColor: string;
  customerList: BoothListConfig;
  staffList: BoothListConfig;
}

export const DEFAULT_DRAWING: DrawingSettings = {
  chairDepthMm: 600,
  chairSide: 'front',
  guideNumberOnly: true,
  uniformStroke: true,
  strokeColor: '#334155',
  customerList: { visible: true, x: 0, y: 0, fontSize: 16, scale: 1, columns: 2, title: 'ブース一覧' },
  staffList:    { visible: true, x: 0, y: 0, fontSize: 14, scale: 1, columns: 1, title: '設営一覧' },
};
