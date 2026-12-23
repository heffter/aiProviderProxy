/**
 * Local dashboard (epic AIPP-11, subtask 11.1).
 */

export {
  readHistory,
  gateContent,
  listRuns,
  getRun,
  summarize,
  HistorySummarizer,
  HISTORY_CHUNK_BYTES,
  type DashboardSummary,
  type HistoryReadOptions,
} from './data.js';

export {
  listSessions,
  sessionTimeline,
  routeOfRun,
  deadLetterView,
  type SessionSummary,
  type DeadLetterRow,
  type DeadLetterView,
} from './views.js';

export { dashboardHtml } from './html.js';
