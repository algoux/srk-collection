const { randomUUID } = require('crypto');
const { appendFileSync } = require('fs');

const MAX_RANKLISTS = 10;
const MAX_CHANNEL_BODY_BYTES = 2048;

function escapeMarkdownLabel(value) {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]]/g, '\\$&');
}

function ranklistLink({ uniqueKey, name }) {
  const key = encodeURIComponent(uniqueKey).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `- [${escapeMarkdownLabel(name)}](https://rank.ac/${key})`;
}

function channelBodyBytes(body) {
  return Buffer.byteLength(JSON.stringify(body), 'utf8') - 2; // Exclude the enclosing quotes.
}

function buildChannelBody(ranks) {
  const sections = [
    { heading: '新增榜单', change: 'added' },
    { heading: '更新榜单', change: 'updated' },
  ]
    .map(({ heading, change }) => ({
      heading,
      links: ranks.filter((rank) => rank.change === change).map(ranklistLink),
      shown: [],
    }))
    .filter(({ links }) => links.length > 0);

  const render = () =>
    sections
      .map(({ heading, links, shown }) => {
        const omitted = links.length - shown.length;
        const lines = [`### ${heading}`, '', ...shown];
        if (omitted) lines.push(`- … 另有 ${omitted} 个榜单`);
        return lines.join('\n');
      })
      .join('\n\n');

  let body = render();
  let linkCount = 0;
  const longestSection = Math.max(0, ...sections.map(({ links }) => links.length));
  // Give both sections a chance to show links within the shared body budget.
  for (let index = 0; index < longestSection && linkCount < MAX_RANKLISTS; index++) {
    for (const { links, shown } of sections) {
      if (index >= links.length || linkCount === MAX_RANKLISTS) continue;
      shown.push(links[index]);
      const candidate = render();
      if (channelBodyBytes(candidate) > MAX_CHANNEL_BODY_BYTES) {
        shown.pop();
        continue;
      }
      body = candidate;
      linkCount++;
    }
  }
  return body;
}

function isRanklistArray(ranks) {
  return (
    Array.isArray(ranks) &&
    ranks.every(
      (rank) =>
        rank &&
        typeof rank.uniqueKey === 'string' &&
        rank.uniqueKey.trim() &&
        typeof rank.name === 'string' &&
        rank.name.trim() &&
        (rank.change === undefined || ['added', 'updated'].includes(rank.change)),
    )
  );
}

function buildSyncNotification({ summary, commit, repositoryUrl, runUrl }) {
  const changedRanks = summary?.changedRanks ?? summary?.updatedRanks;
  if (
    !summary ||
    typeof summary.collectionUpdated !== 'boolean' ||
    !isRanklistArray(summary.updatedRanks) ||
    !isRanklistArray(changedRanks) ||
    summary.synced !== (summary.collectionUpdated || summary.updatedRanks.length > 0) ||
    (!summary.synced && changedRanks.length === 0)
  ) {
    throw new Error(
      'Expected a completed sync summary with ranklist changes, writes, or collection metadata.',
    );
  }
  if (!/^[0-9a-f]{40}$/i.test(commit || '')) {
    throw new Error('Expected the synchronized commit SHA.');
  }
  for (const url of [repositoryUrl, runUrl]) {
    if (typeof url !== 'string' || !/^https:\/\//.test(url) || /[\s<>()[\]]/.test(url)) {
      throw new Error('Expected HTTPS repository and workflow URLs.');
    }
  }

  const { updatedRanks } = summary;
  const writtenKeys = new Set(updatedRanks.map((rank) => rank.uniqueKey));
  const upToDateRanks = changedRanks.filter((rank) => !writtenKeys.has(rank.uniqueKey));
  const heading = [
    '## Collection sync completed',
    '',
    `**Ranklists written to RankLand:** ${updatedRanks.length}`,
    ...(summary.collectionUpdated ? ['Collection metadata updated.'] : []),
    '',
  ];
  const footer = [
    '',
    `Commit: [${commit.slice(0, 7)}](${repositoryUrl.replace(/\/$/, '')}/commit/${commit})`,
    `[View full sync summary](${runUrl}#summary)`,
  ];
  const markdown = [
    ...heading,
    ...(updatedRanks.length ? updatedRanks.map(ranklistLink) : ['No ranklists were written.']),
    ...(upToDateRanks.length
      ? ['', '### Already up to date in RankLand', '', ...upToDateRanks.map(ranklistLink)]
      : []),
    ...footer,
  ].join('\n');

  return { body: buildChannelBody(changedRanks), markdown };
}

function main() {
  const { body, markdown } = buildSyncNotification({
    summary: JSON.parse(process.env.SYNC_SUMMARY),
    commit: process.env.SYNC_COMMIT,
    repositoryUrl: process.env.REPOSITORY_URL,
    runUrl: process.env.WORKFLOW_RUN_URL,
  });
  if (!process.env.GITHUB_OUTPUT || !process.env.GITHUB_STEP_SUMMARY) {
    throw new Error('GITHUB_OUTPUT and GITHUB_STEP_SUMMARY are required.');
  }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  if (!body) return;
  const delimiter = `meowpush_${randomUUID()}`;
  appendFileSync(process.env.GITHUB_OUTPUT, `body<<${delimiter}\n${body}\n${delimiter}\n`);
}

if (require.main === module) {
  main();
}

module.exports = { buildSyncNotification };
