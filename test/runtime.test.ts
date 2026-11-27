import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createModels, Type } from '@earendil-works/pi-ai';
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { defineTool, defineTask } from '@earendil-works/pi-durable';
import { openRuntime, context } from '../src/runtime.ts';
import { reportDelivery } from '../src/reports.ts';
import { Fleet, type ResolvedConfiguration, type Result } from '../src/state.ts';

export const configuration: ResolvedConfiguration = {
  role: 'general-purpose',
  model: { provider: 'faux', modelId: 'faux-1' },
  thinking: 'off',
  instructions: 'Test',
  tools: [],
  cwd: tmpdir(),
  project: tmpdir(),
  isolation: 'off',
  history: '',
};

export async function until(check: () => Promise<boolean>) {
  for (let n = 0; n < 500; n++) {
    if (await check()) return;
    await delay(10);
  }

  throw new Error('Condition timed out');
}

function gate() {
  let release!: () => void;

  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { promise, release };
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'fleet-tests-'));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const options = { directory, models, parentSession: 'parent-one' };

  return {
    directory,
    faux,
    options,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

const spawn = (id: string, background = false, config = configuration) => ({
  requestId: id,
  name: id,
  description: 'test agent',
  message: id,
  background,
  configuration: config,
});

for (const reopen of [false, true]) {
  test(`queued follow-ups settle after model failure${reopen ? ' across reopening' : ''}`, async () => {
    const f = await fixture();
    let runtime = await openRuntime(f.options);
    const entered = gate();
    const held = gate();

    try {
      f.faux.setResponses([
        async () => {
          entered.release();
          await held.promise;

          return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'active failed' });
        },
      ]);
      const initial = await runtime.start(spawn('failed', true));
      await entered.promise;

      const next = await runtime.send({
        id: 'failed',
        requestId: 'queued',
        message: 'next',
        followUp: true,
      });

      await until(async () =>
        (await runtime.harness.inspect(context)).submissions.some(
          (submission) => submission.status === 'queued',
        ),
      );
      held.release();
      assert.equal((await runtime.wait(initial)).status, 'failed');

      if (reopen) {
        await runtime.close();
        runtime = await openRuntime(f.options);
      }

      const outcome = await Promise.race([
        runtime.wait(next),
        delay(300).then(() => ({ status: 'timeout' })),
      ]);

      assert.ok(
        outcome.status === 'failed' || outcome.status === 'stopped',
        `queued outcome: ${outcome.status}`,
      );
      assert.equal((await runtime.harness.inspect(context)).submissions.length, 0);
    } finally {
      held.release();
      await runtime.close();
      await f.cleanup();
    }
  });
}

test('foreground answer completes independently of a held background follow-up and survives reopen', async () => {
  const f = await fixture();
  let runtime = await openRuntime(f.options);
  const enteredA = gate();
  const heldA = gate();
  const enteredB = gate();
  const heldB = gate();

  try {
    f.faux.setResponses([
      async () => {
        enteredA.release();
        await heldA.promise;

        return fauxAssistantMessage('answer A');
      },
      async () => {
        enteredB.release();
        await heldB.promise;

        return fauxAssistantMessage('answer B');
      },
    ]);
    const first = await runtime.start(spawn('owner', false));
    await enteredA.promise;
    const next = await runtime.send({ id: 'owner', requestId: 'B', message: 'B', followUp: true });
    await until(async () =>
      (await runtime.harness.inspect(context)).submissions.some(
        (submission) => submission.status === 'queued',
      ),
    );
    heldA.release();
    await enteredB.promise;

    const answer = await Promise.race([
      runtime.wait(first),
      delay(300).then(() => ({ status: 'timeout', text: '' })),
    ]);

    assert.deepEqual(answer, { status: 'completed', text: 'answer A' });
    heldB.release();
    assert.deepEqual(await runtime.wait(next), { status: 'completed', text: 'answer B' });
    await runtime.close();
    runtime = await openRuntime(f.options);
    assert.deepEqual(await runtime.wait(first), answer);
    assert.equal((await runtime.get('owner')).result?.text, 'answer B');
  } finally {
    heldA.release();
    heldB.release();
    await runtime.close();
    await f.cleanup();
  }
});

