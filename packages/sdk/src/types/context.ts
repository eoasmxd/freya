import type { ILLMService } from './llm.js';
import type { FreyaHttpService } from './http.js';

export interface EventBus {
  on(event: string, listener: (...args: any[]) => void): void;
  off(event: string, listener: (...args: any[]) => void): void;
  emit(event: string, ...args: any[]): void;
}

export interface Logger {
  info(message: string, ...args: any[]): void;
  warn(message: string, ...args: any[]): void;
  error(message: string, ...args: any[]): void;
  debug(message: string, ...args: any[]): void;
}

export interface FreyaPaths {
  /**
   * 程序物理安装根目录（只读系统源码与内置资源区）
   * Application physical installation root directory (read-only system code and built-in assets)
   */
  appRoot: string;
  /**
   * 运行态持久化主目录（用户配置与持久化存储入口，默认 ~/.freya）
   * Runtime persistent home directory (user configuration and storage entry, defaults to ~/.freya)
   */
  homeDir: string;
  /**
   * 宿主命令启动执行目录（默认启动路径 process.cwd()）
   * Host launch execution root directory (defaults to process.cwd())
   */
  launchDir: string;
  /**
   * 运行时数据持久化目录（~/.freya/data）
   * Runtime data persistence directory (~/.freya/data)
   */
  dataDir: string;
  /**
   * 智能体专属文件读写工作区（默认为 ~/.freya/workspace，可由配置覆盖）
   * Agent dedicated file read/write workspace (defaults to ~/.freya/workspace, overridable by config)
   */
  workspaceDir: string;
  /**
   * 只读源码检索根目录（由内核解析，禁用时为 undefined）
   * Read-only source code root directory (resolved by core; undefined when disabled)
   */
  srcDir?: string;
  /**
   * 只读文档检索根目录（由内核解析，禁用时为 undefined）
   * Read-only documentation root directory (resolved by core; undefined when disabled)
   */
  docDir?: string;
}

export interface ConnectionInfo {
  connectionId?: string;
  channelType?: string;
  language: string;
}

export interface FreyaContext {
  eventBus: EventBus;
  logger: Logger;
  readonly config: Readonly<Record<string, any>>;
  llm: ILLMService;
  paths: FreyaPaths;
  getLanguage(defaultLang?: string): string;
  getConnection(): ConnectionInfo | undefined;
  http?: FreyaHttpService;
}

