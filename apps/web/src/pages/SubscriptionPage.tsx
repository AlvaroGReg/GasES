import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from '../i18n';
import { subscriptionMessages } from './subscription-messages';
import '../styles/pages/SubscriptionPage.css';

type Province = { provinceId: string; province: string; sourceDate: string; observationCount: number };
type Scope = { enabled: boolean; mode: 'threshold' | 'periodic'; target: string; frequency: 'daily' | 'weekly' };
const initialScope: Scope = { enabled: false, mode: 'threshold', target: '', frequency: 'daily' };
const api = (import.meta.env.VITE_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const validTarget = (value: string) => /^\d+(?:\.\d{1,4})?$/.test(value) && Number(value) > 0;
const validEmail = (email: string) => email.length <= 254
  && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email)
  && email.split('@')[0].length <= 64 && !email.split('@')[0].startsWith('.')
  && !email.split('@')[0].endsWith('.') && !email.includes('..')
  && !email.split('@')[1].split('.').some((label) => label.length > 63);
const bodyFor = (scope: Scope) => scope.mode === 'threshold'
  ? { mode: 'threshold', targetPrice: scope.target }
  : { mode: 'periodic', frequency: scope.frequency };

export function SubscriptionPage() {
  const { locale } = useTranslation();
  const m = subscriptionMessages[locale];
  const [email, setEmail] = useState('');
  const [national, setNational] = useState<Scope>(initialScope);
  const [provincial, setProvincial] = useState<Scope>(initialScope);
  const [provinceId, setProvinceId] = useState('');
  const [provinces, setProvinces] = useState<Province[]>([]);
  const [provinceState, setProvinceState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [status, setStatus] = useState<'idle' | 'invalid' | 'sending' | 'success' | 'error'>('idle');

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${api}/subscriptions/eligible-provinces`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json() as { provinces: Province[] };
        if (!Array.isArray(data.provinces)) throw new Error();
        setProvinces(data.provinces);
        setProvinceState('ready');
      })
      .catch(() => { if (!controller.signal.aborted) setProvinceState('error'); });
    return () => controller.abort();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status === 'sending') return;
    const mailbox = email.trim().toLowerCase();
    if (!validEmail(mailbox) || (!national.enabled && !provincial.enabled)
      || (national.enabled && national.mode === 'threshold' && !validTarget(national.target))
      || (provincial.enabled && (provinceState !== 'ready' || !provinces.some((p) => p.provinceId === provinceId)
        || (provincial.mode === 'threshold' && !validTarget(provincial.target))))) {
      setStatus('invalid');
      return;
    }
    setStatus('sending');
    try {
      const response = await fetch(`${api}/subscriptions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ email: mailbox, national: national.enabled ? bodyFor(national) : null,
          provincial: provincial.enabled ? { provinceId, ...bodyFor(provincial) } : null }),
      });
      setStatus(response.status === 202 ? 'success' : 'error');
    } catch {
      setStatus('error');
    }
  }

  function scopeFields(name: 'national' | 'provincial', scope: Scope, update: (value: Scope) => void) {
    return <fieldset className="subscription-scope">
      <legend><label><input type="checkbox" checked={scope.enabled} onChange={(e) => update({ ...scope, enabled: e.target.checked })} /> {name === 'national' ? m.national : m.provincial}</label></legend>
      {scope.enabled && <>
        {name === 'provincial' && <>
          <p>{m.eligible}</p>
          {provinceState === 'loading' && <p role="status">{m.loading}</p>}
          {provinceState === 'error' && <p role="status">{m.loadError}</p>}
          {provinceState === 'ready' && provinces.length === 0 && <p role="status">{m.empty}</p>}
          <label htmlFor="province">{m.province}</label>
          <select id="province" value={provinceId} onChange={(e) => setProvinceId(e.target.value)} disabled={provinceState !== 'ready' || provinces.length === 0}>
            <option value="">{m.choose}</option>
            {provinces.map((p) => <option key={p.provinceId} value={p.provinceId}>{p.province} — {m.date}: {p.sourceDate} · {p.observationCount} {m.observations}</option>)}
          </select>
        </>}
        <label htmlFor={`${name}-mode`}>{m.mode}</label>
        <select id={`${name}-mode`} value={scope.mode} onChange={(e) => update({ ...scope, mode: e.target.value as Scope['mode'] })}>
          <option value="threshold">{m.threshold}</option><option value="periodic">{m.periodic}</option>
        </select>
        {scope.mode === 'threshold' ? <>
          <label htmlFor={`${name}-target`}>{m.target}</label>
          <input id={`${name}-target`} inputMode="decimal" value={scope.target} onChange={(e) => update({ ...scope, target: e.target.value.replace(',', '.') })} placeholder="1.2500" />
        </> : <>
          <label htmlFor={`${name}-frequency`}>{m.frequency}</label>
          <select id={`${name}-frequency`} value={scope.frequency} onChange={(e) => update({ ...scope, frequency: e.target.value as Scope['frequency'] })}>
            <option value="daily">{m.daily}</option><option value="weekly">{m.weekly}</option>
          </select>
        </>}
      </>}
    </fieldset>;
  }

  return <section className="subscription-page">
    <h1>{m.title}</h1>
    {status === 'success' ? <div className="subscription-confirmation" role="status">
      <p className="subscription-confirmation__primary">{m.successEmail}</p>
      <p className="subscription-confirmation__secondary">{m.successPreferences}</p>
    </div> : <>
      <p>{m.intro}</p><p>{m.limitations}</p><p>{m.precision}</p>
      <form onSubmit={submit} noValidate>
        <label htmlFor="subscription-email">{m.email}</label>
        <input id="subscription-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        {scopeFields('national', national, setNational)}
        {scopeFields('provincial', provincial, setProvincial)}
        {(status === 'invalid' || status === 'error') && <p className="subscription-error" role="alert">{status === 'invalid' ? m.invalid : m.error}</p>}
        <button type="submit" disabled={status === 'sending'}>{status === 'sending' ? m.sending : m.submit}</button>
      </form>
    </>}
  </section>;
}
