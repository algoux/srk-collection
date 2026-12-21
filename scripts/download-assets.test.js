const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { archive, references, sourceURL, archiveSource } = require('./download-assets');

const contest = {
  refLinks: [
    { title: 'XCPCIO', link: 'https://board.xcpcio.com/icpc/51st/nanchang?group=official' },
  ],
  banner: 'assets/banner.png',
};
const avatar = 'assets/organization-30-logo.d73cf1bc.png';
const rank = { contest, rows: [{ user: { avatar } }, { user: { avatar } }] };
const alias = 'icpc2026nanchang-test';
const prefix = 'srk-storage/' + alias + '/';

function memoryStore() {
  const objects = new Map();
  return {
    objects,
    read: async (key) =>
      objects.has(key) ? JSON.parse(objects.get(key)) : { version: 1, assets: {} },
    put: async (key, body) => objects.set(key, body),
  };
}

test('inverse XCPCIO paths, scoped to the fixed data origin', () => {
  const base = 'https://board-data.xcpcio.com/data/icpc/51st/nanchang/';
  assert.equal(
    archiveSource({ refLinks: [{ title: '原始榜单', link: contest.refLinks[0].link }] }),
    undefined,
  );
  assert.deepEqual(references(rank), [contest.banner, avatar]);
  assert.equal(sourceURL(contest, avatar), base + 'organizations/30/logo.d73cf1bc.png');
  assert.equal(sourceURL(contest, contest.banner), base + 'contest/banner.png');
  assert.equal(sourceURL(contest, 'assets/team-A-1-photo.jpg'), base + 'teams/A-1/photo.jpg');
  assert.equal(
    sourceURL(contest, 'assets/xcpcio~shared~a.png'),
    'https://board-data.xcpcio.com/data/shared/a.png',
  );
  assert.throws(() => sourceURL(contest, 'assets/xcpcio~..~a.png'));
  assert.throws(() => sourceURL({}, avatar));
  for (const banner of ['https://example.org/file.png', 'assets/../file.jpg', 'assets/a.png?x']) {
    assert.throws(() => references({ contest: { banner }, rows: [] }));
  }
});

test('partial failures block publishing, retries reuse only successful uploads', async () => {
  const store = memoryStore();
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  const before = JSON.stringify(rank);
  await assert.rejects(
    archive(alias, rank, store, async (url) => {
      if (url.includes('logo')) throw new Error('download failed');
      return image;
    }),
    /download failed/,
  );
  assert.deepEqual(Object.keys((await store.read(prefix + 'manifest.json')).assets), [
    contest.banner,
  ]);
  await archive(alias, rank, store, async (url) => {
    assert.match(url, /logo/);
    return image;
  });
  await archive(alias, rank, store, async () => assert.fail('already archived'));
  assert.equal(store.objects.size, 3);
  assert.deepEqual(store.objects.get(prefix + avatar), image);
  assert.equal(JSON.stringify(rank), before);
  await assert.rejects(archive('../unsafe', rank, store));
  await assert.rejects(
    archive(alias, rank, memoryStore(), async () => Buffer.from('html')),
    /archive failed/,
  );
  for (const key of [prefix + avatar, prefix + 'manifest.json']) {
    const broken = memoryStore();
    broken.put = async (k) => {
      if (k === key) throw new Error('write denied');
    };
    await assert.rejects(
      archive(alias, rank, broken, async () => image),
      /write denied/,
    );
  }
});

test('a failed manifest checkpoint blocks the next batch and replay resumes cleanly', async () => {
  const store = memoryStore();
  const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  const srk = {
    contest: { refLinks: contest.refLinks },
    rows: Array.from({ length: 81 }, (_, i) => ({
      user: { photo: 'assets/team-' + i + '-photo.png' },
    })),
  };
  let writes = 0;
  let requests = 0;
  const fetchImage = async () => {
    requests++;
    return image;
  };
  const interrupted = {
    ...store,
    async put(key, body) {
      if (key.endsWith('manifest.json') && ++writes === 2) throw new Error('checkpoint failed');
      await store.put(key, body);
    },
  };
  await assert.rejects(archive(alias, srk, interrupted, fetchImage), /checkpoint failed/);
  assert.equal(requests, 80);
  assert.equal(Object.keys((await store.read(prefix + 'manifest.json')).assets).length, 40);
  requests = 0;
  await archive(alias, srk, store, fetchImage);
  assert.equal(requests, 41);
  assert.equal(store.objects.size, 82);
});
