# Runbook técnico — instalación MSS

Solo para el equipo. El cliente no recibe este archivo.

El checklist de fases está en [INSTALL-CLIENTE-NUEVO.md](../INSTALL-CLIENTE-NUEVO.md).
Acá van comandos y trampas de Firebase / Windows.

Instalación dedicada: **un proyecto Firebase por cliente**.

---

## 1. Herramientas

- Node.js 20+
- Firebase CLI: `npm install -g firebase-tools` y `firebase login`
- Acceso al proyecto GCP/Firebase del cliente (plan **Blaze**)
- PowerShell en las PCs de planta (Windows)

## 2. Proyecto Firebase

1. Crear proyecto en https://console.firebase.google.com/
2. Habilitar **Firestore** en modo producción, región `southamerica-east1` salvo que el cliente pida otra.
3. Habilitar **Hosting** y **Functions**.
4. En la raíz del repo del cliente:

```json
{
  "projects": { "default": "<project_id_del_cliente>" }
}
```

Ajustar también el target de Hosting en `.firebaserc` / `firebase.json` si no se usa `mss-guard`.

5. Variables de Cloud Functions (no copiar las de Bacar):

| Variable | Notas |
|----------|--------|
| `JWT_SECRET` | Obligatorio. Largo y único por cliente. |
| `SETUP_KEY` | Bootstrap de usuarios. Cambiar el default de `auth.js`. |
| `ALLOWED_ORIGINS` | Orígenes del frontend (`https://<hosting>.web.app`, `localhost:3000` si hace falta). |
| `UBIKA_API_URL` / `UBIKA_API_TOKEN` | Solo si hay flota UBIKA. |

Plantilla: `functions/.env.example`. No commitear `.env` ni `serviceAccountKey.json`.

6. Frontend:

- Producción: `frontend-libro-guardia/.env.production` → `REACT_APP_API_BASE_URL=/api`
- Desarrollo: `.env.development` apuntando a **ese** Functions, no a Bacar.

## 3. Marca (automatizable)

Desde `frontend-libro-guardia/`:

```powershell
npm run test:brand
npm run scaffold-brand -- --from ..\clients\<cliente>.json --force
npm run apply-brand
```

Sin `--force` no pisa un `companyName` distinto al actual. `--dry-run` no escribe; si la marca actual es otra, sumá `--force` para ver el preview. El archivo de `logoFile` tiene que existir o el comando aborta sin tocar `brand.js`. Favicons no los genera el scaffold (dependen de `sharp`, que no es dependencia del frontend).

## 4. Verificación antes de desplegar

```powershell
cd frontend-libro-guardia
npm install
npm run test:brand
npm test -- --watchAll=false
npm run build

cd ..\functions
npm install
npm test
```

Confirmar que `public/index.html` y `public/manifest.json` quedaron con el `appTitle` / `theme-color` del cliente (`apply-brand` corre en `prebuild`).

## 5. Deploy

**GitHub Actions:** secret `FIREBASE_SERVICE_ACCOUNT` (JSON de cuenta de servicio con rol Firebase Admin) en el repo del cliente. Push a `main` o *Actions → CI → Run workflow*. Cómo generar el JSON: [README.md](../README.md) § Deploy.

**Manual:**

```powershell
firebase use <project_id_del_cliente>
firebase deploy --only "hosting,functions"
```

Fallback histórico: `.\scripts\deploy-firebase.ps1` (revisar que el `project_id` sea el del cliente).

El puente SR201 **no** se despliega desde Actions. En planta:

```powershell
.\scripts\deploy-sr201-bridge.ps1
```

## 6. Primeros usuarios

Opción A — HTTP (una vez, con `SETUP_KEY`):

`POST /api/setup/initial-users` con header `x-setup-key` o body `setupKey`.

La respuesta trae, para cada usuario creado, una contraseña inicial al azar (`initialPassword`). Se muestra **una sola vez**: anotala en ese momento. Con esa contraseña solo se puede entrar a elegir una nueva; hasta cambiarla, la cuenta no ve ni hace nada más. Las cuentas de prueba (`prueba.*`) solo se crean si se manda `includeTestUsers: true`; no hace falta en producción.

Opción B — script local (hace falta `functions/serviceAccountKey.json` del **cliente**):

```powershell
cd functions
node create-admin.js admin <password-temporal>
```

Entrar y cambiar la contraseña (`mustChangePassword` / “Mi contraseña”).

## 7. Hardware en planta

La guía que hay que seguir en la PC es [scripts/LEEME.md](../scripts/LEEME.md): `01` / `01b` / `02` para la estación (NSSM), `03` / `03b` para apertura a distancia, `04` / `05` / `05b` para BioStar.

[INSTALACION-SR201.md](./INSTALACION-SR201.md) y [INSTALACION-LECTOR-PUERTA.md](./INSTALACION-LECTOR-PUERTA.md) quedaron viejos (`sr201-bridge.js`, `door-reader-bridge.js`, `instalar-lector.cmd`). No usarlos para una instalación nueva.

| Qué | Doc |
|-----|-----|
| Relé / molinete SR201 | [INSTALACION-SR201.md](./INSTALACION-SR201.md) — obsoleto, ver LEEME |
| Lector desatendido | [INSTALACION-LECTOR-PUERTA.md](./INSTALACION-LECTOR-PUERTA.md) — obsoleto, ver LEEME |
| Multi-puertas | [MULTI-PUERTAS.md](./MULTI-PUERTAS.md) |
| Citados (carpeta Excel/CSV) | [CITACIONES-FOLDER-BRIDGE.md](./CITACIONES-FOLDER-BRIDGE.md) — módulo opcional |
| GPS flota | [GPS-PROVEEDOR.md](./GPS-PROVEEDOR.md) — API del proveedor, no hardware en el vehículo |

