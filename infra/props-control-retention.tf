# Props control retention runner.
# Plan mode is the default. Recurring execute requires scheduled authorization.
# Manual canary still binds a selection sha and refuses SCHEDULED=authorized.
# Maximum 25 game-run records per scheduled invocation.
#
# R6C.2B apply hazard: package_ready defaults to false. Once the Lambda and
# schedules exist in remote state, an apply with that default destroys them
# (count → 0). Live production keeps package_ready=true and
# scheduled_authorized=true in an operator-only auto.tfvars outside git.
# Do not run an unrestricted apply without those values matching live.

variable "props_control_retention_database_url" {
  description = "Pooler URL for court_context_props_control_retention. Leave empty until the login exists. Do not commit the value."
  type        = string
  default     = ""
  sensitive   = true
}

variable "props_control_retention_package_ready" {
  description = "Set true only after lambda/props-control-retention has been built into .package/dist."
  type        = bool
  default     = false
}

variable "props_control_retention_execute_authorized" {
  description = "Temporary canary only. When true with a manifest sha, sets manual execute authorization. Defaults false. Mutually exclusive with scheduled authorization."
  type        = bool
  default     = false
}

variable "props_control_retention_manifest_sha256" {
  description = "Exact selection sha256 required for a one-shot execute canary. Empty keeps plan mode."
  type        = string
  default     = ""
}

variable "props_control_retention_scheduled_authorized" {
  description = "When true, enables recurring execute with PROPS_CONTROL_RETENTION_SCHEDULED=authorized. Generates its own bounded manifest. Mutually exclusive with a static canary manifest."
  type        = bool
  default     = false
}

locals {
  props_control_retention_raw_prefix    = trimsuffix(var.nba_raw_prefix, "/")
  props_control_retention_pull_archives = "arn:aws:s3:::${var.nba_data_bucket_name}/${local.props_control_retention_raw_prefix}/source=balldontlie/league=nba/season=*/entity=player_prop_snapshots/*"
  props_control_retention_cold          = "arn:aws:s3:::${var.nba_data_bucket_name}/ops-ledger/version=props-control-cold.v1/*"
  props_control_retention_historical = [
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-publication-owner.v1/*",
  ]
  props_control_retention_manual_canary = var.props_control_retention_execute_authorized && var.props_control_retention_manifest_sha256 != ""
  props_control_retention_scheduled     = var.props_control_retention_scheduled_authorized
  props_control_retention_env = merge(
    {
      PROPS_CONTROL_RETENTION_TARGET = "production"
    },
    local.props_control_retention_scheduled ? {
      PROPS_CONTROL_RETENTION           = "execute"
      PROPS_CONTROL_RETENTION_EXECUTE   = "authorized"
      PROPS_CONTROL_RETENTION_SCHEDULED = "authorized"
      } : local.props_control_retention_manual_canary ? {
      PROPS_CONTROL_RETENTION                 = "execute"
      PROPS_CONTROL_RETENTION_EXECUTE         = "authorized"
      PROPS_CONTROL_RETENTION_MANIFEST_SHA256 = var.props_control_retention_manifest_sha256
      } : {
      PROPS_CONTROL_RETENTION = "plan"
      # PROPS_CONTROL_RETENTION_EXECUTE and SCHEDULED are intentionally absent in plan mode.
    },
    var.props_control_retention_database_url == "" ? {} : {
      PROPS_CONTROL_RETENTION_DATABASE_URL = var.props_control_retention_database_url
    }
  )
  # 10:30 and 22:30 America/New_York — after morning tip-adjacent acquisition and after late evening props waves; avoids finalizer 08:00.
  props_control_retention_schedule_hours = [10, 22]
}

data "archive_file" "props_control_retention" {
  count       = var.props_control_retention_package_ready ? 1 : 0
  type        = "zip"
  source_dir  = "${path.module}/../lambda/props-control-retention/.package/dist"
  output_path = "${path.module}/props-control-retention.zip"
  excludes    = ["*.map", "*.zip"]
}

resource "aws_iam_role" "lambda_props_control_retention_execution" {
  name = "nba-props-control-retention-execution-role"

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

resource "aws_iam_role_policy_attachment" "lambda_props_control_retention_basic_execution" {
  role       = aws_iam_role.lambda_props_control_retention_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "lambda_props_control_retention_objects" {
  name = "nba-props-control-retention-objects"
  role = aws_iam_role.lambda_props_control_retention_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DiscoverExactOwnershipPointers"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}"
        Condition = {
          StringLike = {
            "s3:prefix" = [
              "historical-props/schema=props-source-restoration.v1/game=*/published.json",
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
        Sid      = "ReadPullArchives"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = local.props_control_retention_pull_archives
      },
      {
        Sid      = "DenyPullArchiveMutation"
        Effect   = "Deny"
        Action   = ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = local.props_control_retention_pull_archives
      },
      {
        Sid      = "ReadHistoricalOwnership"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = local.props_control_retention_historical
      },
      {
        Sid      = "DenyHistoricalMutation"
        Effect   = "Deny"
        Action   = ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = local.props_control_retention_historical
      },
      {
        Sid      = "ReadColdMetadata"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = local.props_control_retention_cold
      },
      {
        Sid      = "CreateOnlyColdMetadata"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = local.props_control_retention_cold
        Condition = {
          StringEquals = { "s3:if-none-match" = "*" }
          Null         = { "s3:if-match" = "true" }
        }
      },
      {
        Sid      = "DenyColdDeletion"
        Effect   = "Deny"
        Action   = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = local.props_control_retention_cold
      },
      {
        Sid      = "DenyUnconditionalColdPut"
        Effect   = "Deny"
        Action   = ["s3:PutObject"]
        Resource = local.props_control_retention_cold
        Condition = {
          Null = {
            "s3:if-none-match" = "true"
            "s3:if-match"      = "true"
          }
        }
      }
    ]
  })
}

