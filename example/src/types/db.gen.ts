/**
 * TypeScript definitions for database tables
 * Auto-generated from database schema
 * Generated on: 2025-08-31T08:37:42.365Z
 */


/**
 * Reviews table interface
 */
export interface Reviews {
  /** id */
  id: number;
  /** user_id */
  user_id: string | null;
  /** title */
  title: string | null;
  /** content */
  content: string | null;
  /** created_at */
  created_at: Date | null;
  /** updated_at */
  updated_at: Date | null;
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
  /** email_verified_at */
  email_verified_at: Date | null;
  /** password */
  password: string;
  /** last_login_at */
  last_login_at: Date | null;
  /** last_login_ip */
  last_login_ip: string | null;
  /** last_login_user_agent */
  last_login_user_agent: string | null;
  /** is_superuser */
  is_superuser: boolean;
  /** created_at */
  created_at: Date;
  /** updated_at */
  updated_at: Date;
  /** stripe_customer_id */
  stripe_customer_id: string | null;
  /** stripe_subscription */
  stripe_subscription: Record<string, any> | null;
  /** subscription_ends_at */
  subscription_ends_at: Date | null;
  /** subscription_plan */
  subscription_plan: string | null;
  /** google_id */
  google_id: string | null;
}

/**
 * Database schema interface
 * Maps table names to their respective interfaces
 */
export interface DB {
  reviews: Reviews;
  users: Users;
}
