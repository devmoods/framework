// This file will be auto-generated in the future

interface Users {
  id: string;
  name: string;
  email: string;
  email_verified_at: Date | null;
  password: string | null;
  last_login_at: Date | null;
  last_login_ip: string | null;
  last_login_user_agent: string | null;
  is_superuser: boolean;
  created_at: Date;
  updated_at: Date;
  stripe_customer_id: string | null;
  stripe_subscription: Record<string, any> | null;
  google_id: string | null;
}

interface Reviews {
  id: number;
  user_id: string | null;
  title: string;
  content: string;
  created_at: Date;
  updated_at: Date;
}

export interface DB {
  users: Users;
  reviews: Reviews;
}
