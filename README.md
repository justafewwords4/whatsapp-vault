# ChatVault — Exportador Local de Chats (Chrome Extension MV3)

Extensión de Google Chrome (Manifest V3) 100% local y bilingüe (Español / Inglés) para exportar conversaciones de **WhatsApp Web** sin hacer scroll manual ni capturas de pantalla.

## Formatos soportados
- **HTML**: Página visual autocontenida con burbujas de chat, divisores de fecha, citas, imágenes y modo claro/oscuro.
- **PDF**: Visor optimizado para impresión (`@media print` + `Guardar como PDF`).
- **TXT**: Transcripción limpia en texto plano.
- **CSV**: Compatible con Microsoft Excel y Google Sheets (RFC 4180 + BOM UTF-8).
- **JSON**: Datos estructurados con metadatos, citas y timestamps.
- **Paquete ZIP**: Archivo `.zip` generado localmente que incluye `chat.html`, `chat.txt`, `chat.csv`, `chat.json` y carpeta `media/` con las imágenes y stickers capturados.

## Probar localmente en Google Chrome
1. Abre `chrome://extensions` en Google Chrome.
2. Activa **Modo de desarrollador** (arriba a la derecha).
3. Haz clic en **Cargar descomprimida** y selecciona esta carpeta (`download_whatsapp_conversations`).
4. Abre [https://web.whatsapp.com](https://web.whatsapp.com) y selecciona cualquier chat.
5. Haz clic en el icono de **ChatVault** en la barra de Chrome para abrir el **Panel Lateral**.

## Scripts útiles
- Regenerar iconos PNG (16, 32, 48, 128):
  ```bash
  node scripts/generate-icons.mjs
  ```
- Ejecutar pruebas automatizadas de los exportadores y el generador ZIP:
  ```bash
  node scripts/test-exporters.mjs
  ```
- Empaquetar el `.zip` limpio listo para subir a la Chrome Web Store:
  ```bash
  bash scripts/package-extension.sh
  ```

## Publicación en Chrome Web Store
Consulta [CHROMEWEBSTORE.md](./CHROMEWEBSTORE.md) para textos de ficha (EN/ES), justificaciones de permisos y checklist previo a envío, y [PRIVACY.md](./PRIVACY.md) para alojar la política de privacidad pública.

---
*Herramienta local independiente. No afiliada a WhatsApp LLC ni a Meta Platforms, Inc.*
