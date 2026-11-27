import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { observeAgent, type AgentSnapshot } from './observe.ts';
import type { Runtime } from './runtime.ts';
import { activity, stats, status } from './ui.ts';

/** How often a changing subagent is written at most. */
const THROTTLE_MS = 250;
/** How soon a failed write, or a subagent that could not be followed, is tried again. */
const RETRY_MS = 2000;

/** The fleet summary Pi GPUI's Subagents panel lists. */
export function fleetSummary(parentSession: string, snapshots: readonly AgentSnapshot[]) {
  return {
    version: 1,
    parentSession,
    updatedAt: Date.now(),
    agents: [...snapshots]
      .sort((a, b) => a.record.startedAt - b.record.startedAt)
      .map((snapshot) => ({
        id: snapshot.record.id,
        name: snapshot.record.name,
        description: snapshot.record.description,
        role: snapshot.record.configuration.role,
        model: `${snapshot.record.configuration.model.provider}/${snapshot.record.configuration.model.modelId}`,
        status: status(snapshot),
        activity: activity(snapshot),
        stats: stats(snapshot),
        startedAt: snapshot.record.startedAt,
        finishedAt: snapshot.record.finishedAt,
        result: snapshot.record.result,
      })),
  };
}

/** One subagent's conversation as pi messages, plus the answer in progress. */
export function agentTranscript(snapshot: AgentSnapshot) {
  return {
    version: 1,
    id: snapshot.record.id,
    name: snapshot.record.name,
    status: status(snapshot),
    messages: snapshot.entries.flatMap((entry) => entry.model ?? []),
    streaming: snapshot.live.run ? (snapshot.live.generation?.message ?? null) : null,
  };
}

function writeJson(path: string, value: unknown) {
  const staged = `${path}.${process.pid}.tmp`;
  writeFileSync(staged, JSON.stringify(value));
  renameSync(staged, path); // one step: a reader never sees half a file
}

/**
 * Publishes the fleet for Pi GPUI, which runs pi in RPC mode where the
 * terminal overview and inspector cannot show. Active only when the app sets
 * PI_GPUI_SUBAGENTS_DIR. Writes <dir>/<session id>/fleet.json and
 * agents/<agent id>.json on every change (throttled), and removes them when
 * closed: they are a view of the database, rebuilt on the next start.
 */
export async function publishForGpui(
  runtime: Runtime,
  parentSession: string,
  root = process.env.PI_GPUI_SUBAGENTS_DIR,
) {
  if (!root) return undefined;
  const folder = join(root, parentSession.replace(/[^A-Za-z0-9_.-]/g, '_'));
  const agentsFolder = join(folder, 'agents');
  mkdirSync(agentsFolder, { recursive: true });

  const snapshots = new Map<string, AgentSnapshot>();
  const observers = new Map<string, () => Promise<void>>();
  const dirty = new Set<string>();
  let fleetDirty = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  // Errors are reported once per kind, not on every retry.
  const reported = new Set<string>();
  const report = (what: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (reported.has(`${what}: ${message}`)) return;
    reported.add(`${what}: ${message}`);
    runtime.reportError(new Error(`Pi GPUI publisher, ${what}: ${message}`));
  };

  const flush = () => {
    timer = undefined;
    if (closed) return;
    // Each file on its own: one failed write (a busy file on Windows) must
    // not hold back the others; it stays dirty and is written next time.
    for (const id of [...dirty]) {
      const snapshot = snapshots.get(id);
      try {
        if (snapshot)
          writeJson(
            join(agentsFolder, `${id.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`),
            agentTranscript(snapshot),
          );
        dirty.delete(id);
      } catch (error) {
        report(`writing ${id}`, error);
      }
    }
    if (fleetDirty) {
      try {
        writeJson(join(folder, 'fleet.json'), fleetSummary(parentSession, [...snapshots.values()]));
        fleetDirty = false;
      } catch (error) {
        report('writing the fleet', error);
      }
    }
    if (dirty.size || fleetDirty) schedule(RETRY_MS);
  };

  const schedule = (wait = THROTTLE_MS) => {
    if (!timer && !closed) timer = setTimeout(flush, wait);
  };

  /** Starts following one subagent; true when it worked. */
  const follow = async (id: string) => {
    try {
      const dispose = await observeAgent(runtime, id, (snapshot) => {
        if (closed) return;
        snapshots.set(id, snapshot);
        dirty.add(id);
        fleetDirty = true;
        schedule();
      });
      if (closed) await dispose();
      else observers.set(id, dispose);
      return true;
    } catch (error) {
      report(`following ${id}`, error);
      return false;
    }
  };

  let work = Promise.resolve();
  let retry: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    const attempt = work.then(async () => {
      if (closed) return;
      const fleet = await runtime.snapshot();
      const pending = Object.values(fleet?.agents ?? {}).filter(
        (agent) => !observers.has(agent.id),
      );
      // Each subagent on its own: one that cannot be followed right now (a
      // busy database while many subagents write) must not block the rest.
      const results = await Promise.all(pending.map((agent) => follow(agent.id)));
      if (results.includes(false) && !retry && !closed) {
        retry = setTimeout(() => {
          retry = undefined;
          void refresh().catch(runtime.reportError);
        }, RETRY_MS);
      }
      schedule();
    });
    work = attempt.catch(() => {});
    return attempt;
  };

  const offFleet = await runtime.subscribe(() => {
    void refresh().catch(runtime.reportError);
  });
  await refresh();
  flush();

  return async () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    if (retry) clearTimeout(retry);
    offFleet();
    await work;
    await Promise.all([...observers.values()].map((dispose) => dispose()));
    rmSync(folder, { recursive: true, force: true });
  };
}
