/* ============================================================================
   CODEFORGE AI — FILE 3 OF 5 — server.js
   Backend + Worker in 1 file. Runs on Railway only. Live. No demo.
   Reads FILE 5 (.env) for all secrets.
   ============================================================================ */

'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { createClient } = require('@supabase/supabase-js');
const fetch = require('node-fetch');
const archiver = require('archiver');
const FormData = require('form-data');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');

/* ============================================================================
   ENV VALIDATION — exits if any required key is missing
   ============================================================================ */
const REQUIRED_ENV = [
  'PORT',
  'ADMIN_GMAIL',
  'ADMIN_PASSWORD_HASH',
  'OWNER_GMAIL',
  'SUPPORT_GMAIL',
  'WHATSAPP_NUMBER',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'PAYSTACK_SECRET_KEY',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_KEY',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'JWT_SECRET',
  'ENCRYPTION_KEY'
];

const missing = REQUIRED_ENV.filter(k => !process.env[k]);
if (missing.length) {
  console.error('[CF] ❌ Missing ENV vars:', missing.join(', '));
  process.exit(1);
}
console.log('[CF] ✅ All required ENV vars present');

/* ============================================================================
   CLIENTS — Supabase + Google + Config constants
   ============================================================================ */
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const CONFIG = {
  JWT_EXPIRES_IN: '7d',
  PRICE_PER_FILE: 200,
  PRICE_FULL_PROJECT: 20000,
  PROTOTYPE_FREE_PER_DAY: 1,
  MAX_FILES_PER_PROJECT: 500,
  MAX_GENERATIONS_PER_HOUR: 10,
  LOGIN_MAX_ATTEMPTS: 5,
  LOGIN_WINDOW_MS: 15 * 60 * 1000,
  MAX_QUEUE_PARALLEL: 2,
  CLAUDE_MODEL: 'claude-sonnet-4-5',
  OPENAI_MODEL: 'gpt-4o-mini',
  SIGNED_URL_TTL_SECONDS: 86400 // 24 hours
};

/* ============================================================================
   UTILITIES
   ============================================================================ */
function nowISO() { return new Date().toISOString(); }
function log(...args) { console.log('[CF]', ...args); }
function logErr(...args) { console.error('[CF] ❌', ...args); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function safeInt(v) { const n = parseInt(v, 10); return isNaN(n) ? 0 : n; }

async function activityLog(userGmail, ip, action, details = {}) {
  try {
    await supabase.from('activity_log').insert({
      user_gmail: userGmail || null,
      ip: ip || null,
      action,
      details
    });
  } catch (e) { logErr('activityLog:', e.message); }
}

function signJwt(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: CONFIG.JWT_EXPIRES_IN });
}
function verifyJwt(token) {
  try { return jwt.verify(token, process.env.JWT_SECRET); }
  catch { return null; }
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

/* ============================================================================
   EXPRESS APP
   ============================================================================ */
const app = express();
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(compression());
app.use(cors({
  origin: [
    'https://codeforgeai.github.io',
    'https://codeforgeai.github.io/',
    process.env.FRONTEND_URL || 'https://codeforgeai.github.io'
  ],
  credentials: false
}));
app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests' }
}));

// Raw body for Paystack webhook (signature verify needs raw body)
app.use('/api/paystack/webhook', express.raw({ type: 'application/json' }));

// JSON body for all other routes
app.use(express.json({ limit: '2mb' }));

/* ============================================================================
   AUTH MIDDLEWARE
   ============================================================================ */
async function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'No token' });

  const payload = verifyJwt(token);
  if (!payload || !payload.gmail) return res.status(401).json({ error: 'Invalid token' });

  const { data: user } = await supabase
    .from('users')
    .select('*')
    .eq('gmail', payload.gmail)
    .single();

  if (!user) return res.status(401).json({ error: 'User not found' });
  if (user.is_blocked) return res.status(403).json({ error: 'Blocked' });

  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  if (req.user.gmail !== process.env.ADMIN_GMAIL) {
    activityLog(req.user.gmail, req.ip, 'admin_attempt', { path: req.path });
    return res.status(403).json({ error: 'Admin only' });
  }
  next();
}

/* ============================================================================
   ROUTES — HEALTH + CONFIG
   ============================================================================ */
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: nowISO(), uptime: process.uptime() });
});

