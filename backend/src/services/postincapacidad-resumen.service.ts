import postgresService from './postgres.service';

/**
 * Resumen de la historia post-incapacidad que el paciente subió desde el link de WhatsApp
 * (Daniel, 27-nov-2026). Lo arma y lo guarda BSL-PLATAFORMA2 al terminar el Análisis
 * Postincapacidad (columna analisis_postincapacidad.resumen_medico, migración 0023 de ese repo).
 * Aquí solo se lee. Copia del servicio del mismo nombre en BSL-CONSULTAVIDEO (panel virtual).
 *
 * Las reglas de estado son copia de BSL-PLATAFORMA2 src/helpers/postincapacidad-estado.js
 * (expedienteParaMedico): si cambian allá, cambian aquí.
 */
export interface OrdenDelResumen {
  esEsta: boolean;              // false: la subió para otra orden de la misma persona
  fecha: string | null;
  tipoExamen: string | null;
}

export interface ResumenPostincapacidadRespuesta {
  disponible: boolean;          // false si la base todavía no tiene la columna (o falló la consulta)
  resumen: any | null;          // forma en BSL-PLATAFORMA2 src/helpers/postincapacidad-resumen.js
  origen: string | null;
  completadoAt: string | null;
  orden: OrdenDelResumen | null; // de qué orden es `resumen`
  otros: { resumen: any; origen: string | null; completadoAt: string | null; orden: OrdenDelResumen }[];
  enCurso: boolean;             // analizando o en cola (no huérfano)
  fallo: boolean;               // el último análisis falló o se cortó
  documentosSinEnviar: number;  // subió documentos que no se han analizado
  hayDocumentos: boolean;       // subió algo para esta orden
  // Hay un análisis terminado de antes de que existiera el resumen: abrirlo una vez en
  // Órdenes de PLATAFORMA2 lo arma y lo guarda.
  analisisSinResumen: boolean;
  // Contexto del caso que escribió la empresa al agendar desde su panel (BSL-PLATAFORMA2,
  // 11-dic-2026; columna "HistoriaClinica".observaciones_siigo). Sale aunque no haya historia subida.
  contextoCaso: string | null;
}

const MINUTOS_PROCESANDO = 8;
const MINUTOS_EN_COLA = 60;

const corriendo = (r: any): boolean => {
  if (!r) return false;
  const min = Number(r.minutos);
  if (r.estado === 'procesando') return min < MINUTOS_PROCESANDO;
  if (r.estado === 'en_cola') return min < MINUTOS_EN_COLA;
  return false;
};

const tieneResultado = (r: any): boolean => r.estado === 'completado' || !!r.resumen_medico;

const ordenDe = (r: any): OrdenDelResumen => ({
  esEsta: !!r.propia, fecha: r.orden_fecha || null, tipoExamen: r.orden_examen || null,
});

const VACIO: ResumenPostincapacidadRespuesta = {
  disponible: false, resumen: null, origen: null, completadoAt: null, orden: null, otros: [], enCurso: false,
  fallo: false, documentosSinEnviar: 0, hayDocumentos: false, analisisSinResumen: false,
  contextoCaso: null,
};

