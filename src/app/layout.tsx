import type { Metadata, Viewport } from "next";
import { IBM_Plex_Sans_JP } from "next/font/google";
import "./globals.css";

const plex = IBM_Plex_Sans_JP({
  variable: "--font-plex",
  weight: ["400", "500", "600"],
  subsets: ["latin"],
  display: "swap",
  // 日本語は使う文字の分だけ読み込まれるので、先読みはしない
  preload: false,
});

export const metadata: Metadata = {
  title: "Smart Booth Allocator",
  description: "イベント会場の座席配置をつくり、スタッフ用図面と案内図に書き出すアプリ",
};

export const viewport: Viewport = {
  themeColor: "#ffffff",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ja" className={plex.variable}>
      <body className="antialiased">{children}</body>
    </html>
  );
}
