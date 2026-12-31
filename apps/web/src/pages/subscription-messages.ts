import type { Locale } from '../i18n';

const es = {
  title: 'Crear una alerta', intro: 'Elige las referencias que quieres seguir. Debes confirmar tu correo antes de activar la suscripción.',
  limitations: 'La cobertura es limitada y desigual; que los datos sean recientes no garantiza que sean representativos. Son precios de estaciones terrestres, no presupuestos de reparto a domicilio.',
  precision: 'Las comparaciones usan hasta cuatro decimales, aunque los precios mostrados tienen dos. Para cambiar tus preferencias, cancela la suscripción y crea otra.',
  email: 'Correo electrónico', national: 'Media nacional', provincial: 'Media provincial', province: 'Provincia',
  eligible: 'Solo se ofrecen provincias con datos de origen de menos de 30 días.', loading: 'Cargando provincias…', loadError: 'No se pudieron cargar las provincias. Puedes continuar con la media nacional.', empty: 'No hay provincias disponibles actualmente.', choose: 'Selecciona una provincia',
  observations: 'observaciones', mode: 'Tipo de aviso', threshold: 'Umbral de precio', periodic: 'Actualización periódica', target: 'Precio objetivo (€/litro)', frequency: 'Frecuencia', daily: 'Diaria', weekly: 'Semanal',
  submit: 'Solicitar suscripción', sending: 'Enviando…', successEmail: 'Revisa tu correo electrónico y confirma la suscripción para activar la alerta.', successPreferences: 'Para cambiar tus preferencias, cancela la suscripción y crea otra.', error: 'No se pudo procesar la solicitud. Comprueba los datos e inténtalo de nuevo más tarde.',
  invalid: 'Revisa el correo, selecciona al menos una referencia y completa sus opciones. El umbral debe ser positivo y tener hasta cuatro decimales.', date: 'Fecha de origen',
};
type Messages = { [K in keyof typeof es]: string };
export const subscriptionMessages: Record<Locale, Messages> = {
  es,
  gl: {
    title: 'Crear unha alerta', intro: 'Escolle as referencias que queres seguir. Debes confirmar o correo antes de activar a subscrición.',
    limitations: 'A cobertura é limitada e desigual; datos recentes non garanten representatividade. Son prezos de estacións terrestres, non orzamentos de reparto a domicilio.',
    precision: 'As comparacións usan ata catro decimais, aínda que os prezos amosados teñen dous. Para cambiar as preferencias, cancela a subscrición e crea outra.',
    email: 'Correo electrónico', national: 'Media nacional', provincial: 'Media provincial', province: 'Provincia',
    eligible: 'Só se ofrecen provincias con datos de orixe de menos de 30 días.', loading: 'Cargando provincias…', loadError: 'Non se puideron cargar as provincias. Podes continuar coa media nacional.', empty: 'Non hai provincias dispoñibles actualmente.', choose: 'Selecciona unha provincia',
    observations: 'observacións', mode: 'Tipo de aviso', threshold: 'Limiar de prezo', periodic: 'Actualización periódica', target: 'Prezo obxectivo (€/litro)', frequency: 'Frecuencia', daily: 'Diaria', weekly: 'Semanal',
    submit: 'Solicitar subscrición', sending: 'Enviando…', successEmail: 'Revisa o teu correo electrónico e confirma a subscrición para activar a alerta.', successPreferences: 'Para cambiar as preferencias, cancela a subscrición e crea outra.', error: 'Non se puido procesar a solicitude. Revisa os datos e inténtao máis tarde.',
    invalid: 'Revisa o correo, selecciona polo menos unha referencia e completa as opcións. O limiar debe ser positivo e ter ata catro decimais.', date: 'Data de orixe',
  },
  ca: {
    title: 'Crear una alerta', intro: 'Tria les referències que vols seguir. Has de confirmar el correu abans d’activar la subscripció.',
    limitations: 'La cobertura és limitada i desigual; les dades recents no garanteixen que siguin representatives. Són preus d’estacions terrestres, no pressupostos de repartiment a domicili.',
    precision: 'Les comparacions utilitzen fins a quatre decimals, encara que els preus mostrats en tenen dos. Per canviar les preferències, cancel·la la subscripció i crea’n una altra.',
    email: 'Correu electrònic', national: 'Mitjana nacional', provincial: 'Mitjana provincial', province: 'Província',
    eligible: 'Només s’ofereixen províncies amb dades d’origen de menys de 30 dies.', loading: 'Carregant províncies…', loadError: 'No s’han pogut carregar les províncies. Pots continuar amb la mitjana nacional.', empty: 'Actualment no hi ha províncies disponibles.', choose: 'Selecciona una província',
    observations: 'observacions', mode: 'Tipus d’avís', threshold: 'Llindar de preu', periodic: 'Actualització periòdica', target: 'Preu objectiu (€/litre)', frequency: 'Freqüència', daily: 'Diària', weekly: 'Setmanal',
    submit: 'Sol·licitar subscripció', sending: 'Enviant…', successEmail: 'Revisa el correu electrònic i confirma la subscripció per activar l’alerta.', successPreferences: 'Per canviar les preferències, cancel·la la subscripció i crea’n una altra.', error: 'No s’ha pogut processar la sol·licitud. Revisa les dades i torna-ho a provar més tard.',
    invalid: 'Revisa el correu, selecciona almenys una referència i completa les opcions. El llindar ha de ser positiu i tenir fins a quatre decimals.', date: 'Data d’origen',
  },
  eu: {
    title: 'Sortu alerta', intro: 'Aukeratu jarraitu nahi dituzun erreferentziak. Harpidetza aktibatzeko, posta elektronikoa berretsi behar duzu.',
    limitations: 'Estaldura mugatua eta irregularra da; datu berriek ez dute adierazgarritasuna bermatzen. Lurreko estazioen prezioak dira, ez etxera banatzeko aurrekontuak.',
    precision: 'Konparazioek lau hamartar arte erabiltzen dituzte, nahiz eta erakutsitako prezioek bi izan. Hobespenak aldatzeko, harpidetza bertan behera utzi eta beste bat sortu.',
    email: 'Posta elektronikoa', national: 'Estatuko batezbestekoa', provincial: 'Probintziako batezbestekoa', province: 'Probintzia',
    eligible: 'Jatorrizko datuak duela 30 egun baino gutxiagokoak dituzten probintziak bakarrik eskaintzen dira.', loading: 'Probintziak kargatzen…', loadError: 'Ezin izan dira probintziak kargatu. Estatuko batezbestekoarekin jarrai dezakezu.', empty: 'Ez dago probintziarik erabilgarri une honetan.', choose: 'Aukeratu probintzia',
    observations: 'behaketa', mode: 'Abisu mota', threshold: 'Prezio-atalasea', periodic: 'Aldizkako eguneratzea', target: 'Helburuko prezioa (€/litro)', frequency: 'Maiztasuna', daily: 'Egunero', weekly: 'Astero',
    submit: 'Eskatu harpidetza', sending: 'Bidaltzen…', successEmail: 'Egiaztatu posta elektronikoa eta berretsi harpidetza alerta aktibatzeko.', successPreferences: 'Hobespenak aldatzeko, bertan behera utzi harpidetza eta sortu beste bat.', error: 'Ezin izan da eskaera prozesatu. Egiaztatu datuak eta saiatu berriro geroago.',
    invalid: 'Egiaztatu posta, aukeratu gutxienez erreferentzia bat eta osatu aukerak. Atalaseak positiboa izan behar du eta gehienez lau hamartar izan.', date: 'Jatorrizko data',
  },
};
