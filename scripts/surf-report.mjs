#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const LAT = 40.58;
const LON = -73.82;
const NOAA_STATION = '8531680';
const ROCKAWAY_SURFLINE_ID = '5842041f4e65fad6a7708852';
const SURFLINE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const M_TO_FT = 3.281;
const KMH_TO_MPH = 1 / 1.609;

const __dirname = dirname(fileURLToPath(import.meta.url));

// REPORT_DAY=today (morning-of) or tomorrow (evening-before). The report is
// only sent when the wind is forecast to be offshore during the dawn–noon
// window of that day; REPORT_FORCE=1 sends regardless (for testing).
const DAY_OFFSET = process.env.REPORT_DAY === 'tomorrow' ? 1 : 0;
const FORCE = process.env.REPORT_FORCE === '1';
const MIN_OFFSHORE_HOURS = 3; // of the 7 hourly rows (5 AM–11 AM)
const TZ = 'America/New_York';

// YYYY-MM-DD in New York time, offset by whole days from now.
function nyDate(offset = 0) {
  return new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: TZ });
}

// Read the static Surfline snapshot written by surfline-snapshot.mjs, if fresh.
function loadSurflineSnapshot() {
  try {
    const path = join(__dirname, '..', 'public', 'data', 'surfline', `${ROCKAWAY_SURFLINE_ID}.json`);
    const snap = JSON.parse(readFileSync(path, 'utf8'));
    if (snap?.current?.surfMin == null || !snap.fetchedAt) return null;
    if (Date.now() - new Date(snap.fetchedAt).getTime() > SURFLINE_MAX_AGE_MS) return null;
    return snap;
  } catch {
    return null;
  }
}

const COMPASS_POINTS = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];

function degreesToCompass(deg) {
  if (deg == null) return '—';
  const idx = Math.round(((deg % 360) + 360) % 360 / 22.5) % 16;
  return COMPASS_POINTS[idx];
}

function metersToFeet(m) {
  if (m == null) return 0;
  return m * M_TO_FT;
}

function kmhToMph(kmh) {
  if (kmh == null) return 0;
  return kmh * KMH_TO_MPH;
}

// Rockaway faces south: offshore = wind from N quadrants (270-360, 0-90)
function windType(deg) {
  if (deg == null) return 'Unknown';
  const d = ((deg % 360) + 360) % 360;
  if ((d >= 270 && d <= 360) || (d >= 0 && d <= 90)) return 'Offshore';
  if (d >= 135 && d <= 225) return 'Onshore';
  return 'Cross';
}

function surfVerdict(heightM, windDeg, periodS) {
  const ft = metersToFeet(heightM);
  const lo = Math.floor(ft);
  const hi = Math.ceil(ft + 0.3);
  const range = `${Math.max(1, lo)}-${Math.max(1, hi)}ft`;
  const wt = windType(windDeg);

  if (heightM < 0.3) return { label: 'Flat', summary: 'Flat. Rest day.' };
  if (wt === 'Offshore' && periodS > 10 && heightM > 0.6)
    return { label: 'Clean', summary: `Clean ${range} on long-period swell. Get out there.` };
  if (wt === 'Offshore')
    return { label: 'Clean', summary: `Clean ${range} but short period. Worth a paddle.` };
  if (wt === 'Cross' && heightM > 0.3)
    return { label: 'Decent', summary: `${range} with light winds. Decent session.` };
  if (wt === 'Onshore')
    return { label: 'Choppy', summary: `${range} but choppy with onshore winds. Manage expectations.` };
  return { label: 'Mixed', summary: `${range}. Mixed conditions.` };
}

function sizeLabel(heightM) {
  if (heightM < 0.3) return 'Flat';
  if (heightM < 0.6) return 'Small';
  if (heightM < 1.2) return 'Fun size';
  if (heightM < 2.0) return 'Solid';
  if (heightM < 3.0) return 'Pumping';
  return 'XXL';
}

function formatDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

function shortDay(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric' });
}

