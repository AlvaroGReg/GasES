export interface PriceReference {
  price: number;
  sourceDate: string;
  retrievedAt: string;
  observationCount?: number;
  provinceCount?: number;
  // Calendar dates of the national inputs; no source timezone is assumed.
  dataDateFrom?: string;
  dataDateTo?: string;
  retrievedAtFrom?: string;
  retrievedAtTo?: string;
}

export interface Subscription {
  id: string;
  email: string;
  provinceId: string;
  targetPrice: number;
}

export interface AlertSnapshot {
  national: PriceReference | null;
  provinces: Record<string, PriceReference | undefined>;
  // True only when this signal actually updates the corresponding reference.
  nationalUpdated: boolean;
  updatedProvinceIds: string[];
}

export interface DispatchEvent {
  snapshotId: string;
}

export interface DispatchData {
  // Must exclude inactive subscriptions and addresses in cooldown or with
  // unresolved attempts, before evaluating any subscription.
  eligibleSubscriptions(now: Date): Promise<Subscription[]>;
  // Calculate references for this exact event, never later snapshots.
  references(event: DispatchEvent): Promise<AlertSnapshot>;
  // Validate live origin, source response, nonempty valid observations and
  // source timestamp using the explicitly verified IANA zone. Return null
  // for malformed, historical, invalid or ambiguous local timestamps.
  validatedSourceInstant(event: DispatchEvent, verifiedSourceTimeZone: string): Promise<Date | null>;
}

export interface NotificationMessage {
  email: string;
  alerts: Array<{
    subscriptionId: string;
    provinceId: string;
    targetPrice: number;
    national: PriceReference | null;
    provincial: PriceReference | null;
  }>;
}

export interface MailTransport {
  // Only return rejected when SMTP acceptance is known not to have occurred.
  send(message: NotificationMessage): Promise<'accepted' | 'rejected' | 'uncertain'>;
}
