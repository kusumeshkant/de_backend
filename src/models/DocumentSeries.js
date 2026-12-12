'use strict';

const mongoose = require('mongoose');

/**
 * DocumentSeries (02 §2.3): one counter per store × device × document type ×
 * financial year. deviceId is null for the server series 'W' (scan-and-go).
 * `next` has no default: the first $inc on an upserted document makes it 1,
 * and after every allocation it holds the last number issued.
 * Only seriesService.allocate writes it, inside the bill's transaction.
 */
const documentSeriesSchema = new mongoose.Schema({
  storeId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: true },
  deviceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
  prefix:   { type: String, required: true },              // 'W', 'C1' … printed before the doc letter
  docType:  { type: String, enum: ['INV', 'BOS', 'CN'], required: true },
  fy:       { type: String, required: true, match: /^\d{4}$/ }, // '2627'
  next:     { type: Number },
}, { timestamps: true });

documentSeriesSchema.index({ storeId: 1, deviceId: 1, docType: 1, fy: 1 }, { unique: true });

module.exports = mongoose.models.DocumentSeries || mongoose.model('DocumentSeries', documentSeriesSchema);
