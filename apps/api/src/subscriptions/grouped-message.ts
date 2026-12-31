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
    ? `Precio actual: ${reference.price.toFixed(4)} €/l. ${
      reference.dataDateFrom && reference.dataDateTo
        ? `fechas de origen ${reference.dataDateFrom} a ${reference.dataDateTo}`
        : `fecha de origen ${reference.sourceDate}`
    }`
    : 'Precio actual: no disponible.';
  return `Umbral ${label}: objetivo ${target} €/l. ${detail}`;
}

/** Render one message without deciding eligibility or performing delivery. */
export function renderGroupedMessage(input: GroupedMessageInput): { to: string; subject: string; text: string; html: string } {
  const alerts = input.alerts ?? [];
  const due = input.summaryScopes ?? [];
  const thresholdLines = alerts.flatMap((alert) => [
    ...(alert.nationalTarget === null ? [] : [thresholdLine('nacional', alert.nationalTarget, alert.national)]),
    ...(alert.provincialTarget === null ? [] : [
      thresholdLine(
        `provincial${input.references.provinces.find((province) => province.provinceId === alert.provinceId)?.province
          ? ` (${input.references.provinces.find((province) => province.provinceId === alert.provinceId)!.province})`
          : ''}`,
        alert.provincialTarget,
        alert.provincial,
      ),
    ]),
  ]);
  const summary = renderSummary(input.references, input.provinceId, due, input.cancellationUrl, input.now);
  const text = [...(thresholdLines.length ? ['Alerta de precio'] : []), ...thresholdLines, summary.text].join('\n\n');
  const origin = new URL(input.cancellationUrl).origin;
  const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
  const htmlLines = text.split('\n\n').map((line) => {
    if (line.startsWith('Para cancelar, abre el enlace y confirma la acción: ')) {
      const url = line.slice('Para cancelar, abre el enlace y confirma la acción: '.length);
      return `<p style="margin:22px 0 0;padding-top:14px;border-top:1px solid #eaf0ef;font-size:11px;line-height:1.5;color:#607879">Para cancelar tu suscripción, <a href="${escapeHtml(url)}" style="color:#0a3b3d;text-decoration:underline">abre el enlace y confirma la acción</a>.</p>`;
    }
    const safe = escapeHtml(line).replace(/\n/g, '<br>');
    if (line.startsWith('Umbral ')) {
      const separator = safe.indexOf(':');
      const label = safe.slice(0, separator + 1);
      const details = safe.slice(separator + 1).trim();
      const currentPrice = details.match(/Precio actual: ([\d.,]+ €\/l)\.?(.*)$/);
      const target = details.match(/^objetivo ([\d.,]+ €\/l)\.?(.*)$/);
      return `<div style="margin:0 0 12px;padding:14px 16px;background:#f0f6f5;border:1px solid #dce8e7;border-radius:8px;font-size:14px"><strong style="color:#0a3b3d">${label}</strong>${target
        ? `<div style="margin-top:5px;font-size:13px;color:#607879">Objetivo: <strong style="color:#183335">${target[1]}</strong></div>` : ''}${currentPrice
        ? `<div style="margin-top:7px;font-size:15px;color:#183335"><strong>Precio actual:</strong> <strong style="font-size:17px;color:#0a3b3d">${currentPrice[1]}</strong></div>${currentPrice[2].trim()
          ? `<div style="margin-top:4px;font-size:12px;line-height:1.55;color:#607879">${currentPrice[2].trim()}</div>` : ''}`
        : `<div style="margin-top:5px;font-size:14px;color:#607879">${details}</div>`}</div>`;
    }
    if (line === 'Alerta de precio') {
      return `<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:#183335">Alerta de precio</h1>`;
    }
    if (line.startsWith('Resumen periódico:')) {
      return `<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:#183335">${safe}</h1>`;
    }
    if (line.startsWith('Nacional:') || line.startsWith('Provincia ')) {
      const separator = safe.indexOf(':');
      const label = safe.slice(0, separator + 1);
      const details = safe.slice(separator + 1).trim();
      const price = details.match(/^([^;]+;)/)?.[1];
      return `<div style="margin:0 0 10px;padding:14px 16px;background:#f8faf9;border:1px solid #eaf0ef;border-radius:8px"><strong style="font-size:13px;color:#0a3b3d">${label}</strong>${price
        ? `<div style="margin:5px 0;font-size:22px;line-height:1.2;font-weight:700;color:#0a3b3d">${price.replace(/(\d[\d.,]*\s*€)/g, '<strong>$1</strong>')}</div><div style="font-size:12px;line-height:1.55;color:#607879">${details.slice(price.length).trim()}</div>`
        : `<div style="margin-top:5px;font-size:14px;color:#607879">${details}</div>`}</div>`;
    }
    if (line.startsWith('Los precios proceden de')) {
      return `<p style="margin:18px 0 0;padding:13px 15px;background:#fff1e4;border-left:3px solid #f39a52;border-radius:4px;font-size:13px;line-height:1.55;color:#53696a">${safe}</p>`;
    }
    return `<p style="margin:0 0 14px;font-size:14px;line-height:1.6">${safe}</p>`;
  });
  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 12px;background:#f5f8f7;font-family:Arial,Helvetica,sans-serif;color:#183335">
  <div style="display:none;max-height:0;overflow:hidden">Alertas y referencias de precios de gasóleo C.</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dce8e7;border-radius:12px">
    <tr><td style="padding:17px 24px;background:#f3f7f5">
      <a href="${escapeHtml(origin)}" style="text-decoration:none;color:#183335">
        <table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse">
          <tr>
            <td style="vertical-align:middle;padding-right:12px">
              <img src="${escapeHtml(origin)}/logos/logo-email.svg" width="30" height="34" alt="" style="display:block;border:0">
            </td>
            <td style="vertical-align:middle">
              <span style="display:block;font-family:Arial,Helvetica,sans-serif;font-size:19px;line-height:20px;font-weight:700;letter-spacing:-.5px;color:#183335">gas<span style="color:#0a3b3d">es</span></span>
              <span style="display:block;margin-top:3px;font-family:Arial,Helvetica,sans-serif;font-size:7px;line-height:10px;font-weight:700;letter-spacing:1.55px;color:#607879">OBSERVATORIO DE GASÓLEO C EN ESPAÑA</span>
            </td>
          </tr>
        </table>
      </a>
    </td></tr>
    <tr><td style="padding:25px 28px 20px;font-size:15px;line-height:1.65;color:#183335">
      ${htmlLines.join('\n      ')}
    </td></tr>
  </table>
</body></html>`;
  return {
    to: input.email,
    subject: thresholdLines.length ? 'Alertas y precios de gasóleo C' : summary.subject,
    text,
    html,
  };
}
