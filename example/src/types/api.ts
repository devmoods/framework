export type PaymentInterval = 'month' | 'year';

export interface SubscriptionPlan {
  stripeId: string;
  planKey: string;
  name: string;
  isRecommended: boolean;
  prices: {
    priceKey: string;
    value: number;
    currency: string;
    paymentInterval: PaymentInterval;
    stripeId: string;
  }[];
}

export interface User {
  id: string;
  name: string;
  email: string;
  isEmailVerified: boolean;
  subscriptionPlan: string | null;
}