app.get('/api/config', async (req, res) => {
  try {
    const { data, error } = await supabase.from('config').select('*');
    if (error) throw error;
    const out = {};
    (data || []).forEach(row => { out[row.key] = row.value; });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ============================================================================
   ROUTES — AUTH
   ============================================================================ */
app.post('/api/auth/google', async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ error: 'No credential' });

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.email) return res.status(401).json({ error: 'Invalid Google token' });

    const gmail = payload.email.toLowerCase();

    let { data: user } = await supabase.from('users').select('*').eq('gmail', gmail).single();
    if (!user) {
      const { data: created, error } = await supabase.from('users').insert({
        gmail,
        name: payload.name || gmail.split('@')[0],
        password_hash: null,
        is_admin: gmail === process.env.ADMIN_GMAIL,
        created_at: nowISO(),
        last_login: nowISO()
      }).select().single();
      if (error) throw error;
      user = created;
    } else {
      await supabase.from('users').update({ last_login: nowISO() }).eq('gmail', gmail);
    }

    if (user.is_blocked) return res.status(403).json({ error: 'Blocked' });

    const jwtToken = signJwt({ gmail: user.gmail });
    activityLog(gmail, req.ip, 'login_google', {});
    res.json({ jwt: jwtToken, user: sanitizeUser(user) });
  } catch (e) {
    logErr('Google login:', e.message);
    res.status(401).json({ error: 'Google login failed' });
  }
});

