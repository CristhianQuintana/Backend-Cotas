# Informe de integración — Stream Code por QR (transferencia sellada)

**Audiencia:** Flutter (móvil), Android TV, Tizen, webOS.  
**Backend:** `POST/GET /api/v1/auth/device-link/*`  
**Fecha:** 2026-12

## 1. Resumen de autenticación

| Mecanismo | Estado | Notas |
| --- | --- | --- |
| LOGIN COTAS (línea XUI en `POST /auth/login`) | **Retirado** | Incluye excepción histórica `demo123`. Responde `401 INVALID_CREDENTIALS`. |
| LOGIN DEMO | **Retirado** | Misma ruta; sin fallback a panel demo. |
| Correo + contraseña | Conservado | Username con `@`. |
| Google (`/auth/google`, tv-auth QR Google) | Conservado | `tv-auth` **sin cambios**. |
| Staff local + MFA | Conservado | Username sin `@` con hash local. |
| device-link clásico | Conservado | Solo tokens COTAS del TV. |
| device-link + Stream Code | **Nuevo** | Móvil sella la conexión activa; backend solo almacena/relaya el sobre. |

**Modelo de conexión (opción B):** no hay CRUD/bóveda permanente de conexiones IPTV en el backend. El TV descifra URL/user/pass en local y habla **directo** con el proveedor (player_api / catálogo / playback).

## 2. Diagrama de secuencia

```mermaid
sequenceDiagram
  participant TV
  participant API as BackendCotas
  participant Mobile
  participant IPTV as ProveedorXtream

  TV->>API: POST /auth/device-link/session<br/>(devicePublicKey, transferStreamCode=true)
  API-->>TV: linkCode, qrPayload, expiresIn, sealAlg
  Note over TV: Muestra QR; guarda clave privada local
  Mobile->>API: POST /auth/device-link/approve<br/>Bearer + linkCode + sealedConnection
  API->>API: Valida sesión, QR, uso único
  API-->>Mobile: approved + device
  TV->>API: GET /auth/device-link/session/:code?deviceId=
  API-->>TV: approved + COTAS tokens + sealedConnection
  TV->>TV: Descifra URL/user/pass; guarda en local
  TV->>IPTV: player_api / catálogo / playback (directo)
```

## 3. Contrato HTTP

Base: `https://api.cotasperu.com/api/v1` (pruebas según environment).

### 3.1 TV — crear sesión

`POST /auth/device-link/session` (público, rate-limit sensible)

```json
{
  "deviceId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "platform": "tv",
  "deviceName": "LG Living",
  "transferStreamCode": true,
  "devicePublicKey": "<base64url clave pública X25519 o SPKI>"
}
```

Respuesta 200:

```json
{
  "linkCode": "AB3K7N2P",
  "qrPayload": "cotas://device-link?code=AB3K7N2P&transfer=1&pk=<base64url>",
  "expiresIn": 120,
  "pollIntervalMs": 1000,
  "deviceId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "transferStreamCode": true,
  "sealAlg": "x25519-sealbox-v1"
}
```

- Si `transferStreamCode=true` y falta `devicePublicKey` → `400 DEVICE_LINK_PUBLIC_KEY_REQUIRED`.
- Sin `transferStreamCode` (clientes antiguos): respuesta con `transferStreamCode: false`, `sealAlg: null`, QR sin `&transfer=1`.

### 3.2 Móvil — aprobar

`POST /auth/device-link/approve` (Bearer del usuario COTAS)

```json
{
  "linkCode": "AB3K7N2P",
  "deviceName": "cuarto02",
  "sealedConnection": {
    "ciphertext": "<base64url>",
    "nonce": "<base64url>",
    "alg": "x25519-sealbox-v1"
  }
}
```

- Reto con transferencia **sin** `sealedConnection` → `400 DEVICE_LINK_SEAL_REQUIRED`.
- **Nunca** enviar URL/user/pass en claro.
- Cupo de dispositivos: misma política (`reject` al llenar) → `DEVICE_LIMIT`.
- QR expirado / inválido / consumido: mismos códigos que device-link clásico.

### 3.3 TV — poll / canje

`GET /auth/device-link/session/:code?deviceId=<mismo-del-create>`

Estados:

| status | Contenido |
| --- | --- |
| `pending` | `{ expiresIn }` |
| `expired` / `denied` | sin tokens |
| `approved` | tokens COTAS + `device` + opcional `sealedConnection` (primera entrega) |
| `consumed` | sin tokens; dentro de ~120 s tras la primera entrega puede incluir de nuevo `sealedConnection` para reintento de red |

Tras canje exitoso el TV:

1. Guarda access/refresh COTAS (sesión del aparato).
2. Descifra el sobre con su clave privada.
3. Persiste URL/user/pass **solo en almacenamiento local seguro**.
4. Usa Stream Code directo al proveedor.