function pad(str, len) {
  return String(str).padEnd(len);
}

function formatTideTime(t) {
  const d = new Date(t.replace(' ', 'T'));
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
}

function yyyymmdd(offset = 0) {
  return nyDate(offset).replace(/-/g, '');
}

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

// Target day's dawn-to-noon rows from a Surfline snapshot (face height + wind type).
function buildSurflineHourly(snap, targetDate) {
  const tz = TZ;
  const rows = [];
  for (const e of snap.hourly || []) {
    const d = new Date(e.timestamp * 1000);
    if (d.toLocaleDateString('en-CA', { timeZone: tz }) !== targetDate) continue;
    const hour = parseInt(d.toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hour12: false }), 10);
    if (hour < 5 || hour > 11) continue;
    const wType = e.windType || 'Cross';
    rows.push({
      raw: e,
      hour,
      heightStr: `${e.surfMin}-${e.surfMax}ft`,
      windMph: e.windSpeed ?? 0,
      windDir: degreesToCompass(e.windDirection),
      windType: wType,
      score: (e.surfMax ?? 0) * (wType === 'Offshore' ? 1.5 : wType === 'Onshore' ? 0.7 : 1.0),
    });
  }
  return rows;
}

async function main() {
  const today = yyyymmdd(0);
  const endDate = yyyymmdd(2);
  const targetDate = nyDate(DAY_OFFSET);

  const urls = {
    marineDaily: `https://marine-api.open-meteo.com/v1/marine?latitude=${LAT}&longitude=${LON}&daily=wave_height_max,swell_wave_height_max,wave_period_max,wave_direction_dominant,swell_wave_direction_dominant&models=ncep_gfswave016&timezone=America%2FNew_York&forecast_days=8`,
    marineHourly: `https://marine-api.open-meteo.com/v1/marine?latitude=${LAT}&longitude=${LON}&hourly=wave_height,swell_wave_height,wave_period,wave_direction,swell_wave_direction&models=ncep_gfswave016&timezone=America%2FNew_York&forecast_days=2`,
    weatherDaily: `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&daily=wind_speed_10m_max,wind_direction_10m_dominant,temperature_2m_max,temperature_2m_min,precipitation_sum&timezone=America%2FNew_York&forecast_days=8`,
    weatherHourly: `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&hourly=wind_speed_10m,wind_direction_10m&timezone=America%2FNew_York&forecast_days=2`,
    tides: `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station=${NOAA_STATION}&product=predictions&begin_date=${today}&end_date=${endDate}&datum=MLLW&time_zone=lst_ldt&units=english&interval=hilo&application=KarlKiserSurf&format=json`,
  };

  const results = await Promise.allSettled(
    Object.entries(urls).map(async ([key, url]) => [key, await fetchJSON(url)])
  );

  const data = {};
  const errors = [];
  for (const r of results) {
    if (r.status === 'fulfilled') {
      const [key, val] = r.value;
      data[key] = val;
    } else {
      errors.push(r.reason.message);
    }
  }

  if (!data.marineDaily || !data.marineHourly) {
    console.error('Marine data unavailable — skipping report.', errors);
    process.exit(1);
  }

  const md = data.marineDaily.daily;
  const mh = data.marineHourly.hourly;
  const wd = data.weatherDaily?.daily;
  const wh = data.weatherHourly?.hourly;
  const tides = data.tides?.predictions;

  // Target day's conditions from daily data (index = DAY_OFFSET)
  const D = DAY_OFFSET;
  const todayWaveHeight = md.wave_height_max[D];
  const todayPeriod = md.wave_period_max[D];
  const todaySwellDir = md.swell_wave_direction_dominant[D];
  const todayWindSpeed = wd ? kmhToMph(wd.wind_speed_10m_max[D]) : null;
  const todayWindDir = wd ? wd.wind_direction_10m_dominant[D] : null;

  const heightFt = metersToFeet(todayWaveHeight);
  const verdict = surfVerdict(todayWaveHeight, todayWindDir, todayPeriod);
  let swellCompass = degreesToCompass(todaySwellDir);
  const windCompass = degreesToCompass(todayWindDir);
  const wt = windType(todayWindDir);
  const wtSymbol = wt === 'Offshore' ? ' ✓' : '';

  let heightLo = Math.max(1, Math.floor(heightFt));
  let heightHi = Math.max(1, Math.ceil(heightFt + 0.3));
  let displayPeriod = Math.round(todayPeriod);
  let headlineLabel = verdict.label;
  let humanRelation = null;
  let surfSource = 'Open-Meteo Marine (GFS Wave) · NOAA Tides';
  let usingSurfline = false;

  // Prefer Surfline's bathymetry-adjusted face height for the headline when fresh.
  const surfline = loadSurflineSnapshot();
  const surflineRows = surfline ? buildSurflineHourly(surfline, targetDate) : [];
  if (surfline && (DAY_OFFSET === 0 || surflineRows.length > 0)) {
    let c = surfline.current;
    if (DAY_OFFSET > 0) {
      // "current" is right now; for tomorrow use the best dawn-window hour.
      const best = surflineRows.reduce((a, b) => (b.score > a.score ? b : a));
      c = { ...best.raw };
      c.rating = c.ratingKey
        ? c.ratingKey.toLowerCase().split('_').map((w) => (w === 'to' ? w : w[0].toUpperCase() + w.slice(1))).join(' ')
        : null;
    }
    usingSurfline = true;
    heightLo = c.surfMin;
    heightHi = c.surfMax;
    humanRelation = c.humanRelation;
    if (c.rating) headlineLabel = c.rating;
    if (c.swell) {
      swellCompass = degreesToCompass(c.swell.direction);
      displayPeriod = c.swell.period;
    }
    const stamp = new Date(surfline.fetchedAt).toLocaleString('en-US', {
      timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
    surfSource = `Surfline face height (snapshot ${stamp} ET) · NOAA Tides`;
  }

  // Tides formatting
  let tideStr = '—';
  if (tides && tides.length > 0) {
    const todayTides = tides.filter(t => t.t.startsWith(targetDate));
    tideStr = todayTides
      .map(t => `${t.type === 'H' ? 'High' : 'Low'} ${formatTideTime(t.t)}`)
      .join(' · ') || '—';
  }

  // Hourly breakdown (5 AM to noon) — prefer Surfline face height when fresh.
  let hourlyRows = [];
  if (usingSurfline) {
    hourlyRows = surflineRows;
  }
  if (hourlyRows.length === 0 && mh && wh) {
    for (let h = 5; h <= 11; h++) {
      const idx = D * 24 + h;
      const waveH = metersToFeet(mh.wave_height[idx]);
      const windS = kmhToMph(wh.wind_speed_10m[idx]);
      const windD = wh.wind_direction_10m[idx];
      const wType = windType(windD);
      hourlyRows.push({
        hour: h,
        heightStr: `${waveH.toFixed(1)}ft`,
        windMph: windS,
        windDir: degreesToCompass(windD),
        windType: wType,
        score: waveH * (wType === 'Offshore' ? 1.5 : wType === 'Cross' ? 1.0 : 0.7),
      });
    }
  }

  // Mark best window
  let bestIdx = -1;
  let bestScore = -1;
  for (let i = 0; i < hourlyRows.length; i++) {
    if (hourlyRows[i].score > bestScore) {
      bestScore = hourlyRows[i].score;
      bestIdx = i;
    }
  }

  // Offshore gate: only send when the dawn–noon wind is offshore.
  const offshoreHours = hourlyRows.filter(r => r.windType === 'Offshore').length;
  const dayName = DAY_OFFSET ? 'tomorrow' : 'today';
  if (!FORCE && offshoreHours < MIN_OFFSHORE_HOURS) {
    console.log(`Not sending: only ${offshoreHours}/${hourlyRows.length} dawn–noon hours offshore ${dayName} (${targetDate}); need ${MIN_OFFSHORE_HOURS}.`);
    process.exit(0);
  }

  // Forecast after the target day (up to 7 days out)
  let forecastDays = [];
  for (let i = D + 1; i < md.time.length && i <= D + 7; i++) {
    const waveH = md.wave_height_max[i];
    const swellDir = md.swell_wave_direction_dominant[i];
    const period = md.wave_period_max[i];
    const windSpd = wd ? kmhToMph(wd.wind_speed_10m_max[i]) : null;
    const windDir = wd ? wd.wind_direction_10m_dominant[i] : null;
    const ft = metersToFeet(waveH);
    forecastDays.push({
      date: md.time[i],
      lo: Math.max(1, Math.floor(ft - 0.3)),
      hi: Math.max(1, Math.ceil(ft + 0.3)),
      swellDir: degreesToCompass(swellDir),
      period: Math.round(period),
      windMph: windSpd != null ? Math.round(windSpd) : null,
      windDir: degreesToCompass(windDir),
      windType: windType(windDir),
      score: ft * (windType(windDir) === 'Offshore' ? 1.5 : windType(windDir) === 'Cross' ? 1.0 : 0.7) + (period || 0) * 0.3,
    });
  }

  // Mark best days (top 2 by score)
  const sortedScores = [...forecastDays].sort((a, b) => b.score - a.score);
  const bestDays = new Set(sortedScores.slice(0, 2).filter(d => d.score > 3).map(d => d.date));

  // Build subject line
  const subject = `🌊 Offshore ${DAY_OFFSET ? 'tomorrow' : 'today'}: Rockaway ${headlineLabel} — ${heightLo}-${heightHi}ft ${swellCompass} @ ${displayPeriod}s`;

  // Build HTML email
  const html = buildEmail({
    date: formatDate(md.time[D]),
    dayLabel: DAY_OFFSET ? "Tomorrow's Conditions" : "Today's Conditions",
    heightLo, heightHi, swellCompass, displayPeriod,
    windCompass, todayWindSpeed, wt, wtSymbol,
    tideStr, verdict, humanRelation, surfSource, usingSurfline,
    hourlyRows, bestIdx,
    forecastDays, bestDays,
    errors,
  });

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.log('No RESEND_API_KEY set — printing email to stdout.\n');
    console.log(`Subject: ${subject}\n`);
    console.log(html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&#8226;/g, '•'));
    process.exit(0);
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'Rockaway Report <onboarding@resend.dev>',
      to: ['karl.j.kiser@gmail.com'],
      subject,
      html,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    console.error(`Resend API error: ${res.status}`, body);
    process.exit(1);
  }

  const result = await res.json();
  console.log(`✓ Surf report sent. ID: ${result.id}`);
  console.log(`  Subject: ${subject}`);
  console.log(`  Wave: ${heightLo}-${heightHi}ft ${swellCompass} @ ${displayPeriod}s (${usingSurfline ? 'Surfline face height' : 'GFS Hs'})`);
  console.log(`  Wind: ${windCompass} ${Math.round(todayWindSpeed)}mph (${wt})`);
  if (errors.length) console.log(`  ⚠ Partial data — errors: ${errors.join('; ')}`);
}

function buildEmail({ date, dayLabel, heightLo, heightHi, swellCompass, displayPeriod, windCompass, todayWindSpeed, wt, wtSymbol, tideStr, verdict, humanRelation, surfSource, usingSurfline, hourlyRows, bestIdx, forecastDays, bestDays, errors }) {
  const bg = '#0d1b2a';
  const text = '#e8e4df';
  const accent = '#5ba3d9';
  const dimText = '#8a9bb0';
  const bestBg = '#122a40';
  const font = "system-ui, -apple-system, 'Segoe UI', sans-serif";

  const divider = `<tr><td style="padding:16px 0;"><div style="border-top:1px solid #1e3a5f;"></div></td></tr>`;

  const hourlyHtml = hourlyRows.length > 0 ? hourlyRows.map((r, i) => {
    const isBest = i === bestIdx;
    const timeStr = `${r.hour > 12 ? r.hour - 12 : r.hour} ${r.hour >= 12 ? 'PM' : 'AM'}`;
    const rowBg = isBest ? bestBg : 'transparent';
    const marker = isBest ? `<span style="color:${accent};"> ← Best window</span>` : '';
    const typeColor = r.windType === 'Offshore' ? '#4ade80' : r.windType === 'Onshore' ? '#f87171' : dimText;
    return `<tr style="background:${rowBg};">
      <td style="padding:6px 12px;color:${dimText};font-size:14px;white-space:nowrap;">${timeStr}</td>
      <td style="padding:6px 12px;color:${text};font-size:14px;font-weight:600;">${r.heightStr}</td>
      <td style="padding:6px 12px;color:${dimText};font-size:14px;">${r.windDir} ${Math.round(r.windMph)}mph</td>
      <td style="padding:6px 12px;font-size:14px;"><span style="color:${typeColor};">${r.windType}</span>${marker}</td>
    </tr>`;
  }).join('') : `<tr><td style="padding:12px;color:${dimText};">Hourly data unavailable</td></tr>`;

  const forecastHtml = forecastDays.map(d => {
    const isBest = bestDays.has(d.date);
    const rowBg = isBest ? bestBg : 'transparent';
    const star = isBest ? `<span style="color:#facc15;"> ★</span>` : '';
    const typeColor = d.windType === 'Offshore' ? '#4ade80' : d.windType === 'Onshore' ? '#f87171' : dimText;
    return `<tr style="background:${rowBg};">
      <td style="padding:8px 12px;color:${text};font-size:14px;white-space:nowrap;">${shortDay(d.date)}${star}</td>
      <td style="padding:8px 12px;color:${text};font-size:14px;font-weight:600;">${d.lo}-${d.hi}ft</td>
      <td style="padding:8px 12px;color:${dimText};font-size:14px;">${d.swellDir}</td>
      <td style="padding:8px 12px;color:${dimText};font-size:14px;">${d.period}s</td>
      <td style="padding:8px 12px;color:${dimText};font-size:14px;">${d.windDir} ${d.windMph != null ? d.windMph + 'mph' : '—'}</td>
      <td style="padding:8px 12px;font-size:14px;"><span style="color:${typeColor};">${d.windType}</span></td>
    </tr>`;
  }).join('');

  const errorNote = errors.length > 0
    ? `<tr><td style="padding:12px 0;color:#f59e0b;font-size:12px;">⚠ Some data sources unavailable: ${errors.join(', ')}</td></tr>`
    : '';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:${bg};font-family:${font};">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${bg};padding:32px 16px;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">

<!-- Header -->
<tr><td style="padding:0 0 8px 0;">
  <h1 style="margin:0;font-size:13px;font-weight:600;letter-spacing:3px;color:${dimText};text-transform:uppercase;">Rockaway Beach — Surf Report</h1>
</td></tr>
<tr><td style="padding:0 0 24px 0;">
  <span style="font-size:15px;color:${dimText};">${date}</span>
</td></tr>

${divider}

<!-- Today's Conditions -->
<tr><td style="padding:20px 0 8px 0;">
  <h2 style="margin:0;font-size:12px;font-weight:600;letter-spacing:2px;color:${accent};text-transform:uppercase;">${dayLabel}</h2>
</td></tr>
<tr><td style="padding:8px 0;">
  <table cellpadding="0" cellspacing="0" style="width:100%;">
    <tr>
      <td style="padding:6px 0;color:${dimText};font-size:14px;width:100px;vertical-align:top;">Surf</td>
      <td style="padding:6px 0;color:${text};font-size:14px;font-weight:600;">${heightLo}-${heightHi} ft ${humanRelation ? `<span style="color:${dimText};font-weight:400;">${humanRelation}</span> ` : ''}<span style="color:${dimText};font-weight:400;">(${swellCompass} swell @ ${displayPeriod}s)</span></td>
    </tr>
    <tr>
      <td style="padding:6px 0;color:${dimText};font-size:14px;vertical-align:top;">Wind</td>
      <td style="padding:6px 0;color:${text};font-size:14px;">${windCompass} ${todayWindSpeed != null ? Math.round(todayWindSpeed) : '—'} mph — <span style="color:${wt === 'Offshore' ? '#4ade80' : wt === 'Onshore' ? '#f87171' : dimText};">${wt}${wtSymbol}</span></td>
    </tr>
    <tr>
      <td style="padding:6px 0;color:${dimText};font-size:14px;vertical-align:top;">Tide</td>
      <td style="padding:6px 0;color:${text};font-size:14px;">${tideStr}</td>
    </tr>
    <tr>
      <td style="padding:6px 0;color:${dimText};font-size:14px;vertical-align:top;">Conditions</td>
      <td style="padding:6px 0;color:${text};font-size:14px;font-style:italic;">${verdict.summary}</td>
    </tr>
  </table>
</td></tr>

${divider}

<!-- Hourly Breakdown -->
<tr><td style="padding:20px 0 8px 0;">
  <h2 style="margin:0;font-size:12px;font-weight:600;letter-spacing:2px;color:${accent};text-transform:uppercase;">Hourly Breakdown <span style="color:${dimText};font-weight:400;letter-spacing:0;">(Dawn–Noon)</span></h2>
</td></tr>
<tr><td style="padding:8px 0;">
  <table cellpadding="0" cellspacing="0" style="width:100%;">
    ${hourlyHtml}
  </table>
</td></tr>

${divider}

<!-- 7-Day Forecast -->
<tr><td style="padding:20px 0 8px 0;">
  <h2 style="margin:0;font-size:12px;font-weight:600;letter-spacing:2px;color:${accent};text-transform:uppercase;">Look-Ahead</h2>
</td></tr>
<tr><td style="padding:8px 0;">
  <table cellpadding="0" cellspacing="0" style="width:100%;">
    <tr>
      <td style="padding:4px 12px;color:${dimText};font-size:11px;text-transform:uppercase;letter-spacing:1px;">Day</td>
      <td style="padding:4px 12px;color:${dimText};font-size:11px;text-transform:uppercase;letter-spacing:1px;">Surf</td>
      <td style="padding:4px 12px;color:${dimText};font-size:11px;text-transform:uppercase;letter-spacing:1px;">Dir</td>
      <td style="padding:4px 12px;color:${dimText};font-size:11px;text-transform:uppercase;letter-spacing:1px;">Per</td>
      <td style="padding:4px 12px;color:${dimText};font-size:11px;text-transform:uppercase;letter-spacing:1px;">Wind</td>
      <td style="padding:4px 12px;color:${dimText};font-size:11px;text-transform:uppercase;letter-spacing:1px;">Type</td>
    </tr>
    ${forecastHtml}
  </table>
</td></tr>
<tr><td style="padding:8px 0 0 12px;color:${dimText};font-size:12px;">★ = Best days this week</td></tr>

${divider}

<!-- Footer -->
${errorNote}
<tr><td style="padding:16px 0 0 0;">
  <p style="margin:0;font-size:12px;color:${dimText};">Data: ${surfSource}</p>
  <p style="margin:4px 0 0 0;font-size:12px;color:${dimText};">Spot: Rockaway Beach, NY (40.58°N, 73.82°W)</p>
  <p style="margin:8px 0 0 0;font-size:11px;color:#6b7f96;line-height:1.5;">${usingSurfline
    ? 'Note: Today\'s surf is Surfline\'s breaking face height, adjusted for local bathymetry — closer to the real experience at the break. The 7-day look-ahead uses GFS significant wave height (Hs), which reads ~20-35% higher for beachbreaks.'
    : 'Note: Heights are significant wave height (Hs) — the average of the tallest third of open-ocean waves. Surfline reports face height adjusted for local bathymetry, which typically reads 20-35% lower for beachbreaks.'}</p>
</td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