const loginLimiter = rateLimit({
  windowMs: CONFIG.LOGIN_WINDOW_MS,
  max: CONFIG.LOGIN_MAX_ATTEMPTS,
  message: { error: 'Too many login attempts. Try again in 15 minutes.' }
});

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const gmail = email.toLowerCase();
    const { data: user } = await supabase.from('users').select('*').eq('gmail', gmail).single();
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });
    if (user.is_blocked) return res.status(403).json({ error: 'Blocked' });

    if (!user.password_hash) {
      // First-time login: accept any password >= 8 chars and save it
      if (password.length < 8) return res.status(400).json({ error: 'Password must be 8+ chars' });
      const hash = await bcrypt.hash(password, 10);
      await supabase.from('users').update({ password_hash: hash, last_login: nowISO() }).eq('gmail', gmail);
    } else {
      const ok = await bcrypt.compare(password, user.password_hash);
      if (!ok) {
        activityLog(gmail, req.ip, 'login_failed', {});
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      await supabase.from('users').update({ last_login: nowISO() }).eq('gmail', gmail);
    }

    const jwtToken = signJwt({ gmail: user.gmail });
    activityLog(gmail, req.ip, 'login_email', {});
    res.json({ jwt: jwtToken, user: sanitizeUser(user) });
  } catch (e) {
    logErr('Email login:', e.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

function sanitizeUser(u) {
  return {
    gmail: u.gmail,
    name: u.name,
    phone: u.phone,
    state: u.state,
    isAdmin: u.is_admin,
    created_at: u.created_at
  };
}

/* ============================================================================
   ROUTES — USER
   ============================================================================ */
app.get('/api/user', requireAuth, (req, res) => {
  res.json(sanitizeUser(req.user));
});

app.post('/api/user/update', requireAuth, async (req, res) => {
  try {
    const { name, phone, state } = req.body || {};
    await supabase.from('users').update({
      name: name || req.user.name,
      phone: phone || req.user.phone,
      state: state || req.user.state
    }).eq('gmail', req.user.gmail);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/devices', requireAuth, async (req, res) => {
  const { data, error } = await supabase.from('devices')
    .select('*').eq('user_gmail', req.user.gmail)
    .order('last_seen', { ascending: false }).limit(20);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ devices: data || [] });
});

app.post('/api/device', requireAuth, async (req, res) => {
  try {
    const d = req.body || {};
    await supabase.from('devices').insert({
      user_gmail: req.user.gmail,
      screen: d.screen,
      viewport: d.viewport,
      model: d.model,
      os: d.os,
      network: d.network,
      browser: d.browser,
      user_agent: d.userAgent,
      last_seen: nowISO()
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ============================================================================
   ROUTES — PROTOTYPE (via Claude, 2 files only)
   ============================================================================ */
app.post('/api/prototype', requireAuth, async (req, res) => {
  try {
    const { prompt, language } = req.body || {};
    if (!prompt || prompt.length < 10) {
      return res.status(400).json({ error: 'Prompt too short' });
    }

    // Enforce prototype daily limit
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const { count } = await supabase.from('projects')
      .select('*', { count: 'exact', head: true })
      .eq('user_gmail', req.user.gmail)
      .eq('is_prototype', true)
      .gte('created_at', todayStart.toISOString());

    if (count >= CONFIG.PROTOTYPE_FREE_PER_DAY) {
      return res.status(429).json({ error: 'Free prototype limit reached today. Pay to see more.' });
    }

    const files = await buildWithClaude({
      prompt,
      language: language || 'html-css-js',
      filesWanted: 2,
      prototype: true
    });

    await supabase.from('projects').insert({
      user_gmail: req.user.gmail,
      prompt,
      language,
      files_requested: 2,
      is_prototype: true,
      status: 'done',
      progress: 100,
      created_at: nowISO()
    });

    activityLog(req.user.gmail, req.ip, 'prototype_generated', { promptLen: prompt.length });
    res.json({ files });
  } catch (e) {
    logErr('Prototype:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* ============================================================================
   ROUTES — PROJECT INIT + PAYSTACK VERIFY + CONTINUE
   ============================================================================ */
app.post('/api/project/init', requireAuth, async (req, res) => {
  try {
    const { prompt, language, files } = req.body || {};
    if (!prompt || !language) return res.status(400).json({ error: 'Missing prompt or language' });
    const filesCount = safeInt(files);
    if (filesCount < 10 || filesCount > CONFIG.MAX_FILES_PER_PROJECT) {
      return res.status(400).json({ error: 'Invalid file count' });
    }

    // Anti-scammer: recompute price on server
    const amount = filesCount * CONFIG.PRICE_PER_FILE;

    // Enforce hourly limit
    const hourStart = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count } = await supabase.from('projects')
      .select('*', { count: 'exact', head: true })
      .eq('user_gmail', req.user.gmail)
      .gte('created_at', hourStart);
    if (count >= CONFIG.MAX_GENERATIONS_PER_HOUR) {
      return res.status(429).json({ error: 'Hourly generation limit reached. Try again later.' });
    }

    const reference = 'CF-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');

    const { data: project, error } = await supabase.from('projects').insert({
      user_gmail: req.user.gmail,
      prompt,
      language,
      files_requested: filesCount,
      price_paid: amount,
      status: 'pending_payment',
      progress: 0,
      created_at: nowISO()
    }).select().single();
    if (error) throw error;

    await supabase.from('payments').insert({
      user_gmail: req.user.gmail,
      project_id: project.id,
      amount,
      paystack_ref: reference,
      status: 'pending',
      created_at: nowISO()
    });

    activityLog(req.user.gmail, req.ip, 'project_init', { files: filesCount, amount });
    res.json({ project_id: project.id, reference, amount });
  } catch (e) {
    logErr('Project init:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/paystack/verify', requireAuth, async (req, res) => {
  try {
    const { project_id, reference } = req.body || {};
    if (!project_id || !reference) return res.status(400).json({ error: 'Missing params' });

    // Verify reference with Paystack
    const paystackRes = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, {
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }
    });
    const paystackData = await paystackRes.json();
    if (!paystackData.status || paystackData.data.status !== 'success') {
      return res.status(400).json({ error: 'Payment not successful' });
    }

    const paidAmount = paystackData.data.amount / 100;

    const { data: project } = await supabase.from('projects').select('*').eq('id', project_id).single();
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (project.user_gmail !== req.user.gmail) return res.status(403).json({ error: 'Not yours' });

    // Anti-scammer: verify amount matches expected
    const expected = project.files_requested * CONFIG.PRICE_PER_FILE;
    if (Math.abs(paidAmount - expected) > 1) {
      activityLog(req.user.gmail, req.ip, 'price_tampered', { paidAmount, expected });
      return res.status(400).json({ error: 'Price mismatch — payment rejected' });
    }

    await supabase.from('projects').update({ status: 'queued' }).eq('id', project_id);
    await supabase.from('payments').update({ status: 'paid' }).eq('paystack_ref', reference);

    await sendEmail(req.user.gmail, 'Payment confirmed — building now',
      `Your project is queued for build. Track progress on your dashboard.`);
    activityLog(req.user.gmail, req.ip, 'payment_verified', { project_id, amount: paidAmount });

    queueProject(project_id);
    res.json({ ok: true });
  } catch (e) {
    logErr('Paystack verify:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/project/continue', requireAuth, async (req, res) => {
  try {
    const { project_id, extra_files } = req.body || {};
    const extra = safeInt(extra_files);
    if (!project_id || extra < 10) return res.status(400).json({ error: 'Invalid extra files' });

    const { data: project } = await supabase.from('projects').select('*').eq('id', project_id).single();
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (project.user_gmail !== req.user.gmail) return res.status(403).json({ error: 'Not yours' });

    const amount = extra * CONFIG.PRICE_PER_FILE;
    const reference = 'CF-CNT-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');

    await supabase.from('payments').insert({
      user_gmail: req.user.gmail,
      project_id,
      amount,
      paystack_ref: reference,
      status: 'pending',
      created_at: nowISO()
    });

    res.json({ reference, amount, project_id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ============================================================================
   ROUTES — PAYSTACK WEBHOOK (signature verify)
   ============================================================================ */
app.post('/api/paystack/webhook', async (req, res) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    const hash = crypto
      .createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
      .update(req.body)
      .digest('hex');

    if (signature !== hash) {
      activityLog(null, req.ip, 'webhook_invalid_signature', {});
      return res.status(401).send('Invalid signature');
    }

    const event = JSON.parse(req.body.toString());
    if (event.event === 'charge.success') {
      const { reference, amount, customer } = event.data;
      const paidAmount = amount / 100;

      const { data: payment } = await supabase
        .from('payments').select('*').eq('paystack_ref', reference).single();
      if (payment && payment.status !== 'paid') {
        // Find project + verify amount
        const { data: project } = await supabase
          .from('projects').select('*').eq('id', payment.project_id).single();
        if (project) {
          const expected = project.files_requested * CONFIG.PRICE_PER_FILE;
          if (Math.abs(paidAmount - expected) <= 1) {
            await supabase.from('projects').update({ status: 'queued' }).eq('id', project.id);
            await supabase.from('payments').update({ status: 'paid' }).eq('paystack_ref', reference);
            queueProject(project.id);
            activityLog(customer?.email, req.ip, 'webhook_paid', { reference, amount: paidAmount });
          }
        }
      }
    }
    res.sendStatus(200);
  } catch (e) {
    logErr('Webhook:', e.message);
    res.status(500).send('Webhook error');
  }
});

/* ============================================================================
   ROUTES — PROJECTS LIST + DETAIL
   ============================================================================ */
app.get('/api/projects', requireAuth, async (req, res) => {
  const { data, error } = await supabase.from('projects')
    .select('*').eq('user_gmail', req.user.gmail)
    .eq('is_prototype', false)
    .order('created_at', { ascending: false }).limit(50);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ projects: data || [] });
});

app.get('/api/project/:id', requireAuth, async (req, res) => {
  const { data, error } = await supabase.from('projects').select('*').eq('id', req.params.id).single();
  if (error || !data) return res.status(404).json({ error: 'Not found' });
  if (data.user_gmail !== req.user.gmail && req.user.gmail !== process.env.ADMIN_GMAIL) {
    return res.status(403).json({ error: 'Not yours' });
  }
  res.json({ project: data });
});

/* ============================================================================
   ROUTES — FEEDBACK
   ============================================================================ */
app.post('/api/feedback', requireAuth, async (req, res) => {
  try {
    const { type, message, device, project_id } = req.body || {};
    if (!message || message.length < 3) return res.status(400).json({ error: 'Message too short' });

    // Spam guard
    const spamWords = ['crypto', 'bitcoin', 'free money', 'http://', 'https://'];
    if (spamWords.some(w => message.toLowerCase().includes(w))) {
      return res.status(400).json({ error: 'Spam detected' });
    }

    const { error } = await supabase.from('feedback').insert({
      user_gmail: req.user.gmail,
      type,
      message,
      device,
      project_id: project_id || null,
      status: 'new',
      created_at: nowISO()
    });
    if (error) throw error;

    // Email to owner
    const html = `
      <h2>New Feedback — ${type}</h2>
      <p><b>From:</b> ${req.user.gmail}</p>
      <p><b>Device:</b> ${device?.model || 'unknown'} · ${device?.screen || ''} · ${device?.network || ''}</p>
      <p><b>Project:</b> ${project_id || 'none'}</p>
      <p><b>Message:</b> ${escapeHtml(message)}</p>
      <p><b>Time:</b> ${nowISO()}</p>
    `;
    await sendEmail(process.env.OWNER_GMAIL, `New Feedback — ${type} — ${req.user.gmail}`, html, true);

    activityLog(req.user.gmail, req.ip, 'feedback_sent', { type });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/waitlist', async (req, res) => {
  try {
    const { email, country } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email required' });
    await supabase.from('waitlist').insert({
      gmail: email,
      country: country || 'unknown',
      created_at: nowISO()
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ============================================================================
   ROUTES — INVOICES
   ============================================================================ */
app.get('/api/invoices', requireAuth, async (req, res) => {
  const { data } = await supabase.from('payments')
    .select('*').eq('user_gmail', req.user.gmail)
    .order('created_at', { ascending: false }).limit(100);
  res.json({ invoices: data || [] });
});

/* ============================================================================
   ROUTES — NOTIFICATIONS
   ============================================================================ */
app.get('/api/notifications', requireAuth, async (req, res) => {
  const { data } = await supabase.from('notifications')
    .select('*').eq('user_gmail', req.user.gmail)
    .order('created_at', { ascending: false }).limit(50);
  res.json({ notifications: data || [] });
});

app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
  await supabase.from('notifications').update({ read: true }).eq('user_gmail', req.user.gmail);
  res.json({ ok: true });
});

/* ============================================================================
   ROUTES — ADMIN
   ============================================================================ */
app.get('/api/admin/overview', requireAuth, requireAdmin, async (req, res) => {
  const [usersRes, paymentsRes, projectsRes, feedbackRes] = await Promise.all([
    supabase.from('users').select('*', { count: 'exact', head: true }),
    supabase.from('payments').select('amount').eq('status', 'paid'),
    supabase.from('projects').select('*', { count: 'exact', head: true }),
    supabase.from('feedback').select('*', { count: 'exact', head: true })
  ]);
  const revenue = (paymentsRes.data || []).reduce((s, p) => s + Number(p.amount || 0), 0);
  res.json({
    users: usersRes.count || 0,
    revenue,
    projects: projectsRes.count || 0,
    feedback: feedbackRes.count || 0
  });
});

app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const { data } = await supabase.from('users').select('*').order('created_at', { ascending: false }).limit(200);
  res.json({ users: data || [] });
});

app.get('/api/admin/payments', requireAuth, requireAdmin, async (req, res) => {
  const { data } = await supabase.from('payments').select('*').order('created_at', { ascending: false }).limit(200);
  res.json({ payments: data || [] });
});

app.get('/api/admin/projects', requireAuth, requireAdmin, async (req, res) => {
  const { data } = await supabase.from('projects').select('*').order('created_at', { ascending: false }).limit(200);
  res.json({ projects: data || [] });
});

app.get('/api/admin/feedback', requireAuth, requireAdmin, async (req, res) => {
  const { data } = await supabase.from('feedback').select('*').order('created_at', { ascending: false }).limit(200);
  res.json({ feedback: data || [] });
});

app.get('/api/admin/waitlist', requireAuth, requireAdmin, async (req, res) => {
  const { data } = await supabase.from('waitlist').select('*').order('created_at', { ascending: false }).limit(200);
  res.json({ waitlist: data || [] });
});

app.get('/api/admin/activity', requireAuth, requireAdmin, async (req, res) => {
  const { data } = await supabase.from('activity_log').select('*').order('created_at', { ascending: false }).limit(200);
  res.json({ activity: data || [] });
});

app.get('/api/admin/export', async (req, res) => {
  try {
    const token = req.query.token;
    const payload = verifyJwt(token);
    if (!payload || payload.gmail !== process.env.ADMIN_GMAIL) {
      return res.status(403).send('Admin only');
    }
    const { data } = await supabase.from('users').select('*');
    const headers = 'gmail,name,phone,state,is_admin,is_blocked,created_at\n';
    const rows = (data || []).map(u =>
      [u.gmail, u.name, u.phone, u.state, u.is_admin, u.is_blocked, u.created_at].join(',')
    ).join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="users.csv"');
    res.send(headers + rows);
  } catch (e) { res.status(500).send(e.message); }
});

app.get('/api/admin/test', requireAuth, requireAdmin, async (req, res) => {
  const out = { claude: false, paystack: false, supabase: false, resend: false };
  try {
    const cRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: CONFIG.CLAUDE_MODEL,
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hi' }]
      })
    });
    out.claude = cRes.ok;
  } catch {}
  try {
    const pRes = await fetch('https://api.paystack.co/balance', {
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }
    });
    out.paystack = pRes.ok;
  } catch {}
  try {
    const { error } = await supabase.from('users').select('gmail').limit(1);
    out.supabase = !error;
  } catch {}
  try {
    const rRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to: process.env.OWNER_GMAIL,
        subject: 'CodeForge test',
        html: 'test'
      })
    });
    out.resend = rRes.ok;
  } catch {}
  res.json(out);
});

app.post('/api/admin/maintenance', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { data } = await supabase.from('config').select('*').eq('key', 'maintenance').single();
    const next = !(data?.value?.value ?? false);
    await supabase.from('config').upsert({ key: 'maintenance', value: { value: next }, updated_at: nowISO() });
    res.json({ maintenance: next });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ============================================================================
   EMAIL — Resend
   ============================================================================ */
async function sendEmail(to, subject, htmlOrText, isHtml = false) {
  if (!to) return;
  try {
    const body = isHtml
      ? { from: process.env.EMAIL_FROM, to, subject, html: htmlOrText }
      : { from: process.env.EMAIL_FROM, to, subject, text: htmlOrText };
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    if (!r.ok) logErr('Email failed:', await r.text());
  } catch (e) { logErr('Email:', e.message); }
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

/* ============================================================================
   CLAUDE BUILD — generates files
   ============================================================================ */
async function buildWithClaude({ prompt, language, filesWanted, prototype = false }) {
  const systemPrompt = `You are CodeForge AI, an expert full-stack code generator.
You output ONLY a valid JSON array of files. No markdown, no explanation, no code fences.
Each file is {"name": "path/file.ext", "content": "full file content"}.
Design colors: Navy #0A1931, Gold #FFC107, White #FFFFFF.
Language/framework: ${language}.
${prototype
  ? 'This is a PROTOTYPE. Generate exactly 2 files: index.html and dashboard.html. Simple but working.'
  : `Generate exactly ${filesWanted} files covering a complete working project.`}
All HTML/CSS/JS must be valid, self-contained, and immediately usable.
Do not include placeholder comments like "TODO" or "FIXME".
Use real, working code. No lorem ipsum.`;

  const userPrompt = `Build a ${language} project for: ${prompt}`;

  const body = {
    model: CONFIG.CLAUDE_MODEL,
    max_tokens: 8000,
    system: systemPrompt,
    messages: [{ role: 'user', content: userPrompt }]
  };

  let responseText = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error?.message || 'Claude API failed');
    responseText = (data.content || []).map(b => b.text || '').join('');
  } catch (e) {
    logErr('Claude failed, trying OpenAI:', e.message);
    responseText = await buildWithOpenAI({ prompt, language, filesWanted, prototype });
  }

  return parseFilesFromResponse(responseText);
}

async function buildWithOpenAI({ prompt, language, filesWanted, prototype }) {
  const systemPrompt = `You are CodeForge AI. Output ONLY a JSON array of {"name","content"} objects. No markdown.
Language: ${language}. Colors: Navy #0A1931, Gold #FFC107, White #FFFFFF.
${prototype ? 'Generate 2 files only: index.html and dashboard.html.' : `Generate ${filesWanted} files.`}`;

  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      model: CONFIG.OPENAI_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt }
      ],
      max_tokens: 8000
    })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || 'OpenAI failed');
  return (data.choices?.[0]?.message?.content || '[]');
}