test('result-only cancellation releases Durable waiters and abort listeners without cancelling work', async () => {
  const f = await fixture();
  const runtime = await openRuntime(f.options);
  const entered = gate();
  const held = gate();

  try {
    f.faux.setResponses([
      async () => {
        entered.release();
        await held.promise;

        return fauxAssistantMessage('eventual');
      },
    ]);
    const task = await runtime.start(spawn('wait-only', true));
    await entered.promise;

    for (let n = 0; n < 5; n++) {
      const controller = new AbortController();
      const waiting = runtime.waitResult(task, controller.signal);
      const rejected = assert.rejects(waiting, { name: 'AbortError' });
      await delay(5);
      controller.abort();
      await rejected;
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal((await runtime.harness.getTask(task, context))?.abortRequested, false);
    }

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(runtime.waitResult(task, aborted.signal), { name: 'AbortError' });
    const success = new AbortController();
    const waiting = runtime.waitResult(task, success.signal);
    held.release();
    assert.deepEqual(await waiting, { status: 'completed', text: 'eventual' });
    assert.equal(getEventListeners(success.signal, 'abort').length, 0);
  } finally {
    held.release();
    await runtime.close();
    await f.cleanup();
  }
});

test('successful follow-ups keep FIFO ordering under independent conversation ownership', async () => {
  const f = await fixture();
  const runtime = await openRuntime(f.options);
  const entered = gate();
  const held = gate();

  try {
    f.faux.setResponses([
      async () => {
        entered.release();
        await held.promise;

        return fauxAssistantMessage('A');
      },
      (request) => {
        assert.equal(request.messages.at(-1)?.content, 'B');

        return fauxAssistantMessage('B');
      },
      (request) => {
        assert.equal(request.messages.at(-1)?.content, 'C');

        return fauxAssistantMessage('C');
      },
    ]);
    const first = await runtime.start(spawn('ordered'));
    await entered.promise;

    const second = await runtime.send({
      id: 'ordered',
      requestId: 'B',
      message: 'B',
      followUp: true,
    });

    await until(async () =>
      (await runtime.harness.inspect(context)).submissions.some(
        (submission) => submission.status === 'queued',
      ),
    );

    const third = await runtime.send({
      id: 'ordered',
      requestId: 'C',
      message: 'C',
      followUp: true,
    });

    await until(
      async () =>
        (await runtime.harness.inspect(context)).submissions.filter(
          (submission) => submission.status === 'queued',
        ).length === 2,
    );
    held.release();
    assert.equal((await runtime.wait(first)).text, 'A');
    assert.equal((await runtime.wait(second)).text, 'B');
    assert.equal((await runtime.wait(third)).text, 'C');
  } finally {
    held.release();
    await runtime.close();
    await f.cleanup();
  }
});

test('foreground actual answer, stable child ownership, result persistence, and exclusive parent scope', async () => {
  const f = await fixture();
  let runtime = await openRuntime(f.options);

  try {
    f.faux.setResponses([fauxAssistantMessage('real final answer')]);
    const task = await runtime.start(spawn('one'));
    assert.deepEqual(await runtime.wait(task), { status: 'completed', text: 'real final answer' });
    const first = await runtime.get('one');
    assert.equal(await runtime.start(spawn('one')), task);
    await assert.rejects(openRuntime(f.options), /Another runtime owns/);
    await runtime.close();
    runtime = await openRuntime(f.options);
    assert.equal((await runtime.get('one')).conversationId, first.conversationId);
    assert.equal((await runtime.get('one')).result?.text, 'real final answer');
    const other = await openRuntime({ ...f.options, parentSession: 'other' });
    assert.equal(Object.keys((await other.snapshot())!.agents).length, 0);
    await other.close();
  } finally {
    await runtime.close();
    await f.cleanup();
  }
});

