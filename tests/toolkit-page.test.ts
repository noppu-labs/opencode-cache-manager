import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isRecord } from '../src/utils/is-record.ts';

const page: unknown = Bun.YAML.parse(
  readFileSync(join(import.meta.dir, '../docs/toolkit-page.yaml'), 'utf8')
);

/**
 * Minimum and maximum of each field: characters for a text, items for a list; `*` stands for any item. A copy of the
 * toolkit site's limits for `schemaVersion: 2` (`page-manifest.ts` in noppu-labs/ai-toolkit). The site enforces them
 * when it reads the page at a released tag, so a page over a limit keeps its old content until the next release.
 */
const LIMITS: Record<string, readonly [min: number, max: number]> = {
  'chips': [1, 4],
  'chips.*': [1, 24],
  'faq': [0, 8],
  'faq.*.a': [10, 400],
  'faq.*.q': [5, 120],
  'highlights.heading': [3, 80],
  'highlights.items': [3, 6],
  'highlights.items.*.body': [10, 260],
  'highlights.items.*.label': [1, 16],
  'highlights.items.*.title': [3, 60],
  'howItWorks.figure.alt': [10, 250],
  'howItWorks.figure.caption': [1, 140],
  'howItWorks.heading': [3, 80],
  'howItWorks.steps': [2, 6],
  'howItWorks.steps.*': [10, 260],
  'image.alt': [10, 250],
  'install.hosts': [1, 3],
  'install.hosts.*.commands': [1, 3],
  'install.hosts.*.commands.*': [1, 200],
  'install.hosts.*.label': [1, 24],
  'install.note': [1, 200],
  'links': [0, 8],
  'links.*.label': [1, 40],
  'requirements.config.path': [1, 120],
  'requirements.items': [1, 8],
  'requirements.items.*': [3, 200],
  'security.onYourMachine': [1, 6],
  'security.onYourMachine.*': [3, 200],
  'security.verify.commands': [1, 3],
  'security.verify.commands.*': [1, 200],
  'security.verify.note': [1, 200],
  'seo.description': [70, 160],
  'seo.title': [10, 47],
  'summary': [20, 200],
  'tagline': [20, 220],
  'title': [3, 60],
};

/** Texts with no length limit of their own; `config.code` is limited in lines. */
const NO_LENGTH_LIMIT = new Set([
  'howItWorks.figure.src',
  'image.src',
  'install.hosts.*.platform',
  'links.*.href',
  'requirements.config.code',
  'requirements.config.language',
]);
const MAX_CODE_LINES = 40;

interface Measured {
  field: string;
  path: string;
  size: number;
}

/** Every text and list under `value`, by its `LIMITS` field and its own path. */
function measure(value: unknown, field = '', path = ''): Measured[] {
  const under = (parent: string, key: string): string => (parent === '' ? key : `${parent}.${key}`);
  if (typeof value === 'string') return [{ field, path, size: value.trim().length }];
  if (Array.isArray(value)) {
    return [
      { field, path, size: value.length },
      ...value.flatMap((item, index) => measure(item, `${field}.*`, `${path}.${index}`)),
    ];
  }
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    measure(item, under(field, key), under(path, key))
  );
}

const measured = measure(page).filter(({ field }) => !NO_LENGTH_LIMIT.has(field));

test('the page is a version 2 manifest, the version the limits are for', () => {
  expect(page).toMatchObject({ schemaVersion: 2 });
});

test('every text and list on the page has a limit in the table', () => {
  expect(measured.filter(({ field }) => !(field in LIMITS))).toEqual([]);
});

test('every text and list is within its limit', () => {
  const outside = measured.flatMap(({ field, path, size }) => {
    const limit = LIMITS[field];
    if (limit === undefined) return [];
    const [min, max] = limit;
    return size < min || size > max ? [`${path}: ${size}, allowed ${min} to ${max}`] : [];
  });
  expect(outside).toEqual([]);
});

test('the sample config is short enough', () => {
  expect(page).toMatchObject({ requirements: { config: { code: expect.any(String) } } });
  const code = isRecord(page) && isRecord(page.requirements) ? page.requirements.config : undefined;
  const lines = isRecord(code) ? String(code.code).trimEnd().split('\n') : [];
  expect(lines.length).toBeLessThanOrEqual(MAX_CODE_LINES);
});
