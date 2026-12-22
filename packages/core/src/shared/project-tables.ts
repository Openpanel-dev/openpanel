import { TABLE_NAMES } from './ch-tables';

export interface ProjectTable {
  name: string;
  isMaterializedView: boolean;
  /** Columns that tie a row to one person. Empty when none does. */
  personColumns: {
    profileId?: string;
    sessionId?: string;
    /** An array that holds the ids of several people. */
    profileIds?: string;
  };
}

/**
 * Tables a migration replaced but kept until the operator drops them, so an
 * install may or may not still have them.
 */
export const MIGRATION_COPIES: readonly ProjectTable[] = [
  {
    name: 'events_20251123',
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id', sessionId: 'session_id' },
  },
  {
    name: 'sessions_20251123',
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id', sessionId: 'id' },
  },
  {
    name: 'sessions_20261019',
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id', sessionId: 'id' },
  },
  {
    name: 'profiles_20260504',
    isMaterializedView: false,
    personColumns: { profileId: 'id' },
  },
];

/**
 * Every ClickHouse table that holds rows of a project. Tables that are copied
 * into others come first, so a copy that runs during a deletion has nothing
 * left to bring back.
 */
export const PROJECT_TABLES: readonly ProjectTable[] = [
  ...MIGRATION_COPIES,
  {
    name: TABLE_NAMES.events_imports,
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id', sessionId: 'session_id' },
  },
  {
    name: TABLE_NAMES.events,
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id', sessionId: 'session_id' },
  },
  {
    name: TABLE_NAMES.sessions,
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id', sessionId: 'id' },
  },
  {
    name: TABLE_NAMES.session_replay_chunks,
    isMaterializedView: false,
    personColumns: { sessionId: 'session_id' },
  },
  {
    name: TABLE_NAMES.ai_events,
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id', sessionId: 'session_id' },
  },
  {
    name: TABLE_NAMES.profiles,
    isMaterializedView: false,
    personColumns: { profileId: 'id' },
  },
  {
    name: TABLE_NAMES.alias,
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id' },
  },
  {
    name: TABLE_NAMES.cohort_members,
    isMaterializedView: false,
    personColumns: { profileId: 'profile_id' },
  },
  {
    name: TABLE_NAMES.cohort_metadata,
    isMaterializedView: false,
    personColumns: { profileIds: 'sample_profiles' },
  },
  {
    name: TABLE_NAMES.groups,
    isMaterializedView: false,
    personColumns: {},
  },
  {
    name: TABLE_NAMES.events_bots,
    isMaterializedView: false,
    personColumns: {},
  },
  {
    name: TABLE_NAMES.gsc_daily,
    isMaterializedView: false,
    personColumns: {},
  },
  {
    name: TABLE_NAMES.gsc_pages_daily,
    isMaterializedView: false,
    personColumns: {},
  },
  {
    name: TABLE_NAMES.gsc_queries_daily,
    isMaterializedView: false,
    personColumns: {},
  },
  {
    name: TABLE_NAMES.cohort_events_mv,
    isMaterializedView: true,
    personColumns: { profileId: 'profile_id' },
  },
  {
    name: TABLE_NAMES.event_profile_summary_mv,
    isMaterializedView: true,
    personColumns: { profileId: 'profile_id' },
  },
  {
    name: TABLE_NAMES.event_property_profile_summary_mv,
    isMaterializedView: true,
    personColumns: { profileId: 'profile_id' },
  },
  // Its `profile_id` is a uniqState: a count, not a readable id.
  {
    name: TABLE_NAMES.dau_mv,
    isMaterializedView: true,
    personColumns: {},
  },
  {
    name: TABLE_NAMES.event_names_mv,
    isMaterializedView: true,
    personColumns: {},
  },
  // No id column, but a property value can itself be personal, like an email.
  {
    name: TABLE_NAMES.event_property_values_mv,
    isMaterializedView: true,
    personColumns: {},
  },
];

/** The other `TABLE_NAMES`, each with the reason a deletion skips it. */
export const TABLES_WITHOUT_PROJECT_DATA: Readonly<Record<string, string>> = {
  [TABLE_NAMES.self_hosting]: 'instance usage per domain, has no project_id',
  [TABLE_NAMES.profile_event_summary_mv]: 'dropped by migration 24',
  [TABLE_NAMES.profile_event_property_summary_mv]: 'dropped by migration 24',
};
