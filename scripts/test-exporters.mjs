#!/usr/bin/env node
/**
 * Automated verification suite for ChatVault Chrome Extension:
 * - Manifest V3 structural & file reference checks
 * - Bilingual i18n locale parity & CWS description length checks
 * - Unit tests for TXT, CSV, JSON, HTML, and ZIP exporters (including real `unzip -t`)
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildExportFilename,
  exportToCsv,
  exportToHtml,
  exportToJson,
  exportToTxt,
  exportToZip,
  sanitizeFilename,
} from '../lib/exporters.js';

const ROOT = path.resolve(process.cwd());

// 1. Validate manifest.json
console.log('1. Checking manifest.json...');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
assert.equal(manifest.manifest_version, 3, 'Must be Manifest V3');
assert.ok(manifest.action && !manifest.action.default_popup, 'Action must exist without default_popup for sidePanel openPanelOnActionClick');
assert.ok(manifest.side_panel?.default_path, 'side_panel.default_path must exist');
assert.ok(fs.existsSync(path.join(ROOT, manifest.side_panel.default_path)), 'Side panel HTML must exist');
assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)), 'Service worker must exist');
assert.deepEqual(manifest.host_permissions, ['https://web.whatsapp.com/*'], 'host_permissions must be strictly scoped');

for (const [size, relPath] of Object.entries(manifest.icons)) {
  const full = path.join(ROOT, relPath);
  assert.ok(fs.existsSync(full), `Icon ${relPath} must exist`);
  const png = fs.readFileSync(full);
  // PNG width/height live at bytes 16..23 in IHDR
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  assert.equal(w, Number(size), `Icon ${relPath} width must be ${size}`);
  assert.equal(h, Number(size), `Icon ${relPath} height must be ${size}`);
}
console.log('   ✔ manifest.json & PNG icon dimensions verified');

// 2. Validate locales parity & CWS limits
console.log('2. Checking _locales (en & es)...');
const enLocale = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'));
const esLocale = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/es/messages.json'), 'utf8'));
const enKeys = Object.keys(enLocale).sort();
const esKeys = Object.keys(esLocale).sort();
assert.deepEqual(enKeys, esKeys, 'EN and ES locales must have identical keys');
assert.ok(enLocale.extDescription.message.length <= 132, 'EN short description must be <= 132 chars');
assert.ok(esLocale.extDescription.message.length <= 132, 'ES short description must be <= 132 chars');
assert.ok(enLocale.extName.message.length <= 75, 'EN name must be <= 75 chars');
assert.ok(esLocale.extName.message.length <= 75, 'ES name must be <= 75 chars');
console.log(`   ✔ ${enKeys.length} locale keys matched (EN desc: ${enLocale.extDescription.message.length}/132, ES desc: ${esLocale.extDescription.message.length}/132)`);

// 3. Verify all exporters with realistic multilingual + emoji + HTML-injection + media payload
console.log('3. Testing TXT, CSV, JSON, HTML, and ZIP exporters...');
const tinyPngBase64 = fs.readFileSync(path.join(ROOT, 'icons/icon-16.png')).toString('base64');
const sampleDataset = {
  meta: {
    sessionId: 'test_session',
    chatName: 'Familia & Amigos / 2026 🏡',
    exportedAt: '2026-11-29T19:30:00.000Z',
    dateFrom: '2026-11-01',
    dateTo: '2026-11-29',
    messageCount: 3,
    mediaCount: 1,
    stoppedEarly: false,
  },
  messages: [
    {
      index: 1,
      id: 'false_123@c.us_AAA',
      direction: 'in',
      sender: 'Ana López',
      text: '¡Hola! ¿Cómo estás? 😊\nTraigo "café", pan y <script>alert(1)</script>',
      timestampRaw: '19:05, 29/11/2026',
      isoDate: '2026-11-29T19:05:00.000Z',
      epochMs: Date.parse('2026-11-29T19:05:00.000Z'),
      type: 'text',
      quote: null,
      media: [],
    },
    {
      index: 2,
      id: 'true_123@c.us_BBB',
      direction: 'out',
      sender: 'You',
      text: '¡Genial! Mira esta foto 📸',
      timestampRaw: '19:07, 29/11/2026',
      isoDate: '2026-11-29T19:07:00.000Z',
      epochMs: Date.parse('2026-11-29T19:07:00.000Z'),
      type: 'image',
      quote: { author: 'Ana López', text: '¡Hola! ¿Cómo estás? 😊' },
      media: [
        {
          kind: 'image',
          mime: 'image/png',
          dataUrl: `data:image/png;base64,${tinyPngBase64}`,
          alt: 'Sample photo',
        },
      ],
    },
    {
      index: 3,
      id: 'sys_1',
      direction: 'system',
      sender: 'System',
      text: 'Messages and calls are end-to-end encrypted.',
      timestampRaw: '',
      isoDate: null,
      epochMs: null,
      type: 'system',
      quote: null,
      media: [],
    },
  ],
};

// Filename sanitization
assert.equal(sanitizeFilename('Familia / 2026: Test?'), 'Familia_2026_Test');
assert.ok(buildExportFilename('Chat Test', 'zip').endsWith('.zip'));

// TXT
const txt = exportToTxt(sampleDataset);
assert.ok(txt.includes('[19:05, 29/11/2026] Ana López: ¡Hola!'), 'TXT should include timestamp & sender');
assert.ok(txt.includes('> Ana López: ¡Hola!'), 'TXT should include quoted line');
assert.ok(txt.includes('--- Messages and calls are end-to-end encrypted. ---'), 'TXT should include system notice');

// CSV
const csv = exportToCsv(sampleDataset);
assert.ok(csv.startsWith('\uFEFFIndex,DateISO,Timestamp'), 'CSV must start with UTF-8 BOM and headers');
assert.ok(csv.includes('""café""'), 'CSV must double-escape quotes per RFC 4180');

// JSON
const jsonStr = exportToJson(sampleDataset);
const parsedJson = JSON.parse(jsonStr);
assert.equal(parsedJson.messages.length, 3);
assert.equal(parsedJson.meta.chatName, sampleDataset.meta.chatName);

// HTML (XSS escaping check)
const html = exportToHtml(sampleDataset);
assert.ok(!html.includes('<script>alert(1)</script>'), 'HTML must escape raw script tags');
assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'HTML must contain escaped script text');
assert.ok(html.includes(`data:image/png;base64,${tinyPngBase64}`), 'Standalone HTML must embed image');

// ZIP (write to temp file and verify with system `unzip -t`)
const zipBytes = await exportToZip(sampleDataset);
const tmpZip = path.join(os.tmpdir(), `chatvault-test-${Date.now()}.zip`);
fs.writeFileSync(tmpZip, zipBytes);
try {
  const unzipTest = execFileSync('unzip', ['-t', tmpZip], { encoding: 'utf8' });
  assert.ok(unzipTest.includes('No errors detected'), 'ZIP archive must pass unzip -t');
  assert.ok(unzipTest.includes('chat.html'), 'ZIP must contain chat.html');
  assert.ok(unzipTest.includes('chat.txt'), 'ZIP must contain chat.txt');
  assert.ok(unzipTest.includes('chat.csv'), 'ZIP must contain chat.csv');
  assert.ok(unzipTest.includes('chat.json'), 'ZIP must contain chat.json');
  assert.ok(unzipTest.includes('media/media_0001.png'), 'ZIP must contain decoded media file');
} finally {
  fs.unlinkSync(tmpZip);
}

console.log('   ✔ TXT, CSV, JSON, HTML, and ZIP (unzip -t verified) passed!');
console.log('\nAll checks passed successfully.');
