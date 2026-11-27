import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createAgentSessionRuntime,
  createAgentSessionServices,
  createAgentSessionFromServices,
  ModelRuntime,
  SettingsManager,
  SessionManager,
  type CreateAgentSessionRuntimeFactory,
} from '@earendil-works/pi-coding-agent';
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';

async function until(check: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await delay(10);
  }

  throw new Error('SDK condition timed out');
}

async function fixture(
  options: {
    allowWrites?: boolean;
    agents?: Record<string, string>;
    projectAgents?: Record<string, string>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'extension-test-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;

  for (const [location, agents] of [
    ['agents', options.agents],
    [join('.pi', 'agents'), options.projectAgents],
  ] as const) {
    if (!agents) continue;
    await mkdir(join(directory, location), { recursive: true });

    for (const [name, content] of Object.entries(agents))
      await writeFile(join(directory, location, `${name}.md`), content);
  }

  const faux = fauxProvider();

  const models = await ModelRuntime.create({
    authPath: join(directory, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
  });

  models.registerNativeProvider(faux.provider);

  const create: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    agentDir,
    sessionManager,
    sessionStartEvent,
  }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: models,
      settingsManager: SettingsManager.inMemory({
        defaultThinkingLevel: 'off',
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: [fileURLToPath(new URL('../src/extension.ts', import.meta.url))],
      },
    });

    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: faux.getModel(),
        thinkingLevel: 'off',
        tools: [
          'Agent',
          'get_subagent_result',
          'steer_subagent',
          'stop_subagent',
          'cleanup_subagent_worktree',
        ],
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };

  const sessionManager = SessionManager.create(directory, join(directory, 'sessions'));

  if (options.allowWrites !== false)
    sessionManager.appendCustomEntry('durable-subagents.policy', { allowWrites: true });

  const runtime = await createAgentSessionRuntime(create, {
    cwd: directory,
    agentDir: directory,
    sessionManager,
  });

  const errors: string[] = [];

  const bind = async () => {
    await runtime.session.bindExtensions({
      mode: 'json',
      onError: (error) => errors.push(error.error),
    });
  };

  await bind();

  return {
    directory,
    faux,
    runtime,
    bind,
    errors,
    cleanup: async () => {
      await runtime.dispose();

      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('isolated real Pi loader has one implementation, foreground answer, strict legacy rejection, reload and session-scoped retrieval', async () => {
  const f = await fixture();

  try {
    const expected = [
      'Agent',
      'get_subagent_result',
      'steer_subagent',
      'stop_subagent',
      'cleanup_subagent_worktree',
    ];

    assert.deepEqual(f.runtime.session.getActiveToolNames().sort(), expected.sort());
    f.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('Agent', {
          prompt: 'task',
          description: 'task',
          name: 'worker',
          run_in_background: false,
        }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('child actual answer'),
      (request) => {
        assert.ok(JSON.stringify(request.messages).includes('child actual answer'));

        return fauxAssistantMessage('parent done');
      },
    ]);
    await f.runtime.session.prompt('Delegate foreground');
    assert.equal(f.runtime.session.getLastAssistantText(), 'parent done');
    await f.runtime.session.reload();
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('get_subagent_result', { agent_id: 'worker' }), {
        stopReason: 'toolUse',
      }),
      (request) => {
        assert.ok(JSON.stringify(request.messages).includes('child actual answer'));

        return fauxAssistantMessage('retrieved');
      },
    ]);
    await f.runtime.session.prompt('Retrieve after reload');
    assert.equal(f.runtime.session.getLastAssistantText(), 'retrieved');
    f.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('Agent', { prompt: 'task', description: 'task', schedule: '5m' }),
        { stopReason: 'toolUse' },
      ),
      (request) => {
        assert.ok(
          request.messages.some((message) => message.role === 'toolResult' && message.isError),
        );

        return fauxAssistantMessage('unsupported field rejected');
      },
    ]);
    await f.runtime.session.prompt('Reject legacy schedule');
    const original = f.runtime.session.sessionFile!;
    await f.runtime.newSession();
    await f.bind();
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('get_subagent_result', { agent_id: 'worker' }), {
        stopReason: 'toolUse',
      }),
      (request) => {
        assert.ok(
          request.messages.some((message) => message.role === 'toolResult' && message.isError),
        );

        return fauxAssistantMessage('separate parent');
      },
    ]);
    await f.runtime.session.prompt('Other parent cannot retrieve worker');
    await f.runtime.switchSession(original);
    await f.bind();
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('get_subagent_result', { agent_id: 'worker' }), {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('resumed original parent'),
    ]);
    await f.runtime.session.prompt('Original parent can retrieve');
    assert.deepEqual(f.errors, []);
    assert.ok(!f.runtime.diagnostics.some((diagnostic) => diagnostic.type === 'error'));
  } finally {
    await f.cleanup();
  }
});

