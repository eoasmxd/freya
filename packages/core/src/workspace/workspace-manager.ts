import type { Logger } from '@eoasmxd/freya-sdk';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FREYA_HOME, resolveDocDir, resolveSrcDir } from '../utils/paths.js';

const WORKSPACE_ID_PREFIX = 'ws_';
const WORKSPACE_ID_PATTERN = /^ws_[a-f0-9]{32}$/;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export type WorkspaceAutoCleanup = 'manual' | 'on_session_complete';

export interface WorkspaceScopeAccess {
  workspace: true;
  src: boolean;
  doc: boolean;
}

export interface CreateWorkspaceOptions {
  disableSrc?: boolean;
  disableDoc?: boolean;
  autoCleanup?: WorkspaceAutoCleanup;
  ttlMs?: number;
}

export interface TempWorkspaceRecord {
  id: string;
  dir: string;
  disableSrc: boolean;
  disableDoc: boolean;
  autoCleanup: WorkspaceAutoCleanup;
  ttlMs: number;
  expiresAt: number;
}

export interface TempWorkspaceSummary {
  workspaceId: string;
  scopes: WorkspaceScopeAccess;
  autoCleanup: WorkspaceAutoCleanup;
  expiresAt: string;
}

/**
 * 会话级隔离临时工作区管理器
 * Manager for session-isolated temporary workspaces
 */
export class FreyaWorkspaceManager {
  private readonly rootDir: string;
  private readonly workspaces = new Map<string, TempWorkspaceRecord>();
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly logger?: Logger, rootDir?: string) {
    this.rootDir = path.resolve(rootDir || path.join(FREYA_HOME, 'temp-workspaces'));
  }

  async create(options: CreateWorkspaceOptions = {}): Promise<TempWorkspaceSummary> {
    const id = `${WORKSPACE_ID_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
    const targetDir = path.join(this.rootDir, id);
    await fs.mkdir(targetDir, { recursive: true });

    const ttlMs = this.normalizeTtlMs(options.ttlMs);
    const autoCleanup: WorkspaceAutoCleanup =
      options.autoCleanup === 'on_session_complete' ? 'on_session_complete' : 'manual';
    const expiresAt = Date.now() + ttlMs;

    const record: TempWorkspaceRecord = {
      id,
      dir: targetDir,
      disableSrc: Boolean(options.disableSrc),
      disableDoc: Boolean(options.disableDoc),
      autoCleanup,
      ttlMs,
      expiresAt
    };

    this.workspaces.set(id, record);
    return {
      workspaceId: id,
      scopes: {
        workspace: true,
        src: Boolean(resolveSrcDir()) && !record.disableSrc,
        doc: Boolean(resolveDocDir()) && !record.disableDoc
      },
      autoCleanup: record.autoCleanup,
      expiresAt: new Date(record.expiresAt).toISOString()
    };
  }

  get(workspaceId: string): TempWorkspaceRecord | undefined {
    const normalizedId = this.normalizeWorkspaceId(workspaceId);
    if (!normalizedId) {
      return undefined;
    }

    const record = this.workspaces.get(normalizedId);
    if (!record) {
      return undefined;
    }

    const now = Date.now();
    if (now >= record.expiresAt) {
      this.workspaces.delete(normalizedId);
      this.removeDirectorySafely(record.dir).catch((err) => {
        this.logger?.warn(`[FreyaWorkspaceManager] Failed to clean expired workspace "${normalizedId}": ${err.message}`);
      });
      return undefined;
    }

    record.expiresAt = now + record.ttlMs;
    return record;
  }

  async cleanupOnSessionComplete(workspaceId?: string): Promise<boolean> {
    const normalizedId = this.normalizeWorkspaceId(workspaceId);
    if (!normalizedId) {
      return false;
    }
    const record = this.workspaces.get(normalizedId);
    if (!record || record.autoCleanup !== 'on_session_complete') {
      return false;
    }
    this.workspaces.delete(record.id);
    await this.removeDirectorySafely(record.dir);
    return true;
  }

  async delete(workspaceId: string): Promise<boolean> {
    const normalizedId = this.normalizeWorkspaceId(workspaceId);
    if (!normalizedId) {
      return false;
    }

    const record = this.workspaces.get(normalizedId);
    if (!record) {
      return false;
    }

    this.workspaces.delete(normalizedId);
    await this.removeDirectorySafely(record.dir);
    return true;
  }

  start(): void {
    this.cleanupOrphanDirectories().catch((err) => {
      this.logger?.warn(`[FreyaWorkspaceManager] Failed to cleanup orphan temp workspaces on startup: ${err.message}`);
    });

    if (this.sweepTimer) {
      return;
    }
    this.sweepTimer = setInterval(() => {
      this.sweepExpiredWorkspaces().catch((err) => {
        this.logger?.warn(`[FreyaWorkspaceManager] Failed during periodic workspace sweep: ${err.message}`);
      });
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private normalizeWorkspaceId(workspaceId?: string): string | undefined {
    const normalizedId = typeof workspaceId === 'string' ? workspaceId.trim() : '';
    return WORKSPACE_ID_PATTERN.test(normalizedId) ? normalizedId : undefined;
  }

  private normalizeTtlMs(rawTtlMs?: number): number {
    if (typeof rawTtlMs !== 'number' || !Number.isFinite(rawTtlMs) || rawTtlMs <= 0) {
      return DEFAULT_TTL_MS;
    }
    return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.trunc(rawTtlMs)));
  }

  private async removeDirectorySafely(targetDir: string): Promise<void> {
    const resolved = path.resolve(targetDir);
    const relative = path.relative(this.rootDir, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
      throw new Error(`Security rejection: Refusing to delete directory outside temp workspace root "${resolved}".`);
    }
    await fs.rm(resolved, { recursive: true, force: true });
  }

  private async sweepExpiredWorkspaces(): Promise<void> {
    const now = Date.now();
    for (const [id, record] of this.workspaces.entries()) {
      if (now < record.expiresAt) {
        continue;
      }
      this.workspaces.delete(id);
      try {
        await this.removeDirectorySafely(record.dir);
      } catch (err: any) {
        this.logger?.warn(`[FreyaWorkspaceManager] Failed to sweep expired workspace "${id}": ${err.message}`);
      }
    }
  }

  private async cleanupOrphanDirectories(): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(this.rootDir, { withFileTypes: true });
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return;
      }
      throw err;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !WORKSPACE_ID_PATTERN.test(entry.name)) {
        continue;
      }
      if (this.workspaces.has(entry.name)) {
        continue;
      }
      try {
        await this.removeDirectorySafely(path.join(this.rootDir, entry.name));
      } catch (err: any) {
        this.logger?.warn(`[FreyaWorkspaceManager] Failed to remove orphan workspace "${entry.name}": ${err.message}`);
      }
    }
  }
}