test('background success and failure outbox, busy-parent queuing, reconciliation and ordinary deduplication', async () => {
  const f = await fixture();
  let runtime = await openRuntime(f.options);
  const seen = new Set<string>();
  const queued: string[] = [];
  let idle = false;

  try {
    f.faux.setResponses([
      fauxAssistantMessage('background answer'),
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'provider rejected' }),
    ]);
    await runtime.wait(await runtime.start(spawn('ok', true)));
    const failure = await runtime.wait(await runtime.start(spawn('bad', true)));
    assert.equal(failure.status, 'failed');

    const parent = {
      seen: () => seen,
      send: (reports: { report: { id: string } }[]) => {
        for (const { report } of reports) {
          queued.push(report.id);

          if (idle) seen.add(report.id);
        }
      },
    };

    const delivery = reportDelivery(runtime, parent);
    await delivery.flush();
    await delivery.flush();
    assert.equal(queued.length, 2);
    assert.equal(
      Object.values((await runtime.snapshot())!.outbox).filter(
        (report) => report.state === 'pending',
      ).length,
      2,
    );
    await delivery.close();
    await runtime.close();
    runtime = await openRuntime(f.options);
    idle = true;
    const reopened = reportDelivery(runtime, parent);
    await reopened.flush();
    await reopened.flush();
    assert.equal(
      Object.values((await runtime.snapshot())!.outbox).filter(
        (report) => report.state === 'delivered',
      ).length,
      2,
    );
    await reopened.settled();
    assert.equal(queued.length, 4);
    await reopened.close();
  } finally {
    await runtime.close();
    await f.cleanup();
  }
});

test('Esc aborts foreground ownership but leaves background running; stop cancels tools and queued inputs, then permits continuation', async () => {
  const f = await fixture();
  let calls = 0;
  let aborted = 0;

  const blocked = defineTool({
    name: 'block',
    description: 'wait',
    parameters: Type.Object({}),
    replay: 'unsafe',
    execute: async (_args, _api, ctx) => {
      calls++;

      try {
        await delay(60000, undefined, { signal: ctx.abortSignal });
      } catch (error) {
        aborted++;
        throw error;
      }

      return {};
    },
  });

  const runtime = await openRuntime({ ...f.options, extraTools: [blocked] });

  try {
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('block', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('block', {}), { stopReason: 'toolUse' }),
    ]);

    const foreground = await runtime.start(
      spawn('fg', false, { ...configuration, tools: ['block'] }),
    );

    const background = await runtime.start(
      spawn('bg', true, { ...configuration, tools: ['block'] }),
    );

    await until(async () => calls === 2);

    const foregroundFollow = await runtime.send({
      id: 'fg',
      requestId: 'fg-follow',
      message: 'queued',
      followUp: true,
    });

    await until(async () =>
      (await runtime.harness.inspect(context)).submissions.some(
        (submission) => submission.status === 'queued',
      ),
    );
    const controller = new AbortController();
    const waiting = runtime.wait(foreground, controller.signal);
    controller.abort();
    assert.equal((await waiting).status, 'stopped');
    assert.equal((await runtime.wait(foregroundFollow)).status, 'stopped');
    assert.equal(aborted, 1);

    const follow = await runtime.send({
      id: 'bg',
      requestId: 'bg-follow',
      message: 'queued',
      followUp: true,
    });

    await runtime.stop('bg');
    assert.equal((await runtime.wait(background)).status, 'stopped');
    assert.equal((await runtime.wait(follow)).status, 'stopped');
    assert.equal(aborted, 2);
    f.faux.setResponses([fauxAssistantMessage('continued')]);

    const next = await runtime.send({
      id: 'bg',
      requestId: 'continue',
      message: 'continue',
      followUp: true,
    });

    assert.equal((await runtime.wait(next)).text, 'continued');
    const child = await runtime.conversation(await runtime.get('bg'));
    assert.ok(
      (await child.context((await import('../src/runtime.ts')).context)).entries.length > 0,
    );
  } finally {
    await runtime.close();
    await f.cleanup();
  }
});

test('close pauses pending child; reopen does not rerun interrupted unsafe tools', async () => {
  const f = await fixture();
  let calls = 0;

  const unsafe = defineTool({
    name: 'unsafe',
    description: 'side effect',
    parameters: Type.Object({}),
    replay: 'unsafe',
    execute: async (_args, _api, ctx) => {
      calls++;
      await delay(60000, undefined, { signal: ctx.abortSignal });

      return {};
    },
  });

  const options = { ...f.options, extraTools: [unsafe] };
  let runtime = await openRuntime(options);

  try {
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('unsafe', {}), { stopReason: 'toolUse' }),
    ]);

    const task = await runtime.start(
      spawn('recover', true, { ...configuration, tools: ['unsafe'] }),
    );

    await until(async () => calls === 1);
    const childId = (await runtime.get('recover')).conversationId;
    await runtime.close();
    f.faux.setResponses([
      (request) => {
        assert.ok(
          request.messages.some((message) => message.role === 'toolResult' && message.isError),
        );

        return fauxAssistantMessage('interruption acknowledged');
      },
    ]);
    runtime = await openRuntime(options);
    assert.equal((await runtime.get('recover')).conversationId, childId);
    assert.equal((await runtime.wait(task)).text, 'interruption acknowledged');
    assert.equal(calls, 1);
    assert.equal(Object.values((await runtime.snapshot())!.outbox).length, 1);
  } finally {
    await runtime.close();
    await f.cleanup();
  }
});

