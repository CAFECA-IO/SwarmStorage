import type { NextConfig } from "next";
import { execSync } from "child_process";

// Info: (20261205 - Luphia) build 時的 git commit (/api/v1/ping 回傳，確認伺服器跑的是哪一版)
// 容器或 CI 建置時沒有 .git，可用 BUILD_COMMIT 環境變數指定
const git = (args: string) => {
  try {
    return execSync(`git ${args}`, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
};
const BUILD_COMMIT = (process.env.BUILD_COMMIT?.trim() || git("rev-parse HEAD")).slice(0, 40);
// Info: (20261205 - Luphia) 工作目錄有未 commit 的修改 (追蹤中的檔案) 時標記，避免誤以為是乾淨的版本
const BUILD_DIRTY = !process.env.BUILD_COMMIT && BUILD_COMMIT !== "" && git("status --porcelain --untracked-files=no") !== "";

// Info: (20261203 - Luphia) 選填：S3 專用網域 (例如 s3.drophere.io)，該網域的根路徑即為 S3 端點
const S3_HOST = process.env.S3_HOST?.trim();

const nextConfig: NextConfig = {
  env: {
    DROPHERE_BUILD_COMMIT: BUILD_COMMIT,
    DROPHERE_BUILD_DIRTY: BUILD_DIRTY ? "1" : "",
    DROPHERE_BUILD_TIME: new Date().toISOString(),
  },
  // Info: (20261118 - Luphia) 伺服器端 PDF 使用本機 Chrome，playwright-core 不打包
  // Info: (20261120 - Luphia) PDF 壓縮分割：sharp (原生模組) 與 pdf-lib 不打包
  serverExternalPackages: ["playwright-core", "sharp", "pdf-lib"],
  // Info: (20261203 - Luphia) S3 的 key 可以 / 結尾 (資料夾標記)，不可把結尾的 / 轉址掉
  skipTrailingSlashRedirect: true,
  // Info: (20261203 - Luphia) S3 相容介面：/s3/... 由 src/pages/api/s3 處理 (需要直接寫入 Content-Length)
  async rewrites() {
    return {
      beforeFiles: [
        ...(S3_HOST
          ? [{ source: "/:path*", has: [{ type: "host" as const, value: S3_HOST }], destination: "/api/s3/:path*" }]
          : []),
        { source: "/s3", destination: "/api/s3" },
        { source: "/s3/:path*", destination: "/api/s3/:path*" },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
