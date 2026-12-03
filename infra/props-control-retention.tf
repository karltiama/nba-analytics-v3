# Props control retention runner.
# Plan mode only. Execute authorization is absent by design.
# No recurring schedule. Invocation is operator-driven until a later reviewed canary.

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
  description = "Temporary canary only. When true with a manifest sha, sets execute authorization. Defaults false."
  type        = bool
  default     = false
}

variable "props_control_retention_manifest_sha256" {
  description = "Exact selection sha256 required for a one-shot execute canary. Empty keeps plan mode."
  type        = string
  default     = ""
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
    variables = merge(
      {
        PROPS_CONTROL_RETENTION_TARGET = "production"
      },
      var.props_control_retention_execute_authorized && var.props_control_retention_manifest_sha256 != "" ? {
        PROPS_CONTROL_RETENTION                 = "execute"
        PROPS_CONTROL_RETENTION_EXECUTE         = "authorized"
        PROPS_CONTROL_RETENTION_MANIFEST_SHA256 = var.props_control_retention_manifest_sha256
        } : {
        PROPS_CONTROL_RETENTION = "plan"
        # PROPS_CONTROL_RETENTION_EXECUTE is intentionally absent in plan mode.
      },
      var.props_control_retention_database_url == "" ? {} : {
        PROPS_CONTROL_RETENTION_DATABASE_URL = var.props_control_retention_database_url
      }
    )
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
      error_message = "Execute authorization requires a 64-hex selection sha256."
    }
  }
}

output "props_control_retention_function_name" {
  value = try(aws_lambda_function.props_control_retention[0].function_name, null)
}

output "props_control_retention_role_arn" {
  value = aws_iam_role.lambda_props_control_retention_execution.arn
}
