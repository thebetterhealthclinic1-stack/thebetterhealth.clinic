import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Exercise the actual page functions with isolated, in-memory dependencies.
const readPage = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const settings = readPage('settings.html');
const preview = readPage('preview.html');
const parent = readPage('parent-details.html');
const worklist = readPage('patient-details.html');

function pageFunction(source, name) {
  const start = source.search(new RegExp(`^    (?:async )?function ${name}\\(`, 'm'));
  assert.notEqual(start, -1, `Missing function ${name}`);
  const end = source.slice(start).search(/^    }\s*$/m);
  assert.notEqual(end, -1, `Missing end of ${name}`);
  return source.slice(start, start + end + 5);
}

function context(source, names, globals) {
  const scope = vm.createContext(globals);
  vm.runInContext(names.map((name) => pageFunction(source, name)).join('\n'), scope);
  return scope;
}

const defaults = {
  prescriptionLanguage: 'English', prescriptionFontFamily: 'Arial', prescriptionFontSize: 8,
  prescriptionFooterAlignment: 'left', prescriptionFrequencyFormat: 'text',
  prescriptionMarginsCm: { top: 1, bottom: 0.7, left: 0, right: 0.6 }, footerText: 'Default address'
};
const storage = new Map();
const localStorage = { setItem: (key, value) => storage.set(key, value), getItem: (key) => storage.get(key) ?? null };
const writes = [];
const settingScope = context(settings, [
  'normalizePrescriptionMargin', 'normalizePrescriptionLayout', 'cacheBrandingSettings',
  'buildClinicSettingsPayload', 'saveClinicSettingsToCloud', 'collectBrandingForm'
], {
  DEFAULT_BRANDING: defaults, PRESCRIPTION_FONT_FAMILIES: ['Arial'], PRESCRIPTION_FONT_SIZES: [8],
  PRESCRIPTION_BRANDING_STORAGE_KEY: 'branding', CLINIC_FIREBASE_NAMESPACE: 'clinics/kid',
  PRESCRIPTION_BRANDING_DOC_PATH: ['branding'], CLINIC_SETTINGS_DOC_PATH: ['settings'], CLINIC_DOC_PATH: ['clinic'],
  localStorage, db: {}, doc: (_, ...path) => path.join('/'), serverTimestamp: () => 'timestamp',
  setDoc: async (path, data) => { writes.push({ path, data }); },
  readBrandingSettings: () => defaults, getSavedGrowthChartStandard: () => 'IAP',
  collectPrescriptionLayoutForm: () => ({ prescriptionMarginsCm: { top: 3, bottom: 5, left: 1, right: 0 } }),
  clinicTitleInput: null, clinicAddressInput: null, doctorNameInput: null, doctorDetailsInput: null,
  footerTextInput: { value: '  ' }
});

await settingScope.saveClinicSettingsToCloud(settingScope.collectBrandingForm());
const saved = writes.find((write) => write.path === 'settings').data;
assert.equal(saved.footerText, '');
assert.equal(saved.sections.branding.footerText, '');
assert.equal(JSON.parse(storage.get('branding')).footerText, '');
assert.equal(saved.prescriptionMarginsCm.top, 3);
assert.equal(saved.prescriptionMarginsCm.bottom, 5);
assert.equal(saved.prescriptionMarginsCm.right, 0);

