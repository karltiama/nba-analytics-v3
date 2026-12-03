# IAM protection for durable historical objects and cold acquisition metadata.
# Role policies do not bind a bucket owner or another principal with s3:*.
# They do not enable Object Lock, edit the bucket policy, or add a lifecycle rule.
# Current-board pointers and the raw snapshot prefix are outside these denies.
# Relational deletion stays blocked until this control is applied and a future
# retention principal carries the same cold-ledger deny.
# Do not apply until the plan is reviewed.

locals {
  archive_content_objects = [
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/game=*/objects/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/objects/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/game=*/objects/*",
  ]
  archive_immutable_objects = concat(local.archive_content_objects, [
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/objects/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/published.json",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-source-restoration.v1/game=*/provenance.json",
    "arn:aws:s3:::${var.nba_data_bucket_name}/ops-ledger/version=acq-ledger-cold.v1/*",
  ])
  archive_conditional_pointers = [
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-observations.v1/game=*/published.json",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v1/game=*/published.json",
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-research.v2/game=*/published.json",
  ]
  acquisition_writer_objects = [
    "arn:aws:s3:::${var.nba_data_bucket_name}/ops-ledger/version=acq-ledger-cold.v1/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/${local.game_status_sync_raw_prefix}/source=balldontlie/league=nba/season=2026/entity=acq_games/*",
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
        Sid      = "DenyHistoricalPopulationWrites"
        Effect   = "Deny"
        Action   = ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/*"
      },
      {
        Sid      = "DenyDurableDelete"
        Effect   = "Deny"
        Action   = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = concat(local.archive_immutable_objects, local.archive_conditional_pointers)
      },
      {
        Sid      = "DenyImmutableWithoutCreateHeader"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.archive_immutable_objects
        Condition = {
          Null = { "s3:if-none-match" = "true" }
        }
      },
      {
        Sid      = "DenyImmutableIfMatchReplacement"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.archive_immutable_objects
        Condition = {
          Null = { "s3:if-match" = "false" }
        }
      },
      {
        Sid      = "DenyImmutableUnlessIfNoneMatchStar"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.archive_immutable_objects
        Condition = {
          StringNotEquals = { "s3:if-none-match" = "*" }
        }
      },
      {
        Sid      = "DenyUnconditionalPointerWrite"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.archive_conditional_pointers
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

resource "aws_iam_role_policy" "game_status_acquisition_durability" {
  count = var.game_status_sync_create && var.nba_data_bucket_name != "" ? 1 : 0
  name  = "game-status-acquisition-durability"
  role  = aws_iam_role.lambda_game_status_sync_execution[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DenyAcquisitionDelete"
        Effect   = "Deny"
        Action   = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = local.acquisition_writer_objects
      },
      {
        Sid      = "DenyAcquisitionWithoutCreateHeader"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.acquisition_writer_objects
        Condition = {
          Null = { "s3:if-none-match" = "true" }
        }
      },
      {
        Sid      = "DenyAcquisitionIfMatchReplacement"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.acquisition_writer_objects
        Condition = {
          Null = { "s3:if-match" = "false" }
        }
      },
      {
        Sid      = "DenyAcquisitionUnlessIfNoneMatchStar"
        Effect   = "Deny"
        Action   = "s3:PutObject"
        Resource = local.acquisition_writer_objects
        Condition = {
          StringNotEquals = { "s3:if-none-match" = "*" }
        }
      }
    ]
  })
}

# Proposed bucket policy. Not authorized for apply until a separate review.
# Denies do not inspect publication-owner object contents. Separation is the key prefix.
locals {
  archive_bucket_immutable = concat(local.archive_immutable_objects, [
    "arn:aws:s3:::${var.nba_data_bucket_name}/historical-props/schema=props-publication-owner.v1/*",
    "arn:aws:s3:::${var.nba_data_bucket_name}/${local.game_status_sync_raw_prefix}/source=balldontlie/league=nba/season=2026/entity=acq_games/*",
  ])
  archive_bucket_protected = concat(local.archive_bucket_immutable, local.archive_conditional_pointers)
}

resource "aws_s3_bucket_policy" "historical_archive_protection" {
  count  = var.nba_data_bucket_name != "" ? 1 : 0
  bucket = var.nba_data_bucket_name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyProtectedDelete"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource  = local.archive_bucket_protected
      },
      {
        Sid       = "DenyImmutableWithoutCreateHeader"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = local.archive_bucket_immutable
        Condition = {
          Null = { "s3:if-none-match" = "true" }
        }
      },
      {
        Sid       = "DenyImmutableIfMatch"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = local.archive_bucket_immutable
        Condition = {
          Null = { "s3:if-match" = "false" }
        }
      },
      {
        Sid       = "DenyImmutableUnlessCreateStar"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = local.archive_bucket_immutable
        Condition = {
          StringNotEquals = { "s3:if-none-match" = "*" }
        }
      },
      {
        Sid       = "DenyUnconditionalPointerPut"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = local.archive_conditional_pointers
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
