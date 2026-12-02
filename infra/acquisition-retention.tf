# Plan-only acquisition retention runner.
# The schedule is created DISABLED. This file has no variable that enables it.
# Execute authorization is not an environment variable of this function.
# The database URL is sensitive and is not committed.

variable "acquisition_retention_database_url" {
  description = "Pooler URL for court_context_retention. Leave empty until the login exists. Do not commit the value."
  type        = string
  default     = ""
  sensitive   = true
}

locals {
  acquisition_retention_raw_prefix = trim(var.nba_raw_prefix, "/")
  acquisition_retention_envelopes = [
    "arn:aws:s3:::${var.nba_data_bucket_name}/${local.acquisition_retention_raw_prefix}/source=balldontlie/league=nba/season=2026/entity=acq_games/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/${local.acquisition_retention_raw_prefix}/source=balldontlie/league=nba/season=2026/entity=acq_scoreboard_games/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/${local.acquisition_retention_raw_prefix}/source=balldontlie/league=nba/season=2026/entity=acq_box_scores_live/*",
  ]
  acquisition_retention_cold = "arn:aws:s3:::${var.nba_data_bucket_name}/ops-ledger/version=acq-ledger-cold.v1/*"
}

data "archive_file" "acquisition_retention" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda/acquisition-retention/.package/dist"
  output_path = "${path.module}/acquisition-retention.zip"
  excludes    = ["*.map", "*.zip"]
}

resource "aws_iam_role" "lambda_acquisition_retention_execution" {
  name = "nba-acquisition-retention-execution-role"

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

resource "aws_iam_role_policy_attachment" "lambda_acquisition_retention_basic_execution" {
  role       = aws_iam_role.lambda_acquisition_retention_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "lambda_acquisition_retention_objects" {
  name = "nba-acquisition-retention-objects"
  role = aws_iam_role.lambda_acquisition_retention_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadAcquisitionEnvelopes"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = local.acquisition_retention_envelopes
      },
      {
        Sid      = "ReadColdLedger"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = local.acquisition_retention_cold
      },
      {
        Sid      = "CreateColdLedger"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = local.acquisition_retention_cold
        Condition = {
          StringEquals = { "s3:if-none-match" = "*" }
          Null         = { "s3:if-match" = "true" }
        }
      }
    ]
  })
}

resource "aws_lambda_function" "acquisition_retention" {
  filename                       = data.archive_file.acquisition_retention.output_path
  function_name                  = "nba-acquisition-retention"
  role                           = aws_iam_role.lambda_acquisition_retention_execution.arn
  handler                        = "index.handler"
  runtime                        = "nodejs22.x"
  architectures                  = ["x86_64"]
  timeout                        = 30
  memory_size                    = 256
  reserved_concurrent_executions = 1
  source_code_hash               = data.archive_file.acquisition_retention.output_base64sha256

  environment {
    variables = {
      ACQUISITION_RETENTION              = "plan"
      ACQUISITION_RETENTION_TARGET       = "production"
      ACQUISITION_RETENTION_DATABASE_URL = var.acquisition_retention_database_url
    }
  }
}

resource "aws_iam_role" "scheduler_acquisition_retention_invoke" {
  name = "nba-acquisition-retention-schedule-invoke-role"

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

resource "aws_iam_role_policy" "scheduler_acquisition_retention_invoke_lambda" {
  name = "invoke-acquisition-retention"
  role = aws_iam_role.scheduler_acquisition_retention_invoke.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = aws_lambda_function.acquisition_retention.arn
      }
    ]
  })
}

resource "aws_scheduler_schedule" "acquisition_retention" {
  name        = "nba-acquisition-retention-hourly"
  group_name  = "default"
  description = "Hourly acquisition retention plan. DISABLED until a separate authorization changes this state."
  state       = "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  schedule_expression = "cron(0 * * * ? *)"

  target {
    arn      = aws_lambda_function.acquisition_retention.arn
    role_arn = aws_iam_role.scheduler_acquisition_retention_invoke.arn
    input    = "{}"
  }
}

resource "aws_lambda_permission" "allow_scheduler_acquisition_retention" {
  statement_id  = "allow-scheduler-acquisition-retention"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.acquisition_retention.function_name
  principal     = "scheduler.amazonaws.com"
}
