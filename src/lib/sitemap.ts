/**
 * Sitemap wiring for the bilingual static build.
 *
 * `@astrojs/sitemap` always emits `sitemap-index.xml` + `sitemap-N.xml`. Hugo
 * served a single `/sitemap.xml` (see PLANNING.md §7.8, V2), so `singleSitemap`
 * collapses the one-chunk case back to that public URL and removes the index.
 *
 * `lastmod` comes from content frontmatter: detail pages use their own `date`,
 * listing pages use the newest entry in their section, and static pages (e.g.
 * `/contact/`) carry no `lastmod` rather than a fabricated one.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import sitemap, { type SitemapOptions } from '@astrojs/sitemap';
import type { AstroIntegration } from 'astro';

import { DEFAULT_LOCALE, isRedirectPath, locales, type Lang } from '../config.ts';

const CONTENT_DIR = new URL('../content/', import.meta.url);

/** Collection name → URL segment. */
const COLLECTIONS = { projects: 'projects', blog: 'blogs' } as const;
type Collection = keyof typeof COLLECTIONS;

/** Redirects and 404 are meta-refresh pages; pagination is a crawl path, not content. */
function isExcluded(pathname: string): boolean {
  if (isRedirectPath(pathname)) return true;
  if (/\/page\/\d+\/?$/.test(pathname)) return true;
  return false;
}

/** Frontmatter `date` for one markdown entry, or `undefined` when absent. */
function frontmatterDate(file: URL): string | undefined {
  const source = readFileSync(file, 'utf8');
  // Content ships Hugo-style TOML frontmatter (`+++`); accept YAML (`---`) too.
  const frontmatter = source.match(/^(?:---|\+\+\+)\r?\n([\s\S]*?)\r?\n(?:---|\+\+\+)/);
  const raw = frontmatter?.[1].match(/^date\s*[:=]\s*(.+)$/m)?.[1];
  if (!raw) return undefined;

  const parsed = new Date(raw.trim().replace(/^['"]|['"]$/g, ''));
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

interface Lastmods {
  /** Content detail page pathname → ISO date. */
  byPath: Map<string, string>;
  /** `lang:collection` (and `lang:all`) → newest ISO date in that section. */
  bySection: Map<string, string>;
}

function readLastmods(): Lastmods {
  const byPath = new Map<string, string>();
  const newest = new Map<string, number>();

  const remember = (key: string, time: number) => {
    if (time > (newest.get(key) ?? 0)) newest.set(key, time);
  };

  for (const collection of Object.keys(COLLECTIONS) as Collection[]) {
    const base = new URL(`${collection}/`, CONTENT_DIR);

    for (const lang of locales) {
      const dir = new URL(`${lang}/`, base);
      if (!existsSync(dir)) continue;

      for (const name of readdirSync(dir).filter((file) => file.endsWith('.md'))) {
        const iso = frontmatterDate(new URL(name, dir));
        if (!iso) continue;

        const slug = name.replace(/\.md$/, '');
        const prefix = lang === DEFAULT_LOCALE ? '' : `/${lang}`;
        byPath.set(`${prefix}/${COLLECTIONS[collection]}/${slug}/`, iso);

        const time = Date.parse(iso);
        remember(`${lang}:all`, time);
        remember(`${lang}:${collection}`, time);
      }
    }
  }

  const bySection = new Map<string, string>();
  for (const [key, time] of newest) bySection.set(key, new Date(time).toISOString());

  return { byPath, bySection };
}

/** Listing pages inherit the newest date of the section they render. */
function sectionLastmod(pathname: string, { bySection }: Lastmods): string | undefined {
  // Locale prefixes are exactly two letters, so `/blogs/` is not read as a lang.
  const match = pathname.match(/^\/(?:([a-z]{2})\/)?(projects|blogs)?\/?$/);
  if (!match) return undefined;

  const [, rawLang, section] = match;
  const lang: Lang = (rawLang as Lang | undefined) ?? DEFAULT_LOCALE;
  if (!locales.includes(lang)) return undefined;

  const key = section ? `${lang}:${section === 'blogs' ? 'blog' : 'projects'}` : `${lang}:all`;
  return bySection.get(key);
}

export function sitemapPlugin(): AstroIntegration {
  const lastmods = readLastmods();

  const options: SitemapOptions = {
    // Hugo emitted hreflang alternates; keep them paired across /en and /id.
    i18n: {
      defaultLocale: DEFAULT_LOCALE,
      locales: Object.fromEntries(locales.map((lang) => [lang, localeHreflang(lang)])),
    },
    // Only hreflang is used; drop the unused news/image/video namespaces.
    namespaces: { news: false, image: false, video: false },
    filter: (page) => {
      const { pathname } = new URL(page);
      // RSS feeds are endpoints, not pages.
      if (pathname.endsWith('.xml')) return false;
      return !isExcluded(pathname);
    },
    serialize: (item) => {
      const { pathname } = new URL(item.url);
      const lastmod = lastmods.byPath.get(pathname) ?? sectionLastmod(pathname, lastmods);
      return lastmod ? { ...item, lastmod } : item;
    },
  };

  return sitemap(options);
}

function localeHreflang(lang: Lang): string {
  const htmlLang: Record<Lang, string> = { en: 'en-US', id: 'id-ID' };
  return htmlLang[lang];
}

/**
 * `@astrojs/sitemap` writes `sitemap-index.xml` even for a single chunk. Rename
 * that chunk to `/sitemap.xml` and drop the index so the public URL (and the
 * `Sitemap:` line in robots.txt) never changes. Runs after `sitemapPlugin()`
 * because integrations execute their hooks in declaration order.
 */
export function singleSitemap(): AstroIntegration {
  return {
    name: 'sitemap-single',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const outDir = fileURLToPath(dir);
        const indexPath = join(outDir, 'sitemap-index.xml');
        const chunkPath = join(outDir, 'sitemap-0.xml');

        if (!existsSync(indexPath) || !existsSync(chunkPath)) return;

        const chunks = [...readFileSync(indexPath, 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)];
        if (chunks.length !== 1) {
          logger.warn(
            `Sitemap has ${chunks.length} chunks; keeping sitemap-index.xml instead of /sitemap.xml.`,
          );
          return;
        }

        await rename(chunkPath, join(outDir, 'sitemap.xml'));
        await rm(indexPath, { force: true });
        logger.info('Collapsed sitemap to /sitemap.xml');
      },
    },
  };
}
