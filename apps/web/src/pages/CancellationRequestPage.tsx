import { useState, type FormEvent } from 'react';
import { useTranslation } from '../i18n';
import '../styles/pages/SubscriptionPage.css';

const api = (import.meta.env.VITE_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export function CancellationRequestPage() {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState<'idle' | 'invalid' | 'sending' | 'success' | 'error'>('idle');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status === 'sending') return;
    const normalized = email.trim().toLowerCase();
    const local = normalized.split('@')[0] ?? '';
    const domain = normalized.split('@')[1] ?? '';
    if (normalized.length > 254 || !emailPattern.test(normalized) || local.length > 64 ||
      local.startsWith('.') || local.endsWith('.') || normalized.includes('..') ||
      domain.split('.').some((label) => label.length > 63)) {
      setStatus('invalid');
      return;
    }
    setStatus('sending');
    try {
      const response = await fetch(`${api}/subscriptions/cancellation-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalized }),
        cache: 'no-store',
      });
      setStatus(response.status === 202 ? 'success' : 'error');
    } catch {
      setStatus('error');
    }
  }

  return <section className="subscription-page">
    <h1>{t('cancellationRequest.title')}</h1>
    <p>{t('cancellationRequest.intro')}</p>
    <p>{t('cancellationRequest.privacy')}</p>
    {status === 'success' ? <div className="subscription-confirmation" role="status">
      <p className="subscription-confirmation__primary">{t('cancellationRequest.success')}</p>
      <p className="subscription-confirmation__secondary">{t('cancellationRequest.next')}</p>
    </div> : <form onSubmit={submit} noValidate>
      <label htmlFor="cancellation-request-email">{t('cancellationRequest.email')}</label>
      <input id="cancellation-request-email" type="email" autoComplete="email" required
        value={email} onChange={(event) => setEmail(event.target.value)} />
      {(status === 'invalid' || status === 'error') && <p className="subscription-error" role="alert">
        {t(status === 'invalid' ? 'cancellationRequest.invalid' : 'cancellationRequest.error')}
      </p>}
      <button type="submit" disabled={status === 'sending'}>
        {t(status === 'sending' ? 'cancellationRequest.sending' : 'cancellationRequest.submit')}
      </button>
    </form>}
  </section>;
}
