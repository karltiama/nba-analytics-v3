# Minimum signals for the five existing player-props schedules.
# These reuse the ingestion SNS topic and existing log lines.
# A quiet schedule, a deduped game, and an empty eligible window do not match.

resource "aws_cloudwatch_log_metric_filter" "player_props_admission_refused" {
  name           = "court-context-player-props-admission-refused"
  log_group_name = "/aws/lambda/${aws_lambda_function.player_props_controller.function_name}"
  pattern        = "{ $.event = \"player_prop_market_outcome\" && $.reason = \"operating target leaves no room for the controller write\" }"

  metric_transformation {
    name      = "AdmissionRefused-player-props"
    namespace = local.ingestion_metric_ns
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "player_props_admission_refused" {
  alarm_name          = "court-context-player-props-admission-refused"
  alarm_description   = "The player-props controller refused a wave because the cluster plus protected reservations leaves no room under the 350 MB operating target. No games were queued. This is a storage refusal, not an empty slate or a deduped wave. Check the cluster measurement and outstanding reservations."
  namespace           = local.ingestion_metric_ns
  metric_name         = "AdmissionRefused-player-props"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions

  depends_on = [aws_cloudwatch_log_metric_filter.player_props_admission_refused]
}

resource "aws_cloudwatch_log_metric_filter" "scoreboard_reservation_still_active" {
  count          = var.scoreboard_create ? 1 : 0
  name           = "court-context-scoreboard-reservation-still-active"
  log_group_name = aws_cloudwatch_log_group.scoreboard[0].name
  pattern        = "{ $.event = \"scoreboard_cycle\" && $.reason = \"another scoreboard reservation is still active\" }"

  metric_transformation {
    name      = "ReservationStillActive-scoreboard"
    namespace = local.ingestion_metric_ns
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "scoreboard_reservation_still_active" {
  count               = var.scoreboard_create ? 1 : 0
  alarm_name          = "court-context-scoreboard-reservation-still-active"
  alarm_description   = "Three or more scoreboard ticks in five minutes found another scoreboard reservation still active. One overlap during a slow tick is not this alarm. Check for a second active scoreboard envelope before releasing anything."
  namespace           = local.ingestion_metric_ns
  metric_name         = "ReservationStillActive-scoreboard"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions

  depends_on = [aws_cloudwatch_log_metric_filter.scoreboard_reservation_still_active]
}

resource "aws_cloudwatch_metric_alarm" "acquisition_retention_errors" {
  alarm_name          = "nba-acquisition-retention-errors"
  alarm_description   = "nba-acquisition-retention raised a Lambda error or timed out. A successful return with stopReason integrity is not this alarm. Check the retention log for the error. A later OK means no new error was counted."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 1800
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions

  dimensions = {
    FunctionName = aws_lambda_function.acquisition_retention.function_name
  }
}
