import type { Runtime } from './runtime.ts';
import type { Report } from './state.ts';

export type NamedReport = { report: Report; name: string };

export type ParentReports = {
  seen: () => ReadonlySet<string>;
  /**
   * True while the parent is working. Reports wait until it is idle and then
   * go out together: pi gives each queued follow-up message its own turn, so
   * one message per report would cost the parent one turn per subagent.
   */
  busy?: () => boolean;
  /** Delivers every report that is ready, as one message. */
  send: (reports: NamedReport[]) => void | Promise<void>;
};

export function reportDelivery(runtime: Runtime, parent: ParentReports) {
  const queued = new Set<string>();
  let closing = false;
  let work = Promise.resolve();

  const flush = () => {
    const attempt = work.then(async () => {
      if (closing) return;
      const fleet = await runtime.snapshot();
      const ready: NamedReport[] = [];

      for (const report of Object.values(fleet?.outbox ?? {})) {
        if (report.state !== 'pending') continue;

        if (parent.seen().has(report.id)) {
          await runtime.acknowledge(report.id);
          queued.delete(report.id);
        } else if (!queued.has(report.id)) {
          ready.push({ report, name: fleet?.agents[report.agentId]?.name ?? report.agentId });
        }
      }

      if (!ready.length || parent.busy?.()) return;
      await parent.send(ready);
      for (const { report } of ready) queued.add(report.id);
    });

    work = attempt.catch(() => {});

    return attempt;
  };

  return {
    flush,
    settled() {
      queued.clear();

      return flush();
    },
    async close() {
      closing = true;
      await work;
      queued.clear();
    },
  };
}