resource "aws_lambda_function" "props_control_retention" {
  count            = var.props_control_retention_package_ready ? 1 : 0
  filename         = data.archive_file.props_control_retention[0].output_path
  function_name    = "nba-props-control-retention"
  role             = aws_iam_role.lambda_props_control_retention_execution.arn
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  architectures    = ["x86_64"]
  timeout          = 60
  memory_size      = 256
  source_code_hash = data.archive_file.props_control_retention[0].output_base64sha256

  environment {
    variables = local.props_control_retention_env
  }

  lifecycle {
    precondition {
      condition     = var.props_control_retention_database_url == "" || can(regex("court_context_props_control_retention", var.props_control_retention_database_url))
      error_message = "The props control retention database URL must use court_context_props_control_retention."
    }
    precondition {
      condition     = var.props_control_retention_database_url == "" || can(regex(":5432(/|\\?|$)", var.props_control_retention_database_url))
      error_message = "The props control retention database URL must use session-mode pooler port 5432."
    }
    precondition {
      condition = !var.props_control_retention_execute_authorized || (
        var.props_control_retention_manifest_sha256 != ""
        && can(regex("^[0-9a-f]{64}$", var.props_control_retention_manifest_sha256))
      )
      error_message = "Manual execute authorization requires a 64-hex selection sha256."
    }
    precondition {
      condition     = !(local.props_control_retention_scheduled && local.props_control_retention_manual_canary)
      error_message = "Scheduled authorization and a static canary manifest are mutually exclusive."
    }
    precondition {
      condition     = !local.props_control_retention_scheduled || var.props_control_retention_database_url != ""
      error_message = "Scheduled props control retention requires the session-mode database URL."
    }
  }
}

