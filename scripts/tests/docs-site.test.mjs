import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { build, readPage, renderPage, renderRedirectPage, renderReference, siteLink, slug } from '../build-docs-site.mjs';

const page = (name, summary, hints = [], body = '') => readPage(name, `---\nsummary: '${summary}'\nread_when:\n${hints.map(hint => `  - ${hint}\n`).join('')}---\n\n# Title of ${name}\n${body}`);

test('front matter gives the title, summary and read_when hints', () => {
  const remote = page('remote', "One host''s catalog", ['Adding a Mac', 'Using `gateway token`']);
  assert.deepEqual({ ...remote, body: undefined }, { name: 'remote', title: 'Title of remote', summary: "One host's catalog", readWhen: ['Adding a Mac', 'Using `gateway token`'], body: undefined });
  assert.throws(() => readPage('bare', '# No front matter\n'), /no front matter/);
  assert.throws(() => readPage('nosummary', '---\nread_when:\n  - x\n---\n'), /no summary/);
});

test('every page is listed once, unknown pages land in More, and text is escaped', () => {
  const html = renderReference([page('remote', 'Share <one> host'), page('brand-new-topic', 'Uses `code` & more')]);
  assert.equal(html.match(/class="card"/g).length, 2);
  assert.match(html, /id="more-than-one-mac"/);
  assert.match(html, /id="more"/);
  assert.match(html, /Share &lt;one&gt; host/);
  assert.match(html, /Uses <code>code<\/code> &amp; more/);
  assert.match(html, /href="brand-new-topic\.html"/);
});

test('links map to site pages, the guide or the repository', () => {
  const pages = new Set(['services', 'remote']);
  assert.equal(siteLink('services.md#one-managed-service', pages), 'services.html#one-managed-service');
  assert.equal(siteLink('../README.md', pages), 'index.html');
  assert.equal(siteLink('#local', pages), '#local');
  assert.equal(siteLink('https://example.com/x.md', pages), 'https://example.com/x.md');
  assert.match(siteLink('evidence/run.json', pages), /\/blob\/main\/docs\/evidence\/run\.json$/);
  assert.match(siteLink('missing.md', pages), /\/blob\/main\/docs\/missing\.md$/);
});

test('rendered pages carry GitHub-style heading anchors and a table of contents', () => {
  assert.equal(slug('Desktop adapters wait for the app&#39;s next launch'), 'desktop-adapters-wait-for-the-apps-next-launch');
  const html = renderPage(page('services', 'Service', [], '\n## Per-chat rollout: newer\n\nSee [remote](remote.md).\n'), new Set(['services', 'remote']));
  assert.match(html, /<h2 id="per-chat-rollout-newer">/);
  assert.match(html, /href="#per-chat-rollout-newer"/);
  assert.match(html, /href="remote\.html"/);
});

test('every page gets a canonical URL, its own share image and full social tags; the 404 page is noindex', async () => {
  const { seoTags, sitemap, guideHtml, pageUrl } = await import('../build-docs-site.mjs');
  const tags = seoTags({ name: 'services', title: 'One <managed> service', description: 'Service & more' });
  for (const needle of ['<link rel="canonical" href="https://gatefox.dev/services.html">', 'max-image-preview:large',
    'og:image" content="https://gatefox.dev/assets/og/services.jpg"', 'og:image:width" content="1200"', 'twitter:card" content="summary_large_image"',
    'msvalidate.01', '<title>One &lt;managed&gt; service · GateFox</title>', 'content="Service &amp; more"']) assert.ok(tags.includes(needle), needle);
  const missing = seoTags({ name: '404', title: 'Not found', description: 'x', noindex: true });
  assert.match(missing, /name="robots" content="noindex"/); assert.doesNotMatch(missing, /rel="canonical"/);
  assert.equal(pageUrl('index'), 'https://gatefox.dev/');
  const xml = sitemap([{ name: 'services', title: 'S & T' }], '2026-11-08');
  assert.equal(xml.match(/<loc>/g).length, 3, 'the guide, all docs and the page');
  assert.equal(xml.match(/<image:loc>/g).length, 3, 'each with its share image');
  assert.match(xml, /S &amp; T/);
  const guide = guideHtml('<head>\n  <meta name="description" content="old">\n  <title>Old</title>\n  <link rel="icon" href="x">\n</head>');
  assert.doesNotMatch(guide, /<title>Old<\/title>|content="old"/); assert.match(guide, /application\/ld\+json/);
});

test('legacy redirect pages preserve published anchors and redirect cleanly', () => {
  const html = renderRedirectPage({
    name: 'ci-cost-policy',
    title: 'CI cost policy',
    target: 'ci.html#cost-rules',
    description: 'CI cost rules now live in the CI guide.',
    anchors: ['top', 'guide', 'ci-cost-policy', 'local-verification'],
  });
  assert.match(html, /meta name="robots" content="noindex"/);
  assert.match(html, /meta http-equiv="refresh" content="0; url=ci\.html#cost-rules"/);
  assert.match(html, /link rel="canonical" href="https:\/\/gatefox\.dev\/ci\.html#cost-rules"/);
  for (const id of ['top', 'guide', 'ci-cost-policy', 'local-verification']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
});

test('the built site serves the agent setup guide as plain Markdown at the root', () => {
  const state = join(process.cwd(), '.state');
  mkdirSync(state, { recursive: true });
  const out = mkdtempSync(join(state, 'docs-site-agent-ready-'));
  try {
    build(out);
    assert.equal(readFileSync(join(out, 'agent-ready.md'), 'utf8'), readFileSync(join(process.cwd(), 'agent-ready.md'), 'utf8'));
    const guide = readFileSync(join(out, 'index.html'), 'utf8');
    assert.match(guide, /Set up with your AI agent/);
    assert.match(guide, /Set me up on GateFox: <a href="https:\/\/gatefox\.dev\/agent-ready\.md" target="_blank" rel="noopener noreferrer">https:\/\/gatefox\.dev\/agent-ready\.md<\/a>/);
    assert.match(guide, />Copy<\/button>/);
    assert.match(guide, /data-copy-target="agent-setup-prompt"/);
    assert.match(readFileSync(join(out, 'app.js'), 'utf8'), /navigator\.clipboard\.writeText\(prompt\.textContent\.trim\(\)\)/);
    assert.match(readFileSync(join(out, 'app.js'), 'utf8'), /button\.textContent = 'Copied'/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
