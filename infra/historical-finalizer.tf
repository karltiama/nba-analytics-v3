# Historical finalizer.
# HISTORICAL_FINALIZER=disabled keeps the handler from opening a database or
# publishing an object. The database URL is optional and must use
# court_context_finalizer_read. Schedules stay DISABLED until a reviewed
# activation. This file does not change the props, retention, or scoreboard
# functions.

variable "historical_finalizer_database_url" {
  description = "Pooler URL for court_context_finalizer_read. Leave empty until the canary. Do not commit the value."
  type        = string
  default     = ""
  sensitive   = true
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
  timeout                        = 60
  memory_size                    = 512
  source_code_hash               = data.archive_file.historical_finalizer.output_base64sha256

  environment {
    variables = merge(
      {
        HISTORICAL_FINALIZER           = "disabled"
        HISTORICAL_FINALIZER_MAX_GAMES = "5"
        HISTORICAL_FINALIZER_BUCKET    = var.nba_data_bucket_name
      },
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
  description                  = "Disabled daily historical finalizer pass at ${format("%02d", local.historical_finalizer_daily_hours[count.index])}:00 America/New_York. Five publications. Recent Final games only."
  state                        = "DISABLED"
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
  description                  = "Disabled backlog recovery for older Final games that already have a closing archive. It does not compete with the daily passes."
  state                        = "DISABLED"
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