resource "aws_iam_role" "scheduler_props_control_retention_invoke" {
  count = var.props_control_retention_package_ready ? 1 : 0
  name  = "nba-props-control-retention-schedule-invoke-role"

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

resource "aws_iam_role_policy" "scheduler_props_control_retention_invoke_lambda" {
  count = var.props_control_retention_package_ready ? 1 : 0
  name  = "invoke-props-control-retention"
  role  = aws_iam_role.scheduler_props_control_retention_invoke[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = aws_lambda_function.props_control_retention[0].arn
      }
    ]
  })
}

resource "aws_lambda_permission" "allow_scheduler_props_control_retention" {
  count         = var.props_control_retention_package_ready ? 1 : 0
  statement_id  = "allow-scheduler-props-control-retention"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.props_control_retention[0].function_name
  principal     = "scheduler.amazonaws.com"
}

resource "aws_scheduler_schedule" "props_control_retention" {
  count                        = var.props_control_retention_package_ready ? length(local.props_control_retention_schedule_hours) : 0
  name                         = "nba-props-control-retention-${format("%02d30", local.props_control_retention_schedule_hours[count.index])}"
  group_name                   = "default"
  description                  = "Props control retention at ${format("%02d", local.props_control_retention_schedule_hours[count.index])}:30 America/New_York. Max 25 game-run records. Internally generated manifest only."
  state                        = local.props_control_retention_scheduled ? "ENABLED" : "DISABLED"
  schedule_expression          = "cron(30 ${local.props_control_retention_schedule_hours[count.index]} * * ? *)"
  schedule_expression_timezone = "America/New_York"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.props_control_retention[0].arn
    role_arn = aws_iam_role.scheduler_props_control_retention_invoke[0].arn
    input    = "{}"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_expired" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-expired"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ $.event = \"props_control_retention_result\" && $.outcome = \"expired\" }"

  metric_transformation {
    name      = "PropsControlRetentionExpired"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_no_eligible" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-no-eligible"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ $.event = \"props_control_retention_result\" && $.outcome = \"no_eligible\" }"

  metric_transformation {
    name      = "PropsControlRetentionNoEligible"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_lock_refusal" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-lock-refusal"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ $.event = \"props_control_retention_result\" && $.outcome = \"lock_refusal\" }"

  metric_transformation {
    name      = "PropsControlRetentionLockRefusal"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_archive_failure" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-archive-failure"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ $.event = \"props_control_retention_result\" && ($.outcome = \"archive_verification_failed\" || $.outcome = \"cold_archive_failed\") }"

  metric_transformation {
    name      = "PropsControlRetentionArchiveFailure"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_db_failure" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-db-failure"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ ($.event = \"props_control_retention_result\" || $.event = \"props_control_retention_failure\") && $.outcome = \"database_failure\" }"

  metric_transformation {
    name      = "PropsControlRetentionDatabaseFailure"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_manifest_mismatch" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-manifest-mismatch"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ $.event = \"props_control_retention_result\" && ($.outcome = \"manifest_mismatch\" || $.outcome = \"stale_manifest\" || $.outcome = \"external_manifest_rejected\") }"

  metric_transformation {
    name      = "PropsControlRetentionManifestMismatch"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_deadline" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-deadline"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ $.event = \"props_control_retention_result\" && $.outcome = \"deadline_exhausted\" }"

  metric_transformation {
    name      = "PropsControlRetentionDeadlineExhausted"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "props_control_retention_blocked_eligibility" {
  count          = var.props_control_retention_package_ready ? 1 : 0
  name           = "nba-props-control-retention-blocked-eligibility"
  log_group_name = "/aws/lambda/${aws_lambda_function.props_control_retention[0].function_name}"
  pattern        = "{ $.event = \"props_control_retention_result\" && $.outcome = \"blocked_eligibility\" }"

  metric_transformation {
    name      = "PropsControlRetentionBlockedEligibility"
    namespace = "CourtContext/PropsControlRetention"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "props_control_retention_errors" {
  count               = var.props_control_retention_package_ready ? 1 : 0
  alarm_name          = "nba-props-control-retention-errors"
  alarm_description   = "nba-props-control-retention raised an unhandled Lambda error or timed out. Check CloudWatch for database_failure, lock_refusal, archive failure, or deadline_exhausted. A later OK only means no new error was counted."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.props_control_retention[0].function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "props_control_retention_archive_failure" {
  count               = var.props_control_retention_package_ready ? 1 : 0
  alarm_name          = "nba-props-control-retention-archive-failure"
  alarm_description   = "Props control retention failed pull-archive verification or cold metadata create-before-delete. No database expiration should have occurred for that batch. Check outcome archive_verification_failed or cold_archive_failed."
  namespace           = "CourtContext/PropsControlRetention"
  metric_name         = "PropsControlRetentionArchiveFailure"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
  depends_on          = [aws_cloudwatch_log_metric_filter.props_control_retention_archive_failure]
}

resource "aws_cloudwatch_metric_alarm" "props_control_retention_db_failure" {
  count               = var.props_control_retention_package_ready ? 1 : 0
  alarm_name          = "nba-props-control-retention-database-failure"
  alarm_description   = "Props control retention logged database_failure. Restricted executor, advisory lock, or expire path failed. Cold archives are preserved; do not delete them during rollback."
  namespace           = "CourtContext/PropsControlRetention"
  metric_name         = "PropsControlRetentionDatabaseFailure"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
  depends_on          = [aws_cloudwatch_log_metric_filter.props_control_retention_db_failure]
}

resource "aws_cloudwatch_metric_alarm" "props_control_retention_manifest_mismatch" {
  count               = var.props_control_retention_package_ready ? 1 : 0
  alarm_name          = "nba-props-control-retention-manifest-mismatch"
  alarm_description   = "Props control retention rejected a manifest mismatch, stale revalidation, or externally supplied deletion manifest. Check outcome manifest_mismatch, stale_manifest, or external_manifest_rejected."
  namespace           = "CourtContext/PropsControlRetention"
  metric_name         = "PropsControlRetentionManifestMismatch"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
  depends_on          = [aws_cloudwatch_log_metric_filter.props_control_retention_manifest_mismatch]
}

# P3 informational: normal lock refusal stays visible in CloudWatch /ops, not email.
resource "aws_cloudwatch_metric_alarm" "props_control_retention_lock_refusal" {
  count               = var.props_control_retention_package_ready ? 1 : 0
  alarm_name          = "nba-props-control-retention-lock-refusal"
  alarm_description   = "P3 informational. Props control retention refused concurrent work because advisory lock 874211 was held. Overlap is expected when schedules collide. Metric retained; no SNS email. Investigate only if sustained across many windows."
  namespace           = "CourtContext/PropsControlRetention"
  metric_name         = "PropsControlRetentionLockRefusal"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 2
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  depends_on          = [aws_cloudwatch_log_metric_filter.props_control_retention_lock_refusal]
}

resource "aws_cloudwatch_metric_alarm" "props_control_retention_deadline" {
  count               = var.props_control_retention_package_ready ? 1 : 0
  alarm_name          = "nba-props-control-retention-deadline"
  alarm_description   = "Props control retention hit the soft 50s deadline before archive or expire completed. Cold archives may exist; database rows should remain. Check outcome deadline_exhausted."
  namespace           = "CourtContext/PropsControlRetention"
  metric_name         = "PropsControlRetentionDeadlineExhausted"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.ingestion_alarm_actions
  depends_on          = [aws_cloudwatch_log_metric_filter.props_control_retention_deadline]
}

output "props_control_retention_function_name" {
  value = try(aws_lambda_function.props_control_retention[0].function_name, null)
}

output "props_control_retention_role_arn" {
  value = aws_iam_role.lambda_props_control_retention_execution.arn
}

output "props_control_retention_schedule_names" {
  value = try([for s in aws_scheduler_schedule.props_control_retention : s.name], [])
}

output "props_control_retention_scheduled_authorized" {
  value = local.props_control_retention_scheduled
}
