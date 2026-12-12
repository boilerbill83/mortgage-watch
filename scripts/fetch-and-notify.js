#!/usr/bin/env node
/**
 * fetch-and-notify.js
 * 1. Fetches 30yr + 15yr fixed from FRED API (Freddie Mac authoritative data)
 * 2. Reads the weekly market analysis from analysis/latest.md (falls back to a
 *    plain summary of the rate changes when missing or stale)
 * 3. Computes 7/14/30-day changes from FRED historical data directly
 * 4. Computes refi breakeven against your own loan (data/mortgage-config.json)
 * 5. Sends SMS via Twilio
 */

import twilio from 'twilio';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_PATH = path.join(__dirname, '..', 'data', 'history.json');

const FRED_BASE = 'https://api.stlouisfed.org/fred/series/observations';
const DASHBOARD_URL = 'https://boilerbill83.github.io/mortgage-watch/';

// ── 1. Fetch from FRED API ────────────────────────────────────────────────────

async function fetchFRED(seriesId, limit = 35) {
  const url = new URL(FRED_BASE);
  url.searchParams.set('series_id', seriesId);
  url.searchParams.set('api_key', process.env.FRED_API_KEY);
  url.searchParams.set('file_type', 'json');
  url.searchParams.set('sort_order', 'desc');
  url.searchParams.set('limit', limit);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`FRED API error: ${res.status} ${res.statusText}`);
  const data = await res.json();

  if (!data.observations?.length) throw new Error(`No observations for ${seriesId}`);

  return data.observations
    .filter(o => o.value !== '.')
    .sort((a, b) => new Date(a.date) - new Date(b.date));
}

function getLatest(observations) {
  return observations[observations.length - 1];
}

function getRateOnOrBefore(observations, daysAgo) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - daysAgo);
  for (let i = observations.length - 1; i >= 0; i--) {
    if (new Date(observations[i].date) <= cutoff) {
      return parseFloat(observations[i].value);
    }
  }
  return null;
}

function formatChange(current, previous) {
  if (previous === null) return 'no data yet';
  const diff = current - previous;
  const sign = diff > 0 ? '▲' : diff < 0 ? '▼' : '–';
  return `${sign}${Math.abs(diff).toFixed(2)}%`;
}

// ── 2. Weekly analysis from a file committed in the repo ─────────────────────
// analysis/latest.md is written each week (after Freddie Mac publishes on
// Thursday). Format:
//   Survey: YYYY-MM-DD        <- Freddie Mac survey date the text covers
//   Analysis: 2-3 sentences
//   Outlook: 1 sentence
// It is used only when its survey date matches the latest FRED survey;
// otherwise we fall back to a plain summary built from the rate changes.

const ANALYSIS_PATH = path.join(__dirname, '..', 'analysis', 'latest.md');

function loadAnalysis(surveyDate) {
  if (!fs.existsSync(ANALYSIS_PATH)) return null;
  const text = fs.readFileSync(ANALYSIS_PATH, 'utf8');
  const field = name => text.match(new RegExp(`^${name}:\\s*(.+)$`, 'mi'))?.[1].trim();
  const survey = field('Survey');
  const analysis = field('Analysis');
  if (!survey || !analysis) return null;
  if (survey !== surveyDate) {
    console.log(`analysis/latest.md is for ${survey}, latest survey is ${surveyDate} — using fallback.`);
    return null;
  }
  return { analysis, outlook: field('Outlook') || null };
}

function fallbackAnalysis(rate30, c7, c30) {
  return `30yr fixed is ${rate30.toFixed(2)}% (${c7} over 7d, ${c30} over 30d).`;
}

// ── 3. Refi breakeven vs. your own loan ───────────────────────────────────────
// Loan details live in data/mortgage-config.json, committed to the repo.

const MORTGAGE_CONFIG_PATH = path.join(__dirname, '..', 'data', 'mortgage-config.json');

function loadMortgageConfig() {
  if (!fs.existsSync(MORTGAGE_CONFIG_PATH)) return null; // refi tracking is optional
  return JSON.parse(fs.readFileSync(MORTGAGE_CONFIG_PATH, 'utf8'));
}

function monthsBetween(from, to) {
  return (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth());
}

function amortizedPayment(principal, annualRatePct, termMonths) {
  const r = annualRatePct / 100 / 12;
  if (r === 0) return principal / termMonths;
  const growth = Math.pow(1 + r, termMonths);
  return principal * r * growth / (growth - 1);
}

function computeRefi(currentRate30yr, config) {
  const elapsed = monthsBetween(new Date(config.asOfDate), new Date());
  const remainingMonths = Math.max(config.paymentsRemaining - elapsed, 1);

  const spread = config.yourRate - currentRate30yr; // positive = market is cheaper than you
  const newPayment = amortizedPayment(config.loanBalance, currentRate30yr, remainingMonths);
  const monthlySavings = config.monthlyPI - newPayment;
  const closingCosts = config.loanBalance * config.closingCostPct;
  const breakevenMonths = monthlySavings > 0 ? closingCosts / monthlySavings : null;

  let verdict;
  if (spread >= config.refiThresholdPct && breakevenMonths !== null && breakevenMonths <= 36) {
    verdict = 'worth-it';
  } else if (spread > 0) {
    verdict = 'getting-closer';
  } else {
    verdict = 'hold';
  }

  return { spread, verdict, newPayment, monthlySavings, closingCosts, breakevenMonths, remainingMonths };
}

