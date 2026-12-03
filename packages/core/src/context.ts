import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ConnectionInfo,
  EventBus,
  FreyaContext,
  FreyaHttpService,
  FreyaPaths,
  ILLMService,
  Logger,
} from '@eoasmxd/freya-sdk';
import path from 'node:path';
import { FREYA_APP, FREYA_HOME, FREYA_LAUNCH, resolveDocDir, resolveSrcDir } from './utils/paths.js';
import type { FreyaSessionManager } from './session/session-manager.js';
import type { FreyaWorkspaceManager } from './workspace/workspace-manager.js';

export interface ExecutionContext {
  readonly sessionId?: string;
  readonly connection?: Readonly<ConnectionInfo>;
}

const executionContextStorage = new AsyncLocalStorage<Readonly<ExecutionContext>>();

export function runInExecutionContext<T>(
  patch: Partial<ExecutionContext>,
  fn: () => T
): T {
  const parent = executionContextStorage.getStore();
  const next: Readonly<ExecutionContext> = Object.freeze({
    ...parent,
    ...patch,
    connection: patch.connection
      ? Object.freeze({ ...patch.connection })
      : parent?.connection
  });
  return executionContextStorage.run(next, fn);
}

export function getExecutionContext(): Readonly<ExecutionContext> | undefined {
  return executionContextStorage.getStore();
}

export function detectSystemLanguage(): string {
  const envLang = (process.env.LANG || process.env.LC_ALL || process.env.LC_MESSAGES || '').toLowerCase();
  if (envLang.startsWith('zh')) return 'zh';
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase();
    if (locale.startsWith('zh')) return 'zh';
  } catch { }
  return 'en';
}

export class DefaultFreyaContext implements FreyaContext {
  logger!: Logger;
  eventBus!: EventBus;
  config: Readonly<Record<string, any>> = {};
  llm!: ILLMService;
  http?: FreyaHttpService;
  #sessionManager?: FreyaSessionManager;
  #workspaceManager?: FreyaWorkspaceManager;

  constructor(sessionManager?: FreyaSessionManager, workspaceManager?: FreyaWorkspaceManager) {
    this.#sessionManager = sessionManager;
    this.#workspaceManager = workspaceManager;
  }

  getLanguage(defaultLang?: string): string {
    const configLang = this.config?.system?.language;
    if (configLang && configLang !== 'auto') {
      return configLang.toLowerCase();
    }
    const currentConn = getExecutionContext()?.connection;
    if (currentConn?.language && currentConn.language !== 'auto') {
      return currentConn.language.toLowerCase();
    }
    if (defaultLang && defaultLang !== 'auto') {
      return defaultLang.toLowerCase();
    }
    const detected = detectSystemLanguage();
    if (detected) {
      return detected;
    }
    return 'en';
  }

  getConnection(): ConnectionInfo | undefined {
    return getExecutionContext()?.connection;
  }

  get paths(): FreyaPaths {
    const sessionId = getExecutionContext()?.sessionId;
    const workspaceId = sessionId ? this.#sessionManager?.resolveWorkspaceId(sessionId) : undefined;
    let workspaceDir = path.join(FREYA_HOME, 'workspace');
    let activeWorkspace;

    if (workspaceId) {
      activeWorkspace = this.#workspaceManager?.get(workspaceId);
      if (!activeWorkspace) {
        throw new Error(`Temporary workspace "${workspaceId}" does not exist or has expired.`);
      }
      workspaceDir = activeWorkspace.dir;
    } else {
      const configWorkspace = this.config?.workspace;
      if (configWorkspace && typeof configWorkspace === 'string') {
        workspaceDir = path.isAbsolute(configWorkspace)
          ? configWorkspace
          : path.resolve(FREYA_HOME, configWorkspace);
      }
    }

    const srcDir = activeWorkspace?.disableSrc ? undefined : resolveSrcDir();
    const docDir = activeWorkspace?.disableDoc ? undefined : resolveDocDir();

    return {
      appRoot: FREYA_APP,
      homeDir: FREYA_HOME,
      launchDir: FREYA_LAUNCH,
      dataDir: path.join(FREYA_HOME, 'data'),
      workspaceDir,
      srcDir,
      docDir,
    };
  }
}
