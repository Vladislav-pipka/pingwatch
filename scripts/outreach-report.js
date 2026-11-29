// Outreach helper for running from GitHub Actions without opening the admin page.
// The repo is public, so job logs are public: the report is printed ENCRYPTED with a
// one-off RSA public key passed as a workflow input. Only whoever holds the private key can read it.
//
// REPORT_MODE=report  → candidates (sites with recent outages + contact email), encrypted
// REPORT_MODE=mark    → set stage (REPORT_STAGE) for ids in REPORT_IDS; prints only counts

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

async function readAll(build, pageSize = 1000) {
  const out = [];
  for (let from = 0; from < 100000; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return out;
}

function encrypt(text, pubPem) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  const tag = c.getAuthTag();
  const ek = crypto.publicEncrypt({ key: pubPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  return [ek, iv, tag, body].map((b) => b.toString('base64')).join('.');
}

async function main() {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY);
  const mode = process.env.REPORT_MODE || 'report';

  if (mode === 'mark') {
    const ids = String(process.env.REPORT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const stage = process.env.REPORT_STAGE || 'contacted';
    if (!['watching', 'contacted', 'replied', 'signed_up', 'not_interested'].includes(stage)) throw new Error('bad stage');
    const patch = { stage };
    if (stage === 'contacted') patch.contacted_at = new Date().toISOString();
    let ok = 0;
    for (const id of ids) {
      const { error } = await sb.from('outreach_sites').update(patch).eq('id', id);
      if (!error) ok++;
    }
    console.log(`[report] marked ${ok}/${ids.length} as ${stage}`);
    return;
  }

  const pub = String(process.env.REPORT_PUBKEY || '').replace(/\\n/g, '\n');
  if (!pub.includes('BEGIN PUBLIC KEY')) throw new Error('REPORT_PUBKEY missing — refusing to print data in a public log');

  const since = process.env.REPORT_SINCE || new Date(Date.now() - 7 * 86400000).toISOString();
  const sites = await readAll(() => sb.from('outreach_sites')
    .select('id, domain, url, report_slug, contact_email, notes, stage, last_status, last_checked_at, checks_total, checks_up, is_active')
    .order('id'));
  const incs = await readAll(() => sb.from('outreach_incidents')
    .select('site_id, started_at, resolved_at, duration_seconds, error_reason, status_code')
    .gte('started_at', since).order('started_at', { ascending: false }).order('id'));

  const slots = {};
  for (const i of incs) { const k = i.started_at.slice(0, 15); slots[k] = (slots[k] || 0) + 1; }
  const bySite = {};
  for (const i of incs) (bySite[i.site_id] ||= []).push(i);

  const siteUrl = (process.env.SITE_URL || 'https://pingwatch.org').replace(/\/+$/, '');
  const rows = sites
    .filter((s) => bySite[s.id] && s.checks_up > 0)
    .map((s) => ({
      id: s.id, domain: s.domain, email: s.contact_email, stage: s.stage, status: s.last_status,
      last: s.last_checked_at, notes: (s.notes || '').slice(0, 140), report: `${siteUrl}/r/${s.report_slug}`,
      inc: bySite[s.id].slice(0, 6).map((i) => ({
        s: i.started_at, r: i.resolved_at, m: i.duration_seconds == null ? null : Math.round(i.duration_seconds / 60),
        code: i.status_code, why: i.error_reason, cl: slots[i.started_at.slice(0, 15)],
      })),
    }));
  const lastRun = sites.map((s) => s.last_checked_at).filter(Boolean).sort().pop();
  const payload = JSON.stringify({ generated: new Date().toISOString(), since, lastRun, total: sites.length, rows });
  console.log('[report] sites with outages since', since, ':', rows.length);
  console.log('REPORT_BEGIN');
  const enc = encrypt(payload, pub);
  for (let i = 0; i < enc.length; i += 2000) console.log(enc.slice(i, i + 2000));
  console.log('REPORT_END');
}

main().catch((e) => { console.error(e.message); process.exit(1); });
