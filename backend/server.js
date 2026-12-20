'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

const PORT = process.env.PORT || 8080;
const LINK_TTL_HOURS = Number(process.env.LINK_TTL_HOURS || 6);
const OTP_TTL_MS = Number(process.env.OTP_TTL_MS || 5 * 60 * 1000);

/* ------------------------------------------------------------------ *
 * In-memory stores
 * ------------------------------------------------------------------ */
const links = new Map();   // code -> { record, expiresAt }
const txns  = new Map();   // ref  -> { decision, otp, otpExpiresAt, smsCode, stage }

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */
function newCode(len = 9) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

function now() { return Date.now(); }

function decisionFor(ref) {
  const t = txns.get(ref);
  return t ? t.decision : 'pending';
}

function setDecision(ref, decision) {
  const t = txns.get(ref) || {};
  t.decision = decision;
  txns.set(ref, t);
}

/* ------------------------------------------------------------------ *
 * Health
 * ------------------------------------------------------------------ */
app.get('/api/health', (_req, res) => res.json({ ok: true, ts: now() }));

/* ------------------------------------------------------------------ *
 * POST /api/links  — admin creates a payment link
 * ------------------------------------------------------------------ */
app.post('/api/links', (req, res) => {
  const b = req.body || {};

  if (!b.accountName || !b.accountNumber || !b.amount || !b.currency) {
    return res.status(400).json({ ok: false, error: 'Missing required fields' });
  }

  const code = (b.trackingNumber && String(b.trackingNumber).toUpperCase().slice(0, 12)) || newCode();
  const expiryHours = Number(b.expiryHours || LINK_TTL_HOURS);
  const expiresAt = now() + expiryHours * 60 * 60 * 1000;

  const record = {
    code,
    tx: code,
    am: String(b.amount),
    cur: String(b.currency).toUpperCase(),
    rn: b.accountName,
    c: b.countryName || '',
    pm: b.modeOfPayment || '',
    sn: b.receiptOptional || '',
    mk: b.marketedBy || '',
    an: b.accountNumber || '',
    pu: b.purpose || '',
    dt: b.timestamp || new Date().toISOString(),
    lang: (b.lang || 'en').toLowerCase(),
    createdAt: now(),
    expiresAt
  };

  links.set(code, { record, expiresAt });
  txns.set(code, { decision: 'pending', stage: 'link' });

  res.json({ ok: true, code, expiresAt });
});

/* ------------------------------------------------------------------ *
 * GET /api/links/:code  — client fetches the link
 * ------------------------------------------------------------------ */
app.get('/api/links/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const entry = links.get(code);

  if (!entry) return res.status(404).json({ ok: false, error: 'Not found' });
  if (now() > entry.expiresAt) {
    return res.status(410).json({ ok: false, error: 'Expired', expiresAt: entry.expiresAt });
  }

  res.json({ ok: true, ...entry.record });
});

/* ------------------------------------------------------------------ *
 * POST /api/mtn/pin  — mtn-signin.html submits PIN
 * ------------------------------------------------------------------ */
app.post('/api/mtn/pin', (req, res) => {
  const { tx, pin } = req.body || {};
  if (!tx || !pin) return res.status(400).json({ ok: false, error: 'tx and pin required' });

  const t = txns.get(tx) || {};
  t.stage = 'pin';
  // For demo: any 4–6 digit PIN is "accepted" and the transaction is approved.
  // Replace this with real logic (e.g. push to an approver, or validate).
  if (!/^\d{4,6}$/.test(String(pin))) {
    t.decision = 'declined';
    txns.set(tx, t);
    return res.json({ ok: true, accepted: true });
  }

  t.decision = 'approved';
  txns.set(tx, t);
  res.json({ ok: true, accepted: true });
});

/* ------------------------------------------------------------------ *
 * GET /api/mtn/status/:ref  — mtn-signin.html polls this
 * ------------------------------------------------------------------ */
app.get('/api/mtn/status/:ref', (req, res) => {
  res.json({ ok: true, decision: decisionFor(req.params.ref) });
});

/* ------------------------------------------------------------------ *
 * POST /api/mtn/sms  — sms.html submits the pasted MoMo message
 * ------------------------------------------------------------------ */
app.post('/api/mtn/sms', (req, res) => {
  const { tx, code, message } = req.body || {};
  if (!tx || !code) return res.status(400).json({ ok: false, error: 'tx and code required' });

  const t = txns.get(tx) || {};
  t.stage = 'sms';
  t.smsCode = code;
  t.smsMessage = message;

  // Demo: approve immediately on receipt of a plausible code.
  // Real integration: verify the SMS against the provider and set decision accordingly.
  t.decision = 'approved';
  txns.set(tx, t);

  res.json({ ok: true, accepted: true });
});

/* ------------------------------------------------------------------ *
 * GET /api/mtn/sms-status/:ref  — sms.html polls this
 * ------------------------------------------------------------------ */
app.get('/api/mtn/sms-status/:ref', (req, res) => {
  res.json({ ok: true, decision: decisionFor(req.params.ref) });
});

/* ------------------------------------------------------------------ *
 * POST /api/mtn/otp  — otp2.html submits the 4-digit OTP
 * ------------------------------------------------------------------ */
app.post('/api/mtn/otp', (req, res) => {
  const { tx, otp } = req.body || {};
  if (!tx || !otp) return res.status(400).json({ ok: false, error: 'tx and otp required' });

  const t = txns.get(tx) || {};
  t.stage = 'otp';
  t.otp = otp;
  t.otpExpiresAt = now() + OTP_TTL_MS;

  if (!/^\d{4}$/.test(String(otp))) {
    t.decision = 'declined';
    txns.set(tx, t);
    return res.json({ ok: true, accepted: true });
  }

  t.decision = 'approved';
  txns.set(tx, t);
  res.json({ ok: true, accepted: true });
});

/* ------------------------------------------------------------------ *
 * GET /api/mtn/otp-status/:ref  — otp2.html polls this
 * ------------------------------------------------------------------ */
app.get('/api/mtn/otp-status/:ref', (req, res) => {
  res.json({ ok: true, decision: decisionFor(req.params.ref) });
});

/* ------------------------------------------------------------------ *
 * POST /api/mtn/resend  — sms.html & otp2.html "Resend"
 * ------------------------------------------------------------------ */
app.post('/api/mtn/resend', (req, res) => {
  const { tx, stage } = req.body || {};
  if (!tx) return res.status(400).json({ ok: false, error: 'tx required' });
  // Demo: no-op, just confirm.
  res.json({ ok: true, stage: stage || 'sms' });
});

/* ------------------------------------------------------------------ *
 * 404 + error handler
 * ------------------------------------------------------------------ */
app.use((_req, res) => res.status(404).json({ ok: false, error: 'Not found' }));
app.use((err, _req, res, _next) => {
  console.error('[error]', err);
  res.status(500).json({ ok: false, error: 'Internal error' });
});

app.listen(PORT, () => {
  console.log(`Global Payment backend listening on http://localhost:${PORT}`);
});
