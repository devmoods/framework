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
 * A new row in bookings, see Bookings
 */
export interface NewBookings {
  id?: string;
  cabin_id: string;
  user_id: string;
  check_in: Date | string;
  check_out: Date | string;
  guests: number;
  total_price: number;
  status?: string;
  reminder_sent_at?: Date | string | null;
  cancelled_at?: Date | string | null;
  created_at?: Date | string;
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
 * A new row in cabins, see Cabins
 */
export interface NewCabins {
  id?: string;
  slug: string;
  name: string;
  region: string;
  summary: string;
  description: string;
  guests: number;
  bedrooms: number;
  altitude: number;
  price_per_night: number;
  amenities?: string[];
  is_published?: boolean;
  created_at?: Date | string;
  updated_at?: Date | string;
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
 * A new row in reviews, see Reviews
 */
export interface NewReviews {
  id?: string;
  cabin_id: string;
  booking_id: string;
  user_id: string;
  rating: number;
  title: string;
  content: string;
  created_at?: Date | string;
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
 * A new row in users, see Users
 */
export interface NewUsers {
  id?: string;
  name: string;
  email: string;
  email_verified_at?: Date | string | null;
  password: string;
  google_id?: string | null;
  last_login_at?: Date | string | null;
  last_login_ip?: string | null;
  last_login_user_agent?: string | null;
  is_superuser?: boolean;
  stripe_customer_id?: string | null;
  stripe_subscription?: Record<string, any> | null;
  created_at?: Date | string;
  updated_at?: Date | string;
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

/**
 * New rows for `sql.spreadInsert<NewDB['table']>()`
 */
export interface NewDB {
  bookings: NewBookings;
  cabins: NewCabins;
  reviews: NewReviews;
  users: NewUsers;
}
