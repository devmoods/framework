export type PaymentInterval = 'month' | 'year';

export interface SubscriptionPlan {
  id: string;
  name: string;
  isRecommended: boolean;
  prices: {
    id: string;
    value: number;
    currency: string;
    paymentInterval: PaymentInterval;
  }[];
}

export interface User {
  id: string;
  name: string;
  email: string;
  isEmailVerified: boolean;
  subscriptionPlan: string | null;
}
