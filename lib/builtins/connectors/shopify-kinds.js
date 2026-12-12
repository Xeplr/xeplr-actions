// SHOPIFY'S KINDS OF DATA — what a Shopify sync offers to tick: one ShopifyQL
// dataset each, by day, with every measure the dataset has.
//
// From Shopify's ShopifyQL schema reference (API 2026-10,
// https://shopify.dev/docs/api/shopifyql/latest/schemas/<group>/<dataset>),
// then checked against a real store: a measure Shopify refused there is not
// listed. Left out on purpose: deprecated measures, list-valued ones
// (web_performance's *_distribution), and dates given as measures
// (inventory's first/last day in inventory), which mean nothing as a store's
// daily total, and chargebacks' rolling 90-day rates (Shopify refuses them
// beside the daily measures: "Rolling chargeback queries do not support…").
//
// A kind is read as `FROM <dataset> SHOW <measures> TIMESERIES day`, so each
// table is one row per day for the whole store. Its tab can add groupings
// (product, channel, country…) like any Shopify move.

var GROUPS = [
  { name: 'Sales', kinds: [
    { key: 'sales', label: 'Sales', measures: [
      'acceptable_fraud_risk_rate', 'additional_fees', 'amount_spent_per_customer', 'average_order_value', 'bundles_ordered',
      'cost_of_goods_sold', 'customers', 'discount_reversals', 'discounts', 'duties', 'gift_card_discounts', 'gift_card_gross_sales',
      'gift_card_net_sales', 'gift_card_taxes', 'gross_margin', 'gross_profit', 'gross_sales', 'gross_sales_reversals',
      'gross_shipping_charges', 'high_fraud_risk_rate', 'line_item_discounts', 'net_items_sold', 'net_sales', 'net_sales_reversals',
      'net_sales_with_cost_recorded', 'net_sales_without_cost_recorded', 'net_write_offs', 'new_customers',
      'number_of_orders_per_customer', 'order_level_discounts', 'order_sale_agreements', 'orders', 'orders_first_time',
      'orders_returning', 'quantity_ordered', 'quantity_ordered_per_order', 'rate_of_staff_assisted_sales', 'return_fees',
      'returning_customer_rate', 'returning_customers', 'reversed_quantity', 'reversed_quantity_rate', 'sales_reversals',
      'shipping_charge_discounts', 'shipping_charge_taxes', 'shipping_charges', 'shipping_reversals', 'tax_reversals', 'taxes',
      'taxes_excluding_gift_cards', 'tips', 'total_sales', 'total_sales_first_time', 'total_sales_returning',
      'total_sales_reversals', 'total_shipping_charges', 'write_off_reversals', 'write_offs'] },
    { key: 'returns', label: 'Returns', measures: ['returned_quantity'] },
    { key: 'discounts', label: 'Discounts', measures: [
      'additional_product_and_order_discounts', 'additional_shipping_discounts', 'applied_discounts', 'discounted_orders',
      'product_and_order_discounts', 'product_and_order_discounts_from_apps', 'shipping_discounts', 'shipping_discounts_from_apps'] },
    { key: 'sales_taxes', label: 'Sales taxes', measures: ['managed_markets_taxes', 'sales_taxes'] },
    { key: 'profitability', label: 'Profitability', measures: [
      'average_cost_of_goods_sold', 'average_customer_duties_and_import_taxes', 'average_customer_price_adjustments',
      'average_customer_shipping_charges', 'average_duty_and_import_tax_adjustment_costs', 'average_profit_at_delivery_before_returns',
      'average_revenue_before_returns', 'average_sale_after_discounts', 'average_sales_taxes', 'average_shipping_label_adjustment_costs',
      'average_store_costs_before_returns', 'average_store_duties_and_import_taxes', 'average_store_shipping_costs'] },
    { key: 'subscriptions', label: 'Subscriptions', measures: ['active_subscriptions', 'subscriptions_added', 'subscriptions_canceled'] },
    { key: 'gift_cards', label: 'Gift cards', measures: [
      'adjusted_gift_card_value', 'disabled_gift_card_value', 'ending_gift_card_balance', 'gift_card_balance_net_change',
      'gift_cards_adjusted', 'gift_cards_disabled', 'gift_cards_issued', 'issued_gift_card_balance', 'sold_gift_card_balance',
      'starting_gift_card_balance'] }
  ] },
  { name: 'Visitors and search', kinds: [
    { key: 'sessions', label: 'Sessions', measures: [
      'added_to_cart_rate', 'average_session_duration', 'bounce_rate', 'bounces', 'checkout_conversion_rate', 'collections_viewed',
      'completed_checkout_rate', 'conversion_rate', 'num_orders', 'online_store_visitors', 'pageviews', 'pageviews_per_session',
      'products_added_to_cart', 'products_in_started_checkouts', 'products_purchased', 'products_removed_from_cart', 'products_viewed',
      'reached_checkout_rate', 'searches_submitted', 'sessions', 'sessions_that_completed_checkout',
      'sessions_that_reached_and_completed_checkout', 'sessions_that_reached_checkout', 'sessions_with_cart_additions',
      'time_to_first_cart', 'time_to_first_checkout', 'time_to_first_purchase'] },
    { key: 'searches', label: 'Searches', measures: ['searches'] },
    { key: 'search_queries', label: 'Search queries', measures: ['search_queries', 'search_queries_with_clicks'] },
    { key: 'search_conversions', label: 'Search conversions', measures: [
      'search_added_to_cart_rate', 'search_click_rate', 'search_conversion_rate', 'search_sessions_that_completed_checkout',
      'search_sessions_with_cart_additions', 'search_sessions_with_clicks', 'sessions_with_searches'] },
    { key: 'global_searches', label: 'Global searches', measures: ['global_search_requests'] },
    { key: 'product_recommendation_conversions', label: 'Product recommendation conversions', measures: [
      'product_recommendation_added_to_cart_rate', 'product_recommendation_click_rate', 'product_recommendation_conversion_rate',
      'product_recommendation_sessions_that_completed_checkout', 'product_recommendation_sessions_with_cart_additions',
      'product_recommendation_sessions_with_clicks', 'sessions_with_product_recommendations'] },
    { key: 'shop_product_impressions', label: 'Product impressions', measures: ['shop_product_impressions'] },
    { key: 'web_performance', label: 'Web performance', measures: [
      'page_loads', 'cls_good_view_count', 'cls_okay_view_count', 'cls_poor_view_count', 'fcp_good_view_count', 'fcp_okay_view_count',
      'fcp_poor_view_count', 'inp_good_view_count', 'inp_okay_view_count', 'inp_poor_view_count', 'lcp_good_view_count',
      'lcp_okay_view_count', 'lcp_poor_view_count', 'ttfb_good_view_count', 'ttfb_okay_view_count', 'ttfb_poor_view_count',
      'p50_cls', 'p75_cls', 'p90_cls', 'p99_cls', 'fcp_p50_ms', 'fcp_p75_ms', 'fcp_p90_ms', 'fcp_p99_ms', 'inp_p50_ms', 'inp_p75_ms',
      'inp_p90_ms', 'inp_p99_ms', 'lcp_p50_ms', 'lcp_p75_ms', 'lcp_p90_ms', 'lcp_p99_ms', 'ttfb_p50_ms', 'ttfb_p75_ms', 'ttfb_p90_ms',
      'ttfb_p99_ms'] }
  ] },
  { name: 'Marketing', kinds: [
    { key: 'campaign_sales', label: 'Campaign sales', measures: [
      'campaign_first_click_order_count', 'campaign_first_click_total_average_order_value', 'campaign_first_click_total_sales',
      'campaign_last_click_order_count', 'campaign_last_click_total_average_order_value', 'campaign_last_click_total_sales',
      'campaign_last_non_direct_click_order_count', 'campaign_last_non_direct_click_total_average_order_value',
      'campaign_last_non_direct_click_total_sales', 'campaign_linear_order_count', 'campaign_linear_total_average_order_value',
      'campaign_linear_total_sales'] },
    { key: 'campaign_sessions', label: 'Campaign sessions', measures: [
      'campaign_added_to_cart_rate', 'campaign_average_session_duration', 'campaign_bounce_rate', 'campaign_bounces',
      'campaign_checkout_conversion_rate', 'campaign_completed_checkout_rate', 'campaign_conversion_rate',
      'campaign_online_store_visitors', 'campaign_pageviews', 'campaign_pageviews_per_session', 'campaign_reached_checkout_rate',
      'campaign_sessions', 'campaign_sessions_that_completed_checkout', 'campaign_sessions_that_reached_and_completed_checkout',
      'campaign_sessions_that_reached_checkout', 'campaign_sessions_with_cart_additions'] },
    { key: 'campaign_products', label: 'Campaign products', measures: [
      'campaign_first_click_average_order_quantity', 'campaign_first_click_net_items_sold',
      'campaign_last_click_average_order_quantity', 'campaign_last_click_net_items_sold',
      'campaign_last_non_direct_click_average_order_quantity', 'campaign_last_non_direct_click_net_items_sold',
      'campaign_linear_average_order_quantity', 'campaign_linear_net_items_sold'] },
    { key: 'marketing_engagements', label: 'Marketing engagements', measures: [
      'engagements_ad_spend', 'engagements_clicks', 'engagements_complaints', 'engagements_fails', 'engagements_first_time_customers',
      'engagements_impressions', 'engagements_orders', 'engagements_returning_customers', 'engagements_sends', 'engagements_total_sales',
      'engagements_unique_clicks', 'engagements_unique_views', 'engagements_unsubscribes'] },
    { key: 'shop_campaign_insights', label: 'Shop campaign insights', measures: [
      'shop_campaign_ad_spend', 'shop_campaign_average_customer_acquisition_cost', 'shop_campaign_average_order_value',
      'shop_campaign_customers', 'shop_campaign_orders', 'shop_campaign_return_on_ad_spend', 'shop_campaign_sales'] }
  ] },
  { name: 'Money', kinds: [
    { key: 'payments', label: 'Payments', measures: [
      'cash_rounding', 'gross_payments', 'net_payments', 'net_payments_excluding_gift_cards', 'orders_with_transactions',
      'redeemed_gift_card_value', 'refunded_gift_card_value', 'refunded_payments', 'rounded_net_payments', 'transaction_amount',
      'transactions'] },
    { key: 'payouts', label: 'Payouts', measures: ['payout_amount', 'payout_amount_in_payout_currency'] },
    { key: 'fees', label: 'Fees', measures: [
      'average_foreign_exchange_fees', 'average_international_fees', 'average_managed_markets_fees',
      'average_shopify_payments_processing_fees', 'foreign_exchange_fees', 'international_fees', 'managed_markets_fees',
      'shopify_payments_processing_fees'] },
    { key: 'chargebacks', label: 'Chargebacks', measures: [
      'chargeback_amount', 'chargeback_rate', 'chargebacks', 'fraudulent_chargeback_rate', 'fraudulent_chargebacks',
      'successful_transactions'] }
  ] },
  { name: 'Inventory', kinds: [
    { key: 'inventory', label: 'Inventory', measures: [
      'days_in_inventory', 'days_in_stock', 'days_of_inventory_remaining', 'days_out_of_stock', 'ending_inventory_retail_value',
      'ending_inventory_units', 'ending_inventory_value', 'inventory_units_sold', 'inventory_units_sold_per_day',
      'percent_of_inventory_sold', 'sell_through_rate', 'starting_inventory_units'] },
    { key: 'inventory_by_location', label: 'Inventory by location', groupBy: ['inventory_location_name'], measures: [
      'days_in_inventory_at_location', 'days_in_stock_at_location', 'days_of_inventory_remaining_at_location',
      'days_out_of_stock_at_location', 'ending_inventory_retail_value_at_location', 'ending_inventory_units_at_location',
      'ending_inventory_value_at_location', 'inventory_units_net_change_at_location', 'starting_inventory_units_at_location'] },
    { key: 'inventory_adjustment_history', label: 'Inventory adjustment history', measures: ['inventory_adjustment_change', 'inventory_adjustment_count'] }
  ] },
  { name: 'Customers and shipping', kinds: [
    { key: 'customers', label: 'Customers', measures: [
      'days_since_last_order', 'new_customer_records', 'percent_of_customers', 'total_amount_spent', 'total_amount_spent_per_order',
      'total_number_of_orders'] },
    { key: 'fulfillments', label: 'Fulfillments', measures: [
      'fulfillments_delivered', 'fulfillments_for_shop_promise_eval', 'fulfillments_with_delivery_outcomes',
      'median_days_fulfillment_to_shipping', 'median_days_order_to_delivery', 'median_days_order_to_fulfillment',
      'median_days_order_to_shipping', 'median_days_shipping_to_delivery', 'median_hours_fulfillment_to_shipping',
      'median_hours_order_to_delivery', 'median_hours_order_to_fulfillment', 'median_hours_order_to_shipping',
      'median_hours_shipping_to_delivery', 'on_time_delivery_rate', 'on_time_fulfillments', 'orders_delivered', 'orders_fulfilled',
      'orders_shipped', 'orders_with_tracking_included_rate', 'predictable_fulfillments', 'rounded_median_hours_order_to_shipping'] },
    { key: 'shipping_labels', label: 'Shipping labels', measures: ['average_shipping_label_cost', 'shipping_label_costs', 'shipping_labels'] }
  ] }
];

/** Every kind, in the order a screen shows them: { key, label, group, table, settings, dateColumn }. */
function syncKinds() {
  var out = [];
  GROUPS.forEach(function(g) {
    g.kinds.forEach(function(k) {
      var settings = { report: 'pick', dataset: k.key, measures: k.measures.slice(), timeGrain: 'day' };
      if (k.groupBy) settings.groupBy = k.groupBy.slice();
      out.push({ key: k.key, label: k.label, group: g.name, table: 'shopify_' + k.key, settings: settings, dateColumn: 'day' });
    });
  });
  return out;
}

module.exports = { syncKinds: syncKinds, GROUPS: GROUPS };
