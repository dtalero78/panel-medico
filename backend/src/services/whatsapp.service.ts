import axios from 'axios';

/**
 * Servicio para enviar mensajes de WhatsApp de texto libre (API de Whapi).
 *
 * Dos instancias (dic-2026, Whapi se desconectó):
 * - `alertasWhatsApp`: alertas internas (OMEGA, SOFTSERVE). Salen por Thapi, el dispositivo vinculado
 *   de la 300 en BSL-PLATAFORMA2, que responde con la misma API: THAPI_URL
 *   (https://bsl-plataforma.com/api/thapi) y THAPI_TOKEN.
 * - la de siempre (default): la usa POST /api/video/whatsapp/send, que NO pide sesión. Se queda en
 *   Whapi (desconectado) a propósito: conectada a Thapi, cualquiera podría mandar mensajes desde la
 *   300 y hacer que WhatsApp la bloquee. Antes de moverla hay que ponerle autenticación.
 */
class WhatsAppService {
  private readonly apiUrl: string;
  private readonly token: string;
  private readonly nombre: string;
  private readonly maxRetries = 3;
  private readonly timeoutMs = 90000; // Thapi manda de a uno: puede tardar en llegar el turno

  constructor(opciones: { url?: string; token?: string; nombre?: string } = {}) {
    this.apiUrl = `${(opciones.url || 'https://gate.whapi.cloud').replace(/\/+$/, '')}/messages/text`;
    this.token = opciones.token ?? process.env.WHAPI_TOKEN ?? '';
    this.nombre = opciones.nombre || 'WHAPI_TOKEN';

    if (!this.token) {
      console.warn(`⚠️  ${this.nombre} no configurado - servicio de WhatsApp no disponible`);
    }
  }

  /**
   * Espera un tiempo determinado (para backoff exponencial)
   */
  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Envía un mensaje de texto por WhatsApp con reintentos automáticos
   * @param phone Número de teléfono SIN el prefijo + (ejemplo: 573001234567)
   * @param message Mensaje a enviar
   * @param attempt Número de intento actual (uso interno)
   * @returns Resultado del envío
   */
  async sendTextMessage(
    phone: string,
    message: string,
    attempt: number = 1
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.token) {
      console.error(`❌ ${this.nombre} no está configurado`);
      return {
        success: false,
        error: 'Token de WhatsApp no configurado'
      };
    }

    // Limpiar el número de teléfono (quitar + si existe)
    const cleanPhone = phone.startsWith('+') ? phone.substring(1) : phone;

    try {
      console.log(`📱 Enviando WhatsApp a: …${cleanPhone.slice(-4)} (intento ${attempt}/${this.maxRetries})`);

      const response = await axios.post(
        this.apiUrl,
        {
          typing_time: 0,
          to: cleanPhone,
          body: message,
        },
        {
          headers: {
            'accept': 'application/json',
            'authorization': `Bearer ${this.token}`,
            'content-type': 'application/json',
          },
          timeout: this.timeoutMs,
        }
      );

      console.log(`✅ WhatsApp enviado exitosamente a …${cleanPhone.slice(-4)}`);
      console.log('Respuesta WHAPI:', response.data);

      return { success: true };
    } catch (error: any) {
      // Solo se reintenta si el pedido no alcanzó a llegar (sin respuesta y error de conexión). Un
      // timeout o un 5xx pueden llegar DESPUÉS de que el mensaje salió: reintentar lo duplicaría.
      const noLlego = !error.response && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.code);
      const shouldRetry = noLlego && attempt < this.maxRetries;

      if (shouldRetry) {
        // Backoff exponencial (solo errores de conexión): 2s, 4s, 8s
        const backoffMs = Math.pow(2, attempt) * 1000;
        console.warn(
          `⚠️  Error en intento ${attempt}/${this.maxRetries}. ` +
          `Reintentando en ${backoffMs / 1000}s... ` +
          `(Razón: ${error.code})`
        );

        await this.sleep(backoffMs);
        return this.sendTextMessage(phone, message, attempt + 1);
      }

      // Error final después de todos los reintentos
      const errorMessage = this.getErrorMessage(error);
      console.error(
        `❌ Error enviando WhatsApp después de ${attempt} intentos:`,
        errorMessage
      );

      return {
        success: false,
        error: errorMessage
      };
    }
  }

  /**
   * Extrae un mensaje de error legible
   */
  private getErrorMessage(error: any): string {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return 'Timeout - El servicio de WhatsApp tardó demasiado en responder';
    }

    if (error.response?.status === 524) {
      return 'Error 524 - Timeout en el servidor de WhatsApp (Cloudflare)';
    }

    if (error.response?.data?.message) {
      return error.response.data.message;
    }

    if (error.message) {
      return error.message;
    }

    return 'Error desconocido al enviar WhatsApp';
  }
}

export default new WhatsAppService();

/** Alertas internas (OMEGA, SOFTSERVE) por Thapi. Sin THAPI_URL o THAPI_TOKEN no manda nada. */
export const alertasWhatsApp = new WhatsAppService({
  url: process.env.THAPI_URL || undefined,
  token: process.env.THAPI_URL ? (process.env.THAPI_TOKEN || '') : '',
  nombre: 'THAPI_URL/THAPI_TOKEN',
});
