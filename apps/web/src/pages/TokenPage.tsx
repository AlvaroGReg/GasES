import { useRef, useState } from 'react';
import { useTranslation, type Locale } from '../i18n';
import '../styles/pages/content-page.css';
import '../styles/pages/TokenPage.css';

export type TokenRoute = { action: 'confirm' | 'cancel'; token: string };

// The second hash belongs to the SPA fragment, not the HTTP request URL.
export function readTokenRoute(): TokenRoute | null {
    const [path, ...fragment] = window.location.hash.slice(1).split('#');
    const action = path === '/confirmar' ? 'confirm' : path === '/cancelar' ? 'cancel' : null;
    if (!action) return null;
    if (fragment.length) {
        window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${path}`);
    }
    const tokens = new URLSearchParams(fragment.join('#')).getAll('token');
    const token = tokens.length === 1 ? tokens[0] : '';
    return { action, token };
}

const copy: Record<Locale, Record<string, string>> = {
    es: {
        confirm: 'Confirmar suscripción', cancel: 'Cancelar suscripción',
        confirmIntro: 'Confirma tu dirección para activar la suscripción a alertas.',
        cancelIntro: 'Confirma la cancelación de toda la configuración de alertas.',
        missing: 'El enlace no contiene un token. Abre el enlace completo del correo.',
        invalid: 'El enlace no es válido, ha caducado o ya se ha utilizado. Puedes solicitar una nueva suscripción.',
        error: 'No se ha podido completar la solicitud. Inténtalo de nuevo.',
        sending: 'Procesando…', confirmSuccess: 'Tu suscripción se ha confirmado.',
        cancelSuccess: 'La solicitud de cancelación se ha procesado.',
    },
    gl: {
        confirm: 'Confirmar subscrición', cancel: 'Cancelar subscrición',
        confirmIntro: 'Confirma o teu enderezo para activar a subscrición ás alertas.',
        cancelIntro: 'Confirma a cancelación de toda a configuración de alertas.',
        missing: 'A ligazón non contén un token. Abre a ligazón completa do correo.',
        invalid: 'A ligazón non é válida, caducou ou xa se utilizou. Podes solicitar unha nova subscrición.',
        error: 'Non se puido completar a solicitude. Inténtao de novo.',
        sending: 'Procesando…', confirmSuccess: 'Confirmouse a túa subscrición.',
        cancelSuccess: 'Procesouse a solicitude de cancelación.',
    },
    ca: {
        confirm: 'Confirma la subscripció', cancel: 'Cancel·la la subscripció',
        confirmIntro: 'Confirma la teva adreça per activar la subscripció a les alertes.',
        cancelIntro: 'Confirma la cancel·lació de tota la configuració d’alertes.',
        missing: 'L’enllaç no conté cap token. Obre l’enllaç complet del correu.',
        invalid: 'L’enllaç no és vàlid, ha caducat o ja s’ha utilitzat. Pots sol·licitar una subscripció nova.',
        error: 'No s’ha pogut completar la sol·licitud. Torna-ho a provar.',
        sending: 'Processant…', confirmSuccess: 'S’ha confirmat la teva subscripció.',
        cancelSuccess: 'S’ha processat la sol·licitud de cancel·lació.',
    },
    eu: {
        confirm: 'Harpidetza berretsi', cancel: 'Harpidetza ezeztatu',
        confirmIntro: 'Berretsi zure helbidea alerten harpidetza aktibatzeko.',
        cancelIntro: 'Berretsi alerten konfigurazio osoaren ezeztapena.',
        missing: 'Estekak ez du tokenik. Ireki mezu elektronikoko esteka osoa.',
        invalid: 'Esteka ez da baliozkoa, iraungi da edo dagoeneko erabili da. Harpidetza berria eska dezakezu.',
        error: 'Ezin izan da eskaera osatu. Saiatu berriro.',
        sending: 'Prozesatzen…', confirmSuccess: 'Zure harpidetza berretsi da.',
        cancelSuccess: 'Ezeztapen-eskaera prozesatu da.',
    },
};

export function TokenPage({ route }: { route: TokenRoute }) {
    const { locale } = useTranslation();
    const text = copy[locale];
    const [status, setStatus] = useState<'ready' | 'sending' | 'success' | 'invalid' | 'error'>('ready');
    const submitting = useRef(false);
    const apiUrl = (import.meta.env.VITE_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');

    async function submit() {
        if (!route.token || submitting.current || status === 'success') return;
        submitting.current = true;
        setStatus('sending');
        try {
            const response = await fetch(`${apiUrl}/subscriptions/${route.action}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: route.token }),
                referrerPolicy: 'no-referrer',
                cache: 'no-store',
            });
            setStatus(response.status === 204 ? 'success' : response.status === 400 && route.action === 'confirm' ? 'invalid' : 'error');
        } catch {
            setStatus('error');
        } finally {
            submitting.current = false;
        }
    }

    return (
        <article className="content-page token-page">
            <h1>{text[route.action]}</h1>
            <p className="content-lead">{text[route.action === 'confirm' ? 'confirmIntro' : 'cancelIntro']}</p>
            {!route.token ? <p role="alert">{text.missing}</p> : status === 'success' ? (
                <p role="status">{text[route.action === 'confirm' ? 'confirmSuccess' : 'cancelSuccess']}</p>
            ) : (
                <>
                    {status === 'invalid' && <p role="alert">{text.invalid}</p>}
                    {status === 'error' && <p role="alert">{text.error}</p>}
                    {status !== 'invalid' && <button type="button" onClick={submit} disabled={status === 'sending'}>{status === 'sending' ? text.sending : text[route.action]}</button>}
                </>
            )}
        </article>
    );
}
