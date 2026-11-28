// Public interface of the analytics module (AD-1; epic analytics). It owns the `analytics_events`
// table: the events the Delivery API's `POST /delivery/v1/events` keeps (impressions, opens, tale
// views and clicks, with the visitor's hash only), the Management API's zone analytics read, and the
// retention of the raw events. It reaches tale groups and tales only through @taleart/server-tales.
export { migrateAnalytics } from './lib/migration';
export {
  parseAnalyticsEvent,
  recordAnalyticsEvents,
  validateAnalyticsEvents,
  type AcceptedEvent,
  type AnalyticsIngest,
  type AnalyticsIngestResult,
} from './lib/ingest';
export {
  BufferedEventSink,
  DirectEventSink,
  EventBufferFullError,
  eventSinkFromEnv,
  type BufferedEventSinkOptions,
  type EventSink,
} from './lib/event-sink';
export { zoneAnalytics, periodStart } from './lib/metrics';
export {
  purgeAnalyticsEvents,
  purgePartitionedAnalyticsEvents,
  retainAnalyticsEvents,
  type PartitionedRetentionResult,
} from './lib/retention';
export {
  backfillStep,
  ensureMonthPartitions,
  eventsLayout,
  monthOf,
  maintainEventPartitions,
  monthTotals,
  type BackfillOptions,
  type BackfillPoint,
  type BackfillResult,
  type BackfillState,
  type EventsLayout,
  type MonthTotals,
} from './lib/partitioning';
export { visitorHash } from './lib/visitor';
