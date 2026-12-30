import { runStylePipeline } from "./bridge";
import type { StylePipelineOptions, StylePipelineProgress, StylePipelineReport } from "./bridge";

export type StyleBatch = { options: StylePipelineOptions; report: StylePipelineReport };

/** Keep the original palette, options and file order across consecutive retries. */
export async function retryStyleBatch(batch: StyleBatch, progress: (value: StylePipelineProgress) => void) {
  const { options, report } = batch;
  const failures = new Set(report.entries.filter(entry => !entry.success).map(entry => entry.input));
  const retry = report.retry.filter(item => failures.has(item.input));
  if (!retry.length) return report;
  const attempt = await runStylePipeline(options, undefined, retry, progress);
  const updated = new Map(attempt.entries.map(entry => [entry.input, entry]));
  const entries = report.entries.map(entry => entry.success ? entry : updated.get(entry.input) ?? entry);
  const failed = entries.filter(entry => !entry.success).length;
  return { ...report, entries, failed, succeeded: entries.length - failed, retry: attempt.retry };
}
