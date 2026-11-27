import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createModels } from '@earendil-works/pi-ai';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { openRuntime } from '../src/runtime.ts';
import { publishForGpui } from '../src/gpui.ts';
import type { ResolvedConfiguration } from '../src/state.ts';

async function until(check: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await delay(10);
  }
  throw new Error('condition timed out');
}

const readJson = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
};

test('publishes the fleet and each transcript for Pi GPUI, and removes them on close', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gpui-tests-'));
  const out = join(directory, 'published');
  const faux = fauxProvider({ tokensPerSecond: 400 });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = await openRuntime({ directory, models, parentSession: 'parent:1' });
  let stop: (() => Promise<void>) | undefined;

  try {
    stop = await publishForGpui(runtime, 'parent:1', out);
    assert.ok(stop, 'publishes when a folder is given');
    const folder = join(out, 'parent_1');
    await until(() => existsSync(join(folder, 'fleet.json')));
    assert.deepEqual(readJson(join(folder, 'fleet.json')).agents, []);

    const configuration: ResolvedConfiguration = {
      role: 'Explore',
      model: { provider: 'faux', modelId: 'faux-1' },
      thinking: 'off',
      tools: [],
      instructions: 'gpui test',
      cwd: directory,
      project: directory,
      isolation: 'off',
      history: '',
    };
    faux.setResponses([fauxAssistantMessage('FOUND_IT')]);
    await runtime.start({
      requestId: 'scout-1',
      name: 'auth-scout',
      description: 'find auth',
      configuration,
      message: 'look for auth',
      background: true,
    });

    await until(() => readJson(join(folder, 'fleet.json'))?.agents?.[0]?.status === 'completed');
    const agent = readJson(join(folder, 'fleet.json')).agents[0];
    assert.equal(agent.id, 'scout-1');
    assert.equal(agent.name, 'auth-scout');
    assert.equal(agent.role, 'Explore');
    assert.equal(agent.model, 'faux/faux-1');

    const transcript = join(folder, 'agents', 'scout-1.json');
    await until(() => JSON.stringify(readJson(transcript) ?? {}).includes('FOUND_IT'));
    const messages = readJson(transcript).messages;
    assert.equal(messages[0].role, 'user');
    assert.ok(JSON.stringify(messages).includes('look for auth'));

    await stop();
    stop = undefined;
    assert.equal(existsSync(folder), false, 'the published view is removed on close');
  } finally {
    await stop?.();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('publishes nothing outside Pi GPUI', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gpui-tests-'));
  const runtime = await openRuntime({ directory, models: createModels(), parentSession: 'p' });
  try {
    assert.equal(await publishForGpui(runtime, 'p', undefined), undefined);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