test('write-capable subagents are blocked without session authorization while read-only roles run', async () => {
  const f = await fixture({ allowWrites: false });

  try {
    f.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('Agent', {
          prompt: 'child task',
          description: 'blocked child',
          name: 'blocked',
          run_in_background: false,
        }),
        { stopReason: 'toolUse' },
      ),
      (request) => {
        assert.ok(
          request.messages.some(
            (message) =>
              message.role === 'toolResult' &&
              message.isError &&
              JSON.stringify(message).includes('implement on'),
          ),
        );

        return fauxAssistantMessage('parent implemented');
      },
      fauxAssistantMessage(
        fauxToolCall('Agent', {
          prompt: 'inspect files',
          description: 'read-only child',
          subagent_type: 'Explore',
          name: 'scout',
          run_in_background: false,
        }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('scout answer'),
      (request) => {
        assert.ok(JSON.stringify(request.messages).includes('scout answer'));

        return fauxAssistantMessage('parent done');
      },
    ]);
    await f.runtime.session.prompt('Delegate write work');
    assert.equal(f.runtime.session.getLastAssistantText(), 'parent implemented');
    await f.runtime.session.prompt('Delegate read-only work');
    assert.equal(f.runtime.session.getLastAssistantText(), 'parent done');
    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});

test('cancelling result retrieval releases the wait without stopping the background child', async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;

  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  try {
    const ctx = f.runtime.session.extensionRunner.createToolContext('retrieval', undefined);
    const launch = f.runtime.session.getToolDefinition('Agent')!;
    f.faux.setResponses([
      async () => {
        entered();
        await held;

        return fauxAssistantMessage('eventual result');
      },
      fauxAssistantMessage('report handled'),
    ]);
    await launch.execute(
      'retrieval-child',
      { prompt: 'task', description: 'task', name: 'retrieval-child' },
      undefined,
      undefined,
      ctx,
    );
    await ready;
    const retrieve = f.runtime.session.getToolDefinition('get_subagent_result')!;
    const controller = new AbortController();

    const waiting = retrieve.execute(
      'wait',
      { agent_id: 'retrieval-child', wait: true },
      controller.signal,
      undefined,
      ctx,
    );

    const outcome = waiting.then(
      () => 'completed',
      (error) => (error instanceof Error ? error.name : String(error)),
    );

    await delay(20);
    controller.abort();
    assert.equal(await Promise.race([outcome, delay(300).then(() => 'timeout')]), 'AbortError');

    const running = await retrieve.execute(
      'check',
      { agent_id: 'retrieval-child' },
      undefined,
      undefined,
      ctx,
    );

    assert.match(JSON.stringify(running), /running/);
    release();

    const result = await retrieve.execute(
      'later',
      { agent_id: 'retrieval-child', wait: true },
      undefined,
      undefined,
      ctx,
    );

    assert.match(JSON.stringify(result), /eventual result/);
    assert.deepEqual(f.errors, []);
  } finally {
    release();
    await f.cleanup();
  }
});

