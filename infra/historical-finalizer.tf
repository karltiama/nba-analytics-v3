# Historical finalizer.
# HISTORICAL_FINALIZER=disabled keeps the handler from opening a database or
# publishing an object. The database URL is optional and must use
# court_context_finalizer_read. Schedules stay DISABLED until a reviewed
# activation. This file does not change the props, retention, or scoreboard
# functions.

variable "historical_finalizer_database_url" {
  description = "Session-mode pooler URL for court_context_finalizer_read (port 5432). Leave empty while dormant. Do not commit the value."
  type        = string
  default     = ""
  sensitive   = true
}

variable "historical_finalizer_activation" {
  description = "When true, set HISTORICAL_FINALIZER=enabled for production scheduled operation."
  type        = bool
  default     = false
}

variable "historical_finalizer_execute_authorized" {
  description = "When true with activation, set HISTORICAL_FINALIZER_EXECUTE=authorized and TARGET=production."
  type        = bool
  default     = false
}

variable "historical_finalizer_max_games" {
  description = "Successful publications allowed per invocation. A full slate is up to 15 games; one daily pass should clear a night."
  type        = number
  default     = 15

  validation {
    condition     = var.historical_finalizer_max_games >= 1 && var.historical_finalizer_max_games <= 15
    error_message = "historical_finalizer_max_games must be between 1 and 15."
  }
}

variable "historical_finalizer_enabled_schedule" {
  description = "At most one schedule to enable: empty, 02, 04, 06, 08, or backlog."
  type        = string
  default     = ""

  validation {
    condition     = contains(["", "02", "04", "06", "08", "backlog"], var.historical_finalizer_enabled_schedule)
    error_message = "historical_finalizer_enabled_schedule must be empty or one of 02, 04, 06, 08, backlog."
  }
}

data "archive_file" "historical_finalizer" {
  type        = "zip"
  source_file = "${path.module}/../lambda/player-props-snapshot/.package/finalizer/historical-finalizer.js"
  output_path = "${path.module}/historical-finalizer.zip"
}

