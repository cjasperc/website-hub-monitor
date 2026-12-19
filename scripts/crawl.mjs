// Whole-site check with Unlighthouse: finds every page (sitemap, then links) and runs Lighthouse on each,
// on a phone profile, one run per page. Writes a short summary per site to data/crawl/<date>/<id>.json
// and data/crawl/latest.json, which the PuureDigital Hub reads.
// Reads sites.json; INPUT_SITES (comma separated ids) limits it to some sites. Never changes any website.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, readJson, today, writeJson } from './lib.mjs';

const MAX_PAGES = Number(process.env.CRAWL_MAX_PAGES || 60);
const PER_SITE_MINUTES = Number(process.env.CRAWL_MINUTES || 15);
// Lighthouse SEO checks worth fixing when they fail on a page.
const SEO_AUDITS = ['is-crawlable', 'document-title', 'meta-description', 'http-status-code', 'link-text', 'crawlable-anchors', 'image-alt', 'hreflang', 'canonical'];

// Installed by the workflow next to the scripts (npm install --no-save @unlighthouse/cli).
const BIN = process.env.UNLIGHTHOUSE_BIN || path.resolve('node_modules/.bin/unlighthouse-ci');

const cfg = loadConfig();
const wanted = (process.env.INPUT_SITES || '').split(',').map((s) => s.trim()).filter(Boolean);
const sites = cfg.sites.filter((s) => !wanted.length || wanted.includes(s.id));
const day = today();
const pct = (v) => (typeof v === 'number' ? Math.round(v * 100) : null);

function lighthouseFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'lighthouse.json') out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function crawlSite(site) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `crawl-${site.id}-`));
  const config = path.join(work, 'unlighthouse.config.mjs');
  fs.writeFileSync(
    config,
    `export default ${JSON.stringify({
      site: site.url,
      outputPath: path.join(work, 'out'),
      cache: false,
      scanner: { device: 'mobile', samples: 1, maxRoutes: MAX_PAGES, dynamicSampling: 8, throttle: true },
      chrome: { useSystem: true },
      puppeteerOptions: { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' },
    })}\n`,
  );
  const started = Date.now();
  const run = spawnSync(BIN, ['--config-file', config, '--reporter', 'jsonExpanded'], {
    cwd: work,
    encoding: 'utf8',
    timeout: PER_SITE_MINUTES * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const log = `${run.stdout || ''}\n${run.stderr || ''}`;
  // Pages the crawler found linked but that didn't answer 200 (Unlighthouse logs and skips them).
  const broken = [...log.matchAll(/Skipping (\S+)\. Invalid response from URL \S+ code: (\d{3})/g)]
    .map((m) => ({ path: m[1].slice(0, 300), status: Number(m[2]) }))
    .filter((v, i, a) => a.findIndex((x) => x.path === v.path) === i)
    .slice(0, 50);

  const result = readJson(path.join(work, 'out', 'ci-result.json'), null);
  if (!result || !Array.isArray(result.routes)) {
    const reason = run.error ? String(run.error.message || run.error) : (log.match(/(ERROR|Error)[^\n]{0,200}/) || ['no report'])[0];
    return { status: 'failed', checkedAt: new Date().toISOString(), note: reason.slice(0, 300), broken };
  }

  const routes = result.routes
    .filter((r) => r && typeof r.path === 'string')
    .map((r) => ({
      path: r.path.slice(0, 300),
      performance: pct(r.categories?.performance?.score),
      accessibility: pct(r.categories?.accessibility?.score),
      bestPractices: pct(r.categories?.['best-practices']?.score),
      seo: pct(r.categories?.seo?.score),
      lcp_s: typeof r.metrics?.['largest-contentful-paint']?.numericValue === 'number' ? Math.round(r.metrics['largest-contentful-paint'].numericValue / 100) / 10 : null,
      cls: typeof r.metrics?.['cumulative-layout-shift']?.numericValue === 'number' ? Math.round(r.metrics['cumulative-layout-shift'].numericValue * 1000) / 1000 : null,
    }));

  // Which SEO checks fail, and on which pages.
  const problems = new Map();
  for (const file of lighthouseFiles(path.join(work, 'out', 'reports'))) {
    const lhr = readJson(file, null);
    if (!lhr || !lhr.audits) continue;
    let page = '/';
    try {
      page = new URL(lhr.finalDisplayedUrl || lhr.finalUrl || lhr.requestedUrl).pathname;
    } catch {}
    for (const id of SEO_AUDITS) {
      const a = lhr.audits[id];
      if (!a || a.scoreDisplayMode === 'notApplicable' || a.scoreDisplayMode === 'manual' || a.score === null || a.score >= 1) continue;
      const p = problems.get(id) || { id, title: String(a.title || id).slice(0, 160), pages: [] };
      if (p.pages.length < 200 && !p.pages.includes(page.slice(0, 300))) p.pages.push(page.slice(0, 300));
      problems.set(id, p);
    }
  }

  const avg = (key) => {
    const v = routes.map((r) => r[key]).filter((x) => typeof x === 'number');
    return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
  };
  return {
    status: 'ok',
    checkedAt: new Date().toISOString(),
    minutes: Math.round((Date.now() - started) / 6000) / 10,
    tool: 'unlighthouse',
    device: 'mobile',
    pages: routes.length,
    limit: MAX_PAGES,
    average: { performance: avg('performance'), accessibility: avg('accessibility'), bestPractices: avg('bestPractices'), seo: avg('seo') },
    slowest: [...routes].filter((r) => typeof r.performance === 'number').sort((a, b) => a.performance - b.performance).slice(0, 5),
    seoProblems: [...problems.values()].sort((a, b) => b.pages.length - a.pages.length),
    broken,
    routes: routes.slice(0, 200),
  };
}

const latest = readJson('data/crawl/latest.json', { sites: {} });
latest.sites ||= {};
for (const site of sites) {
  console.log(`Crawling ${site.name} (${site.url})`);
  let summary;
  try {
    summary = crawlSite(site);
  } catch (e) {
    summary = { status: 'failed', checkedAt: new Date().toISOString(), note: String(e.message || e).slice(0, 300) };
  }
  writeJson(`data/crawl/${day}/${site.id}.json`, summary);
  const { routes, ...short } = summary;
  latest.sites[site.id] = { ...short, file: `data/crawl/${day}/${site.id}.json` };
  console.log(`  ${summary.status}: ${summary.pages ?? 0} pages, ${summary.seoProblems?.length ?? 0} SEO problems, ${summary.broken?.length ?? 0} broken links`);
  // Saved after every site, so a run that stops early still keeps what it finished.
  latest.date = day;
  latest.checkedAt = new Date().toISOString();
  writeJson('data/crawl/latest.json', latest);
}