class PostincapacidadResumenService {
  async getResumen(historiaId: string, tenantId: string): Promise<ResumenPostincapacidadRespuesta> {
    const orden = await postgresService.query(
      `SELECT observaciones_siigo FROM "HistoriaClinica" WHERE "_id" = $1 AND tenant_id = $2 LIMIT 1`,
      [historiaId, tenantId]
    );
    const contextoCaso = (orden && orden[0] && String(orden[0].observaciones_siigo || '').trim()) || null;

    // La historia es de la persona, no de una sola orden (Daniel, 23-dic-2026): se traen los
    // expedientes de todas sus órdenes en la misma IPS (misma cédula), la orden abierta primero.
    // La cédula se compara limpia (sin espacios, puntos ni «(T)»). Cuentan también las órdenes
    // borradas: es común borrar una orden y volverla a crear.
    const rows = await postgresService.query(
      `SELECT a.id, a.orden_id, a.estado, a.origen, a.completado_at, a.resumen_medico,
              (a.orden_id = $2) AS propia,
              COALESCE(o."fechaAtencion", o."_createdDate") AS orden_fecha, o."tipoExamen" AS orden_examen,
              EXTRACT(EPOCH FROM (NOW() - a.updated_at)) / 60 AS minutos,
              (SELECT COUNT(*) FROM analisis_postincapacidad_documentos d
               WHERE d.analisis_id = a.id AND d.duplicado_de IS NULL)::int AS documentos,
              (SELECT COUNT(*) FROM analisis_postincapacidad_documentos d
               WHERE d.analisis_id = a.id AND d.duplicado_de IS NULL AND d.extraccion IS NULL
                 AND d.estado <> 'error')::int AS sin_leer
       FROM analisis_postincapacidad a
       LEFT JOIN "HistoriaClinica" o ON o."_id" = a.orden_id AND o.tenant_id = a.tenant_id
       WHERE a.tenant_id = $1
         AND (a.orden_id = $2 OR EXISTS (
               SELECT 1 FROM "HistoriaClinica" h
               WHERE h."_id" = $2 AND h.tenant_id = $1
                 AND LENGTH(UPPER(REGEXP_REPLACE(REGEXP_REPLACE(h."numeroId", '[(].*[)]', ''), '[^0-9A-Za-z]', '', 'g'))) >= 5
                 AND UPPER(REGEXP_REPLACE(REGEXP_REPLACE(h."numeroId", '[(].*[)]', ''), '[^0-9A-Za-z]', '', 'g'))
                   = UPPER(REGEXP_REPLACE(REGEXP_REPLACE(o."numeroId", '[(].*[)]', ''), '[^0-9A-Za-z]', '', 'g'))))
       ORDER BY (a.orden_id = $2) DESC, a.id DESC LIMIT 30`,
      [tenantId, historiaId]
    );
    if (rows === null) return { ...VACIO, contextoCaso };

    // Falló o sin enviar: solo lo de ESTA orden (lo de otra confundiría al médico).
    const conAlgo = rows.filter((r: any) => Number(r.documentos) > 0 || tieneResultado(r));
    const propias = conAlgo.filter((r: any) => r.propia);
    const listo = propias.find(tieneResultado) || conAlgo.find(tieneResultado) || null;
    const ultimo = propias[0] || null;
    const enCurso = conAlgo.some(corriendo);
    const fallo = !!ultimo && !enCurso && !corriendo(ultimo)
      && ['error', 'interrumpido', 'procesando', 'en_cola'].includes(ultimo.estado);

    // Las historias de sus demás órdenes: la más nueva de cada una.
    const vistas = new Set<string>(listo ? [listo.orden_id] : []);
    const otros = conAlgo
      .filter((r: any) => {
        if (!r.resumen_medico || vistas.has(r.orden_id)) return false;
        vistas.add(r.orden_id);
        return true;
      })
      .map((r: any) => ({ resumen: r.resumen_medico, origen: r.origen, completadoAt: r.completado_at, orden: ordenDe(r) }));

    return {
      disponible: true,
      resumen: listo ? listo.resumen_medico || null : null,
      origen: listo ? listo.origen : null,
      completadoAt: listo ? listo.completado_at : null,
      orden: listo ? ordenDe(listo) : null,
      otros,
      enCurso,
      fallo,
      documentosSinEnviar: ultimo && !corriendo(ultimo) ? Number(ultimo.sin_leer) || 0 : 0,
      hayDocumentos: propias.some((r: any) => Number(r.documentos) > 0),
      analisisSinResumen: !!listo && !listo.resumen_medico,
      contextoCaso,
    };
  }
}

export default new PostincapacidadResumenService();
