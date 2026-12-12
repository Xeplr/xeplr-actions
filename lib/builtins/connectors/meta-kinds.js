// META'S KINDS OF DATA — what a Meta Ads sync offers to tick, each one table.
//
// Ad results come at the ad and by day, so every table can be rolled up to
// ad set, campaign or account in a report. The splits are Meta's breakdowns,
// one table each (Meta refuses most of them together). Actions are a row per
// ad, day and action; the structure tables are the account's campaigns, ad
// sets and ads as they are now, read whole each run (no date column).
//
// The ad accounts are not part of a kind: the sync passes the ticked ones to
// every kind (`adAccountIds`).

var MEASURES = ['spend', 'impressions', 'reach', 'frequency', 'clicks', 'unique_clicks', 'inline_link_clicks',
  'ctr', 'cpc', 'cpm', 'cpp', 'purchase_roas'];

function results(breakdowns) {
  var s = { rows: 'results', level: 'ad', timeIncrement: '1', fields: MEASURES.slice() };
  if (breakdowns) s.breakdowns = breakdowns.slice();
  return s;
}

var KINDS = [
  { key: 'daily', label: 'Ad results by day', group: 'Ad results', settings: results(), dateColumn: 'date_start',
    description: 'A row per ad per day: spend, impressions, reach, frequency, clicks, link clicks, CTR, CPC, CPM, purchase ROAS.' },
  { key: 'age_gender', label: 'By age and gender', group: 'Ad results', settings: results(['age', 'gender']), dateColumn: 'date_start',
    description: 'The same measures, split by age band and gender.' },
  { key: 'country', label: 'By country', group: 'Ad results', settings: results(['country']), dateColumn: 'date_start',
    description: 'The same measures, split by country.' },
  { key: 'placement', label: 'By platform and placement', group: 'Ad results', settings: results(['publisher_platform', 'platform_position']), dateColumn: 'date_start',
    description: 'Facebook, Instagram, Messenger, Audience Network, and where on each (feed, stories, reels…).' },
  { key: 'device', label: 'By device', group: 'Ad results', settings: results(['impression_device']), dateColumn: 'date_start',
    description: 'The same measures, split by the device the ad was seen on.' },
  { key: 'actions', label: 'Actions', group: 'Actions', settings: { rows: 'actions', level: 'ad', timeIncrement: '1' }, dateColumn: 'date_start',
    description: 'A row per ad, day and action (link click, add to cart, purchase…) with its count and value.' },
  { key: 'campaigns', label: 'Campaigns', group: 'Campaigns, ad sets and ads', settings: { rows: 'campaigns' }, dateColumn: null,
    description: 'Names, status, objective, budgets and dates; replaced whole each run.' },
  { key: 'adsets', label: 'Ad sets', group: 'Campaigns, ad sets and ads', settings: { rows: 'adsets' }, dateColumn: null,
    description: 'Names, status, optimisation goal, budgets and dates; replaced whole each run.' },
  { key: 'ads', label: 'Ads', group: 'Campaigns, ad sets and ads', settings: { rows: 'ads' }, dateColumn: null,
    description: 'Names, status and dates; replaced whole each run.' }
];

var TABLES = { daily: 'meta_ads_daily', age_gender: 'meta_ads_age_gender', country: 'meta_ads_country', placement: 'meta_ads_placement',
  device: 'meta_ads_device', actions: 'meta_ads_actions', campaigns: 'meta_campaigns', adsets: 'meta_adsets', ads: 'meta_ads' };

/** Every kind, in the order a screen shows them: { key, label, group, table, settings, dateColumn, description }. */
function syncKinds() {
  return KINDS.map(function(k) {
    return { key: k.key, label: k.label, group: k.group, table: TABLES[k.key], settings: JSON.parse(JSON.stringify(k.settings)),
      dateColumn: k.dateColumn, description: k.description };
  });
}

module.exports = { syncKinds: syncKinds };
