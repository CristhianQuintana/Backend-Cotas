# Informe — Cierre remoto de sesión y Stream Code visible (móvil + TV)

**Audiencia:** Flutter (móvil), Android TV, Tizen, webOS.  
**Backend:** `GET/DELETE /api/v1/devices`, `PUT/DELETE /api/v1/devices/me/stream-code`  
**Fecha:** 2026-12  
**Relacionado:** [INFORME_INTEGRACION_STREAM_CODE_QR.md](./INFORME_INTEGRACION_STREAM_CODE_QR.md)

## 1. Resumen

| Capacidad | Qué hace |
| --- | --- |
| Stream Code visible | El TV (con sesión COTAS) reporta metadatos del Stream Code activo. Aparece en `GET /devices` para el móvil. |
| Cierre remoto real | `DELETE /devices/:id` revoca sesión COTAS del TV, invalida tickets de ese aparato y envía FCM `device_force_logout` al TV para detener el player y borrar Stream Code local. |

**Prerrequisito:** el TV **debe** estar vinculado a la cuenta COTAS (device-link / Google / correo). Un Stream Code “solo” sin sesión COTAS **no** aparece en la app.

No se guarda la contraseña del Stream Code en el backend (solo host + username enmascarado + origen).

## 2. Flujos

```mermaid
sequenceDiagram
  participant Mobile
  participant API as BackendCotas
  participant TV
  participant IPTV as ProveedorXtream

  Note over TV: Sesión COTAS activa
  TV->>API: PUT /devices/me/stream-code
  API-->>TV: 204
  Mobile->>API: GET /devices
  API-->>Mobile: streamCode.active true
  Mobile->>API: DELETE /devices/:tvId
  API->>API: Revoca device sessions tickets
  API->>TV: FCM device_force_logout
  API->>Mobile: FCM device_session_closed
  TV->>TV: Stop player limpia tokens y Stream Code
  Note over IPTV: Sin credenciales locales no hay reproducción
```

## 3. Contrato HTTP

Base: `https://api.cotasperu.com/api/v1` (pruebas según environment).  
Auth: `Authorization: Bearer <accessToken>`.

### 3.1 Listar dispositivos (móvil)

`GET /devices`

```json
{
  "used": 2,
  "limit": 5,
  "inactiveAfterSeconds": 300,
  "items": [
    {
      "id": "uuid-tv",
      "platform": "TV",
      "deviceName": "LG Living",
      "status": "ACTIVE",
      "presence": "online",
      "lastSeenAt": "2026-12-07T17:00:00.000Z",
      "createdAt": "2026-12-01T10:00:00.000Z",
      "current": false,
      "streamCode": {
        "active": true,
        "source": "manual",
        "host": "iptv.example.com:8080",
        "usernameMasked": "abo***23",
        "updatedAt": "2026-12-07T16:55:00.000Z"
      }
    },
    {
      "id": "uuid-phone",
      "platform": "ANDROID",
      "deviceName": "Pixel",
      "status": "ACTIVE",
      "presence": "online",
      "lastSeenAt": "2026-12-07T17:01:00.000Z",
      "createdAt": "2026-11-20T08:00:00.000Z",
      "current": true,
      "streamCode": {
        "active": false,
        "source": null,
        "host": null,
        "usernameMasked": null,
        "updatedAt": null
      }
    }
  ]
}
```

| Campo `streamCode` | Valores |
| --- | --- |
| `active` | `true` si el TV reportó conexión activa |
| `source` | `manual` \| `qr_transfer` \| `null` |
| `host` | Host/base (sin userinfo ni password) |
| `usernameMasked` | Texto corto enmascarado (p. ej. `abo***23`) |
| `updatedAt` | ISO-8601 o `null` |

UI móvil sugerida:

- Badge **Stream Code** si `streamCode.active === true`.
- Subtítulo con origen: “Manual” / “Por QR”.
- Mostrar `host` + `usernameMasked` (opcional).
- Acción **Cerrar sesión** → `DELETE /devices/:id` (sin cambio de path).

### 3.2 Reportar Stream Code (TV)

`PUT /devices/me/stream-code` → **204**

