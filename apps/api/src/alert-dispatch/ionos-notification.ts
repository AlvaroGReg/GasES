import { MailTransport, NotificationMessage, PriceReference } from './contracts';
import { IonosSmtpAdapter, MailMessage } from '../smtp/ionos-smtp';

function price(value: number): string {
  return `${value.toFixed(4).replace('.', ',')} €/l`;
}

function reference(label: string, value: PriceReference | null, national = false): string[] {
  if (!value) return [`${label}: no disponible.`];
  const lines = [`${label}: ${price(value.price)}`];
  if (national) {
    lines.push(value.dataDateFrom && value.dataDateTo
      ? `  Fechas de la fuente: ${value.dataDateFrom} a ${value.dataDateTo}`
      : '  Rango de fechas de la fuente: no disponible.');
    lines.push(value.retrievedAtFrom && value.retrievedAtTo
      ? `  Consultas/importaciones: ${value.retrievedAtFrom} a ${value.retrievedAtTo}`
      : '  Rango de consultas/importaciones: no disponible.');
  } else {
    lines.push(`  Fecha de la fuente: ${value.sourceDate}`, `  Consulta/importación: ${value.retrievedAt}`);
  }
  if (value.observationCount !== undefined) lines.push(`  Observaciones: ${value.observationCount}`);
  if (value.provinceCount !== undefined) lines.push(`  Provincias incluidas: ${value.provinceCount}`);
  return lines;
}

/** Formats the dates supplied by the reference provider without inventing a time zone. */
export function formatNotification(message: NotificationMessage): MailMessage {
  const lines = ['Tus alertas de precio de gasóleo C:', ''];
  for (const alert of message.alerts) {
    lines.push(
      `Alerta ${alert.subscriptionId}`,
      ...(alert.nationalTarget === null ? [] : [`Objetivo nacional: ${price(Number(alert.nationalTarget))}`]),
      ...(alert.provincialTarget === null ? [] : [`Objetivo provincial (código ${alert.provinceId}): ${price(Number(alert.provincialTarget))}`]),
      ...reference('Media nacional', alert.national, true),
      ...(alert.provinceId === null ? [] : reference('Media provincial', alert.provincial)),
      '',
    );
  }
  lines.push(
    'Consulta con tu distribuidor antes de tomar una decisión.',
    'Los precios publicados corresponden a estaciones terrestres; no son presupuestos de entrega a domicilio.',
  );
  return { to: message.email, subject: 'Alertas de precio de gasóleo C', text: lines.join('\n') };
}

/** Explicitly constructed by the caller; this adapter does not enable dispatch. */
export class IonosNotificationAdapter implements MailTransport {
  constructor(private readonly smtp: IonosSmtpAdapter) {}

  async send(message: NotificationMessage): Promise<'accepted' | 'rejected' | 'uncertain'> {
    return (await this.smtp.send(formatNotification(message))).status;
  }
}