test('fault reconciliation reports a transient commit failure and processes later events', async () => {
  const f = await fixture();
  const errors: string[] = [];

  const runtime = await openRuntime({
    ...f.options,
    onError: (error) => errors.push(error.message),
  });

  try {
    f.faux.setResponses([fauxAssistantMessage('initial')]);
    await runtime.wait(await runtime.start(spawn('fault-retry', true)));

    const malformed = defineTask<{ agentId: string }, { phase: 'deliver' }, Result>({
      name: 'durable-subagents.runner',
      version: 1,
      initial: () => ({ phase: 'deliver' }),
      phases: {
        deliver: async () => {
          throw new Error('Registered Runner should execute');
        },
      },
      abort: (_task, active, ctx) =>
        active.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
    });

    const commit = runtime.root.commit.bind(runtime.root);
    let fail = true;
    runtime.root.commit = async (change, ctx) => {
      if (fail) {
        fail = false;
        throw new Error('transient reconciliation');
      }

      return commit(change, ctx);
    };

    const fault = () =>
      commit(async (tx) => {
        const id = await tx.createTask(
          malformed,
          { agentId: 'missing-agent' },
          { ownership: { kind: 'conversation' }, background: true },
        );

        const record = (await tx.doc(Fleet, runtime.root.id)).agents['fault-retry']!;
        record.tasks.push(id);
        delete record.finishedAt;

        return id;
      }, context);

    const first = await fault();
    await until(async () => errors.length === 1);
    assert.deepEqual(errors, ['transient reconciliation']);
    const second = await fault();
    await until(async () => {
      const outbox = (await runtime.snapshot())!.outbox;

      return !!outbox[`agent-fault:${first}`] && !!outbox[`agent-fault:${second}`];
    });
    assert.equal((await runtime.get('fault-retry')).result?.status, 'failed');
    assert.deepEqual(errors, ['transient reconciliation']);
  } finally {
    await runtime.close();
    await f.cleanup();
  }
});

test('faulted Runner receipts update the fleet and produce a deduplicated recoverable failure report', async () => {
  const f = await fixture();
  let runtime = await openRuntime(f.options);

  try {
    f.faux.setResponses([fauxAssistantMessage('initial')]);
    await runtime.wait(await runtime.start(spawn('fault', true)));

    const malformed = defineTask<{ agentId: string }, { phase: 'deliver' }, Result>({
      name: 'durable-subagents.runner',
      version: 1,
      initial: () => ({ phase: 'deliver' }),
      phases: {
        deliver: async () => {
          throw new Error('The registered real Runner must execute instead');
        },
      },
      abort: (_task, active, ctx) =>
        active.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
    });

    const task = await runtime.root.commit(async (tx) => {
      const id = await tx.createTask(
        malformed,
        { agentId: 'missing-agent' },
        { ownership: { kind: 'conversation' }, background: true },
      );

      const record = (await tx.doc(Fleet, runtime.root.id)).agents.fault!;
      record.tasks.push(id);
      delete record.finishedAt;

      return id;
    }, context);

    await until(async () =>
      Object.values((await runtime.snapshot())!.outbox).some(
        (report) => report.id === `agent-fault:${task}`,
      ),
    );
    const record = await runtime.get('fault');
    assert.equal(record.result?.status, 'failed');
    assert.match(record.result!.text, /Missing agent missing-agent/);
    assert.ok(record.finishedAt);
    const receipt = await runtime.harness.getTask(task, context);
    assert.equal(receipt?.state.outcome?.status, 'faulted');
    await runtime.close();
    runtime = await openRuntime(f.options);
    assert.equal((await runtime.get('fault')).result?.status, 'failed');
    assert.equal(
      Object.values((await runtime.snapshot())!.outbox).filter(
        (report) => report.id === `agent-fault:${task}`,
      ).length,
      1,
    );
  } finally {
    await runtime.close();
    await f.cleanup();
  }
});