function buildRefiBlock(refi, config) {
  if (!refi) return '';

  const verdictText = {
    'worth-it':      `🎯 Worth checking — market is ${refi.spread.toFixed(2)}% below your ${config.yourRate}%`,
    'getting-closer': `Getting closer — market is ${refi.spread.toFixed(2)}% below your ${config.yourRate}% (threshold: ${config.refiThresholdPct}%)`,
    'hold':          `Hold — market is at or above your ${config.yourRate}% rate`,
  }[refi.verdict];

  const lines = ['', 'Your refi status:', verdictText];
  if (refi.monthlySavings > 0) {
    const breakeven = refi.breakevenMonths !== null ? `${Math.round(refi.breakevenMonths)} mo` : '—';
    lines.push(`Est. savings: $${refi.monthlySavings.toFixed(0)}/mo · breakeven ~${breakeven} on ~$${refi.closingCosts.toFixed(0)} closing costs`);
  }
  return lines.join('\n');
}

// ── 4. Build SMS ──────────────────────────────────────────────────────────────

function buildSMS({ obs30, obs15, aiData, refi, mortgageConfig }) {
  const latest30 = getLatest(obs30);
  const latest15 = getLatest(obs15);
  const rate30 = parseFloat(latest30.value);
  const rate15 = parseFloat(latest15.value);

  const c7  = formatChange(rate30, getRateOnOrBefore(obs30, 7));
  const c14 = formatChange(rate30, getRateOnOrBefore(obs30, 14));
  const c30 = formatChange(rate30, getRateOnOrBefore(obs30, 30));

  const surveyDate = new Date(latest30.date).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric'
  });

  return [
    `🏠 MortgageWatch — ${surveyDate}`,
    `(Freddie Mac weekly survey)`,
    ``,
    `30yr fixed: ${rate30.toFixed(2)}%`,
    `15yr fixed: ${rate15.toFixed(2)}%`,
    ``,
    `30yr changes:`,
    `  7d:  ${c7}`,
    `  14d: ${c14}`,
    `  30d: ${c30}`,
    ``,
    aiData ? aiData.analysis : fallbackAnalysis(rate30, c7, c30),
    ``,
    aiData?.outlook ? `Outlook: ${aiData.outlook}` : null,
    buildRefiBlock(refi, mortgageConfig),
    ``,
    `Dashboard: ${DASHBOARD_URL}`
  ].filter(line => line !== null).join('\n');
}

// ── 5. Save history ───────────────────────────────────────────────────────────

function saveHistory({ obs30, obs15, aiData, refi, mortgageConfig }) {
  const latest30 = getLatest(obs30);
  const latest15 = getLatest(obs15);

  let history = [];
  if (fs.existsSync(HISTORY_PATH)) {
    history = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
  }

  const alreadyExists = history.some(h => h.date === latest30.date);
  if (!alreadyExists) {
    history.push({
      date: latest30.date,
      rate30yr: latest30.value,
      rate15yr: latest15.value,
      rate5arm: null,
      rateFha:  null,
      source30yr: 'FRED/Freddie Mac',
      source5arm: null,
      analysis: aiData ? aiData.analysis : null,
      outlook: aiData ? aiData.outlook : null,
      ...(refi ? {
        yourRate: mortgageConfig.yourRate,
        loanBalance: mortgageConfig.loanBalance,
        refiSpread: +refi.spread.toFixed(3),
        refiVerdict: refi.verdict,
        refiMonthlySavings: +refi.monthlySavings.toFixed(2),
        refiBreakevenMonths: refi.breakevenMonths !== null ? Math.round(refi.breakevenMonths) : null,
        refiClosingCosts: +refi.closingCosts.toFixed(2),
      } : {})
    });
    fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
    fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2));
    console.log('History saved, entries:', history.length);
  } else {
    console.log('Entry for', latest30.date, 'already exists, skipping.');
  }
}

// ── 6. Send SMS ───────────────────────────────────────────────────────────────

async function sendSMS(message) {
  const client = twilio(
    process.env.TWILIO_ACCOUNT_SID,
    process.env.TWILIO_AUTH_TOKEN
  );
  const result = await client.messages.create({
    body: message,
    from: process.env.TWILIO_FROM_NUMBER,
    to:   process.env.TWILIO_TO_NUMBER
  });
  console.log('SMS sent:', result.sid);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('Fetching FRED data (30yr, 15yr)…');
  const [obs30, obs15] = await Promise.all([
    fetchFRED('MORTGAGE30US'),
    fetchFRED('MORTGAGE15US'),
  ]);
  console.log(`30yr: ${getLatest(obs30).value}% (survey: ${getLatest(obs30).date})`);
  console.log(`15yr: ${getLatest(obs15).value}% (survey: ${getLatest(obs15).date})`);

  const aiData = loadAnalysis(getLatest(obs30).date);
  console.log(aiData ? 'Using analysis/latest.md' : 'No current analysis file — using fallback summary.');

  const mortgageConfig = loadMortgageConfig();
  const refi = mortgageConfig ? computeRefi(parseFloat(getLatest(obs30).value), mortgageConfig) : null;
  if (refi) {
    console.log(`Refi: spread ${refi.spread.toFixed(2)}%, verdict ${refi.verdict}`);
  } else {
    console.log('Refi tracking not configured (set YOUR_MORTGAGE_RATE etc. to enable) — skipping.');
  }

  const sms = buildSMS({ obs30, obs15, aiData, refi, mortgageConfig });
  console.log('\nSMS preview:\n' + sms);
  console.log('\nCharacter count:', sms.length, '| Segments:', Math.ceil(sms.length / 153));

  saveHistory({ obs30, obs15, aiData, refi, mortgageConfig });

  await sendSMS(sms);
  console.log('Done.');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
