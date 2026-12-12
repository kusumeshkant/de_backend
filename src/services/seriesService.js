'use strict';

/**
 * Document series (05 §2.1, POS-INV-002/003/004/009/011).
 *
 * Number format `<prefix><I|B|R>/<FY>/<6-digit seq>`, e.g. W I/2627/000123
 * → 'WI/2627/000123' (scan-and-go) or 'C1I/2627/000123' (counter C1),
 * at most 16 characters. One counter per store × device × doc type × FY; a new
 * FY starts its own counter on the first bill on or after 1 April IST.
 *
 * allocate() must run inside the bill's transaction: if the bill aborts, the
 * increment rolls back and no number is burnt.
 */

const DocumentSeries = require('../models/DocumentSeries');
const { financialYear } = require('../utils/time');
const { markTransient } = require('../db/transaction');

const DOC_LETTER = Object.freeze({ INV: 'I', BOS: 'B', CN: 'R' });
const LETTER_DOC = Object.freeze({ I: 'INV', B: 'BOS', R: 'CN' });
const SCAN_GO_PREFIX = 'W';
const MAX_NUMBER_LENGTH = 16;
const SEQ_DIGITS = 6;
const NUMBER_RE = /^([A-Z][A-Z0-9]{0,3})([IBR])\/(\d{4})\/(\d{6})$/;

class SeriesError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SeriesError';
    this.code = code;
  }
}

/** FY code of an instant in IST: 1 Apr 2026 – 31 Mar 2027 → '2627'. */
const fyOf = (date) => financialYear(date);

function formatNumber(prefix, docType, fy, seq) {
  const letter = DOC_LETTER[docType];
  if (!letter) throw new SeriesError('INVALID_INPUT', `unknown docType ${docType}`);
  if (!/^[A-Z][A-Z0-9]{0,3}$/.test(prefix || '')) throw new SeriesError('INVALID_INPUT', `invalid series prefix ${prefix}`);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new SeriesError('INVALID_INPUT', `invalid sequence ${seq}`);
  const number = `${prefix}${letter}/${fy}/${String(seq).padStart(SEQ_DIGITS, '0')}`;
  if (number.length > MAX_NUMBER_LENGTH || String(seq).length > SEQ_DIGITS) {
    throw new SeriesError('SERIES_EXHAUSTED', `series ${prefix}${letter}/${fy} is full`);
  }
  return number;
}

/** Inverse of formatNumber; null when `number` is not in the format. */
function parseNumber(number) {
  const m = NUMBER_RE.exec(number || '');
  if (!m) return null;
  return { prefix: m[1], docType: LETTER_DOC[m[2]], fy: m[3], seq: Number(m[4]), series: `${m[1]}${m[2]}/${m[3]}` };
}

/**
 * Takes the next number of a series, inside `session`'s transaction.
 * @param {import('mongoose').ClientSession} session  required
 * @param {{storeId, deviceId?: *, docType: 'INV'|'BOS'|'CN', fy: string, prefix: string}} p
 * @returns {Promise<{number: string, seq: number}>}
 */
async function allocate(session, { storeId, deviceId = null, docType, fy, prefix }) {
  if (!session) throw new SeriesError('INVALID_INPUT', 'seriesService.allocate needs a transaction session');
  if (!/^\d{4}$/.test(fy || '')) throw new SeriesError('INVALID_INPUT', `invalid fy ${fy}`);
  formatNumber(prefix, docType, fy, 1); // validate before writing
  let doc;
  try {
    doc = await DocumentSeries.findOneAndUpdate(
      { storeId, deviceId: deviceId ?? null, docType, fy },
      { $inc: { next: 1 }, $setOnInsert: { prefix } },
      { upsert: true, new: true, session },
    );
  } catch (err) {
    // Two transactions creating the same new series: one wins the unique
    // index, the other reruns its whole unit of work and sees the winner.
    if (err && err.code === 11000) throw markTransient(err);
    throw err;
  }
  if (doc.prefix && doc.prefix !== prefix) {
    throw new SeriesError('SERIES_CONFLICT', `series exists with prefix ${doc.prefix}, not ${prefix}`);
  }
  return { number: formatNumber(prefix, docType, fy, doc.next), seq: doc.next };
}

/**
 * Per-series summary of issued documents (05 §2.5; GSTR-1 "documents issued")
 * and gaps (POS-INV-011), from a list of invoices.
 * Pure: the caller loads the invoices for the period.
 * @param {Array<{number: string, status: string}>} invoices
 * @returns {Array<{series, prefix, docType, fy, first, last, total, cancelled, net, cancelledNumbers: string[], missing: Array<{from: string, to: string, count: number}>}>}
 */
function summarise(invoices) {
  const bySeries = new Map();
  for (const inv of invoices || []) {
    const p = parseNumber(inv.number);
    if (!p) continue;
    if (!bySeries.has(p.series)) bySeries.set(p.series, { ...p, items: [] });
    bySeries.get(p.series).items.push({ seq: p.seq, number: inv.number, cancelled: inv.status === 'cancelled' });
  }
  const out = [];
  for (const s of bySeries.values()) {
    const items = s.items.sort((a, b) => a.seq - b.seq);
    const missing = [];
    for (let i = 1; i < items.length; i += 1) {
      const gap = items[i].seq - items[i - 1].seq - 1;
      if (gap > 0) {
        missing.push({
          from: formatNumber(s.prefix, s.docType, s.fy, items[i - 1].seq + 1),
          to: formatNumber(s.prefix, s.docType, s.fy, items[i].seq - 1),
          count: gap,
        });
      }
    }
    const cancelled = items.filter((x) => x.cancelled);
    out.push({
      series: s.series,
      prefix: s.prefix,
      docType: s.docType,
      fy: s.fy,
      first: items[0].number,
      last: items[items.length - 1].number,
      total: items.length,
      cancelled: cancelled.length,
      net: items.length - cancelled.length,
      cancelledNumbers: cancelled.map((x) => x.number),
      // A missing number was never issued online: an offline device that has
      // not synced yet (13), or a number burnt outside a transaction (a bug).
      missing,
    });
  }
  return out.sort((a, b) => a.series.localeCompare(b.series));
}

/**
 * Documents-issued summary and gap report for a store and period.
 * @param {{Invoice: import('mongoose').Model, storeId, from: Date, to: Date}} p  to is exclusive
 */
async function seriesReport({ Invoice, storeId, from, to }) {
  const invoices = await Invoice.find({ storeId, issuedAt: { $gte: from, $lt: to } })
    .select('number status').lean();
  return summarise(invoices);
}

module.exports = {
  DOC_LETTER,
  SCAN_GO_PREFIX,
  MAX_NUMBER_LENGTH,
  SeriesError,
  fyOf,
  formatNumber,
  parseNumber,
  allocate,
  summarise,
  seriesReport,
};
