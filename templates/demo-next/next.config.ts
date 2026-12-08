import type { NextConfig } from "next";
import path from "node:path";
import { fileURLToPath } from "node:url";

const nextConfig: NextConfig = {
    reactStrictMode: true,
    // Keep Turbopack inside this template when the folder sits inside the Closelook repo,
    // which has its own lockfile one level up.
    turbopack: {
        root: path.dirname(fileURLToPath(import.meta.url)),
    },
    // The canvas loads the site from <id>.sbx.localhost while `next dev` listens on
    // 127.0.0.1:3000 inside the sandbox. Dev assets must accept that origin.
    allowedDevOrigins: ["*.sbx.localhost"],
};

export default nextConfig;
