import { type GetSubscriptionsPlansResponse } from '../types/api-gen/types.gen.js';

export type SubscriptionPlan = GetSubscriptionsPlansResponse[0];
export type PaymentInterval =
  GetSubscriptionsPlansResponse[0]['prices'][0]['paymentInterval'];