const sheetProperties = new Map();
const styles = {};
const previewScope = context(preview, [
  'normalizePrescriptionMargin', 'normalizePrescriptionLayout', 'applyPrescriptionLayoutStyles', 'applyPrintPageRule'
], {
  DEFAULT_BRANDING: defaults, PRESCRIPTION_FONT_FAMILIES: ['Arial'], PRESCRIPTION_FONT_SIZES: [8],
  rxSheet: { style: { setProperty: (key, value) => sheetProperties.set(key, value) } },
  getPrescriptionFontStack: () => 'Arial',
  document: { getElementById: (id) => styles[id], createElement: () => ({}), head: { appendChild: (el) => { styles[el.id] = el; } } }
});
previewScope.applyPrescriptionLayoutStyles(saved);
assert.equal(sheetProperties.get('--rx-margin-top'), '3cm');
assert.equal(sheetProperties.get('--rx-margin-right'), '0cm');
assert.match(styles['rx-print-page-rule'].textContent, /margin: 3cm 0cm 5cm 1cm/);
assert.match(preview, /\.rx-sheet\s*\{\s*min-height: auto;\s*padding: var\(--rx-margin-top/);
assert.match(preview, /const contentWidth = pageWidth - left - \(margins.right \* 10\)/);

const timeScope = context(worklist, ['formatWorklistTimestamp', 'getWorklistTimestamp'], {});
const iso = '2026-12-21T14:30:00Z';
assert.equal(timeScope.getWorklistTimestamp({}, [{ createdAt: { toMillis: () => Date.parse(iso) } }]), timeScope.formatWorklistTimestamp(iso));
assert.equal(timeScope.getWorklistTimestamp({}, [], [{ createdAtIso: iso }]), timeScope.formatWorklistTimestamp(iso));
assert.match(worklist, /class="worklist-item-time"/);

let storageListener;
let renders = 0;
const eventStart = preview.indexOf("    window.addEventListener('storage'");
const eventEnd = preview.indexOf('    initializePreview().catch', eventStart);
assert.ok(eventStart >= 0 && eventEnd > eventStart);
const eventScope = {
  window: { addEventListener: (_, listener) => { storageListener = listener; } },
  PRINT_HEADER_MODE_STORAGE_KEY: 'header', PRESCRIPTION_BRANDING_STORAGE_KEY: 'branding',
  isSettingsPreview: false, buildPreviewHtml: () => { renders++; },
  ensurePrescriptionSaved: () => { throw new Error('Settings must not save a prescription'); }
};
vm.runInNewContext(preview.slice(eventStart, eventEnd), eventScope);
storageListener({ key: 'branding' });
assert.equal(renders, 1);
assert.match(pageFunction(preview, 'ensurePrescriptionSaved'), /if \(isSettingsPreview\) return null/);
assert.match(settings, /setItem\(PRESCRIPTION_BRANDING_PREVIEW_KEY/);
assert.match(parent, /const pendingEdits = \[\.\.\.editedFields\]/);
assert.match(parent, /pendingEdits\.forEach/);
assert.match(parent, /childName: form\.elements\.childName\.value\.trim\(\)/);
assert.doesNotMatch(preview, /childName: historyRecord\.childName,/);
assert.match(pageFunction(preview, 'withPatientFallback'), /pick\(\s*patient\.childName,\s*merged\.childName/);

const handlers = {};
const form = { elements: {
  childName: { value: '  Sample Child  ' }, parentName: { value: 'Sample Parent' },
  phone: { value: '' }, dob: { value: '2026-01-01' }, gender: { value: 'Female' }, email: { value: '' }
}, addEventListener: (type, callback) => { handlers[type] = callback; } };
let patientWrite;
const submitStart = parent.indexOf("    form.addEventListener('submit'");
const submitEnd = parent.indexOf('    form.elements.dob.addEventListener', submitStart);
vm.runInNewContext(parent.slice(submitStart, submitEnd), {
  form, patientId: 'SAMPLE', db: {}, FIREBASE_COLLECTIONS: { patients: 'patients' },
  ageYearsInput: { value: '' }, ageMonthsInput: { value: '' }, ageDaysInput: { value: '' },
  parseAgePart: () => NaN, getAgeSnapshotAtDate: () => ({ ageYearsInput: 0, ageMonthsInput: 0, ageMonths: 0, label: '0 days' }),
  normalizePhone: (value) => value, serverTimestamp: () => 'timestamp',
  saveBtn: {}, setStatus: () => {}, doc: (_, ...path) => path.join('/'),
  setDoc: async (path, data) => { patientWrite = { path, data }; }, waitForPendingWrites: async () => {},
  readPatientDetailCache: () => null, writePatientDetailCache: () => {},
  sessionStorage: { getItem: () => null }, window: { setTimeout: () => {} }, console
});
await handlers.submit({ preventDefault() {} });
assert.equal(patientWrite.path, 'patients/SAMPLE');
assert.equal(patientWrite.data.childName, 'Sample Child');
assert.equal(patientWrite.data.parentName, 'Sample Parent');
console.log('Passed isolated checks for names, empty footer, timestamps, settings saves and margins.');
