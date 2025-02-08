export interface SubscriptionPlan {
  id: string;
  name: string;
  prices: {
    id: string;
    value: number;
    currency: string;
  }[];
}

export interface User {
  id: string;
  name: string;
  email: string;
  isEmailVerified: boolean;
  subscriptionPlan: string | null;
}
