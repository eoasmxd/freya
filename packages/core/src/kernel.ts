import { FreyaAgentExecutor } from './agent/agent-executor.js';
import { FreyaAgentService } from './agent/agent-service.js';
import { FreyaBillingService } from './billing/billing-service.js';
import { CommandBootstrapper } from './command/command-bootstrapper.js';
import { FreyaCommandRegistry } from './command/command-registry.js';
import { FreyaCommandExecutor } from './command/command-executor.js';
import { FreyaConfigManager } from './config/config-manager.js';
import { FreyaConfigSchemaRegistry } from './config/schema-registry.js';
import { FreyaConnectionManager } from './connection/connection-manager.js';
import { DefaultFreyaContext } from './context.js';
import { FreyaEventBus } from './event/event-bus.js';
import { FreyaLLMProxy } from './llm/llm-proxy.js';
import { FreyaLLMRegistry } from './llm/llm-registry.js';
import { FreyaLogger } from './logger.js';
import { FreyaPluginManager } from './plugin/plugin-manager.js';
import { FreyaPluginRegistry } from './plugin/plugin-registry.js';
import { FreyaChannelRegistry } from './channel/channel-registry.js';
import { FreyaCliChannel } from './channel/cli-channel.js';
import { FreyaWsChannel } from './channel/ws-channel.js';
import { FreyaPromptManager } from './prompt/prompt-manager.js';
import { FreyaPromptRegistry } from './prompt/prompt-registry.js';
import { FreyaSessionManager } from './session/session-manager.js';
import { FreyaSkillRegistry } from './skill/skill-registry.js';
import { FreyaToolRegistry } from './tools/tool-registry.js';
import { FreyaWebContainer } from './web/web-container.js';
import { FreyaConfigApi } from './config/config-api.js';
import { FREYA_APP } from './utils/paths.js';
import { FreyaMcpManager } from './mcp/mcp-manager.js';
import { FreyaWorkspaceManager } from './workspace/workspace-manager.js';

/**
 * Freya 核心微内核，负责协调各子系统启动与关闭
 * Freya core microkernel responsible for coordinating startup and shutdown of subsystems
 */
export class FreyaKernel {
  private context = new DefaultFreyaContext();
  private sessionManager!: FreyaSessionManager;

  private webContainer?: FreyaWebContainer;
  private wsChannel?: FreyaWsChannel;
  private cliChannel?: FreyaCliChannel;
  private pluginManager?: FreyaPluginManager;
  private billingService?: FreyaBillingService;
  private agentService?: FreyaAgentService;
  private connectionManager?: FreyaConnectionManager;
  private channelRegistry?: FreyaChannelRegistry;
  private mcpManager!: FreyaMcpManager;
  private workspaceManager?: FreyaWorkspaceManager;