```json
{
  "source": "manual",
  "host": "https://iptv.example.com:8080",
  "usernameMasked": "abo***23"
}
```

Reglas:

- Requiere Bearer del **dispositivo actual** (`deviceId` en el access token).
- `source`: solo `manual` o `qr_transfer`.
- `host`: URL o host; el backend normaliza a `host[:port]` y **rechaza** userinfo (`user:pass@...`).
- **Nunca** enviar password.
- Llamar tras:
  - ingreso manual de Stream Code, **o**
  - descifrar el sobre del QR sellado (`qr_transfer`).

### 3.3 Limpiar Stream Code (TV)

`DELETE /devices/me/stream-code` → **204**

Cuando el usuario borra la conexión IPTV en el TV (sin cerrar la cuenta COTAS).

### 3.4 Cerrar dispositivo (móvil)

`DELETE /devices/:id` → **204**

Efectos en backend:

1. Device → `REVOKED`; sesiones del TV revocadas (`SECURITY`).
2. Metadatos `streamCode` del device limpiados.
3. Tickets de playback **solo** de ese `deviceId` invalidados.
4. FCM al TV: `device_force_logout` (si tenía `pushToken`).
5. FCM a otros aparatos: `device_session_closed` (quitar de la lista en UI).

Errores: `404` si el id no existe / no es del usuario / ya no está ACTIVE.

## 4. Push FCM

| `data.type` | Destino | Acción app |
| --- | --- | --- |
| `device_force_logout` | **TV cerrado** | Stop player; borrar tokens COTAS; borrar Stream Code local; volver a login/QR. |
| `device_session_closed` | **Otros** (móvil) | Quitar `deviceId` del listado; toast “Se cerró la sesión en …”. |
| `device_inactive` | Otros | Badge inactivo (sin logout). |

Payload `data` (strings): `type`, `deviceId`, `deviceName`.

### 4.1 TV — handler `device_force_logout` (obligatorio)

1. Detener reproducción inmediatamente.
2. Borrar access/refresh COTAS del secure storage.
3. Borrar Stream Code / credenciales IPTV locales.
4. Navegar a pantalla de vinculación (QR / login).
5. Opcional: `DELETE /devices/me/stream-code` si aún hay sesión válida (normalmente ya no).

### 4.2 Fallback sin FCM (Tizen/webOS o token ausente)

Si el TV no recibe push:

- El próximo `POST /auth/refresh` o `POST /devices/heartbeat` con sesión revocada → **401**.
- Tratar ese 401 igual que `device_force_logout` (limpiar todo y salir).

Sin limpieza local, el TV puede seguir hablando **directo** al proveedor Xtream (Option B). El push/401 es lo que corta la UX.

## 5. Checklist QA

### Móvil

- [ ] Tras Stream Code manual en TV vinculado, `GET /devices` muestra badge / `streamCode.active`.
- [ ] Tras QR sellado + `PUT` del TV, origen `qr_transfer`.
- [ ] `DELETE /devices/:tvId` quita el TV de la lista (y llega `device_session_closed` si FCM).
- [ ] El celular **sigue** reproduciendo si tenía ticket propio (no se invalidan tickets de otros devices).

### TV

- [ ] Tras `PUT` manual, el móvil ve el acceso.
- [ ] Al recibir `device_force_logout`, el player para y se limpia Stream Code + sesión.
- [ ] Sin FCM: revocar desde móvil → refresh/heartbeat 401 → mismo cleanup.
- [ ] `DELETE /devices/me/stream-code` deja `streamCode.active: false` en el móvil al refrescar.

## 6. Errores útiles

| Código | Cuándo |
| --- | --- |
| `404 NOT_FOUND` | Device inexistente / sin `deviceId` en token / no ACTIVE |
| `400 VALIDATION_ERROR` | `host` inválido o con credenciales embebidas |
| `401 UNAUTHORIZED` | Sesión ya revocada (post cierre remoto) |

## 7. Fuera de alcance

- Ver Stream Code sin cuenta COTAS en el TV.
- Guardar password IPTV en backend.
- Cambiar el path de `DELETE /devices/:id`.
