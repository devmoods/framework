import {
  type GetReviewsResponse,
  type GetSubscriptionsPlansResponse,
} from '../types/api-gen/types.gen.js';

export type SubscriptionPlan = GetSubscriptionsPlansResponse[0];
export type PaymentInterval =
  GetSubscriptionsPlansResponse[0]['prices'][0]['paymentInterval'];
export type ReviewRecord = GetReviewsResponse[0];
