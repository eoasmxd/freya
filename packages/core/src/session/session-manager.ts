import type { FreyaContext, LLMMessage, LLMTokenUsage } from '@eoasmxd/freya-sdk';
import crypto from 'node:crypto';
import type { FreyaPromptRegistry } from '../prompt/prompt-registry.js';
import type { FreyaToolRegistry } from '../tools/tool-registry.js';
import type { FreyaSkillRegistry } from '../skill/skill-registry.js';
import type { FreyaWorkspaceManager } from '../workspace/workspace-manager.js';
import { SessionCompactor } from './compactor.js';
import { FreyaSessionPersistence } from './persistence.js';
import type { Session, SessionIndex } from './types.js';
export type { Session, SessionIndex, SnapFile } from './types.js';

/**
 * SessionManager — 会话管理器。
 * SessionManager — Session manager.
 * 职责：内存缓存调度、持久化读写中转、自动上下文压缩。
 * Responsibility: In-memory cache scheduling, persistence I/O dispatch, and automatic context compaction.
 */
export class FreyaSessionManager {
    private persistence = new FreyaSessionPersistence();
    private compactor = new SessionCompactor();

    private sessions = new Map<string, Session>();
    private sessionIndices = new Map<string, SessionIndex>();
    private updateLocks = new Map<string, Promise<unknown>>();
    private globalIndexLock = Promise.resolve();
    private autoArchiveTimer?: NodeJS.Timeout;

    private context?: FreyaContext;
    private logger?: FreyaContext['logger'];
    private promptRegistry?: FreyaPromptRegistry;

    constructor(
        private toolRegistry?: FreyaToolRegistry,
        private skillRegistry?: FreyaSkillRegistry,
        private workspaceManager?: FreyaWorkspaceManager
    ) { }

    findIndexById(id: string): SessionIndex | undefined {
        return Array.from(this.sessionIndices.values()).find(idx => idx.id === id);
    }

    resolveWorkspaceId(sessionId: string): string | undefined {
        const visited = new Set<string>();
        let currentId: string | null | undefined = sessionId;

        while (currentId && !visited.has(currentId)) {
            visited.add(currentId);
            const active = this.sessions.get(currentId);
            const record: SessionIndex | undefined = (active && !active.archived) ? active : this.findIndexById(currentId);
            if (!record || record.archived) {
                return undefined;
            }
            if (record.workspaceId) {
                return record.workspaceId;
            }
            currentId = record.parentId;
        }

        return undefined;
    }

    /**
     * 初始化会话系统。
     * Initialize the session system.
     */
    async load(context: FreyaContext, promptRegistry: FreyaPromptRegistry): Promise<void> {
        this.context = context;
        this.logger = context.logger;
        this.promptRegistry = promptRegistry;

        this.persistence.setLogger(context.logger);
        this.compactor.setup(context, promptRegistry);

        const indices = await this.persistence.loadIndex();
        for (const idx of indices) {
            this.sessionIndices.set(idx.uuid, idx);
        }

        await this.initMainSession();

        context.eventBus.on('billing:session:add', (payload: {
            sessionId: string;
            modelId: string;
            usage: LLMTokenUsage;
            singleCost: number;
        }) => {
            this.handleSessionBillingAdd(payload).catch((err) => {
                this.logger?.error('[SessionManager] Failed to process incremental billing asynchronously:', err);
            });
        });

        context.eventBus.on('session:reply:completed', (payload: { sessionId: string }) => {
            const cached = this.sessions.get(payload.sessionId);
            const index = this.findIndexById(payload.sessionId);
            const workspaceId = cached?.workspaceId ?? index?.workspaceId;
            if (cached?.ephemeral) {
                this.sessions.delete(payload.sessionId);
            }
            if (workspaceId) {
                this.workspaceManager?.cleanupOnSessionComplete(workspaceId).then((cleaned) => {
                    if (!cleaned) {
                        return;
                    }
                    const currentSession = this.sessions.get(payload.sessionId);
                    if (currentSession?.workspaceId === workspaceId) {
                        currentSession.workspaceId = undefined;
                    }
                    const currentIndex = this.findIndexById(payload.sessionId);
                    if (currentIndex?.workspaceId === workspaceId) {
                        currentIndex.workspaceId = undefined;
                        if (!currentIndex.ephemeral) {
                            this.saveIndex().catch(() => { });
                        }
                    }
                }).catch((err) => {
                    this.logger?.warn(`[SessionManager] Failed to cleanup workspace "${workspaceId}" on session complete:`, err);
                });
            }
        });

        this.startAutoArchiveTimer();
        this.logger?.info(`[SessionManager] Initialized, loaded ${this.sessionIndices.size} sessions`);
    }

