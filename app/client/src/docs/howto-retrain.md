## Retrain the models

Three models, each registered in Unity Catalog with a `@champion` alias:

| Model | Predicts | Output table |
| --- | --- | --- |
| [ml_complaint_predictor](ws:model/ml_complaint_predictor) | Probability of a complaint in the next 30 days: any, billing, outage, payment, service | [ml_complaint_risk_scores](ws:table/ml_complaint_risk_scores) |
| [ml_pv_detector](ws:model/ml_pv_detector) | Rooftop solar a customer has but the utility may not have on record, from meter data alone | [ml_pv_detection_predictions](ws:table/ml_pv_detection_predictions) |
| [ml_ev_detector](ws:model/ml_ev_detector) | EV charging at a customer, from meter data alone | [ml_ev_detection_predictions](ws:table/ml_ev_detection_predictions) |

Training runs log to [the MLflow experiment](ws:experiment): parameters,
test-set metrics and the model itself. Each model also keeps its training
snapshot as a table (`ml_*_training_data`), so you can query what it learned
from.

### Retrain and rescore

The master job trains and scores all three after the curated pipeline. To
run only the ML part, starting with the features:

```bash
databricks bundle run customer_360_job -t <target> -p <profile> \
  --only ml_build_features,complaint_predictor_train,complaint_predictor_score,complaint_predictor_table_comments,pv_detector_train,pv_detector_score,pv_detector_table_comments,ev_detector_train,ev_detector_score,ev_detector_table_comments,lakebase_refresh
```

Each `*_train` task registers a new version and moves `@champion` to it.
Each `*_score` task loads `@champion` and rewrites its output table, and
`*_table_comments` puts that table's comments back.
`lakebase_refresh` brings the new scores to the app. To go back to an older
version, set `@champion` on it from the model's page, then rerun the
`*_score` task and `lakebase_refresh`.

### Where the code is

`src/40_ml/<model>/` in the repo has four files:
- `features.sql`: the model's feature view, built by
  [the features pipeline](ws:pipeline/ml_features).
- `train.py`
- `score.py`
- `table_comments.py`

A new model is a new folder plus its tasks in `resources/jobs.yml`.

### Where the app shows them

- **Complaint risk:** the *Complaint risk (predicted)* layer on the map, and
  an alert in a customer's drawer.
- **PV and EV detections:** badges in the customer drawer, and solar in the premise inspector too. The
  *Program adoption* layer cross-checks enrollment against them.
