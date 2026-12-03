# Read-only website role for restoration, observation, and research archives.
# The current-board role in vercel-current-board.tf is unchanged.
# This file does not create an OIDC provider, a bucket policy, or a write permission.
# Do not apply until a separate authorization allows production website reads.

resource "aws_iam_role" "vercel_historical_read" {
  count = var.nba_data_bucket_name != "" ? 1 : 0
  name  = "court-context-historical-read-production"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "VercelProductionHistoricalRead"
        Effect = "Allow"
        Principal = {
          Federated = data.aws_iam_openid_connect_provider.vercel_team.arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "${local.vercel_current_board_issuer}:aud" = local.vercel_current_board_audience
            "${local.vercel_current_board_issuer}:sub" = local.vercel_current_board_subject
          }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "vercel_historical_read" {
  count = var.nba_data_bucket_name != "" ? 1 : 0
  name  = "historical-get-object"
  role  = aws_iam_role.vercel_historical_read[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "RestorationObjectsPointersAndProvenance"
        Effect = "Allow"
        Action = "s3:GetObject"
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/objects/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/published.json",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/provenance.json",
        ]
      },
      {
        Sid    = "FinalizedObservationAndResearch"
        Effect = "Allow"
        Action = "s3:GetObject"
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/game=*/objects/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/game=*/published.json",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/objects/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/published.json",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/game=*/objects/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/game=*/published.json",
        ]
      },
      {
        Sid      = "DiscoverHistoricalPointers"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}"
        Condition = {
          StringLike = {
            "s3:prefix" = [
              "historical-props/schema=props-source-restoration.v1/game=*/published.json",
              "historical-props/schema=props-research.v1/game=*/published.json",
              "historical-props/schema=props-research.v2/game=*/published.json",
            ]
          }
          NumericLessThanEquals = { "s3:max-keys" = "1" }
        }
      }
    ]
  })
}

output "vercel_historical_read_role_arn" {
  description = "Production Vercel role that can GetObject restoration, observation, and research archives."
  value       = try(aws_iam_role.vercel_historical_read[0].arn, null)
}
