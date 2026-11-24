/**
 * TypeScript definitions for database tables
 * Auto-generated from database schema
 */

/**
 * Bookings table interface
 */
export interface Bookings {
  /** id */
  id: string;
  /** cabin_id */
  cabin_id: string;
  /** user_id */
  user_id: string;
  /** check_in */
  check_in: Date;
  /** check_out */
  check_out: Date;
  /** guests */
  guests: number;
  /** total_price */
  total_price: number;
  /** status */
  status: string;
  /** reminder_sent_at */
  reminder_sent_at: Date | null;
  /** cancelled_at */
  cancelled_at: Date | null;
  /** created_at */
  created_at: Date;
}

/**
 * Cabins table interface
 */
export interface Cabins {
  /** id */
  id: string;
  /** slug */
  slug: string;
  /** name */
  name: string;
  /** region */
  region: string;
  /** summary */
  summary: string;
  /** description */
  description: string;
  /** guests */
  guests: number;
  /** bedrooms */
  bedrooms: number;
  /** altitude */
  altitude: number;
  /** price_per_night */
  price_per_night: number;
  /** amenities */
  amenities: string[];
  /** is_published */
  is_published: boolean;
  /** created_at */
  created_at: Date;
  /** updated_at */
  updated_at: Date;
}

/**
 * Reviews table interface
 */
export interface Reviews {
  /** id */
  id: string;
  /** cabin_id */
  cabin_id: string;
  /** booking_id */
  booking_id: string;
  /** user_id */
  user_id: string;
  /** rating */
  rating: number;
  /** title */
  title: string;
  /** content */
  content: string;
  /** created_at */
  created_at: Date;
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
  /** google_id */
  google_id: string | null;
  /** last_login_at */
  last_login_at: Date | null;
  /** last_login_ip */
  last_login_ip: string | null;
  /** last_login_user_agent */
  last_login_user_agent: string | null;
  /** is_superuser */
  is_superuser: boolean;
  /** stripe_customer_id */
  stripe_customer_id: string | null;
  /** stripe_subscription */
  stripe_subscription: Record<string, any> | null;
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
  bookings: Bookings;
  cabins: Cabins;
  reviews: Reviews;
  users: Users;
}
