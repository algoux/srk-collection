const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { default: PQueue } = require('p-queue');
const sharp = require('sharp');
const COS = require('cos-nodejs-sdk-v5');
const { parseConfig } = require('./parse');
const { parseCliArgs, resolveSyncTargets } = require('./sync');

function references(srk) {
  const banner = srk.contest.banner;
  const refs = new Set();
  function add(value) {
    if (!value || (typeof value === 'string' && value.startsWith('data:image/'))) return;
    if (
      typeof value !== 'string' ||
      !/^assets\/[\w-][\w.~\-]*\.(png|jpe?g|gif|webp|avif)$/i.test(value)
    )
      throw new Error('Expected a flat assets/ image path');
    refs.add(value);
  }
  add(typeof banner === 'string' ? banner : banner?.image);
  for (const { user } of srk.rows) {
    add(user.avatar);
    add(user.photo);
    for (const member of user.teamMembers || []) add(member.avatar);
  }
  return [...refs];
}

// Inverse of spidercraft's xcpcio-assets.ts. Never fetch a user-supplied host.
function sourceURL(contest, asset) {
  const link = contest.refLinks?.find((item) =>
    /^https:\/\/board\.xcpcio\.com\//.test(item.link),
  )?.link;
  const base = link && new URL(link).pathname.replace(/\/$/, '');
  if (!base || !/^(\/[\w-][\w.-]*)+$/.test(base)) throw new Error('Missing XCPCIO contest path');
  const file = asset.slice('assets/'.length);
  const org = /^organization-([\w-]+)-(logo\.[\w.-]+)$/.exec(file);
  const team = /^team-([\w-]+)-((?:avatar|photo)\.[\w.-]+)$/.exec(file);
  let resource;
  if (file.startsWith('banner.')) resource = base + '/contest/' + file;
  else if (org) resource = base + '/organizations/' + org[1] + '/' + org[2];
  else if (team) resource = base + '/teams/' + team[1] + '/' + team[2];
  else if (file.startsWith('xcpcio~')) resource = '/' + file.slice(7).replaceAll('~', '/');
  if (!resource || !/^(\/[\w-][\w.-]*)+$/.test(resource))
    throw new Error('Unknown asset: ' + asset);
  return 'https://board-data.xcpcio.com/data' + resource;
}

async function download(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'error' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) throw new Error('Image exceeds 16 MiB');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      if (attempt === 2) throw new Error(url + ': ' + error.message);
      await sleep(1000 * 2 ** attempt);
    }
  }
}

function storage() {
  const { COS_SECRET_ID, COS_SECRET_KEY, COS_BUCKET: Bucket, COS_REGION: Region } = process.env;
  if (!COS_SECRET_ID || !COS_SECRET_KEY || !Bucket || !Region)
    throw new Error('Missing COS configuration');
  const cos = new COS({ SecretId: COS_SECRET_ID, SecretKey: COS_SECRET_KEY });
  return {
    async read(Key) {
      try {
        const { Body } = await cos.getObject({ Bucket, Region, Key });
        return JSON.parse(Body.toString());
      } catch (error) {
        if (error.statusCode === 404 && error.code !== 'NoSuchBucket')
          return { version: 1, assets: {} };
        throw error;
      }
    },
    async put(Key, Body, ContentType) {
      await cos.putObject({ Bucket, Region, Key, Body, ContentType });
    },
  };
}

async function archive(alias, srk, store, fetchImage = download) {
  if (!/^[\w-][\w.-]*$/.test(alias)) throw new Error('Invalid alias');
  const refs = references(srk);
  if (!refs.length) return;
  const prefix = 'srk-storage/' + alias + '/';
  const key = prefix + 'manifest.json';
  const manifest = await store.read(key);
  if (
    manifest.version !== 1 ||
    !manifest.assets ||
    typeof manifest.assets !== 'object' ||
    Array.isArray(manifest.assets)
  )
    throw new Error('Invalid manifest for ' + alias);
  const queue = new PQueue({ concurrency: 5 });
  let uploaded = 0;
  const results = await Promise.allSettled(
    refs.map((asset) =>
      queue.add(async () => {
        const saved = manifest.assets[asset];
        if (saved?.size > 0 && /^[a-f0-9]{64}$/.test(saved.sha256)) return;
        const body = await fetchImage(sourceURL(srk.contest, asset));
        const image = sharp(body, { limitInputPixels: 32000000, failOn: 'warning' });
        const { format } = await image.metadata();
        const ext = path.extname(asset).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg');
        if (format !== (ext === 'avif' ? 'heif' : ext))
          throw new Error('Image format mismatch: ' + asset);
        await image.resize(1, 1).toBuffer();
        await store.put(prefix + asset, body, 'image/' + ext);
        manifest.assets[asset] = {
          sha256: createHash('sha256').update(body).digest('hex'),
          size: body.length,
          uploadedAt: new Date().toISOString(),
        };
        uploaded++;
      }),
    ),
  );
  if (uploaded) await store.put(key, Buffer.from(JSON.stringify(manifest)), 'application/json');
  const failures = results.filter((result) => result.status === 'rejected');
  console.log(alias, { total: refs.length, uploaded, failed: failures.length });
  if (failures.length) throw new Error('Asset archive failed: ' + failures[0].reason.message);
}

async function main(argv) {
  const options = parseCliArgs(argv);
  const { dir } = options;
  const { fileMap } = parseConfig(dir);
  const targets = resolveSyncTargets(dir, fileMap, options);
  for (const alias of targets.rankKeys) {
    const filename = fileMap[alias].path;
    if (path.basename(filename, '.srk.json') !== alias) throw new Error('Alias mismatch');
    const srk = JSON.parse(fs.readFileSync(path.join(dir, filename), 'utf8'));
    if (!srk.contest.refLinks?.some((item) => /^https:\/\/board\.xcpcio\.com\//.test(item.link)))
      continue;
    if (options.dryRun) {
      for (const asset of references(srk)) console.log(alias, asset, sourceURL(srk.contest, asset));
    } else if (references(srk).length) await archive(alias, srk, storage());
  }
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });

module.exports = { archive, references, sourceURL, storage, download };
