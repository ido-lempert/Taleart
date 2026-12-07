// Writes the estimated profile facts (apps/docs/src/content/profile-facts) from Amazon's public Price List files.
// No AWS account, credentials or SDK: the files are plain downloads from pricing.us-east-1.amazonaws.com.
//
//   node apps/docs/scripts/estimate-facts.mjs --date <YYYY-MM-DD> [--cache <folder>] [--out <folder>]
//
// --date is the day the prices were read AND the day you read the AWS Free Tier FAQ the lines link (read it first;
// the script does not). --cache keeps the downloaded files (default: a folder under the system's temporary folder;
// the EC2 file is some 300 MB). A file already there is used as it is, so delete the folder to read today's prices.
// A file whose figures did not change is left as it is. Then run `nx run docs:generate-docs-data`.
//
// The sizes below are the defaults of the AWS blueprint (taleart-aws-blueprint, modules/trial and modules/scale):
// change them here when they change there. Quantities are assumptions, written into each file.
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const REGION = 'us-east-1';
const HOURS = 730;
const BASE = 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws';
const FREE_TIER_URL = 'https://aws.amazon.com/free/faqs/';

const { values: args } = parseArgs({
  options: {
    date: { type: 'string' },
    cache: { type: 'string', default: join(tmpdir(), 'taleart-price-lists') },
    out: { type: 'string', default: resolve(import.meta.dirname, '../src/content/profile-facts') },
  },
});
if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date ?? '')) {
  console.error('Usage: node apps/docs/scripts/estimate-facts.mjs --date <YYYY-MM-DD> [--cache <folder>] [--out <folder>]');
  process.exit(2);
}
const DATE = args.date;

// ---------------------------------------------------------------------------------------------------------------
// The price lists