test('resume and idle steering authorize saved write tools after a role becomes read-only and reopening', async () => {
  const f = await fixture({ projectAgents: { writer: '---\ntools: [write]\n---\nWrite.' } });

  try {
    f.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('Agent', {
          prompt: 'task',
          description: 'task',
          name: 'writer',
          subagent_type: 'writer',
          run_in_background: false,
        }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('initial answer'),
      fauxAssistantMessage('created'),
    ]);
    await f.runtime.session.prompt('Create writer');
    await f.runtime.session.prompt('/agents implement off');
    await writeFile(
      join(f.directory, '.pi', 'agents', 'writer.md'),
      '---\ntools: [read]\n---\nRead.',
    );

    for (const reload of [false, true]) {
      if (reload) await f.runtime.session.reload();

      for (const [tool, args] of [
        [
          'Agent',
          {
            resume: 'writer',
            prompt: 'continue',
            description: 'continue',
            run_in_background: false,
          },
        ],
        ['steer_subagent', { agent_id: 'writer', message: 'continue' }],
      ] as const) {
        f.faux.setResponses([
          fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: 'toolUse' }),
          (request) => {
            const latest = request.messages
              .filter((message) => message.role === 'toolResult')
              .at(-1);

            assert.ok(latest && latest.isError && JSON.stringify(latest).includes('implement on'));

            return fauxAssistantMessage('denied');
          },
        ]);
        await f.runtime.session.prompt('Continue writer');
        assert.equal(f.runtime.session.getLastAssistantText(), 'denied');
      }
    }

    await f.runtime.session.prompt('/agents implement on');
    f.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('Agent', {
          resume: 'writer',
          prompt: 'continue',
          description: 'continue',
          run_in_background: false,
        }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('authorized continuation'),
      fauxAssistantMessage('continued'),
    ]);
    await f.runtime.session.prompt('Continue authorized');
    assert.equal(f.runtime.session.getLastAssistantText(), 'continued');
    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});

