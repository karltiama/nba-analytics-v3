# IAM protection for durable historical objects and cold acquisition metadata.
# Attached only to the props worker role. It does not edit the bucket policy,
# enable Object Lock, or add a lifecycle rule. Current-board pointers and the
# raw snapshot prefix are not in the deny.
# Do not apply until the plan is reviewed. A bucket owner or another principal
# with s3:DeleteObject is outside this role policy.

locals {
  archive_immutable_objects = [
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/game=*/objects/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/objects/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/objects/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/ops-ledger/version=acq-ledger-cold.v1/*",
  ]
  archive_publication_metadata = [
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/game=*/published.json",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/published.json",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/published.json",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/provenance.json",
  ]
}

resource "aws_iam_role_policy" "player_props_archive_durability" {
  count = var.nba_data_bucket_name != "" ? 1 : 0
  name  = "player-props-archive-durability"
  role  = aws_iam_role.lambda_player_props_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadAndCreateHistoricalArchives"
        Effect = "Allow"
        Action = ["s3:GetObject", "s3:PutObject"]
        Resource = concat(
          [for arn in local.archive_immutable_objects : arn if !strcontains(arn, "ops-ledger/")],
          local.archive_publication_metadata,
        )
      },
      {
        Sid      = "DenyImmutableDelete"
        Effect   = "Deny"
        Action   = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = concat(local.archive_immutable_objects, local.archive_publication_metadata)
      },
      {
        Sid      = "DenyUnconditionalObjectReplacement"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.archive_immutable_objects
        Condition = {
          Null = {
            "s3:if-none-match" = "true"
          }
        }
      }
    ]
  })
}