/** The cells of one CSV line of a price list: every cell quoted, a quote doubled. */
const cells = (line) => [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)|([^,"]*)(?:,|$)/g)].map((m) => (m[1] ?? m[2] ?? '').replaceAll('""', '"'));

/** The cached file of a price list, downloaded when it is not there. `global` is the offer's file without a region. */
async function priceList(service, global) {
  mkdirSync(args.cache, { recursive: true });
  const file = join(args.cache, `${service}${global ? '-global' : ''}.csv`);
  if (!existsSync(file)) {
    const url = `${BASE}/${service}/current/${global ? '' : `${REGION}/`}index.csv`;
    console.error(`Downloading ${url}`);
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`${url} answered ${answer.status}`);
    await pipeline(Readable.fromWeb(answer.body), createWriteStream(`${file}.part`));
    renameSync(`${file}.part`, file);
  }
  return file;
}

/**
 * The one On-Demand price of a usage type: `{ usd, reference }`. `filter` narrows by columns; `start` is the first
 * tier's lower bound. Fails when the list holds no price or two different ones.
 */
async function price(service, usageType, { operation, start = '0', filter = {}, global = false } = {}) {
  const meta = {};
  let head;
  const found = new Set();
  for await (const line of createInterface({ input: createReadStream(await priceList(service, global)), crlfDelay: Infinity })) {
    if (head && !line.includes(`"${usageType}"`)) continue;
    const row = cells(line);
    if (!head) {
      if (row.includes('usageType')) head = row;
      else meta[row[0]] = row[1];
      continue;
    }
    const value = Object.fromEntries(head.map((name, i) => [name, row[i] ?? '']));
    if (value['TermType'] !== 'OnDemand' || value['usageType'] !== usageType) continue;
    if (operation !== undefined && value['operation'] !== operation) continue;
    if (![start, ''].includes(value['StartingRange'] ?? '0')) continue;
    if (Object.entries(filter).some(([name, wanted]) => value[name] !== wanted)) continue;
    found.add(Number(value['PricePerUnit']));
  }
  if (found.size !== 1) throw new Error(`${service} ${usageType}: ${found.size} prices`);
  return {
    usd: [...found][0],
    reference: {
      kind: 'price-list-api',
      url: `${BASE}/${service}/${meta['Version']}/${global ? '' : `${REGION}/`}index.csv`,
      publicationDate: meta['Publication Date'].slice(0, 10),
    },
  };
}

const line = (name, unit, monthlyQuantity, source) => ({
  kind: 'estimate',
  line: name,
  unit,
  usdPerUnit: source.usd,
  monthlyQuantity,
  region: REGION,
  dateVerified: DATE,
  reference: source.reference,
  freeTier: { url: FREE_TIER_URL, date: DATE },
});

// ---------------------------------------------------------------------------------------------------------------
// Assumed traffic and capacity

const TRANSFER_GB = 100;
const KB_PER_VIEW = 250;
const VIEWS = (TRANSFER_GB * 1_000_000) / KB_PER_VIEW;
const REQUESTS_PER_VIEW = 5;
const VIEWS_PER_VIEWER = 20;
const PEAK = 10;
const RPS = 50;
const PRICED_VIEWERS = VIEWS / VIEWS_PER_VIEWER;
const CAPACITY_VIEWERS = Math.floor((RPS * HOURS * 3600) / PEAK / REQUESTS_PER_VIEW / VIEWS_PER_VIEWER);
const CAPACITY_GB = Math.floor((CAPACITY_VIEWERS * VIEWS_PER_VIEWER * KB_PER_VIEW) / 1_000_000);
const S3_GB = 10;
const S3_PUT = 10_000;
const S3_GET = VIEWS * 3;
const EDGE_REQUESTS = VIEWS * REQUESTS_PER_VIEW;
const LOG_GB = 1;

// The scale module's defaults.
const API = { tasks: 2, maxTasks: 4, vcpu: 1, gib: 2 };
const DASHBOARD = { tasks: 1, vcpu: 0.25, gib: 0.5 };
const JOBS = { tasks: 1, vcpu: 0.25, gib: 0.5 };
const MIGRATE = { vcpu: 0.5, gib: 1, hours: 1 };
const DATABASE_GB = 20;
const LOAD_BALANCER_ZONES = 2;
const AUTOSCALING_ALARMS = 2;
const PUBLIC_ADDRESSES = API.tasks + DASHBOARD.tasks + JOBS.tasks + LOAD_BALANCER_ZONES;

// ---------------------------------------------------------------------------------------------------------------

const s3Storage = await price('AmazonS3', 'TimedStorage-ByteHrs');
const s3Put = await price('AmazonS3', 'Requests-Tier1', { filter: { PriceDescription: '$0.005 per 1,000 PUT, COPY, POST, or LIST requests' } });
const s3Get = await price('AmazonS3', 'Requests-Tier2', { filter: { PriceDescription: '$0.004 per 10,000 GET and all other requests' } });
const dataOut = await price('AWSDataTransfer', 'DataTransfer-Out-Bytes');
const edgeOut = await price('AmazonCloudFront', 'US-DataTransfer-Out-Bytes', { global: true });
const edgeToOrigin = await price('AmazonCloudFront', 'US-DataTransfer-Out-OBytes', { global: true });
const edgeRequests = await price('AmazonCloudFront', 'US-Requests-Tier2-HTTPS', { global: true });
const publicIpv4 = await price('AmazonVPC', 'USE1-PublicIPv4:InUseAddress');
const natHour = await price('AmazonEC2', 'NatGateway-Hours', { operation: 'NatGateway' });
const natGb = await price('AmazonEC2', 'NatGateway-Bytes', { operation: 'NatGateway' });
const t3Credit = await price('AmazonEC2', 'CPUCredits:t3', { operation: 'T3CPUCredits' });
const armVcpu = await price('AmazonECS', 'USE1-Fargate-ARM-vCPU-Hours:perCPU');
const armGib = await price('AmazonECS', 'USE1-Fargate-ARM-GB-Hours');
// A CloudFront web ACL is made in us-east-1 and billed at that region's WAF rates.
const webAcl = await price('awswaf', 'USE1-WebACLV2');
const wafRule = await price('awswaf', 'USE1-RuleV2');
const wafRequests = await price('awswaf', 'USE1-RequestV2-Tier0');
const logIngest = await price('AmazonCloudWatch', 'USE1-DataProcessing-Bytes', { operation: 'PutLogEvents' });
const logStorage = await price('AmazonCloudWatch', 'USE1-TimedStorage-ByteHrs');
const alarm = await price('AmazonCloudWatch', 'CW:AlarmMonitorUsage');

const usd = (value, digits = 2) => `$${value.toFixed(digits)}`;
const count = (value) => value.toLocaleString('en-US');

const traffic = (perGb, extra) =>
  `Traffic priced: ${TRANSFER_GB} GB of data out a month. At an assumed ${KB_PER_VIEW} KB per page view that is ${count(VIEWS)} page views, ` +
  `or ${count(PRICED_VIEWERS)} monthly active viewers at ${VIEWS_PER_VIEWER} page views each. Each further ${TRANSFER_GB} GB costs about ${usd(perGb * 100)}${extra}.`;
const common = [
  `Region ${REGION} (N. Virginia), On-Demand prices, ${HOURS} hours in a month, no discount, no tax, no support plan.`,
  'No free allowance and no Free Tier credit is subtracted: these are the list prices.',
];
const media = `Media in S3 Standard: ${S3_GB} GB stored, ${count(S3_PUT)} write or list requests and ${count(S3_GET)} read requests a month (3 media files per page view).`;

const capacity = (region, basis) => [
  {
    kind: 'estimate',
    requestsPerSecondAtP95: RPS,
    region,
    dateVerified: DATE,
    basis,
    viewers: { requestsPerPageView: REQUESTS_PER_VIEW, pageViewsPerViewerPerMonth: VIEWS_PER_VIEWER, peakToAverageFactor: PEAK, monthlyActiveViewers: CAPACITY_VIEWERS },
  },
];
const capacityCommon = [
  `Capacity is not a benchmark. It is the design target NFR-006 (95th percentile delivery response within 300 ms at ${RPS} requests a second on 2 vCPU and 4 GB), taken as met.`,
  `Viewer inputs: ${REQUESTS_PER_VIEW} requests per page view (one zone answer, three media files, one analytics send, all counted against the same rate although the target covers delivery requests only), ${VIEWS_PER_VIEWER} page views per viewer per month, a peak ${PEAK} times the average. Change an input and the viewer figure changes with it.`,
];

const trial = {
  schemaVersion: '1.1.0',
  profile: 'trial',
  region: REGION,
  dateVerified: DATE,
  capacityNotAssumed: 'The instance has 2 GiB of memory and also runs the database, below the 2 vCPU, 4 GB host of the design target, so no capacity is assumed for it.',
  assumptions: [
    ...common,
    'Instance t3.small (2 vCPU, 2 GiB, x86_64). The blueprint picks, from the types your account reports as free-plan eligible, the one with the least memory, then vCPUs, then name, with at least 2 vCPU and 2 GiB. With the list in the Amazon EC2 Free Tier guide (read 2026-12-07) that is t3.small; your account may report another list.',
    'One encrypted gp3 volume of 20 GB (the module default) at the included baseline performance, and one Elastic IP address held all month.',
    `Average CPU stays within the T3 baseline. T3 instances run in unlimited mode by default, which bills CPU above the baseline at ${usd(t3Credit.usd)} per vCPU-hour; that is not included.`,
    media,
    traffic(dataOut.usd, ''),
    'Not included: your own domain, backups and snapshots (the trial has none), CloudWatch beyond the instance defaults.',
  ],
  prices: [
    line('EC2 t3.small, Linux', 'hour', HOURS, await price('AmazonEC2', 'BoxUsage:t3.small', { operation: 'RunInstances' })),
    line('EBS gp3 volume', 'GB-month', 20, await price('AmazonEC2', 'EBS:VolumeUsage.gp3')),
    line('Public IPv4 address', 'hour', HOURS, publicIpv4),
    line('S3 Standard storage', 'GB-month', S3_GB, s3Storage),
    line('S3 write and list requests', 'request', S3_PUT, s3Put),
    line('S3 read requests', 'request', S3_GET, s3Get),
    line('Data transfer out to the internet', 'GB', TRANSFER_GB, dataOut),
  ],
  capacity: [],
};

const fargate = [
  [`API tasks (${API.tasks} x ${API.vcpu} vCPU, ${API.gib} GB)`, API.tasks * API.vcpu, API.tasks * API.gib, HOURS],
  [`dashboard task (${DASHBOARD.tasks} x ${DASHBOARD.vcpu} vCPU, ${DASHBOARD.gib} GB)`, DASHBOARD.tasks * DASHBOARD.vcpu, DASHBOARD.tasks * DASHBOARD.gib, HOURS],
  [`jobs task (${JOBS.tasks} x ${JOBS.vcpu} vCPU, ${JOBS.gib} GB)`, JOBS.tasks * JOBS.vcpu, JOBS.tasks * JOBS.gib, HOURS],
  [`migrate task (${MIGRATE.vcpu} vCPU, ${MIGRATE.gib} GB, ${MIGRATE.hours} hour)`, MIGRATE.vcpu, MIGRATE.gib, MIGRATE.hours],
].flatMap(([name, vcpu, gib, hours]) => [
  line(`Fargate ARM64 ${name}: vCPU`, 'vCPU-hour', vcpu * hours, armVcpu),
  line(`Fargate ARM64 ${name}: memory`, 'GB-hour', gib * hours, armGib),
]);

const extraTask = HOURS * (API.vcpu * armVcpu.usd + API.gib * armGib.usd + publicIpv4.usd);

const scale = {
  schemaVersion: '1.1.0',
  profile: 'scale',
  region: REGION,
  dateVerified: DATE,
  assumptions: [
    ...common,
    'The sizes are the defaults of the scale module of the AWS blueprint. The module is built and checked offline; it has not been applied or verified in a real AWS account, so no line here was seen on a bill. The sizes are starting points, not measured.',
    `ARM64 (Graviton) Linux Fargate tasks with the default ephemeral storage: ${API.tasks} API tasks of ${API.vcpu} vCPU and ${API.gib} GB, one dashboard task and one jobs task of ${JOBS.vcpu} vCPU and ${JOBS.gib} GB running all month, and the one-off migrate task of ${MIGRATE.vcpu} vCPU and ${MIGRATE.gib} GB for ${MIGRATE.hours} hour a month in total.`,
    `The API stays at its minimum of ${API.tasks} tasks. CPU autoscaling may run up to ${API.maxTasks}: each extra task running all month adds about ${usd(extraTask)} with its public address.`,
    `RDS PostgreSQL db.t4g.small (2 vCPU, 2 GiB), Multi-AZ with one standby, ${DATABASE_GB} GB of gp3 storage.`,
    'One Application Load Balancer across two Availability Zones, using 1 capacity unit (LCU) on average.',
    `No NAT gateway: the tasks sit in public subnets, each with a public IPv4 address (${PUBLIC_ADDRESSES - LOAD_BALANCER_ZONES}), and the load balancer holds ${LOAD_BALANCER_ZONES} more, so ${PUBLIC_ADDRESSES} addresses. A NAT gateway instead would add ${usd(natHour.usd, 3)} an hour plus ${usd(natGb.usd, 3)} per GB processed (the module creates none).`,
    media,
    'The S3 requests of the load balancer readiness checks (each check asks about one key) are not counted; they are well under a dollar a month.',
    `CloudFront in front for viewers in the United States, ${count(EDGE_REQUESTS)} HTTPS requests a month, priced at its United States rates; no saving from its cache is taken off the S3 or load balancer lines.`,
    `AWS WAF on CloudFront, on by default in the module: one web ACL with one rate-based rule, inspecting the same ${count(EDGE_REQUESTS)} requests.`,
    `CloudWatch Logs: ${LOG_GB} GB of container logs ingested a month and ${LOG_GB} GB-month stored (the module keeps them 30 days), priced without compression. ${AUTOSCALING_ALARMS} standard alarms, the pair CPU target tracking creates.`,
    traffic(edgeOut.usd, ', plus requests'),
    `Billed by AWS and not included: RDS backup storage beyond what comes with the database, storage the database grows into (autoscaling up to 100 GB), database CPU credits above the burstable baseline, a final snapshot if you keep one; extra tasks during autoscaling and deployments; the one-off database restore task used when moving data in; data CloudFront sends to the load balancer, such as uploads (${usd(edgeToOrigin.usd, 3)} per GB); traffic between Availability Zones; the AWS KMS requests that decrypt the SSM parameters when a task starts; CloudWatch custom metrics, Container Insights or WAF logs if you turn them on (the module does not); CloudFront invalidations; Route 53 and your domain (the module creates no DNS records).`,
    'No line of their own: the VPC, internet gateway, subnets, security groups and S3 gateway endpoint; the ECS cluster; IAM roles; the standard SSM Parameter Store parameters; public ACM certificates you attach; the CloudFront cache and origin request policies. Container images come from Docker Hub, so no AWS registry is billed.',
    ...capacityCommon,
    'The two API tasks together have the 2 vCPU and 4 GB of the target, and the database is separate. The target names no processor and nothing was measured on ARM64. Nothing is assumed about capacity with one task down or with more tasks.',
  ],
  prices: [
    ...fargate,
    line('RDS PostgreSQL db.t4g.small, Multi-AZ', 'hour', HOURS, await price('AmazonRDS', 'Multi-AZUsage:db.t4g.small', { operation: 'CreateDBInstance:0014' })),
    line('RDS gp3 storage, Multi-AZ', 'GB-month', DATABASE_GB, await price('AmazonRDS', 'RDS:Multi-AZ-GP3-Storage', { operation: 'CreateDBInstance:0014' })),
    line('Application Load Balancer', 'hour', HOURS, await price('AWSELB', 'LoadBalancerUsage', { operation: 'LoadBalancing:Application' })),
    line('Application Load Balancer capacity units', 'LCU-hour', HOURS, await price('AWSELB', 'LCUUsage', { operation: 'LoadBalancing:Application' })),
    line('Public IPv4 addresses', 'address-hour', PUBLIC_ADDRESSES * HOURS, publicIpv4),
    line('S3 Standard storage', 'GB-month', S3_GB, s3Storage),
    line('S3 write and list requests', 'request', S3_PUT, s3Put),
    line('S3 read requests', 'request', S3_GET, s3Get),
    line('CloudFront data transfer out (United States)', 'GB', TRANSFER_GB, edgeOut),
    line('CloudFront HTTPS requests (United States)', 'request', EDGE_REQUESTS, edgeRequests),
    line('AWS WAF web ACL', 'web ACL-month', 1, webAcl),
    line('AWS WAF rate-based rule', 'rule-month', 1, wafRule),
    line('AWS WAF requests inspected', 'request', EDGE_REQUESTS, wafRequests),
    line('CloudWatch Logs ingestion', 'GB', LOG_GB, logIngest),
    line('CloudWatch Logs storage', 'GB-month', LOG_GB, logStorage),
    line('CloudWatch alarms of the API autoscaling', 'alarm-month', AUTOSCALING_ALARMS, alarm),
  ],
  capacity: capacity(REGION, 'Design target NFR-006 on the same total API compute (2 vCPU, 4 GB), with a separate database. Not measured.'),
};

const onPrem = {
  schemaVersion: '1.1.0',
  profile: 'on-prem',
  region: 'on-premises',
  dateVerified: DATE,
  assumptions: [
    'One host of 2 vCPU and 4 GB running the Compose install (proxy, API, dashboard and PostgreSQL) on a local disk.',
    'No AWS price: you pay for your own host, disk, network and the time to run it, none of which is estimated here.',
    ...capacityCommon,
    `At the assumed capacity and ${KB_PER_VIEW} KB per page view the host sends about ${count(CAPACITY_GB)} GB a month; check your network allows it.`,
  ],
  prices: [],
  capacity: capacity('on-premises', 'Design target NFR-006 on the host it names (2 vCPU, 4 GB). Not measured.'),
};

for (const facts of [trial, scale, onPrem]) {
  const file = join(args.out, `${facts.profile}.json`);
  const same = existsSync(file) && isDeepStrictEqual(JSON.parse(readFileSync(file, 'utf8')), facts);
  if (!same) writeFileSync(file, `${JSON.stringify(facts, null, 2)}\n`);
  // Rounded to cents line by line, as the profile comparison page sums them.
  const rows = facts.prices.map((p) => ({ ...p, cents: Math.round(p.usdPerUnit * p.monthlyQuantity * 100) }));
  console.log(`== ${facts.profile} (${same ? 'unchanged' : 'written'})`);
  for (const p of rows) console.log(`${p.line} | ${p.usdPerUnit} x ${p.monthlyQuantity} ${p.unit} = ${usd(p.cents / 100)} | ${p.reference.publicationDate} ${p.reference.url}`);
  console.log(`total ${usd(rows.reduce((sum, p) => sum + p.cents, 0) / 100)}`);
}