test('authorization choices distinguish one call from persisted session approval', async () => {
  const f = await fixture({ allowWrites: false });

  try {
    const runner = f.runtime.session.extensionRunner;
    let selection: string | undefined = 'Allow once';
    let prompts = 0;
    runner.setUIContext(
      {
        ...runner.getUIContext(),
        select: async () => {
          prompts++;

          return selection;
        },
      },
      'rpc',
    );

    const event = {
      type: 'tool_call',
      toolName: 'Agent',
      toolCallId: 'approval',
      input: {},
    } as const;

    assert.equal(await runner.emitToolCall(event), undefined);
    selection = 'Deny';
    assert.equal((await runner.emitToolCall(event))?.block, true);
    selection = 'Allow for this session';
    assert.equal(await runner.emitToolCall(event), undefined);
    selection = 'Deny';
    assert.equal(await runner.emitToolCall(event), undefined);
    assert.equal(prompts, 3);
    await f.runtime.session.reload();
    assert.equal(await f.runtime.session.extensionRunner.emitToolCall(event), undefined);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});

test('turning authorization off neither stops an active writer nor revokes its saved tools', async () => {
  const f = await fixture();
  let entered!: () => void;
  let release!: () => void;

  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  try {
    const runner = f.runtime.session.extensionRunner;
    const ctx = runner.createToolContext('active-writer', undefined);
    f.faux.setResponses([
      async () => {
        entered();
        await held;

        return fauxAssistantMessage(
          fauxToolCall('write', { path: 'retained.txt', content: 'retained tools' }),
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage('written'),
      fauxAssistantMessage('report handled'),
    ]);
    await f.runtime.session
      .getToolDefinition('Agent')!
      .execute(
        'active-writer',
        { prompt: 'write', description: 'write', name: 'active-writer' },
        undefined,
        undefined,
        ctx,
      );
    await ready;
    await f.runtime.session.prompt('/agents implement off');
    assert.equal(
      (
        await runner.emitToolCall({
          type: 'tool_call',
          toolName: 'steer_subagent',
          toolCallId: 'denied-steer',
          input: { agent_id: 'active-writer' },
        })
      )?.block,
      true,
    );
    release();

    const result = await f.runtime.session
      .getToolDefinition('get_subagent_result')!
      .execute('written', { agent_id: 'active-writer', wait: true }, undefined, undefined, ctx);

    assert.match(JSON.stringify(result), /written/);
    assert.equal(await readFile(join(f.directory, 'retained.txt'), 'utf8'), 'retained tools');
    assert.deepEqual(f.errors, []);
  } finally {
    release();
    await f.cleanup();
  }
});

test('trusted personal and approved project provenance survives role removal and reopening', async () => {
  const f = await fixture({
    allowWrites: false,
    agents: { personal: '---\ntools: [write]\n---\nPersonal.' },
    projectAgents: { approved: '---\ntools: [edit]\napproved: true\n---\nApproved.' },
  });

  try {
    for (const role of ['personal', 'approved']) {
      f.faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall('Agent', {
            prompt: 'task',
            description: 'task',
            name: role,
            subagent_type: role,
            run_in_background: false,
          }),
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('trusted answer'),
        fauxAssistantMessage('created'),
      ]);
      await f.runtime.session.prompt('Create trusted writer');
      assert.equal(f.runtime.session.getLastAssistantText(), 'created');
    }

    await rm(join(f.directory, 'agents', 'personal.md'));
    await rm(join(f.directory, '.pi', 'agents', 'approved.md'));
    await f.runtime.session.reload();

    for (const name of ['personal', 'approved']) {
      const runner = f.runtime.session.extensionRunner;
      assert.equal(
        await runner.emitToolCall({
          type: 'tool_call',
          toolName: 'Agent',
          toolCallId: `resume-${name}`,
          input: { resume: name },
        }),
        undefined,
      );
      assert.equal(
        await runner.emitToolCall({
          type: 'tool_call',
          toolName: 'steer_subagent',
          toolCallId: `steer-${name}`,
          input: { agent_id: name },
        }),
        undefined,
      );
    }

    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});

test('tree navigation restores branch authorization and keeps the decision after reload', async () => {
  const f = await fixture();

  try {
    const manager = f.runtime.session.sessionManager;
    const allowed = manager.getLeafId()!;
    await f.runtime.session.prompt('/agents implement off');
    const denied = manager.getLeafId()!;

    for (const [target, permit, reload] of [
      [allowed, true, false],
      [denied, false, false],
      [allowed, true, true],
      [denied, false, true],
    ] as const) {
      const runner = f.runtime.session.extensionRunner;
      let footer: string | undefined;
      runner.setUIContext(
        {
          ...runner.getUIContext(),
          setStatus: (_key, value) => {
            footer = value;
          },
        },
        'rpc',
      );
      await f.runtime.session.navigateTree(target);
      assert.equal(footer, permit ? 'subagents: writes allowed' : undefined);

      if (reload) await f.runtime.session.reload();
      const name = `tree-${permit}-${reload}`;
      f.faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall('Agent', {
            prompt: 'task',
            description: 'task',
            name,
            run_in_background: false,
          }),
          { stopReason: 'toolUse' },
        ),
        (request) => {
          if (!permit) {
            assert.ok(
              request.messages.some(
                (message) =>
                  message.role === 'toolResult' &&
                  message.isError &&
                  JSON.stringify(message).includes('implement on'),
              ),
            );
          }

          return fauxAssistantMessage(permit ? 'child answer' : 'denied');
        },
        fauxAssistantMessage('allowed'),
      ]);
      await f.runtime.session.prompt('Delegate');
      assert.equal(f.runtime.session.getLastAssistantText(), permit ? 'allowed' : 'denied');
    }

    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});

