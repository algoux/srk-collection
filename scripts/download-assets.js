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

// Only the new spidercraft export opts into automatic archiving. Earlier SRKs
// may link to the same board while using manually uploaded, unrelated filenames.
function archiveSource(contest) {
  return contest.refLinks?.find((item) => item.title === 'XCPCIO')?.link;
}

// Inverse of spidercraft's xcpcio-assets.ts. Never fetch a user-supplied host.
function sourceURL(contest, asset) {
  const link = archiveSource(contest);
  if (!/^https:\/\/board\.xcpcio\.com\//.test(link)) throw new Error('Missing XCPCIO contest path');
  const base = new URL(link).pathname.replace(/\/$/, '');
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
      // Hosted runners can take longer than 30s even for small XCPCIO logos.
      const signal = AbortSignal.timeout(30000 * 2 ** attempt);
      const res = await fetch(url, { signal, redirect: 'error' });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error('HTTP ' + res.status);
      }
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
  const cos = new COS({ SecretId: COS_SECRET_ID, SecretKey: COS_SECRET_KEY, Timeout: 90000 });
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

async function validateImageAndUpload(store, key, body) {
  const image = sharp(body, { limitInputPixels: 32000000, failOn: 'warning' });
  const { format } = await image.metadata();
  const ext = path.extname(key).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg');
  if (format !== (ext === 'avif' ? 'heif' : ext)) throw new Error('Image format mismatch');
  // Force decoding to detect truncated files, then store the original bytes.
  await image.resize(1, 1).toBuffer();
  await store.put(key, body, 'image/' + ext);
}

async function archive(alias, srk, store, fetchImage = download) {
  if (!/^[\w-][\w.-]*$/.test(alias)) throw new Error('Invalid alias');
  const refs = references(srk);
  if (!refs.length) return;
  store ??= storage();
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
  const queue = new PQueue({ concurrency: 8 });
  const pending = refs.filter((asset) => {
    const saved = manifest.assets[asset];
    return !(saved?.size > 0 && /^[a-f0-9]{64}$/.test(saved.sha256));
  });
  let uploaded = 0;
  // Persist each batch before starting the next one. A cancelled CI job can
  // resume without fetching every image again or racing manifest writes.
  const batchSize = 40;
  for (let offset = 0; offset < pending.length; offset += batchSize) {
    const batch = pending.slice(offset, offset + batchSize);
    const results = await Promise.allSettled(
      batch.map((asset) =>
        queue.add(async () => {
          const body = await fetchImage(sourceURL(srk.contest, asset));
          await validateImageAndUpload(store, prefix + asset, body);
          manifest.assets[asset] = {
            sha256: createHash('sha256').update(body).digest('hex'),
            size: body.length,
            uploadedAt: new Date().toISOString(),
          };
        }),
      ),
    );
    const failures = results.flatMap((result, index) =>
      result.status === 'rejected' ? [batch[index] + ': ' + result.reason.message] : [],
    );
    if (batch.length > failures.length) {
      await store.put(key, Buffer.from(JSON.stringify(manifest)), 'application/json');
      uploaded += batch.length - failures.length;
    }
    console.log(alias, { pending: pending.length, uploaded, failed: failures.length });
    if (failures.length)
      throw new Error('Asset archive failed: ' + failures.slice(0, 5).join('\n'));
  }
  console.log(alias, { total: refs.length, uploaded, failed: 0 });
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
    if (archiveSource(srk.contest) === undefined) continue;
    if (options.dryRun) {
      for (const asset of references(srk)) console.log(alias, asset, sourceURL(srk.contest, asset));
    } else await archive(alias, srk);
  }
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });

module.exports = { archive, references, sourceURL, archiveSource };
