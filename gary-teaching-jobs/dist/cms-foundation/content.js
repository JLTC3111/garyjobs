export const CMS_VERSION = '1.0.0';
export const CONTENT_STATUSES = Object.freeze(['draft', 'review', 'published', 'archived']);
export const LOCALES = Object.freeze(['en', 'vi']);
export function getValue(record, key) { return key.split('.').reduce((value, part) => value?.[part], record); }
export function parsePositiveNumber(value) {
  // Older vacancies may store a decimal string. Do not coerce booleans, arrays or hexadecimal.
  const number = typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : value;
  return Number.isFinite(number) && number > 0 ? number : null;
}
export function positiveNumberOrChecked(record, field) {
  return getValue(record, field.positiveUnlessChecked) === true || parsePositiveNumber(getValue(record, field.key)) !== null;
}
export function setValue(record, key, value) {
  const parts = key.split('.');
  if (parts.some(part => ['__proto__', 'prototype', 'constructor'].includes(part))) throw new Error('Invalid field');
  let target = record;
  for (const part of parts.slice(0, -1)) target = target[part] ??= {};
  target[parts.at(-1)] = value;
}
export function emptyEntry(kind) {
  return { kind, slug: '', title_en: '', title_vi: '', summary_en: '', summary_vi: '', body_en: '', body_vi: '', seo_title_en: '', seo_title_vi: '', seo_description_en: '', seo_description_vi: '', data: {}, status: 'draft', version: 0 };
}
/** A title-derived URL name. The application adapter resolves uniqueness on save. */
export function titleSlug(record) {
  const titles = [record.title_en, record.title_vi].map(value => String(value || '').trim());
  if (!titles.some(Boolean)) return '';
  const normalize = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 150).replace(/-$/g, '');
  return titles.map(normalize).find(Boolean) || normalize(String(record.kind || 'content')) || 'content';
}
export function fieldsFor(collection) {
  return (collection.fields || []).flatMap(field => field.bilingual
    ? LOCALES.map(locale => ({ ...field, key: `data.${field.key}_${locale}`, locale, bilingual: false }))
    : [{ ...field, key: field.key.includes('.') ? field.key : `data.${field.key}` }]);
}
export function safeMediaUrl(value) {
  if (typeof value !== 'string' || /[\u0000-\u0020\\]/.test(value)) return '';
  if (/^\/(?!\/)/.test(value)) return value;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''; } catch { return ''; }
}
export function validateEntry(record, collection, publish = false) {
  const issues = [];
  const issue = (code, field, params = {}) => issues.push({ code, field, params, severity: 'critical' });
  const automatic = collection.automaticSlug && !record.id;
  const slug = automatic ? titleSlug(record) : record.slug || '';
  // A missing new title is reported on its visible title field, not a hidden URL field.
  if ((!automatic || slug) && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 180)) issue('cms-slug', 'slug', { slug });
  if (!String(record.title_en || '').trim() && !String(record.title_vi || '').trim()) issue('cms-title-missing', 'title_en', { language: 'en / vi' });
  if (publish) {
    const requiredText = collection.publishTextFields || LOCALES.flatMap(locale => ['title', 'summary', ...(collection.requireBody === false ? [] : ['body'])].map(field => `${field}_${locale}`));
    for (const key of requiredText) {
      const [field, locale] = key.split('_'), value = String(record[key] || '').trim(), minimum = collection.publishMinimums?.[field] || 1;
      if (!value) { if (!issues.some(item => item.field === key)) issue(`cms-${field}-missing`, key, {language: locale}); }
      else if ([...value].length < minimum) issue('cms-text-too-short', key, {minimum, count: [...value].length, language: locale});
    }
  }
  for (const field of fieldsFor(collection)) {
    const value = getValue(record, field.key);
    if (field.positiveUnlessChecked) {
      if (!positiveNumberOrChecked(record, field)) issue('cms-hours-invalid', field.key);
      continue;
    }
    if (field.type === 'checkbox') {
      if (value != null && typeof value !== 'boolean') issue('cms-option-invalid', field.key);
      continue;
    }
    if (publish && field.required && (value === null || value === undefined || typeof value === 'string' && !value.trim() || Array.isArray(value) && !value.length)) issue('cms-field-required', field.key, { field: field.label?.en || field.key, language: field.locale || '' });
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      const text = String(value).trim();
      if (publish && field.minLength !== undefined && [...text].length < field.minLength) issue('cms-text-too-short', field.key, {minimum: field.minLength, count: [...text].length, language: field.locale || ''});
      if (field.maxLength !== undefined && [...text].length > field.maxLength) issue('cms-text-too-long', field.key, {maximum: field.maxLength, count: [...text].length, language: field.locale || ''});
      if (publish && field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) issue('cms-email-invalid', field.key);
      if (field.type === 'url' && !safeMediaUrl(String(value))) issue('cms-url-invalid', field.key);
      if (field.type === 'number' && (!Number.isFinite(Number(value)) || field.min !== undefined && Number(value) < field.min || field.max !== undefined && Number(value) > field.max)) issue('cms-number-invalid', field.key);
      if (field.type === 'select' && (publish || !field.allowUnknownDraft) && !(field.preservePublished && record.published_at && !field.excludedValues?.includes(String(value))) && !field.options?.some(option => String(typeof option === 'object' ? option.value : option) === String(value))) issue('cms-option-invalid', field.key);
      if (field.type === 'date') {
        const parsed = new Date(text + 'T00:00:00Z'), valid = /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
        if (!valid) issue('cms-date-invalid', field.key);
        else if (publish && field.minDate && text < (field.minDate === 'today' ? new Date().toISOString().slice(0, 10) : field.minDate)) issue('cms-date-past', field.key, {minimum: field.minDate});
      }
    }
  }
  return issues;
}
export function contentSeoFindings(record, collection) {
  const issues = validateEntry(record, collection, true).map(issue => ({ ...issue, id: issue.code + ':' + issue.field, category: 'content' }));
  for (const locale of LOCALES) {
    const title = String(record[`seo_title_${locale}`] || record[`title_${locale}`] || '').trim();
    const description = String(record[`seo_description_${locale}`] || record[`summary_${locale}`] || '').trim();
    if (title && (title.length < 20 || title.length > 65)) issues.push({ id: `cms-title-length:${locale}`, code: 'cms-seo-title-length', params: { language: locale, count: title.length }, severity: 'warning', category: 'content' });
    if (description && (description.length < 70 || description.length > 170)) issues.push({ id: `cms-description-length:${locale}`, code: 'cms-seo-description-length', params: { language: locale, count: description.length }, severity: 'warning', category: 'content' });
  }
  if (!issues.some(issue => issue.severity === 'critical')) issues.push({ id: 'cms-translation-complete', code: collection.publishTextFields ? 'cms-publication-ready' : 'cms-translation-complete', params: {}, severity: 'passed', category: 'content' });
  return issues;
}