## 4. Formato del sobre y clave pública

| Campo | Valor |
| --- | --- |
| `sealAlg` | `x25519-sealbox-v1` (único aceptado en approve) |
| Clave pública TV | base64url, 32–512 chars: raw X25519 (32 bytes) o SPKI exportado |
| Clave privada | **solo en el TV**; nunca al backend |
| Plaintext sugerido (apps) | JSON UTF-8 `{ "url", "username", "password", "provider"?: string }` cifrado al pubkey del TV |
| Ciphertext / nonce | base64url; el backend no interpreta el contenido |

El QR **no** lleva secretos IPTV: solo `code`, `transfer=1` y la clave **pública** (`pk`).

## 5. Requisitos por plataforma

### Flutter (móvil)

- Tras escanear QR con `transfer=1`:
  - Tomar `pk` del deep link (misma pubkey que el TV envió al create; el backend la incluye en `qrPayload`).
  - Leer la **conexión Stream Code activa** del almacenamiento local.
  - Si no hay conexión activa → no llamar approve; UX `NO_ACTIVE_CONNECTION`.
  - Sellar el plaintext JSON con esa pubkey (`x25519-sealbox-v1`).
  - Approve con Bearer + `sealedConnection`.
- Tras approve, el TV aparece en `GET /devices`.

### Android TV / Tizen / webOS

1. Generar par X25519 (o compatible con `x25519-sealbox-v1`).
2. `POST .../session` con `transferStreamCode: true` + `devicePublicKey`.
3. Mostrar QR con `code`, `transfer=1`, `pk=<misma pubkey>` (usar el `qrPayload` del create).
4. Poll cada `pollIntervalMs` (~1 s).
5. En `approved`: guardar tokens; descifrar `sealedConnection`; guardar conexión local.
6. Catálogo/playback IPTV: **directo al proveedor**, no vía backend COTAS.
7. Si `DELETE /devices/{id}` desde el móvil o se pierde la sesión COTAS: la app TV debe dejar de usar la conexión local (obligación documentada).

Clientes antiguos sin `transferStreamCode` siguen recibiendo solo tokens COTAS.

## 6. Códigos de error relevantes

| Código | HTTP | Cuándo |
| --- | --- | --- |
| `DEVICE_LINK_PUBLIC_KEY_REQUIRED` | 400 | Create con transfer sin pubkey |
| `DEVICE_LINK_SEAL_REQUIRED` | 400 | Approve de transfer sin sobre |
| `NO_ACTIVE_CONNECTION` | 409 | Approve/poll inconsistente (sobre faltante en canje) |
| `DEVICE_LINK_INVALID` | 404/409 | Código inválido / estado incorrecto |
| `DEVICE_LINK_EXPIRED` | 410 | QR expirado |
| `DEVICE_LINK_CONSUMED` | 409 | Ya usado (approve) |
| `DEVICE_LIMIT` | 409 | Cupo lleno |
| `INVALID_CREDENTIALS` | 401 | Login línea XUI / demo (retirado) |

## 7. Seguridad

- Backend **nunca** descifra el sobre ni loguea ciphertext completo / URL / user / pass.
- Auditoría: `auth.device_link_approve` con `transferStreamCode: true|false`.
- HTTPS en producción (Nginx).
- Uso único de tokens en poll; sobre reentregable solo ~120 s.

## 8. Pruebas (backend)

| Prueba | Resultado |
| --- | --- |
| Unit login correo / staff MFA | OK (regresión) |
| Unit login línea XUI / demo123 | `401 INVALID_CREDENTIALS` |
| Unit device-link clásico | OK |
| Unit transfer: create sin pubkey | error controlado |
| Unit transfer: approve sin seal → error; con seal → poll entrega una vez + retry window | OK |
| E2E device-link clásico + transfer (fake seal) | Cubierto en `api.e2e-spec.ts` |

## 9. Visibilidad y cierre remoto

Tras descifrar el sobre en el TV, llamar `PUT /devices/me/stream-code` con `source: "qr_transfer"` para que el móvil lo vea en Mis dispositivos. El cierre desde el móvil usa `DELETE /devices/:id` + FCM `device_force_logout`.

Ver informe completo: [INFORME_CIERRE_SESION_Y_STREAM_CODE_MOVIL.md](./INFORME_CIERRE_SESION_Y_STREAM_CODE_MOVIL.md).

## 10. Fuera de alcance

- CRUD/bóveda permanente de conexiones Stream Code en backend.
- Proxy de catálogo/playback a proveedores arbitrarios.
- Sustituir o apagar `tv-auth` Google.
- Exigir que el servidor IPTV sea COTAS.