    private async initMainSession(): Promise<void> {
        const hasMain = Array.from(this.sessionIndices.values()).some(idx => idx.id === 'main' && !idx.archived);
        if (!hasMain) {
            const main = this.newSession('main', crypto.randomUUID());
            await this.persistence.saveIndex(Array.from(this.sessionIndices.values()));
            await this.persistence.saveSessionData(main);
            this.logger?.info('[SessionManager] First run, created main session');
        }
    }

    newSession(id: string, uuid: string, extra: Partial<Session> = {}): Session {
        const session: Session = {
            id,
            uuid,
            parentId: extra.parentId ?? null,
            archived: extra.archived ?? false,
            archivedAt: extra.archivedAt ?? null,
            summary: extra.summary || '',
            history: [],
            lastSnapshotId: null,
            updatedAt: new Date().toISOString(),
            modelId: extra.modelId,
            providerId: extra.providerId,
            activeSkillId: extra.activeSkillId,
            activeToolboxIds: extra.activeToolboxIds || [],
            prompt: extra.prompt,
            status: extra.status,
            startTime: extra.startTime,
            durationMs: extra.durationMs,
            promptTokens: extra.promptTokens,
            completionTokens: extra.completionTokens,
            cachedPromptTokens: extra.cachedPromptTokens,
            totalTokens: extra.totalTokens,
            cost: extra.cost,
            ephemeral: extra.ephemeral,
            workspaceId: extra.workspaceId,
        };
        this.sessions.set(id, session);

        const idx: SessionIndex = {
            id: session.id,
            uuid: session.uuid,
            parentId: session.parentId,
            archived: session.archived,
            archivedAt: session.archivedAt,
            summary: session.summary,
            updatedAt: session.updatedAt,
            modelId: session.modelId,
            providerId: session.providerId,
            activeSkillId: session.activeSkillId,
            activeToolboxIds: session.activeToolboxIds,
            prompt: session.prompt,
            status: session.status,
            startTime: session.startTime,
            durationMs: session.durationMs,
            promptTokens: session.promptTokens,
            completionTokens: session.completionTokens,
            cachedPromptTokens: session.cachedPromptTokens,
            totalTokens: session.totalTokens,
            cost: session.cost,
            ephemeral: session.ephemeral,
            workspaceId: session.workspaceId,
        };
        this.sessionIndices.set(uuid, idx);

        this.logger?.info(`[SessionManager] Created session: ${id} (${uuid})`);
        return session;
    }

    private async lazyLoadSession(id: string): Promise<Session> {
        const cached = this.sessions.get(id);
        if (cached && !cached.archived) return cached;

        const idx = this.findIndexById(id);
        if (!idx) {
            // 会话不存在异常
            throw new Error(`Session not found: ${id}`);
        }

        const data = await this.persistence.loadSessionData(idx.uuid);
        const session: Session = {
            id: idx.id,
            uuid: idx.uuid,
            parentId: idx.parentId,
            archived: idx.archived ?? false,
            archivedAt: idx.archivedAt ?? null,
            summary: idx.summary,
            history: data.history,
            lastSnapshotId: data.lastSnapshotId,
            updatedAt: idx.updatedAt,
            modelId: idx.modelId,
            providerId: idx.providerId,
            activeSkillId: idx.activeSkillId,
            activeToolboxIds: idx.activeToolboxIds || [],
            prompt: idx.prompt,
            status: idx.status,
            startTime: idx.startTime,
            durationMs: idx.durationMs,
            promptTokens: idx.promptTokens,
            completionTokens: idx.completionTokens,
            cachedPromptTokens: idx.cachedPromptTokens,
            totalTokens: idx.totalTokens,
            cost: idx.cost,
            ephemeral: idx.ephemeral,
            workspaceId: idx.workspaceId,
        };
        this.sessions.set(id, session);
        this.logger?.info(`[SessionManager] Lazy loaded session: ${id}`);
        return session;
    }

