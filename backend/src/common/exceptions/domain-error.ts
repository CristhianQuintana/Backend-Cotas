export class DomainError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string,
    readonly details?: readonly { field: string; rules: string[] }[],
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export const ErrorCodes = {
  validation: 'VALIDATION_ERROR',
  unauthorized: 'UNAUTHORIZED',
  invalidCredentials: 'INVALID_CREDENTIALS',
  forbidden: 'FORBIDDEN',
  notFound: 'NOT_FOUND',
  conflict: 'CONFLICT',
  rateLimited: 'RATE_LIMITED',
  unsupportedMedia: 'UNSUPPORTED_MEDIA_TYPE',
  payloadTooLarge: 'PAYLOAD_TOO_LARGE',
  dependencyUnavailable: 'DEPENDENCY_UNAVAILABLE',
  dependencyTimeout: 'DEPENDENCY_TIMEOUT',
  upstreamAuth: 'UPSTREAM_AUTHENTICATION_FAILED',
  upstreamInvalid: 'UPSTREAM_INVALID_RESPONSE',
  playbackRejected: 'PLAYBACK_REFERENCE_REJECTED',
  internal: 'INTERNAL_ERROR',
  mfaAlreadyEnabled: 'MFA_ALREADY_ENABLED',
  mfaRequired: 'MFA_REQUIRED',
  mfaEnrollmentRequired: 'MFA_ENROLLMENT_REQUIRED',
  deviceLimit: 'DEVICE_LIMIT',
  deviceLinkInvalid: 'DEVICE_LINK_INVALID',
  deviceLinkExpired: 'DEVICE_LINK_EXPIRED',
  deviceLinkConsumed: 'DEVICE_LINK_CONSUMED',
  deviceLinkSealRequired: 'DEVICE_LINK_SEAL_REQUIRED',
  deviceLinkPublicKeyRequired: 'DEVICE_LINK_PUBLIC_KEY_REQUIRED',
  noActiveConnection: 'NO_ACTIVE_CONNECTION',
  googleTokenInvalid: 'GOOGLE_TOKEN_INVALID',
  googleEmailUnverified: 'GOOGLE_EMAIL_UNVERIFIED',
  accountLinkRequired: 'ACCOUNT_LINK_REQUIRED',
  identityConflict: 'IDENTITY_CONFLICT',
  loginNetworkRestricted: 'LOGIN_NETWORK_RESTRICTED',
  tvQrInvalid: 'TV_QR_INVALID',
  tvQrExpired: 'TV_QR_EXPIRED',
  tvQrClosed: 'TV_QR_CLOSED',
  tvQrLocked: 'TV_QR_LOCKED',
  tvQrAccountNotFound: 'TV_QR_ACCOUNT_NOT_FOUND',
} as const;

export const PublicMessages = {
  validation: 'La solicitud no es válida.',
  unauthorized: 'Autenticación requerida.',
  invalidCredentials: 'Credenciales inválidas.',
  forbidden: 'No tiene permiso para esta operación.',
  notFound: 'El recurso no existe.',
  sessionNotFound: 'La sesión no existe.',
  contentNotFound: 'El contenido no existe o no está disponible.',
  conflict: 'El recurso ya existe.',
  rateLimited: 'Demasiadas solicitudes. Inténtelo más tarde.',
  unsupportedMedia: 'El contenido debe ser application/json.',
  payloadTooLarge: 'El cuerpo de la solicitud excede el tamaño permitido.',
  invalidJson: 'El cuerpo de la solicitud no es JSON válido.',
  dependencyUnavailable: 'Una dependencia necesaria no está disponible.',
  dependencyTimeout: 'La fuente de contenido no respondió a tiempo.',
  upstreamAuth: 'No se pudo consultar la fuente de contenido.',
  upstreamInvalid: 'La fuente de contenido devolvió una respuesta no utilizable.',
  playbackRejected: 'No se pudo preparar una referencia de reproducción segura.',
  internal: 'No se pudo completar la operación.',
  mfaAlreadyEnabled: 'La verificación en dos pasos ya está activa.',
  mfaRequired: 'Se requiere el código de verificación en dos pasos.',
  mfaEnrollmentRequired: 'Debe activar la verificación en dos pasos antes de acceder al panel.',
  databaseUnavailable: 'La base de datos no está disponible.',
  deviceLimit:
    'Se alcanzó el límite de dispositivos. Se conservan los aparatos más antiguos; cierra uno desde la app o usa un dispositivo ya registrado.',
  deviceLinkInvalid: 'El código QR no es válido o ya no está pendiente.',
  deviceLinkExpired: 'El código QR expiró. Genere uno nuevo en el televisor.',
  deviceLinkConsumed: 'El código QR ya fue utilizado.',
  deviceLinkSealRequired:
    'Este código QR requiere la conexión Stream Code sellada para el televisor.',
  deviceLinkPublicKeyRequired:
    'Para transferir Stream Code el televisor debe enviar su clave pública.',
  noActiveConnection:
    'No hay una conexión Stream Code activa en el móvil para transferir al televisor.',
  googleTokenInvalid: 'El inicio de sesión con Google no es válido.',
  googleEmailUnverified: 'El correo de Google no está verificado.',
  accountLinkRequired:
    'Ya existe una cuenta COTAS con ese correo. Confirme la vinculación con su contraseña.',
  identityConflict: 'Esta identidad de Google ya está vinculada a otra cuenta.',
  loginNetworkRestricted:
    'El inicio de sesión COTAS solo está disponible desde la red corporativa.',
  tvQrInvalid: 'La sesión QR no es válida.',
  tvQrExpired: 'El código QR expiró. Genere uno nuevo en el televisor.',
  tvQrClosed: 'Esta sesión QR ya no está pendiente.',
  tvQrLocked: 'La sesión QR se bloqueó por demasiados intentos. Genere uno nuevo en el televisor.',
  tvQrAccountNotFound:
    'No existe una cuenta COTAS vinculada a esta cuenta de Google. Inicie sesión una vez con Google en la app COTAS.',
} as const;
