// Replaces models/ with the latest files from Amazon and describes what changed.
// Usage: node scripts/sync-models.ts [path to an existing checkout]
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MODELS_DIR, loadSpec } from '../src/spec.ts';
import { diffSpecs, toMarkdown } from './diff-models.ts';

const REPOSITORY = 'https://github.com/amzn/selling-partner-api-models';
const target = DEFAULT_MODELS_DIR;
const sourceFile = join(target, 'SOURCE.json');
const reportFile = join(target, '..', 'model-changes.md');

const workDir = mkdtempSync(join(tmpdir(), 'spapi-models-'));
try {
  let checkout = process.argv[2];
  if (!checkout) {
    checkout = join(workDir, 'repo');
    execFileSync('git', ['clone', '--quiet', '--depth', '1', REPOSITORY, checkout], { stdio: 'inherit' });
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  const commit = git('log', '-1', '--format=%H', '--', 'models');
  const date = git('log', '-1', '--format=%cs', '--', 'models');

  const before = existsSync(sourceFile) ? loadSpec(target) : undefined;
  // Loading the new files first means a broken download never replaces good models.
  const after = loadSpec(join(checkout, 'models'));
  if (after.operations.length === 0) throw new Error('The downloaded models have no operations.');

  rmSync(target, { recursive: true, force: true });
  cpSync(join(checkout, 'models'), target, {
    recursive: true,
    filter: (path) => !/\.[^/.]+$/.test(path.slice(checkout.length)) || path.endsWith('.json'),
  });
  for (const name of ['LICENSE', 'NOTICE']) cpSync(join(checkout, name), join(target, name));
  writeFileSync(sourceFile, `${JSON.stringify({ repository: REPOSITORY, commit, date }, null, 2)}\n`);

  const summary = before ? toMarkdown(diffSpecs(before, after)) : `First import: ${after.operations.length} operations.`;
  writeFileSync(reportFile, `Models from ${REPOSITORY}/commit/${commit} (${date}).\n\n${summary}\n`);
  console.log(readFileSync(reportFile, 'utf8'));
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
