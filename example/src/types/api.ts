export interface SubscriptionPlan {
  id: string;
  name: string;
  prices: {
    id: string;
    value: number;
    currency: string;
  }[];
}