  async start(): Promise<void> {
    const logger = new FreyaLogger();
    const toolRegistry = new FreyaToolRegistry();
    const skillRegistry = new FreyaSkillRegistry();
    this.workspaceManager = new FreyaWorkspaceManager(logger);
    this.sessionManager = new FreyaSessionManager(toolRegistry, skillRegistry, this.workspaceManager);
    this.context = new DefaultFreyaContext(this.sessionManager, this.workspaceManager);
    const ctx = this.context;

    ctx.logger = logger;
    ctx.logger.info('Starting Freya core service...');
    ctx.eventBus = new FreyaEventBus();

    toolRegistry.setContext(ctx);
    const configSchemaRegistry = new FreyaConfigSchemaRegistry();
    const llmRegistry = new FreyaLLMRegistry(ctx);
    const promptRegistry = new FreyaPromptRegistry(ctx);

    const commandRegistry = new FreyaCommandRegistry(ctx);
    this.channelRegistry = new FreyaChannelRegistry();
    const pluginRegistry = new FreyaPluginRegistry(toolRegistry, llmRegistry, this.channelRegistry);

    const promptManager = new FreyaPromptManager(promptRegistry, ctx);
    this.pluginManager = new FreyaPluginManager(configSchemaRegistry, commandRegistry, promptRegistry);

    await this.pluginManager.loadConfiguredPlugins(pluginRegistry, ctx);

    const configManager = new FreyaConfigManager(
      ctx,
      configSchemaRegistry,
      promptManager,
      llmRegistry,
      this.pluginManager,
      skillRegistry
    );

    configManager.registerCoreSchema();

    await configManager.loadAndInit();

    await configManager.resolveAndFreeze();
    await promptRegistry.loadKernelPrompts();
    await skillRegistry.loadSkills(ctx);

    llmRegistry.setProviders(await configManager.listProviders());

    const defaultLLM = llmRegistry.getDefault();
    if (!defaultLLM) {
      ctx.logger.warn('No available LLM configuration detected. Please configure LLM provider keys and models.default in settings to enable chat functionality.');
    }

    ctx.llm = new FreyaLLMProxy(llmRegistry, ctx);
    this.billingService = new FreyaBillingService(ctx, llmRegistry);

    this.workspaceManager.start();

    await this.sessionManager.load(ctx, promptRegistry);

    this.connectionManager = new FreyaConnectionManager(ctx.eventBus, ctx.logger);

    toolRegistry.registerBuiltinTools({
      sessionManager: this.sessionManager,
      configManager,
      skillRegistry
    });

    this.mcpManager = new FreyaMcpManager(ctx, toolRegistry, promptRegistry);
    await this.mcpManager.init();

    CommandBootstrapper.registerBuiltinCommands({
      registry: commandRegistry,
      context: ctx,
      skillRegistry,
      sessionManager: this.sessionManager,
      mcpManager: this.mcpManager
    });

    const agentExecutor = new FreyaAgentExecutor(
      ctx,
      promptRegistry,
      this.sessionManager,
      toolRegistry,
      skillRegistry
    );

    const commandExecutor = new FreyaCommandExecutor(ctx, commandRegistry);

    this.agentService = new FreyaAgentService(ctx, agentExecutor, commandExecutor, this.sessionManager, promptRegistry);

    toolRegistry.setAgentService(this.agentService);

    const webEnabled = (ctx.config as any)?.server?.enabled !== false;
    const cliEnabled = !process.argv.includes('--no-cli') && (ctx.config as any)?.cli?.enabled !== false;

    if (webEnabled) {
      this.webContainer = new FreyaWebContainer();
      ctx.http = this.webContainer;

      const configApi = new FreyaConfigApi(configManager, ctx, this.mcpManager);
      this.webContainer.registerApi('/api/config', (req, res) => configApi.handleRequest(req, res), { auth: true });
      this.webContainer.registerApi('/api/mcp/oauth/callback', this.mcpManager.createOAuthHandler(), { auth: false });

      const uiDistPath = this.webContainer.getUiDistPath(FREYA_APP);
      this.webContainer.registerStatic('/', uiDistPath, { spaFallback: true, injectLanguage: true, auth: false });

      await this.webContainer.start(ctx);
      this.mcpManager.setOAuthCallbackPort(this.webContainer.getPort());
    }

    if (this.channelRegistry) {
      if (webEnabled && this.webContainer) {
        this.wsChannel = new FreyaWsChannel(undefined, this.workspaceManager);
        this.webContainer.registerUpgrade('/ws', (req, socket, head) => {
          this.wsChannel?.handleUpgrade(req, socket, head);
        }, { auth: true });
        this.channelRegistry.register(this.wsChannel);
        await this.wsChannel.setup(ctx);
        await this.wsChannel.start(ctx);
      }

      if (cliEnabled) {
        this.cliChannel = new FreyaCliChannel();
        this.channelRegistry.register(this.cliChannel);
        await this.cliChannel.setup(ctx);
        await this.cliChannel.start(ctx);
      }
    }

    await this.pluginManager.setupAndStartAll(ctx);

    ctx.logger.info(`Freya core service started successfully. Loaded ${this.pluginManager.getLoadedPlugins().length} plugins.`);

    ctx.eventBus.on('system:exit', async () => {
      await this.stop();
      process.exit(0);
    });
  }

  async stop(): Promise<void> {
    await this.mcpManager?.stop();
    this.sessionManager?.stopAutoArchiveTimer();
    this.connectionManager?.stop();
    await this.pluginManager?.stopAll(this.context);
    await this.cliChannel?.stop(this.context);
    await this.wsChannel?.stop();
    await this.webContainer?.stop();
    this.workspaceManager?.stop();
    this.context.logger.info('Freya core service stopped.');
  }
}
