import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../package.json";
import {
  BUNDLE_IDENTIFIER,
  SERVICE_HELPER,
  writeServicePlists,
} from "../src/collector/launchd";

/**
 * 构建采集器：dist/meterleaf-collector 是通用命令行可执行文件；在 macOS 上另外打包
 * 面向 macOS 26 (Tahoe) 的菜单栏原生应用包。包内保留 SMAppService 注册助手、后台任务 plist
 * 与命令行采集器，使后台任务在“登录项与扩展”中显示 Meterleaf 名称与图标，且后台采集独立于界面运行。
 *
 * 默认构建用于开发验证，生成标识不同的 `Meterleaf Dev.app`。系统按应用标识解析已登记的
 * 后台任务，两个同标识的应用包同时存在时，后台任务可能改跑仓库里刚构建的那份。
 * `--release` 才生成用于安装的 `Meterleaf.app`。
 */
const release = process.argv.includes("--release");
const bundleIdentifier = release
  ? BUNDLE_IDENTIFIER
  : `${BUNDLE_IDENTIFIER}.dev`;
const displayName = release ? "Meterleaf" : "Meterleaf Dev";
const appExecutable = "Meterleaf";
const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");
const binary = join(dist, "meterleaf-collector");
const bundle = join(dist, `${displayName}.app`);

function run(command: string[]) {
  const result = Bun.spawnSync(command, {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    throw new Error(`${command[0]} 失败，退出码 ${result.exitCode}`);
  }
}

function runQuiet(command: string[]): string {
  const result = Bun.spawnSync(command, {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `${command.join(" ")} 失败: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout.toString().trim();
}

function infoPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleIdentifier}</string>
  <key>CFBundleName</key>
  <string>${displayName}</string>
  <key>CFBundleDisplayName</key>
  <string>${displayName}</string>
  <key>CFBundleExecutable</key>
  <string>${appExecutable}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${packageJson.version}</string>
  <key>CFBundleVersion</key>
  <string>${packageJson.version}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>26.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

/** 以品牌源图 public/favicon.svg 渲染 macOS 图标，四周留出系统图标网格的边距。 */
function buildIcon(destination: string) {
  const work = mkdtempSync(join(tmpdir(), "meterleaf-collector-icon-"));
  try {
    const source = readFileSync(join(root, "public/favicon.svg"), "utf8");
    const padded = source
      .replace('width="64" height="64"', 'width="1024" height="1024"')
      .replace('viewBox="0 0 64 64"', 'viewBox="-7.75 -7.75 79.5 79.5"');
    if (padded === source) {
      throw new Error(
        "public/favicon.svg 的尺寸声明已变化，请同步更新图标构建",
      );
    }
    const svg = join(work, "icon.svg");
    writeFileSync(svg, padded);
    const iconset = join(work, "AppIcon.iconset");
    mkdirSync(iconset);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = size * scale;
        const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
        runQuiet([
          "/usr/bin/sips",
          "-z",
          String(pixels),
          String(pixels),
          "-s",
          "format",
          "png",
          svg,
          "--out",
          join(iconset, name),
        ]);
      }
    }
    runQuiet(["/usr/bin/iconutil", "-c", "icns", iconset, "-o", destination]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

mkdirSync(dist, { recursive: true });
run([
  process.execPath,
  "build",
  "--compile",
  "src/collector/main.ts",
  "--outfile",
  binary,
]);

if (process.platform === "darwin") {
  rmSync(bundle, { recursive: true, force: true });
  const contents = join(bundle, "Contents");
  const macos = join(contents, "MacOS");
  const agents = join(contents, "Library", "LaunchAgents");
  mkdirSync(macos, { recursive: true });
  mkdirSync(join(contents, "Resources"), { recursive: true });
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(contents, "Info.plist"), infoPlist());
  copyFileSync(binary, join(macos, "meterleaf-collector"));
  // 同步与 OTEL 中继各自一个 plist，安装时由注册助手按名称分别登记。
  writeServicePlists(agents, bundleIdentifier);
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const sdkPath = runQuiet([
    "/usr/bin/xcrun",
    "--sdk",
    "macosx",
    "--show-sdk-path",
  ]);
  // SMAppService 注册助手维持 macOS 13 目标且源码不变，确保已有登录项登记稳定。
  run([
    "/usr/bin/xcrun",
    "swiftc",
    "-O",
    "-target",
    `${arch}-apple-macos13.0`,
    "-sdk",
    sdkPath,
    "src/collector/macos/meterleaf-service.swift",
    "-o",
    join(macos, SERVICE_HELPER),
  ]);
  // macOS 26 (Tahoe) 原生状态栏与采集器设置界面。
  const appSourcesDir = join(root, "src", "collector", "macos", "app");
  const appSources = readdirSync(appSourcesDir)
    .filter((file) => file.endsWith(".swift"))
    .sort()
    .map((file) => join(appSourcesDir, file));
  run([
    "/usr/bin/xcrun",
    "swiftc",
    "-O",
    "-parse-as-library",
    "-target",
    `${arch}-apple-macos26.0`,
    "-sdk",
    sdkPath,
    "-framework",
    "AppKit",
    "-framework",
    "SwiftUI",
    "-framework",
    "ServiceManagement",
    ...appSources,
    "-o",
    join(macos, appExecutable),
  ]);
  buildIcon(join(contents, "Resources", "AppIcon.icns"));
  // 临时签名严格按由内而外顺序：先签注册助手与嵌套采集器，最后签整个应用包。
  runQuiet([
    "/usr/bin/codesign",
    "--force",
    "--sign",
    "-",
    "--identifier",
    `${bundleIdentifier}.service`,
    join(macos, SERVICE_HELPER),
  ]);
  runQuiet([
    "/usr/bin/codesign",
    "--force",
    "--sign",
    "-",
    "--identifier",
    `${bundleIdentifier}.cli`,
    join(macos, "meterleaf-collector"),
  ]);
  runQuiet(["/usr/bin/codesign", "--force", "--sign", "-", bundle]);
  console.log(`已生成 ${bundle}`);
}
console.log(`已生成 ${binary}`);
