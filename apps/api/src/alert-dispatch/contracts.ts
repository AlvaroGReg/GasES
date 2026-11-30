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
  confirmedAt: Date;
  national: Preference | null;
  provincial: (Preference & { provinceId: string }) | null;
}

export type Preference = { mode: 'threshold'; targetPrice: string } |
  { mode: 'periodic'; frequency: 'daily' | 'weekly' };

export interface AlertSnapshot {
  national: PriceReference | null;
  provinces: Record<string, PriceReference | undefined>;
  // True only when this signal actually updates the corresponding reference.
  nationalUpdated: boolean;
  updatedProvinceIds: string[];
}

export interface DispatchEvent {
  snapshotId: string;
  createdAt: Date;
  retrievedAt: Date;
}

export interface DispatchData {
  eligibleSubscriptions(now: Date): Promise<Subscription[]>;
  // Calculate references for this exact event, never later snapshots.
  references(event: DispatchEvent): Promise<AlertSnapshot>;
  validLiveEvent(event: DispatchEvent): Promise<boolean>;
}

export interface NotificationMessage {
  email: string;
  alerts: Array<{
    subscriptionId: string;
    provinceId: string | null;
    nationalTarget: string | null;
    provincialTarget: string | null;
    national: PriceReference | null;
    provincial: PriceReference | null;
  }>;
}

export interface MailTransport {
  // Only return rejected when SMTP acceptance is known not to have occurred.
  send(message: NotificationMessage): Promise<'accepted' | 'rejected' | 'uncertain'>;
}
