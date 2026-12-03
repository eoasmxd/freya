import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import fs from 'node:fs';

const customHome = process.env.FREYA_HOME;
const customApp = process.env.FREYA_APP;
const customLaunch = process.env.FREYA_LAUNCH;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveAppRoot(): string {
  let current = __dirname;
  let coreDir = current;

  while (current) {
    const pkgPath = path.join(current, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const raw = fs.readFileSync(pkgPath, 'utf-8');
        const pkg = JSON.parse(raw);
        if (pkg.name === '@eoasmxd/freya-core') {
          coreDir = current;
        }
        if (pkg.name === '@eoasmxd/freya' || fs.existsSync(path.join(current, 'plugins'))) {
          return current;
        }
      } catch { }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return coreDir;
}

/**
 * 运行态持久化主目录（数据与配置存放区）
 * Runtime persistent home directory (data and config storage)
 */
export const FREYA_HOME = customHome
  ? path.resolve(customHome)
  : path.join(os.homedir(), '.freya');

/**
 * 程序代码物理安装根目录（只读代码与包内默认资源区）
 * Application physical installation root directory (read-only code and built-in assets)
 */
export const FREYA_APP = customApp
  ? path.resolve(customApp)
  : resolveAppRoot();

/**
 * 宿主命令启动执行根目录（默认当前工作目录 process.cwd()）
 * Host launch execution root directory (defaults to process.cwd())
 */
export const FREYA_LAUNCH = customLaunch
  ? path.resolve(customLaunch)
  : process.cwd();

/**
 * 判断应用物理安装目录、宿主启动目录与用户持久化主目录三者是否互不相同
 * Determine whether FREYA_APP, FREYA_LAUNCH, and FREYA_HOME are all distinct
 */
export function areThreePathsDistinct(): boolean {
  const normalize = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const app = normalize(FREYA_APP);
  const launch = normalize(FREYA_LAUNCH);
  const home = normalize(FREYA_HOME);
  return app !== launch && launch !== home && app !== home;
}

function resolveOptionalScopeDir(
  envValue: string | undefined,
  defaultPath: string,
  launchDir: string
): string | undefined {
  if (envValue === undefined) {
    return defaultPath;
  }
  const trimmed = envValue.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'false') {
    return undefined;
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(launchDir, trimmed);
}

/**
 * 解析全局只读源码目录路径，显式禁用时返回 undefined
 * Resolve global read-only source code directory path; returns undefined when explicitly disabled
 */
export function resolveSrcDir(): string | undefined {
  return resolveOptionalScopeDir(
    process.env.FREYA_FS_SRC,
    path.join(FREYA_APP, 'src'),
    FREYA_LAUNCH
  );
}

/**
 * 解析全局只读文档目录路径，显式禁用时返回 undefined
 * Resolve global read-only documentation directory path; returns undefined when explicitly disabled
 */
export function resolveDocDir(): string | undefined {
  return resolveOptionalScopeDir(
    process.env.FREYA_FS_DOC,
    path.join(FREYA_APP, 'doc'),
    FREYA_LAUNCH
  );
}