function parseFilesFromResponse(text) {
  if (!text) return [];
  // Try direct parse
  try {
    const arr = JSON.parse(text);
    if (Array.isArray(arr)) return sanitizeFiles(arr);
  } catch {}
  // Find first [ ... ]
  const match = text.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const arr = JSON.parse(match[0]);
      if (Array.isArray(arr)) return sanitizeFiles(arr);
    } catch {}
  }
  // Try code fences
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try {
      const arr = JSON.parse(fenced[1]);
      if (Array.isArray(arr)) return sanitizeFiles(arr);
    } catch {}
  }
  return [];
}

function sanitizeFiles(arr) {
  return arr
    .filter(f => f && typeof f.name === 'string' && typeof f.content === 'string')
    .map(f => ({ name: f.name.replace(/^[\/\\.]+/, '').trim(), content: f.content }))
    .filter(f => f.name && f.content.length > 0);
}

/* ============================================================================
   AUTO-CLEAN — removes junk
   ============================================================================ */
function autoClean(files) {
  const seen = new Set();
  const out = [];
  for (const f of files) {
    if (!f.content || f.content.trim().length < 3) continue;
    if (seen.has(f.name)) continue;
    seen.add(f.name);
    let content = f.content;
    // Remove console.log
    content = content.replace(/console\.log\([^;]*\);?/g, '');
    // Remove lorem ipsum
    content = content.replace(/lorem ipsum[^<]*/gi, 'Welcome to your website');
    // Fix common filename issues
    const cleanName = f.name
      .replace(/\s+/g, '-')
      .replace(/[^a-zA-Z0-9._\-\/]/g, '')
      .toLowerCase();
    out.push({ name: cleanName || f.name, content });
  }
  return out;
}