test('background reports reach real idle SDK parent and queue behind a busy turn', async () => {
  const f = await fixture();
  let release!: () => void;
  let childReady!: () => void;

  const ready = new Promise<void>((resolve) => {
    childReady = resolve;
  });

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  try {
    let reportCount = 0;
    f.runtime.session.subscribe((event) => {
      if (
        event.type === 'message_end' &&
        event.message.role === 'custom' &&
        event.message.customType === 'durable-subagent-result'
      )
        reportCount++;
    });
    f.faux.setResponses(
      Array.from({ length: 20 }, () => async (request) => {
        const last = request.messages.findLast((message) => message.role !== 'system');
        const text = JSON.stringify(last);
        const instructions = JSON.stringify(request.messages);

        if (instructions.includes('Complete the assigned task.')) {
          childReady();
          await held;

          return fauxAssistantMessage('background actual answer');
        }

        if (text.includes('Start background'))
          return fauxAssistantMessage(
            fauxToolCall('Agent', {
              prompt: 'child task',
              description: 'background child',
              name: 'background',
            }),
            { stopReason: 'toolUse' },
          );

        if (text.includes('Busy parent')) {
          release();
          await delay(100);

          return fauxAssistantMessage('busy turn finished');
        }

        return fauxAssistantMessage('parent acknowledged');
      }),
    );
    await f.runtime.session.prompt('Start background');
    await ready;
    assert.equal(reportCount, 0);
    await f.runtime.session.prompt('Busy parent');
    await until(() => reportCount === 1 && !f.runtime.session.isStreaming);
    const messages = f.runtime.session.messages;

    const report = messages.findIndex(
      (message) => message.role === 'custom' && message.customType === 'durable-subagent-result',
    );

    const finish = messages.findIndex(
      (message) =>
        message.role === 'assistant' &&
        JSON.stringify(message.content).includes('busy turn finished'),
    );

    assert.ok(report > finish);
    await f.runtime.session.reload();
    await delay(50);
    assert.equal(reportCount, 1);
    assert.deepEqual(f.errors, []);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('real SDK Esc cancels a foreground child but not a background child; failure reports reach an idle parent', async () => {
  const f = await fixture();
  let releaseBackground!: () => void;
  let releaseFailure!: () => void;

  const backgroundGate = new Promise<void>((resolve) => {
    releaseBackground = resolve;
  });

  const failureGate = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });

  let foregroundStarted = false;
  let backgroundStarted = false;
  let failureStarted = false;
  let foregroundAborted = false;
  const reports: string[] = [];

  try {
    f.runtime.session.subscribe((event) => {
      if (
        event.type === 'message_end' &&
        event.message.role === 'custom' &&
        event.message.customType === 'durable-subagent-result'
      )
        reports.push(JSON.stringify(event.message));
    });
    f.faux.setResponses(
      Array.from({ length: 30 }, () => async (request, options) => {
        const text = JSON.stringify(
          request.messages.findLast((message) => message.role !== 'system'),
        );

        if (JSON.stringify(request.messages).includes('Complete the assigned task.')) {
          if (text.includes('fg work')) {
            foregroundStarted = true;

            try {
              await delay(60000, undefined, { signal: options?.signal });
            } catch (error) {
              foregroundAborted = true;
              throw error;
            }

            return fauxAssistantMessage('unexpected foreground answer');
          }

          if (text.includes('bad work')) {
            failureStarted = true;
            await failureGate;

            return fauxAssistantMessage('', {
              stopReason: 'error',
              errorMessage: 'expected failure',
            });
          }

          backgroundStarted = true;
          await backgroundGate;

          return fauxAssistantMessage('background survived');
        }

        if (text.includes('Launch bg'))
          return fauxAssistantMessage(
            fauxToolCall('Agent', { prompt: 'bg work', description: 'bg', name: 'bg' }),
            { stopReason: 'toolUse' },
          );

        if (text.includes('Launch fg'))
          return fauxAssistantMessage(
            fauxToolCall('Agent', {
              prompt: 'fg work',
              description: 'fg',
              name: 'fg',
              run_in_background: false,
            }),
            { stopReason: 'toolUse' },
          );

        if (text.includes('Launch failure'))
          return fauxAssistantMessage(
            fauxToolCall('Agent', { prompt: 'bad work', description: 'failure', name: 'bad' }),
            { stopReason: 'toolUse' },
          );

        return fauxAssistantMessage('acknowledged');
      }),
    );
    await f.runtime.session.prompt('Launch bg');
    await until(() => backgroundStarted);
    const foreground = f.runtime.session.prompt('Launch fg');
    await until(() => foregroundStarted);
    await f.runtime.session.abort();
    await foreground;
    assert.equal(foregroundAborted, true);
    assert.equal(reports.length, 0);
    releaseBackground();
    await until(
      () =>
        reports.some((report) => report.includes('background survived')) &&
        !f.runtime.session.isStreaming,
    );
    await f.runtime.session.prompt('Launch failure');
    await until(() => failureStarted);
    assert.equal(f.runtime.session.isStreaming, false);
    releaseFailure();
    await until(
      () => reports.some((report) => report.includes('failed')) && !f.runtime.session.isStreaming,
    );
    assert.equal(reports.length, 2);
    assert.deepEqual(f.errors, []);
  } finally {
    releaseBackground?.();
    releaseFailure?.();
    await f.cleanup();
  }
});

test('Agent tool advertises discovered role descriptions and delegation guidelines', async () => {
  const f = await fixture({
    agents: {
      auditor: '---\nname: auditor\ndescription: Audit authentication code\n---\nAudit.',
    },
  });

  try {
    const definition = f.runtime.session.getToolDefinition('Agent');

    assert.ok(definition);
    assert.match(definition.description, /- general-purpose: Research and implementation\./);
    assert.match(definition.description, /- Explore: Locate files, symbols, and references\./);
    assert.match(
      definition.description,
      /- Plan: Design implementation plans with affected files, risks, and validation\./,
    );
    assert.match(definition.description, /- auditor: Audit authentication code/);
    assert.match(
      definition.description,
      /implement changes in the parent unless the user asks for a subagent\./,
    );
    assert.equal(
      definition.promptSnippet,
      'Launch a persistent Durable child for investigation or a delegated task',
    );
    assert.deepEqual(definition.promptGuidelines, [
      'When the target is known, use a direct tool such as read, grep, or bash. Reserve Agent for open-ended search or a task that matches a role.',
      'Never delegate understanding. Do not ask a child to implement "based on the findings." Reach the conclusion yourself, then implement in the parent or hand the child the specific change with paths and line numbers.',
      "Trust but verify. A child's summary describes intent, not outcome. Before reporting delegated code as done, inspect the changed files, the worktree status, or the transcript.",
    ]);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});

test('session start rebuilds the Agent description from the session cwd', async () => {
  const f = await fixture({
    projectAgents: {
      'project-reader':
        '---\nname: project-reader\ndescription: Read project files\ntools: [read]\n---\nRead.',
    },
  });

  try {
    const declared = f.runtime.session.state.tools.find((tool) => tool.name === 'Agent');

    assert.ok(declared);
    assert.match(declared.description, /- project-reader: Read project files/);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});

test('/agents model and thinking set session defaults, persist with --save, and rank below role frontmatter', async () => {
  const f = await fixture({
    agents: {
      pinned: '---\nname: pinned\nmodel: faux/faux-1\nthinking: off\ntools: [read]\n---\nPinned.',
    },
  });

  try {
    const runner = f.runtime.session.extensionRunner;
    const notices: string[] = [];
    const footers: (string | undefined)[] = [];
    const answers: string[] = [];
    runner.setUIContext(
      {
        ...runner.getUIContext(),
        notify: (message: string) => notices.push(message),
        select: async (_title: string, options: string[]) => {
          const answer = answers.shift();

          assert.ok(answer && options.includes(answer), `unexpected option ${answer}`);

          return answer;
        },
        setStatus: (key: string, value: string | undefined) => {
          if (key === 'durable-subagents-status') footers.push(value);
        },
      },
      'rpc',
    );
    const command = (input: string) => f.runtime.session.prompt(`/agents ${input}`);

    // The fixture authorizes writes, so that footer segment always precedes the model setting.
    const expected = (settings?: string) =>
      `subagents: writes allowed${settings ? ` · ${settings}` : ''}`;

    const childModels: string[] = [];

    const config = async (role: string) => {
      f.faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall('Agent', {
            prompt: 'task',
            description: 'task',
            subagent_type: role,
            run_in_background: false,
          }),
          { stopReason: 'toolUse' },
        ),
        (_request, _options, _state, model) => {
          childModels.push(`${model.provider}/${model.id}`);

          return fauxAssistantMessage('child answer');
        },
        fauxAssistantMessage('parent done'),
      ]);
      await f.runtime.session.prompt('Delegate');

      return f.runtime.session.getLastAssistantText();
    };

    await command('model faux/faux-1');
    assert.match(notices.at(-1)!, /model faux\/faux-1/);
    assert.equal(footers.at(-1), expected('model faux/faux-1'));
    await command('thinking off');
    assert.equal(footers.at(-1), expected('model faux/faux-1, thinking off'));
    assert.equal(await config('general-purpose'), 'parent done');
    // The setting reaches the child itself, not only the launch call.
    assert.equal(childModels.at(-1), 'faux/faux-1');
    // Command failures surface through the extension error channel, not as prompt rejections.
    await command('model not/a-model');
    assert.match(f.errors.at(-1)!, /Unknown or ambiguous model/);
    await command('thinking extreme');
    assert.match(f.errors.at(-1)!, /Unsupported thinking level/);
    assert.equal(footers.at(-1), expected('model faux/faux-1, thinking off'));
    await command('model reset');
    assert.equal(footers.at(-1), expected('thinking off'));
    await command('model faux/faux-1 --save');
    assert.match(notices.at(-1)!, /\(saved\)/);
    assert.deepEqual(
      JSON.parse(await readFile(join(f.directory, 'durable-subagents', 'config.json'), 'utf8')),
      { model: 'faux/faux-1' },
    );
    await f.runtime.session.reload();
    assert.equal(footers.at(-1), expected('model faux/faux-1, thinking off'));
    // `reset` clears the session override, so the saved default still applies.
    await command('model reset');
    assert.equal(footers.at(-1), expected('model faux/faux-1, thinking off'));
    assert.deepEqual(
      JSON.parse(await readFile(join(f.directory, 'durable-subagents', 'config.json'), 'utf8')),
      { model: 'faux/faux-1' },
    );
    // The bare command fails in a UI-less context but must not reach the saved file.
    const before = f.errors.length;
    await command('model reset --save');
    assert.equal(f.errors.length, before, 'AFTER-RESET-SAVE ' + JSON.stringify(f.errors));
    assert.equal(
      await readFile(join(f.directory, 'durable-subagents', 'config.json'), 'utf8'),
      '{}\n',
    );
    await command('model faux/faux-1');
    assert.equal(await config('pinned'), 'parent done');
    // The picker offers available models plus a reset row, then the thinking levels.
    answers.push('faux/faux-1', 'Reset to defaults');
    await command('config');
    assert.equal(footers.at(-1), expected('model faux/faux-1, thinking off'));
    // Only the two rejected values errored; every other command succeeded.
    assert.deepEqual(f.errors, [
      'Unknown or ambiguous model not/a-model. Use provider/modelId from /agents config.',
      'Unsupported thinking level: extreme',
      'Usage: /agents model [MODEL|reset] [--save], /agents thinking [LEVEL|reset] [--save], /agents config',
    ]);
  } finally {
    await f.cleanup();
  }
});

