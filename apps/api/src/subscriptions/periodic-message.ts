import { isEligibleSourceDate } from './eligible-provinces';

export interface SummaryReferences {
  national: {
    price: number; provinceCount: number; stationObservationCount: number;
    dataDateFrom: string; dataDateTo: string;
  } | null;
  provinces: Array<{
    provinceId: string; province: string | null; price: number;
    observationCount: number; sourceDate: string | null;
  }>;
}

/** Render missing data explicitly; source dates are never replaced by send time. */
export function renderSummary(
  references: SummaryReferences, provinceId: string | null,
  due: Array<'national' | 'provincial'>, cancellationUrl: string, now: Date,
): { subject: string; text: string } {
  const national = references.national;
  const province = references.provinces.find((item) => item.provinceId === provinceId);
  const nationalLine = national
    ? `Nacional: ${national.price.toFixed(2)} €/l; fechas de los datos ${national.dataDateFrom} a ${national.dataDateTo}; ${national.provinceCount} provincias y ${national.stationObservationCount} observaciones${isEligibleSourceDate(national.dataDateTo, now) ? '' : '; datos obsoletos o de fecha no válida'}.`
    : 'Nacional: no disponible; no hay referencia nacional reciente.';
  const provincialLine = provinceId === null ? null : province
    ? `Provincia ${province.province ?? provinceId}: ${province.price.toFixed(2)} €/l; fecha de origen ${province.sourceDate ?? 'desconocida'}; ${province.observationCount} observaciones${province.sourceDate && isEligibleSourceDate(province.sourceDate, now) ? '' : '; datos obsoletos o de fecha no válida'}.`
    : `Provincia ${provinceId}: no disponible.`;
  const reasons = due.map((scope) => scope === 'national' ? 'nacional' : 'provincial').join(' y ');
  return {
    subject: 'Resumen de precios de gasóleo C',
    text: [
      reasons ? `Resumen periódico: ${reasons}.` : null, nationalLine, provincialLine,
      'Los precios proceden de estaciones terrestres; la cobertura es limitada y puede no ser representativa. No son presupuestos de entrega. Contacta con tu distribuidor.',
      `Para cancelar, abre el enlace y confirma la acción: ${cancellationUrl}`,
    ].filter((line): line is string => line !== null).join('\n\n'),
  };
}
