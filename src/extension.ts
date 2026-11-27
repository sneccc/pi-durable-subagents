import { join } from 'node:path';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { LiveDoc } from '@earendil-works/pi-durable';
import { modelsFromPi } from './models.ts';
import { context, openRuntime, type Runtime } from './runtime.ts';
import { loadRoles, resolveConfiguration, thinking, thoughts } from './configuration.ts';
import {
  policyEntrySchema,
  policyEntryType,
  requiresWriteAuthorization,
  requiresSavedWriteAuthorization,
} from './policy.ts';
import { reportDelivery } from './reports.ts';
import {
  describeSettings,
  effectiveSettings,
  readSavedSettings,
  settingsEntrySchema,
  settingsEntryType,
  writeSavedSettings,
  type ModelSettings,
  type SettingsEntry,
} from './settings.ts';
import { worktreeServices } from './worktrees.ts';
import { createFleetUI, type FleetUI } from './ui.ts';
import { publishForGpui } from './gpui.ts';
import type { AgentRecord, Result } from './state.ts';

const reportDetails = Type.Object({
  reportId: Type.String(),
  reportIds: Type.Optional(Type.Array(Type.String())),
});

/** How long delivery waits after a change, so near-simultaneous reports go out together. */
const REPORT_PAUSE_MS = 500;

const steerCall = Type.Object({ agent_id: Type.String() });

const agentCall = Type.Object({
  subagent_type: Type.Optional(Type.String()),
  resume: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
});

function reportIds(ctx: ExtensionContext): Set<string> {
  const ids = new Set<string>();

  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom_message' || entry.customType !== 'durable-subagent-result') continue;
    const details: unknown = entry.details;

    if (!Check(reportDetails, details)) continue;
    ids.add(details.reportId);
    for (const id of details.reportIds ?? []) ids.add(id);
  }

  return ids;
}

function response(result: Result, agent: AgentRecord) {
  const worktree = agent.worktree
    ? `\nWorktree retained: ${agent.worktree.path}\nBranch: ${agent.worktree.branch}\nBase: ${agent.worktree.baseCommit}\nChanged files:\n${agent.changedFiles || 'none'}`
    : '';

  return {
    content: [{ type: 'text' as const, text: result.text + worktree }],
    details: {
      agent_id: agent.id,
      name: agent.name,
      conversation_id: agent.conversationId,
      status: result.status,
      worktree: agent.worktree,
    },
    isError: result.status !== 'completed',
  };
}

const agentGuidelines = [
  'When the target is known, use a direct tool such as read, grep, or bash. Reserve Agent for open-ended search or a task that matches a role.',
  'Never delegate understanding. Do not ask a child to implement "based on the findings." Reach the conclusion yourself, then implement in the parent or hand the child the specific change with paths and line numbers.',
  "Trust but verify. A child's summary describes intent, not outcome. Before reporting delegated code as done, inspect the changed files, the worktree status, or the transcript.",
];

const fallbackRoles = ['general-purpose', 'Explore', 'Plan'].map((name) => `- ${name}`).join('\n');

function roleLines(project: string): string {
  try {
    return [...loadRoles(project).values()]
      .map((role) => `- ${role.name}: ${role.description}`)
      .join('\n');
  } catch {
    // A malformed role file must not stop the extension from loading; the role fails when selected.
    return fallbackRoles;
  }
}

function agentDescription(project: string): string {
  return [
    'Delegate to a persistent Durable child. Prefer read-only roles for investigation and review, and implement changes in the parent unless the user asks for a subagent. Write-capable roles require explicit user authorization.',
    '',
    'Roles:',
    roleLines(project),
    '',
    'Custom roles come from .pi/agents or the user agent directory and override same-name built-ins. Background is the default; foreground waits and is cancelled by parent Esc. Prompts must be self-contained; pass inherit_context to supply the parent conversation. Explore and Plan have no write/edit tools, but their shell access is prompt-restricted, not sandboxed. No MCP, workflows, scheduling, nested delegation, or legacy isolated/max_turns fields. Worktree isolation starts from recorded HEAD without parent uncommitted changes.',
  ].join('\n');
}

