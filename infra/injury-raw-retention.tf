# Injury raw archival + seven-day retention runner.
# Plan mode is the default. Package and schedules stay off until an egress-safe canary.
# Do not apply destructive execute while Supabase egress is exhausted.

variable "injury_raw_retention_database_url" {
  description = "Session-mode pooler URL for court_context_injury_raw_retention (port 5432). Leave empty until the login exists. Do not commit the value."
  type        = string
  default     = ""
  sensitive   = true
}

variable "injury_raw_retention_package_ready" {
  description = "Set true only after lambda/injury-raw-retention has been built into .package/dist."
  type        = bool
  default     = false
}

variable "injury_raw_retention_execute_authorized" {
  description = "Temporary canary only. Defaults false. Requires manifest sha for expire. Mutually exclusive with scheduled authorization."
  type        = bool
  default     = false
}

variable "injury_raw_retention_manifest_sha256" {
  description = "Exact selection sha256 required for a one-shot expire canary. Empty keeps plan/unauthorized."
  type        = string
  default     = ""
}

variable "injury_raw_retention_allow_export" {
  description = "When true, sets INJURY_RAW_RETENTION_ALLOW_EXPORT=authorized. Default false — required while egress is exhausted."
  type        = bool
  default     = false
}

variable "injury_raw_retention_egress_budget_bytes" {
  description = "Per-invocation export budget. Empty omits the variable so execute fails closed on egress_budget_unavailable."
  type        = string
  default     = ""
}

locals {
  injury_raw_retention_raw_prefix = trimsuffix(var.nba_raw_prefix, "/")
  injury_raw_retention_archives = "arn:aws:s3:::${var.nba_data_bucket_name}/${local.injury_raw_retention_raw_prefix}/source=existing_ingestion/league=nba/season=*/entity=raw_player_injuries/*"
  injury_raw_retention_manual_canary = var.injury_raw_retention_execute_authorized && var.injury_raw_retention_manifest_sha256 != ""
  injury_raw_retention_env = merge(
    {
      INJURY_RAW_RETENTION_TARGET = "production"
      NBA_DATA_BUCKET             = var.nba_data_bucket_name
      NBA_RAW_PREFIX              = local.injury_raw_retention_raw_prefix
    },
    local.injury_raw_retention_manual_canary ? {
      INJURY_RAW_RETENTION                 = "execute"
      INJURY_RAW_RETENTION_EXECUTE         = "authorized"
      INJURY_RAW_RETENTION_MANIFEST_SHA256 = var.injury_raw_retention_manifest_sha256
      } : {
      INJURY_RAW_RETENTION = "plan"
    },
    var.injury_raw_retention_allow_export ? {
      INJURY_RAW_RETENTION_ALLOW_EXPORT = "authorized"
    } : {},
    var.injury_raw_retention_egress_budget_bytes != "" ? {
      INJURY_RAW_RETENTION_EGRESS_BUDGET_BYTES = var.injury_raw_retention_egress_budget_bytes
    } : {},
    var.injury_raw_retention_database_url == "" ? {} : {
      INJURY_RAW_RETENTION_DATABASE_URL = var.injury_raw_retention_database_url
    }
  )
}

data "archive_file" "injury_raw_retention" {
  count       = var.injury_raw_retention_package_ready ? 1 : 0
  type        = "zip"
  source_dir  = "${path.module}/../lambda/injury-raw-retention/.package/dist"
  output_path = "${path.module}/injury-raw-retention.zip"
  excludes    = ["*.map", "*.zip"]
}

resource "aws_iam_role" "lambda_injury_raw_retention_execution" {
  count = var.injury_raw_retention_package_ready ? 1 : 0
  name  = "nba-injury-raw-retention-execution-role"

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

resource "aws_iam_role_policy_attachment" "lambda_injury_raw_retention_basic_execution" {
  count      = var.injury_raw_retention_package_ready ? 1 : 0
  role       = aws_iam_role.lambda_injury_raw_retention_execution[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "injury_raw_retention_s3" {
  count = var.injury_raw_retention_package_ready ? 1 : 0
  name  = "nba-injury-raw-retention-s3"
  role  = aws_iam_role.lambda_injury_raw_retention_execution[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "InjuryRawArchiveRead"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:HeadObject",
          "s3:ListBucket",
        ]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}",
          local.injury_raw_retention_archives,
        ]
      },
      {
        Sid    = "InjuryRawArchiveCreateOnly"
        Effect = "Allow"
        Action = ["s3:PutObject"]
        Resource = [local.injury_raw_retention_archives]
        Condition = {
          StringEquals = {
            "s3:x-amz-server-side-encryption" = "AES256"
          }
        }
      },
      {
        Sid       = "DenyInjuryRawArchiveDelete"
        Effect    = "Deny"
        Action    = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource  = [local.injury_raw_retention_archives]
      }
    ]
  })
}

resource "aws_lambda_function" "injury_raw_retention" {
  count         = var.injury_raw_retention_package_ready ? 1 : 0
  function_name = "nba-injury-raw-retention"
  role          = aws_iam_role.lambda_injury_raw_retention_execution[0].arn
  handler       = "index.handler"
  runtime       = "nodejs22.x"
  timeout       = 60
  memory_size   = 256
  filename      = data.archive_file.injury_raw_retention[0].output_path
  source_code_hash = data.archive_file.injury_raw_retention[0].output_base64sha256

  environment {
    variables = local.injury_raw_retention_env
  }
}

resource "aws_cloudwatch_metric_alarm" "injury_raw_retention_errors" {
  count               = var.injury_raw_retention_package_ready ? 1 : 0
  alarm_name          = "nba-injury-raw-retention-errors"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 900
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_description   = "injury-raw-retention Lambda Errors >= 1 in 15 minutes."
  dimensions = {
    FunctionName = aws_lambda_function.injury_raw_retention[0].function_name
  }
  alarm_actions = [aws_sns_topic.ingestion_alerts.arn]
  ok_actions    = [aws_sns_topic.ingestion_alerts.arn]
}

# Recurring EventBridge Scheduler is intentionally not created in this milestone.
# R6B.2 keeps injury retention undeployed and non-destructive; activate schedules only
# after egress reset + reviewed canary (separate change with a dedicated scheduler role).

output "injury_raw_retention_function_name" {
  value = try(aws_lambda_function.injury_raw_retention[0].function_name, null)
}

output "injury_raw_retention_package_ready" {
  value = var.injury_raw_retention_package_ready
}

output "injury_raw_retention_schedule_note" {
  value = "No schedule resource in R6B.2. Proposed later: daily DISABLED→ENABLED cron after egress-safe canary."
}