test('reports that finish while the parent is busy reach it as one message, one turn', async () => {
  const f = await fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;

  try {
    const reports: string[] = [];
    f.runtime.session.subscribe((event) => {
      if (
        event.type === 'message_end' &&
        event.message.role === 'custom' &&
        event.message.customType === 'durable-subagent-result'
      )
        reports.push(JSON.stringify(event.message.content));
    });
    let parentTurns = 0;
    f.faux.setResponses(
      Array.from({ length: 30 }, () => async (request) => {
        const text = JSON.stringify(
          request.messages.findLast((message) => message.role !== 'system'),
        );

        if (JSON.stringify(request.messages).includes('Complete the assigned task.')) {
          started++;
          await held;

          return fauxAssistantMessage(`answer from ${text.match(/task (\d)/)?.[1]}`);
        }

        parentTurns++;

        if (text.includes('Start five'))
          return fauxAssistantMessage(
            [0, 1, 2, 3, 4].map((i) =>
              fauxToolCall('Agent', {
                prompt: `child task ${i}`,
                description: `child ${i}`,
                name: `child-${i}`,
              }),
            ),
            { stopReason: 'toolUse' },
          );

        if (text.includes('Busy parent')) {
          release();
          await delay(300);

          return fauxAssistantMessage('busy turn finished');
        }

        return fauxAssistantMessage('parent acknowledged');
      }),
    );
    await f.runtime.session.prompt('Start five');
    await until(() => started === 5);
    parentTurns = 0;
    await f.runtime.session.prompt('Busy parent');
    await until(() => reports.length >= 1 && !f.runtime.session.isStreaming);
    await delay(1000);
    assert.equal(reports.length, 1, 'one message for the five reports');
    for (const i of [0, 1, 2, 3, 4]) assert.match(reports[0]!, new RegExp(`child-${i}`));
    assert.equal(parentTurns, 2, 'the busy turn and one turn for the reports');
    assert.deepEqual(f.errors, []);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('a result fetched with get_subagent_result is not announced again', async () => {
  const f = await fixture();

  try {
    let reports = 0;
    f.runtime.session.subscribe((event) => {
      if (
        event.type === 'message_end' &&
        event.message.role === 'custom' &&
        event.message.customType === 'durable-subagent-result'
      )
        reports++;
    });
    f.faux.setResponses(
      Array.from({ length: 20 }, () => async (request) => {
        const text = JSON.stringify(
          request.messages.findLast((message) => message.role !== 'system'),
        );

        if (JSON.stringify(request.messages).includes('Complete the assigned task.'))
          return fauxAssistantMessage('the child answer');

        if (text.includes('Start one'))
          return fauxAssistantMessage(
            fauxToolCall('Agent', { prompt: 'child task', description: 'child', name: 'fetched' }),
            { stopReason: 'toolUse' },
          );

        if (text.includes('Started fetched') || text.includes('fetched'))
          if (!text.includes('the child answer'))
            return fauxAssistantMessage(
              fauxToolCall('get_subagent_result', { agent_id: 'fetched', wait: true }),
              {
                stopReason: 'toolUse',
              },
            );

        return fauxAssistantMessage('got it');
      }),
    );
    await f.runtime.session.prompt('Start one');
    await until(() => !f.runtime.session.isStreaming);
    await delay(1500);
    const fetched = f.runtime.session.messages.some(
      (message) =>
        message.role === 'toolResult' &&
        JSON.stringify(message.content).includes('the child answer'),
    );
    assert.ok(fetched, 'the parent fetched the result');
    assert.equal(reports, 0, 'no notice for a fetched result');
    assert.deepEqual(f.errors, []);
  } finally {
    await f.cleanup();
  }
});
