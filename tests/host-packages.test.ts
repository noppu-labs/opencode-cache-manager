import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/*
 * ---------------------------------------------------------------------------
 * Host packages: the devDependencies follow the exact pins of the OpenCode packages
 * ---------------------------------------------------------------------------
 */

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const readManifest = (relative: string): Manifest =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8')
  ) as Manifest;

const own = readManifest('package.json').devDependencies ?? {};

describe('host packages', () => {
  // Each entry: [package that pins, its manifest field, pinned package].
  const pins = [
    ['@opencode/plugin', 'peerDependencies', '@opencode/theme'],
    ['@opencode/theme', 'dependencies', '@opentui/core'],
    ['@opentui/solid', 'dependencies', '@opentui/core'],
  ] as const;

  test.each(pins)('%s %s pins %s to the devDependency version', (pinner, field, pinned) => {
    const pin = readManifest(`node_modules/${pinner}/package.json`)[field]?.[pinned];
    if (pin === undefined) throw new Error(`${pinner} ${field} has no ${pinned}`);
    expect(own[pinned], `set devDependencies["${pinned}"] to ${pin}`).toBe(pin);
  });

  test('@opentui/solid matches @opentui/core', () => {
    expect(own['@opentui/solid']).toBe(own['@opentui/core']);
  });
});
