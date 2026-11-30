export type SubscriptionMode =
  | { mode: 'threshold'; targetPrice: string }
  | { mode: 'periodic'; frequency: 'daily' | 'weekly' };

export interface NewSubscriptionInput {
  email: string;
  national: SubscriptionMode | null;
  provincial: (SubscriptionMode & { provinceId: string }) | null;
}

export type SubscriptionInputResult =
  | { valid: true; value: NewSubscriptionInput }
  | { valid: false; errors: Record<string, string> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validEmail(email: string): boolean {
  return email.length <= 254 &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email) &&
    email.split('@')[0].length <= 64 && !email.split('@')[0].startsWith('.') &&
    !email.split('@')[0].endsWith('.') && !email.includes('..') &&
    !email.split('@')[1].split('.').some((label) => label.length > 63);
}

/** Validates syntax only; provincial eligibility must be checked separately. */
export function validateNewSubscription(value: unknown): SubscriptionInputResult {
  const errors: Record<string, string> = {};
  if (!isRecord(value)) return { valid: false, errors: { body: 'Expected an object.' } };
  const body = value;
  if (Object.keys(value).some((key) => !['email', 'national', 'provincial'].includes(key))) {
    errors.body = 'Unknown field.';
  }
  const email = typeof value.email === 'string' ? value.email.trim().toLowerCase() : '';
  if (!validEmail(email)) errors.email = 'Invalid email address.';

  function scope(name: 'national' | 'provincial'): (SubscriptionMode & { provinceId?: string }) | null {
    const input = body[name];
    if (input === null) return null;
    if (!isRecord(input)) {
      errors[name] = 'Expected an object or null.';
      return null;
    }
    const allowed = name === 'provincial' ? ['mode', 'targetPrice', 'frequency', 'provinceId'] : ['mode', 'targetPrice', 'frequency'];
    if (Object.keys(input).some((key) => !allowed.includes(key))) errors[name] = 'Unknown field.';
    let provinceId: string | undefined;
    if (name === 'provincial') {
      if (typeof input.provinceId !== 'string' || input.provinceId.length === 0 || input.provinceId.trim() !== input.provinceId) {
        errors['provincial.provinceId'] = 'Invalid province ID.';
      } else {
        provinceId = input.provinceId;
      }
    }
    if (input.mode === 'threshold') {
      if (Object.hasOwn(input, 'frequency')) errors[`${name}.frequency`] = 'Not allowed for threshold mode.';
      if (typeof input.targetPrice !== 'string' || !/^\d+(?:\.\d{1,4})?$/.test(input.targetPrice) || !/[1-9]/.test(input.targetPrice)) {
        errors[`${name}.targetPrice`] = 'Expected a positive decimal string with at most four fractional digits.';
        return null;
      }
      return { mode: 'threshold', targetPrice: input.targetPrice, ...(provinceId === undefined ? {} : { provinceId }) };
    }
    if (input.mode === 'periodic') {
      if (Object.hasOwn(input, 'targetPrice')) errors[`${name}.targetPrice`] = 'Not allowed for periodic mode.';
      if (input.frequency !== 'daily' && input.frequency !== 'weekly') {
        errors[`${name}.frequency`] = 'Expected daily or weekly.';
        return null;
      }
      return { mode: 'periodic', frequency: input.frequency, ...(provinceId === undefined ? {} : { provinceId }) };
    }
    errors[`${name}.mode`] = 'Expected threshold or periodic.';
    return null;
  }

  const national = scope('national');
  const provincial = scope('provincial');
  if (value.national === null && value.provincial === null) errors.scopes = 'Select at least one reference.';
  if (Object.keys(errors).length > 0) return { valid: false, errors };
  return { valid: true, value: { email, national, provincial: provincial as NewSubscriptionInput['provincial'] } };
}