export default function durableSubagents(pi: ExtensionAPI) {
  let runtime: Runtime | undefined;
  let ui: FleetUI | undefined;
  let delivery: ReturnType<typeof reportDelivery> | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopPublishing: (() => Promise<void>) | undefined;
  let initializing: Promise<void> | undefined;
  let allowWriteChildren = false;
  let sessionSettings: SettingsEntry = {};
  let savedSettings: ModelSettings = {};
  let project = process.cwd();

  const failures = (message: string, ctx: ExtensionContext) => ctx.ui.notify(message, 'error');

  const close = async () => {
    await initializing;
    unsubscribe?.();
    unsubscribe = undefined;

    try {
      await stopPublishing?.();
      stopPublishing = undefined;
      await ui?.dispose();
      ui = undefined;
      await delivery?.close();
      delivery = undefined;
    } finally {
      await runtime?.close();
      runtime = undefined;
    }
  };

  const initialize = async (ctx: ExtensionContext) => {
    if (runtime) return;

    if (initializing) return initializing;
    initializing = (async () => {
      const directory = join(getAgentDir(), 'durable-subagents');
      runtime = await openRuntime({
        directory,
        parentSession: ctx.sessionManager.getSessionId(),
        models: modelsFromPi(ctx.modelRegistry),
        onError: (error) => failures(error.message, ctx),
        isolation: worktreeServices(directory, ctx.sessionManager.getSessionId()),
      });
      const active = runtime;
      delivery = reportDelivery(active, {
        seen: () => reportIds(ctx),
        busy: () => !ctx.isIdle(),
        send: (reports) => {
          // One message for all reports that are ready, so the parent spends
          // one turn on them; long answers are cut so the batch stays small.
          const limit =
            reports.length === 1 ? 4000 : Math.max(600, Math.floor(16000 / reports.length));
          const content = reports
            .map(({ report, name }) => {
              const worktree = report.worktree
                ? `\nWorktree retained: ${report.worktree.path}\nBranch: ${report.worktree.branch}\nBase: ${report.worktree.baseCommit}\nChanged files:\n${report.changedFiles?.slice(0, 1000) || 'none'}`
                : '';

              return `[subagent ${name} ${report.result.status}; report ${report.id}]\n${report.result.text.slice(0, limit)}${report.result.text.length > limit ? '\nFull answer is available with get_subagent_result or /agents.' : ''}${worktree}`;
            })
            .join('\n\n');

          pi.sendMessage(
            {
              customType: 'durable-subagent-result',
              content,
              display: true,
              details: {
                reportId: reports[0]!.report.id,
                reportIds: reports.map(({ report }) => report.id),
                agentId: reports[0]!.report.agentId,
                status: reports[0]!.report.result.status,
              },
            },
            { triggerTurn: true, deliverAs: 'followUp' },
          );
        },
      });
      const currentDelivery = delivery;
      // Subagents that finish close together are delivered together.
      let pause: ReturnType<typeof setTimeout> | undefined;
      unsubscribe = await active.subscribe(() => {
        if (pause) return;
        pause = setTimeout(() => {
          pause = undefined;
          void currentDelivery
            .flush()
            .catch((error) =>
              failures(error instanceof Error ? error.message : String(error), ctx),
            );
        }, REPORT_PAUSE_MS);
      });
      const stopSubscription = unsubscribe;
      unsubscribe = () => {
        if (pause) clearTimeout(pause);
        stopSubscription();
      };

      if (ctx.mode === 'tui') ui = await createFleetUI(active, ctx);
      // Pi GPUI (RPC mode) shows the fleet in its own panel.
      stopPublishing = await publishForGpui(active, ctx.sessionManager.getSessionId());
      await currentDelivery.flush();
    })();

    try {
      await initializing;
    } finally {
      initializing = undefined;
    }
  };

  const ready = async (ctx: ExtensionContext) => {
    await initialize(ctx);

    if (!runtime) throw new Error('Durable runtime is unavailable');

    return runtime;
  };

  const resumedAgent = async (ctx: ExtensionContext, id: string) => {
    try {
      return await (await ready(ctx)).get(id);
    } catch {
      return undefined;
    }
  };

  const writePolicyReason = (role: string) =>
    `Subagent role "${role}" can write files and was not authorized. Implement the work in the parent, or ask the user to run /agents implement on to allow write-capable subagents for this session.`;

  const subagentSettings = () => effectiveSettings(sessionSettings, savedSettings);

  const showStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;

    const settings = subagentSettings();

    const parts = [
      allowWriteChildren ? 'writes allowed' : undefined,
      settings.model || settings.thinking ? describeSettings(settings) : undefined,
    ].filter(Boolean);

    ctx.ui.setStatus(
      'durable-subagents-status',
      parts.length ? `subagents: ${parts.join(' · ')}` : undefined,
    );
  };

  const restoreSettings = (ctx: ExtensionContext) => {
    sessionSettings = {};

    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== 'custom' || entry.customType !== settingsEntryType) continue;

      if (Check(settingsEntrySchema, entry.data)) sessionSettings = entry.data;
    }

    const saved = readSavedSettings(getAgentDir());

    savedSettings = saved.settings;

    if (saved.error) failures(saved.error, ctx);
    showStatus(ctx);
  };

  const updateSettings = (change: SettingsEntry, ctx: ExtensionContext, persist: boolean) => {
    sessionSettings = { ...sessionSettings, ...change };
    pi.appendEntry(settingsEntryType, sessionSettings);

    if (persist) {
      const merged = { ...savedSettings };

      if (change.model !== undefined) {
        if (change.model === null) delete merged.model;
        else merged.model = change.model;
      }

      if (change.thinking !== undefined) {
        if (change.thinking === null) delete merged.thinking;
        else merged.thinking = change.thinking;
      }

      writeSavedSettings(getAgentDir(), merged);
      savedSettings = merged;
    }

    showStatus(ctx);

    return subagentSettings();
  };

  const restoreWritePolicy = (ctx: ExtensionContext) => {
    allowWriteChildren = false;

    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== 'custom' || entry.customType !== policyEntryType) continue;

      if (Check(policyEntrySchema, entry.data)) allowWriteChildren = entry.data.allowWrites;
    }

    showStatus(ctx);
  };

  const setWritePolicy = (allow: boolean, ctx: ExtensionContext) => {
    allowWriteChildren = allow;
    pi.appendEntry(policyEntryType, { allowWrites: allow });
    showStatus(ctx);
  };

  pi.on('session_start', async (_event, ctx) => {
    project = ctx.cwd;
    await close();
    restoreWritePolicy(ctx);
    restoreSettings(ctx);
    await initialize(ctx);
    pi.setActiveTools(pi.getActiveTools());
  });
  pi.on('session_tree', (_event, ctx) => {
    restoreWritePolicy(ctx);
    restoreSettings(ctx);
  });
  pi.on('session_shutdown', close);
  pi.on('message_end', async () => {
    await delivery?.flush();
  });
  pi.on('agent_settled', async () => {
    await delivery?.settled();
  });

  pi.on('tool_call', async (event, ctx) => {
    if (allowWriteChildren || (event.toolName !== 'Agent' && event.toolName !== 'steer_subagent'))
      return;

    const input = event.input;
    let requires = false;
    let label = '';
    let description = '';

    if (event.toolName === 'steer_subagent') {
      if (!Check(steerCall, input)) return;
      const agent = await resumedAgent(ctx, input.agent_id);

      if (!agent) return;
      requires = requiresSavedWriteAuthorization(agent.configuration);
      label = agent.configuration.role;
    } else {
      if (!Check(agentCall, input)) return;
      description = input.description ?? '';

      if (input.resume) {
        const agent = await resumedAgent(ctx, input.resume);

        if (!agent) return;
        requires = requiresSavedWriteAuthorization(agent.configuration);
        label = agent.configuration.role;
      } else {
        const role = loadRoles(ctx.cwd, getAgentDir()).get(
          input.subagent_type ?? 'general-purpose',
        );

        if (!role) return;
        requires = requiresWriteAuthorization(role);
        label = role.name;
      }
    }

    if (!requires) return;

    if (!ctx.hasUI) return { block: true, reason: writePolicyReason(label) };
    const once = 'Allow once';
    const session = 'Allow for this session';

    const choice = await ctx.ui.select(
      `Subagent "${label}" can write files.${description ? `\n${description}` : ''}`,
      [once, session, 'Deny'],
    );

    if (choice === once) return;

    if (choice === session) {
      setWritePolicy(true, ctx);

      return;
    }

    return { block: true, reason: writePolicyReason(label) };
  });

  pi.registerTool({
    name: 'Agent',
    label: 'Agent',
    description: agentDescription(project),
    promptSnippet: 'Launch a persistent Durable child for investigation or a delegated task',
    promptGuidelines: agentGuidelines,
    prepareLoadout: () => ({ descriptions: { Agent: agentDescription(project) } }),
    parameters: Type.Object(
      {
        prompt: Type.String(),
        description: Type.String(),
        subagent_type: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        run_in_background: Type.Optional(Type.Boolean()),
        model: Type.Optional(Type.String()),
        thinking: Type.Optional(Type.String()),
        inherit_context: Type.Optional(Type.Boolean()),
        isolation: Type.Optional(Type.Union([Type.Literal('off'), Type.Literal('worktree')])),
        resume: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    async execute(callId, args, signal, onUpdate, ctx) {
      const active = await ready(ctx);
      const background = args.run_in_background ?? true;

      if (!background) signal?.throwIfAborted();
      const requestId = `tool:${callId}`;

      if (
        args.resume &&
        (args.model ||
          args.thinking ||
          args.isolation ||
          args.inherit_context ||
          args.subagent_type ||
          args.name)
      )
        throw new Error(
          'Resume uses the saved configuration. Model, thinking, isolation, history, type, and name cannot change.',
        );
      let task;
      let agent;

      if (args.resume) {
        agent = await active.get(args.resume);
        task = await active.send({
          id: agent.id,
          requestId,
          message: args.prompt,
          followUp: true,
          background,
        });
      } else {
        if (!ctx.model) throw new Error('Parent has no configured model');

        const configuration = await resolveConfiguration({
          project: ctx.cwd,
          role: args.subagent_type ?? 'general-purpose',
          parentModel: ctx.model,
          parentThinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
          registry: ctx.modelRegistry,
          model: args.model,
          thinking: args.thinking,
          defaults: subagentSettings(),
          isolation: args.isolation,
          history: args.inherit_context
            ? JSON.stringify(ctx.sessionManager.buildContextEntries())
            : '',
        });

        task = await active.start({
          requestId,
          name: args.name ?? `${args.subagent_type ?? 'agent'}-${callId.slice(-8)}`,
          description: args.description,
          message: args.prompt,
          configuration,
          background,
        });
        agent = await active.get(requestId);
      }

      onUpdate?.({
        content: [
          {
            type: 'text',
            text: `Started ${agent.name}${agent.worktree ? `. Worktree ${agent.worktree.path}. Parent uncommitted changes were not copied.` : ''}`,
          },
        ],
        details: {
          agent_id: agent.id,
          conversation_id: agent.conversationId,
          owner_task: agent.ownerTask,
        },
      });

      if (background)
        return {
          content: [
            {
              type: 'text',
              text: `Started ${agent.name} in the background. Agent ID: ${agent.id}${agent.worktree ? `\nWorktree: ${agent.worktree.path}\nBranch: ${agent.worktree.branch}\nParent uncommitted changes were not copied.` : ''}`,
            },
          ],
          details: { agent_id: agent.id, conversation_id: agent.conversationId },
        };
      const result = await active.wait(task, signal);

      return response(result, await active.get(agent.id));
    },
  });
  pi.registerTool({
    name: 'get_subagent_result',
    label: 'Subagent result',
    description:
      'Retrieve a Durable agent result by ID or unique name. wait waits for its latest request. verbose includes the saved conversation. Failed work returns an error, not success.',
    parameters: Type.Object(
      {
        agent_id: Type.String(),
        wait: Type.Optional(Type.Boolean()),
        verbose: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, args, signal, _update, ctx) {
      const active = await ready(ctx);
      let agent = await active.get(args.agent_id);
      const latest = agent.tasks.at(-1);

      if (args.wait && latest) {
        await active.waitResult(latest, signal);
        agent = await active.get(args.agent_id);
      }

      if (!agent.finishedAt)
        return {
          content: [{ type: 'text', text: `${agent.name} is running or queued.` }],
          details: { agent_id: agent.id, status: 'running' },
        };
      const result = response(agent.result ?? { status: 'failed', text: 'No saved result' }, agent);
      // The parent has the result now: no completion notice for it.
      for (const report of Object.values((await active.snapshot())?.outbox ?? {}))
        if (report.agentId === agent.id && report.state === 'pending')
          await active.acknowledge(report.id);

      if (args.verbose)
        result.content.push({
          type: 'text',
          text: JSON.stringify((await (await active.conversation(agent)).context(context)).entries),
        });

      return result;
    },
  });
  pi.registerTool({
    name: 'steer_subagent',
    label: 'Steer agent',
    description:
      'Send a steering message during a run, queue a follow-up with follow_up, or continue an idle child. The child retains its saved model, instructions, tools and cwd.',
    parameters: Type.Object(
      { agent_id: Type.String(), message: Type.String(), follow_up: Type.Optional(Type.Boolean()) },
      { additionalProperties: false },
    ),
    async execute(callId, args, _signal, _update, ctx) {
      const active = await ready(ctx);
      await active.send({
        id: args.agent_id,
        requestId: `steer:${callId}`,
        message: args.message,
        followUp: args.follow_up ?? false,
      });

      return {
        content: [{ type: 'text', text: `Sent to ${args.agent_id}.` }],
        details: { agent_id: args.agent_id },
      };
    },
  });
  pi.registerTool({
    name: 'stop_subagent',
    label: 'Stop agent',
    description:
      'Abort active work and queued inputs for one Durable child, retaining its conversation and worktree for inspection and continuation.',
    parameters: Type.Object({ agent_id: Type.String() }, { additionalProperties: false }),
    async execute(_callId, args, _signal, _update, ctx) {
      await (await ready(ctx)).stop(args.agent_id);

      return {
        content: [{ type: 'text', text: `Stopped ${args.agent_id}. Conversation retained.` }],
        details: { agent_id: args.agent_id },
      };
    },
  });

  const cleanup = async (id: string, path: string, ctx: ExtensionContext) => {
    const active = await ready(ctx);
    const agent = await active.get(id);

    if (!agent.worktree || agent.worktree.path !== path)
      throw new Error('Cleanup requires the exact recorded worktree path');
    const live = await active.harness.snapshot(LiveDoc, agent.conversationId, context);

    const tasks = await Promise.all(
      agent.tasks.map((task) => active.harness.getTask(task, context)),
    );

    if (live?.run || tasks.some((task) => task && task.state.status !== 'terminal'))
      throw new Error('Stop the agent and queued requests before cleanup');

    if (
      ctx.hasUI &&
      !(await ctx.ui.confirm(
        'Remove owned worktree?',
        `${path}\nBranch ${agent.worktree.branch} will be retained. Dirty work is never discarded.`,
      ))
    )
      throw new Error('Cleanup cancelled');

    return worktreeServices(
      join(getAgentDir(), 'durable-subagents'),
      ctx.sessionManager.getSessionId(),
    ).cleanup(agent.worktree);
  };

  pi.registerTool({
    name: 'cleanup_subagent_worktree',
    label: 'Clean up worktree',
    description:
      'Only after explicit user authorization: remove one clean, owned, idle worktree. Requires its exact recorded path. Refuses dirty or ignored files. Retains the branch and never commits or merges.',
    parameters: Type.Object(
      { agent_id: Type.String(), path: Type.String() },
      { additionalProperties: false },
    ),
    async execute(_callId, args, _signal, _update, ctx) {
      return {
        content: [{ type: 'text', text: await cleanup(args.agent_id, args.path, ctx) }],
        details: { agent_id: args.agent_id },
      };
    },
  });
  const modelLabel = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

  const matchModel = (requested: string, ctx: ExtensionContext) => {
    const matches = ctx.modelRegistry
      .getAll()
      .filter((model) => requested === model.id || requested === modelLabel(model));

    const model =
      matches.find((candidate) => candidate.provider === ctx.model?.provider) ??
      (matches.length === 1 ? matches[0] : undefined);

    if (!model)
      throw new Error(
        `Unknown or ambiguous model ${requested}. Use provider/modelId from /agents config.`,
      );

    return model;
  };

  const settingsUsage =
    'Usage: /agents model [MODEL|reset] [--save], /agents thinking [LEVEL|reset] [--save], /agents config';

  const setSetting = (
    key: 'model' | 'thinking',
    raw: string,
    ctx: ExtensionContext,
    persist: boolean,
  ) => {
    const value = raw === 'reset' ? null : raw;

    if (value === null) {
      const settings = updateSettings({ [key]: null }, ctx, persist);

      ctx.ui.notify(
        `Subagent ${describeSettings(settings) || 'defaults'}${persist ? ' (saved)' : ''}`,
        'info',
      );

      return;
    }

    if (key === 'model') {
      const model = matchModel(value, ctx);
      const settings = updateSettings({ model: modelLabel(model) }, ctx, persist);

      ctx.ui.notify(
        `Subagent ${describeSettings(settings) || 'defaults'}${persist ? ' (saved)' : ''}`,
        'info',
      );

      return;
    }

    thinking(value);
    const settings = updateSettings({ thinking: value }, ctx, persist);

    ctx.ui.notify(
      `Subagent ${describeSettings(settings) || 'defaults'}${persist ? ' (saved)' : ''}`,
      'info',
    );
  };

  const pickSettings = async (ctx: ExtensionContext) => {
    const available = ctx.modelRegistry.getAvailable();
    const options = available.map(modelLabel);
    const current = subagentSettings();
    const reset = 'Reset to defaults';

    if (options.length) {
      const choice = await ctx.ui.select(
        `Subagent model (currently ${current.model ?? 'default'})`,
        [...options, reset],
      );

      if (choice === undefined) return;

      if (choice === reset) {
        updateSettings({ model: null }, ctx, false);
      } else {
        const model = matchModel(choice, ctx);

        updateSettings({ model: modelLabel(model) }, ctx, false);
      }
    }

    const level = await ctx.ui.select(
      `Subagent thinking (currently ${subagentSettings().thinking ?? 'default'})`,
      [...thoughts, reset],
    );

    if (level === undefined) return;
    updateSettings({ thinking: level === reset ? null : level }, ctx, false);
    ctx.ui.notify(`Subagent ${describeSettings(subagentSettings()) || 'defaults'}`, 'info');
  };

  pi.registerCommand('agents', {
    description:
      'Durable agents for this parent session. /agents [id], /agents implement on|off, /agents model|thinking [VALUE|reset] [--save], /agents config, /agents stop ID, /agents cleanup ID PATH',
    async handler(args, ctx) {
      const input = args.trim();
      const persist = input.endsWith(' --save');
      const command = (persist ? input.slice(0, -7) : input).trim();

      if (command === 'implement on' || command === 'implement off') {
        const allow = command === 'implement on';

        setWritePolicy(allow, ctx);
        ctx.ui.notify(
          allow
            ? 'Write-capable subagents are allowed for this session'
            : 'Write-capable subagents require authorization',
          'info',
        );

        return;
      }

      if (command === 'config') {
        if (!ctx.hasUI) throw new Error(settingsUsage);
        await pickSettings(ctx);

        return;
      }

      for (const key of ['model', 'thinking'] as const) {
        if (command === key) {
          const settings = subagentSettings();

          ctx.ui.notify(
            `Subagent ${describeSettings(settings) || 'defaults'}. Set with /agents ${key} ${key === 'model' ? 'provider/modelId' : 'LEVEL'}${key === 'model' ? `\nAvailable: ${ctx.modelRegistry.getAvailable().map(modelLabel).join(', ') || 'none'}` : `\nLevels: ${thoughts.join(', ')}`}`,
            'info',
          );

          return;
        }

        if (command.startsWith(`${key} `)) {
          setSetting(key, command.slice(key.length + 1).trim(), ctx, persist);

          return;
        }
      }

      if (persist) throw new Error(settingsUsage);

      await ready(ctx);

      if (command.startsWith('stop ')) {
        await runtime!.stop(command.slice(5));
        ctx.ui.notify('Agent stopped', 'info');

        return;
      }

      if (command.startsWith('cleanup ')) {
        const split = command.indexOf(' ', 8);

        if (split < 0) throw new Error('Usage: /agents cleanup ID EXACT_PATH');
        ctx.ui.notify(
          await cleanup(command.slice(8, split), command.slice(split + 1), ctx),
          'info',
        );

        return;
      }

      if (!ui) {
        ctx.ui.notify(
          'Terminal inspector requires interactive Pi. Use get_subagent_result in other modes.',
          'info',
        );

        return;
      }

      if (command) await ui.inspect((await runtime!.get(command)).id);
      else await ui.overview();
    },
  });
  pi.registerShortcut('ctrl+alt+a', {
    description: 'Open Durable agent fleet',
    handler: async (ctx) => {
      await ready(ctx);
      await ui?.overview();
    },
  });
}