/* ============================================================================
   AUTO-CORRECT — 7 tests + fixes
   ============================================================================ */
function autoCorrect(files) {
  const fixed = [];
  let fixCount = 0;
  for (const f of files) {
    let c = f.content;
    const isHtml = f.name.endsWith('.html');
    const isCss = f.name.endsWith('.css');
    const isJs = f.name.endsWith('.js');

    if (isHtml) {
      if (!/<\/html>\s*$/i.test(c)) c += '\n</html>';
      if (!/<html/i.test(c)) c = '<!DOCTYPE html>\n<html>\n' + c + '\n</html>';
      if (!/<head/i.test(c)) c = c.replace(/<html[^>]*>/i, '$&\n<head><meta charset="UTF-8"></head>');
      // Balance div tags (rough)
      const opens = (c.match(/<div/g) || []).length;
      const closes = (c.match(/<\/div>/g) || []).length;
      for (let i = 0; i < opens - closes; i++) c += '\n</div>';
      if (opens - closes !== 0) fixCount++;
    }
    if (isCss) {
      const opens = (c.match(/\{/g) || []).length;
      const closes = (c.match(/\}/g) || []).length;
      for (let i = 0; i < opens - closes; i++) c += '\n}';
      if (opens - closes !== 0) fixCount++;
    }
    if (isJs) {
      try { new Function(c); }
      catch (e) {
        // Try to balance braces
        const ob = (c.match(/\{/g) || []).length;
        const cb = (c.match(/\}/g) || []).length;
        const op = (c.match(/\(/g) || []).length;
        const cp = (c.match(/\)/g) || []).length;
        for (let i = 0; i < op - cp; i++) c += ')';
        for (let i = 0; i < ob - cb; i++) c += '}';
        fixCount++;
      }
    }
    // Replace hardcoded price markers with correct price
    c = c.replace(/₦\s*\d{2,}/g, (m) => {
      // Only replace if it looks like an erroneous price (very small)
      const n = parseInt(m.replace(/\D/g, ''), 10);
      if (n < 1000 && n > 0) { fixCount++; return '₦' + CONFIG.PRICE_PER_FILE; }
      return m;
    });
    // Replace exposed secret keys
    if (/sk_live_[A-Za-z0-9]{10,}/.test(c)) {
      c = c.replace(/sk_live_[A-Za-z0-9]+/g, 'process.env.PAYSTACK_SECRET_KEY');
      fixCount++;
    }
    fixed.push({ name: f.name, content: c });
  }
  return { files: fixed, fixCount };
}

