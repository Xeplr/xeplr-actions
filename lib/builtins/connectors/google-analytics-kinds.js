// GOOGLE ANALYTICS' KINDS OF DATA — what a Google Analytics sync offers to
// tick, each one table, by day. GA4 Data API names
// (https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema);
// each report keeps to Google's limits (10 metrics, 9 dimensions).
//
// Every table has `date`, so each run re-reads the last few days and
// replaces them (Google keeps processing a day for a day or two after it).
// A property that sends no ecommerce (or a metric it does not have) shows
// zeros, not an error.

var TRAFFIC = ['sessions', 'totalUsers', 'newUsers', 'activeUsers', 'engagedSessions', 'engagementRate',
  'averageSessionDuration', 'screenPageViews', 'eventCount', 'keyEvents'];
var ACQUISITION = ['sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'engagementRate', 'keyEvents',
  'transactions', 'totalRevenue'];

var KINDS = [
  { key: 'traffic', label: 'Traffic by day', group: 'Traffic', dimensions: ['date'], metrics: TRAFFIC,
    description: 'Sessions, users, new users, engaged sessions, engagement rate, session length, views, events, key events.' },
  { key: 'channels', label: 'By channel', group: 'Acquisition', dimensions: ['date', 'sessionDefaultChannelGroup'], metrics: ACQUISITION,
    description: 'Organic search, paid social, direct, email… with sessions, users, key events, purchases and revenue.' },
  { key: 'sources', label: 'By source and medium', group: 'Acquisition', dimensions: ['date', 'sessionSource', 'sessionMedium'], metrics: ACQUISITION,
    description: 'google / cpc, facebook / paid, (direct) / (none)…' },
  { key: 'campaigns', label: 'By campaign', group: 'Acquisition', dimensions: ['date', 'sessionCampaignName', 'sessionSource', 'sessionMedium'], metrics: ACQUISITION,
    description: 'The UTM campaigns that brought sessions, and what they bought.' },
  { key: 'landing_pages', label: 'Landing pages', group: 'Pages', dimensions: ['date', 'landingPage'],
    metrics: ['sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'engagementRate', 'bounceRate', 'keyEvents', 'transactions', 'totalRevenue'],
    description: 'The page each session started on.' },
  { key: 'pages', label: 'Pages', group: 'Pages', dimensions: ['date', 'pagePath', 'pageTitle'],
    metrics: ['screenPageViews', 'totalUsers', 'userEngagementDuration', 'eventCount'],
    description: 'Views, users and time spent per page.' },
  { key: 'devices', label: 'Devices', group: 'Audience', dimensions: ['date', 'deviceCategory', 'operatingSystem', 'browser'],
    metrics: ['sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'keyEvents', 'transactions', 'totalRevenue'],
    description: 'Mobile, desktop, tablet, by operating system and browser.' },
  { key: 'geo', label: 'Countries and cities', group: 'Audience', dimensions: ['date', 'country', 'region', 'city'],
    metrics: ['sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'keyEvents', 'transactions', 'totalRevenue'],
    description: 'Where visitors are.' },
  { key: 'events', label: 'Events', group: 'Engagement', dimensions: ['date', 'eventName'],
    metrics: ['eventCount', 'totalUsers', 'eventValue', 'keyEvents'],
    description: 'Every event (page_view, add_to_cart, purchase…), its count and users.' },
  { key: 'ecommerce', label: 'Ecommerce by day', group: 'Ecommerce', dimensions: ['date'],
    metrics: ['transactions', 'ecommercePurchases', 'purchaseRevenue', 'totalRevenue', 'averagePurchaseRevenue', 'addToCarts',
      'checkouts', 'firstTimePurchasers', 'totalPurchasers', 'purchaserRate'],
    description: 'Purchases, revenue, average order, add-to-carts, checkouts and buyers, as Google Analytics saw them.' },
  { key: 'items', label: 'Products', group: 'Ecommerce', dimensions: ['date', 'itemId', 'itemName'],
    metrics: ['itemsViewed', 'itemsAddedToCart', 'itemsPurchased', 'itemRevenue'],
    description: 'Each product viewed, added to cart and bought, and its revenue.' }
];

/** Every kind, in the order a screen shows them: { key, label, group, table, settings, dateColumn, description }. */
function syncKinds() {
  return KINDS.map(function(k) {
    return { key: k.key, label: k.label, group: k.group, table: 'ga_' + k.key,
      settings: { dimensions: k.dimensions.slice(), metrics: k.metrics.slice() }, dateColumn: 'date', description: k.description };
  });
}

module.exports = { syncKinds: syncKinds };
