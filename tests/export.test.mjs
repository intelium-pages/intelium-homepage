// Checks the static export in out/, which is what both environments publish:
// GitHub Pages (test, SITE_ENV=dsv) and Hostinger (production).
// Run `npm run build` first; in CI the build job hands out/ to this job.

import { before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, relative } from "node:path";

const OUT = fileURLToPath(new URL("../out/", import.meta.url));
const ENV = (process.env.SITE_ENV || "prd").toLowerCase();
const SITE = "https://intelium.ai/";
const read = (p) => readFileSync(join(OUT, p), "utf8");
const rel = (f) => relative(OUT, f).split("\\").join("/");

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

// Site pages: every index.html outside Next's own folders.
const sitePages = () =>
  walk(OUT)
    .map(rel)
    .filter((f) => f.endsWith("index.html") && !f.startsWith("_next/") && !f.startsWith("404/") && !f.startsWith("_not-found/"));

const sitemapPaths = () => [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

// Local references of a page, skipping external URLs and runtime templates.
function localRefs(html) {
  const refs = new Set();
  for (const m of html.matchAll(/(?:href|src|poster)\s*=\s*["']([^"']+)["']/g)) refs.add(m[1].trim());
  for (const m of html.matchAll(/srcset\s*=\s*["']([^"']+)["']/g))
    for (const part of m[1].split(",")) refs.add(part.trim().split(/\s+/)[0]);
  return [...refs].filter(
    (r) =>
      r &&
      !/^(#|mailto:|tel:|data:|javascript:|blob:|https?:|\/\/)/.test(r) &&
      !r.includes("{{") &&
      !r.includes("${") &&
      !r.includes(" + "),
  );
}

before(() => {
  assert.ok(existsSync(OUT), "out/ not found: run `npm run build` first");
});

test("index.html is the site home page", () => {
  const html = read("index.html");
  assert.match(headOf(html), /<title>Intelium · Consultoria em Data Streaming/);
  assert.doesNotMatch(html, /Novo site em construção/);
});

test("every sitemap URL has a page, and every page is in the sitemap", () => {
  const locs = sitemapPaths();
  assert.ok(locs.length > 0, "sitemap.xml has no <loc>");
  const expected = locs.map((l) => {
    assert.ok(l.startsWith(SITE) && l.endsWith("/"), `sitemap URL must be ${SITE}…/ : ${l}`);
    return `${l.slice(SITE.length)}index.html`;
  });
  assert.deepEqual(expected.filter((p) => !existsSync(join(OUT, p))), [], "sitemap URLs without a page");
  assert.deepEqual(sitePages().filter((p) => !expected.includes(p)), [], "pages missing from sitemap.xml");
});

test("every local link, image, script and style referenced by a page exists", () => {
  const missing = [];
  let checked = 0;
  for (const page of sitePages()) {
    for (const ref of localRefs(read(page))) {
      const path = decodeURIComponent(ref.split("#")[0].split("?")[0]);
      let target = normalize(join(OUT, dirname(page), path));
      if (existsSync(target) && statSync(target).isDirectory()) target = join(target, "index.html");
      checked += 1;
      if (!target.startsWith(OUT) || !existsSync(target)) missing.push(`${page} -> ${ref}`);
    }
  }
  assert.ok(checked > 100, `too few references checked (${checked})`);
  assert.deepEqual(missing, []);
});

test("site pages only use relative paths (they must work under a sub-folder)", () => {
  const absolute = [];
  for (const page of sitePages())
    for (const ref of localRefs(read(page))) if (ref.startsWith("/")) absolute.push(`${page} -> ${ref}`);
  assert.deepEqual(absolute, []);
});

test("hreflang alternates point to pages that exist", () => {
  const broken = [];
  for (const page of sitePages()) {
    for (const m of read(page).matchAll(/<link rel="alternate" hreflang="[^"]+" href="([^"]+)"/g)) {
      const url = m[1];
      if (!url.startsWith(SITE) || !existsSync(join(OUT, url.slice(SITE.length), "index.html")))
        broken.push(`${page} -> ${url}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("404.html is the branded not-found page and is never indexed", () => {
  const html = read("404.html");
  assert.match(html, /Página não encontrada/);
  assert.match(html, /noindex/);
  assert.doesNotMatch(html, /em construção/);
});

test(".htaccess ships with the export", () => {
  assert.match(read(".htaccess"), /ErrorDocument 404 \/404\.html/);
});

test("redirects from the previous site point to pages that exist", () => {
  const rules = [...read(".htaccess").matchAll(/^\s*RedirectMatch 301 (\S+) (\S+)$/gm)];
  assert.ok(rules.length >= 5, "redirects of the previous site are missing from .htaccess");
  const broken = [];
  for (const [, pattern, target] of rules) {
    if (!target.startsWith("/") || !existsSync(join(OUT, target, "index.html"))) broken.push(`${pattern} -> ${target}`);
    // A rule must never capture a page of the current site.
    const re = new RegExp(pattern);
    for (const page of sitePages()) {
      const route = `/${page.replace(/index\.html$/, "")}`;
      if (re.test(route) || re.test(route.replace(/\/$/, ""))) broken.push(`${pattern} captures ${route}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("services are described as Confluent consulting in the structured data", () => {
  const types = (page) => [...headOf(read(page)).matchAll(/"serviceType":"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(types("servicos/index.html"))], ["Consultoria Confluent e Apache Kafka"]);
  assert.deepEqual([...new Set(types("en/services/index.html"))], ["Confluent and Apache Kafka consulting"]);
});

test("the FAQ in the structured data repeats the questions shown on the services pages", () => {
  const schema = JSON.parse(readFileSync(new URL("../seo/schema.json", import.meta.url), "utf8"));
  const problems = [];
  for (const [route, items] of Object.entries(schema.faq)) {
    const html = read(`${route.slice(1)}index.html`);
    const ld = [...headOf(html).matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].flatMap((m) => JSON.parse(m[1])["@graph"] || []);
    const page = ld.filter((n) => n["@type"] === "FAQPage");
    if (page.length !== 1) problems.push(`${route}: expected one FAQPage, found ${page.length}`);
    const inHead = (page[0]?.mainEntity || []).map((q) => [q.name, q.acceptedAnswer.text]);
    if (JSON.stringify(inHead) !== JSON.stringify(items.map((i) => [i.question, i.answer]))) problems.push(`${route}: FAQPage differs from seo/schema.json`);
    // Only what a crawler reads without running JavaScript: the prerendered HTML.
    const body = visible(html.slice(html.indexOf("</head>")));
    for (const { question, answer } of items) {
      if (!body.includes(`>${question}<`)) problems.push(`${route}: question not on the page: ${question}`);
      if (!body.includes(`>${answer}<`)) problems.push(`${route}: answer not on the page: ${answer.slice(0, 40)}…`);
    }
  }
  assert.deepEqual(problems, []);
});

test("the organization is described in the language of the page", () => {
  const wrong = [];
  for (const page of sitePages()) {
    const head = headOf(read(page));
    const en = page.startsWith("en/");
    if (en && head.includes("Consultoria de Data Streaming")) wrong.push(`${page}: Portuguese description on an English page`);
    if (!en && head.includes("Data Streaming consultancy specialized")) wrong.push(`${page}: English description on a Portuguese page`);
  }
  assert.deepEqual(wrong, []);
  assert.match(headOf(read("en/services/index.html")), /Data Streaming consultancy specialized in Confluent and Apache Kafka\./);
  assert.match(headOf(read("servicos/index.html")), /Consultoria de Data Streaming especializada em Confluent e Apache Kafka\./);
});

test(`indexing matches the environment (${ENV})`, () => {
  const robots = read("robots.txt");
  const noindex = (p) => /<meta[^>]+name=["']robots["'][^>]*noindex/i.test(read(p));
  if (ENV === "dsv") {
    assert.match(robots, /^Disallow: \/$/m, "test environment must block crawlers");
    assert.deepEqual(sitePages().filter((p) => !noindex(p)), [], "pages without noindex in the test build");
  } else {
    assert.match(robots, /^Allow: \/$/m);
    assert.doesNotMatch(robots, /^Disallow: \/$/m);
    assert.match(robots, /^Sitemap: https:\/\/intelium\.ai\/sitemap\.xml$/m);
    assert.deepEqual(sitePages().filter(noindex), [], "pages with noindex in the production build");
  }
});

test(`forms write to the database of their own environment (${ENV})`, () => {
  const PRD = "ep-fragrant-wind-b4p39gso"; // Neon branch "production"
  const DSV = "ep-delicate-morning-b4z5k1rn"; // Neon branch "dsv"
  const src = read("lead-api.js");
  const simulated = src.includes("intelium:test-leads");
  if (ENV === "dsv") {
    assert.ok(simulated || !src.includes(PRD), "the test build must not reach the production database");
    assert.ok(simulated || src.includes(DSV), "the test build must use the dsv branch or simulate the forms");
  } else {
    assert.ok(src.includes(PRD), "the production build must use the production database");
    assert.ok(!src.includes(DSV) && !simulated, "the production build must not use the test database");
  }
});

test(`measurement is installed behind consent (${ENV})`, () => {
  const src = read("analytics.js");
  assert.match(src, /GTM-W48G224G/, "Google tag id missing");
  assert.doesNotMatch(src, /__SITE_ENV__/, "build marker left in analytics.js");
  assert.match(src, new RegExp(`const SITE_ENV = "${ENV === "dsv" ? "dsv" : "prd"}"`));
  assert.match(src, /analytics_storage: "denied"/, "consent must default to denied");
  const without = sitePages().filter((p) => !/<script src="(\.\/|(\.\.\/)+)analytics\.js\?v=[0-9a-f]{10}" defer><\/script>/.test(read(p)));
  assert.deepEqual(without, [], "pages without the measurement script");
  for (const page of sitePages())
    assert.doesNotMatch(read(page), /googletagmanager\.com|google-analytics\.com/, `${page} loads Google before consent`);
  // Search Console ownership is proven only by the production site.
  assert.equal(existsSync(join(OUT, "google7123c91c7fc011d3.html")), ENV !== "dsv");
});

// Future change, switched off today: the endpoint is published only when
// lead-api.js is set to call it (mailUrl), and then only in production.
test(`the contact e-mail endpoint is published only when the form uses it, without credentials (${ENV})`, () => {
  const enabled = /mailUrl: '\/api\/contato-email\.php'/.test(read("lead-api.js"));
  assert.equal(existsSync(join(OUT, "api", "contato-email.php")), enabled && ENV !== "dsv", "the endpoint and mailUrl in lead-api.js must be switched on together");
  const configs = walk(OUT).map(rel).filter((f) => /config(\.example)?\.php$/.test(f));
  assert.deepEqual(configs, [], "credentials file (or its template) in the export");
  const src = read("lead-api.js");
  assert.match(src, /mailUrl: '(\/api\/contato-email\.php)?'/, "mailUrl missing in lead-api.js");
  assert.ok(src.includes("/^(www\\.)?intelium\\.ai$/.test(location.hostname)"), "the e-mail call must be limited to the production host");
  if (enabled && ENV !== "dsv") {
    const php = read("api/contato-email.php");
    assert.doesNotMatch(php, /client_secret'\s*=>\s*'[^']+'/, "a secret is written in the endpoint");
    assert.match(php, /intelium-mail\.config\.php/, "the endpoint must read its credentials from outside public_html");
  }
});

// The part of a page a crawler reads without running JavaScript: everything
// except the runtime's template and the scripts.
const visible = (html) => html.replace(/<template id="dc-src">[\s\S]*<\/template>/, "").replace(/<script[\s\S]*?<\/script>/g, "");
const headOf = (html) => html.slice(0, html.indexOf("</head>"));
const attr = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&amp;/g, "&");

test("every page is prerendered: real HTML, no template placeholders", () => {
  const notPrerendered = [];
  const placeholders = [];
  for (const page of sitePages()) {
    const html = read(page);
    if (!html.includes('<div id="dc-pre"') || !html.includes('<template id="dc-src">')) notPrerendered.push(page);
    else if (visible(html).includes("{{")) placeholders.push(page);
  }
  assert.deepEqual(notPrerendered, [], "pages without an up-to-date snapshot: run `npm run prerender`");
  assert.deepEqual(placeholders, []);
});

// The CDN and the browsers keep .js and .css for hours; the pages are never
// cached. A page must therefore name the exact version of each script and style
// it was built with, or it runs with the files of the previous publication.
test("pages reference the site's scripts and styles by content version", () => {
  const problems = [];
  let checked = 0;
  for (const page of sitePages()) {
    for (const m of read(page).matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="([^"{]+\.(?:js|css))(\?v=([0-9a-f]+))?"/g)) {
      const [, ref, , v] = m;
      if (/^(?:[a-z]+:)?\/\//i.test(ref)) continue;
      const target = normalize(join(OUT, dirname(page), ref));
      if (!existsSync(target)) continue; // reported by the test of local references
      checked += 1;
      const expected = createHash("sha256").update(readFileSync(target)).digest("hex").slice(0, 10);
      if (v !== expected) problems.push(`${page}: ${ref} is ${v ? "at another version" : "not versioned"}`);
    }
  }
  assert.ok(checked > 200, `too few references checked (${checked})`);
  assert.deepEqual([...new Set(problems)].slice(0, 10), []);
});

// A crawler takes href="{{ u.href }}" in the stored template for a real link
// and requests /blog/{{ (404). The build renames those attributes.
test("no URL attribute holds a template placeholder in the published HTML", () => {
  const leaking = [];
  for (const page of sitePages()) {
    const found = read(page).match(/(?:href|src|action|poster|srcset)=["']\{\{[^"']*["']/g);
    if (found) leaking.push(`${page}: ${[...new Set(found)].join(" ").trim()}`);
  }
  assert.deepEqual(leaking, []);
  assert.match(read("blog/index.html"), /data-dc-link="\{\{/, "the template lost its links");
});

test("title, description and canonical are in <head>, within the size limits", () => {
  const problems = [];
  for (const page of sitePages()) {
    const head = headOf(read(page));
    const title = attr((/<title>([^<]*)<\/title>/.exec(head) || [])[1] || "");
    const description = attr((/<meta name="description" content="([^"]*)"/.exec(head) || [])[1] || "");
    if (!title || title.length > 60) problems.push(`${page}: title has ${title.length} characters`);
    if (description.length < 70 || description.length > 155) problems.push(`${page}: description has ${description.length} characters`);
    if (!/<link rel="canonical" href="https:\/\/intelium\.ai\/[^"]*"/.test(head)) problems.push(`${page}: canonical not in <head>`);
    if ((read(page).match(/<title>/g) || []).length !== 1) problems.push(`${page}: more than one <title>`);
  }
  assert.deepEqual(problems, []);
});

test("internal links use the clean URL, never /index.html", () => {
  // Addresses of other sites are theirs to name: articles link to documentation pages called index.html.
  const own = (html) => html.replace(/https?:\/\/(?!intelium\.ai)[^\s"'<>)]+/g, "");
  assert.deepEqual(sitePages().filter((p) => own(read(p)).includes("index.html")), []);
});

test("structured data is valid JSON and covers every page", () => {
  const problems = [];
  for (const page of sitePages()) {
    const types = [];
    for (const m of headOf(read(page)).matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
      try {
        const data = JSON.parse(m[1]);
        for (const node of data["@graph"] || [data]) types.push(node["@type"]);
      } catch {
        problems.push(`${page}: invalid JSON-LD`);
      }
    }
    const home = page === "index.html" || page === "en/index.html";
    if (!home && !types.includes("BreadcrumbList")) problems.push(`${page}: no BreadcrumbList`);
    if (home && !types.includes("Organization")) problems.push(`${page}: no Organization`);
    if (/^(en\/services|servicos)\//.test(page) && types.filter((t) => t === "Service").length !== 6) problems.push(`${page}: expected 6 Service`);
  }
  assert.deepEqual(problems, []);
});

test("React is served from the site itself, with the expected files", () => {
  assert.doesNotMatch(read("support.js"), /unpkg\.com\/react/);
  const expected = {
    "vendor/react-18.3.1.production.min.js": "DGyLxAyjq0f9SPpVevD6IgztCFlnMF6oW/XQGmfe+IsZ8TqEiDrcHkMLKI6fiB/Z",
    "vendor/react-dom-18.3.1.production.min.js": "gTGxhz21lVGYNMcdJOyq01Edg0jhn/c22nsx0kyqP0TxaV5WVdsSH1fSDUf5YJj1",
  };
  for (const [file, sri] of Object.entries(expected)) {
    assert.equal(createHash("sha384").update(readFileSync(join(OUT, file))).digest("base64"), sri, file);
  }
});

test("nothing that does not belong to the site leaks into the export", () => {
  const leaked = walk(OUT)
    .map(rel)
    .filter(
      (f) =>
        /\.(tsx?|mjs)$/.test(f) ||
        /\.dc\.html$/.test(f) ||
        /(^|\/)(CNAME|README\.md|middleware\.js|\.nojekyll|\.DS_Store)$/.test(f) ||
        /^(package(-lock)?\.json|next\.config\.\w+|tsconfig\.json|app\/|components\/|scripts\/|tests\/)/.test(f),
    );
  assert.deepEqual(leaked, []);
});
