# Daily injury backup and cleanup (lambda/injuries-retention).
# Backs up each finished Eastern day of raw.player_injuries to S3, then deletes days older than 7 days
# after comparing them with the S3 copy.
#
# Nothing exists until injury_retention_create = true. Once applied, keep create and the mode in the
# operator's tfvars: an apply with create = false destroys the function, schedule and alarms.
# Before apply: run db/schemas/MIGRATION_injury_retention.sql, set the login password, and build with
#   node lambda/injuries-retention/build.mjs

variable "injury_retention_create" {
  description = "Create the injury backup and cleanup Lambda, its schedule and alarms."
  type        = bool
  default     = false
}

variable "injury_retention_mode" {
  description = "plan reads only. archive writes backups and deletes nothing. execute backs up, then deletes verified days older than 7 days."
  type        = string
  default     = "plan"

  validation {
    condition     = contains(["plan", "archive", "execute"], var.injury_retention_mode)
    error_message = "injury_retention_mode must be plan, archive or execute."
  }
}

variable "odds_retention_mode" {
  description = "Raw odds backup and cleanup in the same job: off, plan, archive or execute. Execute deletes verified days older than 14 days, and only while injury_retention_mode is execute. Needs db/schemas/MIGRATION_odds_retention.sql first."
  type        = string
  default     = "off"

  validation {
    condition     = contains(["off", "plan", "archive", "execute"], var.odds_retention_mode)
    error_message = "odds_retention_mode must be off, plan, archive or execute."
  }
}

variable "injury_retention_database_url" {
  description = "Session-mode (5432) pooler URL for court_context_injury_retention. Pass via TF_VAR_*; do not commit it."
  type        = string
  default     = ""
  sensitive   = true
}

locals {
  injury_retention_prefix = "${trimsuffix(var.nba_raw_prefix, "/")}/source=existing_ingestion/league=nba"
  injury_retention_days   = "arn:aws:s3:::${var.nba_data_bucket_name}/${local.injury_retention_prefix}/season=*/entity=raw_player_injuries/dt=*/data.jsonl"
  injury_retention_index  = "arn:aws:s3:::${var.nba_data_bucket_name}/${local.injury_retention_prefix}/season=*/entity=raw_player_injuries/_manifest.json"
  odds_retention_days     = "arn:aws:s3:::${var.nba_data_bucket_name}/${local.injury_retention_prefix}/season=*/entity=raw_odds_snapshots/dt=*/data.jsonl"
  odds_retention_index    = "arn:aws:s3:::${var.nba_data_bucket_name}/${local.injury_retention_prefix}/season=*/entity=raw_odds_snapshots/_manifest.json"
}

data "archive_file" "injury_retention" {
  count       = var.injury_retention_create ? 1 : 0
  type        = "zip"
  source_dir  = "${path.module}/../lambda/injuries-retention/.package/dist"
  output_path = "${path.module}/injuries-retention.zip"
  excludes    = ["*.map", "*.zip"]
}

resource "aws_iam_role" "injury_retention_execution" {
  count = var.injury_retention_create ? 1 : 0
  name  = "nba-injury-retention-execution-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "injury_retention_basic_execution" {
  count      = var.injury_retention_create ? 1 : 0
  role       = aws_iam_role.injury_retention_execution[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "injury_retention_objects" {
  count = var.injury_retention_create ? 1 : 0
  name  = "nba-injury-retention-objects"
  role  = aws_iam_role.injury_retention_execution[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Without ListBucket, S3 answers 403 instead of 404 for a day that is not backed up yet.
        Sid      = "SeeMissingInjuryBackups"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}"
        Condition = {
          StringLike = { "s3:prefix" = [
            "${local.injury_retention_prefix}/season=*/entity=raw_player_injuries/*",
            "${local.injury_retention_prefix}/season=*/entity=raw_odds_snapshots/*",
          ] }
        }
      },
      {
        Sid      = "ReadInjuryBackups"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = [local.injury_retention_days, local.injury_retention_index, local.odds_retention_days, local.odds_retention_index]
      },
      {
        Sid       = "CreateOnlyInjuryDays"
        Effect    = "Allow"
        Action    = ["s3:PutObject"]
        Resource  = [local.injury_retention_days, local.odds_retention_days]
        Condition = { StringEquals = { "s3:if-none-match" = "*" } }
      },
      {
        Sid      = "UpdateInjuryManifest"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = [local.injury_retention_index, local.odds_retention_index]
      },
      {
        Sid      = "DenyInjuryBackupDeletion"
        Effect   = "Deny"
        Action   = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = [local.injury_retention_days, local.injury_retention_index, local.odds_retention_days, local.odds_retention_index]
      }
    ]
  })
}

resource "aws_cloudwatch_log_group" "injury_retention" {
  count             = var.injury_retention_create ? 1 : 0
  name              = "/aws/lambda/nba-injury-retention"
  retention_in_days = 90
}