La app en Firebase no habla TCP con el relé: hace falta PC local + puente HTTP.

En la PC de garita que corre `programa-apertura-internet.js`, dejar **sincronización automática de hora de Windows** activada. Si el reloj se desfasa más de 60 s respecto de la nube, las aperturas legítimas se rechazan (HMAC de `POST /pulse`).

HMAC `/pulse` — orden de despliegue (mismo día, no invertir):

1. Copiar/reiniciar el puente en la garita (`programa-apertura-internet.js`).
2. Recién ahí desplegar Cloud Functions.
3. Nunca Functions antes que la garita: el puente nuevo **exige** HMAC si hay `bridgeSecret`; Functions viejo no firma y deja de abrir.

## 8. Watchdog de los daemons de garita

Los puentes SR201 y BioStar se ejecutan como tareas programadas de Windows,
no con PM2 ni NSSM:

- SR201: tarea `BacarGuard-SR201-Bridge`, wrapper
  `scripts\arrancar-apertura-internet-servicio.cmd`, log
  `scripts\apertura-internet.service.log`.
- BioStar: tarea `MSSGuard-BioStar-Bridge`, wrapper
  `scripts\arrancar-biostar-servicio.cmd`, log
  `scripts\biostar.service.log`.

Cada tarea arranca con Windows, reintenta hasta 3 veces con intervalo de
1 minuto, no tiene límite de duración y tiene un segundo trigger diario a
las 04:00. Ese trigger permite un nuevo intento si ya se agotaron los tres
reinicios; no genera un proceso duplicado cuando la tarea sigue corriendo.
Cada ejecución deja fecha y hora de inicio en el log.

El watchdog de esas dos tareas recupera un proceso que **terminó**. El heartbeat
informa por mail cuando el puente deja de reportar. Los reinicios no reemplazan
esa señal.

La estación (`programa-estacion.js`) es distinta: corre como servicio NSSM, que
solo reinicia si el proceso se cierra. `01-instalar-estacion.cmd` registra
además la tarea `MSSGuard-Estacion-Watchdog`. Cada 1 minuto mira
`http://127.0.0.1:<puerto>/status`. Si no responde 3 veces seguidas, hace
`nssm restart` del servicio. Una respuesta HTTP (aunque sea 401) cuenta como
vivo: no reinicia por clave equivocada. El script es
`scripts\_interno\vigilar-estacion.ps1` y la decisión del contador está en
`scripts\lib\watchdogSettings.js` (`nextStationHealthState`). Si la estación
se instaló antes, corré `01b` una vez para registrar esa tarea.

### Instalar, verificar y rearmar

Los instaladores verifican obligatoriamente la configuración leída desde
Windows, el estado `Ready`/`Running`, el principal `SYSTEM`, el wrapper, el
proceso `node.exe` correcto y:

- SR201: `GET http://127.0.0.1:5022/health`.
- BioStar: líneas nuevas en `biostar.service.log` después del arranque.

Si una verificación falla, PowerShell termina con código distinto de cero.
Para inspeccionar manualmente:

```powershell
Get-ScheduledTask -TaskName BacarGuard-SR201-Bridge
Get-ScheduledTask -TaskName MSSGuard-BioStar-Bridge
Get-ScheduledTask -TaskName MSSGuard-Estacion-Watchdog
Get-ScheduledTaskInfo -TaskName BacarGuard-SR201-Bridge
Get-ScheduledTaskInfo -TaskName MSSGuard-BioStar-Bridge
```

Si se agotaron los tres reinicios o se cambió una configuración, rearmar con:

```powershell
.\scripts\02-reiniciar-estacion.cmd
.\scripts\03b-reiniciar-apertura-por-internet.cmd
.\scripts\05b-reiniciar-servicio-biostar.cmd
```

Esos `.cmd` llaman a `scripts\_interno\reiniciar-estacion.ps1`,
`reiniciar-apertura-internet.ps1` y `reiniciar-biostar.ps1`.

No abrir una CMD manual con el mismo `.js`: puede duplicar BioStar u ocupar
el puerto 5022 e impedir que arranque la tarea SR201.

### Prueba de recuperación, solo en PC/VM de laboratorio

No matar procesos ni registrar tareas de prueba en la garita real. El fixture
`scripts\_interno\watchdog-crash-fixture.js` escucha en localhost y termina
intencionalmente con código 1:

```powershell
node .\scripts\_interno\watchdog-crash-fixture.js 15022 5000
```

En una tarea descartable de laboratorio, usar ese comando como acción y los
mismos settings (`RestartCount=3`, `RestartInterval=1 minuto`,
`ExecutionTimeLimit=0`). Confirmar que vuelve a escuchar en menos de 70 s
después de cada caída y que, agotados los tres reinicios, deja de relanzarse.
Eliminar la tarea descartable al terminar. Nunca usar los nombres de tarea,
puertos ni configuraciones productivas para esta prueba.

## 9. Lo que no hay que hacer

- Reusar Firestore, reglas o secrets de otra instalación.
- Correr `scaffold-brand` sobre el árbol de Bacar “para probar” (sin `--force` ahora aborta; con `--force` sí pisa).
- Dejar el API Node+Mongo de `legacy/` — está descartado.
- Prometer Citados o un GPS que no sea UBIKA como “ya incluido” sin el conector.
