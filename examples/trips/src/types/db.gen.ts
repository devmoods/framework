/**
 * TypeScript definitions for database tables
 * Auto-generated from database schema
 */

/**
 * Expenses table interface
 */
export interface Expenses {
  /** id */
  id: string;
  /** trip_id */
  trip_id: string;
  /** title */
  title: string;
  /** amount */
  amount: number;
  /** paid_by_id */
  paid_by_id: string;
  /** shared_by */
  shared_by: string[];
  /** spent_on */
  spent_on: string;
  /** created_by */
  created_by: string | null;
  /** created_at */
  created_at: Date;
  /** updated_at */
  updated_at: Date;
  /** deleted_at */
  deleted_at: Date | null;
}

/**
 * Items table interface
 */
export interface Items {
  /** id */
  id: string;
  /** trip_id */
  trip_id: string;
  /** name */
  name: string;
  /** category */
  category: string;
  /** quantity */
  quantity: number;
  /** assignee_id */
  assignee_id: string | null;
  /** packed */
  packed: boolean;
  /** created_by */
  created_by: string | null;
  /** created_at */
  created_at: Date;
  /** updated_at */
  updated_at: Date;
  /** deleted_at */
  deleted_at: Date | null;
}

/**
 * Plans table interface
 */
export interface Plans {
  /** id */
  id: string;
  /** trip_id */
  trip_id: string;
  /** day */
  day: string;
  /** time */
  time: string | null;
  /** title */
  title: string;
  /** note */
  note: string;
  /** created_by */
  created_by: string | null;
  /** created_at */
  created_at: Date;
  /** updated_at */
  updated_at: Date;
  /** deleted_at */
  deleted_at: Date | null;
}

/**
 * Sync_engine_changes table interface
 */
export interface Sync_engine_changes {
  /** space_id */
  space_id: string;
  /** entity */
  entity: string;
  /** entity_id */
  entity_id: string;
  /** revision */
  revision: string;
  /** deleted */
  deleted: boolean;
}

/**
 * Sync_engine_operations table interface
 */
export interface Sync_engine_operations {
  /** space_id */
  space_id: string;
  /** operation_id */
  operation_id: string;
  /** created_at */
  created_at: Date;
}

/**
 * Sync_engine_spaces table interface
 */
export interface Sync_engine_spaces {
  /** space_id */
  space_id: string;
  /** revision */
  revision: string;
  /** epoch */
  epoch: number;
}

/**
 * Trip_invites table interface
 */
export interface Trip_invites {
  /** token_hash */
  token_hash: string;
  /** trip_id */
  trip_id: string;
  /** created_by */
  created_by: string;
  /** expires_at */
  expires_at: Date;
}

/**
 * Trip_members table interface
 */
export interface Trip_members {
  /** trip_id */
  trip_id: string;
  /** user_id */
  user_id: string;
  /** role */
  role: string;
  /** joined_at */
  joined_at: Date;
}

/**
 * Trips table interface
 */
export interface Trips {
  /** id */
  id: string;
  /** trip_id */
  trip_id: string;
  /** name */
  name: string;
  /** destination */
  destination: string;
  /** starts_on */
  starts_on: string | null;
  /** ends_on */
  ends_on: string | null;
  /** created_by */
  created_by: string | null;
  /** created_at */
  created_at: Date;
  /** updated_at */
  updated_at: Date;
  /** deleted_at */
  deleted_at: Date | null;
}

/**
 * Users table interface
 */
export interface Users {
  /** id */
  id: string;
  /** name */
  name: string;
  /** email */
  email: string;
  /** last_login_at */
  last_login_at: Date | null;
  /** created_at */
  created_at: Date;
  /** updated_at */
  updated_at: Date;
}

/**
 * Database schema interface
 * Maps table names to their respective interfaces
 */
export interface DB {
  expenses: Expenses;
  items: Items;
  plans: Plans;
  sync_engine_changes: Sync_engine_changes;
  sync_engine_operations: Sync_engine_operations;
  sync_engine_spaces: Sync_engine_spaces;
  trip_invites: Trip_invites;
  trip_members: Trip_members;
  trips: Trips;
  users: Users;
}
