const assert = require('assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const { mkdtempSync, readFileSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const path = require('path');
const { buildSyncNotification } = require('./build-sync-notification');

const context = {
  commit: '1234567890abcdef1234567890abcdef12345678',
  repositoryUrl: 'https://github.com/algoux/srk-collection',
  runUrl: 'https://github.com/algoux/srk-collection/actions/runs/42',
};
function makeSummary(count) {
  return {
    synced: true,
    updatedRanks: Array.from({ length: count }, (_, i) => ({
      uniqueKey: `contest-${i + 1}`,
      name: `Contest ${i + 1}`,
      change: 'updated',
    })),
    collectionUpdated: false,
  };
}
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test('lists added and updated ranklists in separate sections with canonical short links', () => {
  const summary = makeSummary(4);
  summary.updatedRanks[1].change = 'added';
  summary.updatedRanks[3].change = 'added';
  summary.collectionUpdated = true;
  const { body, markdown } = buildSyncNotification({ ...context, summary });
  assert.equal(
    body,
    [
      '### 新增榜单',
      '',
      '- [Contest 2](https://rank.ac/contest-2)',
      '- [Contest 4](https://rank.ac/contest-4)',
      '',
      '### 更新榜单',
      '',
      '- [Contest 1](https://rank.ac/contest-1)',
      '- [Contest 3](https://rank.ac/contest-3)',
    ].join('\n'),
  );
  assert(markdown.includes('Collection metadata updated.'));
  assert(markdown.includes(`[1234567](${context.repositoryUrl}/commit/${context.commit})`));
});

test('shares the ten-link limit across sections and reports omitted counts as needed', () => {
  const summary = makeSummary(16);
  summary.updatedRanks.slice(0, 8).forEach((rank) => {
    rank.change = 'added';
  });
  const { body, markdown } = buildSyncNotification({ ...context, summary });
  assert.equal(body.split('\n').filter((line) => line.startsWith('- [')).length, 10);
  assert.equal(body.split('- … 另有 3 个榜单').length, 3);
  assert(!body.includes('https://rank.ac/contest-16'));
  assert(markdown.includes('https://rank.ac/contest-16'));
});

test('preserves source titles and safely escapes Markdown and short URL path characters', () => {
  const summary = makeSummary(1);
  summary.updatedRanks[0] = {
    uniqueKey: 'contest/one (final)?#中',
    name: 'Final [A]* <tag> & Cup\nInjected',
    change: 'updated',
  };
  const { body } = buildSyncNotification({ ...context, summary });
  assert(body.startsWith('### 更新榜单\n\n'));
  assert(!body.includes('新增榜单'));
  assert(body.includes('[Final \\[A\\]\\* &lt;tag&gt; &amp; Cup Injected]'));
  assert(body.includes('(https://rank.ac/contest%2Fone%20%28final%29%3F%23%E4%B8%AD)'));
  assert(!body.includes('<tag>'));
});

test('keeps collection-only updates in the job summary and skips the channel body', () => {
  const summary = { synced: true, updatedRanks: [], collectionUpdated: true };
  const { body, markdown } = buildSyncNotification({ ...context, summary });
  assert.equal(body, '');
  assert(markdown.includes('Collection metadata updated.'));
  assert(markdown.includes('No ranklists were written.'));
});

test('keeps writes without a classified Git change out of the channel body', () => {
  const summary = makeSummary(2);
  delete summary.updatedRanks[0].change;
  summary.updatedRanks[1].change = 'added';
  const { body, markdown } = buildSyncNotification({ ...context, summary });
  assert.equal(body, '### 新增榜单\n\n- [Contest 2](https://rank.ac/contest-2)');
  assert(markdown.includes('https://rank.ac/contest-1'));
  delete summary.updatedRanks[1].change;
  assert.equal(buildSyncNotification({ ...context, summary }).body, '');
});

test('fits the channel body limit without cutting Markdown links or losing omitted counts', () => {
  const summary = makeSummary(10);
  summary.updatedRanks.forEach((rank) => {
    rank.name = '排行榜 "决赛" [A] '.repeat(30);
  });
  const { body, markdown } = buildSyncNotification({ ...context, summary });
  const shown = body.split('\n').filter((line) => line.startsWith('- [')).length;
  assert(shown > 0 && shown < 10);
  assert(Buffer.byteLength(JSON.stringify(body), 'utf8') - 2 <= 2048);
  assert(body.includes(`- … 另有 ${10 - shown} 个榜单`));
  assert(markdown.includes('https://rank.ac/contest-10'));
  summary.updatedRanks.forEach((rank) => {
    rank.name = 'x'.repeat(5000);
  });
  const oversized = buildSyncNotification({ ...context, summary });
  assert(Buffer.byteLength(JSON.stringify(oversized.body), 'utf8') - 2 <= 2048);
  assert(oversized.body.includes('- … 另有 10 个榜单'));
});

test('an oversized added link leaves room for other listings in both sections', () => {
  const summary = makeSummary(3);
  summary.updatedRanks[0].name = '决'.repeat(800);
  summary.updatedRanks[0].change = 'added';
  summary.updatedRanks[1].change = 'added';
  const { body } = buildSyncNotification({ ...context, summary });
  assert(body.includes('https://rank.ac/contest-2'));
  assert(body.includes('https://rank.ac/contest-3'));
  assert(body.includes('- … 另有 1 个榜单'));
});

test('keeps a link at 2048 JSON-escaped bytes and omits it at 2049', () => {
  const summary = makeSummary(1);
  const rank = summary.updatedRanks[0];
  rank.name = '决赛 "A" [B]';
  const { body } = buildSyncNotification({ ...context, summary });
  const escapedBytes = Buffer.byteLength(JSON.stringify(body), 'utf8') - 2;
  rank.name += 'x'.repeat(2048 - escapedBytes);

  const fits = buildSyncNotification({ ...context, summary });
  assert.equal(Buffer.byteLength(JSON.stringify(fits.body), 'utf8') - 2, 2048);
  assert(fits.body.includes('https://rank.ac/contest-1'));

  rank.name += 'x';
  const exceeds = buildSyncNotification({ ...context, summary });
  assert(!exceeds.body.includes('https://rank.ac/contest-1'));
  assert(exceeds.markdown.includes('https://rank.ac/contest-1'));
});

test('rejects invalid, empty, or unsuccessful result summaries', () => {
  for (const summary of [
    null,
    {},
    { ...makeSummary(1), synced: false },
    makeSummary(0),
    { ...makeSummary(1), updatedRanks: [null] },
  ]) {
    assert.throws(() => buildSyncNotification({ ...context, summary }));
  }
});

test('CLI writes bounded multiline output and the full job summary, without sending anything', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sync-notification-'));
  try {
    const output = path.join(dir, 'output');
    const summaryFile = path.join(dir, 'summary');
    const summary = makeSummary(12);
    const env = {
      ...process.env,
      SYNC_SUMMARY: JSON.stringify(summary),
      SYNC_COMMIT: context.commit,
      REPOSITORY_URL: context.repositoryUrl,
      WORKFLOW_RUN_URL: context.runUrl,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summaryFile,
    };
    const script = path.join(__dirname, 'build-sync-notification.js');
    execFileSync(process.execPath, [script], { env });
    const contents = readFileSync(output, 'utf8');
    const [header, ...lines] = contents.split('\n');
    const delimiter = header.replace(/^body<</, '');
    assert.match(delimiter, /^meowpush_[a-f0-9-]+$/);
    assert.equal(lines[lines.length - 2], delimiter);
    const expected = buildSyncNotification({ ...context, summary });
    assert.equal(lines.slice(0, -2).join('\n'), expected.body);
    assert.equal(readFileSync(summaryFile, 'utf8'), `${expected.markdown}\n`);
    const collectionOnly = { synced: true, updatedRanks: [], collectionUpdated: true };
    execFileSync(process.execPath, [script], {
      env: { ...env, SYNC_SUMMARY: JSON.stringify(collectionOnly) },
    });
    assert.equal(readFileSync(output, 'utf8'), contents);
    assert(readFileSync(summaryFile, 'utf8').includes('Collection metadata updated.'));
    const invalid = spawnSync(process.execPath, [script], {
      env: { ...env, SYNC_SUMMARY: 'invalid JSON' },
      encoding: 'utf8',
    });
    assert.notEqual(invalid.status, 0);
    assert.equal(readFileSync(output, 'utf8'), contents);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
console.log(`${passed} notification formatter tests passed.`);
