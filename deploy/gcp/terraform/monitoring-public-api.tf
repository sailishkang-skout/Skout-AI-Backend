# PAPI-114: public API metrics and alerts (PRD section 11). Same approach as monitoring.tf: the worker writes
# JSON log lines, log-based metrics read them, alert policies and the dashboard read those metrics.
# Meaning of each alert and what to do: docs/ops/public-api-alerts.md.

locals {
  papi_alerts = {
    "error_rate"              = "Over 2% of public API requests failed on our side for 5 minutes."
    "reconciliation_mismatch" = "The nightly credit reconciliation found a mismatch."
    "spike"                   = "An API key is over 5 times its 7-day average."
  }
}

resource "google_logging_metric" "papi_alert" {
  name        = "papi_alert"
  description = "Public API alert lines, by alert name."
  filter      = "jsonPayload.log:\"\\\"papi_alert\\\":\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    labels {
      key         = "papi_alert"
      value_type  = "STRING"
      description = "Alert name"
    }
  }
  label_extractors = {
    "papi_alert" = "REGEXP_EXTRACT(jsonPayload.log, \"\\\"papi_alert\\\":\\\"([a-z_]+)\\\"\")"
  }

  depends_on = [google_project_service.apis]
}

# One distribution per number in the endpoint line. The endpoint label is the route pattern.
locals {
  papi_numbers = {
    "requests"      = "Requests per 5 minutes"
    "server_errors" = "Server errors (5xx) per 5 minutes"
    "p50_ms"        = "Latency p50, ms"
    "p95_ms"        = "Latency p95, ms"
    "p99_ms"        = "Latency p99, ms"
    "credits"       = "Credits charged per 5 minutes"
  }
}

resource "google_logging_metric" "papi_endpoint" {
  for_each        = local.papi_numbers
  name            = "papi_endpoint_${each.key}"
  description     = "Public API: ${each.value}, by endpoint."
  filter          = "jsonPayload.log:\"\\\"papi_metric\\\":\""
  value_extractor = "REGEXP_EXTRACT(jsonPayload.log, \"\\\"${each.key}\\\":([0-9.]+)\")"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "DISTRIBUTION"
    labels {
      key         = "endpoint"
      value_type  = "STRING"
      description = "Method and route pattern, or ALL"
    }
  }
  label_extractors = {
    "endpoint" = "REGEXP_EXTRACT(jsonPayload.log, \"\\\"papi_metric\\\":\\\"([^\\\"]+)\\\"\")"
  }

  depends_on = [google_project_service.apis]
}

resource "google_monitoring_alert_policy" "papi" {
  for_each              = local.alerting ? local.papi_alerts : {}
  display_name          = "[Public API] ${each.key}"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = each.value
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.papi_alert.name}\" AND resource.type=\"gce_instance\" AND metric.label.papi_alert=\"${each.key}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }

  documentation {
    content   = "${each.value} What to do: docs/ops/public-api-alerts.md."
    mime_type = "text/markdown"
  }

  alert_strategy {
    auto_close = "3600s"
  }
}

resource "google_monitoring_dashboard" "public_api" {
  lifecycle {
    ignore_changes = [dashboard_json]
  }

  dashboard_json = jsonencode({
    displayName = "Skout: public API"
    mosaicLayout = {
      columns = 12
      tiles = [
        for i, key in keys(local.papi_numbers) : {
          xPos = (i % 2) * 6, yPos = floor(i / 2) * 4, width = 6, height = 4
          widget = {
            title = local.papi_numbers[key]
            xyChart = {
              dataSets = [{
                plotType = "LINE"
                timeSeriesQuery = {
                  timeSeriesFilter = {
                    filter      = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.papi_endpoint[key].name}\""
                    aggregation = { alignmentPeriod = "300s", perSeriesAligner = "ALIGN_DELTA", crossSeriesReducer = "REDUCE_MEAN", groupByFields = ["metric.label.endpoint"] }
                  }
                }
              }]
            }
          }
        }
      ]
    }
  })

  depends_on = [google_project_service.apis]
}
