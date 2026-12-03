# CloudWatch log retention for Court Context Lambdas (R6C.1).
#
# Scoreboard already owns aws_cloudwatch_log_group.scoreboard with 14 days.
# Other Lambda log groups were created by the runtime with indefinite retention.
# This file imports those groups and sets retention only; it does not change
# Lambda packages, schedules, or metric filters.
#
# Proposed defaults (not a blanket mandate):
# - High-frequency ingestion: 14 days
# - Routine maintenance / lower-rate collectors: 30 days
# - Retention, finalizer, and storage-admission audit paths: 90 days
#
# Existing groups must be imported before the first apply:
#   terraform import 'aws_cloudwatch_log_group.managed_retention["game_status_sync"]' /aws/lambda/game-status-sync
# (repeat for each key below).

locals {
  managed_lambda_log_retention = {
    game_status_sync = {
      name = "/aws/lambda/game-status-sync"
      days = 14
    }
    player_props_worker = {
      name = "/aws/lambda/nba-player-props-ingestion-lambda"
      days = 14
    }
    player_props_controller = {
      name = "/aws/lambda/nba-player-props-controller-lambda"
      days = 14
    }
    odds_pre_game = {
      name = "/aws/lambda/odds-pre-game-snapshot"
      days = 14
    }
    nightly_bdl = {
      name = "/aws/lambda/nightly-bdl-updater"
      days = 30
    }
    injuries = {
      name = "/aws/lambda/injuries-snapshot"
      days = 30
    }
    boxscore_scraper_dormant = {
      name = "/aws/lambda/boxscore-scraper"
      days = 30
    }
    acquisition_retention = {
      name = "/aws/lambda/nba-acquisition-retention"
      days = 90
    }
    props_control_retention = {
      name = "/aws/lambda/nba-props-control-retention"
      days = 90
    }
    historical_finalizer = {
      name = "/aws/lambda/court-context-historical-finalizer"
      days = 90
    }
  }
}

resource "aws_cloudwatch_log_group" "managed_retention" {
  for_each = local.managed_lambda_log_retention

  name              = each.value.name
  retention_in_days = each.value.days
}
