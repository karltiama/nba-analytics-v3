# Historical finalizer. No schedule, no queue, and no invoke permission.
# HISTORICAL_FINALIZER=disabled keeps the handler from opening a database or
# publishing an object. A least-privilege database identity is not deployed
# here, so production execution stays unauthorized.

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
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-publication-owner.v1/*",
        ]
      },
      {
        Sid    = "ConditionalCreate"
        Effect = "Allow"
        Action = ["s3:PutObject"]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/*",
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
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/published.json"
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
  reserved_concurrent_executions = 1
  source_code_hash               = data.archive_file.historical_finalizer.output_base64sha256

  environment {
    variables = {
      HISTORICAL_FINALIZER          = "disabled"
      HISTORICAL_FINALIZER_MAX_GAMES = "5"
      HISTORICAL_FINALIZER_BUCKET   = var.nba_data_bucket_name
    }
  }
}
