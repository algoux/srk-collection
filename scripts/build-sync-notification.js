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
      links: ranks.filter((rank) => rank.change === change).map((rank) => rank.link),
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

function buildSyncNotification({ summary, commit, repositoryUrl, runUrl }) {
  if (
    !summary ||
    summary.synced !== true ||
    typeof summary.collectionUpdated !== 'boolean' ||
    !Array.isArray(summary.updatedRanks) ||
    (summary.updatedRanks.length === 0 && !summary.collectionUpdated) ||
    summary.updatedRanks.some(
      (rank) =>
        !rank ||
        typeof rank.uniqueKey !== 'string' ||
        !rank.uniqueKey.trim() ||
        typeof rank.name !== 'string' ||
        !rank.name.trim() ||
        (rank.change !== undefined && !['added', 'updated'].includes(rank.change)),
    )
  ) {
    throw new Error(
      'Expected a completed sync summary with updated ranklists or collection metadata.',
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

  const ranks = summary.updatedRanks.map((rank) => ({ ...rank, link: ranklistLink(rank) }));
  const heading = [
    '## Collection sync completed',
    '',
    `**Updated ranklists:** ${ranks.length}`,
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
    ...(ranks.length ? ranks.map((rank) => rank.link) : ['No ranklists changed.']),
    ...footer,
  ].join('\n');

  return { body: buildChannelBody(ranks), markdown };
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
