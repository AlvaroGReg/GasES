import { NotificationMessage, PriceReference } from '../alert-dispatch/contracts';
import { renderSummary, SummaryReferences } from './periodic-message';

export interface GroupedMessageInput {
  email: string;
  alerts?: NotificationMessage['alerts'];
  summaryScopes?: Array<'national' | 'provincial'>;
  references: SummaryReferences;
  provinceId: string | null;
  cancellationUrl: string;
  now: Date;
}

function thresholdLine(label: string, target: string, reference: PriceReference | null): string {
  const detail = reference
    ? `referencia que activó la alerta: ${reference.price.toFixed(4)} €/l; ${
      reference.dataDateFrom && reference.dataDateTo
        ? `fechas de origen ${reference.dataDateFrom} a ${reference.dataDateTo}`
        : `fecha de origen ${reference.sourceDate}`
    }`
    : 'referencia que activó la alerta: no disponible';
  return `Umbral ${label}: ${target} €/l; ${detail}.`;
}

/** Render one message without deciding eligibility or performing delivery. */
export function renderGroupedMessage(input: GroupedMessageInput): { to: string; subject: string; text: string } {
  const alerts = input.alerts ?? [];
  const due = input.summaryScopes ?? [];
  const thresholdLines = alerts.flatMap((alert) => [
    ...(alert.nationalTarget === null ? [] : [thresholdLine('nacional', alert.nationalTarget, alert.national)]),
    ...(alert.provincialTarget === null ? [] : [
      thresholdLine(`provincial (código ${alert.provinceId})`, alert.provincialTarget, alert.provincial),
    ]),
  ]);
  const summary = renderSummary(input.references, input.provinceId, due, input.cancellationUrl, input.now);
  // renderSummary owns reference formatting, coverage and cancellation copy.
  const summaryText = due.length ? summary.text : summary.text.slice(summary.text.indexOf('\n\n') + 2);
  return {
    to: input.email,
    subject: thresholdLines.length ? 'Alertas y precios de gasóleo C' : summary.subject,
    text: [...thresholdLines, summaryText].join('\n\n'),
  };
}