    private async enqueueWrite<T>(sessionId: string, fn: (session: Session) => Promise<T>): Promise<T> {
        const current = this.updateLocks.get(sessionId) ?? Promise.resolve();
        const next = current.then(async () => {
            let session: Session | null = null;
            try {
                session = await this.lazyLoadSession(sessionId);
            } catch {
            }
            return fn(session as any);
        });
        this.updateLocks.set(sessionId, next);
        try {
            return await next;
        } finally {
            if (this.updateLocks.get(sessionId) === next) {
                this.updateLocks.delete(sessionId);
            }
        }
    }

    private async saveIndex(): Promise<void> {
        const next = this.globalIndexLock.then(async () => {
            await this.persistence.saveIndex(Array.from(this.sessionIndices.values()));
        }).catch(() => { });
        this.globalIndexLock = next;
        await next;
    }

    private async persistSession(session: Session): Promise<void> {
        await this.persistence.saveSessionData(session);
        if (session.ephemeral) {
            await this.persistence.appendEphemeralIndex(session);
        } else if (session.archived) {
            await this.persistence.appendArchivedIndices(session);
            this.sessionIndices.delete(session.uuid);
            await this.saveIndex();
        } else {
            await this.saveIndex();
        }
    }

    /**
     * 过滤并剔除未注册或未启用的工具箱 ID
     * Filter and remove unregistered or disabled toolbox IDs
     */
    private filterValidToolboxIds(ids: string[]): string[] {
        const cleaned = ids.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean);
        if (this.toolRegistry) {
            const registered = new Set(this.toolRegistry.getRegisteredToolboxIds());
            return cleaned.filter((id) => registered.has(id));
        }
        return cleaned;
    }

    /**
     * 校验技能 ID 是否合法且已启用
     * Verify whether skill ID is valid, registered and enabled
     */
    private isValidSkillId(skillId: string): boolean {
        if (!skillId || typeof skillId !== 'string') return false;
        const trimmed = skillId.trim();
        if (!trimmed) return false;
        if (this.skillRegistry) {
            return this.skillRegistry.getSkills().has(trimmed);
        }
        return true;
    }

    async getOrCreate(id: string, options?: { ephemeral?: boolean; activeToolboxIds?: string[]; activeSkillId?: string; workspaceId?: string }): Promise<Session> {
        const workspaceId = options?.workspaceId?.trim() || undefined;
        const index = this.findIndexById(id);
        if (index && !index.archived) {
            try {
                const session = await this.lazyLoadSession(id);
                if (options?.ephemeral !== undefined) {
                    session.ephemeral = options.ephemeral;
                    index.ephemeral = options.ephemeral;
                }
                if (workspaceId && session.workspaceId !== workspaceId) {
                    session.workspaceId = workspaceId;
                    index.workspaceId = workspaceId;
                }
                if (options?.activeToolboxIds && options.activeToolboxIds.length > 0) {
                    const validIds = this.filterValidToolboxIds(options.activeToolboxIds);
                    if (validIds.length > 0) {
                        const current = new Set(session.activeToolboxIds || []);
                        for (const tbId of validIds) {
                            current.add(tbId);
                        }
                        const merged = Array.from(current);
                        session.activeToolboxIds = merged;
                        index.activeToolboxIds = merged;
                    }
                }
                if (options?.activeSkillId && this.isValidSkillId(options.activeSkillId)) {
                    const skillId = options.activeSkillId.trim();
                    session.activeSkillId = skillId;
                    index.activeSkillId = skillId;
                }
                return session;
            } catch (err) {
            }
        }

        const initialToolboxes = (options?.activeToolboxIds && options.activeToolboxIds.length > 0)
            ? Array.from(new Set(this.filterValidToolboxIds(options.activeToolboxIds)))
            : [];
        const initialSkillId = (options?.activeSkillId && this.isValidSkillId(options.activeSkillId))
            ? options.activeSkillId.trim()
            : undefined;

        const session = this.newSession(id, crypto.randomUUID(), {
            archived: false,
            ephemeral: options?.ephemeral,
            activeToolboxIds: initialToolboxes,
            activeSkillId: initialSkillId,
            workspaceId
        });
        if (!session.ephemeral) {
            await this.persistSession(session);
        }
        return session;
    }


    has(id: string): boolean {
        return !!this.findIndexById(id);
    }

    async appendMessage(sessionId: string, message: LLMMessage): Promise<void> {
        return this.appendMessages(sessionId, [message]);
    }

    async appendMessages(
        sessionId: string,
        messages: LLMMessage[],
        modelId?: string,
    ): Promise<void> {
        return this.enqueueWrite(sessionId, async (session) => {
            session.history.push(...messages);
            session.updatedAt = new Date().toISOString();
            if (modelId !== undefined) session.modelId = modelId;
            session.dirty = true;
        });
    }

    /**
     * 在整轮对话成功闭环后，在后台异步触发静默整理压缩（65% 软水位线）
     * Asynchronously trigger post-chat compaction in the background after turn completion
     */
    triggerPostChatCompaction(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session || session.ephemeral) return;

        this.compactor.compressPostChat(session, session.modelId).then(async (result) => {
            if (result) {
                await this.enqueueWrite(sessionId, async (latestSession) => {
                    if (!latestSession || latestSession.history.length < result.safeTruncateIndex) {
                        return;
                    }

                    if (result.type === 'truncated') {
                        const keepMessages = latestSession.history.slice(result.safeTruncateIndex);
                        latestSession.history = keepMessages;
                    } else if (result.type === 'summarized') {
                        const snap = result.snapshot!;
                        // 压缩快照标识标签
                        const taggedSummary = `[Snapshot ${snap.id}] ${result.newSummary!}`;
                        const template = this.promptRegistry?.get('core.prompt.context_summary_template') || '{summary}';
                        const summaryUserMsg: LLMMessage = {
                            role: 'user',
                            content: template.replace('{summary}', () => taggedSummary),
                        };
                        const keepMessages = latestSession.history.slice(result.safeTruncateIndex);
                        latestSession.summary = taggedSummary;
                        latestSession.lastSnapshotId = snap.id;
                        latestSession.history = [summaryUserMsg, ...keepMessages];

                        await this.persistence.saveSnapshot(latestSession.uuid, snap);
                    }

                    latestSession.updatedAt = new Date().toISOString();
                    await this.persistSession(latestSession);
                    latestSession.dirty = false;
                });
            }
        }).catch((err) => {
            this.logger?.error('[SessionManager] Error during post-chat session compaction:', err);
        });
    }

    /**
     * 将指定会话从内存最终刷盘持久化
     * Flush session data from memory to persistent storage
     */
    async flushSession(sessionId: string): Promise<void> {
        return this.enqueueWrite(sessionId, async (session) => {
            if (!session.dirty) return;
            await this.persistSession(session);
            session.dirty = false;
        });
    }

    /**
     * 若指定位点之后的新增消息中包含多模态附件，则回滚会话历史至基准位点
     * Roll back session history to baseline if newly added messages contain attachments
     */
    async rollbackIfHasAttachments(sessionId: string, baselineLength: number): Promise<boolean> {
        return this.enqueueWrite(sessionId, async (session) => {
            if (session.history.length <= baselineLength) {
                return false;
            }
            const runMessages = session.history.slice(baselineLength);
            const hasAttachments = runMessages.some((m) => m.attachments && m.attachments.length > 0);
            if (hasAttachments) {
                session.history = session.history.slice(0, baselineLength);
                session.dirty = true;
                this.logger?.warn(`[SessionManager] Rolled back ${runMessages.length} message(s) from session "${sessionId}" due to error with attachments.`);
                return true;
            }
            return false;
        });
    }

    /**
     * 在进入新轮次前对当前已持久化的历史做前置超限检查与压缩整理
     * Perform pre-compaction check on current history before starting a new turn
     */
    async compressSessionIfNeeded(sessionId: string): Promise<void> {
        return this.enqueueWrite(sessionId, async (session) => {
            const compResult = await this.compactor.compressIfNeeded(session, session.history, session.modelId);
            if (compResult.type !== 'none') {
                if (compResult.snapshot) {
                    await this.persistence.saveSnapshot(session.uuid, compResult.snapshot);
                }
                session.dirty = true;
            }
        });
    }

    async getHistory(sessionId: string): Promise<LLMMessage[]> {
        const session = await this.getOrCreate(sessionId);
        return session.history.map((h) => ({ ...h }));
    }

    async updateSession(sessionId: string, updates: Partial<Session & SessionIndex>): Promise<void> {
        return this.enqueueWrite(sessionId, async (session) => {
            Object.assign(session, updates);
            session.updatedAt = new Date().toISOString();

            const idx = this.sessionIndices.get(session.uuid);
            if (idx) {
                Object.assign(idx, updates);
                idx.updatedAt = session.updatedAt;
            }
            session.dirty = true;
        });
    }

    async archiveAndRecreate(id: string): Promise<{ oldId: string; newId: string; archived: boolean }> {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const oldId = `${id}_${timestamp}`;

        return await this.enqueueWrite(id, async (session) => {
            const currentSession = session ?? await this.getOrCreate(id);
            const hasHistory = (currentSession.history && currentSession.history.length > 0) || Boolean(currentSession.lastSnapshotId);

            if (!hasHistory) {
                return { oldId: id, newId: id, archived: false };
            }

            const parentId = currentSession.parentId ?? undefined;
            const providerId = currentSession.providerId;
            const modelId = currentSession.modelId;
            const activeSkillId = currentSession.activeSkillId;

            currentSession.id = oldId;
            currentSession.archived = true;
            currentSession.archivedAt = new Date().toISOString();
            currentSession.updatedAt = currentSession.archivedAt;

            await this.persistSession(currentSession);
            this.sessions.delete(id);

            await this.createSession(id, {
                parentId,
                providerId,
                modelId,
                activeSkillId
            });

            this.logger?.info(`[SessionManager] Session archived and recreated: ${id} → ${oldId}`);
            return { oldId, newId: id, archived: true };
        });
    }

    /**
     * 读取指定会话中的单个物理快照。
     * Read a single physical snapshot from the specified session.
     */
    async getSnapshot(id: string, snapId: string): Promise<any | null> {
        const session = await this.getOrCreate(id);
        return this.persistence.loadSnapshot(session.uuid, snapId);
    }

    async createSession(id: string, options?: { parentId?: string; prompt?: string; providerId?: string; modelId?: string; activeSkillId?: string; history?: LLMMessage[]; activeToolboxIds?: string[]; ephemeral?: boolean; workspaceId?: string }): Promise<Session> {
        const session = this.newSession(id, crypto.randomUUID(), {
            parentId: options?.parentId,
            prompt: options?.prompt,
            providerId: options?.providerId,
            modelId: options?.modelId,
            activeSkillId: (options?.activeSkillId && this.isValidSkillId(options.activeSkillId)) ? options.activeSkillId.trim() : undefined,
            activeToolboxIds: options?.activeToolboxIds ? this.filterValidToolboxIds(options.activeToolboxIds) : [],
            status: options?.parentId ? 'running' : undefined,
            startTime: options?.parentId ? Date.now() : undefined,
            durationMs: options?.parentId ? 0 : undefined,
            ephemeral: options?.ephemeral,
            workspaceId: options?.workspaceId
        });

        if (options?.history) {
            session.history = options.history.map(msg => ({ ...msg }));
        }

        if (!session.ephemeral) {
            await this.persistSession(session);
        }
        return session;
    }

    listSessions(filter?: { parentId?: string; ephemeral?: boolean }): SessionIndex[] {
        let list = Array.from(this.sessionIndices.values());

        if (filter?.ephemeral !== undefined) {
            list = list.filter(idx => Boolean(idx.ephemeral) === filter.ephemeral);
        } else {
            list = list.filter(idx => !idx.ephemeral);
        }

        if (filter?.parentId !== undefined) {
            list = list.filter(idx => idx.parentId === filter.parentId);
        }

        return list.map(idx => {
            const durationMs = idx.status === 'running' && idx.startTime
                ? Date.now() - idx.startTime
                : idx.durationMs || 0;
            return { ...idx, durationMs };
        });
    }

    async activateToolboxes(sessionId: string, toolboxIds: string[]): Promise<void> {
        const validIds = this.filterValidToolboxIds(toolboxIds);
        if (validIds.length === 0) return;
        return this.enqueueWrite(sessionId, async (session) => {
            const current = new Set(session.activeToolboxIds || []);
            validIds.forEach(id => current.add(id));
            session.activeToolboxIds = Array.from(current);
            session.updatedAt = new Date().toISOString();
            session.dirty = true;
        });
    }

    async deactivateToolboxes(sessionId: string, toolboxIds: string[]): Promise<void> {
        return this.enqueueWrite(sessionId, async (session) => {
            const current = new Set(session.activeToolboxIds || []);
            toolboxIds.forEach(id => current.delete(id));
            session.activeToolboxIds = Array.from(current);
            session.updatedAt = new Date().toISOString();
            session.dirty = true;
        });
    }

    private async handleSessionBillingAdd(payload: {
        sessionId: string;
        modelId: string;
        usage: LLMTokenUsage;
        singleCost: number;
    }): Promise<void> {
        const { sessionId, modelId, usage, singleCost } = payload;
        await this.enqueueWrite(sessionId, async (session) => {
            const currentPrompt = session.promptTokens || 0;
            const currentCompletion = session.completionTokens || 0;
            const currentCached = session.cachedPromptTokens || 0;
            const currentTotal = session.totalTokens || 0;
            const currentCost = session.cost || 0;

            session.promptTokens = currentPrompt + usage.promptTokens;
            session.completionTokens = currentCompletion + usage.completionTokens;
            session.cachedPromptTokens = currentCached + (usage.cachedPromptTokens || 0);
            session.totalTokens = currentTotal + usage.totalTokens;
            session.cost = parseFloat((currentCost + singleCost).toFixed(7));
            session.updatedAt = new Date().toISOString();
            session.dirty = true;

            this.context?.eventBus.emit('session:billing:update', {
                sessionId,
                modelId,
                usage,
                singleCost,
                promptTokens: session.promptTokens,
                completionTokens: session.completionTokens,
                cachedPromptTokens: session.cachedPromptTokens,
                totalTokens: session.totalTokens,
                cost: session.cost
            });
        });
    }

    startAutoArchiveTimer(): void {
        if (this.autoArchiveTimer) return;
        const intervalMs = 60 * 60 * 1000;
        this.scanAndArchiveExpiredSessions().catch((err) => {
            this.logger?.error('[SessionManager] Failed to scan and archive expired sessions on startup:', err);
        });
        this.autoArchiveTimer = setInterval(() => {
            this.scanAndArchiveExpiredSessions().catch((err) => {
                this.logger?.error('[SessionManager] Failed to scan and archive expired sessions:', err);
            });
        }, intervalMs);
        this.autoArchiveTimer.unref();
    }

    stopAutoArchiveTimer(): void {
        if (this.autoArchiveTimer) {
            clearInterval(this.autoArchiveTimer);
            this.autoArchiveTimer = undefined;
        }
    }

    async scanAndArchiveExpiredSessions(): Promise<void> {
        const configHours = (this.context?.config as any)?.session?.autoArchiveHours;
        const autoArchiveHours = typeof configHours === 'number' ? configHours : 48;
        if (autoArchiveHours <= 0) return;

        const timeoutMs = autoArchiveHours * 60 * 60 * 1000;
        const now = Date.now();
        const activeIndices = Array.from(this.sessionIndices.values());
        const expiredSessionsToArchive: Session[] = [];
        let hasIndexChanges = false;

        for (const idx of activeIndices) {
            if (idx.ephemeral || idx.status === 'running') continue;

            const lastUpdated = new Date(idx.updatedAt).getTime();
            if (isNaN(lastUpdated)) continue;

            if (now - lastUpdated >= timeoutMs) {
                try {
                    await this.enqueueWrite(idx.id, async (session) => {
                        const currentSession = session ?? await this.getOrCreate(idx.id);
                        if (currentSession.status === 'running' || currentSession.archived) {
                            return;
                        }
                        const currentUpdated = new Date(currentSession.updatedAt).getTime();
                        if (!isNaN(currentUpdated) && Date.now() - currentUpdated < timeoutMs) {
                            return;
                        }

                        const hasHistory = (currentSession.history && currentSession.history.length > 0) || Boolean(currentSession.lastSnapshotId);

                        if (!hasHistory) {
                            this.sessionIndices.delete(currentSession.uuid);
                            this.sessions.delete(idx.id);
                            hasIndexChanges = true;
                            this.logger?.info(`[SessionManager] Cleaned up inactive empty session: ${idx.id}`);
                            return;
                        }

                        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
                        const oldId = `${idx.id}_${timestamp}`;

                        currentSession.id = oldId;
                        currentSession.archived = true;
                        currentSession.archivedAt = new Date().toISOString();
                        currentSession.updatedAt = currentSession.archivedAt;

                        this.sessionIndices.delete(currentSession.uuid);
                        this.sessions.delete(idx.id);

                        expiredSessionsToArchive.push(currentSession);
                        hasIndexChanges = true;
                        this.logger?.info(`[SessionManager] Auto-archived expired session: ${idx.id} → ${oldId}`);
                    });
                } catch (err) {
                    this.logger?.error(`[SessionManager] Failed to auto-archive session ${idx.id}:`, err);
                }
            }
        }

        if (expiredSessionsToArchive.length > 0) {
            await this.persistence.appendArchivedIndices(expiredSessionsToArchive);
        }
        if (hasIndexChanges) {
            await this.saveIndex();
        }
    }
}