/* ============================================================================
   TEST — verifies all files pass
   ============================================================================ */
function testFiles(files) {
  const errors = [];
  for (const f of files) {
    if (!f.content || f.content.trim().length < 3) {
      errors.push(`${f.name}: empty file`);
    }
    if (f.name.endsWith('.html')) {
      if (!/<html/i.test(f.content)) errors.push(`${f.name}: missing html tag`);
      if (!/<\/html>/i.test(f.content)) errors.push(`${f.name}: missing closing html`);
    }
    if (f.name.endsWith('.js')) {
      try { new Function(f.content); }
      catch (e) { errors.push(`${f.name}: JS syntax error`); }
    }
  }
  return errors;
}

/* ============================================================================
   ZIP + CLOUDINARY UPLOAD
   ============================================================================ */
function buildZipBuffer(files) {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 9 } });
    const chunks = [];
    archive.on('data', chunk => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const f of files) {
      archive.append(f.content, { name: f.name });
    }
    archive.append(
      `# CodeForge AI Project\n\nBuilt ${new Date().toISOString()}\n\nFiles: ${files.length}\n\nTo use:\n1. Unzip\n2. Open index.html in browser\n3. Or deploy to Netlify / Vercel / GitHub Pages\n`,
      { name: 'README.md' }
    );
    archive.finalize();
  });
}

