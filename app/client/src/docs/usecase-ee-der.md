## EE & DER Programs

For energy-efficiency and DER program teams: find what's behind the meter,
and the customers a program would suit who haven't joined.

### In the app

- **See enrollment against fit.** The *Program adoption* layer on the
  [Explorer](app:explorer) map colors customers by enrollment in the
  program you choose, cross-checked against the signal that program targets.
- **Spot unrecorded solar and EVs.** Customer drawers show badges when a
  model detects solar or an EV the utility has no record of.
- **Compare usage.** A customer's drawer has their hourly load profile and
  monthly usage against similar homes.

### Try in Ask the Map

- [Show high-usage customers who are NOT enrolled in any demand-side program](<ask:Show high-usage customers who are NOT enrolled in any demand-side program>)
- [Show customers the EV detector flags who are not on an EV rate](<ask:Show customers the EV detector flags who are not on an EV rate>)
- [How many customers likely have rooftop solar that isn't on record?](<ask:How many customers likely have rooftop solar that isn't on record?>)
- [On weekdays, which hour of the day has the highest average load?](<ask:On weekdays, which hour of the day has the highest average load?>)

### The data behind it

- Usage: [fact_meter_readings_monthly](ws:table/fact_meter_readings_monthly),
  [fact_customer_hourly_load_profile](ws:table/fact_customer_hourly_load_profile),
  [peer_monthly_usage_benchmark](ws:table/peer_monthly_usage_benchmark)
- Programs: [dim_program](ws:table/dim_program),
  [fact_program_enrollment](ws:table/fact_program_enrollment), and the
  [metric_dsm_uptake](ws:table/metric_dsm_uptake) metric view
- DER on record: [fact_der_adoption](ws:table/fact_der_adoption)
- Detections:
  [ml_pv_detection_predictions](ws:table/ml_pv_detection_predictions),
  [ml_ev_detection_predictions](ws:table/ml_ev_detection_predictions)