resource "aws_lambda_function" "injury_retention" {
  count            = var.injury_retention_create ? 1 : 0
  filename         = data.archive_file.injury_retention[0].output_path
  function_name    = "nba-injury-retention"
  role             = aws_iam_role.injury_retention_execution[0].arn
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  timeout          = 180
  memory_size      = 512
  source_code_hash = data.archive_file.injury_retention[0].output_base64sha256

  environment {
    variables = {
      INJURY_RETENTION_MODE         = var.injury_retention_mode
      ODDS_RETENTION_MODE           = var.odds_retention_mode
      INJURY_RETENTION_DATABASE_URL = var.injury_retention_database_url
      NBA_DATA_BUCKET               = var.nba_data_bucket_name
      NBA_RAW_PREFIX                = var.nba_raw_prefix
      PRUNE_ENABLED                 = var.injury_retention_mode == "execute" ? "1" : "0"
      DATA_MODE                     = var.injury_retention_mode == "execute" ? "live_api" : "replay"
      OFFSEASON_MODE                = var.injury_retention_mode == "execute" ? "0" : "1"
      CRON_DRY_RUN                  = var.injury_retention_mode == "execute" ? "0" : "1"
    }
  }

  depends_on = [aws_cloudwatch_log_group.injury_retention]

  lifecycle {
    precondition {
      condition     = can(regex("^postgres(ql)?://court_context_injury_retention[.:]", var.injury_retention_database_url))
      error_message = "injury_retention_database_url must use the court_context_injury_retention login."
    }
    precondition {
      condition     = can(regex(":5432(/|\\?|$)", var.injury_retention_database_url))
      error_message = "injury_retention_database_url must use the session-mode pooler port 5432."
    }
  }
}

# A failed run is safe to leave for the next day, so it is not retried.
resource "aws_lambda_function_event_invoke_config" "injury_retention" {
  count                  = var.injury_retention_create ? 1 : 0
  function_name          = aws_lambda_function.injury_retention[0].function_name
  maximum_retry_attempts = 0
}

resource "aws_iam_role" "scheduler_injury_retention_invoke" {
  count = var.injury_retention_create ? 1 : 0
  name  = "nba-injury-retention-schedule-invoke-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "scheduler_injury_retention_invoke_lambda" {
  count = var.injury_retention_create ? 1 : 0
  name  = "invoke-injury-retention"
  role  = aws_iam_role.scheduler_injury_retention_invoke[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["lambda:InvokeFunction"]
      Resource = aws_lambda_function.injury_retention[0].arn
    }]
  })
}

# 06:30 ET: after the last overnight injury pull and before the day's first one.
resource "aws_scheduler_schedule" "injury_retention" {
  count                        = var.injury_retention_create ? 1 : 0
  name                         = "nba-injury-retention-daily"
  group_name                   = "default"
  description                  = "Daily injury backup and cleanup at 06:30 America/New_York."
  state                        = "ENABLED"
  schedule_expression          = "cron(30 6 * * ? *)"
  schedule_expression_timezone = "America/New_York"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.injury_retention[0].arn
    role_arn = aws_iam_role.scheduler_injury_retention_invoke[0].arn
    input    = "{}"
  }
}

resource "aws_cloudwatch_metric_alarm" "injury_retention_errors" {
  count               = var.injury_retention_create ? 1 : 0
  alarm_name          = "nba-injury-retention-errors"
  alarm_description   = "The daily injury backup and cleanup failed. A day that failed its backup check was not deleted. Check the injury_retention_result log line for the day and reason. If it keeps failing, the database grows about 3 MB a day toward the 390 MB limit that stops props pulls."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions

  dimensions = {
    FunctionName = aws_lambda_function.injury_retention[0].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "injury_retention_missed_cycles" {
  count               = var.injury_retention_create ? 1 : 0
  alarm_name          = "court-context-injury-retention-missed-cycles"
  alarm_description   = "No injury backup and cleanup run for 26 hours. Old injury rows stay in the database and it keeps growing. Check the nba-injury-retention-daily schedule and the function. A later OK means runs resumed, not that one succeeded."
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
    FunctionName = aws_lambda_function.injury_retention[0].function_name
  }
}

# Props pulls are refused when the database plus active reservations reaches 390,000,000 bytes
# (CLUSTER_WARNING_BYTES). The injury snapshot that runs beside the 08:00 ET props pull holds
# 15,073,280, so that pull is refused from about 374.8 MB. The scoreboard storage lines start near
# 396 MB, so this daily reading is the only earlier warning.
resource "aws_cloudwatch_log_metric_filter" "storage_early_warning" {
  count          = var.injury_retention_create ? 1 : 0
  name           = "court-context-storage-early-warning"
  log_group_name = aws_cloudwatch_log_group.injury_retention[0].name
  pattern        = "{ $.event = \"injury_retention_result\" && $.clusterBytes >= 360000000 }"

  metric_transformation {
    name      = "StorageEarlyWarning"
    namespace = local.storage_metric_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "storage_early_warning" {
  count               = var.injury_retention_create ? 1 : 0
  alarm_name          = "court-context-storage-early-warning"
  alarm_description   = "The database was at or above 360 MB at the daily reading. Props pulls can be refused from about 375 MB while the injury job holds reserved space, and always at 390 MB. Free space or find what is growing today. Read clusterBytes in the injury_retention_result log line. The reading is taken once a day, so this clears by itself even if the database is still large."
  namespace           = local.storage_metric_namespace
  metric_name         = "StorageEarlyWarning"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions

  depends_on = [aws_cloudwatch_log_metric_filter.storage_early_warning]
}