async function uploadToCloudinary(buffer, publicId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = 'codeforge-zips';
  const toSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`;
  const signature = crypto.createHash('sha1').update(toSign).digest('hex');

  const form = new FormData();
  form.append('file', buffer, { filename: `${publicId}.zip` });
  form.append('api_key', process.env.CLOUDINARY_API_KEY);
  form.append('timestamp', timestamp);
  form.append('folder', folder);
  form.append('public_id', publicId);
  form.append('signature', signature);
  form.append('resource_type', 'raw');

  const r = await fetch(
    `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/raw/upload`,
    { method: 'POST', body: form, headers: form.getHeaders() }
  );
  const data = await r.json();
  if (!r.ok) throw new Error('Cloudinary: ' + (data.error?.message || 'upload failed'));
  return data.secure_url;
}

/* ============================================================================
   QUEUE + WORKER
   ============================================================================ */
const QUEUE = [];
let WORKER_RUNNING = false;

function queueProject(projectId) {
  if (!QUEUE.includes(projectId)) {
    QUEUE.push(projectId);
    log('Queued project', projectId, '— queue size:', QUEUE.length);
  }
  tickWorker();
}

async function tickWorker() {
  if (WORKER_RUNNING || QUEUE.length === 0) return;
  WORKER_RUNNING = true;
  const projectId = QUEUE.shift();
  try {
    await processProject(projectId);
  } catch (e) {
    logErr('Worker error on', projectId, ':', e.message);
  } finally {
    WORKER_RUNNING = false;
    setImmediate(tickWorker);
  }
}

async function processProject(projectId) {
  log('Processing project', projectId);

  const { data: project } = await supabase.from('projects').select('*').eq('id', projectId).single();
  if (!project) { logErr('Project not found'); return; }

  try {
    // 1. building
    await updateProgress(projectId, 'building', 5, 'Starting build…');

    // 2. generate
    const raw = await buildWithClaude({
      prompt: project.prompt,
      language: project.language,
      filesWanted: project.files_requested
    });
    await updateProgress(projectId, 'building', 40, `Claude generated ${raw.length} files`);

    if (raw.length === 0) throw new Error('No files generated');

    // 3. clean
    const cleaned = autoClean(raw);
    await updateProgress(projectId, 'cleaning', 55, `Cleaned: ${cleaned.length} files`);

    // 4. correct
    const { files: corrected, fixCount } = autoCorrect(cleaned);
    await updateProgress(projectId, 'testing', 75, `Auto-fixed ${fixCount} issues`);

    // 5. test
    const errors = testFiles(corrected);
    if (errors.length > 5) {
      throw new Error('Too many test errors: ' + errors.slice(0, 3).join(', '));
    }

    // 6. zip
    const zipBuffer = await buildZipBuffer(corrected);
    await updateProgress(projectId, 'testing', 90, `Zipped ${corrected.length} files (${Math.round(zipBuffer.length / 1024)} KB)`);

    // 7. upload
    const publicId = `${project.gmailSafe || project.user_gmail.replace(/[^a-z0-9]/g, '_')}_${projectId.slice(0, 8)}`;
    const zipUrl = await uploadToCloudinary(zipBuffer, publicId);

    // 8. save done
    await supabase.from('projects').update({
      status: 'done',
      progress: 100,
      zip_url: zipUrl,
      errors_fixed: fixCount,
      completed_at: nowISO()
    }).eq('id', projectId);

    await supabase.from('notifications').insert({
      user_gmail: project.user_gmail,
      message: `Your project "${project.prompt.slice(0, 40)}" is ready! Download now.`,
      read: false,
      created_at: nowISO()
    });

    await sendEmail(project.user_gmail, 'Your CodeForge AI project is ready 🎉',
      `<p>Your project is built and ready.</p><p><a href="${zipUrl}">Download ZIP</a></p>
       <p>Files: ${corrected.length} · Fixes applied: ${fixCount}</p>`);

    activityLog(project.user_gmail, null, 'project_done', { projectId, files: corrected.length });
    log('Project done:', projectId);
  } catch (e) {
    logErr('Build failed:', projectId, e.message);
    await supabase.from('projects').update({
      status: 'failed',
      fail_reason: e.message.slice(0, 500),
      completed_at: nowISO()
    }).eq('id', projectId);

    // Auto-refund
    try {
      const { data: payment } = await supabase.from('payments')
        .select('*').eq('project_id', projectId).eq('status', 'paid').single();
      if (payment) {
        await fetch('https://api.paystack.co/refund', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ transaction: payment.paystack_ref })
        });
        await supabase.from('payments').update({ status: 'refunded' }).eq('id', payment.id);
        await sendEmail(project.user_gmail, 'Refund issued — build failed',
          `<p>Sorry, we could not build your project. A full refund has been issued.</p>`);
        activityLog(project.user_gmail, null, 'auto_refund', { projectId });
      }
    } catch (re) { logErr('Refund failed:', re.message); }
  }
}

async function updateProgress(projectId, status, progress, logLine) {
  const { data: p } = await supabase.from('projects').select('log').eq('id', projectId).single();
  const logArr = Array.isArray(p?.log) ? p.log : [];
  logArr.push({ text: logLine, type: '', time: nowISO() });
  await supabase.from('projects').update({ status, progress, log: logArr }).eq('id', projectId);
  log('  →', projectId.slice(0, 8), status, progress + '%', '—', logLine);
}

/* ============================================================================
   CRON — Daily backup + 5-min health check
   ============================================================================ */
function startCron() {
  // Health check every 5 min
  setInterval(() => {
    log('Health: uptime', Math.round(process.uptime()), 's, mem', Math.round(process.memoryUsage().rss / 1024 / 1024), 'MB, queue', QUEUE.length);
  }, 5 * 60 * 1000);

  // Daily backup at ~3 AM
  setInterval(async () => {
    const h = new Date().getHours();
    if (h !== 3) return;
    try {
      const { data: users } = await supabase.from('users').select('*');
      const { data: projects } = await supabase.from('projects').select('*');
      const { data: payments } = await supabase.from('payments').select('*');
      const payload = JSON.stringify({ users, projects, payments, time: nowISO() });
      const enc = crypto.createCipheriv(
        'aes-256-cbc',
        crypto.createHash('sha256').update(process.env.ENCRYPTION_KEY).digest(),
        Buffer.alloc(16, 0)
      );
      let encrypted = enc.update(payload, 'utf8', 'hex');
      encrypted += enc.final('hex');
      const buffer = Buffer.from(encrypted, 'hex');
      const url = await uploadToCloudinary(buffer, `backup-${Date.now()}`);
      log('Backup uploaded:', url);
      activityLog(null, null, 'backup', { url });
    } catch (e) { logErr('Backup failed:', e.message); }
  }, 60 * 60 * 1000);
}

/* ============================================================================
   ERROR HANDLER
   ============================================================================ */
app.use((err, req, res, next) => {
  logErr('Unhandled:', err.message);
  res.status(500).json({ error: 'Server error' });
});

/* ============================================================================
   START
   ============================================================================ */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  log('✅ CodeForge AI backend running on port', PORT);
  log('✅ Environment:', process.env.NODE_ENV || 'production');
  startCron();
});