resource "aws_iam_role" "historical_finalizer" {
  name = "court-context-historical-finalizer"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "lambda.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "historical_finalizer_logs" {
  role       = aws_iam_role.historical_finalizer.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "historical_finalizer_archive" {
  name = "historical-finalizer-archive"
  role = aws_iam_role.historical_finalizer.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DiscoverExactPointers"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}"
        Condition = {
          StringLike = {
            "s3:prefix" = [
              "historical-props/schema=props-source-restoration.v1/game=*/published.json",
              "historical-props/schema=props-observations.v1/game=*/published.json",
              "historical-props/schema=props-research.v1/game=*/published.json",
              "historical-props/schema=props-research.v2/game=*/published.json",
              "historical-props/schema=props-publication-owner.v1/game=*/published.json",
            ]
          }
          NumericLessThanEquals = {
            "s3:max-keys" = "1"
          }
        }
      },
      {
        Sid    = "ReadHistoricalObjects"
        Effect = "Allow"
        Action = ["s3:GetObject"]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-publication-owner.v1/*",
        ]
      },
      {
        Sid    = "ReadPullArchives"
        Effect = "Allow"
        Action = ["s3:GetObject"]
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}/${trimsuffix(var.nba_raw_prefix, "/")}/source=balldontlie/league=nba/season=*/entity=player_prop_snapshots/*"
      },
      {
        Sid    = "DenyPullArchiveMutation"
        Effect = "Deny"
        Action = ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}/${trimsuffix(var.nba_raw_prefix, "/")}/source=balldontlie/league=nba/season=*/entity=player_prop_snapshots/*"
      },
      {
        Sid    = "ConditionalCreate"
        Effect = "Allow"
        Action = ["s3:PutObject"]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-publication-owner.v1/game=*/published.json",
        ]
        Condition = {
          StringEquals = {
            "s3:if-none-match" = "*"
          }
        }
      },
      {
        Sid      = "ResearchPointerRevision"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/published.json",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/game=*/published.json",
        ]
        Condition = {
          Null = {
            "s3:if-match" = "false"
          }
        }
      },
      {
        Sid    = "DenyImmutableIfMatch"
        Effect = "Deny"
        Action = ["s3:PutObject"]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/game=*/objects/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/objects/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/game=*/objects/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-publication-owner.v1/game=*/published.json",
        ]
        Condition = {
          Null = {
            "s3:if-match" = "false"
          }
        }
      },
      {
        Sid    = "DenyRestorationWrites"
        Effect = "Deny"
        Action = ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/*",
        ]
      },
      {
        Sid    = "DenyArchiveDeletion"
        Effect = "Deny"
        Action = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/*",
        ]
      },
      {
        Sid      = "DenyUnconditionalPut"
        Effect   = "Deny"
        Action   = ["s3:PutObject"]
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/*"
        Condition = {
          Null = {
            "s3:if-none-match" = "true"
            "s3:if-match"      = "true"
          }
        }
      },
    ]
  })
}

resource "aws_lambda_function" "historical_finalizer" {
  filename                       = data.archive_file.historical_finalizer.output_path
  function_name                  = "court-context-historical-finalizer"
  role                           = aws_iam_role.historical_finalizer.arn
  handler                        = "historical-finalizer.handler"
  runtime                        = "nodejs22.x"
  # Dec 2026: one ~35k-row game takes ~5-9s at 512 MB. 15 games per pass needs
  # minutes, not 60s; more memory also buys CPU for gzip and JSON parsing.
  timeout                        = 600
  memory_size                    = 1536
  source_code_hash               = data.archive_file.historical_finalizer.output_base64sha256

  environment {
    variables = merge(
      {
        HISTORICAL_FINALIZER           = var.historical_finalizer_activation ? "enabled" : "disabled"
        HISTORICAL_FINALIZER_MAX_GAMES = tostring(var.historical_finalizer_max_games)
        HISTORICAL_FINALIZER_BUCKET    = var.nba_data_bucket_name
      },
      var.historical_finalizer_activation && var.historical_finalizer_execute_authorized ? {
        HISTORICAL_FINALIZER_TARGET  = "production"
        HISTORICAL_FINALIZER_EXECUTE = "authorized"
      } : {},
      var.historical_finalizer_database_url == "" ? {} : {
        SUPABASE_DB_URL = var.historical_finalizer_database_url
      }
    )
  }

  lifecycle {
    precondition {
      condition     = var.historical_finalizer_database_url == "" || can(regex("court_context_finalizer_read", var.historical_finalizer_database_url))
      error_message = "The historical finalizer database URL must use court_context_finalizer_read."
    }
    precondition {
      condition = !var.historical_finalizer_activation || (
        var.historical_finalizer_execute_authorized
        && var.historical_finalizer_database_url != ""
        && var.historical_finalizer_enabled_schedule != ""
        && can(regex(":5432(/|\\?|$)", var.historical_finalizer_database_url))
      )
      error_message = "Activation requires execute authorization, a session-mode :5432 court_context_finalizer_read URL, and exactly one enabled schedule name."
    }
    precondition {
      condition     = var.historical_finalizer_enabled_schedule == "" || var.historical_finalizer_activation
      error_message = "A schedule cannot be enabled while historical_finalizer_activation is false."
    }
  }
}

resource "aws_iam_role" "scheduler_historical_finalizer_invoke" {
  name = "court-context-historical-finalizer-schedule-invoke-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "scheduler.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "scheduler_historical_finalizer_invoke_lambda" {
  name = "invoke-historical-finalizer"
  role = aws_iam_role.scheduler_historical_finalizer_invoke.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = aws_lambda_function.historical_finalizer.arn
      }
    ]
  })
}

resource "aws_lambda_permission" "allow_scheduler_historical_finalizer" {
  statement_id  = "allow-scheduler-historical-finalizer"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.historical_finalizer.function_name
  principal     = "scheduler.amazonaws.com"
}

locals {
  historical_finalizer_daily_hours = [2, 4, 6, 8]
}

resource "aws_scheduler_schedule" "historical_finalizer_daily" {
  count                        = length(local.historical_finalizer_daily_hours)
  name                         = "court-context-historical-finalizer-${format("%02d", local.historical_finalizer_daily_hours[count.index])}"
  group_name                   = "default"
  description                  = "Daily historical finalizer pass at ${format("%02d", local.historical_finalizer_daily_hours[count.index])}:00 America/New_York. Bounded publications. Recent Final games only."
  state                        = var.historical_finalizer_enabled_schedule == format("%02d", local.historical_finalizer_daily_hours[count.index]) ? "ENABLED" : "DISABLED"
  schedule_expression          = "cron(0 ${local.historical_finalizer_daily_hours[count.index]} * * ? *)"
  schedule_expression_timezone = "America/New_York"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.historical_finalizer.arn
    role_arn = aws_iam_role.scheduler_historical_finalizer_invoke.arn
    input    = jsonencode({ mode = "daily" })

    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}

resource "aws_scheduler_schedule" "historical_finalizer_backlog" {
  name                         = "court-context-historical-finalizer-backlog"
  group_name                   = "default"
  description                  = "Backlog recovery for older Final games that already have a closing archive. It does not compete with the daily passes."
  state                        = var.historical_finalizer_enabled_schedule == "backlog" ? "ENABLED" : "DISABLED"
  schedule_expression          = "cron(0 11 * * ? *)"
  schedule_expression_timezone = "America/New_York"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.historical_finalizer.arn
    role_arn = aws_iam_role.scheduler_historical_finalizer_invoke.arn
    input    = jsonencode({ mode = "backlog" })

    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}

# Outcome visibility for controlled scheduled activation. Distinguishes published,
# skipped, coverage gaps, ownership conflicts, and hard failures via structured logs.
resource "aws_cloudwatch_log_metric_filter" "historical_finalizer_result" {
  name           = "court-context-historical-finalizer-result"
  log_group_name = "/aws/lambda/${aws_lambda_function.historical_finalizer.function_name}"
  pattern        = "{ $.event = \"historical_finalizer_result\" }"

  metric_transformation {
    name      = "HistoricalFinalizerResult"
    namespace = "CourtContext/HistoricalFinalizer"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "historical_finalizer_published" {
  name           = "court-context-historical-finalizer-published"
  log_group_name = "/aws/lambda/${aws_lambda_function.historical_finalizer.function_name}"
  pattern        = "{ $.event = \"historical_finalizer_result\" && $.processed > 0 }"

  metric_transformation {
    name      = "HistoricalFinalizerPublished"
    namespace = "CourtContext/HistoricalFinalizer"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "historical_finalizer_db_failure" {
  name           = "court-context-historical-finalizer-db-failure"
  log_group_name = "/aws/lambda/${aws_lambda_function.historical_finalizer.function_name}"
  pattern        = "\"finalizer database failed at\""

  metric_transformation {
    name      = "HistoricalFinalizerDatabaseFailure"
    namespace = "CourtContext/HistoricalFinalizer"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "historical_finalizer_errors" {
  alarm_name          = "court-context-historical-finalizer-errors"
  alarm_description   = "historical-finalizer raised an unhandled Lambda error. That scheduled invocation failed before a structured result. Check CloudWatch logs for PropsArchiveError or database stage failures. A later OK only means no new error was counted."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.historical_finalizer.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
}

# One daily pass (02/04/06/08 or backlog at 11, America/New_York). 26 empty hours = a missed day.
resource "aws_cloudwatch_metric_alarm" "historical_finalizer_missed_cycles" {
  count               = var.historical_finalizer_enabled_schedule != "" ? 1 : 0
  alarm_name          = "court-context-historical-finalizer-missed-cycles"
  alarm_description   = "No historical-finalizer invocation for 26 hours while a daily finalizer schedule is enabled. Final games are not archived for research. Check today. Check the finalizer schedule and function. A later OK means invocations resumed, not that a game was published."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 26
  datapoints_to_alarm = 26
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.ingestion_alarm_actions

  dimensions = {
    # Plain name, not the function resource: a targeted apply of this alarm then
    # does not pull in the Lambda and its package preconditions.
    FunctionName = "court-context-historical-finalizer"
  }
}

resource "aws_cloudwatch_metric_alarm" "historical_finalizer_db_failure" {
  alarm_name          = "court-context-historical-finalizer-database-failure"
  alarm_description   = "historical-finalizer logged a staged database failure. Connectivity, auth, lock, candidate query, or cleanup failed. Check the finalizer database stage log. A later OK only means this signal went quiet."
  namespace           = "CourtContext/HistoricalFinalizer"
  metric_name         = "HistoricalFinalizerDatabaseFailure"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
  depends_on          = [aws_cloudwatch_log_metric_filter.historical_finalizer_db_failure]
}

# Per-game content failures (for example a game over the archive size caps) no
# longer stop the run, so they no longer raise a Lambda error. Count them here.
resource "aws_cloudwatch_log_metric_filter" "historical_finalizer_game_failed" {
  name           = "court-context-historical-finalizer-game-failed"
  log_group_name = "/aws/lambda/${aws_lambda_function.historical_finalizer.function_name}"
  pattern        = "{ $.event = \"historical_finalizer_result\" && $.failed > 0 }"

  metric_transformation {
    name      = "HistoricalFinalizerGameFailed"
    namespace = "CourtContext/HistoricalFinalizer"
    value     = "$.failed"
  }
}

resource "aws_cloudwatch_metric_alarm" "historical_finalizer_game_failed" {
  alarm_name          = "court-context-historical-finalizer-game-failed"
  alarm_description   = "historical-finalizer skipped at least one Final game it could not archive (reasons such as too_large or archive_corrupt are in the historical_finalizer_result log line). Other games in the run were still processed. That game has no past-date props until fixed. A later OK only means this signal went quiet."
  namespace           = "CourtContext/HistoricalFinalizer"
  metric_name         = "HistoricalFinalizerGameFailed"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
  depends_on          = [aws_cloudwatch_log_metric_filter.historical_finalizer_game_failed]
}
