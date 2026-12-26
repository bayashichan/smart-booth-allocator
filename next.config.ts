import type { NextConfig } from "next";
import { ADMIN_ORIGINS } from "./src/utils/adminOrigins";

const nextConfig: NextConfig = {
  async headers() {
    return [{
      source: "/:path*",
      headers: [{ key: "Content-Security-Policy", value: `frame-ancestors 'self' ${ADMIN_ORIGINS.join(" ")}` }],
    }];
  },
};

export default nextConfig;
