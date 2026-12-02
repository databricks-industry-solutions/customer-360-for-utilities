## Outages & Reliability

For operations and reliability teams: report reliability the regulator's
way, and see where service is worst.

### In the app

- **See who's out.** The *Active outages (live)* layer on the
  [Explorer](app:explorer) map shows open incidents with their restoration
  estimates. Zoom in to see each customer who's out.
- **See who's been hit hardest.** The *Outage exposure* layer shades the
  map by outage minutes per customer over the last 90 days. Draw a box or
  lasso around an area to focus on it, then ask Genie about those customers.
- **Check a site.** A premise's inspector lists its outages and work orders.

### Try in Ask the Map

- [What was SAIFI by month over the last 12 months?](<ask:What was SAIFI by month over the last 12 months?>)
- [Rank all outage causes by customer minutes interrupted, highest first.](<ask:Rank all outage causes by customer minutes interrupted, highest first.>)
- [How many critical-care customers had more than 4 hours of outages in the last 90 days?](<ask:How many critical-care customers had more than 4 hours of outages in the last 90 days?>)

### The data behind it

- Outages: [fact_outage_events](ws:table/fact_outage_events),
  [fact_outage_customer_impact](ws:table/fact_outage_customer_impact)
- Live incidents:
  [fact_active_outage_event](ws:table/fact_active_outage_event),
  [fact_active_outage_customer_impact](ws:table/fact_active_outage_customer_impact)
- Field work: [fact_work_order](ws:table/fact_work_order)
- [metric_reliability](ws:table/metric_reliability): SAIDI, SAIFI, CAIDI
  and customer minutes interrupted to IEEE 1366, each with and without
  major event days. Definitions are in the
  [Metrics Catalog](app:metrics-catalog).
