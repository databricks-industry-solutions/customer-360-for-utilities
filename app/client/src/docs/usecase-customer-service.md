## Customer Service

For contact-center and customer-experience teams: understand the customer in
front of you, and reach the unhappy ones before they call.

### In the app

- **Look someone up.** Search by address, city or account in the top bar.
  The customer drawer shows every account, premise and meter they have,
  bills, usage, complaints, outages, and a timeline of what changed.
- **Find who's likely to complain next.** On the [Explorer](app:explorer)
  map, choose the *Complaint risk (predicted)* layer. *Complaint volume*
  shows where complaints already came from.
- **Track satisfaction.** [Customer Satisfaction](app:csat) has CSAT and
  NPS trends, drivers, the effect of outages and bill shock on scores, and a
  follow-up queue of customers who need a call back.

### Try in Ask the Map

- [Show the customers with a high 30-day complaint risk](<ask:Show the customers with a high 30-day complaint risk>)
- [Show customers whose most recent NPS survey response was a detractor](<ask:Show customers whose most recent NPS survey response was a detractor>)
- [Rank contact-center queues by number of interactions, highest first.](<ask:Rank contact-center queues by number of interactions, highest first.>)

### The data behind it

- Customers and their accounts: [dim_customer](ws:table/dim_customer),
  [dim_account](ws:table/dim_account),
  [bridge_account_premise](ws:table/bridge_account_premise)
- Contacts and complaints:
  [fact_csr_interactions](ws:table/fact_csr_interactions),
  [fact_customer_complaints](ws:table/fact_customer_complaints)
- Surveys: [fact_survey_responses](ws:table/fact_survey_responses), and the
  [metric_csat](ws:table/metric_csat), [metric_nps](ws:table/metric_nps) and
  [metric_fcr](ws:table/metric_fcr) metric views
- Predictions:
  [ml_complaint_risk_scores](ws:table/ml_complaint_risk_scores)
